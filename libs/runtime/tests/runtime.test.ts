import assert from 'node:assert/strict';
import test from 'node:test';
import { createContextRuntime, createMachineGroup } from '../index.ts';
import { createMachineReactHooks } from '../react.ts';
import { autoVerifyContext, createFakeClock } from '../testing.ts';
import { AgentRunsSpec, createAgentRunsContext, defineAgentRunsIo } from '../../../examples/gen/agentRuns.gen.ts';
import { agentRunsPure } from '../../../examples/gen/agentRuns.pure.ts';
import { createDropdownContext, DropdownSpec } from '../../../examples/gen/dropdown.gen.ts';
import { dropdownPure } from '../../../examples/gen/dropdown.pure.ts';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

test('Gaps #1-#4: Nested HSM LCA + Keyed Multi-Instance + Orthogonal Regions + Dynamic Exponential Backoff', async () => {
  const clock = createFakeClock();
  const group = createMachineGroup({ clock });

  const runs = new Map<
    string,
    {
      aborted: boolean;
      emitDelta: (chunk: string) => void;
      emitApproval: (ticketId: string) => void;
      finishOk: () => void;
      finishFail: (reason: string) => void;
    }
  >();

  const ctx = createAgentRunsContext({
    group,
    pure: agentRunsPure,
    io: defineAgentRunsIo({
      effects: {
        streamRun(input, { signal, ok, fail, emit }) {
          const done = deferred<'ok' | { fail: string }>();
          const entry = {
            aborted: false,
            emitDelta: (c: string) => emit.delta(c),
            emitApproval: (t: string) => emit.approvalNeeded(t),
            finishOk: () => done.resolve('ok'),
            finishFail: (r: string) => done.resolve({ fail: r }),
          };
          signal.addEventListener('abort', () => {
            entry.aborted = true;
          });
          runs.set(input.threadId, entry);
          return done.promise.then((r) => (r === 'ok' ? ok() : fail(r.fail)));
        },
      },
    }),
  });

  // Gap #1 pure on_enter hook ran on initial bootstrap!
  assert.deepEqual(ctx.getSnapshot().workerData.hookLog, ['entered:ready']);

  // Gap #4: Dynamic exponential backoff (attempt 1 -> 1s, attempt 2 -> 2s)
  ctx.in.workerDropped({ reason: 'tcp reset' });
  assert.equal(ctx.getSnapshot().worker.state, 'backoff');
  clock.advance(999);
  assert.equal(ctx.getSnapshot().worker.state, 'backoff');
  // Second drop while in backoff bumps attempt -> 2 (external self-transition cancels old 1s timer, schedules 2s!)
  ctx.in.workerDropped({ reason: 'still down' });
  clock.advance(1000);
  assert.equal(ctx.getSnapshot().worker.state, 'backoff', 'attempt 2 must wait full 2000ms!');
  clock.advance(1000);
  assert.equal(ctx.getSnapshot().worker.state, 'ready');
  assert.deepEqual(ctx.getSnapshot().workerData.hookLog, ['entered:ready', 'entered:ready']);

  // Gap #2 + #3: Two concurrent keyed thread runs operating orthogonally to `worker`!
  ctx.in.runRequested({ threadId: 't-A', prompt: 'hello A' });
  ctx.in.runRequested({ threadId: 't-B', prompt: 'hello B' });
  assert.equal(ctx.views.activeRunCount(), 2);

  const runA = runs.get('t-A')!;
  const runB = runs.get('t-B')!;

  // Stream tokens into BOTH independently
  runA.emitDelta('Alpha ');
  runB.emitDelta('Beta ');

  // Gap #1 (LCA): t-A moves `running.streaming -> running.waitingApproval`
  // `running` stays alive: `streamRun` MUST NOT abort, and `runId` + `tokens` MUST be preserved!
  runA.emitApproval('ticket-42');
  assert.equal(runA.aborted, false, 'LCA sibling transition inside running MUST NOT abort streamRun!');
  const sA1 = ctx.getSnapshot().threadRun['t-A'];
  assert.equal(sA1.state, 'running.waitingApproval');
  if (sA1.state === 'running.waitingApproval') {
    assert.equal(sA1.runId, 'run-t-A');
    assert.equal(sA1.tokens, 'Alpha ');
    assert.equal(sA1.ticketId, 'ticket-42');
  }

  // Approve t-A -> returns to `running.streaming`, still same `streamRun` effect alive!
  ctx.in.approvalResolved({ threadId: 't-A', approved: true });
  assert.equal(runA.aborted, false);
  runA.emitDelta('Done!');
  const sA2 = ctx.getSnapshot().threadRun['t-A'];
  assert.equal(sA2.state, 'running.streaming');
  if (sA2.state === 'running.streaming') {
    assert.equal(sA2.tokens, 'Alpha Done!');
  }

  // Cancel ONLY t-A -> aborts ONLY t-A's streamRun; t-B stays alive and streaming!
  ctx.in.runCancelled({ threadId: 't-A' });
  assert.equal(runA.aborted, true);
  assert.equal(runB.aborted, false);
  assert.equal(ctx.getSnapshot().threadRun['t-A'].state, 'idle');
  assert.equal(ctx.getSnapshot().threadRun['t-B'].state, 'running.streaming');
  assert.equal(ctx.views.activeRunCount(), 1);

  // Unkeyed cross-context broadcast `hubClient/left` aborts ALL remaining live thread runs!
  group.bus.publish('hubClient/left', {});
  await flush();
  assert.equal(runB.aborted, true, 'hubClient/left broadcast must abort remaining thread runs!');
  assert.equal(ctx.getSnapshot().threadRun['t-B'].state, 'idle');
  assert.equal(ctx.views.activeRunCount(), 0);
  // Typed keyed handle exposes `pruneIdle()` directly!
  assert.equal(ctx.pruneIdle(), 2);

  group.dispose();
});

test('UI Kit Dropdown: keyboard wrap, 500ms typeahead reset, Escape auto-cancel, and chaos fuzzer + anti-vacuity', async () => {
  const clock = createFakeClock();
  const group = createMachineGroup({ clock });
  const picked: number[] = [];
  group.bus.subscribe((fact, p) => {
    if (fact === 'dropdown/picked') picked.push(p.index as number);
  });

  const menu = createDropdownContext({ pure: dropdownPure, group });
  assert.deepEqual(menu.views.ui(), { open: false, highlighted: -1, query: '' });

  // Open with 3 items & wrap highlight backward: 0 -> 2
  menu.in.triggerClicked({ itemCount: 3 });
  assert.deepEqual(menu.views.ui(), { open: true, highlighted: 0, query: '' });
  menu.in.arrowMoved({ delta: -1 });
  assert.equal(menu.views.ui().highlighted, 2);

  // Typeahead enters open.typing and resets 500ms timer on each keystroke
  menu.in.charTyped({ ch: 'c' });
  clock.advance(400);
  menu.in.charTyped({ ch: 'l' });
  assert.equal(menu.getSnapshot().menu.state, 'open.typing');
  assert.equal(menu.views.ui().query, 'cl');

  // 400ms later still typing (timer restarted); at 500ms returns to browsing with empty query
  clock.advance(400);
  assert.equal(menu.getSnapshot().menu.state, 'open.typing');
  clock.advance(100);
  assert.equal(menu.getSnapshot().menu.state, 'open.browsing');
  assert.equal(menu.views.ui().query, '');

  // Pick emits pub fact and closes
  menu.in.itemPicked({ index: 2 });
  assert.equal(menu.views.ui().open, false);
  assert.deepEqual(picked, [2]);

  // Dismissed while typing auto-cancels the 500ms timer cleanly
  menu.in.triggerClicked({ itemCount: 3 });
  menu.in.charTyped({ ch: 'g' });
  menu.in.dismissed();
  clock.advance(1000);
  assert.equal(menu.getSnapshot().menu.state, 'closed');
  group.dispose();

  // Zero-boilerplate chaos fuzzer + anti-vacuity proof
  const report = await autoVerifyContext(DropdownSpec, dropdownPure, {
    steps: 600,
    seed: 42,
    requiredStates: ['menu.closed', 'menu.open.browsing', 'menu.open.typing'],
  });
  for (const [prop, catches] of Object.entries(report.propertyMutationCatches)) {
    assert.ok(catches >= 1, `dropdown property "${prop}" had 0 mutation catches`);
  }
});

test('v0.2 MachineGroup + Live Inspector + createMachineReactHooks', () => {
  const clock = createFakeClock(1000);
  const group = createMachineGroup({ clock });
  let groupChanges = 0;
  const unsubGroup = group.subscribe(() => {
    groupChanges += 1;
  });

  const menu = createDropdownContext({ pure: dropdownPure, group });
  menu.in.triggerClicked({ itemCount: 4 });
  menu.in.charTyped({ ch: 'a' });

  const inspected = group.inspect();
  // React 19 useSyncExternalStore requires referential stability between commits!
  assert.strictEqual(group.inspect(), inspected);
  assert.strictEqual(menu.inspect(), inspected.dropdown);
  assert.deepEqual(group.names(), ['dropdown']);
  assert.equal(group.size(), 1);
  assert.ok(inspected.dropdown);
  assert.equal(inspected.dropdown.disposed, false);
  assert.equal(inspected.dropdown.activeTimers.length, 1);
  assert.equal(inspected.dropdown.activeTimers[0].statePath, 'open.typing');
  assert.equal(inspected.dropdown.recentEvents.length, 2);
  assert.ok(groupChanges >= 2);

  // Verify 1-line React hook factory binds cleanly to useSyncExternalStore shape
  const hooks = createMachineReactHooks((_sub, getSnap) => getSnap());
  const ui = hooks.useMachineView(menu, 'ui');
  assert.deepEqual(ui, { open: true, highlighted: 0, query: 'a' });
  assert.strictEqual(hooks.useMachineInspector(group), inspected);
  assert.deepEqual(hooks.useMachineInspector(null), {});

  // Single group.dispose() tears down every registered machine & timer
  group.dispose();
  unsubGroup();
  assert.equal(menu.inspect().disposed, true);
  assert.equal(menu.inspect().activeTimers.length, 0);
  assert.deepEqual(group.inspect(), {});
});

test('autoVerifyContext anti-vacuity mutates keyed machine instance states and empty maps', async () => {
  const propName = 'hubClient/left always returns every threadRun instance to idle';
  const specWithKeyedProp = {
    ...AgentRunsSpec,
    machines: AgentRunsSpec.machines.map((m) =>
      m.name === 'threadRun' ? { ...m, properties: [propName] } : m,
    ),
  };
  const pureWithKeyedProp = {
    ...agentRunsPure,
    threadRun: {
      ...agentRunsPure.threadRun,
      properties: {
        [propName](
          _before: Record<string, unknown>,
          after: { threadRun: Record<string, { state: string }> },
          ev: { type: string },
        ) {
          if (ev.type !== 'hubClient/left') return true;
          return Object.values(after.threadRun).every((inst) => inst.state === 'idle');
        },
      },
    },
  };

  const report = await autoVerifyContext(specWithKeyedProp, pureWithKeyedProp, {
    steps: 400,
    seed: 99,
  });
  assert.ok(
    (report.propertyMutationCatches[propName] ?? 0) >= 1,
    `expected keyed-machine mutation catches >= 1, got ${report.propertyMutationCatches[propName]}`,
  );

  // A genuinely vacuous keyed property must still be rejected
  const vacuousPure = {
    ...agentRunsPure,
    threadRun: {
      ...agentRunsPure.threadRun,
      properties: {
        [propName]: () => true,
      },
    },
  };
  await assert.rejects(
    () => autoVerifyContext(specWithKeyedProp, vacuousPure, { steps: 100, seed: 99 }),
    /Vacuous property detected/,
  );
});

test('MachineGroup 200-event flight recorder exports and deterministically replays across timers', () => {
  const clock1 = createFakeClock(10_000);
  const group1 = createMachineGroup({ clock: clock1, maxTraceEvents: 200 });
  const menu1 = createDropdownContext({ pure: dropdownPure, group: group1 });

  menu1.in.triggerClicked({ itemCount: 5 });
  clock1.advance(100);
  menu1.in.charTyped({ ch: 'a' });
  clock1.advance(200);
  menu1.in.charTyped({ ch: 'b' });
  clock1.advance(600); // fires 500ms typeahead reset -> open.browsing
  menu1.in.arrowMoved({ delta: 1 });
  const expectedSnap = menu1.views.ui();
  const trace = group1.exportTrace();
  assert.ok(trace.length >= 4);
  group1.dispose();

  // Replay into a brand-new MachineGroup + FakeClock -> MUST land on exact same state!
  const clock2 = createFakeClock(10_000);
  const group2 = createMachineGroup({ clock: clock2 });
  const menu2 = createDropdownContext({ pure: dropdownPure, group: group2 });
  const replayed = group2.replayTrace(trace, clock2);
  assert.equal(replayed, 4);
  assert.deepEqual(menu2.views.ui(), expectedSnap);
  group2.dispose();
});

test('Red-Team Runtime Hardening: :: key collision, stay writeback, throwing effects/resources, ghost keyed suppression, pruneIdle, type spoof', async () => {
  const { createContextRuntime } = await import('../index.ts');

  const openedResources: string[] = [];
  const closedResources: string[] = [];
  const effectCalls: string[] = [];
  const failures: string[] = [];
  const seenTypes: string[] = [];

  const spec = {
    name: 'hardening',
    inFacts: ['ping', 'updateCount', 'enqueueWork', 'otherEvent'],
    pubFacts: [],
    machines: [
      {
        name: 'worker',
        eachKey: 'id',
        initialState: 'idle',
        dataDefaults: () => ({ failCount: 0 }),
        states: {
          idle: {
            parent: null,
            initialChild: null,
            ownFields: ['count', 'items'],
            defaults: () => ({ count: 0, items: [] as string[] }),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [
              { events: ['updateCount'], targets: ['stay'], emitPubs: [] },
              { events: ['enqueueWork'], targets: ['stay'], emitPubs: [] },
              { events: ['runWork.ok'], targets: ['stay'], emitPubs: [] },
              { events: ['runWork.fail'], targets: ['stay'], emitPubs: [] },
            ],
          },
        },
        rootTransitions: [],
        properties: [],
      },
      {
        name: 'singleton',
        eachKey: null,
        initialState: 'ready',
        dataDefaults: () => ({}),
        states: {
          ready: {
            parent: null,
            initialChild: null,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [{ events: ['ping'], targets: [], emitPubs: [] }],
          },
        },
        rootTransitions: [],
        properties: [],
      },
    ],
    effects: [
      {
        name: 'runWork',
        inMachine: 'worker',
        inState: 'idle',
        concurrency: { kind: 'queue_by' as const, field: 'lane' },
        uses: [],
        triggers: ['enqueueWork'],
        emits: [],
        okFields: ['val'],
        failFields: ['reason'],
      },
    ],
    resources: [
      {
        name: 'sub',
        inMachine: 'worker',
        inState: 'idle',
        eachView: 'items',
        uses: [],
        emits: [],
      },
    ],
    views: [{ name: 'items', isPub: true, reads: [{ kind: 'local', machine: 'worker', state: null }] }],
  };

  let throwFirst = true;
  const rt = createContextRuntime(spec, {
    pure: {
      worker: {
        idle: {
          updateCount: (s: { count: number; items: string[] }, ev: { items: string[] }, next: { stay: () => unknown }) => {
            s.count += 1;
            s.items = ev.items;
            return next.stay();
          },
          'runWork.fail': (_s: unknown, ev: { reason: string }, next: { stay: () => unknown }, data: { failCount: number }) => {
            failures.push(ev.reason);
            data.failCount += 1;
            return next.stay();
          },
          'runWork.ok': (_s: unknown, _ev: unknown, next: { stay: () => unknown }) => next.stay(),
        },
      },
      views: {
        items: (state: Record<string, { items?: string[] }>) => {
          const all: string[] = [];
          for (const inst of Object.values(state)) {
            for (const it of inst.items ?? []) all.push(it);
          }
          return all;
        },
      },
      singleton: {
        ready: {
          ping: (_s: unknown, ev: { type: string }) => {
            seenTypes.push(ev.type);
          },
        },
      },
    },
    io: {
      effects: {
        runWork: (ev: { label: string }, ctx: { ok: (v: string) => unknown }) => {
          effectCalls.push(ev.label);
          if (throwFirst) {
            throwFirst = false;
            throw new Error('sync boom');
          }
          if (ev.label === 'async-boom') {
            return Promise.reject(new Error('async boom'));
          }
          return ctx.ok(ev.label);
        },
      },
      resources: {
        sub: (key: string) => {
          if (key === 'boom-res') {
            throw new Error('resource sync boom');
          }
          openedResources.push(key);
          return () => {
            closedResources.push(key);
          };
        },
      },
    },
  });

  // 1. Payload `type` MUST NOT spoof event type!
  rt.dispatch('ping', { type: 'SPOOFED' });
  assert.deepEqual(seenTypes, ['ping']);

  // 2. Ghost keyed suppression: `otherEvent` is not handled by `worker`, so passing `{ id: 'ghost' }` must NOT create an instance!
  rt.dispatch('otherEvent', { id: 'ghost' });
  assert.deepEqual(Object.keys((rt.getSnapshot().worker as Record<string, unknown>) ?? {}), []);

  // 3. `stay` writeback + resource reconciliation + `::` key collision freedom + throwing resource cleanup
  rt.dispatch('updateCount', { id: 'a::b', items: ['c', 'boom-res'] });
  rt.dispatch('updateCount', { id: 'a', items: ['b::c'] });
  const wSnap = rt.getSnapshot().worker as Record<string, { count: number }>;
  assert.equal(wSnap['a::b']?.count, 1, 'stay transition must persist primitive state mutations');
  assert.ok(openedResources.includes('c'));
  assert.ok(openedResources.includes('b::c'));
  assert.equal(rt.inspect().activeResources.length, 4, ':: keys must not collide and throwing resource must not leak');

  // 4. Sync throw AND async rejection in queue_by effect MUST emit .fail, clear activeEffects, and drain the queue!
  rt.dispatch('enqueueWork', { id: 'a', lane: 'L1', label: 'first-sync-boom' });
  rt.dispatch('enqueueWork', { id: 'a', lane: 'L1', label: 'async-boom' });
  rt.dispatch('enqueueWork', { id: 'a', lane: 'L1', label: 'third-ok' });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(effectCalls, ['first-sync-boom', 'async-boom', 'third-ok']);
  assert.deepEqual(failures, ['sync boom', 'async boom']);
  assert.equal(rt.inspect().activeEffects.length, 0, 'no leaked activeEffects after sync/async throws');

  // 5. Clearing resources allows `pruneIdle()` to evict idle keyed instances cleanly
  rt.dispatch('updateCount', { id: 'a::b', items: [] });
  rt.dispatch('updateCount', { id: 'a', items: [] });
  assert.equal(rt.inspect().activeResources.length, 0);
  const pruned = rt.pruneIdle();
  assert.equal(pruned, 2);
  assert.deepEqual(Object.keys((rt.getSnapshot().worker as Record<string, unknown>) ?? {}), []);
  assert.ok(closedResources.length >= 2);
  rt.dispose();

  // 6. Ephemeral keyed machine (`autoPrune: true`) automatically prunes idle instances after transition back to initial state
  const ephRt = createContextRuntime(
    {
      name: 'ephemeral',
      inFacts: ['start', 'finish'],
      pubFacts: [],
      machines: [
        {
          name: 'task',
          eachKey: 'id',
          autoPrune: true,
          initialState: 'idle',
          dataDefaults: () => ({}),
          states: {
            idle: {
              parent: null,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onExitHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [{ events: ['start'], targets: ['busy'], emitPubs: [] }],
            },
            busy: {
              parent: null,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onExitHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [{ events: ['finish'], targets: ['idle'], emitPubs: [] }],
            },
          },
          rootTransitions: [],
          properties: [],
        },
      ],
      effects: [],
      resources: [],
      views: [],
    },
    { pure: {} },
  );
  ephRt.dispatch('start', { id: 'j1' });
  assert.deepEqual(Object.keys((ephRt.getSnapshot().task as Record<string, unknown>) ?? {}), ['j1']);
  ephRt.dispatch('finish', { id: 'j1' });
  assert.deepEqual(Object.keys((ephRt.getSnapshot().task as Record<string, unknown>) ?? {}), []);
  ephRt.dispose();

  // 7. Expression-free `set` bindings execute passive & active state+data updates with ZERO pure handlers!
  const setRt = createContextRuntime(
    {
      name: 'setDemo',
      inFacts: ['got', 'fail', 'clear'],
      pubFacts: [],
      machines: [
        {
          name: 'm',
          eachKey: null,
          initialState: 'attached',
          dataDefaults: () => ({ lastError: null as string | null }),
          states: {
            attached: {
              parent: null,
              initialChild: null,
              ownFields: ['holds', 'error'],
              defaults: () => ({ holds: [] as string[], error: null as string | null }),
              onEnterHooks: [],
              onExitHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [
                {
                  events: ['got'],
                  targets: [],
                  emitPubs: [],
                  set: [
                    { field: 'holds', target: 'state', kind: 'ev', source: 'holds' },
                    { field: 'error', target: 'state', kind: 'lit', value: () => null },
                  ],
                },
                {
                  events: ['fail'],
                  targets: [],
                  emitPubs: [],
                  set: [
                    { field: 'error', target: 'state', kind: 'ev', source: 'message' },
                    { field: 'lastError', target: 'data', kind: 'ev', source: 'message' },
                  ],
                },
                {
                  events: ['clear'],
                  targets: ['cleared'],
                  emitPubs: [],
                  autoBind: { target: 'cleared', args: [] },
                  set: [
                    { field: 'lastError', target: 'data', kind: 'lit', value: () => null },
                    { field: 'note', target: 'state', kind: 'lit', value: () => 'wiped' },
                  ],
                },
              ],
            },
            cleared: {
              parent: null,
              initialChild: null,
              ownFields: ['note'],
              defaults: () => ({ note: '' }),
              onEnterHooks: [],
              onExitHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [],
            },
          },
          rootTransitions: [],
          properties: [],
        },
      ],
      effects: [],
      resources: [],
      views: [],
    },
    { pure: {} },
  );
  setRt.dispatch('fail', { message: 'boom' });
  assert.equal((setRt.getSnapshot().m as { error: string | null }).error, 'boom');
  assert.equal((setRt.getSnapshot().mData as { lastError: string | null }).lastError, 'boom');
  setRt.dispatch('got', { holds: ['h1', 'h2'] });
  assert.deepEqual((setRt.getSnapshot().m as { holds: string[]; error: string | null }), {
    state: 'attached',
    holds: ['h1', 'h2'],
    error: null,
  });
  setRt.dispatch('clear');
  assert.deepEqual(setRt.getSnapshot().m, { state: 'cleared', note: 'wiped' });
  assert.equal((setRt.getSnapshot().mData as { lastError: string | null }).lastError, null);
  setRt.dispose();

  // 8. `on_enter set { ... }`, `-> stay set { ... }`, and `group`+`clock` conflict fail-fast!
  const conflictGroup = createMachineGroup();
  assert.throws(
    () =>
      createDropdownContext({
        pure: dropdownPure,
        group: conflictGroup,
        clock: createFakeClock(),
      }),
    /Pass either 'group' or 'clock', not both/,
  );
  conflictGroup.dispose();

  const enterStayRt = createContextRuntime(
    {
      name: 'enterStayDemo',
      inFacts: ['filter', 'go', 'back'],
      machines: [
        {
          name: 'm',
          eachKey: null,
          initialState: 'idle',
          dataDefaults: () => ({ busy: true, query: '' }),
          rootTransitions: [],
          properties: [],
          states: {
            idle: {
              path: 'idle',
              parent: null,
              initialChild: null,
              ownFields: ['tag'],
              defaults: () => ({ tag: 'init' }),
              onEnterHooks: [],
              onEnterSet: [{ field: 'busy', target: 'data', kind: 'lit', value: () => false }],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [
                {
                  events: ['filter'],
                  targets: ['stay'],
                  emitPubs: [],
                  autoBind: { target: 'stay', args: [] },
                  set: [
                    { field: 'query', target: 'data', kind: 'ev', source: 'query' },
                    { field: 'tag', target: 'state', kind: 'ev', source: 'tag' },
                  ],
                },
                {
                  events: ['go'],
                  targets: ['active'],
                  emitPubs: [],
                  autoBind: { target: 'active', args: [] },
                  set: [{ field: 'busy', target: 'data', kind: 'lit', value: () => true }],
                },
              ],
            },
            active: {
              path: 'active',
              parent: null,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [
                {
                  events: ['back'],
                  targets: ['idle'],
                  emitPubs: [],
                  autoBind: { target: 'idle', args: [] },
                },
              ],
            },
          },
        },
      ],
      effects: [],
      resources: [],
      views: [],
    },
    { pure: {} },
  );
  // `on_enter set { busy: false }` ran on initial boot!
  assert.equal((enterStayRt.getSnapshot().mData as { busy: boolean }).busy, false);
  // `-> stay set` updates BOTH data and state fields without leaving `idle`!
  enterStayRt.dispatch('filter', { query: 'abc', tag: 'filtered' });
  assert.deepEqual(enterStayRt.getSnapshot().m, { state: 'idle', tag: 'filtered' });
  assert.equal((enterStayRt.getSnapshot().mData as { query: string }).query, 'abc');
  // Transition active -> idle re-fires `on_enter set { busy: false }`
  enterStayRt.dispatch('go');
  assert.equal((enterStayRt.getSnapshot().mData as { busy: boolean }).busy, true);
  enterStayRt.dispatch('back');
  assert.equal((enterStayRt.getSnapshot().mData as { busy: boolean }).busy, false);
  enterStayRt.dispose();
});

test('autoVerifyContext synthesizes typed valueSamples for named opaque schemas', async () => {
  const seenUrls: string[] = [];
  const report = await autoVerifyContext(
    {
      name: 'opaqueSampleTest',
      layer: 'domain',
      inFacts: ['loaded'],
      pubFacts: [],
      schemas: {
        inFacts: {
          loaded: {
            report: { kind: 'opaque', name: 'StatusReport' },
            tag: { kind: 'opaque', name: 'TagValue' },
          },
        },
        crossFacts: {},
        effects: {},
        resources: {},
      },
      machines: [
        {
          name: 'm',
          ephemeral: false,
          eachKey: null,
          initialState: 'ready',
          dataDefaults: () => ({ lastUrl: '' }),
          states: {
            ready: {
              name: 'ready',
              path: 'ready',
              parent: null,
              terminal: false,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onExitHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [{ events: ['loaded'], targets: [], passive: true }],
            },
          },
          rootTransitions: [],
          properties: [],
        },
      ],
      effects: [],
      resources: [],
      views: [],
    },
    {
      m: {
        ready: {
          loaded: (
            _state: unknown,
            ev: { report: { daemonUrl: string }; tag: { label: string } },
            data: { lastUrl: string },
          ) => {
            // Would throw TypeError if opaque synthesized `{}` instead of valueSamples!
            const url = ev.report.daemonUrl.replace(/\/+$/, '');
            assert.equal(typeof ev.tag.label, 'string');
            seenUrls.push(url);
            data.lastUrl = url;
          },
        },
      },
    },
    {
      steps: 40,
      seed: 42,
      valueSamples: {
        StatusReport: (rng) => ({ daemonUrl: rng() < 0.5 ? 'http://127.0.0.1:7777/' : 'http://localhost:8888/' }),
        TagValue: [{ label: 'alpha' }, { label: 'beta' }],
      },
    },
  );
  assert.equal(report.context, 'opaqueSampleTest');
  assert.ok(seenUrls.length > 0);
  assert.ok(seenUrls.every((u) => u === 'http://127.0.0.1:7777' || u === 'http://localhost:8888'));
});

test('concurrency: queue_by preserves strict FIFO and mutual exclusion when ok synchronously re-triggers', async () => {
  const clock = createFakeClock();
  const started: string[] = [];
  const resolvers: Array<() => void> = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const rt = createContextRuntime(
    {
      name: 'queueByFifo',
      inFacts: ['req'],
      pubFacts: [],
      machines: [
        {
          name: 'm',
          eachKey: null,
          initialState: 'ready',
          dataDefaults: () => ({ retriggered: false }),
          states: {
            ready: {
              parent: null,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onExitHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [
                { events: ['req'], targets: [], emitPubs: [] },
                { events: ['work.ok'], targets: [], emitPubs: [] },
                { events: ['work.fail'], targets: [], emitPubs: [] },
              ],
            },
          },
          rootTransitions: [],
          properties: [],
        },
      ],
      effects: [
        {
          name: 'work',
          inMachine: null,
          inState: null,
          concurrency: { kind: 'queue_by', field: 'k' },
          uses: [],
          triggers: ['req'],
          okFields: ['label'],
          failFields: ['msg'],
          emits: [],
        },
      ],
      resources: [],
      views: [{ name: 'v', reads: [{ kind: 'local', machine: 'm' }] }],
    },
    {
      pure: {
        m: {
          ready: {
            req: () => {},
            'work.ok': (_s, ev, data) => {
              if (ev.label === 'A' && !data.retriggered) {
                data.retriggered = true;
                rt.dispatch('req', { k: 'same', label: 'C' });
              }
            },
            'work.fail': () => {},
          },
        },
        views: { v: () => 1 },
      },
      io: {
        effects: {
          work: (ev: { k: string; label: string }) =>
            new Promise((resolve) => {
              started.push(ev.label);
              inFlight += 1;
              if (inFlight > maxConcurrent) maxConcurrent = inFlight;
              resolvers.push(() => {
                inFlight -= 1;
                resolve({ __effect: 'work', __kind: 'ok', args: [ev.label] });
              });
            }),
        },
        resources: {},
      },
      clock,
    },
  );

  // Also ensure subscribeView eager map clears cleanly on dispose
  let eagerCalls = 0;
  rt.subscribeView('v', () => {
    eagerCalls += 1;
  });

  rt.dispatch('req', { k: 'same', label: 'A' });
  rt.dispatch('req', { k: 'same', label: 'B' });
  assert.deepEqual(started, ['A']);

  // Finish A -> synchronously enqueues C while B is already queued!
  resolvers.shift()!();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(started, ['A', 'B'], 'C must wait behind B (strict FIFO)');
  assert.equal(maxConcurrent, 1, 'queue_by must never run B and C concurrently');

  resolvers.shift()!();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(started, ['A', 'B', 'C']);
  assert.equal(maxConcurrent, 1);

  resolvers.shift()!();
  await new Promise((r) => setTimeout(r, 0));
  const callsBeforeDispose = eagerCalls;
  rt.dispose();
  rt.dispatch('req', { k: 'same', label: 'D' });
  assert.equal(eagerCalls, callsBeforeDispose);
});

test('unscoped queue_by effect survives top-level machine[0] state transitions', async () => {
  const clock = createFakeClock(0);
  const started: string[] = [];
  const resolvers: Array<() => void> = [];

  const rt = createContextRuntime(
    {
      name: 'unscoped_queue_transition',
      inFacts: ['req'],
      pubFacts: [],
      machines: [
        {
          name: 'm',
          eachKey: null,
          initialState: 'ready',
          dataDefaults: () => ({}),
          states: {
            ready: {
              parent: null,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onExitHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [
                { events: ['req'], targets: [], emitPubs: [] },
                { events: ['work.ok'], targets: ['reloading'], emitPubs: [] },
              ],
            },
            reloading: {
              parent: null,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onExitHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [
                { events: ['req'], targets: [], emitPubs: [] },
                { events: ['work.ok'], targets: ['ready'], emitPubs: [] },
              ],
            },
          },
          rootTransitions: [],
          properties: [],
        },
      ],
      views: [],
      effects: [
        {
          name: 'work',
          triggers: ['req'],
          inMachine: null,
          inState: null,
          concurrency: { kind: 'queue_by', field: 'k' },
          okFields: [],
          failFields: ['msg'],
          emits: [],
          uses: [],
        },
      ],
      resources: [],
    },
    {
      pure: {
        m: {
          ready: {
            req: () => {},
            'work.ok': (_s: any, _e: any, next: any) => next.reloading(),
          },
          reloading: {
            req: () => {},
            'work.ok': (_s: any, _e: any, next: any) => next.ready(),
          },
        },
      },
      io: {
        effects: {
          work: (input: { label: string }, ctx: any) =>
            new Promise((resolve) => {
              started.push(input.label);
              resolvers.push(() => resolve(ctx.ok()));
            }),
        },
        resources: {},
      },
      clock,
    },
  );

  rt.dispatch('req', { k: 'same', label: 'A' });
  rt.dispatch('req', { k: 'same', label: 'B' });
  assert.deepEqual(started, ['A']);

  // Completing A transitions machines[0] from ready -> reloading;
  // unscoped effect B must still drain from the FIFO queue!
  resolvers.shift()!();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal((rt.getSnapshot().m as { state: string }).state, 'reloading');
  assert.deepEqual(started, ['A', 'B']);

  resolvers.shift()!();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal((rt.getSnapshot().m as { state: string }).state, 'ready');
  rt.dispose();
});
test('examples/gen/*.gen.ts matches current release machine compiler output byte-for-byte', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');

  const repoRoot = resolve(import.meta.dirname, '../../..');
  const bin = join(repoRoot, 'target/release/machine');
  const tmp = mkdtempSync(join(tmpdir(), 'machine-examples-fresh-'));
  try {
    execFileSync(
      bin,
      [
        'build',
        '--emit',
        'ts',
        '--runtime',
        '../../libs/runtime/index.ts',
        '--out',
        tmp,
        'examples/workspace.machine',
        'examples/hub.machine',
        'examples/airail.machine',
        'examples/agentRuns.machine',
        'examples/canvasTool.machine',
        'examples/dropdown.machine',
      ],
      { cwd: repoRoot, stdio: 'pipe' },
    );
    for (const f of [
      'hubClient.gen.ts',
      'airail.gen.ts',
      'agentRuns.gen.ts',
      'canvasTool.gen.ts',
      'dropdown.gen.ts',
    ]) {
      assert.equal(
        readFileSync(join(repoRoot, 'examples/gen', f), 'utf8'),
        readFileSync(join(tmp, f), 'utf8'),
        `examples/gen/${f} is stale relative to current machine compiler!`,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('effect deadlineMs aborts hung queue_by effect via ClockPort, emits fail, ignores late resolve, and drains next item; stay emitPub publishes on bus; useMachineView selector works', async () => {
  const clock = createFakeClock();
  const group = createMachineGroup({ clock });
  const busEvents: Array<{ fact: string; payload: Record<string, unknown> }> = [];
  group.bus.subscribe((fact, payload) => busEvents.push({ fact, payload }));

  const seenCalls: Array<{ id: string; signal: AbortSignal }> = [];
  let lateResolveFirst: (() => void) | null = null;
  const fails: Array<{ id: string; err: string }> = [];

  const rt = createContextRuntime(
    {
      name: 'deadlineDemo',
      layer: 'domain',
      inFacts: ['send'],
      pubFacts: ['sent', 'timedOut'],
      machines: [
        {
          name: 'm',
          ephemeral: false,
          eachKey: null,
          initialState: 'active',
          dataDefaults: () => ({ okCount: 0, failCount: 0 }),
          properties: [],
          rootTransitions: [],
          states: {
            active: {
              path: 'active',
              parent: null,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [
                {
                  events: ['send'],
                  targets: ['stay'],
                  emitPubs: [{ target: 'stay', fact: 'sent', args: ['id'] }],
                  autoBind: { target: 'stay', args: [] },
                },
                {
                  events: ['doSend.ok'],
                  targets: [],
                  emitPubs: [],
                },
                {
                  events: ['doSend.fail'],
                  targets: ['stay'],
                  emitPubs: [{ target: 'stay', fact: 'timedOut', args: ['err'] }],
                  autoBind: { target: 'stay', args: [] },
                },
              ],
            },
          },
        },
      ],
      effects: [
        {
          name: 'doSend',
          inMachine: null,
          inState: null,
          concurrency: { kind: 'queue_by', field: 'id' },
          deadlineMs: 50,
          uses: ['net'],
          triggers: ['send'],
          okFields: ['id'],
          failFields: ['err'],
          emits: [],
        },
      ],
      resources: [],
      views: [
        { name: 'ui', isPub: true, reads: [{ kind: 'local', machine: 'm', state: null }] },
      ],
    },
    {
      group,
      ports: { net: {} },
      pure: {
        m: {
          active: {
            'doSend.ok'(_st: unknown, _ev: unknown, data: Record<string, unknown>) {
              data.okCount = (data.okCount as number) + 1;
            },
            'doSend.fail'(_st: unknown, ev: { err: string }, next: { stay: () => unknown }, data: Record<string, unknown>) {
              data.failCount = (data.failCount as number) + 1;
              fails.push({ id: 'k1', err: ev.err });
              return next.stay();
            },
          },
        },
        views: {
          ui(_st: unknown, data: Record<string, unknown>) {
            return { okCount: data.okCount as number, failCount: data.failCount as number };
          },
        },
      },
      io: {
        effects: {
          async doSend(input: { id: string; tag: string }, ctx: { signal: AbortSignal; ok: (id: string) => unknown }) {
            seenCalls.push({ id: input.tag, signal: ctx.signal });
            if (seenCalls.length === 1) {
              await new Promise<void>((resolve) => {
                lateResolveFirst = resolve;
              });
            }
            return ctx.ok(input.id);
          },
        },
      },
    },
  );

  // Enqueue two calls on the SAME queue_by key; first hangs until deadline
  rt.dispatch('send', { id: 'k1', tag: 'first' });
  rt.dispatch('send', { id: 'k1', tag: 'second' });
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].signal.aborted, false);
  assert.deepEqual(
    busEvents.filter((b) => b.fact === 'deadlineDemo/sent'),
    [
      { fact: 'deadlineDemo/sent', payload: { id: 'k1' } },
      { fact: 'deadlineDemo/sent', payload: { id: 'k1' } },
    ],
    '-> stay emit pub must publish on ContextBus without leaving state',
  );

  // Advance FakeClock past 50ms deadline -> aborts first, emits fail + timedOut pub, drains second!
  clock.advance(50);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(seenCalls[0].signal.aborted, true, 'deadline must abort hung effect signal');
  assert.equal(seenCalls.length, 2, 'deadline expiry must immediately drain queued second call');
  assert.equal(seenCalls[1].signal.aborted, false);
  assert.equal(fails.length, 1);
  assert.match(fails[0].err, /timed out after 50ms/);
  assert.equal(busEvents.filter((b) => b.fact === 'deadlineDemo/timedOut').length, 1);

  // Late resolution of first hung promise MUST be ignored (no double okCount!)
  lateResolveFirst?.();
  await Promise.resolve();
  await Promise.resolve();

  let capturedGetSnap: (() => unknown) | null = null;
  const { useMachineView } = createMachineReactHooks((_sub, getSnap) => {
    capturedGetSnap = getSnap;
    return getSnap();
  });
  const viewCtx = {
    subscribeView: rt.subscribeView,
    views: { ui: () => rt.evalView('ui') as { okCount: number; failCount: number } },
  };
  assert.equal(useMachineView(viewCtx, 'ui', (v) => v.okCount), 1);
  assert.equal(useMachineView(viewCtx, 'ui', (v) => v.failCount), 1);

  // Object-returning selector MUST preserve Object.is snapshot stability across consecutive getSnapshot reads
  const objSnap1 = useMachineView(viewCtx, 'ui', (v) => ({ total: v.okCount + v.failCount }));
  assert.ok(capturedGetSnap);
  const objSnap2 = (capturedGetSnap as () => unknown)();
  assert.equal(Object.is(objSnap1, objSnap2), true, 'object selector must return identical snapshot when view unchanged');
  rt.dispose();
});
test('latest deadline replacement cancels superseded timer and stay emit pub preserves explicit null', () => {
  const baseClock = createFakeClock();
  let pendingTimers = 0;
  const countingClock = {
    now: () => baseClock.now(),
    setTimeout(fn: () => void, ms: number) {
      pendingTimers += 1;
      let active = true;
      const cancel = baseClock.setTimeout(() => {
        if (!active) return;
        active = false;
        pendingTimers -= 1;
        fn();
      }, ms);
      return () => {
        if (!active) return;
        active = false;
        pendingTimers -= 1;
        cancel();
      };
    },
  };
  const group = createMachineGroup({ clock: countingClock });
  const busEvents: Array<{ fact: string; payload: Record<string, unknown> }> = [];
  group.bus.subscribe((fact, payload) => busEvents.push({ fact, payload }));

  const rt = createContextRuntime(
    {
      name: 'latestNullDemo',
      layer: 'domain',
      allow: [],
      inFacts: ['ping', 'clear'],
      pubFacts: ['cleared'],
      machines: [
        {
          name: 'm',
          ephemeral: false,
          eachKey: null,
          initialState: 'active',
          dataDefaults: () => ({ value: 'stale' }),
          properties: [],
          rootTransitions: [],
          states: {
            active: {
              path: 'active',
              parent: null,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [
                {
                  events: ['clear'],
                  targets: ['stay'],
                  emitPubs: [{ target: 'stay', fact: 'cleared', args: ['value'] }],
                  autoBind: { target: 'stay', args: [] },
                },
                { events: ['ping'], targets: [], emitPubs: [] },
                { events: ['work.ok', 'work.fail'], targets: [], emitPubs: [] },
              ],
            },
          },
        },
      ],
      effects: [
        {
          name: 'work',
          inMachine: null,
          inState: null,
          concurrency: { kind: 'latest' },
          deadlineMs: 100,
          uses: ['net'],
          triggers: ['ping'],
          okFields: [],
          failFields: ['err'],
          emits: [],
        },
      ],
      resources: [],
      views: [],
    },
    {
      group,
      ports: { net: {} },
      pure: { m: { active: {} } },
      io: {
        effects: {
          async work() {
            await new Promise(() => {});
            return { __effect: 'work', __kind: 'ok', args: [] };
          },
        },
      },
    },
  );

  // Two rapid `latest` launches must cancel the first deadline timer cleanly
  rt.dispatch('ping', {});
  assert.equal(pendingTimers, 1);
  rt.dispatch('ping', {});
  assert.equal(pendingTimers, 1, 'latest replacement must cancel superseded deadline timer');

  // Explicit `null` in event payload must NOT fall back to stale data.value ("stale")
  rt.dispatch('clear', { value: null });
  assert.deepEqual(
    busEvents.filter((e) => e.fact === 'latestNullDemo/cleared'),
    [{ fact: 'latestNullDemo/cleared', payload: { value: null } }],
    'stay emit pub must preserve explicit null payload instead of falling back to stale data',
  );

  rt.dispose();
  assert.equal(pendingTimers, 0, 'dispose must leave zero pending deadline timers');
});

test('canAccept(event, key?) reflects exact active HSM state, root transitions, and keyed instances', () => {
  const mkState = (path: string, event: string, target: string) => ({
    path,
    parent: null,
    initialChild: null,
    ownFields: [],
    defaults: () => ({}),
    onEnterHooks: [],
    onEnterPub: [],
    onExitPub: [],
    timers: [],
    transitions: [{ events: [event], targets: [target], emitPubs: [] }],
  });
  const rt = createContextRuntime(
    {
      name: 'canAcceptDemo',
      inFacts: ['start', 'cancel', 'resetAll', 'openItem', 'closeItem'],
      pubFacts: [],
      machines: [
        {
          name: 'flow',
          eachKey: null,
          initialState: 'idle',
          dataDefaults: () => ({}),
          rootTransitions: [{ events: ['resetAll'], targets: ['idle'], emitPubs: [] }],
          states: {
            idle: mkState('idle', 'start', 'active'),
            active: mkState('active', 'cancel', 'idle'),
          },
          properties: [],
        },
        {
          name: 'items',
          eachKey: 'id',
          initialState: 'closed',
          dataDefaults: () => ({}),
          rootTransitions: [],
          states: {
            closed: mkState('closed', 'openItem', 'open'),
            open: mkState('open', 'closeItem', 'closed'),
          },
          properties: [],
        },
      ],
      views: [],
      effects: [],
      resources: [],
    },
    {
      pure: {
        flow: {
          root: { resetAll: (_s: unknown, _e: unknown, next: { idle(): unknown }) => next.idle() },
          idle: { start: (_s: unknown, _e: unknown, next: { active(): unknown }) => next.active() },
          active: { cancel: (_s: unknown, _e: unknown, next: { idle(): unknown }) => next.idle() },
        },
        items: {
          closed: { openItem: (_s: unknown, _e: unknown, next: { open(): unknown }) => next.open() },
          open: { closeItem: (_s: unknown, _e: unknown, next: { closed(): unknown }) => next.closed() },
        },
      },
      io: {},
    },
  );

  assert.equal(rt.canAccept('start'), true);
  assert.equal(rt.canAccept('cancel'), false);
  assert.equal(rt.canAccept('resetAll'), true);
  assert.equal(rt.canAccept('undeclared'), false);

  const epoch0 = rt.getStateEpoch();
  rt.dispatch('start', {});
  assert.equal(rt.canAccept('start'), false);
  assert.equal(rt.canAccept('cancel'), true);
  const epoch1 = rt.getStateEpoch();
  assert.ok(epoch1 > epoch0, 'discrete transition must bump stateEpoch');

  // Keyed instance checks + epoch increments on spawn/transition/prune
  assert.equal(rt.canAccept('openItem', 'k1'), true);
  assert.equal(rt.canAccept('closeItem', 'k1'), false);
  rt.dispatch('openItem', { id: 'k1' });
  const epoch2 = rt.getStateEpoch();
  assert.ok(epoch2 > epoch1, 'keyed instance spawn/transition must bump stateEpoch');
  assert.equal(rt.canAccept('openItem', 'k1'), false);
  assert.equal(rt.canAccept('closeItem', 'k1'), true);
  assert.equal(rt.canAccept('openItem', 'k2'), true);
  rt.dispatch('closeItem', { id: 'k1' });
  const epoch3 = rt.getStateEpoch();
  assert.ok(epoch3 > epoch2);
  const pruned = rt.pruneIdle();
  assert.equal(pruned, 1);
  assert.ok(rt.getStateEpoch() > epoch3, 'pruneIdle removing keyed instance must bump stateEpoch');

  rt.dispose();
  assert.equal(rt.canAccept('cancel'), false);
});

test('stateEpoch does NOT increment on passive in-state data mutations', () => {
  const rt = createContextRuntime(
    {
      name: 'epochPassiveDemo',
      inFacts: ['editQuery', 'goActive'],
      pubFacts: [],
      machines: [
        {
          name: 'flow',
          eachKey: null,
          initialState: 'idle',
          dataDefaults: () => ({ query: '' }),
          rootTransitions: [],
          states: {
            idle: {
              path: 'idle',
              parent: null,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [
                { events: ['editQuery'], targets: [], emitPubs: [] },
                { events: ['goActive'], targets: ['active'], emitPubs: [] },
              ],
            },
            active: {
              path: 'active',
              parent: null,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [],
            },
          },
          properties: [],
        },
      ],
      views: [],
      effects: [],
      resources: [],
    },
    {
      pure: {
        flow: {
          idle: {
            editQuery: (_s: unknown, ev: { q: string }, data: { query: string }) => {
              data.query = ev.q;
            },
            goActive: (_s: unknown, _ev: unknown, next: { active(): unknown }) => next.active(),
          },
          active: {},
        },
      },
      io: {},
    },
  );
  const e0 = rt.getStateEpoch();
  rt.dispatch('editQuery', { q: 'a' });
  rt.dispatch('editQuery', { q: 'ab' });
  rt.dispatch('editQuery', { q: 'abc' });
  assert.equal(rt.getStateEpoch(), e0, 'in-state data edits must NOT bump stateEpoch');
  rt.dispatch('goActive', {});
  assert.equal(rt.getStateEpoch(), e0 + 1, 'state transition must bump stateEpoch by 1');
  rt.dispose();
});
test('settled effect transitioning out of scope state does not spuriously abort its AbortSignal', async () => {
  let completedSignal: AbortSignal | null = null;
  let completedAborts = 0;
  let cancelledSignal: AbortSignal | null = null;
  let cancelledAborts = 0;
  let releasePending: (() => void) | null = null;

  const rt = createContextRuntime(
    {
      name: 'settledAbortRegression',
      inFacts: ['startOk', 'startCancel', 'cancel'],
      pubFacts: [],
      machines: [
        {
          name: 'worker',
          eachKey: null,
          initialState: 'idle',
          dataDefaults: () => ({}),
          rootTransitions: [],
          states: {
            idle: {
              path: 'idle',
              parent: null,
              initialChild: null,
              ownFields: [],
              defaults: () => ({}),
              onEnterHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [
                { events: ['startOk'], targets: ['running'], emitPubs: [] },
                { events: ['startCancel'], targets: ['running'], emitPubs: [] },
              ],
            },
            running: {
              path: 'running',
              parent: null,
              initialChild: null,
              ownFields: ['mode'],
              defaults: () => ({ mode: 'ok' }),
              onEnterHooks: [],
              onEnterPub: [],
              onExitPub: [],
              timers: [],
              transitions: [
                { events: ['run.ok', 'run.fail', 'cancel'], targets: ['idle'], emitPubs: [] },
              ],
            },
          },
          properties: [],
        },
      ],
      views: [],
      effects: [
        {
          name: 'run',
          inMachine: 'worker',
          inState: 'running',
          triggers: ['enter:running'],
          uses: [],
          concurrency: { kind: 'default' },
          deadlineMs: null,
          okFields: [],
          failFields: ['error'],
          emits: [],
        },
      ],
      resources: [],
    },
    {
      pure: {
        worker: {
          idle: {
            startOk: (_s: unknown, _ev: unknown, next: { running(p: { mode: string }): unknown }) =>
              next.running({ mode: 'ok' }),
            startCancel: (_s: unknown, _ev: unknown, next: { running(p: { mode: string }): unknown }) =>
              next.running({ mode: 'cancel' }),
          },
          running: {
            'run.ok': (_s: unknown, _ev: unknown, next: { idle(): unknown }) => next.idle(),
            'run.fail': (_s: unknown, _ev: unknown, next: { idle(): unknown }) => next.idle(),
            cancel: (_s: unknown, _ev: unknown, next: { idle(): unknown }) => next.idle(),
          },
        },
      },
      io: {
        effects: {
          run: async (arg: { mode?: string }, ctx: { signal: AbortSignal; ok(): unknown }) => {
            if (arg.mode === 'ok') {
              completedSignal = ctx.signal;
              ctx.signal.addEventListener('abort', () => {
                completedAborts += 1;
              });
              await Promise.resolve();
              return ctx.ok();
            }
            cancelledSignal = ctx.signal;
            ctx.signal.addEventListener('abort', () => {
              cancelledAborts += 1;
            });
            await new Promise<void>((resolve) => {
              releasePending = resolve;
            });
            return ctx.ok();
          },
        },
      },
    },
  );

  // 1. Effect resolves normally and run.ok exits `running` -> `idle`: signal MUST NOT abort!
  rt.dispatch('startOk', {});
  await new Promise((r) => setTimeout(r, 15));
  assert.equal((rt.getSnapshot().worker as { state: string }).state, 'idle');
  assert.ok(completedSignal, 'expected completed effect to run');
  assert.equal((completedSignal as AbortSignal).aborted, false, 'settled effect signal must NOT be aborted');
  assert.equal(completedAborts, 0, 'abort listener must NOT fire on cleanly settled effect');

  // 2. Effect genuinely cancelled via `cancel` transition out of `running` -> `idle`: signal MUST abort!
  rt.dispatch('startCancel', {});
  await Promise.resolve();
  assert.equal((rt.getSnapshot().worker as { state: string }).state, 'running');
  rt.dispatch('cancel', {});
  assert.equal((rt.getSnapshot().worker as { state: string }).state, 'idle');
  assert.ok(cancelledSignal, 'expected cancellable effect to run');
  assert.equal((cancelledSignal as AbortSignal).aborted, true, 'cancelled effect signal MUST abort');
  assert.equal(cancelledAborts, 1, 'abort listener MUST fire once on real cancellation');
  (releasePending as (() => void) | null)?.();

  rt.dispose();
});


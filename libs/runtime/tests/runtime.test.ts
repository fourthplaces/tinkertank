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

test('typed Record<K, V> data fields compile, pass schema-typed autoVerifyContext anti-vacuity, and reject vacuous properties', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');

  const repoRoot = resolve(import.meta.dirname, '../../..');
  const bin = join(repoRoot, 'target/release/machine');
  const runtimeEntry = join(repoRoot, 'libs/runtime/index.ts');
  const tmp = mkdtempSync(join(tmpdir(), 'machine-record-e2e-'));

  try {
    const machineSrc = `
context wallets (layer: domain) {
  struct CapDraft { limit: u64, label: string }

  in draftEdited(folderId: string, limit: u64, label: string)
  in draftRemoved(folderId: string)
  in tierLimitSet(tier: "free" | "pro", limit: u64)
  in draftSelected(folderId: string?)

  machine editor {
    data {
      capDrafts: Record<string, CapDraft> = {}
      tierLimits: Record<"free" | "pro", u64> = {}
      selectedDraft: CapDraft? = null
    }

    states initial ready {
      ready {
        on draftEdited
        on draftRemoved
        on tierLimitSet
        on draftSelected
      }
    }

    property "every cap draft has non-negative limit and non-empty trimmed label"
    property "tierLimits values are non-negative"
    property "selectedDraft when present has non-negative limit"
  }

  pub view draftCount: u64 reads editor
}
`;
    const machineFile = join(tmp, 'wallets.machine');
    writeFileSync(machineFile, machineSrc, 'utf8');
    execFileSync(
      bin,
      ['build', '--emit', 'ts', '--runtime', runtimeEntry, '--out', tmp, machineFile],
      { cwd: repoRoot, stdio: 'pipe' },
    );

    const genMod = await import(pathToFileURL(join(tmp, 'wallets.gen.ts')).href);
    const walletsSpec = genMod.WalletsSpec;
    const createWalletsContext = genMod.createWalletsContext;

    const pure = {
      editor: {
        ready: {
          draftEdited(
            _s: unknown,
            ev: { folderId: string; limit: number; label: string },
            data: { capDrafts: Record<string, { limit: number; label: string }>; selectedDraft: { limit: number; label: string } | null },
          ) {
            const nextDraft = {
              limit: Math.max(0, ev.limit),
              label: ev.label.trim() || 'untitled',
            };
            data.capDrafts = { ...data.capDrafts, [ev.folderId]: nextDraft };
          },
          draftRemoved(
            _s: unknown,
            ev: { folderId: string },
            data: { capDrafts: Record<string, { limit: number; label: string }> },
          ) {
            const { [ev.folderId]: _removed, ...rest } = data.capDrafts;
            data.capDrafts = rest;
          },
          tierLimitSet(
            _s: unknown,
            ev: { tier: 'free' | 'pro'; limit: number },
            data: { tierLimits: Partial<Record<'free' | 'pro', number>> },
          ) {
            data.tierLimits = { ...data.tierLimits, [ev.tier]: Math.max(0, ev.limit) };
          },
          draftSelected(
            _s: unknown,
            ev: { folderId: string | null },
            data: { capDrafts: Record<string, { limit: number; label: string }>; selectedDraft: { limit: number; label: string } | null },
          ) {
            data.selectedDraft = ev.folderId ? (data.capDrafts[ev.folderId] ?? null) : null;
          },
        },
        properties: {
          'every cap draft has non-negative limit and non-empty trimmed label'(
            _b: unknown,
            after: { editorData: { capDrafts: Record<string, { limit: number; label: string }> } },
          ) {
            return Object.values(after.editorData.capDrafts).every(
              (d) => d.limit >= 0 && d.label.trim().length > 0,
            );
          },
          'tierLimits values are non-negative'(
            _b: unknown,
            after: { editorData: { tierLimits: Partial<Record<'free' | 'pro', number>> } },
          ) {
            return Object.values(after.editorData.tierLimits).every((v) => v === undefined || v >= 0);
          },
          'selectedDraft when present has non-negative limit'(
            _b: unknown,
            after: { editorData: { selectedDraft: { limit: number; label: string } | null } },
          ) {
            return after.editorData.selectedDraft === null || after.editorData.selectedDraft.limit >= 0;
          },
        },
      },
      views: {
        draftCount(_s: unknown, data: { capDrafts: Record<string, { limit: number; label: string }> }) {
          return Object.keys(data.capDrafts).length;
        },
      },
    };

    // 1. Direct runtime usage: immutable add / update / delete + fresh defaults per instance
    const ctx1 = createWalletsContext({ pure });
    const ctx2 = createWalletsContext({ pure });
    ctx1.in.draftEdited({ folderId: 'f1', limit: 25, label: '  Docs  ' });
    assert.deepEqual(ctx1.getSnapshot().editorData.capDrafts, { f1: { limit: 25, label: 'Docs' } });
    assert.deepEqual(ctx2.getSnapshot().editorData.capDrafts, {});
    assert.equal(ctx1.views.draftCount(), 1);
    ctx1.in.draftRemoved({ folderId: 'f1' });
    assert.equal(ctx1.views.draftCount(), 0);
    ctx1.dispose();
    ctx2.dispose();

    // 2. autoVerifyContext with checkVacuity: true must pass with ZERO TypeError crashes AND catch mutations for every property
    const report = await autoVerifyContext(walletsSpec, pure, {
      steps: 250,
      seed: 42,
      checkVacuity: true,
    });
    for (const [prop, catches] of Object.entries(report.propertyMutationCatches)) {
      assert.ok(catches >= 1, `expected >= 1 mutation catch for "${prop}", got ${catches}`);
    }

    // 3. A vacuous property over the same Record schema must still be rejected
    const vacuousPure = {
      ...pure,
      editor: {
        ...pure.editor,
        properties: {
          ...pure.editor.properties,
          'tierLimits values are non-negative': () => true,
        },
      },
    };
    await assert.rejects(
      () => autoVerifyContext(walletsSpec, vacuousPure, { steps: 80, seed: 42, checkVacuity: true }),
      /Vacuous property detected/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('autoVerifyContext handles enum-valued records, bytes records, data.state fields, and __proto__ keys without crashes', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');

  const repoRoot = resolve(import.meta.dirname, '../../..');
  const bin = join(repoRoot, 'target/release/machine');
  const runtimeEntry = join(repoRoot, 'libs/runtime/index.ts');
  const tmp = mkdtempSync(join(tmpdir(), 'machine-record-edge-'));

  try {
    const machineSrc = `
context edgecases (layer: domain) {
  enum EntryStatus {
    draft(label: string),
    approved(by: string),
  }

  in setStatus(id: string, status: EntryStatus)
  in setBlob(id: string, data: bytes)
  in setLabel(key: string, val: string)
  in setProto(key: "__proto__" | "ok", val: u64)

  machine store {
    data {
      statuses: Record<string, EntryStatus> = {}
      blobs: Record<string, bytes> = {}
      labels: Record<string, string> = {}
      state: string = "ok"
      protoSafe: Record<"__proto__" | "ok", u64> = {}
    }

    states initial ready {
      ready {
        on setStatus
        on setBlob
        on setLabel
        on setProto
      }
    }

    property "every status entry has valid lowercase kind and non-empty payload"
    property "every blob is a Uint8Array with at most 4 bytes"
    property "labels record and data.state remain well-typed strings"
    property "protoSafe entries are non-negative numbers"
  }
}
`;
    const machineFile = join(tmp, 'edgecases.machine');
    writeFileSync(machineFile, machineSrc, 'utf8');
    execFileSync(
      bin,
      ['build', '--emit', 'ts', '--runtime', runtimeEntry, '--out', tmp, machineFile],
      { cwd: repoRoot, stdio: 'pipe' },
    );

    const genMod = await import(pathToFileURL(join(tmp, 'edgecases.gen.ts')).href);
    const spec = genMod.EdgecasesSpec;

    const pure = {
      store: {
        ready: {
          setStatus(
            _s: unknown,
            ev: { id: string; status: { kind: 'draft'; label: string } | { kind: 'approved'; by: string } },
            data: { statuses: Record<string, { kind: 'draft'; label: string } | { kind: 'approved'; by: string }> },
          ) {
            const normalized =
              ev.status.kind === 'draft'
                ? { kind: 'draft' as const, label: ev.status.label.trim() || 'draft' }
                : { kind: 'approved' as const, by: ev.status.by.trim() || 'system' };
            data.statuses = { ...data.statuses, [ev.id]: normalized };
          },
          setBlob(
            _s: unknown,
            ev: { id: string; data: Uint8Array },
            data: { blobs: Record<string, Uint8Array> },
          ) {
            const first = ev.data.length > 0 ? ev.data[0] & 0x7f : 1;
            data.blobs = { ...data.blobs, [ev.id]: new Uint8Array([first]).subarray(0, 4) };
          },
          setLabel(
            _s: unknown,
            ev: { key: string; val: string },
            data: { labels: Record<string, string>; state: string },
          ) {
            // Deliberately seed a `state` key inside `labels` to prove data slot is never misclassified as keyed machine!
            data.labels = { ...data.labels, state: 'active', [ev.key]: ev.val || 'v' };
            data.state = 'ok';
          },
          setProto(
            _s: unknown,
            ev: { key: '__proto__' | 'ok'; val: number },
            data: { protoSafe: Partial<Record<'__proto__' | 'ok', number>> },
          ) {
            const next: Record<string, number> = {};
            for (const [k, v] of Object.entries(data.protoSafe)) {
              if (v !== undefined) Object.defineProperty(next, k, { value: v, enumerable: true, writable: true, configurable: true });
            }
            Object.defineProperty(next, ev.key, { value: Math.max(0, ev.val), enumerable: true, writable: true, configurable: true });
            data.protoSafe = next;
          },
        },
        properties: {
          'every status entry has valid lowercase kind and non-empty payload'(
            _b: unknown,
            after: { storeData: { statuses: Record<string, { kind: 'draft'; label: string } | { kind: 'approved'; by: string }> } },
          ) {
            return Object.values(after.storeData.statuses).every((v) => {
              const k = v.kind.toLowerCase();
              if (k === 'draft') return (v as { label: string }).label.trim().length > 0;
              if (k === 'approved') return (v as { by: string }).by.trim().length > 0;
              return false;
            });
          },
          'every blob is a Uint8Array with at most 4 bytes'(
            _b: unknown,
            after: { storeData: { blobs: Record<string, Uint8Array> } },
          ) {
            return Object.values(after.storeData.blobs).every(
              (b) => b instanceof Uint8Array && b.subarray(0, 5).length <= 4 && b.length <= 4 && (b.length === 0 || b[0] !== 0xff),
            );
          },
          'labels record and data.state remain well-typed strings'(
            _b: unknown,
            after: { storeData: { labels: Record<string, string>; state: string } },
          ) {
            return (
              Object.keys(after.storeData.labels).every((k) => typeof after.storeData.labels[k] === 'string') &&
              after.storeData.state === 'ok'
            );
          },
          'protoSafe entries are non-negative numbers'(
            _b: unknown,
            after: { storeData: { protoSafe: Partial<Record<'__proto__' | 'ok', number>> } },
          ) {
            assert.equal(Object.getPrototypeOf(after.storeData.protoSafe), Object.prototype);
            return Object.values(after.storeData.protoSafe).every((v) => typeof v === 'number' && v >= 0);
          },
        },
      },
    };

    const report = await autoVerifyContext(spec, pure, {
      steps: 250,
      seed: 77,
      checkVacuity: true,
    });
    for (const [prop, catches] of Object.entries(report.propertyMutationCatches)) {
      assert.ok(catches >= 1, `expected >= 1 catch for "${prop}", got ${catches}`);
    }

    // P1.1: Runtime cloneSnapshot must preserve own `__proto__` keys in `before` across consecutive events!
    let sawBeforeProto = false;
    const rt = genMod.createEdgecasesContext({
      pure: {
        store: {
          ...pure.store,
          properties: {
            ...pure.store.properties,
            'protoSafe entries are non-negative numbers'(
              before: { storeData: { protoSafe: Partial<Record<'__proto__' | 'ok', number>> } },
              after: { storeData: { protoSafe: Partial<Record<'__proto__' | 'ok', number>> } },
              ev: { type: string },
            ) {
              if (ev.type === 'setLabel') {
                const beforeEntries = Object.entries(before.storeData.protoSafe);
                const afterEntries = Object.entries(after.storeData.protoSafe);
                assert.deepEqual(beforeEntries, afterEntries);
                if (beforeEntries.some(([k, v]) => k === '__proto__' && v === 42)) {
                  sawBeforeProto = true;
                }
              }
              return Object.values(after.storeData.protoSafe).every((v) => typeof v === 'number' && v >= 0);
            },
          },
        },
      },
      enforceProperties: true,
    });
    rt.in.setProto({ key: '__proto__', val: 42 });
    rt.in.setLabel({ key: 'k', val: 'v' });
    assert.equal(sawBeforeProto, true, 'before snapshot must preserve own __proto__ key across events');
    rt.dispose();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('autoVerifyContext preserves recursive records, opaque valueSamples, mixed-union arrays, and late numeric fields', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');

  const repoRoot = resolve(import.meta.dirname, '../../..');
  const bin = join(repoRoot, 'target/release/machine');
  const runtimeEntry = join(repoRoot, 'libs/runtime/index.ts');
  const tmp = mkdtempSync(join(tmpdir(), 'machine-record-r2-'));

  try {
    writeFileSync(
      join(tmp, 'draft.ts'),
      'export interface OpaqueDraft { readonly label: string; readonly amount: number }\n',
      'utf8',
    );
    const machineSrc = `
context complexrec (layer: domain) {
  value type OpaqueDraft from "./draft.ts"
  struct Node { name: string, children: Record<string, Node> }
  struct Item { id: string, label: string, limit: u64 }

  in putNode(id: string, node: Node)
  in putDraft(id: string, draft: OpaqueDraft)
  in putMixed(id: string, v: u64[] | string)
  in putItem(id: string, item: Item)

  machine store {
    data {
      nodes: Record<string, Node> = {}
      drafts: Record<string, OpaqueDraft> = {}
      mixed: Record<string, u64[] | string> = {}
      items: Record<string, Item> = {}
    }

    states initial ready {
      ready {
        on putNode
        on putDraft
        on putMixed
        on putItem
      }
    }

    property "every node and child has non-empty trimmed name"
    property "every opaque draft has non-empty label"
    property "every mixed array element formats with toFixed"
    property "every item has non-negative limit"
  }
}
`;
    const machineFile = join(tmp, 'complexrec.machine');
    writeFileSync(machineFile, machineSrc, 'utf8');
    execFileSync(
      bin,
      ['build', '--emit', 'ts', '--runtime', runtimeEntry, '--out', tmp, machineFile],
      { cwd: repoRoot, stdio: 'pipe' },
    );

    const genMod = await import(pathToFileURL(join(tmp, 'complexrec.gen.ts')).href);
    const spec = genMod.ComplexrecSpec;

    type Node = { name: string; children: Record<string, Node> };
    const normalizeNode = (n: Node): Node => ({
      name: n.name.trim() || 'node',
      children: Object.fromEntries(
        Object.entries(n.children).map(([k, ch]) => [k, normalizeNode(ch)]),
      ),
    });
    const checkNode = (n: Node): boolean =>
      n.name.trim().length > 0 && Object.values(n.children).every(checkNode);

    const pure = {
      store: {
        ready: {
          putNode(_s: unknown, ev: { id: string; node: Node }, data: { nodes: Record<string, Node> }) {
            data.nodes = { ...data.nodes, [ev.id]: normalizeNode(ev.node) };
          },
          putDraft(
            _s: unknown,
            ev: { id: string; draft: { label: string; amount: number } },
            data: { drafts: Record<string, { label: string; amount: number }> },
          ) {
            data.drafts = {
              ...data.drafts,
              [ev.id]: { label: ev.draft.label.trim() || 'ok', amount: Math.max(0, ev.draft.amount) },
            };
          },
          putMixed(
            _s: unknown,
            ev: { id: string; v: number[] | string },
            data: { mixed: Record<string, number[] | string> },
          ) {
            data.mixed = {
              ...data.mixed,
              [ev.id]: Array.isArray(ev.v) ? ev.v.map((n) => Math.max(0, n)) : ev.v.trim() || 'txt',
            };
          },
          putItem(
            _s: unknown,
            ev: { id: string; item: { id: string; label: string; limit: number } },
            data: { items: Record<string, { id: string; label: string; limit: number }> },
          ) {
            data.items = {
              ...data.items,
              [ev.id]: { ...ev.item, limit: Math.max(0, ev.item.limit) },
            };
          },
        },
        properties: {
          'every node and child has non-empty trimmed name'(
            _b: unknown,
            after: { storeData: { nodes: Record<string, Node> } },
          ) {
            return Object.values(after.storeData.nodes).every(checkNode);
          },
          'every opaque draft has non-empty label'(
            _b: unknown,
            after: { storeData: { drafts: Record<string, { label: string; amount: number }> } },
          ) {
            return Object.values(after.storeData.drafts).every((d) => d.label.trim().length > 0 && d.amount >= 0);
          },
          'every mixed array element formats with toFixed'(
            _b: unknown,
            after: { storeData: { mixed: Record<string, number[] | string> } },
          ) {
            return Object.values(after.storeData.mixed).every((v) =>
              Array.isArray(v) ? v.every((n) => n.toFixed(0).length > 0 && n >= 0) : v.trim().length > 0,
            );
          },
          'every item has non-negative limit'(
            _b: unknown,
            after: { storeData: { items: Record<string, { id: string; label: string; limit: number }> } },
          ) {
            return Object.values(after.storeData.items).every((it) => it.limit >= 0);
          },
        },
      },
    };

    const report = await autoVerifyContext(spec, pure, {
      steps: 200,
      seed: 101,
      checkVacuity: true,
      valueSamples: {
        OpaqueDraft: [
          { label: 'valid', amount: 10 },
          { label: '', amount: -5 },
        ],
      },
    });
    for (const [prop, catches] of Object.entries(report.propertyMutationCatches)) {
      assert.ok(catches >= 1, `expected >= 1 catch for "${prop}", got ${catches}`);
    }

    // P1.1 (unsampled opaque), P1.2 (all 3 union shapes), and P2.1 (7th struct field not starved)
    const r3Src = `
context unionedge (layer: domain) {
  value type UnsampledDraft from "./draft.ts"
  struct WideItem { a: string, b: string, c: string, d: string, e: string, f: string, limit: u64 }

  in putWide(id: string, item: WideItem)
  in putDualArr(id: string, v: u64[] | string[])
  in putOptArr(id: string, v: u64[]? | u64)
  in putOptBool(id: string, v: u64? | bool)
  in seedDraft(id: string)

  machine store {
    data {
      drafts: Record<string, UnsampledDraft> = {}
      wide: Record<string, WideItem> = {}
      dualArr: Record<string, u64[] | string[]> = {}
      optArr: Record<string, u64[]? | u64> = {}
      optBool: Record<string, u64? | bool> = {}
    }
    states initial ready {
      ready {
        on putWide
        on putDualArr
        on putOptArr
        on putOptBool
        on seedDraft
      }
    }
    property "unsampled opaque drafts keep valid label without synthetic empty objects"
    property "7th wide field limit is non-negative"
    property "dual array union preserves homogeneous element types"
    property "optional array union preserves numeric arrays and numbers"
    property "optional number or bool union never receives strings"
  }
}
`;
    const r3File = join(tmp, 'unionedge.machine');
    writeFileSync(r3File, r3Src, 'utf8');
    execFileSync(
      bin,
      ['build', '--emit', 'ts', '--runtime', runtimeEntry, '--out', tmp, r3File],
      { cwd: repoRoot, stdio: 'pipe' },
    );
    const r3Mod = await import(pathToFileURL(join(tmp, 'unionedge.gen.ts')).href);
    const r3Pure = {
      store: {
        ready: {
          putWide(
            _s: unknown,
            ev: { id: string; item: { a: string; b: string; c: string; d: string; e: string; f: string; limit: number } },
            data: { wide: Record<string, { a: string; b: string; c: string; d: string; e: string; f: string; limit: number }> },
          ) {
            data.wide = { ...data.wide, [ev.id]: { ...ev.item, limit: Math.max(0, ev.item.limit) } };
          },
          putDualArr(
            _s: unknown,
            ev: { id: string; v: readonly number[] | readonly string[] },
            data: { dualArr: Record<string, readonly number[] | readonly string[]> },
          ) {
            if (ev.v.length === 0) {
              data.dualArr = { ...data.dualArr, [ev.id]: ['ok'] };
            } else if (typeof ev.v[0] === 'number') {
              data.dualArr = { ...data.dualArr, [ev.id]: (ev.v as number[]).map((n) => Math.max(0, n)) };
            } else {
              data.dualArr = { ...data.dualArr, [ev.id]: (ev.v as string[]).map((s) => s.trim() || 'ok') };
            }
          },
          putOptArr(
            _s: unknown,
            ev: { id: string; v: readonly number[] | null | number },
            data: { optArr: Record<string, readonly number[] | null | number> },
          ) {
            const norm = Array.isArray(ev.v)
              ? ev.v.map((n) => Math.max(0, n))
              : typeof ev.v === 'number'
                ? Math.max(0, ev.v)
                : null;
            data.optArr = { ...data.optArr, [ev.id]: norm };
          },
          putOptBool(
            _s: unknown,
            ev: { id: string; v: number | null | boolean },
            data: { optBool: Record<string, number | null | boolean> },
          ) {
            data.optBool = {
              ...data.optBool,
              [ev.id]: typeof ev.v === 'number' ? Math.max(0, ev.v) : ev.v,
            };
          },
          seedDraft(
            _s: unknown,
            ev: { id: string },
            data: { drafts: Record<string, { label: string; amount: number }> },
          ) {
            data.drafts = { ...data.drafts, [ev.id]: { label: 'seeded', amount: 1 } };
          },
        },
        properties: {
          'unsampled opaque drafts keep valid label without synthetic empty objects'(
            _b: unknown,
            after: { storeData: { drafts: Record<string, { label: string; amount: number }> } },
            ev: { type: string; id?: string },
          ) {
            const allValid = Object.values(after.storeData.drafts).every((d) => d.label.trim().length > 0);
            if (!allValid) return false;
            if (ev.type === 'seedDraft' && ev.id) return ev.id in after.storeData.drafts;
            return true;
          },
          '7th wide field limit is non-negative'(
            _b: unknown,
            after: { storeData: { wide: Record<string, { limit: number }> } },
          ) {
            return Object.values(after.storeData.wide).every((w) => w.limit >= 0);
          },
          'dual array union preserves homogeneous element types'(
            _b: unknown,
            after: { storeData: { dualArr: Record<string, readonly number[] | readonly string[]> } },
          ) {
            return Object.values(after.storeData.dualArr).every((arr) => {
              if (arr.length === 0) return false;
              if (typeof arr[0] === 'number') {
                return (arr as number[]).every((n) => n.toFixed(0).length > 0 && n >= 0);
              }
              return (arr as string[]).every((s) => s.trim().length > 0);
            });
          },
          'optional array union preserves numeric arrays and numbers'(
            _b: unknown,
            after: { storeData: { optArr: Record<string, readonly number[] | null | number> } },
          ) {
            return Object.values(after.storeData.optArr).every((v) => {
              if (v === null) return true;
              if (typeof v === 'number') return v >= 0;
              return v.every((n) => n.toFixed(0).length > 0 && n >= 0);
            });
          },
          'optional number or bool union never receives strings'(
            _b: unknown,
            after: { storeData: { optBool: Record<string, number | null | boolean> } },
          ) {
            return Object.values(after.storeData.optBool).every(
              (v) => v === null || typeof v === 'boolean' || (typeof v === 'number' && v >= 0),
            );
          },
        },
      },
    };
    // Deliberately pass NO valueSamples for UnsampledDraft!
    const r3Report = await autoVerifyContext(r3Mod.UnionedgeSpec, r3Pure, {
      steps: 250,
      seed: 123,
      checkVacuity: true,
    });
    for (const [prop, catches] of Object.entries(r3Report.propertyMutationCatches)) {
      assert.ok(catches >= 1, `expected >= 1 catch for "${prop}", got ${catches}`);
    }

    // R4 P1.1: Opaque sample generator that draws multiple distinct RNG values must terminate cleanly during mutation!
    const retryGenReport = await autoVerifyContext(spec, pure, {
      steps: 100,
      seed: 101,
      checkVacuity: true,
      valueSamples: {
        OpaqueDraft: (rng) => {
          const a = Math.floor(rng() * 10);
          let b = Math.floor(rng() * 10);
          let guard = 0;
          while (b === a && guard < 100) {
            b = Math.floor(rng() * 10);
            guard += 1;
          }
          assert.notEqual(a, b, 'mutation RNG must advance instead of returning a constant');
          return b % 2 === 0 ? { label: `gen-${a}-${b}`, amount: a } : { label: '', amount: -1 };
        },
      },
    });
    for (const [prop, catches] of Object.entries(retryGenReport.propertyMutationCatches)) {
      assert.ok(catches >= 1, `expected >= 1 catch with advancing RNG for "${prop}", got ${catches}`);
    }

    // R4 P1.2 + R5 P1: Required opaque-bearing enum (including with a recursive sibling variant!) without valueSamples must fail fast with actionable diagnostic (never synthesize null)!
    const reqOpaqueSrc = `
context reqopaque (layer: domain) {
  value type OpaqueDraft from "./draft.ts"
  enum Wrapper { wrapped(value: OpaqueDraft), nested(child: Wrapper) }
  in take(w: Wrapper)
  machine m {
    states initial ready { ready { on take } }
  }
}
`;
    const reqOpaqueFile = join(tmp, 'reqopaque.machine');
    writeFileSync(reqOpaqueFile, reqOpaqueSrc, 'utf8');
    execFileSync(
      bin,
      ['build', '--emit', 'ts', '--runtime', runtimeEntry, '--out', tmp, reqOpaqueFile],
      { cwd: repoRoot, stdio: 'pipe' },
    );
    const reqOpaqueMod = await import(pathToFileURL(join(tmp, 'reqopaque.gen.ts')).href);
    await assert.rejects(
      () =>
        autoVerifyContext(
          reqOpaqueMod.ReqopaqueSpec,
          { m: { ready: { take() {} }, properties: {} } },
          { steps: 20, seed: 1 },
        ),
      /Cannot synthesize required opaque type 'OpaqueDraft'.*valueSamples/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('stateless projection & command contexts: direct sync dispatch, guards, cross-view memoization, and zero-chaos autoVerifyContext', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');

  const repoRoot = resolve(import.meta.dirname, '../../..');
  const bin = join(repoRoot, 'target/release/machine');
  const runtimeEntry = join(repoRoot, 'libs/runtime/index.ts');
  const tmp = mkdtempSync(join(tmpdir(), 'machine-stateless-'));

  try {
    const wsFile = join(tmp, 'workspace.machine');
    const hubFile = join(tmp, 'hub.machine');
    const composerFile = join(tmp, 'composer.machine');
    const rolesFile = join(tmp, 'roles.machine');
    const projFile = join(tmp, 'chatProjection.machine');
    const routerFile = join(tmp, 'actionRouter.machine');

    writeFileSync(wsFile, `workspace demo { layers [infra, domain] }\n`, 'utf8');
    writeFileSync(
      hubFile,
      `
context hub (layer: infra) {
  struct HubUi { messages: string[], pendingMessageId: string? }
  in sent(text: string)
  in cancelled(expectedMessageId: string)
  machine store {
    data { messages: string[] = [], pendingMessageId: string? = null }
    states initial ready {
      ready {
        on sent
        on cancelled
      }
    }
  }
  pub view ui: HubUi reads store
}
`,
      'utf8',
    );
    writeFileSync(
      composerFile,
      `
context composer (layer: infra) {
  struct ComposerUi { draft: string }
  in setDraft(text: string)
  machine box {
    data { draft: string = "" }
    states initial ready {
      ready { on setDraft set { draft: ev.text } }
    }
  }
  pub view ui: ComposerUi reads box
}
`,
      'utf8',
    );
    writeFileSync(
      rolesFile,
      `
context roles (layer: infra) {
  struct RolesUi { profileId: string }
  in setProfile(profileId: string)
  machine picker {
    data { profileId: string = "claude" }
    states initial ready {
      ready { on setProfile set { profileId: ev.profileId } }
    }
  }
  pub view ui: RolesUi reads picker
}
`,
      'utf8',
    );
    writeFileSync(
      projFile,
      `
context chatProjection (layer: domain, allow: [hub, composer, roles]) {
  struct ChatPanelView {
    messages: string[],
    draft: string,
    profileId: string,
    pendingMessageId: string?,
    canCancel: bool,
  }

  command sendMessage(text: string)
  privileged command cancelPendingTurn(nodeId: string, threadId: string, expectedMessageId: string) when ui.canCancel
  command selectProfile(profileId: string)
  privileged command clearAll when canClear

  view canClear: bool reads hub/ui
  pub view ui: ChatPanelView reads hub/ui, composer/ui, roles/ui
}
`,
      'utf8',
    );
    writeFileSync(
      routerFile,
      `
context actionRouter (layer: domain) {
  command openUrl(url: string)
  privileged command resetAll
}
`,
      'utf8',
    );

    execFileSync(
      bin,
      [
        'build',
        '--emit',
        'ts',
        '--runtime',
        runtimeEntry,
        '--out',
        tmp,
        wsFile,
        hubFile,
        composerFile,
        rolesFile,
        projFile,
        routerFile,
      ],
      { cwd: repoRoot, stdio: 'pipe' },
    );

    const hubMod = await import(pathToFileURL(join(tmp, 'hub.gen.ts')).href);
    const composerMod = await import(pathToFileURL(join(tmp, 'composer.gen.ts')).href);
    const rolesMod = await import(pathToFileURL(join(tmp, 'roles.gen.ts')).href);
    const projMod = await import(pathToFileURL(join(tmp, 'chatProjection.gen.ts')).href);
    const routerMod = await import(pathToFileURL(join(tmp, 'actionRouter.gen.ts')).href);

    const clock = createFakeClock(5_000);
    const group = createMachineGroup({ clock });

    const hub = hubMod.createHubContext({
      group,
      pure: {
        store: {
          ready: {
            sent(_s: unknown, ev: { text: string }, data: { messages: string[]; pendingMessageId: string | null }) {
              data.messages = [...data.messages, ev.text];
              data.pendingMessageId = `msg-${data.messages.length}`;
            },
            cancelled(_s: unknown, ev: { expectedMessageId: string }, data: { pendingMessageId: string | null }) {
              if (data.pendingMessageId === ev.expectedMessageId) {
                data.pendingMessageId = null;
              }
            },
          },
        },
        views: {
          ui: (_s: unknown, d: { messages: string[]; pendingMessageId: string | null }) => ({
            messages: d.messages,
            pendingMessageId: d.pendingMessageId,
          }),
        },
      },
    });
    const composer = composerMod.createComposerContext({
      group,
      pure: {
        box: {},
        views: {
          ui: (_s: unknown, d: { draft: string }) => ({ draft: d.draft }),
        },
      },
    });
    const roles = rolesMod.createRolesContext({
      group,
      pure: {
        picker: {},
        views: {
          ui: (_s: unknown, d: { profileId: string }) => ({ profileId: d.profileId }),
        },
      },
    });

    const callLog: string[] = [];
    const projViews = {
      canClear(reads: { readonly 'hub/ui': { messages: readonly string[] } }) {
        return reads['hub/ui'].messages.length > 0;
      },
      ui(reads: {
        readonly 'hub/ui': { messages: readonly string[]; pendingMessageId: string | null };
        readonly 'composer/ui': { draft: string };
        readonly 'roles/ui': { profileId: string };
      }) {
        return {
          messages: reads['hub/ui'].messages,
          draft: reads['composer/ui'].draft,
          profileId: reads['roles/ui'].profileId,
          pendingMessageId: reads['hub/ui'].pendingMessageId,
          canCancel: reads['hub/ui'].pendingMessageId !== null,
        };
      },
    };

    const proj = projMod.createChatProjectionContext({
      group,
      views: projViews,
      commands: projMod.defineChatProjectionCommands({
        sendMessage(ev: { text: string; $at: number }, views: { ui(): { profileId: string } }) {
          callLog.push(`send:${views.ui().profileId}:${ev.text}@${ev.$at}`);
          // Multi-context mutation inside command coalesces atomically in MachineGroup.batch!
          hub.in.sent({ text: `[${views.ui().profileId}] ${ev.text}` });
          composer.in.setDraft({ text: '' });
        },
        cancelPendingTurn(ev: { nodeId: string; threadId: string; expectedMessageId: string }) {
          callLog.push(`cancel:${ev.nodeId}:${ev.threadId}:${ev.expectedMessageId}`);
          hub.in.cancelled({ expectedMessageId: ev.expectedMessageId });
        },
        selectProfile(ev: { profileId: string }) {
          callLog.push(`profile:${ev.profileId}`);
          roles.in.setProfile({ profileId: ev.profileId });
        },
        clearAll() {
          callLog.push('clearAll');
        },
      }),
    });

    // 1. Referential stability + initial declarative `when` guard contract
    const ui0 = proj.views.ui();
    assert.equal(proj.views.ui(), ui0, 'memoized stateless view must be referentially stable');
    assert.equal(proj.canAccept('sendMessage'), true);
    assert.equal(proj.canAccept('selectProfile'), true);
    assert.equal(proj.canAccept('cancelPendingTurn'), false, '`when ui.canCancel` must disable command when false');
    assert.equal(proj.canAccept('clearAll'), false, 'private `when canClear` view guard must disable command when false');

    // Guarded command dispatch while disabled must be a safe no-op!
    proj.in.cancelPendingTurn({ nodeId: 'n1', threadId: 't1', expectedMessageId: 'msg-1' });
    proj.in.clearAll();
    assert.deepEqual(callLog, [], 'declarative `when` guard returning false must not invoke handler');

    // 2. Atomic batch coalescing on command -> multi-context mutation -> single view notification!
    composer.in.setDraft({ text: 'hello world' });
    let uiNotifications = 0;
    const unsubUi = proj.subscribeView('ui', () => {
      uiNotifications += 1;
    });
    proj.in.sendMessage({ text: 'hello world' });
    assert.equal(uiNotifications, 1, 'multi-context updates inside command must coalesce into 1 view flush');
    assert.deepEqual(callLog, ['send:claude:hello world@5000']);
    const ui1 = proj.views.ui();
    assert.deepEqual(ui1.messages, ['[claude] hello world']);
    assert.equal(ui1.draft, '');
    assert.equal(ui1.pendingMessageId, 'msg-1');
    assert.equal(proj.canAccept('cancelPendingTurn'), true, '`when ui.canCancel` flips true automatically');
    assert.equal(proj.canAccept('clearAll'), true, 'private `when canClear` flips true automatically');

    // 3. Cancel & clearAll succeed now that their declarative guards are true
    proj.in.cancelPendingTurn({ nodeId: 'n1', threadId: 't1', expectedMessageId: 'msg-1' });
    proj.in.clearAll();
    assert.equal(proj.views.ui().pendingMessageId, null);
    assert.equal(proj.canAccept('cancelPendingTurn'), false);
    assert.equal(callLog[callLog.length - 1], 'clearAll');

    // 4. Command-only stateless context (zero views, plain command functions)
    const routed: string[] = [];
    const router = routerMod.createActionRouterContext({
      group,
      commands: {
        openUrl(ev: { url: string }) {
          routed.push(`open:${ev.url}`);
        },
        resetAll() {
          routed.push('reset');
        },
      },
    });
    assert.equal(router.canAccept('openUrl'), true);
    assert.equal(router.canAccept('resetAll'), true);
    router.in.openUrl({ url: 'https://example.com' });
    router.in.resetAll();
    assert.deepEqual(routed, ['open:https://example.com', 'reset']);

    // Missing command handler at runtime MUST fail fast (never silently drop user clicks!)
    const brokenRouter = routerMod.createActionRouterContext({
      group,
      commands: {} as never,
    });
    assert.throws(
      () => brokenRouter.in.openUrl({ url: 'https://dropped.example' }),
      /Missing command handler 'openUrl'/,
    );
    brokenRouter.dispose();

    // 5. Dispose disables canAccept and ignores subsequent commands
    unsubUi();
    proj.dispose();
    assert.equal(proj.canAccept('sendMessage'), false);
    proj.in.sendMessage({ text: 'after dispose' });
    assert.equal(callLog.length, 3);

    // 6. autoVerifyContext on stateless projection: fast determinism & referential stability check (zero fake-state chaos)
    const t0 = performance.now();
    const report = await autoVerifyContext(
      projMod.ChatProjectionSpec,
      projMod.defineChatProjectionPure({ views: projViews }),
      {
        crossViews: {
          'hub/ui': [
            { messages: [], pendingMessageId: null },
            { messages: ['a'], pendingMessageId: 'msg-1' },
          ],
          'composer/ui': [{ draft: '' }, { draft: 'typing...' }],
          'roles/ui': [{ profileId: 'claude' }, { profileId: 'codex' }],
        },
      },
    );
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 1000, `stateless autoVerifyContext took too long: ${elapsedMs.toFixed(1)}ms`);
    assert.deepEqual(report.visitedStates, []);
    assert.deepEqual(report.propertyMutationCatches, {});

    // Missing crossView dependency when `crossViews` is supplied MUST fail closed (never silent false-green)!
    await assert.rejects(
      () =>
        autoVerifyContext(
          projMod.ChatProjectionSpec,
          projMod.defineChatProjectionPure({ views: projViews }),
          {
            crossViews: {
              'hub/ui': [{ messages: [], pendingMessageId: null }],
              'composer/ui': [{ draft: '' }],
              // intentionally omitted 'roles/ui'
            },
          },
        ),
      /reads 'roles\/ui', which is missing from crossViews\/group/,
    );

    // Non-deterministic view in stateless projection MUST be caught and rejected!
    let impuritySeq = 0;
    await assert.rejects(
      () =>
        autoVerifyContext(
          projMod.ChatProjectionSpec,
          {
            views: {
              canClear: () => false,
              ui: () => ({
                messages: [`nondet-${++impuritySeq}`],
                draft: '',
                profileId: 'claude',
                pendingMessageId: null,
                canCancel: false,
              }),
            },
          },
          {
            crossViews: {
              'hub/ui': [{ messages: [], pendingMessageId: null }],
              'composer/ui': [{ draft: '' }],
              'roles/ui': [{ profileId: 'claude' }],
            },
          },
        ),
      /Non-deterministic view 'ui'/,
    );

    // Missing view handler in stateless projection MUST throw loudly (never silently pass on null === null!)
    await assert.rejects(
      () =>
        autoVerifyContext(projMod.ChatProjectionSpec, { views: { canClear: () => false } }, {
          crossViews: {
            'hub/ui': [{ messages: [], pendingMessageId: null }],
            'composer/ui': [{ draft: '' }],
            'roles/ui': [{ profileId: 'claude' }],
          },
        }),
      /Missing view handler in 'chatProjection': expected `views\.ui`/,
    );

    // Guard view returning wrong runtime type (non-boolean field) MUST be caught by autoVerifyContext!
    await assert.rejects(
      () =>
        autoVerifyContext(
          projMod.ChatProjectionSpec,
          {
            views: {
              canClear: () => false,
              ui: () => ({
                messages: [],
                draft: '',
                profileId: 'claude',
                pendingMessageId: null,
                canCancel: 'not-a-bool',
              }),
            },
          },
          {
            crossViews: {
              'hub/ui': [{ messages: [], pendingMessageId: null }],
              'composer/ui': [{ draft: '' }],
              'roles/ui': [{ profileId: 'claude' }],
            },
          },
        ),
      /expected boolean field 'canCancel' on view 'ui'/,
    );

    // Partial crossViews (missing second view on same stub context) MUST fail closed, while
    // per-view invalidation MUST NOT false-fail when an unrelated sibling view on the same upstream advances!
    const multiViewSpec = {
      name: 'splitReads',
      inFacts: [],
      commands: [],
      machines: [],
      effects: [],
      resources: [],
      views: [
        { name: 'onlyUi', isPub: true, reads: [{ kind: 'cross' as const, context: 'hub', view: 'ui' }] },
      ],
      schemas: { inFacts: {}, crossFacts: {}, effects: {}, resources: {}, data: {}, states: {} },
    };
    await autoVerifyContext(
      multiViewSpec,
      { views: { onlyUi: (reads: Record<string, unknown>) => reads['hub/ui'] } },
      {
        crossViews: {
          'hub/ui': ['static-only'],
          'hub/status': ['s1', 's2', 's3'], // sibling view advances while hub/ui stays static
        },
      },
    );
    await assert.rejects(
      () =>
        autoVerifyContext(
          multiViewSpec,
          { views: { onlyUi: (reads: Record<string, unknown>) => reads['hub/ui'] } },
          {
            crossViews: {
              'hub/status': ['s1', 's2'], // hub registered, but hub/ui omitted!
            },
          },
        ),
      /View 'hub\/ui' is missing from crossViews/,
    );

    group.dispose();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('mutateSnapshotVariants optimization: 300-field struct benchmark < 5s, late-field catch, tautology rejection, and named struct valueSamples', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');

  const repoRoot = resolve(import.meta.dirname, '../../..');
  const bin = join(repoRoot, 'target/release/machine');
  const runtimeEntry = join(repoRoot, 'libs/runtime/index.ts');
  const tmp = mkdtempSync(join(tmpdir(), 'machine-bigstruct-'));

  try {
    // Generate a 300-field struct `HugeView` with nested sub-structs and arrays
    const fieldLines: string[] = [];
    for (let i = 0; i < 296; i++) {
      if (i % 5 === 0) fieldLines.push(`    f${i}: bool,`);
      else if (i % 5 === 1) fieldLines.push(`    f${i}: u64,`);
      else if (i % 5 === 2) fieldLines.push(`    f${i}: string,`);
      else if (i % 5 === 3) fieldLines.push(`    f${i}: SubRow[],`);
      else fieldLines.push(`    f${i}: string?,`);
    }
    fieldLines.push('    f296: u64,');
    fieldLines.push('    f297: string,');
    fieldLines.push('    f298: bool,');
    fieldLines.push('    f299: u64,');

    const src = `
context bigViewCtx (layer: domain) {
  struct SubRow {
    id: string,
    title: string,
    detail: string,
    active: bool,
    score: u64,
  }

  struct HugeView {
${fieldLines.join('\n')}
  }

  in setDraft(value: string)
  in setCount(n: u64)
  in setView(view: HugeView)
  in clearView

  machine shell {
    data {
      view: HugeView? = null,
      draft: string = "",
      count: u64 = 0,
      acceptedEventId: string = "",
    }
    states initial ready {
      ready {
        on setDraft
        on setCount
        on setView
        on clearView set { view: null }
      }
    }
    property "setDraft always updates draft"
    property "count is always non-negative"
    property "view late field f286 is non-negative when view present"
    property "view tail field f299 is non-negative when view present"
  }
}
`;
    const file = join(tmp, 'bigViewCtx.machine');
    writeFileSync(file, src, 'utf8');
    execFileSync(
      bin,
      ['build', '--emit', 'ts', '--runtime', runtimeEntry, '--out', tmp, file],
      { cwd: repoRoot, stdio: 'pipe' },
    );

    const mod = await import(pathToFileURL(join(tmp, 'bigViewCtx.gen.ts')).href);
    const makeSampleView = (seedNum: number): Record<string, unknown> => {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < 296; i++) {
        if (i % 5 === 0) obj[`f${i}`] = seedNum % 2 === 0;
        else if (i % 5 === 1) obj[`f${i}`] = seedNum + i;
        else if (i % 5 === 2) obj[`f${i}`] = `s-${seedNum}-${i}`;
        else if (i % 5 === 3) obj[`f${i}`] = [{ id: `r-${i}`, title: 't', detail: 'd', active: true, score: seedNum }];
        else obj[`f${i}`] = null;
      }
      obj.f296 = seedNum;
      obj.f297 = `tail-${seedNum}`;
      obj.f298 = seedNum > 0;
      obj.f299 = seedNum + 10;
      return obj;
    };

    const pure = {
      shell: {
        ready: {
          setDraft(_s: unknown, ev: { value: string; $id: string }, data: { draft: string; acceptedEventId: string }) {
            data.draft = ev.value;
            data.acceptedEventId = ev.$id;
          },
          setCount(_s: unknown, ev: { n: number }, data: { count: number }) {
            data.count = Math.max(0, ev.n);
          },
          setView(_s: unknown, ev: { view: Record<string, unknown> }, data: { view: Record<string, unknown> | null }) {
            data.view = {
              ...ev.view,
              f286: Math.max(0, Number(ev.view.f286 ?? 0)),
              f299: Math.max(0, Number(ev.view.f299 ?? 0)),
            };
          },
        },
        properties: {
          'setDraft always updates draft'(
            _b: unknown,
            after: { shellData: { draft: string } },
            ev: { type: string; value?: string },
          ) {
            return ev.type !== 'setDraft' || after.shellData.draft === ev.value;
          },
          'count is always non-negative'(_b: unknown, after: { shellData: { count: number } }) {
            return after.shellData.count >= 0;
          },
          'view late field f286 is non-negative when view present'(
            _b: unknown,
            after: { shellData: { view: Record<string, unknown> | null } },
          ) {
            return after.shellData.view === null || Number(after.shellData.view.f286) >= 0;
          },
          'view tail field f299 is non-negative when view present'(
            _b: unknown,
            after: { shellData: { view: Record<string, unknown> | null } },
          ) {
            return after.shellData.view === null || Number(after.shellData.view.f299) >= 0;
          },
        },
      },
    };

    // 1. Unsampled 300-field struct (500 steps, 4 properties including late interior f286 & tail f299): must be < 5s!
    const t0 = performance.now();
    const report = await autoVerifyContext(mod.BigViewCtxSpec, pure, {
      steps: 500,
      seed: 42,
      checkVacuity: true,
    });
    const elapsedUnsampled = performance.now() - t0;
    assert.ok(
      elapsedUnsampled < 5000,
      `300-field unsampled autoVerifyContext exceeded 5s budget: ${elapsedUnsampled.toFixed(1)}ms`,
    );
    for (const [prop, catches] of Object.entries(report.propertyMutationCatches)) {
      assert.ok(catches >= 1, `expected >= 1 catch for "${prop}", got ${catches}`);
    }

    // 2. Tautology `() => true` on 300-field struct MUST still be rejected fast (< 5s)!
    const bogusPure = {
      shell: {
        ...pure.shell,
        properties: {
          ...pure.shell.properties,
          'count is always non-negative': () => true,
        },
      },
    };
    const t1 = performance.now();
    await assert.rejects(
      () => autoVerifyContext(mod.BigViewCtxSpec, bogusPure, { steps: 200, seed: 42, checkVacuity: true }),
      /Vacuous property detected.*count is always non-negative/,
    );
    const elapsedVacuous = performance.now() - t1;
    assert.ok(
      elapsedVacuous < 5000,
      `300-field vacuity rejection exceeded 5s budget: ${elapsedVacuous.toFixed(1)}ms`,
    );

    // 3. Named struct `valueSamples: { HugeView: [goodSample, badSample] }` respected in BOTH synthesis and mutation!
    const goodSample = Object.freeze(makeSampleView(5));
    const badSample = Object.freeze({ ...makeSampleView(1), f286: -7, f299: -3 });
    const observedSynthesizedViews = new Set<unknown>();
    const sampledPure = {
      shell: {
        ready: {
          ...pure.shell.ready,
          setView(_s: unknown, ev: { view: Record<string, unknown> }, data: { view: Record<string, unknown> | null }) {
            observedSynthesizedViews.add(ev.view);
            data.view = goodSample;
          },
        },
        properties: pure.shell.properties,
      },
    };
    const t2 = performance.now();
    const sampledReport = await autoVerifyContext(mod.BigViewCtxSpec, sampledPure, {
      steps: 400,
      seed: 99,
      checkVacuity: true,
      valueSamples: {
        HugeView: [goodSample, badSample],
      },
    });
    const elapsedSampled = performance.now() - t2;
    assert.ok(
      elapsedSampled < 2000,
      `300-field named-struct valueSamples autoVerifyContext exceeded 2s budget: ${elapsedSampled.toFixed(1)}ms`,
    );
    assert.ok(observedSynthesizedViews.size > 0, 'expected setView to receive synthesized HugeView samples');
    for (const v of observedSynthesizedViews) {
      assert.ok(
        v === goodSample || v === badSample,
        'named struct valueSamples must supply exact caller samples during synthesis',
      );
    }
    for (const [prop, catches] of Object.entries(sampledReport.propertyMutationCatches)) {
      assert.ok(catches >= 1, `expected >= 1 catch with named struct valueSamples for "${prop}", got ${catches}`);
    }

    // 4. 1-element valueSamples: [goodSample] falls back cleanly to lazy bounded struct field mutation when v === goodSample!
    const singleSampleReport = await autoVerifyContext(mod.BigViewCtxSpec, sampledPure, {
      steps: 400,
      seed: 101,
      checkVacuity: true,
      valueSamples: {
        HugeView: [goodSample],
      },
    });
    for (const [prop, catches] of Object.entries(singleSampleReport.propertyMutationCatches)) {
      assert.ok(catches >= 1, `expected >= 1 catch with 1-element valueSamples fallback for "${prop}", got ${catches}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 1A conformance: multi-instance identity, trace replay isolation, pre-commit property rollback, and bus cycle guard', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');

  const repoRoot = resolve(import.meta.dirname, '../../..');
  const bin = join(repoRoot, 'target/release/machine');
  const runtimeEntry = join(repoRoot, 'libs/runtime/index.ts');
  const tmp = mkdtempSync(join(tmpdir(), 'machine-phase1a-'));

  try {
    const src = `
context panelNav (layer: ui) {
  in select(path: string)
  in startRename(path: string)
  in setCount(count: u64)
  in cancelRename

  pub fact selected(emitPath: string)

  machine flow {
    data {
      emitPath: string = ""
      count: u64 = 0
    }

    states initial browsing {
      browsing {
        on select -> stay emit pub selected(emitPath)
        on startRename -> renaming
        on setCount -> stay emit pub selected(emitPath)
      }
      renaming(path: string = "") {
        on cancelRename -> browsing
      }
    }

    property "count stays at most 10"
  }

  pub view ui: string reads flow
}
`;
    const mfile = join(tmp, 'panelNav.machine');
    writeFileSync(mfile, src, 'utf8');
    execFileSync(bin, ['build', '--emit', 'ts', '--runtime', runtimeEntry, '--out', tmp, mfile], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
    const mod = await import(pathToFileURL(join(tmp, 'panelNav.gen.ts')).href);

    const makePure = () => ({
      flow: {
        browsing: {
          select(_s: unknown, ev: { path: string }, next: { stay: () => unknown }, data: { emitPath: string }) {
            data.emitPath = ev.path;
            return next.stay();
          },
          startRename(_s: unknown, ev: { path: string }, next: { renaming: (f: { path: string }) => unknown }) {
            return next.renaming({ path: ev.path });
          },
          setCount(
            _s: unknown,
            ev: { count: number },
            next: { stay: () => unknown },
            data: { emitPath: string; count: number },
          ) {
            data.count = ev.count;
            data.emitPath = `count:${ev.count}`;
            return next.stay();
          },
        },
        renaming: {
          cancelRename(_s: unknown, _ev: unknown, next: { browsing: () => unknown }) {
            return next.browsing();
          },
        },
        properties: {
          'count stays at most 10'(
            _before: unknown,
            after: { flowData: { count: number } },
          ) {
            return after.flowData.count <= 10;
          },
        },
      },
      views: {
        ui: (st: { state: string }, data: { emitPath: string; count: number }) =>
          `${st.state}:${data.emitPath}:${data.count}`,
      },
    });

    // 1. Two concurrent instances in one MachineGroup get distinct instanceKey, mountGeneration, bus meta, and trace identity
    const group = createMachineGroup({ maxTraceEvents: 50 });
    const seenPubs: Array<{ fact: string; payload: Record<string, unknown>; meta: unknown }> = [];
    const unsubBus = group.bus.subscribe((fact, payload, meta) => {
      seenPubs.push({ fact, payload, meta });
    });

    const a = mod.createPanelNavContext({ pure: makePure(), group, enforceProperties: true });
    const b = mod.createPanelNavContext({ pure: makePure(), group, enforceProperties: true });
    assert.equal(a.instanceKey, 'panelNav');
    assert.equal(b.instanceKey, 'panelNav#2');
    assert.ok(b.mountGeneration > a.mountGeneration, 'mountGeneration must strictly increase');
    assert.equal(a.inspect().instanceKey, 'panelNav');
    assert.equal(b.inspect().instanceKey, 'panelNav#2');

    const revA0 = a.getCommitRevision();
    const epochA0 = a.getStateEpoch();
    a.in.select({ path: 'left.pc' });
    b.in.select({ path: 'right.pc' });
    assert.equal(a.getCommitRevision(), revA0 + 1, 'accepted stay bumps commitRevision');
    assert.equal(a.getStateEpoch(), epochA0, 'accepted stay does NOT bump stateEpoch');

    assert.equal(seenPubs.length, 2);
    assert.equal((seenPubs[0].meta as { sourceInstance: string }).sourceInstance, 'panelNav');
    assert.equal((seenPubs[1].meta as { sourceInstance: string }).sourceInstance, 'panelNav#2');
    assert.equal(
      (seenPubs[0].meta as { mountGeneration: number }).mountGeneration,
      a.mountGeneration,
    );
    assert.equal(
      (seenPubs[1].meta as { mountGeneration: number }).mountGeneration,
      b.mountGeneration,
    );

    // Unmatched/illegal event leaves commitRevision & stateEpoch untouched
    const revB1 = b.getCommitRevision();
    b.in.cancelRename();
    assert.equal(b.getCommitRevision(), revB1, 'illegal event must not bump commitRevision');

    // Trace replay isolates instances accurately!
    const trace = group.exportTrace();
    assert.ok(trace.some((e) => e.context === 'panelNav' && e.type === 'select'));
    assert.ok(trace.some((e) => e.context === 'panelNav#2' && e.type === 'select'));

    const replayGroup = createMachineGroup();
    const ra = mod.createPanelNavContext({ pure: makePure(), group: replayGroup });
    const rb = mod.createPanelNavContext({ pure: makePure(), group: replayGroup });
    replayGroup.replayTrace(trace);
    assert.equal(ra.views.ui(), 'browsing:left.pc:0');
    assert.equal(rb.views.ui(), 'browsing:right.pc:0');
    replayGroup.dispose();

    // 2. Pre-commit property violation rolls back state/data/revision AND emits ZERO publications!
    const pubsBeforeVeto = seenPubs.length;
    const revBeforeVeto = a.getCommitRevision();
    assert.throws(
      () => a.in.setCount({ count: 99 }),
      /Property violated: "count stays at most 10"/,
    );
    assert.equal(a.getCommitRevision(), revBeforeVeto, 'commitRevision must roll back on violation');
    assert.equal(a.views.ui(), 'browsing:left.pc:0', 'data/view must roll back on violation');
    assert.equal(seenPubs.length, pubsBeforeVeto, 'zero publications may leak on property violation');

    // 3. Disposing A and remounting assigns a strictly higher mountGeneration
    const genA = a.mountGeneration;
    a.dispose();
    const a2 = mod.createPanelNavContext({ pure: makePure(), group, instanceKey: 'panelNav' });
    assert.equal(a2.instanceKey, 'panelNav');
    assert.ok(a2.mountGeneration > genA, 'remounted instance must receive a fresh mountGeneration');

    unsubBus();
    group.dispose();

    // 4. Bus cycle guard fails loudly instead of hanging infinitely
    const cyclicGroup = createMachineGroup();
    cyclicGroup.bus.subscribe((fact) => {
      if (fact === 'ping') cyclicGroup.bus.publish('pong', {});
      else if (fact === 'pong') cyclicGroup.bus.publish('ping', {});
    });
    assert.throws(() => cyclicGroup.bus.publish('ping', {}), /Cycle limit exceeded/);
    cyclicGroup.dispose();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('MachineGroup.createScope: lexical reads, shadowing, unregister fallback, scoped bus, shared batch, multi-window trace/replay, cascade dispose', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');

  const repoRoot = resolve(import.meta.dirname, '../../..');
  const bin = join(repoRoot, 'target/release/machine');
  const runtimeEntry = join(repoRoot, 'libs/runtime/index.ts');
  const tmp = mkdtempSync(join(tmpdir(), 'machine-scope-'));

  try {
    writeFileSync(
      join(tmp, 'workspace.machine'),
      `workspace scoped_app {\n  layers [core, ui]\n}\n`,
      'utf8',
    );
    writeFileSync(
      join(tmp, 'hub.machine'),
      `
context hub (layer: core) {
  in setTitle(title: string)
  in broadcast(tag: string)
  pub fact pinged(tag: string)

  machine state {
    data {
      title: string = "init"
    }
    states initial ready {
      ready {
        on setTitle set { title: ev.title }
        on broadcast -> stay emit pub pinged(tag)
      }
    }
  }

  pub view ui: string reads state
}
`,
      'utf8',
    );
    writeFileSync(
      join(tmp, 'shell.machine'),
      `
context shell (layer: ui, allow: [hub]) {
  in setFocus(label: string)
  in interact(tag: string)
  pub fact interacted(tag: string)

  machine state {
    data {
      focus: string = "none"
      lastHubPing: string = ""
    }
    states initial ready {
      ready {
        on setFocus set { focus: ev.label }
        on interact -> stay emit pub interacted(tag)
        on hub/pinged set { lastHubPing: ev.tag }
      }
    }
  }

  pub view ui: string reads state
}
`,
      'utf8',
    );
    writeFileSync(
      join(tmp, 'diffPanel.machine'),
      `
context diffPanel (layer: ui, allow: [hub, shell]) {
  in setDraft(text: string)

  machine state {
    data {
      draft: string = ""
      interactions: u64 = 0
      hubPings: u64 = 0
    }
    states initial ready {
      ready {
        on setDraft set { draft: ev.text }
        on shell/interacted
        on hub/pinged
      }
    }
  }

  pub view ui: string reads state, hub/ui, shell/ui
}
`,
      'utf8',
    );

    execFileSync(
      bin,
      [
        'build',
        '--emit',
        'ts',
        '--runtime',
        runtimeEntry,
        '--out',
        tmp,
        join(tmp, 'workspace.machine'),
        join(tmp, 'hub.machine'),
        join(tmp, 'shell.machine'),
        join(tmp, 'diffPanel.machine'),
      ],
      { cwd: repoRoot, stdio: 'pipe' },
    );

    const hubMod = await import(pathToFileURL(join(tmp, 'hub.gen.ts')).href);
    const shellMod = await import(pathToFileURL(join(tmp, 'shell.gen.ts')).href);
    const diffMod = await import(pathToFileURL(join(tmp, 'diffPanel.gen.ts')).href);

    const hubPure = {
      state: { ready: { broadcast: (_s: unknown, _ev: unknown, next: { stay: () => unknown }) => next.stay() } },
      views: { ui: (_s: unknown, d: { title: string }) => d.title },
    };
    const shellPure = {
      state: { ready: { interact: (_s: unknown, _ev: unknown, next: { stay: () => unknown }) => next.stay() } },
      views: { ui: (_s: unknown, d: { focus: string; lastHubPing: string }) => `${d.focus}[${d.lastHubPing}]` },
    };
    const diffPure = {
      state: {
        ready: {
          'shell/interacted': (_s: unknown, _ev: unknown, d: { interactions: number }) => {
            d.interactions += 1;
          },
          'hub/pinged': (_s: unknown, _ev: unknown, d: { hubPings: number }) => {
            d.hubPings += 1;
          },
        },
      },
      views: {
        ui: (reads: {
          state: { data: { draft: string; interactions: number; hubPings: number } };
          'hub/ui': string;
          'shell/ui': string;
        }) =>
          `${reads['hub/ui']}|${reads['shell/ui']}|${reads.state.data.draft}|i=${reads.state.data.interactions}|p=${reads.state.data.hubPings}`,
      },
    };

    const root = createMachineGroup({ maxTraceEvents: 100 });
    assert.equal(root.scopeId, '');
    assert.equal(root.parent, null);

    // Invalid scope IDs & active duplicates throw loudly
    assert.throws(() => root.createScope({ id: '' }), /Invalid scope id/);
    assert.throws(() => root.createScope({ id: 'a/b' }), /Invalid scope id/);

    const hub = hubMod.createHubContext({ pure: hubPure, group: root });
    const win1 = root.createScope({ id: 'win-1' });
    const win2 = root.createScope({ id: 'win-2' });
    assert.equal(win1.scopeId, 'win-1');
    assert.equal(win1.parent, root);
    assert.throws(() => root.createScope({ id: 'win-1' }), /Active child scope 'win-1' already exists/);

    // Window 1 registers shell THEN diffPanel; Window 2 registers diffPanel BEFORE shell (order-independent!)
    const s1 = shellMod.createShellContext({ pure: shellPure, group: win1 });
    const d1 = diffMod.createDiffPanelContext({ pure: diffPure, group: win1 });
    const d2 = diffMod.createDiffPanelContext({ pure: diffPure, group: win2 });
    const s2 = shellMod.createShellContext({ pure: shellPure, group: win2 });

    assert.equal(hub.instanceKey, 'hub');
    assert.equal(s1.instanceKey, 'win-1/shell');
    assert.equal(d1.instanceKey, 'win-1/diffPanel');
    assert.equal(s2.instanceKey, 'win-2/shell');
    assert.equal(d2.instanceKey, 'win-2/diffPanel');
    assert.equal(win1.getContext('shell')?.instanceKey, 'win-1/shell');
    assert.equal(win2.getContext('shell')?.instanceKey, 'win-2/shell');
    assert.equal(win1.getContext('hub')?.instanceKey, 'hub');
    assert.equal(root.getContext('shell'), undefined);

    // 1. Lexical reads isolation: Window 1 edits NEVER affect Window 2, and vice versa
    let d1Invalidations = 0;
    let d2Invalidations = 0;
    d1.subscribeView('ui', () => { d1Invalidations += 1; });
    d2.subscribeView('ui', () => { d2Invalidations += 1; });

    s1.in.setFocus({ label: 'fileA.ts' });
    s2.in.setFocus({ label: 'fileB.ts' });
    assert.equal(d1.views.ui(), 'init|fileA.ts[]||i=0|p=0');
    assert.equal(d2.views.ui(), 'init|fileB.ts[]||i=0|p=0');
    assert.equal(d1Invalidations, 1);
    assert.equal(d2Invalidations, 1);

    // 2. Scoped bus isolation:
    //    - win-1 shell/interacted reaches ONLY win-1/diffPanel (never win-2, never root)
    //    - root hub/pinged reaches BOTH win-1 AND win-2
    let rootSawShellInteract = false;
    const unsubRootBus = root.bus.subscribe((fact) => {
      if (fact === 'shell/interacted') rootSawShellInteract = true;
    });
    s1.in.interact({ tag: 'click-1' });
    assert.equal(rootSawShellInteract, false, 'child scope bus facts must NOT leak upward to parent');
    assert.equal(d1.views.ui(), 'init|fileA.ts[]||i=1|p=0');
    assert.equal(d2.views.ui(), 'init|fileB.ts[]||i=0|p=0', 'win-1 facts must NOT leak into win-2');

    hub.in.broadcast({ tag: 'sync-9' });
    assert.equal(d1.views.ui(), 'init|fileA.ts[sync-9]||i=1|p=1');
    assert.equal(d2.views.ui(), 'init|fileB.ts[sync-9]||i=0|p=1');
    unsubRootBus();

    // 3. Shared root atomic batch() across parent + child scope flushes ONCE per listener
    let rootSubCalls = 0;
    let win1SubCalls = 0;
    let d1BatchViewCalls = 0;
    root.subscribe(() => { rootSubCalls += 1; });
    win1.subscribe(() => { win1SubCalls += 1; });
    d1.subscribeView('ui', () => { d1BatchViewCalls += 1; });

    root.batch(() => {
      hub.in.setTitle({ title: 'v2' });
      s1.in.setFocus({ label: 'fileA2.ts' });
      d1.in.setDraft({ text: 'fix bug' });
    });
    assert.equal(rootSubCalls, 1, 'root inspector must flush ONCE across batched parent+child commits');
    assert.equal(win1SubCalls, 1, 'child scope must flush ONCE across batched commits');
    assert.equal(d1BatchViewCalls, 1, 'diamond view dependency must flush ONCE per batch');
    assert.equal(d1.views.ui(), 'v2|fileA2.ts[sync-9]|fix bug|i=1|p=1');
    assert.equal(d2.views.ui(), 'v2|fileB.ts[sync-9]||i=0|p=1');

    // 4. Unified root inspect() & multi-window trace export + deterministic replay
    const rootSnap = root.inspect();
    assert.deepEqual(
      Object.keys(rootSnap).sort(),
      ['hub', 'win-1/diffPanel', 'win-1/shell', 'win-2/diffPanel', 'win-2/shell'],
    );
    assert.deepEqual(Object.keys(win1.inspect()).sort(), ['diffPanel', 'shell']);

    const fullTrace = root.exportTrace();
    const win1Trace = win1.exportTrace();
    assert.ok(win1Trace.some((e) => e.context === 'hub'));
    assert.ok(win1Trace.some((e) => e.context === 'win-1/shell' && e.scope === 'win-1'));
    assert.ok(!win1Trace.some((e) => e.scope === 'win-2'), 'win-1 trace must exclude sibling win-2 events');

    const replayRoot = createMachineGroup();
    const rHub = hubMod.createHubContext({ pure: hubPure, group: replayRoot });
    const rWin1 = replayRoot.createScope({ id: 'win-1' });
    const rWin2 = replayRoot.createScope({ id: 'win-2' });
    const rS1 = shellMod.createShellContext({ pure: shellPure, group: rWin1 });
    const rD1 = diffMod.createDiffPanelContext({ pure: diffPure, group: rWin1 });
    const rS2 = shellMod.createShellContext({ pure: shellPure, group: rWin2 });
    const rD2 = diffMod.createDiffPanelContext({ pure: diffPure, group: rWin2 });
    replayRoot.replayTrace(fullTrace);
    assert.equal(rHub.views.ui(), 'v2');
    assert.equal(rS1.views.ui(), 'fileA2.ts[sync-9]');
    assert.equal(rD1.views.ui(), 'v2|fileA2.ts[sync-9]|fix bug|i=1|p=1');
    assert.equal(rS2.views.ui(), 'fileB.ts[sync-9]');
    assert.equal(rD2.views.ui(), 'v2|fileB.ts[sync-9]||i=0|p=1');
    replayRoot.dispose();

    // 5. Shadowing & unregister fallback (child shadows parent hub, then disposes and falls back cleanly!)
    const shadowHub = hubMod.createHubContext({ pure: hubPure, group: win2 });
    shadowHub.in.setTitle({ title: 'local-shadow' });
    assert.equal(d2.views.ui(), 'local-shadow|fileB.ts[sync-9]||i=0|p=1', 'child hub must shadow parent hub');
    assert.equal(d1.views.ui(), 'v2|fileA2.ts[sync-9]|fix bug|i=1|p=1', 'sibling win-1 must remain bound to parent hub');
    shadowHub.dispose();
    assert.equal(d2.views.ui(), 'v2|fileB.ts[sync-9]||i=0|p=1', 'disposing shadow must fall back to parent hub');

    // 6. Disposing Window 1 leaves Window 2 + root intact; post-dispose register/createScope fail loudly; scope id reusable with higher mountGeneration
    const prevGen = s1.mountGeneration;
    win1.dispose();
    assert.throws(() => win1.createScope({ id: 'sub' }), /disposed scope/);
    assert.throws(() => shellMod.createShellContext({ pure: shellPure, group: win1 }), /disposed scope/);
    assert.equal(d2.views.ui(), 'v2|fileB.ts[sync-9]||i=0|p=1', 'closing Window 1 must NEVER orphan Window 2');
    assert.deepEqual(Object.keys(root.inspect()).sort(), ['hub', 'win-2/diffPanel', 'win-2/shell']);

    const win1Reopened = root.createScope({ id: 'win-1' });
    const s1Reopened = shellMod.createShellContext({ pure: shellPure, group: win1Reopened });
    assert.equal(s1Reopened.instanceKey, 'win-1/shell');
    assert.ok(s1Reopened.mountGeneration > prevGen, 'reopened scope context must get strictly higher mountGeneration');

    // 7. Nested scope causal exportTrace, scoped clearTrace isolation, instanceKey '/' rejection, and unified root cycle guard
    const tabA = win1Reopened.createScope({ id: 'tab-a' });
    assert.equal(tabA.scopeId, 'win-1/tab-a');
    assert.throws(
      () => shellMod.createShellContext({ pure: shellPure, group: root, instanceKey: 'win-1/shell' }),
      /Invalid instanceKey/,
    );
    const tabDiff = diffMod.createDiffPanelContext({ pure: diffPure, group: tabA });
    s1Reopened.in.setFocus({ label: 'parent-focus' });
    tabDiff.in.setDraft({ text: 'tab-draft' });
    const tabTrace = tabA.exportTrace();
    assert.ok(tabTrace.some((e) => e.context === 'hub'), 'nested scope trace must include root events');
    assert.ok(tabTrace.some((e) => e.context === 'win-1/shell'), 'nested scope trace must include ancestor scope events');
    assert.ok(tabTrace.some((e) => e.context === 'win-1/tab-a/diffPanel'), 'nested scope trace must include own events');
    assert.ok(!tabTrace.some((e) => e.scope === 'win-2'), 'nested scope trace must exclude sibling window events');
    tabA.clearTrace();
    assert.ok(!root.exportTrace().some((e) => e.scope === 'win-1/tab-a'), 'scoped clearTrace removes own scope events');
    assert.ok(root.exportTrace().some((e) => e.context === 'hub'), 'scoped clearTrace must NOT wipe root trace');
    assert.ok(root.exportTrace().some((e) => e.scope === 'win-2'), 'scoped clearTrace must NOT wipe sibling window trace');
    const nestedCycleRoot = createMachineGroup();
    const nestedChild = nestedCycleRoot.createScope({ id: 'w' });
    nestedChild.bus.subscribe((fact) => {
      if (fact === 'a') nestedChild.bus.publish('b', {});
      else if (fact === 'b') nestedChild.bus.publish('a', {});
    });
    assert.throws(() => nestedCycleRoot.bus.publish('a', {}), /Cycle limit exceeded/);
    nestedCycleRoot.dispose();

    // 8. Atomic child dispose (all child runtimes disposed BEFORE parent listener fires) + parent cascade dispose without spurious parent listener fire
    const orderRoot = createMachineGroup();
    const parentCtx = hubMod.createHubContext({ pure: hubPure, group: orderRoot });
    const orderChild = orderRoot.createScope({ id: 'child' });
    const childCtx = shellMod.createShellContext({ pure: shellPure, group: orderChild });
    let childDisposedWhenParentNotified = false;
    let parentNotifyCalls = 0;
    orderRoot.subscribe(() => {
      parentNotifyCalls += 1;
      childDisposedWhenParentNotified = childCtx.inspect().disposed;
    });
    orderChild.dispose();
    assert.equal(parentNotifyCalls, 1);
    assert.equal(childDisposedWhenParentNotified, true, 'child runtime must be disposed BEFORE parent listener fires');
    const orderChild2 = orderRoot.createScope({ id: 'child2' });
    const childCtx2 = shellMod.createShellContext({ pure: shellPure, group: orderChild2 });
    const callsBeforeRootDispose = parentNotifyCalls;
    orderRoot.dispose();
    assert.equal(childCtx2.inspect().disposed, true);
    assert.equal(parentCtx.inspect().disposed, true);
    assert.equal(orderRoot.size(), 0);
    assert.equal(parentNotifyCalls, callsBeforeRootDispose, 'root.dispose() must not spuriously fire root listeners mid-teardown');

    root.dispose();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('StepOutcome TS parity, transition when guards, dynamic canAccept, guarded keyed ghost suppression, and autoVerifyContext with crossViews', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');

  const repoRoot = resolve(import.meta.dirname, '../../..');
  const bin = join(repoRoot, 'target/release/machine');
  const runtimeEntry = join(repoRoot, 'libs/runtime/index.ts');
  const tmp = mkdtempSync(join(tmpdir(), 'machine-when-'));

  try {
    writeFileSync(
      join(tmp, 'workspace.machine'),
      `workspace guarded_app {\n  layers [core, ui]\n}\n`,
      'utf8',
    );
    writeFileSync(
      join(tmp, 'diffs.machine'),
      `
context diffs (layer: core) {
  struct DiffsView {
    ready: bool,
    nodeId: string,
  }

  in setReady(ready: bool, nodeId: string)

  machine state {
    data {
      ready: bool = false
      nodeId: string = "n1"
    }
    states initial active {
      active {
        on setReady set { ready: ev.ready, nodeId: ev.nodeId }
      }
    }
  }

  pub view ui: DiffsView reads state
}
`,
      'utf8',
    );
    writeFileSync(
      join(tmp, 'zenDiff.machine'),
      `
context zenDiff (layer: ui, allow: [diffs]) {
  struct PanelUi {
    phase: string,
    message: string,
    canRequest: bool,
    canConfirm: bool,
  }

  in requestCommit
  in setMessage(value: string)
  in confirmCommit
  in cancelCommit
  in pingHost
  in startItem(itemId: string)

  machine flow {
    data {
      message: string = ""
    }

    states initial browsing {
      browsing {
        on requestCommit when ui.canRequest -> confirming
        on notifyHost.ok | notifyHost.fail -> stay
      }
      confirming {
        on setMessage set { message: ev.value }
        on confirmCommit when ui.canConfirm -> browsing set { message: "" }
        on cancelCommit -> browsing
      }
    }

    property "confirming only accepts confirm when non-empty message"
  }

  machine items (each itemId: string) {
    states initial idle {
      idle {
        on startItem when ui.canRequest -> active
      }
      active {}
    }
  }

  effect notifyHost (in: flow.browsing, concurrency: latest) {
    on pingHost
    ok ()
    fail ()
  }

  pub view ui: PanelUi reads flow, diffs/ui
}
`,
      'utf8',
    );

    execFileSync(
      bin,
      [
        'build',
        '--emit',
        'ts',
        '--runtime',
        runtimeEntry,
        '--out',
        tmp,
        join(tmp, 'workspace.machine'),
        join(tmp, 'diffs.machine'),
        join(tmp, 'zenDiff.machine'),
      ],
      { cwd: repoRoot, stdio: 'pipe' },
    );

    const diffsMod = await import(pathToFileURL(join(tmp, 'diffs.gen.ts')).href);
    const zenDiffMod = await import(pathToFileURL(join(tmp, 'zenDiff.gen.ts')).href);

    const diffsPure = {
      state: {},
      views: {
        ui: (_s: unknown, d: { ready: boolean; nodeId: string }) => ({ ready: d.ready, nodeId: d.nodeId }),
      },
    };
    const zenDiffPure = {
      flow: {
        browsing: {},
        confirming: {},
        properties: {
          'confirming only accepts confirm when non-empty message'(
            before: { flow: { state: string }; flowData: { message: string } },
            after: { flow: { state: string }; flowData: { message: string } },
            ev: { type: string },
          ) {
            if (ev.type === 'confirmCommit' && before.flow.state === 'confirming') {
              if (before.flowData.message.trim().length === 0) {
                return after.flow.state === 'confirming';
              }
              return after.flow.state === 'confirming' || after.flowData.message === '';
            }
            return true;
          },
        },
      },
      items: { idle: {}, active: {} },
      views: {
        ui: (reads: {
          flow: { state: { state: string }; data: { message: string } };
          'diffs/ui': { ready: boolean; nodeId: string };
        }) => ({
          phase: reads.flow.state.state,
          message: reads.flow.data.message,
          canRequest: reads['diffs/ui'].ready && reads.flow.state.state === 'browsing',
          canConfirm:
            reads['diffs/ui'].ready &&
            reads.flow.state.state === 'confirming' &&
            reads.flow.data.message.trim().length > 0,
        }),
      },
    };

    const root = createMachineGroup();
    const diffs = diffsMod.createDiffsContext({ pure: diffsPure, group: root });
    const win = root.createScope({ id: 'win-1' });
    const seenOutcomes: Array<{ type: string; outcome: string; rev: number; epoch: number }> = [];
    let hostPings = 0;
    let resolveHostPing: (() => void) | null = null;

    const panel = zenDiffMod.createZenDiffContext({
      pure: zenDiffPure,
      group: win,
      enforceProperties: true,
      io: {
        effects: {
          notifyHost: (_input: unknown, ctx: { ok: () => unknown }) => {
            hostPings += 1;
            return new Promise((resolve) => {
              resolveHostPing = () => resolve(ctx.ok());
            });
          },
        },
      },
      onEvent: (ev: { type: string }, _st: unknown, meta: { outcome: string; commitRevision: number; stateEpoch: number }) => {
        seenOutcomes.push({ type: ev.type, outcome: meta.outcome, rev: meta.commitRevision, epoch: meta.stateEpoch });
      },
    });

    // 1. Guard false: canAccept === false, dispatch -> rejected_illegal, commitRevision unchanged, keyed machine does NOT ghost-create!
    assert.equal(panel.canAccept('requestCommit'), false);
    assert.equal(panel.canAccept('startItem', 'item-1'), false);
    const rev0 = panel.getCommitRevision();
    panel.in.requestCommit();
    assert.equal(panel.views.ui().phase, 'browsing');
    assert.equal(panel.getCommitRevision(), rev0, 'guarded rejection must NOT bump commitRevision');
    assert.equal(panel.getLastStep()?.outcome, 'rejected_illegal');

    panel.in.startItem({ itemId: 'item-1' });
    assert.deepEqual(Object.keys(panel.getSnapshot().items), [], 'blocked initial when guard must NOT create ghost keyed instance');
    assert.equal(panel.getLastStep()?.outcome, 'rejected_illegal');

    // 2. Effect-only event in browsing -> accepted_effect_only + commitRevision bumps (stateEpoch unchanged)
    const revBeforeFx = panel.getCommitRevision();
    const epochBeforeFx = panel.getStateEpoch();
    panel.in.pingHost();
    assert.equal(hostPings, 1);
    assert.equal(panel.getLastStep()?.outcome, 'accepted_effect_only');
    assert.equal(panel.getCommitRevision(), revBeforeFx + 1);
    assert.equal(panel.getStateEpoch(), epochBeforeFx);

    // 3. Upstream diffs/ui becomes ready -> canAccept flips to true dynamically -> accepted_transition!
    diffs.in.setReady({ ready: true, nodeId: 'n1' });
    assert.equal(panel.canAccept('requestCommit'), true);
    assert.equal(panel.canAccept('startItem', 'item-1'), true);
    panel.in.requestCommit();
    assert.equal(panel.views.ui().phase, 'confirming');
    assert.equal(panel.getLastStep()?.outcome, 'accepted_transition');

    // Late settle of aborted browsing-scoped notifyHost does NOT disturb confirming state
    resolveHostPing?.();
    await Promise.resolve();
    assert.equal(panel.views.ui().phase, 'confirming');

    // 4. In confirming: confirmCommit blocked while message is empty -> rejected_illegal
    assert.equal(panel.canAccept('confirmCommit'), false);
    panel.in.confirmCommit();
    assert.equal(panel.views.ui().phase, 'confirming');
    assert.equal(panel.getLastStep()?.outcome, 'rejected_illegal');

    // 5. Type message -> accepted_stay -> canAccept('confirmCommit') flips true -> accepted_transition back to browsing
    panel.in.setMessage({ value: 'ship it' });
    assert.equal(panel.getLastStep()?.outcome, 'accepted_stay');
    assert.equal(panel.canAccept('confirmCommit'), true);
    panel.in.confirmCommit();
    assert.equal(panel.views.ui().phase, 'browsing');
    assert.equal(panel.views.ui().message, '');
    assert.equal(panel.getLastStep()?.outcome, 'accepted_transition');

    // Verify onEvent received exact StepMeta outcomes
    assert.ok(seenOutcomes.some((e) => e.type === 'requestCommit' && e.outcome === 'rejected_illegal'));
    assert.ok(seenOutcomes.some((e) => e.type === 'pingHost' && e.outcome === 'accepted_effect_only'));
    assert.ok(seenOutcomes.some((e) => e.type === 'requestCommit' && e.outcome === 'accepted_transition'));
    assert.ok(seenOutcomes.some((e) => e.type === 'setMessage' && e.outcome === 'accepted_stay'));

    root.dispose();

    // 6. autoVerifyContext with crossViews stubs exercises transition `when` guards & visits guarded states!
    const report = await autoVerifyContext(zenDiffMod.ZenDiffSpec, zenDiffPure, {
      steps: 400,
      seed: 42,
      crossViews: {
        'diffs/ui': [
          { ready: false, nodeId: 'n1' },
          { ready: true, nodeId: 'n1' },
        ],
      },
      requiredStates: ['flow.browsing', 'flow.confirming', 'items.active'],
    });
    assert.ok(report.visitedStates.includes('flow.confirming'));
    assert.ok(report.visitedStates.includes('items.active'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


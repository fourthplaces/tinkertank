import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createContextRuntime,
  createMachineGroup,
  type RuntimeSpec,
} from '../index.ts';
import { createMachineReactHooks } from '../react.ts';
import { autoVerifyContext, createFakeClock } from '../testing.ts';

test('Phase A: 120fps zero-JSON-clone hot path + selective per-view subscriptions + Uint8Array preservation', () => {
  const group = createMachineGroup();

  // Simulate a 2 MB immutable BookDocument containing a real Uint8Array binary payload
  const binaryBuf = new Uint8Array(1024 * 64);
  binaryBuf[0] = 0xde;
  binaryBuf[1] = 0xad;
  const bigNodes = Array.from({ length: 4000 }, (_, i) => ({
    id: `node-${i}`,
    label: `Layer ${i} with realistic metadata payload string`,
    bounds: { x: i * 10, y: i * 5, w: 120, h: 48 },
  }));
  const initialDoc = Object.freeze({
    title: 'Hero Book',
    bytes: binaryBuf,
    nodes: bigNodes,
  });

  const docSpec: RuntimeSpec = {
    name: 'doc',
    inFacts: ['loaded'],
    machines: [
      {
        name: 'store',
        eachKey: null,
        initialState: 'ready',
        dataDefaults: () => ({ doc: null, version: 0 }),
        rootTransitions: [],
        states: {
          ready: {
            path: 'ready',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [{ events: ['loaded'], targets: [], emitPubs: [] }],
          },
        },
        properties: [],
      },
    ],
    effects: [],
    resources: [],
    views: [
      {
        name: 'activeDoc',
        isPub: true,
        reads: [{ kind: 'local', machine: 'store', state: null }],
      },
    ],
  };

  const docRt = createContextRuntime(docSpec, {
    group,
    enforceProperties: false,
    initialData: { store: { doc: initialDoc, version: 1 } },
    pure: {
      store: {
        ready: {
          loaded(_st: unknown, ev: { doc: typeof initialDoc }, data: { doc: typeof initialDoc | null; version: number }) {
            data.doc = ev.doc;
            data.version += 1;
          },
        },
      },
      views: {
        activeDoc: (_st: unknown, data: { doc: typeof initialDoc | null; version: number }) => ({
          title: data.doc?.title ?? '',
          version: data.version,
          bytes: data.doc?.bytes ?? null,
        }),
      },
    },
  });

  const viewportSpec: RuntimeSpec = {
    name: 'viewport',
    inFacts: ['cameraPanned', 'toolChanged'],
    machines: [
      {
        name: 'camera',
        eachKey: null,
        initialState: 'ready',
        dataDefaults: () => ({ x: 0, y: 0, zoom: 1 }),
        rootTransitions: [],
        states: {
          ready: {
            path: 'ready',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [{ events: ['cameraPanned'], targets: [], emitPubs: [] }],
          },
        },
        properties: [],
      },
      {
        name: 'tool',
        eachKey: null,
        initialState: 'ready',
        dataDefaults: () => ({ active: 'select' }),
        rootTransitions: [],
        states: {
          ready: {
            path: 'ready',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [{ events: ['toolChanged'], targets: [], emitPubs: [] }],
          },
        },
        properties: [],
      },
    ],
    effects: [],
    resources: [],
    views: [
      {
        name: 'cameraView',
        isPub: false,
        reads: [{ kind: 'local', machine: 'camera', state: null }],
      },
      {
        name: 'toolView',
        isPub: false,
        reads: [{ kind: 'local', machine: 'tool', state: null }],
      },
      {
        name: 'hudView',
        isPub: false,
        reads: [
          { kind: 'cross', context: 'doc', view: 'activeDoc' },
          { kind: 'local', machine: 'camera', state: null },
          { kind: 'local', machine: 'tool', state: null },
        ],
      },
    ],
  };

  let toolViewEvaluations = 0;
  const vpRt = createContextRuntime(viewportSpec, {
    group,
    enforceProperties: false,
    pure: {
      camera: {
        ready: {
          cameraPanned(_st: unknown, ev: { dx: number; dy: number }, data: { x: number; y: number; zoom: number }) {
            data.x += ev.dx;
            data.y += ev.dy;
          },
        },
      },
      tool: {
        ready: {
          toolChanged(_st: unknown, ev: { name: string }, data: { active: string }) {
            data.active = ev.name;
          },
        },
      },
      views: {
        cameraView: (_st: unknown, data: { x: number; y: number; zoom: number }) => ({ ...data }),
        toolView: (_st: unknown, data: { active: string }) => {
          toolViewEvaluations += 1;
          return data.active;
        },
        hudView: (reads: {
          readonly 'doc/activeDoc': { title: string; version: number; bytes: Uint8Array | null };
          readonly camera: { readonly data: { x: number; y: number; zoom: number } };
          readonly tool: { readonly data: { active: string } };
        }) => ({
          title: reads['doc/activeDoc'].title,
          version: reads['doc/activeDoc'].version,
          x: reads.camera.data.x,
          tool: reads.tool.data.active,
        }),
      },
    },
  });

  // Verify initialData hydrated opaque BookDocument & preserved Uint8Array identity
  const initDocView = docRt.evalView('activeDoc') as { title: string; version: number; bytes: Uint8Array };
  assert.equal(initDocView.title, 'Hero Book');
  assert.equal(initDocView.version, 1);
  assert.equal(initDocView.bytes, binaryBuf);
  assert.equal(initDocView.bytes[0], 0xde);

  // Prime toolView cache
  assert.equal(vpRt.evalView('toolView'), 'select');
  assert.equal(toolViewEvaluations, 1);

  let cameraNotifs = 0;
  let toolNotifs = 0;
  let hudNotifs = 0;
  let docNotifs = 0;
  vpRt.subscribeView('cameraView', () => {
    cameraNotifs += 1;
  });
  vpRt.subscribeView('toolView', () => {
    toolNotifs += 1;
  });
  vpRt.subscribeView('hudView', () => {
    hudNotifs += 1;
  });
  docRt.subscribeView('activeDoc', () => {
    docNotifs += 1;
  });

  // 1,000 consecutive 120fps camera pan frames!
  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) {
    vpRt.dispatch('cameraPanned', { dx: 1.5, dy: -0.5 });
  }
  const elapsedMs = performance.now() - t0;

  assert.equal(cameraNotifs, 1000);
  assert.equal(hudNotifs, 1000);
  assert.equal(toolNotifs, 0, 'toolView MUST receive 0 notifications during camera pan');
  assert.equal(docNotifs, 0, 'doc/activeDoc MUST receive 0 notifications during camera pan');
  assert.equal(vpRt.evalView('toolView'), 'select');
  assert.equal(toolViewEvaluations, 1, 'toolView cache MUST NOT be invalidated by camera machine');
  assert.ok(elapsedMs < 100, `1,000 hot-path camera pans took ${elapsedMs.toFixed(2)}ms (expected < 100ms)`);

  // Cross-context view invalidation: updating `doc` automatically invalidates `viewport/hudView`!
  const nextDoc = Object.freeze({ ...initialDoc, title: 'Hero Book v2' });
  docRt.dispatch('loaded', { doc: nextDoc });
  assert.equal(docNotifs, 1);
  assert.equal(hudNotifs, 1001, 'cross-context doc change MUST notify viewport/hudView');
  assert.equal(cameraNotifs, 1000, 'cross-context doc change MUST NOT notify viewport/cameraView');
  assert.equal(toolNotifs, 0, 'cross-context doc change MUST NOT notify viewport/toolView');

  const hud = vpRt.evalView('hudView') as { title: string; version: number; x: number; tool: string };
  assert.deepEqual(hud, { title: 'Hero Book v2', version: 2, x: 1500, tool: 'select' });

  // Verify React hook `useMachineView` uses stable `subscribeView` identity!
  const seenSubs: Array<(listener: () => void) => () => void> = [];
  const hooks = createMachineReactHooks((sub, getSnap) => {
    seenSubs.push(sub);
    return getSnap();
  });
  const handle = {
    subscribe: vpRt.subscribe.bind(vpRt),
    subscribeView: vpRt.subscribeView.bind(vpRt) as (v: 'toolView', l: () => void) => () => void,
    getSnapshot: vpRt.getSnapshot.bind(vpRt),
    views: { toolView: () => vpRt.evalView('toolView') as string },
  };
  assert.equal(hooks.useMachineView(handle, 'toolView'), 'select');
  assert.equal(hooks.useMachineView(handle, 'toolView'), 'select');
  assert.equal(seenSubs[0], seenSubs[1], 'useMachineView MUST pass a referentially stable subscribeView closure');

  group.dispose();
});

test('Phase A: active transition 4th arg `data` + effect `ctx.data` + composite editCommit autoVerifyContext', async () => {
  const clock = createFakeClock(1000);
  const spec: RuntimeSpec = {
    name: 'editCommit',
    inFacts: ['enqueue', 'undoRequested', 'exportRequested'],
    machines: [
      {
        name: 'queue',
        eachKey: null,
        initialState: 'idle',
        dataDefaults: () => ({ pendingCount: 0, committedTotal: 0 }),
        rootTransitions: [],
        states: {
          idle: {
            path: 'idle',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [{ events: ['enqueue'], targets: ['committing'], emitPubs: [] }],
          },
          committing: {
            path: 'committing',
            parent: null,
            initialChild: 'normal',
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [
              { events: ['enqueue'], targets: [], emitPubs: [] },
              { events: ['commit.ok'], targets: ['idle', 'committing'], emitPubs: [] },
              { events: ['commit.fail'], targets: ['idle'], emitPubs: [] },
            ],
          },
          'committing.normal': {
            path: 'committing.normal',
            parent: 'committing',
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [
              { events: ['undoRequested'], targets: ['committing.drainingForUndo'], emitPubs: [] },
              { events: ['exportRequested'], targets: ['committing.drainingForExport'], emitPubs: [] },
            ],
          },
          'committing.drainingForUndo': {
            path: 'committing.drainingForUndo',
            parent: 'committing',
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [],
          },
          'committing.drainingForExport': {
            path: 'committing.drainingForExport',
            parent: 'committing',
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [],
          },
        },
        properties: ['pendingCount is non-negative and zero when idle'],
      },
    ],
    effects: [
      {
        name: 'commit',
        inMachine: 'queue',
        inState: 'committing',
        concurrency: { kind: 'leading' },
        uses: [],
        triggers: ['enter:queue.committing'],
        okFields: [],
        failFields: ['msg'],
        emits: [],
      },
    ],
    resources: [],
    views: [],
    schemas: {
      inFacts: {
        enqueue: {},
        undoRequested: {},
        exportRequested: {},
      },
      crossFacts: {},
      effects: {
        commit: { ok: {}, fail: { msg: { kind: 'string' } }, emits: {} },
      },
      resources: {},
    },
  };

  const pure = {
    queue: {
      idle: {
        enqueue(_st: unknown, _ev: unknown, next: { committing: () => unknown }, data: { pendingCount: number }) {
          data.pendingCount = 1;
          return next.committing();
        },
      },
      committing: {
        enqueue(_st: unknown, _ev: unknown, data: { pendingCount: number }) {
          data.pendingCount += 1;
        },
        'commit.ok'(
          _st: unknown,
          _ev: unknown,
          next: { idle: () => unknown; committing: () => unknown },
          data: { pendingCount: number; committedTotal: number },
        ) {
          data.committedTotal += 1;
          data.pendingCount = Math.max(0, data.pendingCount - 1);
          return data.pendingCount > 0 ? next.committing() : next.idle();
        },
        'commit.fail'(_st: unknown, _ev: unknown, next: { idle: () => unknown }, data: { pendingCount: number }) {
          data.pendingCount = 0;
          return next.idle();
        },
      },
      'committing.normal': {
        undoRequested: (_st: unknown, _ev: unknown, next: { drainingForUndo: () => unknown }) => next.drainingForUndo(),
        exportRequested: (_st: unknown, _ev: unknown, next: { drainingForExport: () => unknown }) =>
          next.drainingForExport(),
      },
      properties: {
        'pendingCount is non-negative and zero when idle'(
          _before: unknown,
          after: { queue: { state: string }; queueData: { pendingCount: number } },
        ) {
          if (after.queueData.pendingCount < 0) return false;
          if (after.queue.state === 'idle' && after.queueData.pendingCount !== 0) return false;
          return true;
        },
      },
    },
  };

  // 1. Verify effect receives `ctx.data` AND composite sibling transition does NOT abort commit effect!
  let sawPendingInEffect = 0;
  let effectAborted = false;
  let resolveEffect!: () => void;
  const rt = createContextRuntime(spec, {
    clock,
    pure,
    io: {
      effects: {
        async commit(_input: unknown, ctx: { signal: AbortSignal; data: { pendingCount: number }; ok: () => unknown }) {
          sawPendingInEffect = ctx.data.pendingCount;
          ctx.signal.addEventListener('abort', () => {
            effectAborted = true;
          });
          await new Promise<void>((r) => {
            resolveEffect = r;
          });
          return ctx.ok();
        },
      },
    },
  });

  rt.dispatch('enqueue');
  assert.equal(sawPendingInEffect, 1, 'effect ctx.data must expose current machine data');
  // Sibling transition normal -> drainingForUndo MUST keep `committing` active without aborting `commit`!
  rt.dispatch('undoRequested');
  assert.equal(effectAborted, false, 'sibling transition inside composite committing MUST NOT abort commit effect');
  assert.equal((rt.getSnapshot() as { queue: { state: string } }).queue.state, 'committing.drainingForUndo');
  resolveEffect();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal((rt.getSnapshot() as { queue: { state: string } }).queue.state, 'idle');
  assert.equal((rt.getSnapshot() as { queueData: { committedTotal: number } }).queueData.committedTotal, 1);
  rt.dispose();

  // 2. Chaos fuzz editCommit for 1,000 steps with anti-vacuity verification!
  const report = await autoVerifyContext(spec, pure, {
    steps: 1000,
    seed: 42,
    requiredStates: [
      'queue.idle',
      'queue.committing.normal',
      'queue.committing.drainingForUndo',
      'queue.committing.drainingForExport',
    ],
  });
  assert.ok(report.propertyMutationCatches['pendingCount is non-negative and zero when idle'] >= 5);
});

test('Phase B: pure kernels forwarding + referential transparency check in autoVerifyContext', async () => {
  const spec: RuntimeSpec = {
    name: 'kernelDemo',
    inFacts: ['step'],
    machines: [
      {
        name: 'calc',
        eachKey: null,
        initialState: 'ready',
        dataDefaults: () => ({ total: 0 }),
        rootTransitions: [],
        states: {
          ready: {
            path: 'ready',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [{ events: ['step'], targets: [], emitPubs: [] }],
          },
        },
        properties: ['total advances monotonically by delta'],
      },
    ],
    effects: [],
    resources: [],
    views: [
      {
        name: 'ui',
        isPub: true,
        reads: [{ kind: 'local', machine: 'calc', state: null }],
      },
    ],
    schemas: {
      inFacts: { step: { delta: { kind: 'number' } } },
      crossFacts: {},
      effects: {},
      resources: {},
    },
  };

  const pure = {
    calc: {
      ready: {
        step(_st: unknown, ev: { delta: number }, data: { total: number }, kernels: { math: { add: (a: number, b: number) => number } }) {
          data.total = Math.max(0, kernels.math.add(data.total, ev.delta));
        },
      },
      properties: {
        'total advances monotonically by delta': (
          before: { calcData: { total: number } },
          after: { calcData: { total: number } },
          ev: { type: string; delta?: number },
        ) =>
          ev.type === 'step'
            ? after.calcData.total === Math.max(0, before.calcData.total + (ev.delta ?? 0))
            : after.calcData.total === before.calcData.total,
      },
    },
    views: {
      ui: (_st: unknown, data: { total: number }, kernels: { math: { label: (n: number) => string } }) => ({
        total: data.total,
        label: kernels.math.label(data.total),
      }),
    },
  };

  // 1. Pure deterministic kernel passes autoVerifyContext!
  const goodKernel = {
    math: {
      add: (a: number, b: number) => a + b,
      label: (n: number) => `val:${n}`,
    },
  };
  const report = await autoVerifyContext(spec, pure, { steps: 200, seed: 7, kernels: goodKernel });
  assert.ok(report.propertyMutationCatches['total advances monotonically by delta'] >= 5);

  // 2. Impure/stateful kernel that returns different outputs on identical snapshot is CAUGHT!
  let sneakyCounter = 0;
  const badKernel = {
    math: {
      add: (a: number, b: number) => a + b,
      label: (n: number) => `val:${n}:${++sneakyCounter}`,
    },
  };
  await assert.rejects(
    () => autoVerifyContext(spec, pure, { steps: 50, seed: 7, kernels: badKernel }),
    /Non-deterministic kernel view/,
  );
});

test('Phase B: FIFO ContextBus causal ordering + atomic MachineGroup.batch() subscriber flush', () => {
  const group = createMachineGroup();
  const seenByC: string[] = [];

  // Context A publishes A/first on `go`
  const specA: RuntimeSpec = {
    name: 'ctxA',
    inFacts: ['go'],
    machines: [
      {
        name: 'm',
        eachKey: null,
        initialState: 'idle',
        dataDefaults: () => ({ v: 0 }),
        rootTransitions: [],
        states: {
          idle: {
            path: 'idle',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [
              {
                events: ['go'],
                targets: ['done'],
                emitPubs: [{ target: 'done', fact: 'first', args: [] }],
              },
            ],
          },
          done: {
            path: 'done',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [],
          },
        },
        properties: [],
      },
    ],
    effects: [],
    resources: [],
    views: [],
  };

  // Context B listens to ctxA/first and publishes ctxB/second
  const specB: RuntimeSpec = {
    name: 'ctxB',
    inFacts: [],
    machines: [
      {
        name: 'm',
        eachKey: null,
        initialState: 'idle',
        dataDefaults: () => ({}),
        rootTransitions: [],
        states: {
          idle: {
            path: 'idle',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [
              {
                events: ['ctxA/first'],
                targets: ['done'],
                emitPubs: [{ target: 'done', fact: 'second', args: [] }],
              },
            ],
          },
          done: {
            path: 'done',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [],
          },
        },
        properties: [],
      },
    ],
    effects: [],
    resources: [],
    views: [],
  };

  // Context C listens to BOTH ctxA/first and ctxB/second — MUST observe FIFO causal order [first, second]!
  const specC: RuntimeSpec = {
    name: 'ctxC',
    inFacts: [],
    machines: [
      {
        name: 'm',
        eachKey: null,
        initialState: 'idle',
        dataDefaults: () => ({ count: 0 }),
        rootTransitions: [],
        states: {
          idle: {
            path: 'idle',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [
              { events: ['ctxA/first'], targets: [], emitPubs: [] },
              { events: ['ctxB/second'], targets: [], emitPubs: [] },
            ],
          },
        },
        properties: [],
      },
    ],
    effects: [],
    resources: [],
    views: [],
  };

  const rtA = createContextRuntime(specA, { group, pure: {} });
  const rtB = createContextRuntime(specB, { group, pure: {} });
  const rtC = createContextRuntime(specC, {
    group,
    pure: {
      m: {
        idle: {
          'ctxA/first'(_st: unknown, _ev: unknown, data: { count: number }) {
            seenByC.push('ctxA/first');
            data.count += 1;
          },
          'ctxB/second'(_st: unknown, _ev: unknown, data: { count: number }) {
            seenByC.push('ctxB/second');
            data.count += 1;
          },
        },
      },
    },
  });

  let groupNotifyCount = 0;
  let cNotifyCount = 0;
  let sawTornSnapshot = false;
  group.subscribe(() => {
    groupNotifyCount += 1;
    const aSt = (rtA.getSnapshot() as { m: { state: string } }).m.state;
    const bSt = (rtB.getSnapshot() as { m: { state: string } }).m.state;
    const cCount = (rtC.getSnapshot() as { mData: { count: number } }).mData.count;
    if (aSt !== 'done' || bSt !== 'done' || cCount !== 2) {
      sawTornSnapshot = true;
    }
  });
  rtC.subscribe(() => {
    cNotifyCount += 1;
  });

  rtA.dispatch('go');
  assert.deepEqual(seenByC, ['ctxA/first', 'ctxB/second'], 'FIFO ContextBus must preserve causal order');
  assert.equal(groupNotifyCount, 1, 'MachineGroup must flush subscribers ONCE after cascade settles');
  assert.equal(cNotifyCount, 1, 'ctxC subscriber must fire ONCE even though it processed 2 cascaded facts');
  assert.equal(sawTornSnapshot, false, 'subscriber must NEVER observe torn mid-cascade snapshot');
  group.dispose();
});

test('Phase B: unscoped effect on enter:<secondMachine>.<state> fires cleanly regardless of machine order', async () => {
  const spec: RuntimeSpec = {
    name: 'multiEnter',
    inFacts: ['kick'],
    machines: [
      {
        name: 'first',
        eachKey: null,
        initialState: 'idle',
        dataDefaults: () => ({}),
        rootTransitions: [],
        states: {
          idle: {
            path: 'idle',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [],
          },
        },
        properties: [],
      },
      {
        name: 'second',
        eachKey: null,
        initialState: 'idle',
        dataDefaults: () => ({}),
        rootTransitions: [],
        states: {
          idle: {
            path: 'idle',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [{ events: ['kick'], targets: ['loading'], emitPubs: [] }],
          },
          loading: {
            path: 'loading',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [{ events: ['load.ok'], targets: ['idle'], emitPubs: [] }],
          },
        },
        properties: [],
      },
    ],
    effects: [
      {
        name: 'load',
        inMachine: null,
        inState: null,
        concurrency: { kind: 'latest' },
        uses: [],
        triggers: ['enter:second.loading'],
        okFields: [],
        failFields: [],
        emits: [],
      },
    ],
    resources: [],
    views: [],
  };

  let fired = 0;
  const rt = createContextRuntime(spec, {
    pure: {},
    io: {
      effects: {
        async load(_in: unknown, ctx: { ok: () => unknown }) {
          fired += 1;
          return ctx.ok();
        },
      },
    },
  });

  rt.dispatch('kick');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(fired, 1, 'unscoped effect triggered by enter:second.loading must fire when second is machines[1]');
  assert.equal((rt.getSnapshot() as { second: { state: string } }).second.state, 'idle');
  rt.dispose();
});

test('Safe production defaults: enforceProperties defaults false, maxTraceEvents defaults 0, and propertySnapshot + reconcileResources are machine-scoped', () => {
  const bigTree = { nodes: Array.from({ length: 1000 }, (_, i) => ({ id: i })) };
  let resourceViewEvals = 0;
  let propSeenBeforeBig: unknown = null;
  let propSeenBeforeSmall: number | null = null;
  let propSeenAfterSmall: number | null = null;
  let propViolations = 0;

  const spec: RuntimeSpec = {
    name: 'scoped',
    inFacts: ['tickSmall', 'breakProp'],
    machines: [
      {
        name: 'heavy',
        eachKey: null,
        initialState: 'active',
        dataDefaults: () => ({ tree: bigTree }),
        rootTransitions: [],
        states: {
          active: {
            path: 'active',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [],
          },
        },
        properties: [],
      },
      {
        name: 'small',
        eachKey: null,
        initialState: 'idle',
        dataDefaults: () => ({ count: 0, nested: { n: 0 } }),
        rootTransitions: [],
        states: {
          idle: {
            path: 'idle',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [
              { events: ['tickSmall'], targets: [], emitPubs: [] },
              { events: ['breakProp'], targets: [], emitPubs: [] },
            ],
          },
        },
        properties: ['never negative'],
      },
    ],
    effects: [],
    resources: [
      {
        name: 'heavyStream',
        inMachine: 'heavy',
        inState: 'active',
        eachView: 'heavyKeys',
        uses: [],
        emits: [],
      },
    ],
    views: [
      {
        name: 'heavyKeys',
        isPub: false,
        reads: [{ kind: 'local', machine: 'heavy', state: null }],
      },
      {
        name: 'smallView',
        isPub: false,
        reads: [{ kind: 'local', machine: 'small', state: null }],
      },
    ],
  };

  const pure = {
    small: {
      idle: {
        tickSmall(_st: unknown, _ev: unknown, data: { count: number; nested: { n: number } }) {
          data.count += 1;
          data.nested.n += 1;
        },
        breakProp(_st: unknown, _ev: unknown, data: { count: number }) {
          data.count = -1;
        },
      },
      properties: {
        'never negative'(
          before: { heavyData: { tree: unknown }; smallData: { nested: { n: number } } },
          after: { smallData: { count: number; nested: { n: number } } },
        ) {
          propSeenBeforeBig = before.heavyData.tree;
          propSeenBeforeSmall = before.smallData.nested.n;
          propSeenAfterSmall = after.smallData.nested.n;
          if (after.smallData.count < 0) {
            propViolations += 1;
            return false;
          }
          return true;
        },
      },
    },
    views: {
      heavyKeys: () => {
        resourceViewEvals += 1;
        return ['k1'];
      },
      smallView: (_st: unknown, data: { count: number }) => data.count,
    },
  };

  // 1. Default group has maxTraceEvents=0 and default runtime has enforceProperties=false
  const defaultGroup = createMachineGroup();
  const defaultRt = createContextRuntime(spec, {
    group: defaultGroup,
    pure,
    io: { resources: { heavyStream: () => () => {} } },
  });
  const evalsAfterBoot = resourceViewEvals;
  defaultRt.dispatch('tickSmall');
  defaultRt.dispatch('breakProp'); // does not throw because enforceProperties defaults to false
  assert.equal(defaultGroup.exportTrace().length, 0, 'maxTraceEvents defaults to 0');
  assert.equal(propViolations, 0, 'enforceProperties defaults to false');
  assert.equal(
    resourceViewEvals,
    evalsAfterBoot,
    'reconcileResources skips heavyStream when unrelated small machine steps',
  );
  defaultGroup.dispose();

  // 2. When enforceProperties: true is set, untouched sibling machine data is NOT deep-cloned,
  //    while the stepping machine IS isolated from in-place nested mutation and violations throw.
  const checkedGroup = createMachineGroup({ maxTraceEvents: 10 });
  const checkedRt = createContextRuntime(spec, {
    group: checkedGroup,
    enforceProperties: true,
    pure,
    io: { resources: { heavyStream: () => () => {} } },
  });
  checkedRt.dispatch('tickSmall');
  assert.equal(propSeenBeforeBig, bigTree, 'untouched sibling machine data keeps === ref without deep clone');
  assert.equal(propSeenBeforeSmall, 0, 'stepping machine nested data is isolated in before snapshot');
  assert.equal(propSeenAfterSmall, 1, 'stepping machine sees updated nested data in after snapshot');
  assert.equal(checkedGroup.exportTrace().length, 1, 'explicit maxTraceEvents enables flight trace');
  assert.throws(() => checkedRt.dispatch('breakProp'), /Property violated: "never negative"/);
  checkedGroup.dispose();
});

test('Hot-path scaling: ContextBus O(1) filtering, ring buffer ordering, incremental keyed snaps, and cross-render useMachineView selector stability', () => {
  const group = createMachineGroup();
  let bystanderEvents = 0;

  const emitterSpec: RuntimeSpec = {
    name: 'emitter',
    inFacts: ['ping'],
    machines: [
      {
        name: 'm',
        eachKey: null,
        initialState: 'idle',
        dataDefaults: () => ({ n: 0, unrelated: 0 }),
        rootTransitions: [],
        states: {
          idle: {
            path: 'idle',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: [],
            defaults: () => ({}),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [
              {
                events: ['ping'],
                targets: ['stay'],
                emitPubs: [{ target: 'stay', fact: 'pinged', args: [] }],
              },
            ],
          },
        },
        properties: [],
      },
    ],
    effects: [],
    resources: [],
    views: [
      {
        name: 'ui',
        isPub: false,
        reads: [{ kind: 'local', machine: 'm', state: null }],
      },
    ],
  };

  const bystanderSpec: RuntimeSpec = {
    name: 'bystander',
    inFacts: ['noop'],
    machines: [
      {
        name: 'k',
        eachKey: 'id',
        initialState: 'idle',
        dataDefaults: () => ({}),
        rootTransitions: [],
        states: {
          idle: {
            path: 'idle',
            parent: null,
            initialChild: null,
            terminal: false,
            ownFields: ['count'],
            defaults: () => ({ count: 0 }),
            onEnterHooks: [],
            onExitHooks: [],
            onEnterPub: [],
            onExitPub: [],
            timers: [],
            transitions: [{ events: ['noop'], targets: [], emitPubs: [] }],
          },
        },
        properties: [],
      },
    ],
    effects: [],
    resources: [],
    views: [],
  };

  const emitter = createContextRuntime(emitterSpec, {
    group,
    pure: {
      m: {
        idle: {
          ping(_st: unknown, ev: { bumpUnrelated?: boolean }, next: { stay: () => unknown }, data: { n: number; unrelated: number }) {
            if (ev.bumpUnrelated) data.unrelated += 1;
            else data.n += 1;
            return next.stay();
          },
        },
      },
      views: {
        ui: (_st: unknown, data: { n: number; unrelated: number }) => ({
          n: data.n,
          unrelated: data.unrelated,
        }),
      },
    },
  });

  const bystander = createContextRuntime(bystanderSpec, {
    group,
    onEvent() {
      bystanderEvents += 1;
    },
    pure: {
      k: {
        idle: {
          noop(st: { count: number }) {
            st.count += 1;
          },
        },
      },
    },
  });

  // 1. 75 pub facts from emitter must NOT wake bystander at all, and emitter ring buffer keeps last 50 in order
  for (let i = 0; i < 75; i++) emitter.dispatch('ping');
  assert.equal(bystanderEvents, 0, 'bystander ignores unhandled bus facts in O(1)');
  assert.equal(bystander.inspect().recentEvents.length, 0);
  const recent = emitter.inspect().recentEvents;
  assert.equal(recent.length, 50, 'recentEvents ring buffer caps cleanly at 50');
  for (let i = 1; i < recent.length; i++) {
    assert.ok(recent[i]!.at >= recent[i - 1]!.at, 'ring buffer preserves chronological order');
  }

  // 2. Keyed machine incremental snapshot preserves === identity for untouched instances
  bystander.dispatch('noop', { id: 'a' });
  bystander.dispatch('noop', { id: 'b' });
  const snap1 = bystander.getSnapshot() as { k: Record<string, { count: number }> };
  const refB = snap1.k.b;
  bystander.dispatch('noop', { id: 'a' });
  const snap2 = bystander.getSnapshot() as { k: Record<string, { count: number }> };
  assert.equal(snap2.k.a?.count, 2);
  assert.equal(snap2.k.b, refB, 'untouched keyed instance keeps exact === ref');

  // 3. useMachineView with useRef preserves === identity across renders and unrelated field updates
  const fakeRef = { current: undefined as unknown };
  let refInit = false;
  const hooks = createMachineReactHooks((_sub, getSnap) => getSnap(), {
    useRef<T>(init: T) {
      if (!refInit) {
        fakeRef.current = init;
        refInit = true;
      }
      return fakeRef as { current: T };
    },
  });
  const ctxHandle = {
    subscribe: emitter.subscribe,
    subscribeView: emitter.subscribeView,
    getSnapshot: emitter.getSnapshot,
    views: { ui: () => emitter.evalView('ui') as { n: number; unrelated: number } },
  };
  const sel1 = hooks.useMachineView(ctxHandle, 'ui', (v) => ({ n: v.n }));
  const sel2 = hooks.useMachineView(ctxHandle, 'ui', (v) => ({ n: v.n }));
  assert.equal(sel2, sel1, 'cross-render object selector keeps === identity');
  emitter.dispatch('ping', { bumpUnrelated: true });
  const sel3 = hooks.useMachineView(ctxHandle, 'ui', (v) => ({ n: v.n }));
  assert.equal(sel3, sel1, 'unrelated field change keeps === identity via shallow equality');
  emitter.dispatch('ping');
  const sel4 = hooks.useMachineView(ctxHandle, 'ui', (v) => ({ n: v.n }));
  assert.notEqual(sel4, sel1);
  assert.equal(sel4.n, 76);
  // Inline selector closing over a changing prop MUST re-evaluate even when view `raw` is unchanged
  let offset = 10;
  const sel5 = hooks.useMachineView(ctxHandle, 'ui', (v) => ({ sum: v.n + offset }));
  assert.equal(sel5.sum, 86);
  offset = 20;
  const sel6 = hooks.useMachineView(ctxHandle, 'ui', (v) => ({ sum: v.n + offset }));
  assert.equal(sel6.sum, 96, 'selector closing over changed prop must never return stale cached value');

  group.dispose();
});

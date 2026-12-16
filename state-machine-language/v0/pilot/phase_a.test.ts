import assert from 'node:assert/strict';
import test from 'node:test';
import {
  autoVerifyContext,
  createContextRuntime,
  createFakeClock,
  createMachineGroup,
  type RuntimeSpec,
} from '../runtime/index.ts';
import { createMachineReactHooks } from '../runtime/react.ts';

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
        machine: 'store',
        state: null,
        compound: false,
        machines: ['store'],
        crossViews: [],
        reads: [{ kind: 'local', machine: 'store', state: null }],
      },
    ],
  };

  const docRt = createContextRuntime(docSpec, {
    group,
    enforceProperties: false,
    initialData: { doc: initialDoc, version: 1 },
    pure: {
      ready: {
        loaded(_st: unknown, ev: { doc: typeof initialDoc }, data: { doc: typeof initialDoc | null; version: number }) {
          data.doc = ev.doc;
          data.version += 1;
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
        machine: 'camera',
        state: null,
        compound: false,
        machines: ['camera'],
        crossViews: [],
        reads: [{ kind: 'local', machine: 'camera', state: null }],
      },
      {
        name: 'toolView',
        isPub: false,
        machine: 'tool',
        state: null,
        compound: false,
        machines: ['tool'],
        crossViews: [],
        reads: [{ kind: 'local', machine: 'tool', state: null }],
      },
      {
        name: 'hudView',
        isPub: false,
        machine: null,
        state: null,
        compound: true,
        machines: ['camera', 'tool'],
        crossViews: [{ context: 'doc', view: 'activeDoc' }],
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
        after: { queue: { state: string }; data: { pendingCount: number } },
      ) {
        if (after.data.pendingCount < 0) return false;
        if (after.queue.state === 'idle' && after.data.pendingCount !== 0) return false;
        return true;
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
  assert.equal((rt.getSnapshot() as { data: { committedTotal: number } }).data.committedTotal, 1);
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

//! Zero-dependency launch-fenced HSM runtime for `.machine` v0.
//!
//! Guarantees:
//! - Real Harel/Samek hierarchical states (LCA exit innermost-out, enter outermost-in,
//!   ancestor-field preservation on sibling transitions, leaf-to-root event bubbling).
//! - Orthogonal multi-machine regions per context.
//! - Keyed multi-instance machines (`each <keyField>: string | u64`) with per-instance
//!   effect/resource/timer fencing and unkeyed broadcast routing.
//! - Fixed (`after 2s`) and dynamic (`after retryDelayMs`) state-scoped timers via `ClockPort`.
//! - Three monotonic fence tokens: `activationId` (per state node), `launchId` (per effect run),
//!   and `handleId` (per keyed resource handle) + auto-attached key on emits.
//! - Open-vs-abort resource cleanup race safety.

export interface ClockPort {
  now(): number;
  setTimeout(fn: () => void, ms: number): () => void;
}

export function createFakeClock(startMs = 0): ClockPort & { advance(ms: number): void } {
  let current = startMs;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => current,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: current + ms, fn });
      return () => {
        timers.delete(id);
      };
    },
    advance(ms) {
      const target = current + ms;
      while (true) {
        let earliest: { id: number; at: number; fn: () => void } | null = null;
        for (const [id, t] of timers.entries()) {
          if (t.at <= target && (!earliest || t.at < earliest.at)) {
            earliest = { id, at: t.at, fn: t.fn };
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        current = earliest.at;
        earliest.fn();
      }
      current = target;
    },
  };
}

export const realClock: ClockPort = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const h = globalThis.setTimeout(fn, ms);
    return () => globalThis.clearTimeout(h);
  },
};

export interface ContextBus {
  publish(fact: string, payload: Record<string, unknown>): void;
  subscribe(listener: (fact: string, payload: Record<string, unknown>) => void): () => void;
}

export function createContextBus(): ContextBus {
  const listeners = new Set<(fact: string, payload: Record<string, unknown>) => void>();
  const queue: Array<{ fact: string; payload: Record<string, unknown> }> = [];
  let draining = false;
  return {
    publish(fact, payload) {
      queue.push({ fact, payload });
      if (draining) return;
      draining = true;
      try {
        while (queue.length > 0) {
          const next = queue.shift()!;
          for (const fn of Array.from(listeners)) {
            fn(next.fact, next.payload);
          }
        }
      } finally {
        draining = false;
      }
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

export type ResourceCleanup = () => void | Promise<void>;

export interface EffectResult {
  readonly __effect: string;
  readonly __kind: 'ok' | 'fail';
  readonly args: readonly unknown[];
}

export interface TransitionDecision {
  readonly __target: string;
  readonly fields?: Record<string, unknown>;
}

export interface SpecEmitPub {
  readonly fact: string;
  readonly args: readonly string[];
}

export interface SpecTransitionEmitPub {
  readonly target: string;
  readonly fact: string;
  readonly args: readonly string[];
}

export interface SpecAutoBind {
  readonly target: string;
  readonly args: readonly string[];
}

export type SpecSetAssign =
  | { readonly field: string; readonly target: 'state' | 'data'; readonly kind: 'lit'; readonly value: () => unknown }
  | { readonly field: string; readonly target: 'state' | 'data'; readonly kind: 'ev' | 'state' | 'data'; readonly source: string };

export interface SpecTransition {
  readonly events: readonly string[];
  readonly targets: readonly string[];
  readonly emitPubs: readonly SpecTransitionEmitPub[];
  readonly autoBind?: SpecAutoBind;
  readonly set?: readonly SpecSetAssign[];
}

export type SpecTimerDelay =
  | { readonly kind: 'fixed'; readonly ms: number }
  | { readonly kind: 'dynamic'; readonly fnName: string };

export interface SpecTimer {
  readonly key: string;
  readonly delay: SpecTimerDelay;
  readonly targets: readonly string[];
  readonly autoBind?: SpecAutoBind;
  readonly set?: readonly SpecSetAssign[];
}

export interface SpecState {
  readonly path: string;
  readonly parent: string | null;
  readonly initialChild: string | null;
  readonly terminal: boolean;
  readonly ownFields: readonly string[];
  readonly defaults: () => Record<string, unknown>;
  readonly onEnterHooks: readonly string[];
  readonly onExitHooks: readonly string[];
  readonly onEnterPub: readonly SpecEmitPub[];
  readonly onExitPub: readonly SpecEmitPub[];
  readonly timers: readonly SpecTimer[];
  readonly transitions: readonly SpecTransition[];
}

export interface SpecMachine {
  readonly name: string;
  readonly eachKey: string | null;
  readonly autoPrune?: boolean;
  readonly initialState: string | null;
  readonly dataDefaults: () => Record<string, unknown>;
  readonly rootTransitions: readonly SpecTransition[];
  readonly states: Readonly<Record<string, SpecState>>;
  readonly properties: readonly string[];
}

export type SpecConcurrency =
  | { readonly kind: 'latest' }
  | { readonly kind: 'leading' }
  | { readonly kind: 'leading_by'; readonly field: string }
  | { readonly kind: 'queue_by'; readonly field: string };

export interface SpecEmitVariant {
  readonly name: string;
  readonly fields: readonly string[];
}

export interface SpecEffect {
  readonly name: string;
  readonly inMachine: string | null;
  readonly inState: string | null;
  readonly concurrency: SpecConcurrency;
  readonly uses: readonly string[];
  readonly triggers: readonly string[];
  readonly okFields: readonly string[];
  readonly failFields: readonly string[];
  readonly emits: readonly SpecEmitVariant[];
}

export interface SpecResource {
  readonly name: string;
  readonly inMachine: string | null;
  readonly inState: string | null;
  readonly eachView: string | null;
  readonly uses: readonly string[];
  readonly emits: readonly SpecEmitVariant[];
}

export type SpecViewRead =
  | { readonly kind: 'local'; readonly machine: string; readonly state: string | null }
  | { readonly kind: 'cross'; readonly context: string; readonly view: string };

export interface SpecView {
  readonly name: string;
  readonly isPub: boolean;
  readonly machine: string | null;
  readonly state: string | null;
  readonly compound?: boolean;
  readonly machines?: readonly string[];
  readonly crossViews?: ReadonlyArray<{ readonly context: string; readonly view: string }>;
  readonly reads?: readonly SpecViewRead[];
}

export type SpecTypeSchema =
  | { readonly kind: 'string' }
  | { readonly kind: 'bool' }
  | { readonly kind: 'number' }
  | { readonly kind: 'opaque'; readonly name?: string }
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'optional'; readonly inner: SpecTypeSchema }
  | { readonly kind: 'list'; readonly inner: SpecTypeSchema }
  | { readonly kind: 'map'; readonly value: SpecTypeSchema }
  | { readonly kind: 'union'; readonly parts: readonly SpecTypeSchema[] }
  | { readonly kind: 'struct'; readonly fields: Readonly<Record<string, SpecTypeSchema>> };

export type SpecFieldSchemas = Readonly<Record<string, SpecTypeSchema>>;

export interface SpecSchemas {
  readonly inFacts: Readonly<Record<string, SpecFieldSchemas>>;
  readonly crossFacts: Readonly<Record<string, SpecFieldSchemas>>;
  readonly effects: Readonly<
    Record<
      string,
      {
        readonly ok: SpecFieldSchemas;
        readonly fail: SpecFieldSchemas;
        readonly emits: Readonly<Record<string, SpecFieldSchemas>>;
      }
    >
  >;
  readonly resources: Readonly<
    Record<
      string,
      {
        readonly emits: Readonly<Record<string, SpecFieldSchemas>>;
      }
    >
  >;
}

export interface RuntimeSpec {
  readonly name: string;
  readonly inFacts: readonly string[];
  readonly machines: readonly SpecMachine[];
  readonly effects: readonly SpecEffect[];
  readonly resources: readonly SpecResource[];
  readonly views: readonly SpecView[];
  readonly schemas?: SpecSchemas;
}

interface ActiveNode {
  path: string;
  activationId: number;
  fields: Record<string, unknown>;
}

interface ActiveTimer {
  statePath: string;
  activationId: number;
  cancel: () => void;
}

interface MachineInstance {
  machineName: string;
  instanceKey: string;
  stack: ActiveNode[];
  timers: ActiveTimer[];
}

interface ActiveEffect {
  launchId: number;
  effectName: string;
  machineName: string | null;
  instanceKey: string;
  scopeState: string | null;
  activationId: number;
  controller: AbortController;
  concKey: string;
}

interface ActiveResource {
  handleId: number;
  resourceName: string;
  key: string;
  machineName: string | null;
  instanceKey: string;
  scopeState: string | null;
  activationId: number;
  controller: AbortController;
  revoked: boolean;
  cleanup?: ResourceCleanup | null;
}

interface EventFence {
  machineName?: string;
  instanceKey?: string;
  launchId?: number;
  handleId?: number;
  activationId?: number;
}

interface QueuedEvent {
  type: string;
  payload: Record<string, unknown>;
  fence?: EventFence;
}

type UnknownFn = (...args: never[]) => unknown;

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

function getHandler(table: unknown, key: string): UnknownFn | undefined {
  const rec = asRecord(table);
  const fn = rec[key];
  return typeof fn === 'function' ? (fn as UnknownFn) : undefined;
}

function callFn(fn: UnknownFn, ...args: unknown[]): unknown {
  return (fn as (...a: unknown[]) => unknown)(...args);
}

function isStrictPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Shallow-safe structural clone used ONLY for property `before` snapshots and mutation testing.
 * Preserves opaque `value type` instances (`Uint8Array`, `Map`, `Set`, class instances) and
 * avoids `JSON.parse(JSON.stringify(...))` overhead/corruption.
 */
function cloneSnapshot<T>(v: T, depth = 0): T {
  if (v === null || typeof v !== 'object' || depth > 8) return v;
  if (Array.isArray(v)) {
    const out = new Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = cloneSnapshot(v[i], depth + 1);
    return out as unknown as T;
  }
  if (!isStrictPlainObject(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) {
    out[k] = cloneSnapshot(val, depth + 1);
  }
  return out as T;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function packArgs(fields: readonly string[], args: readonly unknown[]): Record<string, unknown> {
  if (args.length === 1 && fields.length > 0 && isPlainObject(args[0]) && fields[0] in args[0]) {
    return { ...args[0] };
  }
  const obj: Record<string, unknown> = {};
  for (let i = 0; i < fields.length; i++) {
    obj[fields[i]] = args[i];
  }
  return obj;
}

function resourceKeyOf(item: unknown): string {
  if (typeof item === 'string' || typeof item === 'number') return String(item);
  if (isPlainObject(item) && typeof item.id === 'string') return item.id;
  throw new Error(`Invalid resource key item (expected string, number, or { id: string }): ${JSON.stringify(item)}`);
}

function isPromiseLike(v: unknown): v is PromiseLike<unknown> {
  return (
    (typeof v === 'object' || typeof v === 'function') &&
    v !== null &&
    'then' in v &&
    typeof (v as { then?: unknown }).then === 'function'
  );
}

function ancestorsOf(mspec: SpecMachine, path: string): string[] {
  const chain: string[] = [];
  let cur: string | null = path;
  while (cur) {
    chain.push(cur);
    cur = mspec.states[cur]?.parent ?? null;
  }
  chain.reverse();
  return chain;
}

function descendToLeaf(mspec: SpecMachine, path: string): string[] {
  const chain = ancestorsOf(mspec, path);
  let cur = path;
  while (true) {
    const initCh: string | null = mspec.states[cur]?.initialChild ?? null;
    if (!initCh) break;
    cur = `${cur}.${initCh}`;
    chain.push(cur);
  }
  return chain;
}

export interface InspectionEventEntry {
  readonly at: number;
  readonly type: string;
}

export interface ContextInspection {
  readonly context: string;
  readonly disposed: boolean;
  readonly snapshot: Record<string, unknown>;
  readonly activeTimers: ReadonlyArray<{
    readonly machine: string;
    readonly instanceKey: string;
    readonly statePath: string;
    readonly activationId: number;
  }>;
  readonly activeEffects: ReadonlyArray<{
    readonly launchId: number;
    readonly effect: string;
    readonly scopeState: string | null;
    readonly instanceKey: string;
  }>;
  readonly activeResources: ReadonlyArray<{
    readonly handleId: number;
    readonly resource: string;
    readonly key: string;
    readonly scopeState: string | null;
  }>;
  readonly recentEvents: readonly InspectionEventEntry[];
}

export interface FlightTraceEntry {
  readonly seq: number;
  readonly at: number;
  readonly context: string;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface MachineGroup {
  readonly clock: ClockPort;
  readonly bus: ContextBus;
  /** Internal registration hook called by `createContextRuntime` when `group` is passed. */
  readonly register: (name: string, rt: RuntimeInstance) => () => void;
  /** Internal flight-recorder hook called on every committed event across contexts in this group. */
  readonly recordEvent: (context: string, at: number, type: string, payload: Record<string, unknown>) => void;
  /** Look up a registered context runtime by its declared name (for acyclic cross-context `reads`). */
  readonly getContext: (name: string) => RuntimeInstance | undefined;
  /** Subscribe to future context registrations in this group (supports order-independent cross-context `reads`). */
  readonly onRegister: (listener: (name: string, rt: RuntimeInstance) => void) => () => void;
  /** Memoized snapshot inspection across every live machine registered in this group (React 19 `useSyncExternalStore`-safe). */
  readonly inspect: () => Record<string, ContextInspection>;
  /** Export the bounded causal flight-recorder ring buffer (default 200 events) for 1-click deterministic repro. */
  readonly exportTrace: () => readonly FlightTraceEntry[];
  /** Clear the recorded flight-recorder ring buffer. */
  readonly clearTrace: () => void;
  /** Deterministically replay a recorded trace across registered contexts (advancing fake clock if provided). */
  readonly replayTrace: (
    trace: readonly FlightTraceEntry[],
    replayClock?: ClockPort & { advance(ms: number): void },
  ) => number;
  /** Names of all currently registered contexts in registration order. */
  readonly names: () => readonly string[];
  /** Number of currently registered contexts. */
  readonly size: () => number;
  /** Run multiple dispatches atomically: cascading bus publications settle and subscribers flush once at end. */
  readonly batch: <T>(fn: () => T) => T;
  /** Internal subscriber deferral hook used by context runtimes participating in a batch. */
  readonly deferNotify: (fn: () => void) => void;
  /** Subscribe to any committed transition across any machine in this group (DevTools / Inspector). */
  readonly subscribe: (listener: () => void) => () => void;
  /** Dispose every registered machine cleanly in reverse registration order. */
  readonly dispose: () => void;
}

export function createMachineGroup(opts?: {
  readonly clock?: ClockPort;
  readonly bus?: ContextBus;
  readonly maxTraceEvents?: number;
}): MachineGroup {
  const clock = opts?.clock ?? realClock;
  const rawBus = opts?.bus ?? createContextBus();
  const maxTrace = opts?.maxTraceEvents ?? 200;
  const members = new Map<string, { rt: RuntimeInstance; unsub: () => void }>();
  const listeners = new Set<() => void>();
  const regListeners = new Set<(name: string, rt: RuntimeInstance) => void>();
  const flightTrace: FlightTraceEntry[] = [];
  let traceSeq = 0;
  let cachedInspection: Record<string, ContextInspection> | null = null;
  let batchDepth = 0;
  const deferredNotifiers = new Set<() => void>();
  const flushDeferred = () => {
    while (deferredNotifiers.size > 0) {
      const toRun = Array.from(deferredNotifiers);
      deferredNotifiers.clear();
      for (const fn of toRun) fn();
    }
  };
  const runBatch = <T>(fn: () => T): T => {
    batchDepth += 1;
    try {
      return fn();
    } finally {
      batchDepth -= 1;
      if (batchDepth === 0) {
        flushDeferred();
      }
    }
  };
  const bus: ContextBus = {
    publish(fact, payload) {
      runBatch(() => rawBus.publish(fact, payload));
    },
    subscribe(fn) {
      return rawBus.subscribe(fn);
    },
  };
  const deferNotify = (fn: () => void) => {
    if (batchDepth > 0) {
      deferredNotifiers.add(fn);
      return;
    }
    fn();
  };
  const notifyGroupListeners = () => {
    for (const fn of listeners) fn();
  };
  const notify = () => {
    cachedInspection = null;
    deferNotify(notifyGroupListeners);
  };

  return {
    clock,
    bus,
    batch: runBatch,
    deferNotify,
    register(name, rt) {
      let key = name;
      let idx = 2;
      while (members.has(key)) {
        key = `${name}#${idx++}`;
      }
      const unsub = rt.subscribe(notify);
      members.set(key, { rt, unsub });
      for (const rl of regListeners) rl(key, rt);
      notify();
      return () => {
        const entry = members.get(key);
        if (entry && entry.rt === rt) {
          entry.unsub();
          members.delete(key);
          notify();
        }
      };
    },
    recordEvent(context, at, type, payload) {
      if (maxTrace <= 0) return;
      flightTrace.push({
        seq: ++traceSeq,
        at,
        context,
        type,
        payload: cloneSnapshot(payload) as Record<string, unknown>,
      });
      if (flightTrace.length > maxTrace) {
        flightTrace.shift();
      }
    },
    getContext(name) {
      return members.get(name)?.rt;
    },
    onRegister(listener) {
      regListeners.add(listener);
      return () => {
        regListeners.delete(listener);
      };
    },
    inspect() {
      if (cachedInspection !== null) return cachedInspection;
      const out: Record<string, ContextInspection> = {};
      for (const [k, { rt }] of members.entries()) {
        out[k] = rt.inspect();
      }
      cachedInspection = Object.freeze(out);
      return cachedInspection;
    },
    exportTrace() {
      return Object.freeze(flightTrace.slice());
    },
    clearTrace() {
      flightTrace.length = 0;
    },
    replayTrace(trace, replayClock) {
      let replayed = 0;
      let prevAt: number | null = null;
      for (const entry of trace) {
        if (replayClock && prevAt !== null && entry.at > prevAt) {
          replayClock.advance(entry.at - prevAt);
        }
        prevAt = entry.at;
        // Skip internal effect/timer/cross-context events during external input replay
        if (entry.type.includes('.') || entry.type.includes('/') || entry.type.startsWith('after:')) {
          continue;
        }
        const member = members.get(entry.context);
        if (member) {
          member.rt.dispatch(entry.type, { ...entry.payload });
          replayed += 1;
        }
      }
      return replayed;
    },
    names() {
      return Array.from(members.keys());
    },
    size() {
      return members.size;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      const entries = Array.from(members.values()).reverse();
      members.clear();
      flightTrace.length = 0;
      cachedInspection = null;
      for (const { rt, unsub } of entries) {
        unsub();
        rt.dispose();
      }
      listeners.clear();
      regListeners.clear();
    },
  };
}

export interface RuntimeOptions {
  readonly pure: object;
  readonly kernels?: Readonly<Record<string, unknown>>;
  readonly io?: object;
  readonly ports?: Readonly<Record<string, unknown>>;
  readonly initialData?: Readonly<Record<string, unknown>>;
  readonly group?: MachineGroup;
  readonly bus?: ContextBus;
  readonly clock?: ClockPort;
  readonly enforceProperties?: boolean;
  readonly onEvent?: (ev: Record<string, unknown>, state: Record<string, unknown>) => void;
}

export interface RuntimeInstance {
  getState(): Record<string, unknown>;
  /** Referentially-stable snapshot for React 19 `useSyncExternalStore`. */
  getSnapshot(): Record<string, unknown>;
  /** Subscribe to committed state changes (React 19 `useSyncExternalStore` compatible). */
  subscribe(listener: () => void): () => void;
  /** Subscribe ONLY to changes affecting a specific declared view (O(1) selective invalidation). */
  subscribeView(viewName: string, listener: () => void, opts?: { readonly eager?: boolean }): () => void;
  dispatch(name: string, payload?: Record<string, unknown>): void;
  evalView(name: string): unknown;
  inspect(): ContextInspection;
  propertyStats(): Record<string, number>;
  /** Remove keyed machine instances currently resting in their initial state with zero active timers/effects/resources. */
  pruneIdle(): number;
  dispose(): void;
}

export function createContextRuntime(spec: RuntimeSpec, opts: RuntimeOptions): RuntimeInstance {
  const clock = opts.clock ?? opts.group?.clock ?? realClock;
  const ports: Readonly<Record<string, unknown>> = opts.ports ?? {};
  const kernels: Readonly<Record<string, unknown>> = opts.kernels ?? {};
  const bus = opts.bus ?? opts.group?.bus ?? createContextBus();
  const pure = asRecord(opts.pure);
  const scheduleNotify = (fn: () => void) => {
    if (opts.group) {
      opts.group.deferNotify(fn);
    } else {
      fn();
    }
  };
  const io = asRecord(opts.io);
  const enforceProperties = opts.enforceProperties ?? true;
  const hasProperties = enforceProperties && spec.machines.some((m) => m.properties.length > 0);
  const multiMachine = spec.machines.length > 1;
  const recentEvents: InspectionEventEntry[] = [];
  const MAX_RECENT_EVENTS = 50;

  let disposed = false;
  let seq = 0;
  let nextActivationId = 1;
  let nextLaunchId = 1;
  let nextHandleId = 1;

  const machineMap = new Map<string, SpecMachine>();
  const machineHandledEvents = new Map<string, Set<string>>();
  const machineData = new Map<string, Record<string, unknown>>();
  const instances = new Map<string, Map<string, MachineInstance>>(); // machineName -> instanceKey -> MachineInstance
  const machineStateSnaps = new Map<string, unknown>();
  const machineDataSnaps = new Map<string, Record<string, unknown>>();

  for (const m of spec.machines) {
    machineMap.set(m.name, m);
    const handled = new Set<string>();
    for (const t of m.rootTransitions) {
      for (const ev of t.events) handled.add(ev);
    }
    for (const smeta of Object.values(m.states)) {
      for (const t of smeta.transitions) {
        for (const ev of t.events) handled.add(ev);
      }
    }
    for (const eff of spec.effects) {
      const targetM = eff.inMachine ?? spec.machines[0]?.name;
      if (targetM === m.name) {
        for (const tr of eff.triggers) {
          if (!tr.startsWith('enter:')) handled.add(tr);
        }
      }
    }
    machineHandledEvents.set(m.name, handled);
    const defaults = m.dataDefaults();
    if (opts.initialData) {
      const initSrc = multiMachine ? asRecord(opts.initialData[m.name]) : opts.initialData;
      for (const [k, v] of Object.entries(initSrc)) {
        if (v !== undefined) defaults[k] = v;
      }
    }
    machineData.set(m.name, defaults);
    instances.set(m.name, new Map());
  }

  const activeEffects = new Map<number, ActiveEffect>();
  const effectQueues = new Map<string, Array<() => void>>();
  const activeResources = new Map<string, ActiveResource>(); // JSON.stringify([resName, instKey, key])

  const propertyTriggerCount = new Map<string, number>();
  for (const m of spec.machines) {
    for (const name of m.properties) propertyTriggerCount.set(name, 0);
  }

  const queue: QueuedEvent[] = [];
  let draining = false;

  const unsubBus = bus.subscribe((fact, payload) => {
    enqueue(fact, payload);
  });

  function pureForMachine(machineName: string): Record<string, unknown> {
    if (!multiMachine) return pure;
    return asRecord(pure[machineName]);
  }

  function projectState(inst: MachineInstance): Record<string, unknown> {
    const leaf = inst.stack[inst.stack.length - 1];
    const merged: Record<string, unknown> = { state: leaf ? leaf.path : '' };
    for (const node of inst.stack) {
      for (const [k, v] of Object.entries(node.fields)) {
        merged[k] = v;
      }
    }
    return merged;
  }

  function writeBackState(mspec: SpecMachine, inst: MachineInstance, projected: Record<string, unknown>) {
    for (const node of inst.stack) {
      const smeta = mspec.states[node.path];
      if (!smeta) continue;
      for (const f of smeta.ownFields) {
        if (f in projected) {
          node.fields[f] = projected[f];
        }
      }
    }
  }

  function activeNodeFor(inst: MachineInstance, statePath: string): ActiveNode | undefined {
    return inst.stack.find((n) => n.path === statePath);
  }

  function isStateActive(inst: MachineInstance, scopeState: string | null): number | null {
    if (!scopeState) return inst.stack[0]?.activationId ?? 0;
    const node = activeNodeFor(inst, scopeState);
    return node ? node.activationId : null;
  }

  function refreshMachineSnap(m: SpecMachine) {
    const mInsts = instances.get(m.name)!;
    if (m.eachKey) {
      const rec: Record<string, unknown> = {};
      for (const [k, inst] of mInsts.entries()) {
        rec[k] = projectState(inst);
      }
      machineStateSnaps.set(m.name, rec);
    } else {
      const inst = mInsts.get('__singleton__');
      machineStateSnaps.set(m.name, inst ? projectState(inst) : {});
    }
    machineDataSnaps.set(m.name, { ...(machineData.get(m.name) ?? {}) });
  }

  function assembleSnapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (spec.machines.length === 1) {
      const m = spec.machines[0];
      out.data = machineDataSnaps.get(m.name) ?? {};
    }
    for (const m of spec.machines) {
      out[m.name] = machineStateSnaps.get(m.name) ?? {};
      if (multiMachine) {
        out[`${m.name}Data`] = machineDataSnaps.get(m.name) ?? {};
      }
    }
    return out;
  }

  function snapshot(): Record<string, unknown> {
    for (const m of spec.machines) {
      refreshMachineSnap(m);
    }
    return assembleSnapshot();
  }

  function propertySnapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (spec.machines.length === 1) {
      const m = spec.machines[0];
      out.data = cloneSnapshot(machineData.get(m.name) ?? {});
    }
    for (const m of spec.machines) {
      const mInsts = instances.get(m.name)!;
      if (m.eachKey) {
        const rec: Record<string, unknown> = {};
        for (const [k, inst] of mInsts.entries()) {
          rec[k] = cloneSnapshot(projectState(inst));
        }
        out[m.name] = rec;
      } else {
        const inst = mInsts.get('__singleton__');
        out[m.name] = inst ? cloneSnapshot(projectState(inst)) : {};
      }
      if (multiMachine) {
        out[`${m.name}Data`] = cloneSnapshot(machineData.get(m.name) ?? {});
      }
    }
    return out;
  }

  function isFenceValid(fence?: EventFence): boolean {
    if (!fence) return true;
    if (fence.activationId !== undefined) {
      const mInsts = fence.machineName ? instances.get(fence.machineName) : undefined;
      const inst = mInsts && fence.instanceKey ? mInsts.get(fence.instanceKey) : undefined;
      if (!inst || !inst.stack.some((n) => n.activationId === fence.activationId)) {
        return false;
      }
    }
    if (fence.launchId !== undefined && !activeEffects.has(fence.launchId)) return false;
    if (fence.handleId !== undefined) {
      let alive = false;
      for (const r of activeResources.values()) {
        if (r.handleId === fence.handleId && !r.revoked) {
          alive = true;
          break;
        }
      }
      if (!alive) return false;
    }
    return true;
  }

  function enqueue(type: string, payload: Record<string, unknown>, fence?: EventFence) {
    if (disposed) return;
    queue.push({ type, payload, fence });
    if (draining) return;
    const drainQueue = () => {
      draining = true;
      try {
        while (!disposed && queue.length > 0) {
          const item = queue.shift()!;
          if (!isFenceValid(item.fence)) continue;
          processEvent(item.type, item.payload, item.fence);
        }
      } finally {
        draining = false;
      }
    };
    if (opts.group) {
      opts.group.batch(drainQueue);
    } else {
      drainQueue();
    }
  }

  function cancelNodeTimers(inst: MachineInstance, statePath: string, activationId: number) {
    const keep: ActiveTimer[] = [];
    for (const tm of inst.timers) {
      if (tm.statePath === statePath && tm.activationId === activationId) {
        tm.cancel();
      } else {
        keep.push(tm);
      }
    }
    inst.timers = keep;
  }

  function abortEffectsInNode(machineName: string, instanceKey: string, statePath: string, activationId: number) {
    for (const [lid, fx] of Array.from(activeEffects.entries())) {
      if (
        fx.machineName === machineName &&
        fx.instanceKey === instanceKey &&
        fx.scopeState === statePath &&
        fx.activationId === activationId
      ) {
        activeEffects.delete(lid);
        fx.controller.abort();
      }
    }
    const prefix = `${JSON.stringify([machineName, instanceKey, statePath, activationId]).slice(0, -1)},`;
    for (const qk of Array.from(effectQueues.keys())) {
      if (qk.startsWith(prefix)) effectQueues.delete(qk);
    }
  }

  function teardownResource(handle: ActiveResource) {
    handle.revoked = true;
    handle.controller.abort();
    if (handle.cleanup) {
      const fn = handle.cleanup;
      handle.cleanup = null;
      void Promise.resolve(fn()).catch((err) => {
        console.warn('[machine] resource cleanup failed:', err);
      });
    }
  }

  function abortResourcesInNode(machineName: string, instanceKey: string, statePath: string, activationId: number) {
    for (const [rk, res] of Array.from(activeResources.entries())) {
      if (
        res.machineName === machineName &&
        res.instanceKey === instanceKey &&
        res.scopeState === statePath &&
        res.activationId === activationId
      ) {
        activeResources.delete(rk);
        teardownResource(res);
      }
    }
  }

  const viewCache = new Map<string, unknown>();
  const viewSubscribers = new Map<string, Set<() => void>>();
  const eagerViewSubscribers = new Map<string, Set<() => void>>();
  const viewMetaMap = new Map<string, SpecView>();
  const machineToViews = new Map<string, string[]>();
  const crossDepToViews = new Map<string, Map<string, string[]>>(); // targetCtx -> targetView -> localViewNames

  function invalidateMachineViews(machineName: string) {
    const vs = machineToViews.get(machineName);
    if (vs) {
      for (const vname of vs) viewCache.delete(vname);
    }
  }

  for (const v of spec.views) {
    viewMetaMap.set(v.name, v);
    const localMachines =
      v.machines && v.machines.length > 0
        ? v.machines
        : v.machine
          ? [v.machine]
          : v.crossViews && v.crossViews.length > 0
            ? []
            : spec.machines[0]
              ? [spec.machines[0].name]
              : [];
    for (const m of localMachines) {
      const list = machineToViews.get(m) ?? [];
      if (!list.includes(v.name)) list.push(v.name);
      machineToViews.set(m, list);
    }
    if (v.crossViews) {
      for (const cv of v.crossViews) {
        let vm = crossDepToViews.get(cv.context);
        if (!vm) {
          vm = new Map();
          crossDepToViews.set(cv.context, vm);
        }
        const list = vm.get(cv.view) ?? [];
        if (!list.includes(v.name)) list.push(v.name);
        vm.set(cv.view, list);
      }
    }
  }

  function evalViewRaw(viewName: string): unknown {
    const vmeta = viewMetaMap.get(viewName);
    if (!vmeta) return null;
    const fn = getHandler(pure.views, viewName);
    if (!fn) return null;

    if (vmeta.compound && vmeta.reads) {
      const readsObj: Record<string, unknown> = {};
      for (const r of vmeta.reads) {
        if (r.kind === 'cross') {
          const otherRt = opts.group?.getContext(r.context);
          if (!otherRt) {
            throw new Error(
              `[${spec.name}] View '${viewName}' reads '${r.context}/${r.view}', but context '${r.context}' is not registered in the same MachineGroup`,
            );
          }
          readsObj[`${r.context}/${r.view}`] = otherRt.evalView(r.view);
        } else {
          const mspec = machineMap.get(r.machine);
          if (!mspec) return null;
          const data = machineData.get(r.machine) ?? {};
          const mInsts = instances.get(r.machine)!;
          if (mspec.eachKey) {
            const rec: Record<string, unknown> = {};
            for (const [k, inst] of mInsts.entries()) {
              rec[k] = projectState(inst);
            }
            readsObj[r.machine] = { state: rec, data };
          } else {
            const inst = mInsts.get('__singleton__');
            if (!inst) return null;
            if (r.state && !activeNodeFor(inst, r.state)) return null;
            readsObj[r.machine] = { state: projectState(inst), data };
          }
        }
      }
      return callFn(fn, readsObj, kernels);
    }

    const mname = vmeta.machine ?? spec.machines[0]?.name;
    if (!mname) return null;
    const mspec = machineMap.get(mname);
    if (!mspec) return null;
    const data = machineData.get(mname) ?? {};
    const mInsts = instances.get(mname)!;
    if (mspec.eachKey) {
      const rec: Record<string, unknown> = {};
      for (const [k, inst] of mInsts.entries()) {
        rec[k] = projectState(inst);
      }
      return callFn(fn, rec, data, kernels);
    }
    const inst = mInsts.get('__singleton__');
    if (!inst) return null;
    if (vmeta.state && !activeNodeFor(inst, vmeta.state)) return null;
    return callFn(fn, projectState(inst), data, kernels);
  }

  function evalView(viewName: string): unknown {
    if (viewCache.has(viewName)) return viewCache.get(viewName);
    const val = evalViewRaw(viewName);
    viewCache.set(viewName, val);
    return val;
  }

  function reconcileResources() {
    for (const rmeta of spec.resources) {
      const targetMachine = rmeta.inMachine ?? spec.machines[0]?.name ?? null;
      const mspec = targetMachine ? machineMap.get(targetMachine) : undefined;
      const targetInsts: MachineInstance[] = [];
      if (targetMachine && mspec) {
        const mInsts = instances.get(targetMachine)!;
        for (const inst of mInsts.values()) {
          if (isStateActive(inst, rmeta.inState) !== null) {
            targetInsts.push(inst);
          }
        }
      }

      const desiredEntries: Array<{
        rk: string;
        key: string;
        item: unknown;
        inst: MachineInstance | null;
        actId: number;
      }> = [];

      if (targetInsts.length > 0) {
        for (const inst of targetInsts) {
          const actId = isStateActive(inst, rmeta.inState) ?? 0;
          if (rmeta.eachView) {
            const list = evalViewRaw(rmeta.eachView);
            if (Array.isArray(list)) {
              for (const item of list) {
                const key = resourceKeyOf(item);
                desiredEntries.push({
                  rk: JSON.stringify([rmeta.name, inst.instanceKey, key]),
                  key,
                  item,
                  inst,
                  actId,
                });
              }
            }
          } else {
            const key = inst.instanceKey;
            desiredEntries.push({
              rk: JSON.stringify([rmeta.name, inst.instanceKey, '__singleton__']),
              key,
              item: mspec?.eachKey ? inst.instanceKey : undefined,
              inst,
              actId,
            });
          }
        }
      } else if (!rmeta.inState) {
        if (rmeta.eachView) {
          const list = evalViewRaw(rmeta.eachView);
          if (Array.isArray(list)) {
            for (const item of list) {
              const key = resourceKeyOf(item);
              desiredEntries.push({
                rk: JSON.stringify([rmeta.name, '__singleton__', key]),
                key,
                item,
                inst: null,
                actId: 0,
              });
            }
          }
        } else {
          desiredEntries.push({
            rk: JSON.stringify([rmeta.name, '__singleton__', '__singleton__']),
            key: '__singleton__',
            item: undefined,
            inst: null,
            actId: 0,
          });
        }
      }

      const desiredKeys = new Set(desiredEntries.map((d) => d.rk));

      for (const [rk, handle] of Array.from(activeResources.entries())) {
        if (handle.resourceName === rmeta.name && !desiredKeys.has(rk)) {
          activeResources.delete(rk);
          teardownResource(handle);
        }
      }

      for (const { rk, key, item, inst, actId } of desiredEntries) {
        if (activeResources.has(rk)) continue;
        const impl = getHandler(io.resources, rmeta.name);
        if (!impl) continue;

        const handleId = nextHandleId++;
        const controller = new AbortController();
        const instKey = inst?.instanceKey ?? '__singleton__';
        const handle: ActiveResource = {
          handleId,
          resourceName: rmeta.name,
          key,
          machineName: targetMachine,
          instanceKey: instKey,
          scopeState: rmeta.inState,
          activationId: actId,
          controller,
          revoked: false,
        };
        activeResources.set(rk, handle);

        const eachKeyField = mspec?.eachKey ?? null;
        const emit: Record<string, (...args: unknown[]) => void> = {};
        for (const em of rmeta.emits) {
          emit[em.name] = (...args: unknown[]) => {
            if (handle.revoked || disposed) return;
            const payload = packArgs(em.fields, args);
            if (rmeta.eachView) payload.key = key;
            if (eachKeyField && instKey !== '__singleton__') payload[eachKeyField] = instKey;
            enqueue(`${rmeta.name}.${em.name}`, payload, { handleId });
          };
        }

        const scopedPorts: Record<string, unknown> = {};
        for (const u of rmeta.uses) {
          if (u in ports) scopedPorts[u] = ports[u];
        }
        const ctx: Record<string, unknown> = { ...scopedPorts, signal: controller.signal, emit };
        let started: unknown;
        try {
          started = callFn(impl, item, ctx);
        } catch (err) {
          if (activeResources.get(rk) === handle) activeResources.delete(rk);
          teardownResource(handle);
          console.warn(`[${spec.name}] resource '${rmeta.name}' threw synchronously:`, err);
          continue;
        }
        if (typeof started === 'function') {
          const cleanupFn = started as ResourceCleanup;
          if (handle.revoked || disposed) {
            void Promise.resolve(cleanupFn()).catch((err) => {
              console.warn('[machine] sync resource cleanup failed:', err);
            });
          } else {
            handle.cleanup = cleanupFn;
          }
        } else if (isPromiseLike(started)) {
          void Promise.resolve(started)
            .then((cleanupFn) => {
              if (typeof cleanupFn === 'function') {
                const fn = cleanupFn as ResourceCleanup;
                if (handle.revoked || disposed) {
                  void Promise.resolve(fn()).catch((err) => {
                    console.warn('[machine] async resource cleanup failed:', err);
                  });
                } else {
                  handle.cleanup = fn;
                }
              }
            })
            .catch((err) => {
              if (activeResources.get(rk) === handle) activeResources.delete(rk);
              teardownResource(handle);
              console.warn(`[${spec.name}] resource '${rmeta.name}' rejected:`, err);
            });
        }
      }
    }
  }

  function triggerEffects(
    triggerKey: string,
    evPayload: Record<string, unknown>,
    specificInst?: { machineName: string; inst: MachineInstance },
  ) {
    for (const emeta of spec.effects) {
      if (!emeta.triggers.includes(triggerKey)) continue;
      if (specificInst) {
        if (emeta.inMachine && emeta.inMachine !== specificInst.machineName) continue;
        const actId = isStateActive(specificInst.inst, emeta.inState);
        if (actId === null) continue;
        launchEffect(emeta, evPayload, specificInst.machineName, specificInst.inst, actId);
        continue;
      }
      let mname = emeta.inMachine;
      if (!mname && triggerKey.startsWith('enter:')) {
        const rest = triggerKey.slice('enter:'.length);
        const dot = rest.indexOf('.');
        if (dot > 0) {
          const cand = rest.slice(0, dot);
          if (machineMap.has(cand)) mname = cand;
        }
      }
      mname = mname ?? spec.machines[0]?.name ?? null;
      if (!mname) continue;
      const mspec = machineMap.get(mname);
      const mInsts = instances.get(mname)!;
      if (mspec?.eachKey) {
        const rawKey = evPayload[mspec.eachKey];
        if (typeof rawKey === 'string' || typeof rawKey === 'number') {
          const inst = mInsts.get(String(rawKey));
          if (inst) {
            const actId = isStateActive(inst, emeta.inState);
            if (actId !== null) launchEffect(emeta, evPayload, mname, inst, actId);
          }
        } else {
          for (const inst of mInsts.values()) {
            const actId = isStateActive(inst, emeta.inState);
            if (actId !== null) launchEffect(emeta, evPayload, mname, inst, actId);
          }
        }
      } else {
        const inst = mInsts.get('__singleton__');
        if (!inst) continue;
        const actId = isStateActive(inst, emeta.inState);
        if (actId === null) continue;
        launchEffect(emeta, evPayload, mname, inst, actId);
      }
    }
  }

  function launchEffect(
    emeta: SpecEffect,
    evPayload: Record<string, unknown>,
    machineName: string,
    inst: MachineInstance,
    actId: number,
  ) {
    const impl = getHandler(io.effects, emeta.name);
    if (!impl) return;
    const scopeState = emeta.inState;
    const instKey = inst.instanceKey;
    const conc = emeta.concurrency;

    const concKey =
      conc.kind === 'leading_by' || conc.kind === 'queue_by'
        ? String(evPayload[conc.field] ?? '')
        : '__default__';

    if (conc.kind === 'latest') {
      for (const [lid, fx] of Array.from(activeEffects.entries())) {
        if (
          fx.effectName === emeta.name &&
          fx.machineName === machineName &&
          fx.instanceKey === instKey &&
          fx.activationId === actId
        ) {
          activeEffects.delete(lid);
          fx.controller.abort();
        }
      }
    } else if (conc.kind === 'leading' || conc.kind === 'leading_by') {
      for (const fx of activeEffects.values()) {
        if (
          fx.effectName === emeta.name &&
          fx.machineName === machineName &&
          fx.instanceKey === instKey &&
          fx.activationId === actId &&
          fx.concKey === concKey
        ) {
          return;
        }
      }
    } else if (conc.kind === 'queue_by') {
      const qKey = JSON.stringify([machineName, instKey, scopeState ?? '', actId, emeta.name, concKey]);
      const busy = Array.from(activeEffects.values()).some(
        (fx) =>
          fx.effectName === emeta.name &&
          fx.machineName === machineName &&
          fx.instanceKey === instKey &&
          fx.activationId === actId &&
          fx.concKey === concKey,
      );
      if (busy) {
        const q = effectQueues.get(qKey) ?? [];
        q.push(() => {
          if (!disposed && isStateActive(inst, scopeState) === actId) {
            runEffectNow(emeta, evPayload, machineName, inst, actId, scopeState, concKey, qKey);
          }
        });
        effectQueues.set(qKey, q);
        return;
      }
      runEffectNow(emeta, evPayload, machineName, inst, actId, scopeState, concKey, qKey);
      return;
    }

    runEffectNow(emeta, evPayload, machineName, inst, actId, scopeState, concKey, null);
  }

  function runEffectNow(
    emeta: SpecEffect,
    evPayload: Record<string, unknown>,
    machineName: string,
    inst: MachineInstance,
    actId: number,
    scopeState: string | null,
    concKey: string,
    qKey: string | null,
  ) {
    const impl = getHandler(io.effects, emeta.name);
    if (!impl) return;
    const mspec = machineMap.get(machineName);
    const eachKeyField = mspec?.eachKey ?? null;
    const instKey = inst.instanceKey;

    const launchId = nextLaunchId++;
    const controller = new AbortController();
    activeEffects.set(launchId, {
      launchId,
      effectName: emeta.name,
      machineName,
      instanceKey: instKey,
      scopeState,
      activationId: actId,
      controller,
      concKey,
    });

    const emit: Record<string, (...args: unknown[]) => void> = {};
    for (const em of emeta.emits) {
      emit[em.name] = (...args: unknown[]) => {
        if (!activeEffects.has(launchId) || disposed) return;
        const payload = packArgs(em.fields, args);
        if (eachKeyField && instKey !== '__singleton__') payload[eachKeyField] = instKey;
        enqueue(`${emeta.name}.${em.name}`, payload, { launchId });
      };
    }

    const scopedPorts: Record<string, unknown> = {};
    for (const u of emeta.uses) {
      if (u in ports) scopedPorts[u] = ports[u];
    }
    const effectData: unknown =
      emeta.inMachine || !multiMachine
        ? { ...(machineData.get(machineName) ?? {}) }
        : Object.fromEntries(spec.machines.map((m) => [m.name, { ...(machineData.get(m.name) ?? {}) }]));
    const ctx: Record<string, unknown> = {
      ...scopedPorts,
      signal: controller.signal,
      data: effectData,
      ok: (...args: unknown[]): EffectResult => ({ __effect: emeta.name, __kind: 'ok', args }),
      fail: (...args: unknown[]): EffectResult => ({ __effect: emeta.name, __kind: 'fail', args }),
      emit,
    };

    const arg =
      emeta.triggers.some((t) => t.startsWith('enter:')) && Object.keys(evPayload).length === 0
        ? {
            ...projectState(inst),
            ...(eachKeyField && instKey !== '__singleton__' ? { [eachKeyField]: instKey } : {}),
          }
        : evPayload;

    let started: unknown;
    try {
      started = callFn(impl, arg, ctx);
    } catch (err) {
      started = Promise.reject(err);
    }

    void Promise.resolve(started)
      .then(
        (raw) => {
          if (!activeEffects.has(launchId) || disposed) return;
          const res = isPlainObject(raw) ? (raw as unknown as EffectResult) : null;
          if (res && res.__effect !== emeta.name) {
            throw new Error(`[${spec.name}] Effect '${emeta.name}' returned foreign result from '${res.__effect}'`);
          }
          const isOk = res?.__kind === 'ok';
          const payload = isOk
            ? packArgs(emeta.okFields, res.args)
            : packArgs(emeta.failFields, res?.args ?? ['effect failed']);
          if (eachKeyField && instKey !== '__singleton__') payload[eachKeyField] = instKey;
          const evName = isOk ? `${emeta.name}.ok` : `${emeta.name}.fail`;
          enqueue(evName, payload, { launchId });
        },
        (err) => {
          if (!activeEffects.has(launchId) || disposed) return;
          const msg = err instanceof Error ? err.message : String(err);
          const payload = packArgs(emeta.failFields, [msg]);
          if (eachKeyField && instKey !== '__singleton__') payload[eachKeyField] = instKey;
          enqueue(`${emeta.name}.fail`, payload, { launchId });
        },
      )
      .finally(() => {
        activeEffects.delete(launchId);
        if (qKey) {
          const q = effectQueues.get(qKey);
          if (q && q.length > 0) {
            const nextRun = q.shift()!;
            if (q.length === 0) effectQueues.delete(qKey);
            nextRun();
          }
        }
      });
  }

  function exitStackTo(mspec: SpecMachine, inst: MachineInstance, targetDepth: number) {
    const mpure = pureForMachine(mspec.name);
    const data = machineData.get(mspec.name) ?? {};
    while (inst.stack.length > targetDepth) {
      const node = inst.stack[inst.stack.length - 1];
      const smeta = mspec.states[node.path];

      cancelNodeTimers(inst, node.path, node.activationId);
      abortEffectsInNode(mspec.name, inst.instanceKey, node.path, node.activationId);
      abortResourcesInNode(mspec.name, inst.instanceKey, node.path, node.activationId);

      if (smeta) {
        const projected = projectState(inst);
        for (const hname of smeta.onExitHooks) {
          const hfn = getHandler(mpure.hooks, hname);
          if (hfn) {
            callFn(hfn, projected, data, kernels);
            writeBackState(mspec, inst, projected);
          }
        }
        for (const pub of smeta.onExitPub) {
          const payload: Record<string, unknown> = {};
          for (const a of pub.args) payload[a] = projected[a];
          if (mspec.eachKey && inst.instanceKey !== '__singleton__') {
            payload[mspec.eachKey] = inst.instanceKey;
          }
          bus.publish(pub.fact, payload);
        }
      }
      inst.stack.pop();
    }
  }

  function enterNodes(
    mspec: SpecMachine,
    inst: MachineInstance,
    chain: readonly string[],
    startIdx: number,
    inputFields: Record<string, unknown>,
  ) {
    const mpure = pureForMachine(mspec.name);
    const data = machineData.get(mspec.name) ?? {};
    const entered: Array<{ path: string; actId: number }> = [];

    for (let i = startIdx; i < chain.length; i++) {
      const path = chain[i];
      const smeta = mspec.states[path];
      if (!smeta) continue;
      const defaults = smeta.defaults();
      const ownFields: Record<string, unknown> = { ...defaults };
      for (const f of smeta.ownFields) {
        if (f in inputFields) ownFields[f] = inputFields[f];
      }
      const actId = nextActivationId++;
      inst.stack.push({ path, activationId: actId, fields: ownFields });
      entered.push({ path, actId });

      const projected = projectState(inst);
      for (const hname of smeta.onEnterHooks) {
        const hfn = getHandler(mpure.hooks, hname);
        if (hfn) {
          callFn(hfn, projected, data, kernels);
          writeBackState(mspec, inst, projected);
        }
      }
      for (const pub of smeta.onEnterPub) {
        const payload: Record<string, unknown> = {};
        for (const a of pub.args) payload[a] = projected[a];
        if (mspec.eachKey && inst.instanceKey !== '__singleton__') {
          payload[mspec.eachKey] = inst.instanceKey;
        }
        bus.publish(pub.fact, payload);
      }

      for (const tm of smeta.timers) {
        let ms: number | null = null;
        if (tm.delay.kind === 'fixed') {
          ms = tm.delay.ms;
        } else {
          const fn = getHandler(mpure.timers, tm.delay.fnName);
          if (fn) {
            const raw = callFn(fn, projectState(inst), data, kernels);
            if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
              ms = raw;
            }
          }
        }
        if (ms !== null) {
          const cancel = clock.setTimeout(() => {
            const p: Record<string, unknown> = {};
            if (mspec.eachKey && inst.instanceKey !== '__singleton__') {
              p[mspec.eachKey] = inst.instanceKey;
            }
            enqueue(tm.key, p, {
              machineName: mspec.name,
              instanceKey: inst.instanceKey,
              activationId: actId,
            });
          }, ms);
          inst.timers.push({ statePath: path, activationId: actId, cancel });
        }
      }
    }

    // Trigger `enter:<state>` and `enter:<machine>.<state>` effects AFTER full leaf stack is entered
    for (const { path } of entered) {
      triggerEffects(`enter:${path}`, {}, { machineName: mspec.name, inst });
      triggerEffects(`enter:${mspec.name}.${path}`, {}, { machineName: mspec.name, inst });
    }
  }

  function transitionInstance(
    mspec: SpecMachine,
    inst: MachineInstance,
    targetPath: string,
    fields: Record<string, unknown>,
  ) {
    const targetChain = descendToLeaf(mspec, targetPath);
    const curChain = inst.stack.map((n) => n.path);

    let lca = 0;
    const selfIdx = curChain.indexOf(targetPath);
    if (selfIdx !== -1) {
      // External self-transition or ancestor self-transition: exit targetPath and below, then re-enter!
      lca = selfIdx;
    } else {
      while (lca < curChain.length && lca < targetChain.length && curChain[lca] === targetChain[lca]) {
        lca++;
      }
    }

    exitStackTo(mspec, inst, lca);
    enterNodes(mspec, inst, targetChain, lca, fields);
    invalidateMachineViews(mspec.name);
    reconcileResources();
  }

  function bootstrapInstance(mspec: SpecMachine, instanceKey: string): MachineInstance {
    const inst: MachineInstance = {
      machineName: mspec.name,
      instanceKey,
      stack: [],
      timers: [],
    };
    instances.get(mspec.name)!.set(instanceKey, inst);
    if (mspec.initialState) {
      const chain = descendToLeaf(mspec, mspec.initialState);
      enterNodes(mspec, inst, chain, 0, {});
    }
    return inst;
  }

  function makeNextBuilders(allowedTargets: readonly string[]): Record<string, unknown> {
    const next: Record<string, unknown> = {};
    for (const t of allowedTargets) {
      if (t === 'stay') {
        next.stay = (): TransitionDecision => ({ __target: 'stay' });
      } else {
        const fn = (fields: Record<string, unknown> = {}): TransitionDecision => ({ __target: t, fields });
        next[t] = fn;
        // Also expose short leaf alias if unambiguous (e.g. `waitingApproval` for `running.waitingApproval`)
        const leaf = t.includes('.') ? t.slice(t.lastIndexOf('.') + 1) : t;
        if (!(leaf in next)) next[leaf] = fn;
      }
    }
    return next;
  }

  function parseDecision(raw: unknown, allowedTargets: readonly string[]): TransitionDecision | null {
    if (!isPlainObject(raw) || typeof raw.__target !== 'string') return null;
    if (!allowedTargets.includes(raw.__target)) {
      throw new Error(
        `[${spec.name}] Undeclared transition target '${raw.__target}' (allowed: ${allowedTargets.join(', ')})`,
      );
    }
    return {
      __target: raw.__target,
      fields: isPlainObject(raw.fields) ? raw.fields : {},
    };
  }

  function checkProperties(before: Record<string, unknown>, after: Record<string, unknown>, ev: Record<string, unknown>) {
    if (!enforceProperties) return;
    for (const m of spec.machines) {
      const mpure = pureForMachine(m.name);
      for (const propName of m.properties) {
        const fn = getHandler(mpure.properties, propName);
        if (!fn) continue;
        const result = callFn(fn, before, after, ev, kernels);
        if (result === false) {
          throw new Error(`[${spec.name}] Property violated: "${propName}" on event "${String(ev.type)}"`);
        }
        if (result === true) {
          propertyTriggerCount.set(propName, (propertyTriggerCount.get(propName) ?? 0) + 1);
        }
      }
    }
  }

  function resolveAutoBind(
    autoBind: SpecAutoBind | undefined,
    fallbackTarget: string,
    payload: Record<string, unknown>,
    prevProjected: Record<string, unknown>,
  ): TransitionDecision {
    if (!autoBind) {
      return { __target: fallbackTarget, fields: payload };
    }
    if (autoBind.target === 'stay') {
      return { __target: 'stay' };
    }
    const fields: Record<string, unknown> = {};
    for (const arg of autoBind.args) {
      fields[arg] = arg in payload ? payload[arg] : prevProjected[arg];
    }
    return { __target: autoBind.target, fields };
  }

  function evalSetAssignValue(
    a: SpecSetAssign,
    payload: Record<string, unknown>,
    prevProjected: Record<string, unknown>,
    data: Record<string, unknown>,
  ): unknown {
    if (a.kind === 'lit') return a.value();
    if (a.kind === 'ev') return payload[a.source];
    if (a.kind === 'state') return prevProjected[a.source];
    return data[a.source];
  }

  function applySetToDecision(
    dec: TransitionDecision,
    assigns: readonly SpecSetAssign[] | undefined,
    payload: Record<string, unknown>,
    prevProjected: Record<string, unknown>,
    data: Record<string, unknown>,
  ): TransitionDecision {
    if (!assigns || assigns.length === 0) return dec;
    const fields: Record<string, unknown> = { ...(dec.fields ?? {}) };
    const dataUpdates: Array<[string, unknown]> = [];
    for (const a of assigns) {
      const val = evalSetAssignValue(a, payload, prevProjected, data);
      if (a.target === 'state') {
        fields[a.field] = val;
      } else {
        dataUpdates.push([a.field, val]);
      }
    }
    for (const [k, v] of dataUpdates) {
      data[k] = v;
    }
    return { __target: dec.__target, fields };
  }

  function stepMachineInstance(
    mspec: SpecMachine,
    inst: MachineInstance,
    type: string,
    payload: Record<string, unknown>,
    stamped: Record<string, unknown>,
    fence?: EventFence,
  ): boolean {
    const mpure = pureForMachine(mspec.name);
    const data = machineData.get(mspec.name) ?? {};
    const prevProjected = projectState(inst);

    // 1. Timer match on exact fenced node
    if (fence?.activationId !== undefined && type.startsWith('after:')) {
      const node = inst.stack.find((n) => n.activationId === fence.activationId);
      const smeta = node ? mspec.states[node.path] : undefined;
      const timer = smeta?.timers.find((t) => t.key === type);
      if (node && timer) {
        const handler = getHandler(mpure[node.path], type);
        const next = makeNextBuilders(timer.targets);
        const projected = projectState(inst);
        const raw = handler
          ? callFn(handler, projected, stamped, next, data, kernels)
          : applySetToDecision(
              resolveAutoBind(timer.autoBind, timer.targets[0], payload, prevProjected),
              timer.set,
              payload,
              prevProjected,
              data,
            );
        const res = parseDecision(raw, timer.targets);
        if (res && res.__target !== 'stay') {
          transitionInstance(mspec, inst, res.__target, res.fields ?? {});
        } else {
          if (handler) writeBackState(mspec, inst, projected);
          invalidateMachineViews(mspec.name);
          reconcileResources();
        }
        return true;
      }
      return false;
    }

    // 2. Bubble from leaf state up through ancestors to machine root (first match wins!)
    let matched: SpecTransition | undefined;
    let scopeKey = 'root';
    for (let i = inst.stack.length - 1; i >= 0; i--) {
      const p = inst.stack[i].path;
      const smeta = mspec.states[p];
      const found = smeta?.transitions.find((t) => t.events.includes(type));
      if (found) {
        matched = found;
        scopeKey = p;
        break;
      }
    }
    if (!matched) {
      matched = mspec.rootTransitions.find((t) => t.events.includes(type));
      scopeKey = 'root';
    }

    if (matched) {
      const handler = getHandler(mpure[scopeKey], type);
      if (matched.targets.length === 0) {
        const projected = projectState(inst);
        if (handler) {
          callFn(handler, projected, stamped, data, kernels);
          writeBackState(mspec, inst, projected);
        } else if (matched.set && matched.set.length > 0) {
          const dataUpdates: Array<[string, unknown]> = [];
          for (const a of matched.set) {
            const val = evalSetAssignValue(a, payload, prevProjected, data);
            if (a.target === 'state') {
              projected[a.field] = val;
            } else {
              dataUpdates.push([a.field, val]);
            }
          }
          for (const [k, v] of dataUpdates) {
            data[k] = v;
          }
          writeBackState(mspec, inst, projected);
        }
        invalidateMachineViews(mspec.name);
        reconcileResources();
      } else {
        const next = makeNextBuilders(matched.targets);
        const projected = projectState(inst);
        const raw = handler
          ? callFn(handler, projected, stamped, next, data, kernels)
          : applySetToDecision(
              resolveAutoBind(matched.autoBind, matched.targets[0], payload, prevProjected),
              matched.set,
              payload,
              prevProjected,
              data,
            );
        const res = parseDecision(raw, matched.targets);
        if (res && res.__target !== 'stay') {
          const ep = matched.emitPubs.find((x) => x.target === res.__target);
          transitionInstance(mspec, inst, res.__target, res.fields ?? {});
          if (ep) {
            const p: Record<string, unknown> = {};
            for (const a of ep.args) p[a] = payload[a] ?? prevProjected[a];
            if (mspec.eachKey && inst.instanceKey !== '__singleton__') {
              p[mspec.eachKey] = inst.instanceKey;
            }
            bus.publish(`${spec.name}/${ep.fact}`, p);
          }
        } else {
          if (handler) writeBackState(mspec, inst, projected);
          invalidateMachineViews(mspec.name);
          reconcileResources();
        }
      }
      return true;
    }
    return false;
  }

  function processEvent(type: string, payload: Record<string, unknown>, fence?: EventFence) {
    const before = hasProperties ? propertySnapshot() : null;
    const stamped: Record<string, unknown> = { ...payload, type, $id: `${spec.name}-${++seq}`, $at: clock.now() };
    recentEvents.push({ at: stamped.$at as number, type });
    if (recentEvents.length > MAX_RECENT_EVENTS) recentEvents.shift();
    if (opts.group) {
      opts.group.recordEvent(spec.name, stamped.$at as number, type, payload);
    }

    const dirtyMachines = new Set<string>();
    for (const mspec of spec.machines) {
      if (fence?.machineName && fence.machineName !== mspec.name) continue;
      const mInsts = instances.get(mspec.name)!;
      if (mspec.eachKey) {
        const rawKey = payload[mspec.eachKey];
        if (typeof rawKey === 'string' || typeof rawKey === 'number') {
          const k = String(rawKey);
          const existing = mInsts.get(k);
          if (!existing && !machineHandledEvents.get(mspec.name)?.has(type)) {
            continue;
          }
          const inst = existing ?? bootstrapInstance(mspec, k);
          if (!existing) dirtyMachines.add(mspec.name);
          if (stepMachineInstance(mspec, inst, type, payload, stamped, fence)) {
            dirtyMachines.add(mspec.name);
          }
        } else {
          // Unkeyed broadcast event (e.g. hubClient/left) routes to all active instances!
          for (const inst of Array.from(mInsts.values())) {
            if (stepMachineInstance(mspec, inst, type, payload, stamped, fence)) {
              dirtyMachines.add(mspec.name);
            }
          }
        }
      } else {
        const inst = mInsts.get('__singleton__');
        if (inst && stepMachineInstance(mspec, inst, type, payload, stamped, fence)) {
          dirtyMachines.add(mspec.name);
        }
      }
    }

    if (!type.startsWith('after:')) {
      triggerEffects(type, payload);
    }

    // Auto-prune ephemeral keyed machines once an instance rests in its initial leaf state
    // with zero active timers/effects/resources.
    for (const mspec of spec.machines) {
      if (!mspec.eachKey || !mspec.autoPrune || !mspec.initialState) continue;
      const initChain = descendToLeaf(mspec, mspec.initialState);
      const initLeaf = initChain[initChain.length - 1];
      const mInsts = instances.get(mspec.name)!;
      for (const [k, inst] of Array.from(mInsts.entries())) {
        const curLeaf = inst.stack[inst.stack.length - 1]?.path;
        if (curLeaf !== initLeaf || inst.timers.length > 0) continue;
        const hasFx = Array.from(activeEffects.values()).some(
          (fx) => fx.machineName === mspec.name && fx.instanceKey === k,
        );
        if (hasFx) continue;
        const hasRes = Array.from(activeResources.values()).some(
          (r) => r.machineName === mspec.name && r.instanceKey === k,
        );
        if (hasRes) continue;
        mInsts.delete(k);
        dirtyMachines.add(mspec.name);
      }
    }

    for (const mname of dirtyMachines) {
      const mspec = machineMap.get(mname);
      if (mspec) refreshMachineSnap(mspec);
    }
    const after = dirtyMachines.size > 0 ? assembleSnapshot() : cachedSnapshot;
    cachedSnapshot = after;
    cachedInspection = null;

    const dirtyViews = new Set<string>();
    for (const mname of dirtyMachines) {
      const vs = machineToViews.get(mname);
      if (vs) {
        for (const vname of vs) {
          viewCache.delete(vname);
          dirtyViews.add(vname);
        }
      }
    }

    if (hasProperties && before) {
      checkProperties(before, after, stamped);
    }
    if (opts.onEvent) {
      opts.onEvent(stamped, after);
    }
    for (const vname of dirtyViews) {
      const esubs = eagerViewSubscribers.get(vname);
      if (esubs) {
        for (const fn of esubs) fn();
      }
      const vsubs = viewSubscribers.get(vname);
      if (vsubs) {
        for (const fn of vsubs) scheduleNotify(fn);
      }
    }
    if (dirtyMachines.size > 0) {
      for (const fn of subscribers) scheduleNotify(fn);
    }
  }

  const subscribers = new Set<() => void>();
  let groupRegUnsub: (() => void) | null = null;
  const attachedCrossContexts = new Map<string, { rt: RuntimeInstance; unsubs: Array<() => void> }>();

  function attachCrossContext(targetCtxName: string, targetRt: RuntimeInstance) {
    const depViews = crossDepToViews.get(targetCtxName);
    if (!depViews) return;
    const prev = attachedCrossContexts.get(targetCtxName);
    if (prev && prev.rt === targetRt) return;
    if (prev) {
      for (const u of prev.unsubs) u();
      attachedCrossContexts.delete(targetCtxName);
    }
    const unsubs: Array<() => void> = [];
    for (const [targetView, localViews] of depViews.entries()) {
      const unsub = targetRt.subscribeView(
        targetView,
        () => {
          if (disposed) return;
          for (const lv of localViews) {
            viewCache.delete(lv);
          }
          reconcileResources();
          for (const lv of localViews) {
            const esubs = eagerViewSubscribers.get(lv);
            if (esubs) {
              for (const fn of esubs) fn();
            }
            const vsubs = viewSubscribers.get(lv);
            if (vsubs) {
              for (const fn of vsubs) scheduleNotify(fn);
            }
          }
          for (const fn of subscribers) scheduleNotify(fn);
        },
        { eager: true },
      );
      unsubs.push(unsub);
    }
    attachedCrossContexts.set(targetCtxName, { rt: targetRt, unsubs });
    // Invalidate local views that read the newly attached or replaced context
    for (const localViews of depViews.values()) {
      for (const lv of localViews) viewCache.delete(lv);
    }
    if (prev) {
      reconcileResources();
      for (const localViews of depViews.values()) {
        for (const lv of localViews) {
          const esubs = eagerViewSubscribers.get(lv);
          if (esubs) {
            for (const fn of esubs) fn();
          }
          const vsubs = viewSubscribers.get(lv);
          if (vsubs) {
            for (const fn of vsubs) scheduleNotify(fn);
          }
        }
      }
      for (const fn of subscribers) scheduleNotify(fn);
    }
  }

  let cachedSnapshot: Record<string, unknown> = {};
  let cachedInspection: ContextInspection | null = null;

  // Bootstrap all singleton machines while holding `draining = true` so any re-entrant
  // `on_enter emit pub` events queue safely until `cachedSnapshot` is initialized!
  draining = true;
  try {
    for (const m of spec.machines) {
      if (!m.eachKey) {
        bootstrapInstance(m, '__singleton__');
      }
    }
    cachedSnapshot = snapshot();
    reconcileResources();
    viewCache.clear();
    cachedSnapshot = snapshot();
    cachedInspection = null;
  } finally {
    draining = false;
  }
  if (queue.length > 0 && !disposed) {
    draining = true;
    try {
      while (queue.length > 0 && !disposed) {
        const next = queue.shift()!;
        if (!isFenceValid(next.fence)) continue;
        processEvent(next.type, next.payload, next.fence);
      }
    } finally {
      draining = false;
    }
  }

  const allowedIn = new Set(spec.inFacts);

  let unregisterFromGroup: (() => void) | null = null;

  const rtInstance: RuntimeInstance = {
    getState: () => snapshot(),
    getSnapshot: () => cachedSnapshot,
    subscribe(listener: () => void) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    subscribeView(viewName: string, listener: () => void, subOpts?: { readonly eager?: boolean }) {
      const targetMap = subOpts?.eager ? eagerViewSubscribers : viewSubscribers;
      let set = targetMap.get(viewName);
      if (!set) {
        set = new Set();
        targetMap.set(viewName, set);
      }
      set.add(listener);
      return () => {
        set!.delete(listener);
        if (set!.size === 0) targetMap.delete(viewName);
      };
    },
    dispatch(name: string, payload: Record<string, unknown> = {}) {
      if (!allowedIn.has(name)) {
        throw new Error(`[${spec.name}] Undeclared 'in' fact '${name}'`);
      }
      enqueue(name, payload);
    },
    evalView,
    inspect(): ContextInspection {
      if (cachedInspection !== null) return cachedInspection;
      const timers: Array<{
        readonly machine: string;
        readonly instanceKey: string;
        readonly statePath: string;
        readonly activationId: number;
      }> = [];
      for (const [mName, mInsts] of instances.entries()) {
        for (const [iKey, inst] of mInsts.entries()) {
          for (const tm of inst.timers) {
            timers.push({
              machine: mName,
              instanceKey: iKey,
              statePath: tm.statePath,
              activationId: tm.activationId,
            });
          }
        }
      }
      const effects = Array.from(activeEffects.values()).map((fx) => ({
        launchId: fx.launchId,
        effect: fx.effectName,
        scopeState: fx.scopeState,
        instanceKey: fx.instanceKey,
      }));
      const resources = Array.from(activeResources.values()).map((r) => ({
        handleId: r.handleId,
        resource: r.resourceName,
        key: r.key,
        scopeState: r.scopeState,
      }));
      cachedInspection = Object.freeze({
        context: spec.name,
        disposed,
        snapshot: cachedSnapshot,
        activeTimers: timers,
        activeEffects: effects,
        activeResources: resources,
        recentEvents: recentEvents.slice(),
      });
      return cachedInspection;
    },
    propertyStats: () => Object.fromEntries(propertyTriggerCount.entries()),
    pruneIdle(): number {
      let pruned = 0;
      const dirtyMachines = new Set<string>();
      for (const mspec of spec.machines) {
        if (!mspec.eachKey || !mspec.initialState) continue;
        const initChain = descendToLeaf(mspec, mspec.initialState);
        const initLeaf = initChain[initChain.length - 1];
        const mInsts = instances.get(mspec.name)!;
        for (const [k, inst] of Array.from(mInsts.entries())) {
          const curLeaf = inst.stack[inst.stack.length - 1]?.path;
          if (curLeaf !== initLeaf || inst.timers.length > 0) continue;
          const hasFx = Array.from(activeEffects.values()).some(
            (fx) => fx.machineName === mspec.name && fx.instanceKey === k,
          );
          if (hasFx) continue;
          const hasRes = Array.from(activeResources.values()).some(
            (r) => r.machineName === mspec.name && r.instanceKey === k,
          );
          if (hasRes) continue;
          mInsts.delete(k);
          dirtyMachines.add(mspec.name);
          pruned += 1;
        }
      }
      if (pruned > 0) {
        for (const mname of dirtyMachines) {
          const mspec = machineMap.get(mname);
          if (mspec) refreshMachineSnap(mspec);
        }
        cachedSnapshot = assembleSnapshot();
        cachedInspection = null;
        for (const mname of dirtyMachines) {
          const vs = machineToViews.get(mname);
          if (vs) {
            for (const vname of vs) {
              viewCache.delete(vname);
              const vsubs = viewSubscribers.get(vname);
              if (vsubs) {
                for (const fn of vsubs) fn();
              }
            }
          }
        }
        for (const fn of subscribers) fn();
      }
      return pruned;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cachedInspection = null;
      unregisterFromGroup?.();
      unregisterFromGroup = null;
      groupRegUnsub?.();
      groupRegUnsub = null;
      for (const { unsubs } of attachedCrossContexts.values()) {
        for (const u of unsubs) u();
      }
      attachedCrossContexts.clear();
      subscribers.clear();
      viewSubscribers.clear();
      viewCache.clear();
      effectQueues.clear();
      queue.length = 0;
      recentEvents.length = 0;
      unsubBus();
      for (const mInsts of instances.values()) {
        for (const inst of mInsts.values()) {
          for (const tm of inst.timers) tm.cancel();
          inst.timers = [];
        }
      }
      for (const fx of activeEffects.values()) fx.controller.abort();
      activeEffects.clear();
      for (const r of activeResources.values()) teardownResource(r);
      activeResources.clear();
    },
  };

  if (opts.group) {
    unregisterFromGroup = opts.group.register(spec.name, rtInstance);
    if (crossDepToViews.size > 0) {
      for (const targetCtxName of crossDepToViews.keys()) {
        const existing = opts.group.getContext(targetCtxName);
        if (existing) attachCrossContext(targetCtxName, existing);
      }
      groupRegUnsub = opts.group.onRegister((regName, regRt) => {
        if (crossDepToViews.has(regName)) {
          attachCrossContext(regName, regRt);
        }
      });
    }
  }

  return rtInstance;
}

// ---------------------------------------------------------------------------
// Deterministic Chaos Fuzzer + Mutation-Based Anti-Vacuity Verifier (`machine verify`)
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mutateSnapshotVariants(
  snap: Record<string, unknown>,
  ev: Record<string, unknown>,
  spec?: RuntimeSpec,
): Array<Record<string, unknown>> {
  const variants: Array<Record<string, unknown>> = [];
  const evStrings = Object.entries(ev)
    .filter(([k, v]) => k !== 'type' && k !== '$id' && typeof v === 'string' && v.length > 0)
    .map(([, v]) => v as string);
  const keyedNames = new Set(
    (spec?.machines ?? []).filter((m) => m.eachKey).map((m) => m.name),
  );

  const pushFieldMutations = (
    recordObj: Record<string, unknown>,
    getTarget: (cloned: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    for (const [k, v] of Object.entries(recordObj)) {
      if (k === 'state') {
        const vs = cloneSnapshot(snap);
        getTarget(vs).state = '__mutated_state__';
        variants.push(vs);
        continue;
      }
      if (Array.isArray(v)) {
        const v1 = cloneSnapshot(snap);
        getTarget(v1)[k] = v.length > 0 ? v.slice(1) : ['__mutated_item__'];
        variants.push(v1);
        const v2 = cloneSnapshot(snap);
        getTarget(v2)[k] = [...v, evStrings[0] ?? '__mutated_extra__'];
        variants.push(v2);
        for (const s of evStrings.slice(1, 3)) {
          const vs = cloneSnapshot(snap);
          getTarget(vs)[k] = [...v, s];
          variants.push(vs);
        }
      } else if (typeof v === 'boolean') {
        const v1 = cloneSnapshot(snap);
        getTarget(v1)[k] = !v;
        variants.push(v1);
      } else if (typeof v === 'string' || v === null) {
        const v1 = cloneSnapshot(snap);
        getTarget(v1)[k] = v === '__mutated__' ? '' : '__mutated__';
        variants.push(v1);
      } else if (typeof v === 'number') {
        const v1 = cloneSnapshot(snap);
        getTarget(v1)[k] = v + 999;
        variants.push(v1);
      } else if (isPlainObject(v)) {
        const v1 = cloneSnapshot(snap);
        const m = { ...(v as Record<string, unknown>), __mutated_key__: ['__mutated__'] };
        getTarget(v1)[k] = m;
        variants.push(v1);
      }
    }
  };

  for (const [topKey, topVal] of Object.entries(snap)) {
    if (!isPlainObject(topVal)) continue;
    const isKeyedMap =
      keyedNames.has(topKey) ||
      (!('state' in topVal) &&
        Object.values(topVal).some((v) => isPlainObject(v) && typeof v.state === 'string'));

    if (isKeyedMap) {
      const entries = Object.entries(topVal);
      // Mutate up to 3 existing keyed instances' states & fields
      for (const [instKey, instVal] of entries.slice(0, 3)) {
        if (!isPlainObject(instVal)) continue;
        pushFieldMutations(
          instVal,
          (cloned) => (cloned[topKey] as Record<string, Record<string, unknown>>)[instKey],
        );
      }
      // Drop an existing entry when non-empty
      if (entries.length > 0) {
        const vDrop = cloneSnapshot(snap);
        delete (vDrop[topKey] as Record<string, unknown>)[entries[0][0]];
        variants.push(vDrop);
      }
      // Inject synthetic mutated-state instance(s) so empty or reset maps also test invariants
      const vInject = cloneSnapshot(snap);
      (vInject[topKey] as Record<string, unknown>).__mutated_instance__ = {
        state: '__mutated_state__',
      };
      variants.push(vInject);
      if (evStrings[0]) {
        const vInjectEv = cloneSnapshot(snap);
        (vInjectEv[topKey] as Record<string, unknown>)[evStrings[0]] = {
          state: '__mutated_state__',
        };
        variants.push(vInjectEv);
      }
      continue;
    }

    pushFieldMutations(topVal, (cloned) => cloned[topKey] as Record<string, unknown>);
  }
  return variants;
}

export interface VerifyContextOptions {
  readonly steps?: number;
  readonly seed?: number;
  readonly io?: object;
  readonly ports?: Readonly<Record<string, unknown>>;
  readonly kernels?: Readonly<Record<string, unknown>>;
  readonly step: (
    rng: () => number,
    rt: RuntimeInstance,
    bus: ContextBus,
    clock: ClockPort & { advance(ms: number): void },
  ) => void;
  readonly checkVacuity?: boolean;
  readonly requiredStates?: readonly string[];
}

export interface VerifyContextReport {
  readonly context: string;
  readonly steps: number;
  readonly seed: number;
  readonly visitedStates: readonly string[];
  readonly propertyChecks: Readonly<Record<string, number>>;
  readonly propertyMutationCatches: Readonly<Record<string, number>>;
}

export async function verifyContext(
  spec: RuntimeSpec,
  pure: object,
  opts: VerifyContextOptions,
): Promise<VerifyContextReport> {
  const steps = opts.steps ?? 500;
  const seed = opts.seed ?? 1337;
  const checkVacuity = opts.checkVacuity ?? true;
  const rng = mulberry32(seed);
  const clock = createFakeClock(1_000_000);
  const bus = createContextBus();
  const visitedStates = new Set<string>();
  const propertyChecks: Record<string, number> = {};
  const propertyMutationCatches: Record<string, number> = {};
  const pureRec = asRecord(pure);
  const multi = spec.machines.length > 1;

  for (const m of spec.machines) {
    for (const p of m.properties) {
      propertyChecks[p] = 0;
      propertyMutationCatches[p] = 0;
    }
  }

  let prevSnap: Record<string, unknown> | null = null;
  const history: string[] = [];

  function recordStates(snap: Record<string, unknown>) {
    for (const m of spec.machines) {
      const val = snap[m.name];
      if (!isPlainObject(val)) continue;
      if (m.eachKey) {
        const curKeys = Object.keys(val);
        for (const instVal of Object.values(val)) {
          if (isPlainObject(instVal) && typeof instVal.state === 'string') {
            visitedStates.add(`${m.name}.${instVal.state}`);
          }
        }
        if (m.autoPrune && m.initialState) {
          const prevRaw = prevSnap ? prevSnap[m.name] : null;
          const prevVal = isPlainObject(prevRaw) ? prevRaw : null;
          const hadPruned =
            curKeys.length === 0 || (prevVal !== null && Object.keys(prevVal).some((k) => !(k in val)));
          if (hadPruned) {
            let leaf = m.initialState;
            while (m.states[leaf]?.initialChild) leaf = `${leaf}.${m.states[leaf].initialChild}`;
            visitedStates.add(`${m.name}.${leaf}`);
          }
        }
      } else if (typeof val.state === 'string') {
        visitedStates.add(`${m.name}.${val.state}`);
      }
    }
  }

  const rt = createContextRuntime(spec, {
    pure,
    kernels: opts.kernels,
    io: opts.io,
    ports: opts.ports,
    bus,
    clock,
    enforceProperties: true,
    onEvent(ev, after) {
      history.push(String(ev.type));
      if (history.length > 25) history.shift();
      recordStates(after);
      const before = prevSnap ?? after;
      if (checkVacuity) {
        for (const m of spec.machines) {
          const mpure = multi ? asRecord(pureRec[m.name]) : pureRec;
          for (const propName of m.properties) {
            propertyChecks[propName] = (propertyChecks[propName] ?? 0) + 1;
            const fn = getHandler(mpure.properties, propName);
            if (!fn) continue;
            // Once a property has proven sensitive >= 5 times, skip extra mutation clones for speed
            if ((propertyMutationCatches[propName] ?? 0) >= 5) continue;
            for (const mutated of mutateSnapshotVariants(after, ev, spec)) {
              const res = callFn(fn, before, mutated, ev, opts.kernels ?? {});
              if (res === false) {
                propertyMutationCatches[propName] = (propertyMutationCatches[propName] ?? 0) + 1;
                break;
              }
            }
          }
        }
      }
      prevSnap = after;
    },
  });

  prevSnap = rt.getState();
  recordStates(prevSnap);

  const deepStructEqual = (a: unknown, b: unknown, depth = 0): boolean => {
    if (Object.is(a, b)) return true;
    if (depth > 8 || a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (!deepStructEqual(a[i], b[i], depth + 1)) return false;
      }
      return true;
    }
    if (!isStrictPlainObject(a) || !isStrictPlainObject(b)) return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!(k in b) || !deepStructEqual(a[k], b[k], depth + 1)) return false;
    }
    return true;
  };

  const verifyKernelViewDeterminism = () => {
    if (!opts.kernels) return;
    const snap = rt.getState();
    const viewsTable = asRecord(pureRec.views);
    for (const v of spec.views) {
      if (v.crossViews && v.crossViews.length > 0) continue;
      const fn = getHandler(viewsTable, v.name);
      if (!fn) continue;
      if (v.compound && v.reads) {
        const readsObj: Record<string, unknown> = {};
        let ready = true;
        for (const r of v.reads) {
          if (r.kind === 'cross') {
            ready = false;
            break;
          }
          const st = snap[r.machine];
          const dataKey = spec.machines.length > 1 ? `${r.machine}Data` : 'data';
          const data = snap[dataKey] ?? {};
          readsObj[r.machine] = { state: st, data };
        }
        if (!ready) continue;
        const first = callFn(fn, readsObj, opts.kernels);
        const second = callFn(fn, readsObj, opts.kernels);
        if (!deepStructEqual(first, second)) {
          throw new Error(
            `[machine verify] Non-deterministic kernel view '${v.name}' in '${spec.name}' (returned different outputs on identical snapshot!)`,
          );
        }
      } else {
        const mname = v.machine ?? spec.machines[0]?.name;
        if (!mname) continue;
        const st = snap[mname];
        if (v.state && (!isPlainObject(st) || (st.state !== v.state && !String(st.state ?? '').startsWith(`${v.state}.`)))) {
          continue;
        }
        const dataKey = spec.machines.length > 1 ? `${mname}Data` : 'data';
        const data = snap[dataKey] ?? {};
        const first = callFn(fn, st, data, opts.kernels);
        const second = callFn(fn, st, data, opts.kernels);
        if (!deepStructEqual(first, second)) {
          throw new Error(
            `[machine verify] Non-deterministic kernel view '${v.name}' in '${spec.name}' (returned different outputs on identical snapshot!)`,
          );
        }
      }
    }
  };

  try {
    for (let i = 0; i < steps; i++) {
      opts.step(rng, rt, bus, clock);
      if (opts.kernels && i % 50 === 0) {
        verifyKernelViewDeterminism();
      }
      if (i % 5 === 0) {
        await Promise.resolve();
      }
    }
    if (opts.kernels) verifyKernelViewDeterminism();
    await Promise.resolve();
  } catch (err) {
    rt.dispose();
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `[machine verify] FAILED '${spec.name}' (seed=${seed}, recent=[${history.join(' -> ')}]): ${msg}`,
    );
  }

  rt.dispose();

  if (opts.requiredStates) {
    for (const req of opts.requiredStates) {
      if (!visitedStates.has(req)) {
        throw new Error(
          `[machine verify] '${spec.name}' never visited required state '${req}' in ${steps} steps (visited: ${Array.from(visitedStates).join(', ')})`,
        );
      }
    }
  }

  if (checkVacuity) {
    for (const [propName, catches] of Object.entries(propertyMutationCatches)) {
      if (catches === 0) {
        throw new Error(
          `[machine verify] Vacuous property detected in '${spec.name}': "${propName}" passed every state mutation across ${steps} chaos steps (tautology or never exercised!)`,
        );
      }
    }
  }

  return {
    context: spec.name,
    steps,
    seed,
    visitedStates: Array.from(visitedStates).sort(),
    propertyChecks,
    propertyMutationCatches,
  };
}

const STRING_POOL = ['id-1', 'id-2', 'hub-a', 'host-a.example', 'host-b.example'] as const;

function synthValue(
  schema: SpecTypeSchema,
  rng: () => number,
  valueSamples?: Readonly<Record<string, ValueSampleGenerator | readonly unknown[]>>,
  depth = 0,
): unknown {
  if (depth > 3) return '';
  switch (schema.kind) {
    case 'string':
      return STRING_POOL[Math.floor(rng() * STRING_POOL.length)];
    case 'bool':
      return rng() < 0.55;
    case 'number':
      return Math.floor(rng() * 5);
    case 'opaque': {
      if (
        schema.name &&
        valueSamples &&
        Object.prototype.hasOwnProperty.call(valueSamples, schema.name)
      ) {
        const entry = valueSamples[schema.name];
        if (typeof entry === 'function') return entry(rng);
        if (Array.isArray(entry) && entry.length > 0) {
          return entry[Math.floor(rng() * entry.length)];
        }
      }
      return {};
    }
    case 'literal':
      return schema.value;
    case 'optional':
      return rng() < 0.3 ? null : synthValue(schema.inner, rng, valueSamples, depth + 1);
    case 'list': {
      const len = Math.floor(rng() * 3);
      const arr: unknown[] = [];
      for (let i = 0; i < len; i++) arr.push(synthValue(schema.inner, rng, valueSamples, depth + 1));
      return arr;
    }
    case 'map': {
      const out: Record<string, unknown> = {};
      if (rng() < 0.6) {
        const k = STRING_POOL[Math.floor(rng() * STRING_POOL.length)];
        out[k] = synthValue(schema.value, rng, valueSamples, depth + 1);
      }
      return out;
    }
    case 'union':
      return schema.parts.length === 0
        ? null
        : synthValue(schema.parts[Math.floor(rng() * schema.parts.length)], rng, valueSamples, depth + 1);
    case 'struct': {
      const obj: Record<string, unknown> = {};
      for (const [k, s] of Object.entries(schema.fields)) {
        obj[k] = synthValue(s, rng, valueSamples, depth + 1);
      }
      return obj;
    }
  }
}

function synthFields(
  fields: SpecFieldSchemas | undefined,
  rng: () => number,
  valueSamples?: Readonly<Record<string, ValueSampleGenerator | readonly unknown[]>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!fields) return out;
  for (const [k, s] of Object.entries(fields)) {
    out[k] = synthValue(s, rng, valueSamples, 0);
  }
  return out;
}

export type ValueSampleGenerator = (rng: () => number) => unknown;

export interface AutoVerifyOptions {
  readonly steps?: number;
  readonly seed?: number;
  readonly checkVacuity?: boolean;
  readonly requiredStates?: readonly string[];
  readonly kernels?: Readonly<Record<string, unknown>>;
  /**
   * Typed sample generators (or sample value arrays) keyed by `value type` name for
   * `{ kind: 'opaque', name }` fields so `autoVerifyContext` fuzzes realistic organ payloads
   * instead of empty `{}` objects.
   */
  readonly valueSamples?: Readonly<Record<string, ValueSampleGenerator | readonly unknown[]>>;
}

/**
 * Zero-boilerplate deterministic chaos fuzzer + mutation anti-vacuity verifier.
 * Synthesizes typed random `in` facts, cross-context `pub fact`s, chaotic delayed/failing/succeeding
 * effects, resource emits, and fake-clock timer jumps purely from `spec.schemas`!
 */
export async function autoVerifyContext(
  spec: RuntimeSpec,
  pure: object,
  opts: AutoVerifyOptions = {},
): Promise<VerifyContextReport> {
  const seed = opts.seed ?? 1337;
  const steps = opts.steps ?? 1000;
  const ioRng = mulberry32(seed ^ 0x9e3779b9);
  const schemas = spec.schemas;
  const valueSamples = opts.valueSamples;

  const autoEffects: Record<string, unknown> = {};
  for (const eff of spec.effects) {
    const effSchema = schemas?.effects[eff.name];
    autoEffects[eff.name] = async (input: Record<string, unknown>, ctx: Record<string, unknown>) => {
      const emitTable = asRecord(ctx.emit);
      for (const em of eff.emits) {
        if (ioRng() < 0.45) {
          const fn = getHandler(emitTable, em.name);
          if (fn) {
            const p = synthFields(effSchema?.emits[em.name], ioRng, valueSamples);
            callFn(fn, ...em.fields.map((f) => p[f]));
          }
        }
      }
      const r = ioRng();
      if (r < 0.12) {
        // Occasionally hang until aborted or state timer expires
        return new Promise(() => {});
      }
      if (r < 0.58) {
        const okFn = getHandler(ctx, 'ok');
        const p = synthFields(effSchema?.ok, ioRng, valueSamples);
        // Echo matching key fields (e.g. holdId / host / clientMsgId / dirPath) from input when present!
        for (const f of eff.okFields) {
          if (f in input && input[f] !== undefined) p[f] = input[f];
        }
        return okFn ? callFn(okFn, ...eff.okFields.map((f) => p[f])) : { __effect: eff.name, __kind: 'ok', args: [] };
      }
      const failFn = getHandler(ctx, 'fail');
      const p = synthFields(effSchema?.fail, ioRng, valueSamples);
      for (const f of eff.failFields) {
        if (f in input && input[f] !== undefined) p[f] = input[f];
      }
      return failFn ? callFn(failFn, ...eff.failFields.map((f) => p[f])) : { __effect: eff.name, __kind: 'fail', args: [] };
    };
  }

  const autoResources: Record<string, unknown> = {};
  for (const res of spec.resources) {
    const resSchema = schemas?.resources[res.name];
    autoResources[res.name] = (_item: unknown, ctx: Record<string, unknown>) => {
      const emitTable = asRecord(ctx.emit);
      for (const em of res.emits) {
        if (ioRng() < 0.5) {
          const fn = getHandler(emitTable, em.name);
          if (fn) {
            const p = synthFields(resSchema?.emits[em.name], ioRng, valueSamples);
            callFn(fn, ...em.fields.map((f) => p[f]));
          }
        }
      }
      return () => {};
    };
  }

  const inNames = spec.inFacts;
  const crossNames = Object.keys(schemas?.crossFacts ?? {});

  return verifyContext(spec, pure, {
    steps,
    seed,
    checkVacuity: opts.checkVacuity ?? true,
    requiredStates: opts.requiredStates,
    kernels: opts.kernels,
    io: { effects: autoEffects, resources: autoResources },
    step(rng, rt, bus, clock) {
      const r = rng();
      if (r < 0.14) {
        clock.advance(rng() < 0.5 ? 200 : 10_000);
      } else if (crossNames.length > 0 && r < 0.28) {
        const cf = crossNames[Math.floor(rng() * crossNames.length)];
        bus.publish(cf, synthFields(schemas?.crossFacts[cf], rng, valueSamples));
      } else if (inNames.length > 0) {
        const inf = inNames[Math.floor(rng() * inNames.length)];
        rt.dispatch(inf, synthFields(schemas?.inFacts[inf], rng, valueSamples));
      }
    },
  });
}

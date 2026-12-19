export interface ClockPort {
    now(): number;
    setTimeout(fn: () => void, ms: number): () => void;
}
export declare const realClock: ClockPort;
export interface ContextBus {
    publish(fact: string, payload: Record<string, unknown>): void;
    subscribe(listener: (fact: string, payload: Record<string, unknown>) => void): () => void;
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
export type SpecSetAssign = {
    readonly field: string;
    readonly target: 'state' | 'data';
    readonly kind: 'lit';
    readonly value: () => unknown;
} | {
    readonly field: string;
    readonly target: 'state' | 'data';
    readonly kind: 'ev' | 'state' | 'data';
    readonly source: string;
};
export interface SpecTransition {
    readonly events: readonly string[];
    readonly targets: readonly string[];
    readonly emitPubs: readonly SpecTransitionEmitPub[];
    readonly autoBind?: SpecAutoBind;
    readonly set?: readonly SpecSetAssign[];
}
export type SpecTimerDelay = {
    readonly kind: 'fixed';
    readonly ms: number;
} | {
    readonly kind: 'dynamic';
    readonly fnName: string;
};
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
    readonly ownFields: readonly string[];
    readonly defaults: () => Record<string, unknown>;
    readonly onEnterHooks: readonly string[];
    readonly onEnterSet?: readonly SpecSetAssign[];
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
export type SpecConcurrency = {
    readonly kind: 'latest';
} | {
    readonly kind: 'leading';
} | {
    readonly kind: 'leading_by';
    readonly field: string;
} | {
    readonly kind: 'queue_by';
    readonly field: string;
};
export interface SpecEmitVariant {
    readonly name: string;
    readonly fields: readonly string[];
}
export interface SpecEffect {
    readonly name: string;
    readonly inMachine: string | null;
    readonly inState: string | null;
    readonly concurrency: SpecConcurrency;
    readonly deadlineMs?: number | null;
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
export type SpecViewRead = {
    readonly kind: 'local';
    readonly machine: string;
    readonly state: string | null;
} | {
    readonly kind: 'cross';
    readonly context: string;
    readonly view: string;
};
export interface SpecView {
    readonly name: string;
    readonly isPub: boolean;
    readonly reads: readonly SpecViewRead[];
    readonly hasParams?: boolean;
}
export type SpecTypeSchema = {
    readonly kind: 'string';
} | {
    readonly kind: 'bool';
} | {
    readonly kind: 'number';
} | {
    readonly kind: 'bytes';
} | {
    readonly kind: 'recursive';
} | {
    readonly kind: 'opaque';
    readonly name?: string;
} | {
    readonly kind: 'literal';
    readonly value: string;
} | {
    readonly kind: 'optional';
    readonly inner: SpecTypeSchema;
} | {
    readonly kind: 'list';
    readonly inner: SpecTypeSchema;
} | {
    readonly kind: 'map';
    readonly key?: SpecTypeSchema;
    readonly value: SpecTypeSchema;
} | {
    readonly kind: 'union';
    readonly parts: readonly SpecTypeSchema[];
} | {
    readonly kind: 'struct';
    readonly name?: string;
    readonly fields: Readonly<Record<string, SpecTypeSchema>>;
};
export type SpecFieldSchemas = Readonly<Record<string, SpecTypeSchema>>;
export interface SpecSchemas {
    readonly inFacts: Readonly<Record<string, SpecFieldSchemas>>;
    readonly crossFacts: Readonly<Record<string, SpecFieldSchemas>>;
    readonly effects: Readonly<Record<string, {
        readonly ok: SpecFieldSchemas;
        readonly fail: SpecFieldSchemas;
        readonly emits: Readonly<Record<string, SpecFieldSchemas>>;
    }>>;
    readonly resources: Readonly<Record<string, {
        readonly emits: Readonly<Record<string, SpecFieldSchemas>>;
    }>>;
    readonly data?: Readonly<Record<string, SpecFieldSchemas>>;
    readonly states?: Readonly<Record<string, Readonly<Record<string, SpecFieldSchemas>>>>;
}
export interface SpecCommandGuard {
    readonly view: string;
    readonly field?: string;
}
export interface SpecCommand {
    readonly name: string;
    readonly guard?: SpecCommandGuard;
}
export interface RuntimeSpec {
    readonly name: string;
    readonly inFacts: readonly string[];
    readonly commands?: readonly SpecCommand[];
    readonly machines: readonly SpecMachine[];
    readonly effects: readonly SpecEffect[];
    readonly resources: readonly SpecResource[];
    readonly views: readonly SpecView[];
    readonly schemas?: SpecSchemas;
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
    readonly replayTrace: (trace: readonly FlightTraceEntry[], replayClock?: ClockPort & {
        advance(ms: number): void;
    }) => number;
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
export declare function createMachineGroup(opts?: {
    readonly clock?: ClockPort;
    readonly maxTraceEvents?: number;
}): MachineGroup;
export interface RuntimeOptions {
    readonly pure?: object;
    readonly commands?: object;
    readonly kernels?: Readonly<Record<string, unknown>>;
    readonly io?: object;
    readonly ports?: Readonly<Record<string, unknown>>;
    readonly initialData?: Readonly<Record<string, unknown>>;
    readonly group?: MachineGroup;
    readonly clock?: ClockPort;
    readonly enforceProperties?: boolean;
    readonly onEvent?: (ev: Record<string, unknown>, state: Record<string, unknown>) => void;
}
export interface RuntimeInstance {
    /** Referentially-stable snapshot for React 19 `useSyncExternalStore`. */
    getSnapshot(): Record<string, unknown>;
    /** Subscribe to committed state changes (React 19 `useSyncExternalStore` compatible). */
    subscribe(listener: () => void): () => void;
    /** Subscribe ONLY to changes affecting a specific declared view (O(1) selective invalidation). */
    subscribeView(viewName: string, listener: () => void, opts?: {
        readonly eager?: boolean;
    }): () => void;
    dispatch(name: string, payload?: Record<string, unknown>): void;
    /** Structural check: true iff at least one active state (or root transition) in this context accepts `name` (optionally scoped to keyed instance `key`). */
    canAccept(name: string, key?: string | number): boolean;
    /** Monotonic counter incremented ONLY when a machine's discrete state path changes or a keyed instance is added/removed (NOT on in-state data updates). */
    getStateEpoch(): number;
    evalView(name: string, params?: unknown): unknown;
    inspect(): ContextInspection;
    propertyStats(): Record<string, number>;
    /** Remove keyed machine instances currently resting in their initial state with zero active timers/effects/resources. */
    pruneIdle(): number;
    dispose(): void;
}
export declare function createContextRuntime(spec: RuntimeSpec, opts: RuntimeOptions): RuntimeInstance;

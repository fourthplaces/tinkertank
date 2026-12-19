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
export const realClock = {
    now: () => Date.now(),
    setTimeout(fn, ms) {
        const h = globalThis.setTimeout(fn, ms);
        return () => globalThis.clearTimeout(h);
    },
};
const MAX_BUS_DRAIN_STEPS = 10_000;
function createContextBus() {
    const listeners = new Set();
    const queue = [];
    let draining = false;
    return {
        publish(fact, payload, meta) {
            queue.push({ fact, payload, meta });
            if (draining)
                return;
            draining = true;
            let steps = 0;
            try {
                while (queue.length > 0) {
                    if (++steps > MAX_BUS_DRAIN_STEPS) {
                        queue.length = 0;
                        throw new Error(`[ContextBus] Cycle limit exceeded (${MAX_BUS_DRAIN_STEPS} publications drained without quiescence; last fact: '${fact}')`);
                    }
                    const next = queue.shift();
                    for (const fn of Array.from(listeners)) {
                        fn(next.fact, next.payload, next.meta);
                    }
                }
            }
            finally {
                draining = false;
            }
        },
        subscribe(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
    };
}
function asRecord(v) {
    return v && typeof v === 'object' ? v : {};
}
function getHandler(table, key) {
    const rec = asRecord(table);
    const fn = rec[key];
    return typeof fn === 'function' ? fn : undefined;
}
function callFn(fn, ...args) {
    return fn(...args);
}
function isPlainObject(v) {
    if (typeof v !== 'object' || v === null || Array.isArray(v))
        return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}
/**
 * Shallow-safe structural clone used ONLY for property `before` snapshots and flight recorder.
 * Preserves opaque `value type` instances (`Uint8Array`, `Map`, `Set`, class instances) and
 * avoids `JSON.parse(JSON.stringify(...))` overhead/corruption.
 */
function cloneSnapshot(v, depth = 0) {
    if (v === null || typeof v !== 'object' || depth > 8)
        return v;
    if (Array.isArray(v)) {
        const out = new Array(v.length);
        for (let i = 0; i < v.length; i++)
            out[i] = cloneSnapshot(v[i], depth + 1);
        return out;
    }
    if (!isPlainObject(v))
        return v;
    const out = {};
    for (const [k, val] of Object.entries(v)) {
        const cloned = cloneSnapshot(val, depth + 1);
        if (k === '__proto__') {
            Object.defineProperty(out, k, {
                value: cloned,
                enumerable: true,
                writable: true,
                configurable: true,
            });
        }
        else {
            out[k] = cloned;
        }
    }
    return out;
}
function packArgs(fields, args) {
    if (args.length === 1 && fields.length > 0 && isPlainObject(args[0]) && fields[0] in args[0]) {
        return { ...args[0] };
    }
    const obj = {};
    for (let i = 0; i < fields.length; i++) {
        obj[fields[i]] = args[i];
    }
    return obj;
}
function resourceKeyOf(item) {
    if (typeof item === 'string' || typeof item === 'number')
        return String(item);
    if (isPlainObject(item) && typeof item.id === 'string')
        return item.id;
    throw new Error(`Invalid resource key item (expected string, number, or { id: string }): ${JSON.stringify(item)}`);
}
function isPromiseLike(v) {
    return ((typeof v === 'object' || typeof v === 'function') &&
        v !== null &&
        'then' in v &&
        typeof v.then === 'function');
}
function ancestorsOf(mspec, path) {
    const chain = [];
    let cur = path;
    while (cur) {
        chain.push(cur);
        cur = mspec.states[cur]?.parent ?? null;
    }
    chain.reverse();
    return chain;
}
function descendToLeaf(mspec, path) {
    const chain = ancestorsOf(mspec, path);
    let cur = path;
    while (true) {
        const initCh = mspec.states[cur]?.initialChild ?? null;
        if (!initCh)
            break;
        cur = `${cur}.${initCh}`;
        chain.push(cur);
    }
    return chain;
}
const runtimeIdentityBinders = new WeakMap();
class ScopeNode {
    core;
    parent;
    segment;
    scopePath;
    disposed = false;
    members = new Map();
    children = new Map();
    listeners = new Set();
    regListeners = new Set();
    unregListeners = new Set();
    busListeners = new Set();
    cachedInspection = null;
    notifyListeners;
    onMemberChange;
    api;
    constructor(core, parent, segment, scopePath) {
        this.core = core;
        this.parent = parent;
        this.segment = segment;
        this.scopePath = scopePath;
        this.notifyListeners = () => {
            for (const fn of this.listeners)
                fn();
        };
        this.onMemberChange = () => {
            this.invalidateUp();
        };
        const bus = {
            publish: (fact, payload, meta) => {
                if (this.disposed)
                    return;
                this.core.publishOnScope(this.parent === null ? null : this, fact, payload, meta);
            },
            subscribe: (fn) => {
                this.busListeners.add(fn);
                return () => {
                    this.busListeners.delete(fn);
                };
            },
        };
        this.api = {
            clock: core.clock,
            bus,
            scopeId: scopePath,
            parent: parent ? parent.api : null,
            batch: core.runBatch,
            deferNotify: core.deferNotify,
            createScope: (scopeOpts) => this.createChildScope(scopeOpts),
            register: (name, rt, regOpts) => this.registerMember(name, rt, regOpts),
            recordEvent: (context, at, type, payload, meta) => {
                this.core.recordEvent(context, at, type, payload, {
                    ...meta,
                    ...(this.scopePath && !meta?.scope ? { scope: this.scopePath } : {}),
                });
            },
            getContext: (name) => this.resolveContext(name),
            onRegister: (listener) => {
                this.regListeners.add(listener);
                return () => {
                    this.regListeners.delete(listener);
                };
            },
            onUnregister: (listener) => {
                this.unregListeners.add(listener);
                return () => {
                    this.unregListeners.delete(listener);
                };
            },
            inspect: () => this.inspectSubtree(),
            exportTrace: () => {
                if (this.parent === null) {
                    return Object.freeze(this.core.flightTrace.slice());
                }
                const prefix = `${this.scopePath}/`;
                return Object.freeze(this.core.flightTrace.filter((e) => !e.scope ||
                    e.scope === this.scopePath ||
                    e.scope.startsWith(prefix) ||
                    this.scopePath.startsWith(`${e.scope}/`)));
            },
            clearTrace: () => {
                if (this.parent === null) {
                    this.core.flightTrace.length = 0;
                    return;
                }
                const prefix = `${this.scopePath}/`;
                let write = 0;
                for (let i = 0; i < this.core.flightTrace.length; i += 1) {
                    const e = this.core.flightTrace[i];
                    if (e.scope === this.scopePath || (e.scope && e.scope.startsWith(prefix))) {
                        continue;
                    }
                    this.core.flightTrace[write++] = e;
                }
                this.core.flightTrace.length = write;
            },
            replayTrace: (trace, replayClock) => this.replayTraceInScope(trace, replayClock),
            names: () => Array.from(this.collectEntries('').keys()),
            size: () => this.countEntries(),
            subscribe: (listener) => {
                this.listeners.add(listener);
                return () => {
                    this.listeners.delete(listener);
                };
            },
            dispose: () => this.disposeScope(),
        };
    }
    invalidateUp() {
        let cur = this;
        while (cur) {
            cur.cachedInspection = null;
            if (!cur.disposed) {
                this.core.deferNotify(cur.notifyListeners);
            }
            cur = cur.parent;
        }
    }
    getLocalLogicalEntry(name) {
        const exact = this.members.get(name);
        if (exact)
            return exact;
        for (const entry of this.members.values()) {
            if (entry.logicalName === name)
                return entry;
        }
        return undefined;
    }
    resolveContext(name) {
        const local = this.getLocalLogicalEntry(name);
        if (local)
            return local.rt;
        return this.parent ? this.parent.resolveContext(name) : undefined;
    }
    propagateRegister(logicalName, rt, isOrigin) {
        if (this.disposed)
            return;
        if (!isOrigin && this.getLocalLogicalEntry(logicalName)) {
            // Child scope shadows this context name locally; suppress parent notification.
            return;
        }
        for (const rl of Array.from(this.regListeners))
            rl(logicalName, rt);
        for (const ch of Array.from(this.children.values())) {
            ch.propagateRegister(logicalName, rt, false);
        }
    }
    propagateUnregister(logicalName, rt, isOrigin) {
        if (this.disposed)
            return;
        if (!isOrigin && this.getLocalLogicalEntry(logicalName)) {
            return;
        }
        for (const ul of Array.from(this.unregListeners))
            ul(logicalName, rt);
        for (const ch of Array.from(this.children.values())) {
            ch.propagateUnregister(logicalName, rt, false);
        }
    }
    registerMember(name, rt, regOpts) {
        if (this.disposed) {
            throw new Error(`[MachineGroup] Cannot register '${name}' on disposed scope '${this.scopePath || 'root'}'`);
        }
        const prevLogical = this.getLocalLogicalEntry(name);
        if (regOpts?.instanceKey !== undefined && (!regOpts.instanceKey || regOpts.instanceKey.includes('/'))) {
            throw new Error(`[MachineGroup] Invalid instanceKey '${regOpts.instanceKey}' (must be non-empty and must not contain '/')`);
        }
        const requestedLocal = regOpts?.instanceKey ?? name;
        let localKey = requestedLocal;
        let idx = 2;
        while (this.members.has(localKey)) {
            localKey = `${requestedLocal}#${idx++}`;
        }
        let qualifiedKey = this.scopePath ? `${this.scopePath}/${localKey}` : localKey;
        let qIdx = 2;
        while (this.core.qualifiedMembers.has(qualifiedKey)) {
            qualifiedKey = this.scopePath
                ? `${this.scopePath}/${requestedLocal}#${qIdx++}`
                : `${requestedLocal}#${qIdx++}`;
        }
        const mountGen = ++this.core.nextMountGeneration;
        runtimeIdentityBinders.get(rt)?.(qualifiedKey, mountGen);
        const unsub = rt.subscribe(this.onMemberChange);
        const entry = {
            logicalName: name,
            localKey,
            qualifiedKey,
            rt,
            unsub,
        };
        this.members.set(localKey, entry);
        this.core.qualifiedMembers.set(qualifiedKey, { entry, scope: this });
        const isPrimaryLogical = !prevLogical || localKey === name;
        if (isPrimaryLogical) {
            this.propagateRegister(name, rt, true);
        }
        else if (localKey !== name) {
            for (const rl of Array.from(this.regListeners))
                rl(localKey, rt);
        }
        this.invalidateUp();
        return () => {
            const existing = this.members.get(localKey);
            if (!existing || existing.rt !== rt)
                return;
            const wasActiveLogical = this.getLocalLogicalEntry(name)?.rt === rt;
            existing.unsub();
            this.members.delete(localKey);
            const qRec = this.core.qualifiedMembers.get(qualifiedKey);
            if (qRec && qRec.entry.rt === rt) {
                this.core.qualifiedMembers.delete(qualifiedKey);
            }
            if (!this.disposed && wasActiveLogical) {
                const replacement = this.resolveContext(name);
                if (replacement) {
                    this.propagateRegister(name, replacement, true);
                }
                else {
                    this.propagateUnregister(name, rt, true);
                }
            }
            this.invalidateUp();
        };
    }
    createChildScope(scopeOpts) {
        if (this.disposed) {
            throw new Error(`[MachineGroup] Cannot createScope() on disposed scope '${this.scopePath || 'root'}'`);
        }
        let segment;
        if (scopeOpts?.id !== undefined) {
            segment = scopeOpts.id;
            if (!segment || segment.includes('/')) {
                throw new Error(`[MachineGroup] Invalid scope id '${segment}' (must be non-empty and must not contain '/')`);
            }
            if (this.children.has(segment)) {
                throw new Error(`[MachineGroup] Active child scope '${segment}' already exists in '${this.scopePath || 'root'}'`);
            }
        }
        else {
            do {
                segment = `scope#${++this.core.nextAutoScopeId}`;
            } while (this.children.has(segment));
        }
        const childPath = this.scopePath ? `${this.scopePath}/${segment}` : segment;
        const child = new ScopeNode(this.core, this, segment, childPath);
        this.children.set(segment, child);
        return child.api;
    }
    collectEntries(prefix, out = new Map()) {
        for (const [localKey, entry] of this.members.entries()) {
            const k = prefix ? `${prefix}/${localKey}` : localKey;
            out.set(k, entry.rt);
        }
        for (const [seg, child] of this.children.entries()) {
            const nextPrefix = prefix ? `${prefix}/${seg}` : seg;
            child.collectEntries(nextPrefix, out);
        }
        return out;
    }
    countEntries() {
        let total = this.members.size;
        for (const child of this.children.values()) {
            total += child.countEntries();
        }
        return total;
    }
    inspectSubtree() {
        if (this.cachedInspection !== null)
            return this.cachedInspection;
        const out = {};
        for (const [k, rt] of this.collectEntries('').entries()) {
            out[k] = rt.inspect();
        }
        this.cachedInspection = Object.freeze(out);
        return this.cachedInspection;
    }
    isInSubtree(candidate) {
        let cur = candidate;
        while (cur) {
            if (cur === this)
                return true;
            cur = cur.parent;
        }
        return false;
    }
    replayTraceInScope(trace, replayClock) {
        let replayed = 0;
        let prevAt = null;
        for (const entry of trace) {
            if (replayClock && prevAt !== null && entry.at > prevAt) {
                replayClock.advance(entry.at - prevAt);
            }
            prevAt = entry.at;
            // Skip internal effect/timer/cross-context events during external input replay
            if (entry.type.includes('.') || entry.type.includes('/') || entry.type.startsWith('after:')) {
                continue;
            }
            const qualified = this.core.qualifiedMembers.get(entry.context);
            let targetRt;
            if (qualified && (this.parent === null || this.isInSubtree(qualified.scope))) {
                targetRt = qualified.entry.rt;
            }
            else if (this.parent !== null) {
                targetRt = this.members.get(entry.context)?.rt;
            }
            if (targetRt) {
                targetRt.dispatch(entry.type, { ...entry.payload });
                replayed += 1;
            }
        }
        return replayed;
    }
    deliverBusSubtree(fact, payload, meta) {
        if (this.disposed)
            return;
        for (const fn of Array.from(this.busListeners)) {
            fn(fact, payload, meta);
        }
        for (const child of Array.from(this.children.values())) {
            child.deliverBusSubtree(fact, payload, meta);
        }
    }
    disposeScope() {
        if (this.disposed)
            return;
        this.disposed = true;
        this.core.runBatch(() => {
            // Tear down child scopes first so dependent windows cleanly dispose before parent singletons.
            const childList = Array.from(this.children.values()).reverse();
            this.children.clear();
            for (const child of childList) {
                child.disposeScope();
            }
            const entries = Array.from(this.members.values()).reverse();
            this.members.clear();
            for (const entry of entries) {
                const qRec = this.core.qualifiedMembers.get(entry.qualifiedKey);
                if (qRec && qRec.entry.rt === entry.rt) {
                    this.core.qualifiedMembers.delete(entry.qualifiedKey);
                }
            }
            this.cachedInspection = null;
            for (const entry of entries) {
                entry.unsub();
                entry.rt.dispose();
            }
            if (this.parent) {
                if (this.parent.children.get(this.segment) === this) {
                    this.parent.children.delete(this.segment);
                }
                this.parent.invalidateUp();
            }
            else {
                this.core.flightTrace.length = 0;
            }
            this.listeners.clear();
            this.regListeners.clear();
            this.unregListeners.clear();
            this.busListeners.clear();
        });
    }
}
export function createMachineGroup(opts) {
    const clock = opts?.clock ?? realClock;
    const maxTrace = opts?.maxTraceEvents ?? 0;
    let batchDepth = 0;
    const deferredNotifiers = new Set();
    const flushDeferred = () => {
        while (deferredNotifiers.size > 0) {
            const toRun = Array.from(deferredNotifiers);
            deferredNotifiers.clear();
            batchDepth += 1;
            try {
                for (const fn of toRun)
                    fn();
            }
            finally {
                batchDepth -= 1;
            }
        }
    };
    const runBatch = (fn) => {
        batchDepth += 1;
        try {
            return fn();
        }
        finally {
            batchDepth -= 1;
            if (batchDepth === 0) {
                flushDeferred();
            }
        }
    };
    const deferNotify = (fn) => {
        if (batchDepth > 0) {
            deferredNotifiers.add(fn);
            return;
        }
        fn();
    };
    const busQueue = [];
    let busDraining = false;
    const core = {
        clock,
        maxTrace,
        flightTrace: [],
        traceSeq: 0,
        nextMountGeneration: 0,
        nextAutoScopeId: 0,
        qualifiedMembers: new Map(),
        rootScope: null,
        runBatch,
        deferNotify,
        publishOnScope(targetScope, fact, payload, meta) {
            runBatch(() => {
                busQueue.push({ targetScope, fact, payload, meta });
                if (busDraining)
                    return;
                busDraining = true;
                let steps = 0;
                try {
                    while (busQueue.length > 0) {
                        if (++steps > MAX_BUS_DRAIN_STEPS) {
                            busQueue.length = 0;
                            throw new Error(`[ContextBus] Cycle limit exceeded (${MAX_BUS_DRAIN_STEPS} publications drained without quiescence; last fact: '${fact}')`);
                        }
                        const next = busQueue.shift();
                        const startNode = next.targetScope ?? core.rootScope;
                        startNode?.deliverBusSubtree(next.fact, next.payload, next.meta);
                    }
                }
                finally {
                    busDraining = false;
                }
            });
        },
        recordEvent(context, at, type, payload, meta) {
            if (maxTrace <= 0)
                return;
            core.flightTrace.push({
                seq: ++core.traceSeq,
                at,
                context,
                ...(meta?.sourceContext ? { sourceContext: meta.sourceContext } : {}),
                ...(meta?.scope ? { scope: meta.scope } : {}),
                ...(meta?.mountGeneration !== undefined ? { mountGeneration: meta.mountGeneration } : {}),
                type,
                payload: cloneSnapshot(payload),
            });
            if (core.flightTrace.length > maxTrace) {
                core.flightTrace.shift();
            }
        },
    };
    core.rootScope = new ScopeNode(core, null, '', '');
    return core.rootScope.api;
}
export function createContextRuntime(spec, opts) {
    if (opts.group && opts.clock) {
        throw new Error(`[${spec.name}] Pass either 'group' or 'clock', not both (MachineGroup owns the shared clock)`);
    }
    const clock = opts.group?.clock ?? opts.clock ?? realClock;
    const ports = opts.ports ?? {};
    const kernels = opts.kernels ?? {};
    const bus = opts.group?.bus ?? createContextBus();
    const pure = asRecord(opts.pure);
    // Pre-index stateless command runners and declarative `when <view>[.<field>]` guards once at init.
    const commandSet = new Set();
    const commandRunners = new Map();
    const commandGuards = new Map();
    const commandsTable = asRecord(opts.commands);
    for (const cmd of spec.commands ?? []) {
        commandSet.add(cmd.name);
        const fn = commandsTable[cmd.name];
        if (typeof fn === 'function') {
            commandRunners.set(cmd.name, fn);
        }
        if (cmd.guard) {
            commandGuards.set(cmd.name, cmd.guard);
        }
    }
    const scheduleNotify = (fn) => {
        if (opts.group) {
            opts.group.deferNotify(fn);
        }
        else {
            fn();
        }
    };
    const io = asRecord(opts.io);
    const enforceProperties = opts.enforceProperties ?? false;
    const hasProperties = enforceProperties && spec.machines.some((m) => m.properties.length > 0);
    const MAX_RECENT_EVENTS = 50;
    const recentEventsRing = new Array(MAX_RECENT_EVENTS);
    let recentEventsWrite = 0;
    let recentEventsCount = 0;
    let disposed = false;
    let seq = 0;
    let pubSeq = 0;
    let stateEpoch = 0;
    let commitRevision = 1;
    let lastStep = null;
    let boundInstanceKey = opts.instanceKey ?? spec.name;
    let mountGeneration = 1;
    let nextActivationId = 1;
    let nextLaunchId = 1;
    let nextHandleId = 1;
    let pendingPublications = null;
    const emitBusFact = (fact, payload) => {
        const meta = Object.freeze({
            sourceContext: spec.name,
            sourceInstance: boundInstanceKey,
            mountGeneration,
            seq: ++pubSeq,
        });
        if (pendingPublications !== null) {
            pendingPublications.push({ fact, payload, meta });
        }
        else {
            bus.publish(fact, payload, meta);
        }
    };
    const machineMap = new Map();
    const machineHandledEvents = new Map();
    const eventToMachines = new Map();
    const contextHandledFacts = new Set();
    const triggerToEffects = new Map();
    for (const eff of spec.effects) {
        for (const tr of eff.triggers) {
            let list = triggerToEffects.get(tr);
            if (!list) {
                list = [];
                triggerToEffects.set(tr, list);
            }
            list.push(eff);
            if (!tr.startsWith('enter:'))
                contextHandledFacts.add(tr);
        }
    }
    const autoPruneMachines = [];
    const machineData = new Map();
    const instances = new Map(); // machineName -> instanceKey -> MachineInstance
    const machineStateSnaps = new Map();
    const machineDataSnaps = new Map();
    for (const m of spec.machines) {
        machineMap.set(m.name, m);
        const handled = new Set();
        for (const t of m.rootTransitions) {
            for (const ev of t.events)
                handled.add(ev);
        }
        for (const smeta of Object.values(m.states)) {
            for (const t of smeta.transitions) {
                for (const ev of t.events)
                    handled.add(ev);
            }
        }
        for (const eff of spec.effects) {
            const targetM = eff.inMachine ?? spec.machines[0]?.name;
            if (targetM === m.name) {
                for (const tr of eff.triggers) {
                    if (!tr.startsWith('enter:'))
                        handled.add(tr);
                }
            }
        }
        machineHandledEvents.set(m.name, handled);
        for (const ev of handled) {
            contextHandledFacts.add(ev);
            let list = eventToMachines.get(ev);
            if (!list) {
                list = [];
                eventToMachines.set(ev, list);
            }
            list.push(m);
        }
        if (m.eachKey && m.autoPrune && m.initialState) {
            const initChain = descendToLeaf(m, m.initialState);
            const initLeaf = initChain[initChain.length - 1];
            if (initLeaf)
                autoPruneMachines.push({ mspec: m, initLeaf });
        }
        const defaults = m.dataDefaults();
        if (opts.initialData) {
            const initSrc = asRecord(opts.initialData[m.name]);
            for (const [k, v] of Object.entries(initSrc)) {
                if (v !== undefined)
                    defaults[k] = v;
            }
        }
        machineData.set(m.name, defaults);
        instances.set(m.name, new Map());
    }
    const activeEffects = new Map();
    const effectQueues = new Map();
    const activeResources = new Map(); // JSON.stringify([resName, instKey, key])
    const propertyTriggerCount = new Map();
    for (const m of spec.machines) {
        for (const name of m.properties)
            propertyTriggerCount.set(name, 0);
    }
    const queue = [];
    let draining = false;
    const unsubBus = bus.subscribe((fact, payload) => {
        if (!contextHandledFacts.has(fact))
            return;
        enqueue(fact, payload);
    });
    function pureForMachine(machineName) {
        return asRecord(pure[machineName]);
    }
    function projectState(inst) {
        const leaf = inst.stack[inst.stack.length - 1];
        const merged = { state: leaf ? leaf.path : '' };
        for (const node of inst.stack) {
            for (const [k, v] of Object.entries(node.fields)) {
                merged[k] = v;
            }
        }
        return merged;
    }
    function writeBackState(mspec, inst, projected) {
        for (const node of inst.stack) {
            const smeta = mspec.states[node.path];
            if (!smeta)
                continue;
            for (const f of smeta.ownFields) {
                if (f in projected) {
                    node.fields[f] = projected[f];
                }
            }
        }
    }
    function activeNodeFor(inst, statePath) {
        return inst.stack.find((n) => n.path === statePath);
    }
    function isStateActive(inst, scopeState) {
        // Unscoped effects/resources (scopeState === null) live for the context/instance
        // lifetime, not for whichever top-level state happens to be active on stack[0].
        if (!scopeState)
            return 0;
        const node = activeNodeFor(inst, scopeState);
        return node ? node.activationId : null;
    }
    function refreshMachineSnap(m, changedKeys) {
        const mInsts = instances.get(m.name);
        if (m.eachKey) {
            const prev = machineStateSnaps.get(m.name);
            if (changedKeys && prev) {
                const rec = { ...prev };
                for (const k of changedKeys) {
                    const inst = mInsts.get(k);
                    if (inst) {
                        rec[k] = projectState(inst);
                    }
                    else {
                        delete rec[k];
                    }
                }
                machineStateSnaps.set(m.name, rec);
            }
            else {
                const rec = {};
                for (const [k, inst] of mInsts.entries()) {
                    rec[k] = projectState(inst);
                }
                machineStateSnaps.set(m.name, rec);
            }
        }
        else {
            const inst = mInsts.get('__singleton__');
            machineStateSnaps.set(m.name, inst ? projectState(inst) : {});
        }
        machineDataSnaps.set(m.name, { ...(machineData.get(m.name) ?? {}) });
    }
    function assembleSnapshot() {
        const out = {};
        for (const m of spec.machines) {
            out[m.name] = machineStateSnaps.get(m.name) ?? {};
            out[`${m.name}Data`] = machineDataSnaps.get(m.name) ?? {};
        }
        return out;
    }
    function propertySnapshot(type, fence) {
        const out = {};
        const isTimer = type.startsWith('after:');
        for (const m of spec.machines) {
            const couldStep = (!fence?.machineName || fence.machineName === m.name) &&
                (isTimer ||
                    (machineHandledEvents.get(m.name)?.has(type) ?? false) ||
                    Boolean(m.eachKey && m.autoPrune));
            if (!couldStep) {
                out[m.name] = machineStateSnaps.get(m.name) ?? {};
                out[`${m.name}Data`] = machineDataSnaps.get(m.name) ?? {};
                continue;
            }
            const mInsts = instances.get(m.name);
            if (m.eachKey) {
                const rec = {};
                for (const [k, inst] of mInsts.entries()) {
                    rec[k] = cloneSnapshot(projectState(inst));
                }
                out[m.name] = rec;
            }
            else {
                const inst = mInsts.get('__singleton__');
                out[m.name] = inst ? cloneSnapshot(projectState(inst)) : {};
            }
            out[`${m.name}Data`] = cloneSnapshot(machineData.get(m.name) ?? {});
        }
        return out;
    }
    function isFenceValid(fence) {
        if (!fence)
            return true;
        if (fence.activationId !== undefined) {
            const mInsts = fence.machineName ? instances.get(fence.machineName) : undefined;
            const inst = mInsts && fence.instanceKey ? mInsts.get(fence.instanceKey) : undefined;
            if (!inst || !inst.stack.some((n) => n.activationId === fence.activationId)) {
                return false;
            }
        }
        if (fence.launchId !== undefined && !activeEffects.has(fence.launchId))
            return false;
        if (fence.handleId !== undefined) {
            let alive = false;
            for (const r of activeResources.values()) {
                if (r.handleId === fence.handleId && !r.revoked) {
                    alive = true;
                    break;
                }
            }
            if (!alive)
                return false;
        }
        return true;
    }
    function enqueue(type, payload, fence) {
        if (disposed)
            return;
        queue.push({ type, payload, fence });
        if (draining)
            return;
        const drainQueue = () => {
            draining = true;
            try {
                while (!disposed && queue.length > 0) {
                    const item = queue.shift();
                    if (!isFenceValid(item.fence)) {
                        lastStep = Object.freeze({
                            outcome: 'ignored_stale',
                            commitRevision,
                            stateEpoch,
                            dirtyViews: Object.freeze([]),
                        });
                        continue;
                    }
                    processEvent(item.type, item.payload, item.fence);
                }
            }
            finally {
                draining = false;
            }
        };
        if (opts.group) {
            opts.group.batch(drainQueue);
        }
        else {
            drainQueue();
        }
    }
    function cancelNodeTimers(inst, statePath, activationId) {
        const keep = [];
        for (const tm of inst.timers) {
            if (tm.statePath === statePath && tm.activationId === activationId) {
                tm.cancel();
            }
            else {
                keep.push(tm);
            }
        }
        inst.timers = keep;
    }
    function abortEffectsInNode(machineName, instanceKey, statePath, activationId) {
        for (const [lid, fx] of Array.from(activeEffects.entries())) {
            if (fx.machineName === machineName &&
                fx.instanceKey === instanceKey &&
                fx.scopeState === statePath &&
                fx.activationId === activationId) {
                activeEffects.delete(lid);
                fx.cancelDeadline?.();
                fx.cancelDeadline = undefined;
                if (!fx.settled) {
                    fx.controller.abort();
                }
            }
        }
        const prefix = `${JSON.stringify([machineName, instanceKey, statePath, activationId]).slice(0, -1)},`;
        for (const qk of Array.from(effectQueues.keys())) {
            if (qk.startsWith(prefix))
                effectQueues.delete(qk);
        }
    }
    function teardownResource(handle) {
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
    function abortResourcesInNode(machineName, instanceKey, statePath, activationId) {
        for (const [rk, res] of Array.from(activeResources.entries())) {
            if (res.machineName === machineName &&
                res.instanceKey === instanceKey &&
                res.scopeState === statePath &&
                res.activationId === activationId) {
                activeResources.delete(rk);
                teardownResource(res);
            }
        }
    }
    const viewCache = new Map();
    const viewSubscribers = new Map();
    const eagerViewSubscribers = new Map();
    const viewMetaMap = new Map();
    const machineToViews = new Map();
    const crossDepToViews = new Map(); // targetCtx -> targetView -> localViewNames
    function invalidateMachineViews(machineName) {
        const vs = machineToViews.get(machineName);
        if (vs) {
            for (const vname of vs)
                viewCache.delete(vname);
        }
    }
    for (const v of spec.views) {
        viewMetaMap.set(v.name, v);
        for (const r of v.reads) {
            if (r.kind === 'local') {
                const list = machineToViews.get(r.machine) ?? [];
                if (!list.includes(v.name))
                    list.push(v.name);
                machineToViews.set(r.machine, list);
            }
            else {
                let vm = crossDepToViews.get(r.context);
                if (!vm) {
                    vm = new Map();
                    crossDepToViews.set(r.context, vm);
                }
                const list = vm.get(r.view) ?? [];
                if (!list.includes(v.name))
                    list.push(v.name);
                vm.set(r.view, list);
            }
        }
    }
    function evalViewRaw(viewName, params) {
        const vmeta = viewMetaMap.get(viewName);
        if (!vmeta)
            return null;
        const fn = getHandler(pure.views, viewName);
        if (!fn)
            return null;
        const isSingleLocal = vmeta.reads.length === 1 && vmeta.reads[0].kind === 'local';
        if (!isSingleLocal) {
            const readsObj = {};
            for (const r of vmeta.reads) {
                if (r.kind === 'cross') {
                    const otherRt = opts.group?.getContext(r.context);
                    if (!otherRt) {
                        throw new Error(`[${spec.name}] View '${viewName}' reads '${r.context}/${r.view}', but context '${r.context}' is not registered in the same MachineGroup`);
                    }
                    readsObj[`${r.context}/${r.view}`] = otherRt.evalView(r.view);
                }
                else {
                    const mspec = machineMap.get(r.machine);
                    if (!mspec)
                        return null;
                    const data = machineData.get(r.machine) ?? {};
                    const mInsts = instances.get(r.machine);
                    if (mspec.eachKey) {
                        const rec = {};
                        for (const [k, inst] of mInsts.entries()) {
                            rec[k] = projectState(inst);
                        }
                        readsObj[r.machine] = { state: rec, data };
                    }
                    else {
                        const inst = mInsts.get('__singleton__');
                        if (!inst)
                            return null;
                        if (r.state && !activeNodeFor(inst, r.state))
                            return null;
                        readsObj[r.machine] = { state: projectState(inst), data };
                    }
                }
            }
            return params !== undefined ? callFn(fn, readsObj, params, kernels) : callFn(fn, readsObj, kernels);
        }
        const r = vmeta.reads[0];
        const mspec = machineMap.get(r.machine);
        if (!mspec)
            return null;
        const data = machineData.get(r.machine) ?? {};
        const mInsts = instances.get(r.machine);
        if (mspec.eachKey) {
            const rec = {};
            for (const [k, inst] of mInsts.entries()) {
                rec[k] = projectState(inst);
            }
            return params !== undefined ? callFn(fn, rec, data, params, kernels) : callFn(fn, rec, data, kernels);
        }
        const inst = mInsts.get('__singleton__');
        if (!inst)
            return null;
        if (r.state && !activeNodeFor(inst, r.state))
            return null;
        return params !== undefined
            ? callFn(fn, projectState(inst), data, params, kernels)
            : callFn(fn, projectState(inst), data, kernels);
    }
    function evalView(viewName, params) {
        if (params !== undefined) {
            return evalViewRaw(viewName, params);
        }
        if (viewCache.has(viewName))
            return viewCache.get(viewName);
        const val = evalViewRaw(viewName);
        viewCache.set(viewName, val);
        return val;
    }
    const viewsAccessorObj = {};
    for (const v of spec.views) {
        viewsAccessorObj[v.name] = (params) => evalView(v.name, params);
    }
    const viewsAccessor = Object.freeze(viewsAccessorObj);
    function isGuardAllowed(g) {
        if (!g)
            return true;
        const val = evalView(g.view);
        if (g.field === undefined)
            return Boolean(val);
        return isPlainObject(val) ? Boolean(val[g.field]) : false;
    }
    function isCommandAllowed(name) {
        return isGuardAllowed(commandGuards.get(name));
    }
    function isBlockedByInitialGuard(mspec, type) {
        let sawMatch = false;
        if (mspec.initialState) {
            let cur = mspec.initialState;
            while (cur) {
                const sm = mspec.states[cur];
                if (sm) {
                    for (const t of sm.transitions) {
                        if (!t.events.includes(type))
                            continue;
                        sawMatch = true;
                        if (!t.guard || isGuardAllowed(t.guard))
                            return false;
                    }
                }
                cur = sm?.initialChild;
            }
        }
        for (const t of mspec.rootTransitions) {
            if (!t.events.includes(type))
                continue;
            sawMatch = true;
            if (!t.guard || isGuardAllowed(t.guard))
                return false;
        }
        return sawMatch;
    }
    function reconcileResources(changedMachine) {
        if (spec.resources.length === 0)
            return;
        const changedViews = changedMachine !== undefined ? machineToViews.get(changedMachine) : undefined;
        for (const rmeta of spec.resources) {
            const targetMachine = rmeta.inMachine ?? spec.machines[0]?.name ?? null;
            if (changedMachine !== undefined &&
                targetMachine !== changedMachine &&
                (!rmeta.eachView || !(changedViews?.includes(rmeta.eachView) ?? false))) {
                continue;
            }
            const mspec = targetMachine ? machineMap.get(targetMachine) : undefined;
            const targetInsts = [];
            if (targetMachine && mspec) {
                const mInsts = instances.get(targetMachine);
                for (const inst of mInsts.values()) {
                    if (isStateActive(inst, rmeta.inState) !== null) {
                        targetInsts.push(inst);
                    }
                }
            }
            const desiredEntries = [];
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
                    }
                    else {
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
            }
            else if (!rmeta.inState) {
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
                }
                else {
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
                if (activeResources.has(rk))
                    continue;
                const impl = getHandler(io.resources, rmeta.name);
                if (!impl)
                    continue;
                const handleId = nextHandleId++;
                const controller = new AbortController();
                const instKey = inst?.instanceKey ?? '__singleton__';
                const handle = {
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
                const emit = {};
                for (const em of rmeta.emits) {
                    emit[em.name] = (...args) => {
                        if (handle.revoked || disposed)
                            return;
                        const payload = packArgs(em.fields, args);
                        if (rmeta.eachView)
                            payload.key = key;
                        if (eachKeyField && instKey !== '__singleton__')
                            payload[eachKeyField] = instKey;
                        enqueue(`${rmeta.name}.${em.name}`, payload, { handleId });
                    };
                }
                const scopedPorts = {};
                for (const u of rmeta.uses) {
                    if (u in ports)
                        scopedPorts[u] = ports[u];
                }
                const ctx = { ...scopedPorts, signal: controller.signal, emit };
                let started;
                try {
                    started = callFn(impl, item, ctx);
                }
                catch (err) {
                    if (activeResources.get(rk) === handle)
                        activeResources.delete(rk);
                    teardownResource(handle);
                    console.warn(`[${spec.name}] resource '${rmeta.name}' threw synchronously:`, err);
                    continue;
                }
                if (typeof started === 'function') {
                    const cleanupFn = started;
                    if (handle.revoked || disposed) {
                        void Promise.resolve(cleanupFn()).catch((err) => {
                            console.warn('[machine] sync resource cleanup failed:', err);
                        });
                    }
                    else {
                        handle.cleanup = cleanupFn;
                    }
                }
                else if (isPromiseLike(started)) {
                    void Promise.resolve(started)
                        .then((cleanupFn) => {
                        if (typeof cleanupFn === 'function') {
                            const fn = cleanupFn;
                            if (handle.revoked || disposed) {
                                void Promise.resolve(fn()).catch((err) => {
                                    console.warn('[machine] async resource cleanup failed:', err);
                                });
                            }
                            else {
                                handle.cleanup = fn;
                            }
                        }
                    })
                        .catch((err) => {
                        if (activeResources.get(rk) === handle)
                            activeResources.delete(rk);
                        teardownResource(handle);
                        console.warn(`[${spec.name}] resource '${rmeta.name}' rejected:`, err);
                    });
                }
            }
        }
    }
    function triggerEffects(triggerKey, evPayload, specificInst) {
        const matchingEffects = triggerToEffects.get(triggerKey);
        if (!matchingEffects)
            return 0;
        let launched = 0;
        for (const emeta of matchingEffects) {
            if (specificInst) {
                if (emeta.inMachine && emeta.inMachine !== specificInst.machineName)
                    continue;
                const actId = isStateActive(specificInst.inst, emeta.inState);
                if (actId === null)
                    continue;
                if (launchEffect(emeta, evPayload, specificInst.machineName, specificInst.inst, actId)) {
                    launched += 1;
                }
                continue;
            }
            let mname = emeta.inMachine;
            if (!mname && triggerKey.startsWith('enter:')) {
                const rest = triggerKey.slice('enter:'.length);
                const dot = rest.indexOf('.');
                if (dot > 0) {
                    const cand = rest.slice(0, dot);
                    if (machineMap.has(cand))
                        mname = cand;
                }
            }
            mname = mname ?? spec.machines[0]?.name ?? null;
            if (!mname)
                continue;
            const mspec = machineMap.get(mname);
            const mInsts = instances.get(mname);
            if (mspec?.eachKey) {
                const rawKey = evPayload[mspec.eachKey];
                if (typeof rawKey === 'string' || typeof rawKey === 'number') {
                    const inst = mInsts.get(String(rawKey));
                    if (inst) {
                        const actId = isStateActive(inst, emeta.inState);
                        if (actId !== null && launchEffect(emeta, evPayload, mname, inst, actId)) {
                            launched += 1;
                        }
                    }
                }
                else {
                    for (const inst of mInsts.values()) {
                        const actId = isStateActive(inst, emeta.inState);
                        if (actId !== null && launchEffect(emeta, evPayload, mname, inst, actId)) {
                            launched += 1;
                        }
                    }
                }
            }
            else {
                const inst = mInsts.get('__singleton__');
                if (!inst)
                    continue;
                const actId = isStateActive(inst, emeta.inState);
                if (actId === null)
                    continue;
                if (launchEffect(emeta, evPayload, mname, inst, actId)) {
                    launched += 1;
                }
            }
        }
        return launched;
    }
    function launchEffect(emeta, evPayload, machineName, inst, actId) {
        const impl = getHandler(io.effects, emeta.name);
        if (!impl)
            return false;
        const scopeState = emeta.inState;
        const instKey = inst.instanceKey;
        const conc = emeta.concurrency;
        const concKey = conc.kind === 'leading_by' || conc.kind === 'queue_by'
            ? String(evPayload[conc.field] ?? '')
            : '__default__';
        if (conc.kind === 'latest') {
            for (const [lid, fx] of Array.from(activeEffects.entries())) {
                if (fx.effectName === emeta.name &&
                    fx.machineName === machineName &&
                    fx.instanceKey === instKey &&
                    fx.activationId === actId) {
                    activeEffects.delete(lid);
                    fx.cancelDeadline?.();
                    fx.cancelDeadline = undefined;
                    if (!fx.settled) {
                        fx.controller.abort();
                    }
                }
            }
        }
        else if (conc.kind === 'leading' || conc.kind === 'leading_by') {
            for (const fx of activeEffects.values()) {
                if (!fx.settled &&
                    fx.effectName === emeta.name &&
                    fx.machineName === machineName &&
                    fx.instanceKey === instKey &&
                    fx.activationId === actId &&
                    fx.concKey === concKey) {
                    return false;
                }
            }
        }
        else if (conc.kind === 'queue_by') {
            const qKey = JSON.stringify([machineName, instKey, scopeState ?? '', actId, emeta.name, concKey]);
            const busy = (effectQueues.get(qKey)?.length ?? 0) > 0 ||
                Array.from(activeEffects.values()).some((fx) => !fx.settled &&
                    fx.effectName === emeta.name &&
                    fx.machineName === machineName &&
                    fx.instanceKey === instKey &&
                    fx.activationId === actId &&
                    fx.concKey === concKey);
            if (busy) {
                const q = effectQueues.get(qKey) ?? [];
                q.push(() => {
                    if (!disposed &&
                        instances.get(machineName)?.get(instKey) === inst &&
                        isStateActive(inst, scopeState) === actId) {
                        runEffectNow(emeta, evPayload, machineName, inst, actId, scopeState, concKey, qKey);
                    }
                    else {
                        effectQueues.delete(qKey);
                    }
                });
                effectQueues.set(qKey, q);
                return true;
            }
            runEffectNow(emeta, evPayload, machineName, inst, actId, scopeState, concKey, qKey);
            return true;
        }
        runEffectNow(emeta, evPayload, machineName, inst, actId, scopeState, concKey, null);
        return true;
    }
    function runEffectNow(emeta, evPayload, machineName, inst, actId, scopeState, concKey, qKey) {
        const impl = getHandler(io.effects, emeta.name);
        if (!impl)
            return;
        const mspec = machineMap.get(machineName);
        const eachKeyField = mspec?.eachKey ?? null;
        const instKey = inst.instanceKey;
        const launchId = nextLaunchId++;
        const controller = new AbortController();
        const activeEntry = {
            launchId,
            effectName: emeta.name,
            machineName,
            instanceKey: instKey,
            scopeState,
            activationId: actId,
            controller,
            concKey,
        };
        activeEffects.set(launchId, activeEntry);
        const drainQueuedNext = () => {
            if (!qKey || disposed)
                return;
            const stillBusy = Array.from(activeEffects.values()).some((fx) => !fx.settled &&
                fx.effectName === emeta.name &&
                fx.machineName === machineName &&
                fx.instanceKey === instKey &&
                fx.activationId === actId &&
                fx.concKey === concKey);
            if (!stillBusy) {
                const q = effectQueues.get(qKey);
                if (q && q.length > 0) {
                    const nextRun = q.shift();
                    if (q.length === 0)
                        effectQueues.delete(qKey);
                    nextRun();
                }
            }
        };
        if (typeof emeta.deadlineMs === 'number' && emeta.deadlineMs > 0) {
            const deadlineMs = emeta.deadlineMs;
            activeEntry.cancelDeadline = clock.setTimeout(() => {
                const fx = activeEffects.get(launchId);
                if (!fx || fx.settled || disposed)
                    return;
                fx.settled = true;
                fx.cancelDeadline = undefined;
                fx.controller.abort();
                const payload = emeta.failFields.length > 0
                    ? packArgs(emeta.failFields, [
                        `effect '${emeta.name}' timed out after ${deadlineMs}ms`,
                    ])
                    : {};
                if (eachKeyField && instKey !== '__singleton__')
                    payload[eachKeyField] = instKey;
                try {
                    enqueue(`${emeta.name}.fail`, payload, { launchId });
                }
                finally {
                    activeEffects.delete(launchId);
                    drainQueuedNext();
                }
            }, deadlineMs);
        }
        const emit = {};
        for (const em of emeta.emits) {
            emit[em.name] = (...args) => {
                const fx = activeEffects.get(launchId);
                if (!fx || fx.settled || disposed)
                    return;
                const payload = packArgs(em.fields, args);
                if (eachKeyField && instKey !== '__singleton__')
                    payload[eachKeyField] = instKey;
                enqueue(`${emeta.name}.${em.name}`, payload, { launchId });
            };
        }
        const scopedPorts = {};
        for (const u of emeta.uses) {
            if (u in ports)
                scopedPorts[u] = ports[u];
        }
        const effectData = emeta.inMachine || spec.machines.length <= 1
            ? { ...(machineData.get(machineName) ?? {}) }
            : Object.fromEntries(spec.machines.map((m) => [m.name, { ...(machineData.get(m.name) ?? {}) }]));
        const ctx = {
            ...scopedPorts,
            signal: controller.signal,
            data: effectData,
            ok: (...args) => ({ __effect: emeta.name, __kind: 'ok', args }),
            fail: (...args) => ({ __effect: emeta.name, __kind: 'fail', args }),
            emit,
        };
        const arg = emeta.triggers.some((t) => t.startsWith('enter:')) && Object.keys(evPayload).length === 0
            ? {
                ...projectState(inst),
                ...(eachKeyField && instKey !== '__singleton__' ? { [eachKeyField]: instKey } : {}),
            }
            : evPayload;
        let started;
        try {
            started = callFn(impl, arg, ctx);
        }
        catch (err) {
            started = Promise.reject(err);
        }
        void Promise.resolve(started)
            .then((raw) => {
            const fx = activeEffects.get(launchId);
            if (!fx || fx.settled || disposed)
                return;
            fx.settled = true;
            fx.cancelDeadline?.();
            fx.cancelDeadline = undefined;
            const res = isPlainObject(raw) ? raw : null;
            if (res && res.__effect !== emeta.name) {
                throw new Error(`[${spec.name}] Effect '${emeta.name}' returned foreign result from '${res.__effect}'`);
            }
            const isOk = res?.__kind === 'ok';
            const payload = isOk
                ? packArgs(emeta.okFields, res.args)
                : packArgs(emeta.failFields, res?.args ?? ['effect failed']);
            if (eachKeyField && instKey !== '__singleton__')
                payload[eachKeyField] = instKey;
            const evName = isOk ? `${emeta.name}.ok` : `${emeta.name}.fail`;
            enqueue(evName, payload, { launchId });
        }, (err) => {
            const fx = activeEffects.get(launchId);
            if (!fx || fx.settled || disposed)
                return;
            fx.settled = true;
            fx.cancelDeadline?.();
            fx.cancelDeadline = undefined;
            const msg = err instanceof Error ? err.message : String(err);
            const payload = packArgs(emeta.failFields, [msg]);
            if (eachKeyField && instKey !== '__singleton__')
                payload[eachKeyField] = instKey;
            enqueue(`${emeta.name}.fail`, payload, { launchId });
        })
            .finally(() => {
            const fx = activeEffects.get(launchId);
            if (fx) {
                fx.cancelDeadline?.();
                fx.cancelDeadline = undefined;
                activeEffects.delete(launchId);
            }
            drainQueuedNext();
        });
    }
    function exitStackTo(mspec, inst, targetDepth) {
        while (inst.stack.length > targetDepth) {
            const node = inst.stack[inst.stack.length - 1];
            const smeta = mspec.states[node.path];
            cancelNodeTimers(inst, node.path, node.activationId);
            abortEffectsInNode(mspec.name, inst.instanceKey, node.path, node.activationId);
            abortResourcesInNode(mspec.name, inst.instanceKey, node.path, node.activationId);
            if (smeta && smeta.onExitPub.length > 0) {
                const projected = projectState(inst);
                for (const pub of smeta.onExitPub) {
                    const payload = {};
                    for (const a of pub.args)
                        payload[a] = projected[a];
                    if (mspec.eachKey && inst.instanceKey !== '__singleton__') {
                        payload[mspec.eachKey] = inst.instanceKey;
                    }
                    emitBusFact(pub.fact, payload);
                }
            }
            inst.stack.pop();
        }
    }
    function enterNodes(mspec, inst, chain, startIdx, inputFields) {
        const mpure = pureForMachine(mspec.name);
        const data = machineData.get(mspec.name) ?? {};
        const entered = [];
        for (let i = startIdx; i < chain.length; i++) {
            const path = chain[i];
            const smeta = mspec.states[path];
            if (!smeta)
                continue;
            const defaults = smeta.defaults();
            const ownFields = { ...defaults };
            for (const f of smeta.ownFields) {
                if (f in inputFields)
                    ownFields[f] = inputFields[f];
            }
            const actId = nextActivationId++;
            inst.stack.push({ path, activationId: actId, fields: ownFields });
            entered.push({ path, actId });
            const projected = projectState(inst);
            if (smeta.onEnterSet && smeta.onEnterSet.length > 0) {
                const dataUpdates = [];
                for (const a of smeta.onEnterSet) {
                    const val = evalSetAssignValue(a, {}, projected, data);
                    if (a.target === 'state') {
                        projected[a.field] = val;
                    }
                    else {
                        dataUpdates.push([a.field, val]);
                    }
                }
                for (const [k, v] of dataUpdates)
                    data[k] = v;
                writeBackState(mspec, inst, projected);
            }
            for (const hname of smeta.onEnterHooks) {
                const hfn = getHandler(mpure.hooks, hname);
                if (hfn) {
                    callFn(hfn, projected, data, kernels);
                    writeBackState(mspec, inst, projected);
                }
            }
            for (const pub of smeta.onEnterPub) {
                const payload = {};
                for (const a of pub.args)
                    payload[a] = projected[a];
                if (mspec.eachKey && inst.instanceKey !== '__singleton__') {
                    payload[mspec.eachKey] = inst.instanceKey;
                }
                emitBusFact(pub.fact, payload);
            }
            for (const tm of smeta.timers) {
                let ms = null;
                if (tm.delay.kind === 'fixed') {
                    ms = tm.delay.ms;
                }
                else {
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
                        const p = {};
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
    function transitionInstance(mspec, inst, targetPath, fields) {
        const targetChain = descendToLeaf(mspec, targetPath);
        const curChain = inst.stack.map((n) => n.path);
        let lca = 0;
        const selfIdx = curChain.indexOf(targetPath);
        if (selfIdx !== -1) {
            // External self-transition or ancestor self-transition: exit targetPath and below, then re-enter!
            lca = selfIdx;
        }
        else {
            while (lca < curChain.length && lca < targetChain.length && curChain[lca] === targetChain[lca]) {
                lca++;
            }
        }
        const pathChanged = curChain.length !== targetChain.length ||
            curChain.some((p, idx) => p !== targetChain[idx]);
        exitStackTo(mspec, inst, lca);
        enterNodes(mspec, inst, targetChain, lca, fields);
        if (pathChanged) {
            stateEpoch += 1;
        }
        invalidateMachineViews(mspec.name);
        reconcileResources(mspec.name);
    }
    function bootstrapInstance(mspec, instanceKey) {
        const inst = {
            machineName: mspec.name,
            instanceKey,
            stack: [],
            timers: [],
        };
        instances.get(mspec.name).set(instanceKey, inst);
        if (mspec.eachKey) {
            stateEpoch += 1;
        }
        if (mspec.initialState) {
            const chain = descendToLeaf(mspec, mspec.initialState);
            enterNodes(mspec, inst, chain, 0, {});
        }
        return inst;
    }
    function makeNextBuilders(allowedTargets) {
        const next = {};
        for (const t of allowedTargets) {
            if (t === 'stay') {
                next.stay = () => ({ __target: 'stay' });
            }
            else {
                const fn = (fields = {}) => ({ __target: t, fields });
                next[t] = fn;
                // Also expose short leaf alias if unambiguous (e.g. `waitingApproval` for `running.waitingApproval`)
                const leaf = t.includes('.') ? t.slice(t.lastIndexOf('.') + 1) : t;
                if (!(leaf in next))
                    next[leaf] = fn;
            }
        }
        return next;
    }
    function parseDecision(raw, allowedTargets) {
        if (!isPlainObject(raw) || typeof raw.__target !== 'string')
            return null;
        if (!allowedTargets.includes(raw.__target)) {
            throw new Error(`[${spec.name}] Undeclared transition target '${raw.__target}' (allowed: ${allowedTargets.join(', ')})`);
        }
        return {
            __target: raw.__target,
            fields: isPlainObject(raw.fields) ? raw.fields : {},
        };
    }
    function checkProperties(before, after, ev) {
        if (!enforceProperties)
            return;
        for (const m of spec.machines) {
            const mpure = pureForMachine(m.name);
            for (const propName of m.properties) {
                const fn = getHandler(mpure.properties, propName);
                if (!fn)
                    continue;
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
    function resolveAutoBind(autoBind, fallbackTarget, payload, prevProjected) {
        if (!autoBind) {
            return { __target: fallbackTarget, fields: payload };
        }
        if (autoBind.target === 'stay') {
            return { __target: 'stay' };
        }
        const fields = {};
        for (const arg of autoBind.args) {
            fields[arg] = arg in payload ? payload[arg] : prevProjected[arg];
        }
        return { __target: autoBind.target, fields };
    }
    function evalSetAssignValue(a, payload, prevProjected, data) {
        if (a.kind === 'lit')
            return a.value();
        if (a.kind === 'ev')
            return payload[a.source];
        if (a.kind === 'state')
            return prevProjected[a.source];
        return data[a.source];
    }
    function applySetToDecision(dec, assigns, payload, prevProjected, data) {
        if (!assigns || assigns.length === 0)
            return dec;
        const fields = { ...(dec.fields ?? {}) };
        const dataUpdates = [];
        for (const a of assigns) {
            const val = evalSetAssignValue(a, payload, prevProjected, data);
            if (a.target === 'state') {
                fields[a.field] = val;
            }
            else {
                dataUpdates.push([a.field, val]);
            }
        }
        for (const [k, v] of dataUpdates) {
            data[k] = v;
        }
        return { __target: dec.__target, fields };
    }
    function stepMachineInstance(mspec, inst, type, payload, stamped, fence) {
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
                    : applySetToDecision(resolveAutoBind(timer.autoBind, timer.targets[0], payload, prevProjected), timer.set, payload, prevProjected, data);
                const res = parseDecision(raw, timer.targets);
                if (res && res.__target !== 'stay') {
                    transitionInstance(mspec, inst, res.__target, res.fields ?? {});
                    return 'transition';
                }
                if (handler) {
                    writeBackState(mspec, inst, projected);
                }
                else if (res?.fields && Object.keys(res.fields).length > 0) {
                    writeBackState(mspec, inst, { ...projected, ...res.fields });
                }
                invalidateMachineViews(mspec.name);
                reconcileResources(mspec.name);
                return 'stay';
            }
            return 'rejected';
        }
        // 2. Bubble from leaf state up through ancestors to machine root (first enabled match wins!)
        let matched;
        let scopeKey = 'root';
        for (let i = inst.stack.length - 1; i >= 0; i--) {
            const p = inst.stack[i].path;
            const smeta = mspec.states[p];
            const found = smeta?.transitions.find((t) => t.events.includes(type) && isGuardAllowed(t.guard));
            if (found) {
                matched = found;
                scopeKey = p;
                break;
            }
        }
        if (!matched) {
            matched = mspec.rootTransitions.find((t) => t.events.includes(type) && isGuardAllowed(t.guard));
            scopeKey = 'root';
        }
        if (matched) {
            const handler = getHandler(mpure[scopeKey], type);
            if (matched.targets.length === 0) {
                const projected = projectState(inst);
                if (handler) {
                    callFn(handler, projected, stamped, data, kernels);
                    writeBackState(mspec, inst, projected);
                }
                else if (matched.set && matched.set.length > 0) {
                    const dataUpdates = [];
                    for (const a of matched.set) {
                        const val = evalSetAssignValue(a, payload, prevProjected, data);
                        if (a.target === 'state') {
                            projected[a.field] = val;
                        }
                        else {
                            dataUpdates.push([a.field, val]);
                        }
                    }
                    for (const [k, v] of dataUpdates) {
                        data[k] = v;
                    }
                    writeBackState(mspec, inst, projected);
                }
                invalidateMachineViews(mspec.name);
                reconcileResources(mspec.name);
                return 'stay';
            }
            const next = makeNextBuilders(matched.targets);
            const projected = projectState(inst);
            const raw = handler
                ? callFn(handler, projected, stamped, next, data, kernels)
                : applySetToDecision(resolveAutoBind(matched.autoBind, matched.targets[0], payload, prevProjected), matched.set, payload, prevProjected, data);
            const res = parseDecision(raw, matched.targets);
            if (res && res.__target !== 'stay') {
                const ep = matched.emitPubs.find((x) => x.target === res.__target);
                transitionInstance(mspec, inst, res.__target, res.fields ?? {});
                if (ep) {
                    const p = {};
                    for (const a of ep.args) {
                        p[a] = Object.prototype.hasOwnProperty.call(payload, a)
                            ? payload[a]
                            : Object.prototype.hasOwnProperty.call(prevProjected, a)
                                ? prevProjected[a]
                                : data[a];
                    }
                    if (mspec.eachKey && inst.instanceKey !== '__singleton__') {
                        p[mspec.eachKey] = inst.instanceKey;
                    }
                    emitBusFact(`${spec.name}/${ep.fact}`, p);
                }
                return 'transition';
            }
            if (handler) {
                writeBackState(mspec, inst, projected);
            }
            else if (res?.fields && Object.keys(res.fields).length > 0) {
                writeBackState(mspec, inst, { ...projected, ...res.fields });
            }
            invalidateMachineViews(mspec.name);
            reconcileResources(mspec.name);
            const ep = matched.emitPubs.find((x) => x.target === 'stay');
            if (ep) {
                const curProjected = projectState(inst);
                const p = {};
                for (const a of ep.args) {
                    p[a] = Object.prototype.hasOwnProperty.call(payload, a)
                        ? payload[a]
                        : Object.prototype.hasOwnProperty.call(curProjected, a)
                            ? curProjected[a]
                            : data[a];
                }
                if (mspec.eachKey && inst.instanceKey !== '__singleton__') {
                    p[mspec.eachKey] = inst.instanceKey;
                }
                emitBusFact(`${spec.name}/${ep.fact}`, p);
            }
            return 'stay';
        }
        return 'rejected';
    }
    function processEvent(type, payload, fence) {
        const before = hasProperties ? propertySnapshot(type, fence) : null;
        // When property enforcement is active, capture rollback state so an invariant failure
        // leaves zero mutated state, data, revision, snapshot, or leaked publications.
        const rollback = hasProperties
            ? {
                stateEpoch,
                commitRevision,
                cachedSnapshot,
                machineData: new Map(Array.from(machineData.entries()).map(([k, v]) => [k, cloneSnapshot(v)])),
                stacks: new Map(Array.from(instances.entries()).map(([mName, mInsts]) => [
                    mName,
                    new Map(Array.from(mInsts.entries()).map(([iKey, inst]) => [
                        iKey,
                        inst.stack.map((node) => ({
                            path: node.path,
                            activationId: node.activationId,
                            fields: cloneSnapshot(node.fields),
                        })),
                    ])),
                ])),
            }
            : null;
        const stamped = { ...payload, type, $id: `${spec.name}-${++seq}`, $at: clock.now() };
        recentEventsRing[recentEventsWrite] = { at: stamped.$at, type };
        recentEventsWrite = (recentEventsWrite + 1) % MAX_RECENT_EVENTS;
        if (recentEventsCount < MAX_RECENT_EVENTS)
            recentEventsCount += 1;
        if (opts.group) {
            opts.group.recordEvent(boundInstanceKey, stamped.$at, type, payload, {
                sourceContext: spec.name,
                mountGeneration,
            });
        }
        const dirtyMachines = new Set();
        let commandRan = false;
        let anyTransition = false;
        let anyStay = false;
        let effectsTriggered = 0;
        let dirtyKeyedKeys = null;
        const markKeyDirty = (mname, key) => {
            dirtyMachines.add(mname);
            if (!dirtyKeyedKeys)
                dirtyKeyedKeys = new Map();
            let set = dirtyKeyedKeys.get(mname);
            if (!set) {
                set = new Set();
                dirtyKeyedKeys.set(mname, set);
            }
            set.add(key);
        };
        const getDirtyKeys = (mname) => dirtyKeyedKeys?.get(mname);
        const prevPendingPubs = pendingPublications;
        const localPendingPubs = [];
        pendingPublications = localPendingPubs;
        let after = cachedSnapshot;
        const dirtyViews = new Set();
        let stepOutcome = 'rejected_illegal';
        try {
            const isTimer = type.startsWith('after:');
            if (!isTimer && commandSet.has(type)) {
                if (isCommandAllowed(type)) {
                    const run = commandRunners.get(type);
                    if (!run) {
                        throw new Error(`[${spec.name}] Missing command handler '${type}'`);
                    }
                    commandRan = true;
                    callFn(run, stamped, viewsAccessor);
                }
                if (disposed)
                    return;
            }
            const candidateMachines = isTimer
                ? fence?.machineName
                    ? (() => {
                        const m = machineMap.get(fence.machineName);
                        return m ? [m] : [];
                    })()
                    : spec.machines
                : (eventToMachines.get(type) ?? []);
            for (const mspec of candidateMachines) {
                if (fence?.machineName && fence.machineName !== mspec.name)
                    continue;
                const mInsts = instances.get(mspec.name);
                if (mspec.eachKey) {
                    const rawKey = payload[mspec.eachKey];
                    if (typeof rawKey === 'string' || typeof rawKey === 'number') {
                        const k = String(rawKey);
                        const existing = mInsts.get(k);
                        if (!existing && !machineHandledEvents.get(mspec.name)?.has(type)) {
                            continue;
                        }
                        if (!existing && !isTimer && isBlockedByInitialGuard(mspec, type)) {
                            continue;
                        }
                        const inst = existing ?? bootstrapInstance(mspec, k);
                        if (!existing)
                            markKeyDirty(mspec.name, k);
                        const res = stepMachineInstance(mspec, inst, type, payload, stamped, fence);
                        if (res !== 'rejected') {
                            markKeyDirty(mspec.name, k);
                            if (res === 'transition')
                                anyTransition = true;
                            else
                                anyStay = true;
                        }
                    }
                    else {
                        // Unkeyed broadcast event (e.g. hubClient/left) routes to all active instances!
                        for (const inst of Array.from(mInsts.values())) {
                            const res = stepMachineInstance(mspec, inst, type, payload, stamped, fence);
                            if (res !== 'rejected') {
                                markKeyDirty(mspec.name, inst.instanceKey);
                                if (res === 'transition')
                                    anyTransition = true;
                                else
                                    anyStay = true;
                            }
                        }
                    }
                }
                else {
                    const inst = mInsts.get('__singleton__');
                    if (inst) {
                        const res = stepMachineInstance(mspec, inst, type, payload, stamped, fence);
                        if (res !== 'rejected') {
                            dirtyMachines.add(mspec.name);
                            if (res === 'transition')
                                anyTransition = true;
                            else
                                anyStay = true;
                        }
                    }
                }
            }
            if (!isTimer) {
                effectsTriggered = triggerEffects(type, payload);
            }
            // Auto-prune ephemeral keyed machines once an instance rests in its initial leaf state
            // with zero active timers/effects/resources.
            if (autoPruneMachines.length > 0) {
                for (const { mspec, initLeaf } of autoPruneMachines) {
                    const mInsts = instances.get(mspec.name);
                    if (mInsts.size === 0)
                        continue;
                    for (const [k, inst] of mInsts) {
                        const curLeaf = inst.stack[inst.stack.length - 1]?.path;
                        if (curLeaf !== initLeaf || inst.timers.length > 0)
                            continue;
                        let hasFx = false;
                        for (const fx of activeEffects.values()) {
                            if (fx.machineName === mspec.name && fx.instanceKey === k) {
                                hasFx = true;
                                break;
                            }
                        }
                        if (hasFx)
                            continue;
                        let hasRes = false;
                        for (const r of activeResources.values()) {
                            if (r.machineName === mspec.name && r.instanceKey === k) {
                                hasRes = true;
                                break;
                            }
                        }
                        if (hasRes)
                            continue;
                        mInsts.delete(k);
                        stateEpoch += 1;
                        markKeyDirty(mspec.name, k);
                    }
                }
            }
            for (const mname of dirtyMachines) {
                const mspec = machineMap.get(mname);
                if (mspec)
                    refreshMachineSnap(mspec, getDirtyKeys(mname));
            }
            after = dirtyMachines.size > 0 ? assembleSnapshot() : cachedSnapshot;
            if (hasProperties && before) {
                try {
                    checkProperties(before, after, stamped);
                }
                catch (err) {
                    if (rollback) {
                        stateEpoch = rollback.stateEpoch;
                        commitRevision = rollback.commitRevision;
                        cachedSnapshot = rollback.cachedSnapshot;
                        cachedInspection = null;
                        for (const [k, v] of rollback.machineData.entries()) {
                            machineData.set(k, v);
                        }
                        for (const [mName, savedInsts] of rollback.stacks.entries()) {
                            const mInsts = instances.get(mName);
                            if (!mInsts)
                                continue;
                            for (const [iKey, inst] of Array.from(mInsts.entries())) {
                                const savedStack = savedInsts.get(iKey);
                                if (savedStack) {
                                    inst.stack = savedStack;
                                }
                                else {
                                    mInsts.delete(iKey);
                                }
                            }
                            const mspec = machineMap.get(mName);
                            if (mspec)
                                refreshMachineSnap(mspec);
                        }
                        cachedSnapshot = rollback.cachedSnapshot;
                        viewCache.clear();
                    }
                    throw err;
                }
            }
            if (anyTransition) {
                stepOutcome = 'accepted_transition';
            }
            else if (anyStay || commandRan) {
                stepOutcome = 'accepted_stay';
            }
            else if (effectsTriggered > 0) {
                stepOutcome = 'accepted_effect_only';
            }
            else if (dirtyMachines.size > 0) {
                stepOutcome = 'accepted_stay';
            }
            if (dirtyMachines.size > 0 || commandRan || effectsTriggered > 0) {
                commitRevision += 1;
            }
            cachedSnapshot = after;
            cachedInspection = null;
            for (const mname of dirtyMachines) {
                const vs = machineToViews.get(mname);
                if (vs) {
                    for (const vname of vs) {
                        viewCache.delete(vname);
                        dirtyViews.add(vname);
                    }
                }
            }
        }
        finally {
            pendingPublications = prevPendingPubs;
        }
        const stepMeta = Object.freeze({
            outcome: stepOutcome,
            commitRevision,
            stateEpoch,
            dirtyViews: Object.freeze(Array.from(dirtyViews)),
        });
        lastStep = stepMeta;
        // Release bus publications ONLY after commit & property validation succeeded!
        for (const pub of localPendingPubs) {
            if (disposed)
                break;
            bus.publish(pub.fact, pub.payload, pub.meta);
        }
        if (opts.onEvent) {
            opts.onEvent(stamped, after, stepMeta);
        }
        for (const vname of dirtyViews) {
            const esubs = eagerViewSubscribers.get(vname);
            if (esubs) {
                for (const fn of esubs)
                    fn();
            }
            const vsubs = viewSubscribers.get(vname);
            if (vsubs) {
                for (const fn of vsubs)
                    scheduleNotify(fn);
            }
        }
        if (dirtyMachines.size > 0) {
            for (const fn of subscribers)
                scheduleNotify(fn);
        }
    }
    const subscribers = new Set();
    let groupRegUnsub = null;
    let groupUnregUnsub = null;
    const attachedCrossContexts = new Map();
    function detachCrossContext(targetCtxName, targetRt) {
        const depViews = crossDepToViews.get(targetCtxName);
        if (!depViews)
            return;
        const prev = attachedCrossContexts.get(targetCtxName);
        if (!prev)
            return;
        if (targetRt && prev.rt !== targetRt)
            return;
        for (const u of prev.unsubs)
            u();
        attachedCrossContexts.delete(targetCtxName);
        for (const localViews of depViews.values()) {
            for (const lv of localViews)
                viewCache.delete(lv);
        }
        if (!disposed) {
            for (const localViews of depViews.values()) {
                for (const lv of localViews) {
                    const esubs = eagerViewSubscribers.get(lv);
                    if (esubs) {
                        for (const fn of esubs)
                            fn();
                    }
                    const vsubs = viewSubscribers.get(lv);
                    if (vsubs) {
                        for (const fn of vsubs)
                            scheduleNotify(fn);
                    }
                }
            }
            for (const fn of subscribers)
                scheduleNotify(fn);
        }
    }
    function attachCrossContext(targetCtxName, targetRt) {
        const depViews = crossDepToViews.get(targetCtxName);
        if (!depViews)
            return;
        const prev = attachedCrossContexts.get(targetCtxName);
        if (prev && prev.rt === targetRt)
            return;
        if (prev) {
            for (const u of prev.unsubs)
                u();
            attachedCrossContexts.delete(targetCtxName);
        }
        const unsubs = [];
        for (const [targetView, localViews] of depViews.entries()) {
            const unsub = targetRt.subscribeView(targetView, () => {
                if (disposed)
                    return;
                for (const lv of localViews) {
                    viewCache.delete(lv);
                }
                reconcileResources();
                for (const lv of localViews) {
                    const esubs = eagerViewSubscribers.get(lv);
                    if (esubs) {
                        for (const fn of esubs)
                            fn();
                    }
                    const vsubs = viewSubscribers.get(lv);
                    if (vsubs) {
                        for (const fn of vsubs)
                            scheduleNotify(fn);
                    }
                }
                for (const fn of subscribers)
                    scheduleNotify(fn);
            }, { eager: true });
            unsubs.push(unsub);
        }
        attachedCrossContexts.set(targetCtxName, { rt: targetRt, unsubs });
        // Invalidate local views that read the newly attached or replaced context
        for (const localViews of depViews.values()) {
            for (const lv of localViews)
                viewCache.delete(lv);
        }
        if (prev) {
            reconcileResources();
            for (const localViews of depViews.values()) {
                for (const lv of localViews) {
                    const esubs = eagerViewSubscribers.get(lv);
                    if (esubs) {
                        for (const fn of esubs)
                            fn();
                    }
                    const vsubs = viewSubscribers.get(lv);
                    if (vsubs) {
                        for (const fn of vsubs)
                            scheduleNotify(fn);
                    }
                }
            }
            for (const fn of subscribers)
                scheduleNotify(fn);
        }
    }
    let cachedSnapshot = {};
    let cachedInspection = null;
    // Bootstrap all singleton machines while holding `draining = true` so any re-entrant
    // `on_enter emit pub` events queue safely until `cachedSnapshot` is initialized!
    draining = true;
    try {
        for (const m of spec.machines) {
            if (!m.eachKey) {
                bootstrapInstance(m, '__singleton__');
            }
        }
        for (const m of spec.machines)
            refreshMachineSnap(m);
        cachedSnapshot = assembleSnapshot();
        reconcileResources();
        viewCache.clear();
        for (const m of spec.machines)
            refreshMachineSnap(m);
        cachedSnapshot = assembleSnapshot();
        cachedInspection = null;
    }
    finally {
        draining = false;
    }
    if (queue.length > 0 && !disposed) {
        draining = true;
        try {
            while (queue.length > 0 && !disposed) {
                const next = queue.shift();
                if (!isFenceValid(next.fence))
                    continue;
                processEvent(next.type, next.payload, next.fence);
            }
        }
        finally {
            draining = false;
        }
    }
    const allowedIn = new Set([...spec.inFacts, ...commandSet]);
    let unregisterFromGroup = null;
    const rtInstance = {
        getSnapshot: () => cachedSnapshot,
        subscribe(listener) {
            subscribers.add(listener);
            return () => {
                subscribers.delete(listener);
            };
        },
        subscribeView(viewName, listener, subOpts) {
            const targetMap = subOpts?.eager ? eagerViewSubscribers : viewSubscribers;
            let set = targetMap.get(viewName);
            if (!set) {
                set = new Set();
                targetMap.set(viewName, set);
            }
            set.add(listener);
            return () => {
                set.delete(listener);
                if (set.size === 0)
                    targetMap.delete(viewName);
            };
        },
        dispatch(name, payload = {}) {
            if (!allowedIn.has(name)) {
                throw new Error(`[${spec.name}] Undeclared 'in' fact '${name}'`);
            }
            enqueue(name, payload);
        },
        canAccept(name, key) {
            if (disposed || !allowedIn.has(name))
                return false;
            if (commandSet.has(name)) {
                return isCommandAllowed(name);
            }
            for (const mspec of spec.machines) {
                if (mspec.rootTransitions.some((t) => t.events.includes(name) && isGuardAllowed(t.guard))) {
                    return true;
                }
                const mInsts = instances.get(mspec.name);
                if (!mInsts)
                    continue;
                if (mspec.eachKey) {
                    if (key !== undefined) {
                        const inst = mInsts.get(String(key));
                        if (inst) {
                            for (let i = inst.stack.length - 1; i >= 0; i--) {
                                if (mspec.states[inst.stack[i].path]?.transitions.some((t) => t.events.includes(name) && isGuardAllowed(t.guard))) {
                                    return true;
                                }
                            }
                        }
                        else if (mspec.initialState) {
                            let cur = mspec.initialState;
                            while (cur) {
                                const sm = mspec.states[cur];
                                if (sm?.transitions.some((t) => t.events.includes(name) && isGuardAllowed(t.guard))) {
                                    return true;
                                }
                                cur = sm?.initialChild;
                            }
                        }
                    }
                    else {
                        for (const inst of mInsts.values()) {
                            for (let i = inst.stack.length - 1; i >= 0; i--) {
                                if (mspec.states[inst.stack[i].path]?.transitions.some((t) => t.events.includes(name) && isGuardAllowed(t.guard))) {
                                    return true;
                                }
                            }
                        }
                    }
                }
                else {
                    const inst = mInsts.get('__singleton__');
                    if (!inst)
                        continue;
                    for (let i = inst.stack.length - 1; i >= 0; i--) {
                        if (mspec.states[inst.stack[i].path]?.transitions.some((t) => t.events.includes(name) && isGuardAllowed(t.guard))) {
                            return true;
                        }
                    }
                }
            }
            return false;
        },
        getStateEpoch: () => stateEpoch,
        getCommitRevision: () => commitRevision,
        getLastStep: () => lastStep,
        get instanceKey() {
            return boundInstanceKey;
        },
        get mountGeneration() {
            return mountGeneration;
        },
        evalView,
        inspect() {
            if (cachedInspection !== null)
                return cachedInspection;
            const timers = [];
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
            const recentOut = [];
            const startIdx = recentEventsCount < MAX_RECENT_EVENTS ? 0 : recentEventsWrite;
            for (let i = 0; i < recentEventsCount; i++) {
                const entry = recentEventsRing[(startIdx + i) % MAX_RECENT_EVENTS];
                if (entry)
                    recentOut.push(entry);
            }
            cachedInspection = Object.freeze({
                context: spec.name,
                instanceKey: boundInstanceKey,
                mountGeneration,
                disposed,
                snapshot: cachedSnapshot,
                activeTimers: timers,
                activeEffects: effects,
                activeResources: resources,
                recentEvents: recentOut,
            });
            return cachedInspection;
        },
        propertyStats: () => Object.fromEntries(propertyTriggerCount.entries()),
        pruneIdle() {
            let pruned = 0;
            const dirtyMachines = new Set();
            for (const mspec of spec.machines) {
                if (!mspec.eachKey || !mspec.initialState)
                    continue;
                const initChain = descendToLeaf(mspec, mspec.initialState);
                const initLeaf = initChain[initChain.length - 1];
                const mInsts = instances.get(mspec.name);
                for (const [k, inst] of Array.from(mInsts.entries())) {
                    const curLeaf = inst.stack[inst.stack.length - 1]?.path;
                    if (curLeaf !== initLeaf || inst.timers.length > 0)
                        continue;
                    const hasFx = Array.from(activeEffects.values()).some((fx) => fx.machineName === mspec.name && fx.instanceKey === k);
                    if (hasFx)
                        continue;
                    const hasRes = Array.from(activeResources.values()).some((r) => r.machineName === mspec.name && r.instanceKey === k);
                    if (hasRes)
                        continue;
                    mInsts.delete(k);
                    dirtyMachines.add(mspec.name);
                    pruned += 1;
                }
            }
            if (pruned > 0) {
                stateEpoch += 1;
                commitRevision += 1;
                for (const mname of dirtyMachines) {
                    const mspec = machineMap.get(mname);
                    if (mspec)
                        refreshMachineSnap(mspec);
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
                                for (const fn of vsubs)
                                    fn();
                            }
                        }
                    }
                }
                for (const fn of subscribers)
                    fn();
            }
            return pruned;
        },
        dispose() {
            if (disposed)
                return;
            disposed = true;
            cachedInspection = null;
            unregisterFromGroup?.();
            unregisterFromGroup = null;
            groupRegUnsub?.();
            groupRegUnsub = null;
            groupUnregUnsub?.();
            groupUnregUnsub = null;
            for (const { unsubs } of attachedCrossContexts.values()) {
                for (const u of unsubs)
                    u();
            }
            attachedCrossContexts.clear();
            subscribers.clear();
            viewSubscribers.clear();
            eagerViewSubscribers.clear();
            viewCache.clear();
            effectQueues.clear();
            queue.length = 0;
            recentEventsRing.fill(undefined);
            recentEventsWrite = 0;
            recentEventsCount = 0;
            unsubBus();
            for (const mInsts of instances.values()) {
                for (const inst of mInsts.values()) {
                    for (const tm of inst.timers)
                        tm.cancel();
                    inst.timers = [];
                }
            }
            for (const fx of activeEffects.values()) {
                fx.cancelDeadline?.();
                fx.cancelDeadline = undefined;
                if (!fx.settled) {
                    fx.controller.abort();
                }
            }
            activeEffects.clear();
            for (const r of activeResources.values())
                teardownResource(r);
            activeResources.clear();
        },
    };
    runtimeIdentityBinders.set(rtInstance, (key, gen) => {
        boundInstanceKey = key;
        mountGeneration = gen;
        cachedInspection = null;
    });
    if (opts.group) {
        unregisterFromGroup = opts.group.register(spec.name, rtInstance, opts.instanceKey !== undefined ? { instanceKey: opts.instanceKey } : undefined);
        if (crossDepToViews.size > 0) {
            for (const targetCtxName of crossDepToViews.keys()) {
                const existing = opts.group.getContext(targetCtxName);
                if (existing)
                    attachCrossContext(targetCtxName, existing);
            }
            groupRegUnsub = opts.group.onRegister((regName, regRt) => {
                if (crossDepToViews.has(regName)) {
                    attachCrossContext(regName, regRt);
                }
            });
            groupUnregUnsub = opts.group.onUnregister((unregName, unregRt) => {
                if (crossDepToViews.has(unregName)) {
                    detachCrossContext(unregName, unregRt);
                }
            });
        }
    }
    return rtInstance;
}

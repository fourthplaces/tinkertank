//! Deterministic testing utilities for `.machine` contexts:
//! `createFakeClock`, `verifyContext`, and `autoVerifyContext` (chaos fuzzer + mutation anti-vacuity).
//! Kept separate from `@fourthplaces/machine-runtime` so test harnesses never ship in production bundles.
import { createContextRuntime, createMachineGroup, } from "./index.js";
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
        out[k] = cloneSnapshot(val, depth + 1);
    }
    return out;
}
export function createFakeClock(startMs = 0) {
    let current = startMs;
    let nextId = 1;
    const timers = new Map();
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
                let earliest = null;
                for (const [id, t] of timers.entries()) {
                    if (t.at <= target && (!earliest || t.at < earliest.at)) {
                        earliest = { id, at: t.at, fn: t.fn };
                    }
                }
                if (!earliest)
                    break;
                timers.delete(earliest.id);
                current = earliest.at;
                earliest.fn();
            }
            current = target;
        },
    };
}
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
function mutateSnapshotVariants(snap, ev, spec) {
    const variants = [];
    const evStrings = Object.entries(ev)
        .filter(([k, v]) => k !== 'type' && k !== '$id' && typeof v === 'string' && v.length > 0)
        .map(([, v]) => v);
    const keyedNames = new Set((spec?.machines ?? []).filter((m) => m.eachKey).map((m) => m.name));
    const pushFieldMutations = (recordObj, getTarget) => {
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
            }
            else if (typeof v === 'boolean') {
                const v1 = cloneSnapshot(snap);
                getTarget(v1)[k] = !v;
                variants.push(v1);
            }
            else if (typeof v === 'string' || v === null) {
                const v1 = cloneSnapshot(snap);
                getTarget(v1)[k] = v === '__mutated__' ? '' : '__mutated__';
                variants.push(v1);
            }
            else if (typeof v === 'number') {
                const v1 = cloneSnapshot(snap);
                getTarget(v1)[k] = v + 999;
                variants.push(v1);
            }
            else if (isPlainObject(v)) {
                const v1 = cloneSnapshot(snap);
                const m = { ...v, __mutated_key__: ['__mutated__'] };
                getTarget(v1)[k] = m;
                variants.push(v1);
            }
        }
    };
    for (const [topKey, topVal] of Object.entries(snap)) {
        if (!isPlainObject(topVal))
            continue;
        const isKeyedMap = keyedNames.has(topKey) ||
            (!('state' in topVal) &&
                Object.values(topVal).some((v) => isPlainObject(v) && typeof v.state === 'string'));
        if (isKeyedMap) {
            const entries = Object.entries(topVal);
            for (const [instKey, instVal] of entries.slice(0, 3)) {
                if (!isPlainObject(instVal))
                    continue;
                pushFieldMutations(instVal, (cloned) => cloned[topKey][instKey]);
            }
            if (entries.length > 0) {
                const vDrop = cloneSnapshot(snap);
                delete vDrop[topKey][entries[0][0]];
                variants.push(vDrop);
            }
            const vInject = cloneSnapshot(snap);
            vInject[topKey].__mutated_instance__ = {
                state: '__mutated_state__',
            };
            variants.push(vInject);
            if (evStrings[0]) {
                const vInjectEv = cloneSnapshot(snap);
                vInjectEv[topKey][evStrings[0]] = {
                    state: '__mutated_state__',
                };
                variants.push(vInjectEv);
            }
            continue;
        }
        pushFieldMutations(topVal, (cloned) => cloned[topKey]);
    }
    return variants;
}
export async function verifyContext(spec, pure, opts) {
    const steps = opts.steps ?? 500;
    const seed = opts.seed ?? 1337;
    const checkVacuity = opts.checkVacuity ?? true;
    const rng = mulberry32(seed);
    const clock = createFakeClock(1_000_000);
    const group = createMachineGroup({ clock });
    const visitedStates = new Set();
    const propertyChecks = {};
    const propertyMutationCatches = {};
    const pureRec = asRecord(pure);
    for (const m of spec.machines) {
        for (const p of m.properties) {
            propertyChecks[p] = 0;
            propertyMutationCatches[p] = 0;
        }
    }
    let prevSnap = null;
    const history = [];
    function recordStates(snap) {
        for (const m of spec.machines) {
            const val = snap[m.name];
            if (!isPlainObject(val))
                continue;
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
                    const hadPruned = curKeys.length === 0 || (prevVal !== null && Object.keys(prevVal).some((k) => !(k in val)));
                    if (hadPruned) {
                        let leaf = m.initialState;
                        while (m.states[leaf]?.initialChild)
                            leaf = `${leaf}.${m.states[leaf].initialChild}`;
                        visitedStates.add(`${m.name}.${leaf}`);
                    }
                }
            }
            else if (typeof val.state === 'string') {
                visitedStates.add(`${m.name}.${val.state}`);
            }
        }
    }
    const rt = createContextRuntime(spec, {
        pure,
        kernels: opts.kernels,
        io: opts.io,
        ports: opts.ports,
        group,
        enforceProperties: true,
        onEvent(ev, after) {
            history.push(String(ev.type));
            if (history.length > 25)
                history.shift();
            recordStates(after);
            const before = prevSnap ?? after;
            if (checkVacuity) {
                for (const m of spec.machines) {
                    const mpure = asRecord(pureRec[m.name]);
                    for (const propName of m.properties) {
                        propertyChecks[propName] = (propertyChecks[propName] ?? 0) + 1;
                        const fn = getHandler(mpure.properties, propName);
                        if (!fn) {
                            throw new Error(`[machine verify] Missing property handler in '${spec.name}': expected \`${m.name}.properties[${JSON.stringify(propName)}]\` in pure implementation`);
                        }
                        if ((propertyMutationCatches[propName] ?? 0) >= 5)
                            continue;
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
    prevSnap = rt.getSnapshot();
    recordStates(prevSnap);
    const deepStructEqual = (a, b, depth = 0) => {
        if (Object.is(a, b))
            return true;
        if (depth > 8 || a === null || b === null || typeof a !== 'object' || typeof b !== 'object')
            return false;
        if (Array.isArray(a) || Array.isArray(b)) {
            if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
                return false;
            for (let i = 0; i < a.length; i++) {
                if (!deepStructEqual(a[i], b[i], depth + 1))
                    return false;
            }
            return true;
        }
        if (!isPlainObject(a) || !isPlainObject(b))
            return false;
        const ka = Object.keys(a);
        const kb = Object.keys(b);
        if (ka.length !== kb.length)
            return false;
        for (const k of ka) {
            if (!(k in b) || !deepStructEqual(a[k], b[k], depth + 1))
                return false;
        }
        return true;
    };
    const verifyKernelViewDeterminism = () => {
        if (!opts.kernels)
            return;
        const snap = rt.getSnapshot();
        const viewsTable = asRecord(pureRec.views);
        for (const v of spec.views) {
            if (v.reads.some((r) => r.kind === 'cross'))
                continue;
            const fn = getHandler(viewsTable, v.name);
            if (!fn)
                continue;
            if (v.reads.length === 1 && v.reads[0].kind === 'local') {
                const r = v.reads[0];
                const st = snap[r.machine];
                if (r.state && (!isPlainObject(st) || (st.state !== r.state && !String(st.state ?? '').startsWith(`${r.state}.`)))) {
                    continue;
                }
                const data = snap[`${r.machine}Data`] ?? {};
                const first = callFn(fn, st, data, opts.kernels);
                const second = callFn(fn, st, data, opts.kernels);
                if (!deepStructEqual(first, second)) {
                    throw new Error(`[machine verify] Non-deterministic kernel view '${v.name}' in '${spec.name}' (returned different outputs on identical snapshot!)`);
                }
            }
            else {
                const readsObj = {};
                let ready = true;
                for (const r of v.reads) {
                    if (r.kind === 'cross') {
                        ready = false;
                        break;
                    }
                    const st = snap[r.machine];
                    if (r.state && (!isPlainObject(st) || (st.state !== r.state && !String(st.state ?? '').startsWith(`${r.state}.`)))) {
                        ready = false;
                        break;
                    }
                    const data = snap[`${r.machine}Data`] ?? {};
                    readsObj[r.machine] = { state: st, data };
                }
                if (!ready)
                    continue;
                const first = callFn(fn, readsObj, opts.kernels);
                const second = callFn(fn, readsObj, opts.kernels);
                if (!deepStructEqual(first, second)) {
                    throw new Error(`[machine verify] Non-deterministic kernel view '${v.name}' in '${spec.name}' (returned different outputs on identical snapshot!)`);
                }
            }
        }
    };
    try {
        for (let i = 0; i < steps; i++) {
            opts.step(rng, rt, group.bus, clock);
            if (opts.kernels && i % 50 === 0) {
                verifyKernelViewDeterminism();
            }
            if (i % 5 === 0) {
                await Promise.resolve();
            }
        }
        if (opts.kernels)
            verifyKernelViewDeterminism();
        await Promise.resolve();
    }
    catch (err) {
        group.dispose();
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`[machine verify] FAILED '${spec.name}' (seed=${seed}, recent=[${history.join(' -> ')}]): ${msg}`);
    }
    group.dispose();
    if (opts.requiredStates) {
        for (const req of opts.requiredStates) {
            if (!visitedStates.has(req)) {
                throw new Error(`[machine verify] '${spec.name}' never visited required state '${req}' in ${steps} steps (visited: ${Array.from(visitedStates).join(', ')})`);
            }
        }
    }
    if (checkVacuity) {
        for (const [propName, catches] of Object.entries(propertyMutationCatches)) {
            if (catches === 0) {
                throw new Error(`[machine verify] Vacuous property detected in '${spec.name}': "${propName}" passed every state mutation across ${steps} chaos steps (tautology or never exercised!)`);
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
const STRING_POOL = ['id-1', 'id-2', 'hub-a', 'host-a.example', 'host-b.example'];
function synthValue(schema, rng, valueSamples, depth = 0) {
    if (depth > 3)
        return '';
    switch (schema.kind) {
        case 'string':
            return STRING_POOL[Math.floor(rng() * STRING_POOL.length)];
        case 'bool':
            return rng() < 0.55;
        case 'number':
            return Math.floor(rng() * 5);
        case 'opaque': {
            if (schema.name &&
                valueSamples &&
                Object.prototype.hasOwnProperty.call(valueSamples, schema.name)) {
                const entry = valueSamples[schema.name];
                if (typeof entry === 'function')
                    return entry(rng);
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
            const arr = [];
            for (let i = 0; i < len; i++)
                arr.push(synthValue(schema.inner, rng, valueSamples, depth + 1));
            return arr;
        }
        case 'map': {
            const out = {};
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
            const obj = {};
            for (const [k, s] of Object.entries(schema.fields)) {
                obj[k] = synthValue(s, rng, valueSamples, depth + 1);
            }
            return obj;
        }
    }
}
function synthFields(fields, rng, valueSamples) {
    const out = {};
    if (!fields)
        return out;
    for (const [k, s] of Object.entries(fields)) {
        out[k] = synthValue(s, rng, valueSamples, 0);
    }
    return out;
}
/**
 * Zero-boilerplate deterministic chaos fuzzer + mutation anti-vacuity verifier.
 * Synthesizes typed random `in` facts, cross-context `pub fact`s, chaotic delayed/failing/succeeding
 * effects, resource emits, and fake-clock timer jumps purely from `spec.schemas`.
 */
export async function autoVerifyContext(spec, pure, opts = {}) {
    const seed = opts.seed ?? 1337;
    const steps = opts.steps ?? 1000;
    const ioRng = mulberry32(seed ^ 0x9e3779b9);
    const schemas = spec.schemas;
    const valueSamples = opts.valueSamples;
    const autoEffects = {};
    for (const eff of spec.effects) {
        const effSchema = schemas?.effects[eff.name];
        autoEffects[eff.name] = async (input, ctx) => {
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
                return new Promise(() => { });
            }
            if (r < 0.58) {
                const okFn = getHandler(ctx, 'ok');
                const p = synthFields(effSchema?.ok, ioRng, valueSamples);
                for (const f of eff.okFields) {
                    if (f in input && input[f] !== undefined)
                        p[f] = input[f];
                }
                return okFn ? callFn(okFn, ...eff.okFields.map((f) => p[f])) : { __effect: eff.name, __kind: 'ok', args: [] };
            }
            const failFn = getHandler(ctx, 'fail');
            const p = synthFields(effSchema?.fail, ioRng, valueSamples);
            for (const f of eff.failFields) {
                if (f in input && input[f] !== undefined)
                    p[f] = input[f];
            }
            return failFn ? callFn(failFn, ...eff.failFields.map((f) => p[f])) : { __effect: eff.name, __kind: 'fail', args: [] };
        };
    }
    const autoResources = {};
    for (const res of spec.resources) {
        const resSchema = schemas?.resources[res.name];
        autoResources[res.name] = (_item, ctx) => {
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
            return () => { };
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
            }
            else if (crossNames.length > 0 && r < 0.28) {
                const cf = crossNames[Math.floor(rng() * crossNames.length)];
                bus.publish(cf, synthFields(schemas?.crossFacts[cf], rng, valueSamples));
            }
            else if (inNames.length > 0) {
                const inf = inNames[Math.floor(rng() * inNames.length)];
                rt.dispatch(inf, synthFields(schemas?.inFacts[inf], rng, valueSamples));
            }
        },
    });
}

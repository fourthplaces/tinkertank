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
function setPlainKey(obj, key, value) {
    if (key === '__proto__') {
        Object.defineProperty(obj, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    else {
        obj[key] = value;
    }
}
function copyWithPlainKey(src, key, value) {
    const out = {};
    for (const [k, v] of Object.entries(src)) {
        setPlainKey(out, k, v);
    }
    setPlainKey(out, key, value);
    return out;
}
function copyWithoutPlainKey(src, dropKey) {
    const out = {};
    for (const [k, v] of Object.entries(src)) {
        if (k !== dropKey)
            setPlainKey(out, k, v);
    }
    return out;
}
function cloneSnapshot(v, depth = 0) {
    if (v === null || typeof v !== 'object' || depth > 12)
        return v;
    if (v instanceof Uint8Array)
        return new Uint8Array(v);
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
        setPlainKey(out, k, cloneSnapshot(val, depth + 1));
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
function synthMutatedKey(keySchema, existingKeys) {
    if (keySchema?.kind === 'literal')
        return keySchema.value;
    if (keySchema?.kind === 'union') {
        const lits = keySchema.parts
            .filter((p) => p.kind === 'literal')
            .map((p) => p.value);
        const fresh = lits.find((l) => !existingKeys.includes(l));
        if (fresh !== undefined)
            return fresh;
        if (lits.length > 0)
            return lits[0];
    }
    if (keySchema?.kind === 'number') {
        return existingKeys.includes('999') ? '1000' : '999';
    }
    return '__mutated_key__';
}
function hasOpaqueSample(name, valueSamples) {
    if (!name || !valueSamples || !Object.prototype.hasOwnProperty.call(valueSamples, name)) {
        return false;
    }
    const entry = valueSamples[name];
    return typeof entry === 'function' || (Array.isArray(entry) && entry.length > 0);
}
function isUnconstructibleSchema(schema, valueSamples) {
    switch (schema.kind) {
        case 'recursive':
            return true;
        case 'opaque':
            return !hasOpaqueSample(schema.name, valueSamples);
        case 'struct':
            return Object.values(schema.fields).some((f) => isUnconstructibleSchema(f, valueSamples));
        case 'union':
            return schema.parts.length === 0 || schema.parts.every((p) => isUnconstructibleSchema(p, valueSamples));
        default:
            return false;
    }
}
function valueMatchesSchema(v, schema, depth = 0) {
    if (depth > 8)
        return true;
    switch (schema.kind) {
        case 'string':
            return typeof v === 'string';
        case 'literal':
            return v === schema.value;
        case 'bool':
            return typeof v === 'boolean';
        case 'number':
            return typeof v === 'number';
        case 'bytes':
            return v instanceof Uint8Array;
        case 'optional':
            return v === null || valueMatchesSchema(v, schema.inner, depth + 1);
        case 'list':
            return Array.isArray(v) && (v.length === 0 || valueMatchesSchema(v[0], schema.inner, depth + 1));
        case 'map':
            return isPlainObject(v);
        case 'struct':
            return (isPlainObject(v) &&
                Object.entries(schema.fields).every(([fk, fs]) => {
                    if (!(fk in v))
                        return false;
                    if (fs.kind === 'literal')
                        return v[fk] === fs.value;
                    return true;
                }));
        case 'union':
            return schema.parts.some((p) => valueMatchesSchema(v, p, depth + 1));
        case 'opaque':
            return v !== null && v !== undefined;
        case 'recursive':
            return false;
    }
}
function fallbackLeafValue(schema, valueSamples) {
    switch (schema.kind) {
        case 'string':
            return '__mutated__';
        case 'bool':
            return false;
        case 'number':
            return 0;
        case 'bytes':
            return new Uint8Array(0);
        case 'literal':
            return schema.value;
        case 'optional':
            return null;
        case 'list':
            return [];
        case 'map':
        case 'struct':
        case 'opaque':
        case 'recursive':
            return {};
        case 'union': {
            const usable = schema.parts.find((p) => !isUnconstructibleSchema(p, valueSamples));
            return usable ? fallbackLeafValue(usable, valueSamples) : null;
        }
    }
}
function findMissingOpaqueSample(schema, valueSamples) {
    switch (schema.kind) {
        case 'opaque':
            return hasOpaqueSample(schema.name, valueSamples) ? null : (schema.name ?? '<opaque>');
        case 'struct': {
            for (const f of Object.values(schema.fields)) {
                const missing = findMissingOpaqueSample(f, valueSamples);
                if (missing)
                    return missing;
            }
            return null;
        }
        case 'union': {
            let firstMissing = null;
            for (const p of schema.parts) {
                if (!isUnconstructibleSchema(p, valueSamples))
                    return null;
                const missing = findMissingOpaqueSample(p, valueSamples);
                if (missing && !firstMissing)
                    firstMissing = missing;
            }
            return firstMissing;
        }
        default:
            return null;
    }
}
function synthMutatedValue(schema, evStrings, valueSamples, mutRng, depth = 0) {
    if (depth > 24) {
        return fallbackLeafValue(schema, valueSamples);
    }
    switch (schema.kind) {
        case 'string':
            return evStrings[0] ?? '__mutated__';
        case 'bool':
            return true;
        case 'number':
            return 999;
        case 'bytes':
            return new Uint8Array([0xff]);
        case 'literal':
            return schema.value;
        case 'recursive':
            return {};
        case 'opaque': {
            if (schema.name &&
                valueSamples &&
                Object.prototype.hasOwnProperty.call(valueSamples, schema.name)) {
                const entry = valueSamples[schema.name];
                if (typeof entry === 'function')
                    return entry(mutRng);
                if (Array.isArray(entry) && entry.length > 0)
                    return entry[0];
            }
            return {};
        }
        case 'optional':
            return isUnconstructibleSchema(schema.inner, valueSamples)
                ? null
                : synthMutatedValue(schema.inner, evStrings, valueSamples, mutRng, depth + 1);
        case 'list':
            return isUnconstructibleSchema(schema.inner, valueSamples)
                ? []
                : [synthMutatedValue(schema.inner, evStrings, valueSamples, mutRng, depth + 1)];
        case 'map': {
            if (isUnconstructibleSchema(schema.value, valueSamples))
                return {};
            const k = synthMutatedKey(schema.key, []);
            const out = {};
            setPlainKey(out, k, synthMutatedValue(schema.value, evStrings, valueSamples, mutRng, depth + 1));
            return out;
        }
        case 'union': {
            const usable = schema.parts.filter((p) => !isUnconstructibleSchema(p, valueSamples));
            return usable.length === 0
                ? null
                : synthMutatedValue(usable[0], evStrings, valueSamples, mutRng, depth + 1);
        }
        case 'struct': {
            const obj = {};
            for (const [fk, fs] of Object.entries(schema.fields)) {
                setPlainKey(obj, fk, synthMutatedValue(fs, evStrings, valueSamples, mutRng, depth + 1));
            }
            return obj;
        }
    }
}
function mutateTypedValue(v, schema, evStrings, valueSamples, mutRng, depth = 0) {
    if (depth > 16)
        return [];
    if (schema?.kind === 'recursive')
        return [];
    if (schema?.kind === 'optional') {
        if (v === null) {
            return isUnconstructibleSchema(schema.inner, valueSamples)
                ? []
                : [synthMutatedValue(schema.inner, evStrings, valueSamples, mutRng, depth + 1)];
        }
        return [null, ...mutateTypedValue(v, schema.inner, evStrings, valueSamples, mutRng, depth + 1)];
    }
    if (schema?.kind === 'union') {
        const allowsNull = schema.parts.some((p) => p.kind === 'optional');
        const concreteParts = [];
        for (const p of schema.parts) {
            concreteParts.push(p.kind === 'optional' ? p.inner : p);
        }
        const out = [];
        if (v === null) {
            for (const alt of concreteParts) {
                if (!isUnconstructibleSchema(alt, valueSamples)) {
                    out.push(synthMutatedValue(alt, evStrings, valueSamples, mutRng, depth + 1));
                    if (out.length >= 3)
                        break;
                }
            }
            return out;
        }
        const matched = concreteParts.filter((p) => valueMatchesSchema(v, p));
        if (matched.length === 1) {
            out.push(...mutateTypedValue(v, matched[0], evStrings, valueSamples, mutRng, depth + 1));
        }
        else if (matched.length > 1) {
            // Ambiguous match (e.g. empty `[]` on `u64[] | string[]`): emit complete typed replacement candidates.
            for (const m of matched) {
                if (!isUnconstructibleSchema(m, valueSamples)) {
                    out.push(synthMutatedValue(m, evStrings, valueSamples, mutRng, depth + 1));
                    if (out.length >= 6)
                        break;
                }
            }
        }
        if (allowsNull) {
            out.push(null);
        }
        for (const alt of concreteParts) {
            if (matched.includes(alt) || isUnconstructibleSchema(alt, valueSamples))
                continue;
            out.push(synthMutatedValue(alt, evStrings, valueSamples, mutRng, depth + 1));
            if (out.length >= 10)
                break;
        }
        return out;
    }
    if (schema?.kind === 'opaque') {
        if (schema.name &&
            valueSamples &&
            Object.prototype.hasOwnProperty.call(valueSamples, schema.name)) {
            const entry = valueSamples[schema.name];
            if (Array.isArray(entry)) {
                return entry.filter((item) => !Object.is(item, v)).slice(0, 2);
            }
            if (typeof entry === 'function') {
                const out = [];
                for (let attempt = 0; attempt < 4 && out.length < 2; attempt++) {
                    const sample = entry(mutRng);
                    if (!Object.is(sample, v))
                        out.push(sample);
                }
                return out;
            }
        }
        return [];
    }
    if (v instanceof Uint8Array || schema?.kind === 'bytes') {
        const isEmpty = v instanceof Uint8Array && v.length === 0;
        return isEmpty ? [new Uint8Array([0xff])] : [new Uint8Array(0), new Uint8Array([0xff])];
    }
    if (Array.isArray(v)) {
        const out = [];
        if (schema?.kind === 'list') {
            const canSynthElem = !isUnconstructibleSchema(schema.inner, valueSamples);
            if (v.length > 0) {
                out.push(v.slice(1));
            }
            else if (canSynthElem) {
                out.push([synthMutatedValue(schema.inner, evStrings, valueSamples, mutRng, depth + 1)]);
            }
            if (canSynthElem) {
                out.push([...v, synthMutatedValue(schema.inner, evStrings, valueSamples, mutRng, depth + 1)]);
            }
            if (v.length > 0) {
                for (const mv of mutateTypedValue(v[0], schema.inner, evStrings, valueSamples, mutRng, depth + 1).slice(0, 4)) {
                    out.push([mv, ...v.slice(1)]);
                }
            }
        }
        else if (!schema) {
            out.push(v.length > 0 ? v.slice(1) : ['__mutated_item__']);
            out.push([...v, evStrings[0] ?? '__mutated_extra__']);
            for (const s of evStrings.slice(1, 3)) {
                out.push([...v, s]);
            }
        }
        return out;
    }
    if (typeof v === 'boolean') {
        return [!v];
    }
    if (typeof v === 'string') {
        if (schema?.kind === 'literal') {
            return [];
        }
        return v === '' ? ['__mutated__'] : ['', '__mutated__'];
    }
    if (v === null) {
        return schema ? [] : ['__mutated__'];
    }
    if (typeof v === 'number') {
        // In JS/TS, u64/i64/f64 all lower to `number`, so -1 intentionally tests non-negativity invariants.
        return [v + 999, v < 0 ? 1 : -1];
    }
    if (isPlainObject(v)) {
        if (schema?.kind === 'struct') {
            const out = [];
            const entries = Object.entries(schema.fields);
            // Interleave first mutation of every field before second mutations so early fields never starve later ones.
            const perField = entries.map(([fk, fs]) => [
                fk,
                mutateTypedValue(v[fk], fs, evStrings, valueSamples, mutRng, depth + 1).slice(0, 2),
            ]);
            for (let round = 0; round < 2; round++) {
                for (const [fk, mvs] of perField) {
                    if (round < mvs.length) {
                        out.push(copyWithPlainKey(v, fk, mvs[round]));
                    }
                }
            }
            return out;
        }
        if (schema?.kind === 'map') {
            const out = [];
            const entries = Object.entries(v);
            const keys = entries.map(([ek]) => ek);
            for (const [ek, evVal] of entries.slice(0, 2)) {
                out.push(copyWithoutPlainKey(v, ek));
                for (const mv of mutateTypedValue(evVal, schema.value, evStrings, valueSamples, mutRng, depth + 1).slice(0, 24)) {
                    out.push(copyWithPlainKey(v, ek, mv));
                }
            }
            if (!isUnconstructibleSchema(schema.value, valueSamples)) {
                const k1 = synthMutatedKey(schema.key, keys);
                const val1 = synthMutatedValue(schema.value, evStrings, valueSamples, mutRng, depth + 1);
                out.push(copyWithPlainKey(v, k1, val1));
                if ((!schema.key || schema.key.kind === 'string') && evStrings[0] && evStrings[0] !== k1) {
                    out.push(copyWithPlainKey(v, evStrings[0], val1));
                }
            }
            return out;
        }
        if (schema)
            return [];
        const out = [];
        const entries = Object.entries(v);
        if (entries.length > 0) {
            out.push(copyWithoutPlainKey(v, entries[0][0]));
        }
        out.push(copyWithPlainKey(v, '__mutated_key__', ['__mutated__']));
        return out;
    }
    return [];
}
function mutateSnapshotVariants(snap, ev, spec, valueSamples, mutRng = mulberry32(0x517cc1b7)) {
    const variants = [];
    const evStrings = Object.entries(ev)
        .filter(([k, v]) => k !== 'type' && k !== '$id' && typeof v === 'string' && v.length > 0)
        .map(([, v]) => v);
    const machineByName = new Map((spec?.machines ?? []).map((m) => [m.name, m]));
    const dataSlotToMachine = new Map((spec?.machines ?? []).map((m) => [`${m.name}Data`, m.name]));
    const dataSchemas = spec?.schemas?.data;
    const stateSchemas = spec?.schemas?.states;
    const pushFieldMutations = (recordObj, getTarget, fieldSchemas, isMachineState) => {
        for (const [k, v] of Object.entries(recordObj)) {
            if (isMachineState && k === 'state') {
                const vs = cloneSnapshot(snap);
                getTarget(vs).state = '__mutated_state__';
                variants.push(vs);
                continue;
            }
            const mutatedVals = mutateTypedValue(v, fieldSchemas?.[k], evStrings, valueSamples, mutRng, 0);
            for (const mv of mutatedVals) {
                const cloned = cloneSnapshot(snap);
                setPlainKey(getTarget(cloned), k, mv);
                variants.push(cloned);
            }
        }
    };
    for (const [topKey, topVal] of Object.entries(snap)) {
        if (!isPlainObject(topVal))
            continue;
        // 1. Authoritative machine data slot (`<machine>Data`) — never misclassify as keyed machine or state discriminant.
        const dataOwner = dataSlotToMachine.get(topKey);
        if (dataOwner !== undefined) {
            pushFieldMutations(topVal, (cloned) => cloned[topKey], dataSchemas?.[dataOwner], false);
            continue;
        }
        // 2. Authoritative machine state slot (`<machine>`) — keyed vs singleton from spec.
        const knownMachine = machineByName.get(topKey);
        const isKeyedMap = knownMachine
            ? Boolean(knownMachine.eachKey)
            : !('state' in topVal) &&
                Object.values(topVal).some((v) => isPlainObject(v) && typeof v.state === 'string');
        if (isKeyedMap) {
            const entries = Object.entries(topVal);
            for (const [instKey, instVal] of entries.slice(0, 3)) {
                if (!isPlainObject(instVal))
                    continue;
                const instStateSchema = typeof instVal.state === 'string' ? stateSchemas?.[topKey]?.[instVal.state] : undefined;
                pushFieldMutations(instVal, (cloned) => cloned[topKey][instKey], instStateSchema, true);
            }
            if (entries.length > 0) {
                const vDrop = cloneSnapshot(snap);
                vDrop[topKey] = copyWithoutPlainKey(vDrop[topKey], entries[0][0]);
                variants.push(vDrop);
            }
            const vInject = cloneSnapshot(snap);
            vInject[topKey].__mutated_instance__ = {
                state: '__mutated_state__',
            };
            variants.push(vInject);
            if (evStrings[0]) {
                const vInjectEv = cloneSnapshot(snap);
                setPlainKey(vInjectEv[topKey], evStrings[0], {
                    state: '__mutated_state__',
                });
                variants.push(vInjectEv);
            }
            continue;
        }
        const stateSchema = typeof topVal.state === 'string' ? stateSchemas?.[topKey]?.[topVal.state] : undefined;
        const isMachineState = knownMachine !== undefined || typeof topVal.state === 'string';
        pushFieldMutations(topVal, (cloned) => cloned[topKey], stateSchema, isMachineState);
    }
    return variants;
}
export async function verifyContext(spec, pure, opts) {
    const steps = opts.steps ?? 500;
    const seed = opts.seed ?? 1337;
    const checkVacuity = opts.checkVacuity ?? true;
    const rng = mulberry32(seed);
    const mutRng = mulberry32(seed ^ 0x517cc1b7);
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
                        for (const mutated of mutateSnapshotVariants(after, ev, spec, opts.valueSamples, mutRng)) {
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
    if (depth > 24)
        return fallbackLeafValue(schema, valueSamples);
    switch (schema.kind) {
        case 'string':
            return STRING_POOL[Math.floor(rng() * STRING_POOL.length)];
        case 'bool':
            return rng() < 0.55;
        case 'number':
            return Math.floor(rng() * 5);
        case 'bytes':
            return new Uint8Array([Math.floor(rng() * 256)]);
        case 'recursive':
            return {};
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
            return isUnconstructibleSchema(schema.inner, valueSamples) || rng() < 0.3
                ? null
                : synthValue(schema.inner, rng, valueSamples, depth + 1);
        case 'list': {
            if (isUnconstructibleSchema(schema.inner, valueSamples))
                return [];
            const len = Math.floor(rng() * 3);
            const arr = [];
            for (let i = 0; i < len; i++)
                arr.push(synthValue(schema.inner, rng, valueSamples, depth + 1));
            return arr;
        }
        case 'map': {
            const out = {};
            if (isUnconstructibleSchema(schema.value, valueSamples))
                return out;
            const r = rng();
            const count = r < 0.3 ? 2 : r < 0.7 ? 1 : 0;
            for (let i = 0; i < count; i++) {
                const k = !schema.key || schema.key.kind === 'string'
                    ? STRING_POOL[Math.floor(rng() * STRING_POOL.length)]
                    : String(synthValue(schema.key, rng, valueSamples, depth + 1));
                setPlainKey(out, k, synthValue(schema.value, rng, valueSamples, depth + 1));
            }
            return out;
        }
        case 'union': {
            const usable = schema.parts.filter((p) => !isUnconstructibleSchema(p, valueSamples));
            if (usable.length === 0) {
                const missing = findMissingOpaqueSample(schema, valueSamples);
                if (missing) {
                    throw new Error(`[machine verify] Cannot synthesize required opaque type '${missing}'; supply \`valueSamples: { ${missing}: ... }\` to autoVerifyContext`);
                }
                throw new Error('[machine verify] Cannot synthesize unconstructible union schema (no finite non-recursive variant)');
            }
            return synthValue(usable[Math.floor(rng() * usable.length)], rng, valueSamples, depth + 1);
        }
        case 'struct': {
            const obj = {};
            for (const [k, s] of Object.entries(schema.fields)) {
                setPlainKey(obj, k, synthValue(s, rng, valueSamples, depth + 1));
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
    const assertFieldSchemasConstructible = (location, fields) => {
        if (!fields)
            return;
        for (const [fname, fschema] of Object.entries(fields)) {
            const missing = findMissingOpaqueSample(fschema, valueSamples);
            if (missing) {
                throw new Error(`[machine verify] Cannot synthesize required opaque type '${missing}' for '${location}.${fname}' in '${spec.name}'; supply \`valueSamples: { ${missing}: ... }\` to autoVerifyContext`);
            }
            if (isUnconstructibleSchema(fschema, valueSamples)) {
                throw new Error(`[machine verify] Cannot synthesize unconstructible schema for '${location}.${fname}' in '${spec.name}' (no finite non-recursive variant)`);
            }
        }
    };
    for (const [name, fields] of Object.entries(schemas?.inFacts ?? {})) {
        assertFieldSchemasConstructible(`in:${name}`, fields);
    }
    for (const [name, fields] of Object.entries(schemas?.crossFacts ?? {})) {
        assertFieldSchemasConstructible(`cross:${name}`, fields);
    }
    for (const [name, eff] of Object.entries(schemas?.effects ?? {})) {
        assertFieldSchemasConstructible(`effect:${name}.ok`, eff.ok);
        assertFieldSchemasConstructible(`effect:${name}.fail`, eff.fail);
        for (const [em, fields] of Object.entries(eff.emits)) {
            assertFieldSchemasConstructible(`effect:${name}.${em}`, fields);
        }
    }
    for (const [name, res] of Object.entries(schemas?.resources ?? {})) {
        for (const [em, fields] of Object.entries(res.emits)) {
            assertFieldSchemasConstructible(`resource:${name}.${em}`, fields);
        }
    }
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
        valueSamples: opts.valueSamples,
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

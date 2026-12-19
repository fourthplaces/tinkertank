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
    const out = { ...src };
    setPlainKey(out, key, value);
    return out;
}
function copyWithoutPlainKey(src, dropKey) {
    const out = { ...src };
    delete out[dropKey];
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
function hasValueSample(name, valueSamples) {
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
            return !hasValueSample(schema.name, valueSamples);
        case 'struct':
            if (hasValueSample(schema.name, valueSamples))
                return false;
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
            return hasValueSample(schema.name, valueSamples) ? null : (schema.name ?? '<opaque>');
        case 'struct': {
            if (hasValueSample(schema.name, valueSamples))
                return null;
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
            if (hasValueSample(schema.name, valueSamples)) {
                const entry = valueSamples[schema.name];
                if (typeof entry === 'function')
                    return entry(mutRng);
                if (Array.isArray(entry) && entry.length > 0)
                    return entry[0];
            }
            const obj = {};
            for (const [fk, fs] of Object.entries(schema.fields)) {
                setPlainKey(obj, fk, synthMutatedValue(fs, evStrings, valueSamples, mutRng, depth + 1));
            }
            return obj;
        }
    }
}
const structEntriesCache = new WeakMap();
function getStructEntries(fields) {
    let cached = structEntriesCache.get(fields);
    if (!cached) {
        cached = Object.entries(fields);
        structEntriesCache.set(fields, cached);
    }
    return cached;
}
function selectStructEntries(entries, cap, mutRng) {
    if (entries.length <= cap)
        return entries;
    const out = [];
    const boundaryCount = cap >= 6 ? 2 : cap >= 2 ? 1 : 0;
    // Since entries.length > cap >= 2 * boundaryCount, the prefix, middle pool, and suffix are disjoint.
    for (let i = 0; i < boundaryCount; i++) {
        out.push(entries[i]);
    }
    for (let i = entries.length - boundaryCount; i < entries.length; i++) {
        out.push(entries[i]);
    }
    const lo = boundaryCount;
    const hi = entries.length - boundaryCount;
    const poolSize = hi - lo;
    const needed = Math.min(cap - out.length, poolSize);
    // Sparse Fisher-Yates without replacement: O(needed) time & space, exact uniform sampling.
    const swaps = new Map();
    for (let i = 0; i < needed; i++) {
        const r = i + Math.floor(mutRng() * (poolSize - i));
        const chosenOffset = swaps.get(r) ?? r;
        const curOffset = swaps.get(i) ?? i;
        swaps.set(r, curOffset);
        out.push(entries[lo + chosenOffset]);
    }
    return out;
}
function* yieldSampleMutations(v, entry, mutRng) {
    if (Array.isArray(entry)) {
        let yielded = 0;
        for (const item of entry) {
            if (!Object.is(item, v)) {
                yield item;
                if (++yielded >= 2)
                    break;
            }
        }
        return;
    }
    if (typeof entry === 'function') {
        let yielded = 0;
        for (let attempt = 0; attempt < 4 && yielded < 2; attempt++) {
            const sample = entry(mutRng);
            if (!Object.is(sample, v)) {
                yield sample;
                yielded += 1;
            }
        }
    }
}
function* mutateTypedValue(v, schema, evStrings, valueSamples, mutRng, depth = 0) {
    if (depth > 16)
        return;
    if (schema?.kind === 'recursive')
        return;
    if (schema?.kind === 'optional') {
        if (v === null) {
            if (!isUnconstructibleSchema(schema.inner, valueSamples)) {
                yield synthMutatedValue(schema.inner, evStrings, valueSamples, mutRng, depth + 1);
            }
            return;
        }
        yield null;
        yield* mutateTypedValue(v, schema.inner, evStrings, valueSamples, mutRng, depth + 1);
        return;
    }
    if (schema?.kind === 'union') {
        const allowsNull = schema.parts.some((p) => p.kind === 'optional');
        const concreteParts = [];
        for (const p of schema.parts) {
            concreteParts.push(p.kind === 'optional' ? p.inner : p);
        }
        let emitted = 0;
        if (v === null) {
            for (const alt of concreteParts) {
                if (!isUnconstructibleSchema(alt, valueSamples)) {
                    yield synthMutatedValue(alt, evStrings, valueSamples, mutRng, depth + 1);
                    if (++emitted >= 3)
                        break;
                }
            }
            return;
        }
        const matched = concreteParts.filter((p) => valueMatchesSchema(v, p));
        if (matched.length === 1) {
            for (const mv of mutateTypedValue(v, matched[0], evStrings, valueSamples, mutRng, depth + 1)) {
                yield mv;
                emitted += 1;
            }
        }
        else if (matched.length > 1) {
            // Ambiguous match (e.g. empty `[]` on `u64[] | string[]`): emit complete typed replacement candidates.
            for (const m of matched) {
                if (!isUnconstructibleSchema(m, valueSamples)) {
                    yield synthMutatedValue(m, evStrings, valueSamples, mutRng, depth + 1);
                    if (++emitted >= 6)
                        break;
                }
            }
        }
        if (allowsNull) {
            yield null;
            emitted += 1;
        }
        for (const alt of concreteParts) {
            if (emitted >= 10)
                break;
            if (matched.includes(alt) || isUnconstructibleSchema(alt, valueSamples))
                continue;
            yield synthMutatedValue(alt, evStrings, valueSamples, mutRng, depth + 1);
            emitted += 1;
        }
        return;
    }
    if (schema?.kind === 'opaque') {
        if (hasValueSample(schema.name, valueSamples)) {
            yield* yieldSampleMutations(v, valueSamples[schema.name], mutRng);
        }
        return;
    }
    if (schema?.kind === 'struct' && hasValueSample(schema.name, valueSamples)) {
        let emitted = 0;
        for (const sample of yieldSampleMutations(v, valueSamples[schema.name], mutRng)) {
            emitted += 1;
            yield sample;
        }
        if (emitted > 0)
            return;
    }
    if (v instanceof Uint8Array || schema?.kind === 'bytes') {
        const isEmpty = v instanceof Uint8Array && v.length === 0;
        if (isEmpty) {
            yield new Uint8Array([0xff]);
        }
        else {
            yield new Uint8Array(0);
            yield new Uint8Array([0xff]);
        }
        return;
    }
    if (Array.isArray(v)) {
        if (schema?.kind === 'list') {
            const canSynthElem = !isUnconstructibleSchema(schema.inner, valueSamples);
            if (v.length > 0) {
                yield v.slice(1);
            }
            else if (canSynthElem) {
                yield [synthMutatedValue(schema.inner, evStrings, valueSamples, mutRng, depth + 1)];
            }
            if (canSynthElem) {
                yield [...v, synthMutatedValue(schema.inner, evStrings, valueSamples, mutRng, depth + 1)];
            }
            if (v.length > 0) {
                let count = 0;
                for (const mv of mutateTypedValue(v[0], schema.inner, evStrings, valueSamples, mutRng, depth + 1)) {
                    yield [mv, ...v.slice(1)];
                    if (++count >= 4)
                        break;
                }
            }
        }
        else if (!schema) {
            yield v.length > 0 ? v.slice(1) : ['__mutated_item__'];
            yield [...v, evStrings[0] ?? '__mutated_extra__'];
            for (const s of evStrings.slice(1, 3)) {
                yield [...v, s];
            }
        }
        return;
    }
    if (typeof v === 'boolean') {
        yield !v;
        return;
    }
    if (typeof v === 'string') {
        if (schema?.kind === 'literal') {
            return;
        }
        if (v === '') {
            yield '__mutated__';
        }
        else {
            yield '';
            yield '__mutated__';
        }
        return;
    }
    if (v === null) {
        if (!schema)
            yield '__mutated__';
        return;
    }
    if (typeof v === 'number') {
        // In JS/TS, u64/i64/f64 all lower to `number`, so -1 intentionally tests non-negativity invariants.
        yield v + 999;
        yield v < 0 ? 1 : -1;
        return;
    }
    if (isPlainObject(v)) {
        if (schema?.kind === 'struct') {
            const entries = getStructEntries(schema.fields);
            const fieldCap = depth === 0 ? 32 : depth === 1 ? 12 : 4;
            const selected = selectStructEntries(entries, fieldCap, mutRng);
            // Lazily interleave round 0 (1st mutation of each selected field) before round 1 (2nd mutation)
            // so early fields never starve later ones and nested structs only pull <= 2 mutations on demand.
            const secondRound = [];
            for (const [fk, fs] of selected) {
                const it = mutateTypedValue(v[fk], fs, evStrings, valueSamples, mutRng, depth + 1);
                const first = it.next();
                if (!first.done) {
                    secondRound.push([fk, it]);
                    yield copyWithPlainKey(v, fk, first.value);
                }
            }
            for (const [fk, it] of secondRound) {
                const second = it.next();
                if (!second.done) {
                    yield copyWithPlainKey(v, fk, second.value);
                }
            }
            return;
        }
        if (schema?.kind === 'map') {
            const entries = Object.entries(v);
            const keys = entries.map(([ek]) => ek);
            const innerCap = depth === 0 ? 24 : 8;
            for (const [ek, evVal] of entries.slice(0, 2)) {
                yield copyWithoutPlainKey(v, ek);
                let count = 0;
                for (const mv of mutateTypedValue(evVal, schema.value, evStrings, valueSamples, mutRng, depth + 1)) {
                    yield copyWithPlainKey(v, ek, mv);
                    if (++count >= innerCap)
                        break;
                }
            }
            if (!isUnconstructibleSchema(schema.value, valueSamples)) {
                const k1 = synthMutatedKey(schema.key, keys);
                const val1 = synthMutatedValue(schema.value, evStrings, valueSamples, mutRng, depth + 1);
                yield copyWithPlainKey(v, k1, val1);
                if ((!schema.key || schema.key.kind === 'string') && evStrings[0] && evStrings[0] !== k1) {
                    yield copyWithPlainKey(v, evStrings[0], val1);
                }
            }
            return;
        }
        if (schema)
            return;
        const entries = Object.entries(v);
        if (entries.length > 0) {
            yield copyWithoutPlainKey(v, entries[0][0]);
        }
        yield copyWithPlainKey(v, '__mutated_key__', ['__mutated__']);
    }
}
function* mutateSnapshotVariants(snap, ev, spec, valueSamples, mutRng = mulberry32(0x517cc1b7)) {
    const evStrings = Object.entries(ev)
        .filter(([k, v]) => k !== 'type' && k !== '$id' && typeof v === 'string' && v.length > 0)
        .map(([, v]) => v);
    const machineByName = new Map((spec?.machines ?? []).map((m) => [m.name, m]));
    const dataSlotToMachine = new Map((spec?.machines ?? []).map((m) => [`${m.name}Data`, m.name]));
    const dataSchemas = spec?.schemas?.data;
    const stateSchemas = spec?.schemas?.states;
    function* yieldFieldMutations(recordObj, wrapMutatedRecord, fieldSchemas, isMachineState) {
        // Round 0: emit state mutation + 1st mutation of every field before draining deeper rounds
        // so large struct fields never starve sibling scalar fields.
        const active = [];
        for (const [k, v] of Object.entries(recordObj)) {
            if (isMachineState && k === 'state') {
                yield wrapMutatedRecord(copyWithPlainKey(recordObj, 'state', '__mutated_state__'));
                continue;
            }
            const it = mutateTypedValue(v, fieldSchemas?.[k], evStrings, valueSamples, mutRng, 0);
            const first = it.next();
            if (!first.done) {
                active.push([k, it]);
                yield wrapMutatedRecord(copyWithPlainKey(recordObj, k, first.value));
            }
        }
        // Round 1+: round-robin drain remaining mutations lazily.
        while (active.length > 0) {
            for (let i = 0; i < active.length;) {
                const [k, it] = active[i];
                const next = it.next();
                if (next.done) {
                    active.splice(i, 1);
                }
                else {
                    yield wrapMutatedRecord(copyWithPlainKey(recordObj, k, next.value));
                    i += 1;
                }
            }
        }
    }
    for (const [topKey, topVal] of Object.entries(snap)) {
        if (!isPlainObject(topVal))
            continue;
        // 1. Authoritative machine data slot (`<machine>Data`) — never misclassify as keyed machine or state discriminant.
        const dataOwner = dataSlotToMachine.get(topKey);
        if (dataOwner !== undefined) {
            yield* yieldFieldMutations(topVal, (mutRec) => copyWithPlainKey(snap, topKey, mutRec), dataSchemas?.[dataOwner], false);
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
                yield* yieldFieldMutations(instVal, (mutInst) => copyWithPlainKey(snap, topKey, copyWithPlainKey(topVal, instKey, mutInst)), instStateSchema, true);
            }
            if (entries.length > 0) {
                yield copyWithPlainKey(snap, topKey, copyWithoutPlainKey(topVal, entries[0][0]));
            }
            yield copyWithPlainKey(snap, topKey, copyWithPlainKey(topVal, '__mutated_instance__', { state: '__mutated_state__' }));
            if (evStrings[0]) {
                yield copyWithPlainKey(snap, topKey, copyWithPlainKey(topVal, evStrings[0], { state: '__mutated_state__' }));
            }
            continue;
        }
        const stateSchema = typeof topVal.state === 'string' ? stateSchemas?.[topKey]?.[topVal.state] : undefined;
        const isMachineState = knownMachine !== undefined || typeof topVal.state === 'string';
        yield* yieldFieldMutations(topVal, (mutRec) => copyWithPlainKey(snap, topKey, mutRec), stateSchema, isMachineState);
    }
}
export async function verifyContext(spec, pure, opts) {
    const steps = opts.steps ?? 500;
    const seed = opts.seed ?? 1337;
    const checkVacuity = opts.checkVacuity ?? true;
    const rng = mulberry32(seed);
    const mutRng = mulberry32(seed ^ 0x517cc1b7);
    const ownsGroup = !opts.group;
    const fakeClock = createFakeClock(1_000_000);
    const group = opts.group ?? createMachineGroup({ clock: fakeClock });
    const clock = ownsGroup
        ? fakeClock
        : typeof group.clock.advance === 'function'
            ? group.clock
            : {
                now: () => group.clock.now(),
                setTimeout: (fn, ms) => group.clock.setTimeout(fn, ms),
                advance() { },
            };
    const stubs = opts.crossViews ? registerCrossViewStubs(group, opts.crossViews, rng) : [];
    const cleanup = () => {
        for (const s of stubs)
            s.dispose();
        if (ownsGroup)
            group.dispose();
    };
    const visitedStates = new Set();
    const propertyChecks = {};
    const propertyMutationCatches = {};
    const pureRec = asRecord(pure);
    let remainingVacuityProps = 0;
    for (const m of spec.machines) {
        const mpure = asRecord(pureRec[m.name]);
        for (const p of m.properties) {
            if (!(p in propertyChecks)) {
                propertyChecks[p] = 0;
                propertyMutationCatches[p] = 0;
                remainingVacuityProps += 1;
            }
            if (checkVacuity && !getHandler(mpure.properties, p)) {
                throw new Error(`[machine verify] Missing property handler in '${spec.name}': expected \`${m.name}.properties[${JSON.stringify(p)}]\` in pure implementation`);
            }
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
        commands: opts.commands,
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
                if (remainingVacuityProps === 0) {
                    for (const m of spec.machines) {
                        for (const propName of m.properties) {
                            propertyChecks[propName] = (propertyChecks[propName] ?? 0) + 1;
                        }
                    }
                }
                else {
                    // Compute/cache mutated snapshot variants lazily ONCE per step and share across all properties still < 5 catches.
                    let stepVariantsIter = null;
                    const stepVariantsCache = [];
                    let stepVariantsDone = false;
                    function* getStepVariants() {
                        let idx = 0;
                        while (true) {
                            if (idx < stepVariantsCache.length) {
                                yield stepVariantsCache[idx++];
                                continue;
                            }
                            if (stepVariantsDone)
                                return;
                            if (!stepVariantsIter) {
                                stepVariantsIter = mutateSnapshotVariants(after, ev, spec, opts.valueSamples, mutRng);
                            }
                            const next = stepVariantsIter.next();
                            if (next.done) {
                                stepVariantsDone = true;
                                return;
                            }
                            stepVariantsCache.push(next.value);
                            idx += 1;
                            yield next.value;
                        }
                    }
                    for (const m of spec.machines) {
                        const mpure = asRecord(pureRec[m.name]);
                        for (const propName of m.properties) {
                            propertyChecks[propName] = (propertyChecks[propName] ?? 0) + 1;
                            if ((propertyMutationCatches[propName] ?? 0) >= 5)
                                continue;
                            const fn = getHandler(mpure.properties, propName);
                            for (const mutated of getStepVariants()) {
                                const res = callFn(fn, before, mutated, ev, opts.kernels ?? {});
                                if (res === false) {
                                    const nextCatches = (propertyMutationCatches[propName] ?? 0) + 1;
                                    propertyMutationCatches[propName] = nextCatches;
                                    if (nextCatches === 5)
                                        remainingVacuityProps -= 1;
                                    break;
                                }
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
    const verifyKernelViewDeterminism = () => {
        if (!opts.kernels)
            return;
        const snap = rt.getSnapshot();
        const viewsTable = asRecord(pureRec.views);
        for (const v of spec.views) {
            if (v.hasParams)
                continue;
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
            if (stubs.length > 0 && rng() < 0.14) {
                stubs[Math.floor(rng() * stubs.length)].advance();
            }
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
        rt.dispose();
        cleanup();
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`[machine verify] FAILED '${spec.name}' (seed=${seed}, recent=[${history.join(' -> ')}]): ${msg}`);
    }
    rt.dispose();
    cleanup();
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
            if (hasValueSample(schema.name, valueSamples)) {
                const entry = valueSamples[schema.name];
                if (typeof entry === 'function')
                    return entry(rng);
                if (Array.isArray(entry) && entry.length > 0) {
                    return entry[Math.floor(rng() * entry.length)];
                }
            }
            const obj = {};
            for (const [k, s] of Object.entries(schema.fields)) {
                setPlainKey(obj, k, synthValue(s, rng, valueSamples, depth + 1));
            }
            return obj;
        }
    }
}
function deepStructEqual(a, b, depth = 0) {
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
}
function registerCrossViewStubs(group, crossViews, rng) {
    const byCtx = new Map();
    for (const [key, source] of Object.entries(crossViews)) {
        const slash = key.indexOf('/');
        if (slash <= 0 || slash >= key.length - 1)
            continue;
        const ctxName = key.slice(0, slash);
        const viewName = key.slice(slash + 1);
        const list = byCtx.get(ctxName) ?? [];
        list.push({ view: viewName, source });
        byCtx.set(ctxName, list);
    }
    const controllers = [];
    for (const [ctxName, entries] of byCtx.entries()) {
        if (group.getContext(ctxName))
            continue;
        const currentValues = new Map();
        const indices = new Map();
        const viewSubs = new Map();
        const eagerSubs = new Map();
        const subs = new Set();
        const snap = Object.freeze({});
        const inspectObj = Object.freeze({
            context: ctxName,
            instanceKey: ctxName,
            mountGeneration: 1,
            disposed: false,
            snapshot: snap,
            activeTimers: [],
            activeEffects: [],
            activeResources: [],
            recentEvents: [],
        });
        const evalSource = (view, source, idx) => {
            if (typeof source === 'function')
                return source(rng);
            if (Array.isArray(source) && source.length > 0)
                return source[idx % source.length];
            return undefined;
        };
        for (const { view, source } of entries) {
            indices.set(view, 0);
            currentValues.set(view, evalSource(view, source, 0));
        }
        const stubRt = {
            getSnapshot: () => snap,
            subscribe(fn) {
                subs.add(fn);
                return () => subs.delete(fn);
            },
            subscribeView(viewName, fn, subOpts) {
                const map = subOpts?.eager ? eagerSubs : viewSubs;
                let set = map.get(viewName);
                if (!set) {
                    set = new Set();
                    map.set(viewName, set);
                }
                set.add(fn);
                return () => {
                    set.delete(fn);
                    if (set.size === 0)
                        map.delete(viewName);
                };
            },
            dispatch() { },
            canAccept: () => false,
            getStateEpoch: () => 0,
            getCommitRevision: () => 1,
            getLastStep: () => null,
            instanceKey: ctxName,
            mountGeneration: 1,
            evalView: (viewName) => {
                if (!currentValues.has(viewName)) {
                    throw new Error(`[machine verify] View '${ctxName}/${viewName}' is missing from crossViews`);
                }
                return currentValues.get(viewName);
            },
            inspect: () => inspectObj,
            propertyStats: () => ({}),
            pruneIdle: () => 0,
            dispose() {
                subs.clear();
                viewSubs.clear();
                eagerSubs.clear();
            },
        };
        const unreg = group.register(ctxName, stubRt);
        controllers.push({
            contextName: ctxName,
            dispose() {
                unreg();
                stubRt.dispose();
            },
            advance() {
                const advancedViews = [];
                group.batch(() => {
                    for (const { view, source } of entries) {
                        const nextIdx = (indices.get(view) ?? 0) + 1;
                        const canAdvance = typeof source === 'function' || (Array.isArray(source) && source.length > 1);
                        if (!canAdvance)
                            continue;
                        indices.set(view, nextIdx);
                        currentValues.set(view, evalSource(view, source, nextIdx));
                        advancedViews.push(`${ctxName}/${view}`);
                        const es = eagerSubs.get(view);
                        if (es)
                            for (const fn of es)
                                fn();
                        const vs = viewSubs.get(view);
                        if (vs)
                            for (const fn of vs)
                                group.deferNotify(fn);
                    }
                    if (advancedViews.length > 0) {
                        for (const fn of subs)
                            group.deferNotify(fn);
                    }
                });
                return advancedViews;
            },
        });
    }
    return controllers;
}
function verifyStatelessContext(spec, pure, opts) {
    const seed = opts.seed ?? 1337;
    const rng = mulberry32(seed);
    const ownsGroup = !opts.group;
    const clock = createFakeClock(1_000_000);
    const group = opts.group ?? createMachineGroup({ clock });
    const pureRec = asRecord(pure);
    const viewsTable = asRecord(pureRec.views);
    const stubs = opts.crossViews ? registerCrossViewStubs(group, opts.crossViews, rng) : [];
    if (opts.requiredStates && opts.requiredStates.length > 0) {
        if (ownsGroup)
            group.dispose();
        throw new Error(`[machine verify] '${spec.name}' is a stateless projection context and cannot visit required state '${opts.requiredStates[0]}'`);
    }
    for (const v of spec.views) {
        if (!getHandler(viewsTable, v.name)) {
            if (ownsGroup)
                group.dispose();
            throw new Error(`[machine verify] Missing view handler in '${spec.name}': expected \`views.${v.name}\` in pure implementation`);
        }
    }
    const rt = createContextRuntime(spec, {
        pure,
        commands: opts.commands,
        kernels: opts.kernels,
        group,
    });
    const requireCrossDeps = Boolean(opts.crossViews || opts.group);
    const rounds = stubs.length > 0 ? Math.min(Math.max(1, opts.steps ?? 16), 32) : 1;
    const viewNotified = new Map();
    const unsubs = [];
    try {
        // 1. Snapshot referential stability
        const snap1 = rt.getSnapshot();
        const snap2 = rt.getSnapshot();
        if (!Object.is(snap1, snap2)) {
            throw new Error(`[machine verify] Stateless context '${spec.name}' getSnapshot() is not referentially stable`);
        }
        // Track view subscription notifications across upstream updates
        for (const v of spec.views) {
            if (v.hasParams)
                continue;
            viewNotified.set(v.name, 0);
            unsubs.push(rt.subscribeView(v.name, () => {
                viewNotified.set(v.name, (viewNotified.get(v.name) ?? 0) + 1);
            }));
        }
        const checkViews = () => {
            for (const v of spec.views) {
                if (v.hasParams)
                    continue;
                const missing = v.reads.find((r) => r.kind === 'cross' && !group.getContext(r.context));
                if (missing && missing.kind === 'cross') {
                    if (requireCrossDeps) {
                        throw new Error(`[machine verify] View '${v.name}' in stateless context '${spec.name}' reads '${missing.context}/${missing.view}', which is missing from crossViews/group`);
                    }
                    continue;
                }
                // Memoized referential stability (`useSyncExternalStore` contract)
                const cached1 = rt.evalView(v.name);
                const cached2 = rt.evalView(v.name);
                if (!Object.is(cached1, cached2)) {
                    throw new Error(`[machine verify] View '${v.name}' in stateless context '${spec.name}' broke referential stability between identical reads`);
                }
                // Pure determinism: direct raw invocation twice on the exact same readsObj must yield structurally equal output
                const fn = getHandler(viewsTable, v.name);
                if (fn) {
                    const readsObj = {};
                    for (const r of v.reads) {
                        if (r.kind === 'cross') {
                            readsObj[`${r.context}/${r.view}`] = group.getContext(r.context).evalView(r.view);
                        }
                    }
                    const raw1 = callFn(fn, readsObj, opts.kernels ?? {});
                    const raw2 = callFn(fn, readsObj, opts.kernels ?? {});
                    if (!deepStructEqual(raw1, raw2)) {
                        throw new Error(`[machine verify] Non-deterministic view '${v.name}' in stateless context '${spec.name}' (returned different outputs on identical reads!)`);
                    }
                }
            }
        };
        const commandEntries = spec.commands ?? [];
        const viewByName = new Map(spec.views.map((v) => [v.name, v]));
        const checkCommands = () => {
            for (const cmd of commandEntries) {
                let expected = true;
                if (cmd.guard) {
                    const gView = viewByName.get(cmd.guard.view);
                    const missingDep = gView?.reads.some((r) => r.kind === 'cross' && !group.getContext(r.context));
                    if (missingDep)
                        continue;
                    const viewVal = rt.evalView(cmd.guard.view);
                    if (cmd.guard.field === undefined) {
                        if (typeof viewVal !== 'boolean') {
                            throw new Error(`[machine verify] Command '${cmd.name}' guard 'when ${cmd.guard.view}' in '${spec.name}' expected boolean from view '${cmd.guard.view}', got ${typeof viewVal}`);
                        }
                        expected = viewVal;
                    }
                    else {
                        if (!isPlainObject(viewVal) || typeof viewVal[cmd.guard.field] !== 'boolean') {
                            throw new Error(`[machine verify] Command '${cmd.name}' guard 'when ${cmd.guard.view}.${cmd.guard.field}' in '${spec.name}' expected boolean field '${cmd.guard.field}' on view '${cmd.guard.view}'`);
                        }
                        expected = viewVal[cmd.guard.field];
                    }
                }
                const res = rt.canAccept(cmd.name);
                if (res !== expected) {
                    throw new Error(`[machine verify] Command '${cmd.name}' in '${spec.name}' returned canAccept()=${String(res)}, expected ${String(expected)}`);
                }
            }
        };
        checkViews();
        checkCommands();
        for (let i = 1; i < rounds; i++) {
            const advancedViews = new Set();
            const prevNotified = new Map(viewNotified);
            for (const st of stubs) {
                for (const key of st.advance())
                    advancedViews.add(key);
            }
            if (advancedViews.size === 0)
                break;
            // Assert live cross-context invalidation fired for every view reading an advanced upstream view
            for (const v of spec.views) {
                if (v.hasParams)
                    continue;
                const readsAdvanced = v.reads.some((r) => r.kind === 'cross' && advancedViews.has(`${r.context}/${r.view}`));
                if (readsAdvanced && (viewNotified.get(v.name) ?? 0) <= (prevNotified.get(v.name) ?? 0)) {
                    throw new Error(`[machine verify] View '${v.name}' in stateless context '${spec.name}' did not receive invalidation notification when upstream dependency updated`);
                }
            }
            checkViews();
            checkCommands();
        }
        for (const u of unsubs)
            u();
        rt.dispose();
        // After dispose, every command must report canAccept === false
        for (const cmd of commandEntries) {
            if (rt.canAccept(cmd.name) !== false) {
                throw new Error(`[machine verify] Disposed stateless context '${spec.name}' still accepted command '${cmd.name}'`);
            }
        }
    }
    finally {
        for (const u of unsubs)
            u();
        rt.dispose();
        for (const s of stubs)
            s.dispose();
        if (ownsGroup)
            group.dispose();
    }
    return {
        context: spec.name,
        steps: rounds,
        seed,
        visitedStates: [],
        propertyChecks: {},
        propertyMutationCatches: {},
    };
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
 * For stateless projection/command contexts (`spec.machines.length === 0`), verifies pure view
 * determinism, memoized referential stability, and command `canAccept` contracts with zero fake-state chaos.
 */
export async function autoVerifyContext(spec, pure, opts = {}) {
    if (spec.machines.length === 0) {
        return verifyStatelessContext(spec, pure, opts);
    }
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
        commands: opts.commands,
        group: opts.group,
        crossViews: opts.crossViews,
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

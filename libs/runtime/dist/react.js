//! Thin React 19 hooks for `.machine` contexts (zero hidden state, memoized selective views).
const NOOP_SUBSCRIBE = () => () => { };
const EMPTY_INSPECTION = Object.freeze({});
function isPlainRecord(v) {
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}
function shallowEqualSelected(a, b) {
    if (Object.is(a, b))
        return true;
    if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null)
        return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
            return false;
        for (let i = 0; i < a.length; i += 1) {
            if (!Object.is(a[i], b[i]))
                return false;
        }
        return true;
    }
    if (!isPlainRecord(a) || !isPlainRecord(b))
        return false;
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length)
        return false;
    for (let i = 0; i < ka.length; i += 1) {
        const k = ka[i];
        if (!Object.prototype.hasOwnProperty.call(b, k) ||
            !Object.is(a[k], b[k])) {
            return false;
        }
    }
    return true;
}
/**
 * Creates strongly-typed `useMachineView`, `useMachineSnapshot`, and `useMachineInspector`
 * bound to your app's `React.useSyncExternalStore`
 * (zero hard React import in the core runtime; no silent missing-context fallbacks).
 */
export function createMachineReactHooks(useSyncExternalStore, opts) {
    const useRefHook = opts?.useRef;
    const viewSubCache = new WeakMap();
    function getStableViewSubscribe(ctx, viewName) {
        const subView = ctx.subscribeView;
        if (!subView)
            return ctx.subscribe;
        let map = viewSubCache.get(ctx);
        if (!map) {
            map = new Map();
            viewSubCache.set(ctx, map);
        }
        let fn = map.get(viewName);
        if (!fn) {
            fn = (listener) => subView(viewName, listener);
            map.set(viewName, fn);
        }
        return fn;
    }
    function useMachineView(ctx, viewName, selector) {
        const getView = ctx.views[viewName];
        const subscribe = getStableViewSubscribe(ctx, viewName);
        const cacheRef = useRefHook
            ? useRefHook({
                hasCached: false,
                raw: undefined,
                selector: undefined,
                selected: undefined,
            })
            : {
                current: {
                    hasCached: false,
                    raw: undefined,
                    selector: undefined,
                    selected: undefined,
                },
            };
        const getSelected = selector
            ? () => {
                const raw = getView();
                const cache = cacheRef.current;
                if (cache.hasCached && Object.is(raw, cache.raw) && cache.selector === selector) {
                    return cache.selected;
                }
                const next = selector(raw);
                cache.raw = raw;
                cache.selector = selector;
                if (cache.hasCached && shallowEqualSelected(cache.selected, next)) {
                    return cache.selected;
                }
                cache.selected = next;
                cache.hasCached = true;
                return next;
            }
            : getView;
        return useSyncExternalStore(subscribe, getSelected, getSelected);
    }
    function useMachineSnapshot(ctx) {
        return useSyncExternalStore(ctx.subscribe, ctx.getSnapshot, ctx.getSnapshot);
    }
    function useMachineInspector(group) {
        const getSnap = group ? group.inspect : () => EMPTY_INSPECTION;
        return useSyncExternalStore(group ? group.subscribe : NOOP_SUBSCRIBE, getSnap, getSnap);
    }
    return {
        useMachineView,
        useMachineSnapshot,
        useMachineInspector,
    };
}

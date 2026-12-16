//! Thin React 19 hooks for `.machine` contexts (zero hidden state, memoized selective views).

import type { ContextInspection, MachineGroup } from './index.ts';

export interface SubscribableContext<
  TSnapshot = unknown,
  TViews extends object = object,
> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly subscribeView?: (viewName: keyof TViews & string, listener: () => void) => () => void;
  readonly getSnapshot: () => TSnapshot;
  readonly views: TViews;
}

export type ViewReturn<TViews extends object, TKey extends keyof TViews> =
  TViews[TKey] extends () => infer R ? R : never;

export type UseSyncExternalStoreFn = <T>(
  subscribe: (onStoreChange: () => void) => () => void,
  getSnapshot: () => T,
  getServerSnapshot?: () => T,
) => T;

export type UseRefFn = <T>(initialValue: T) => { current: T };

export interface MachineReactHooksOptions {
  /** Optional `React.useRef` enabling cross-render selector snapshot caching with shallow equality. */
  readonly useRef?: UseRefFn;
}

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_INSPECTION: Record<string, ContextInspection> = Object.freeze({});

function isPlainRecord(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function shallowEqualSelected(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  if (!isPlainRecord(a) || !isPlainRecord(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i += 1) {
    const k = ka[i]!;
    if (
      !Object.prototype.hasOwnProperty.call(b, k) ||
      !Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
    ) {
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
export function createMachineReactHooks(
  useSyncExternalStore: UseSyncExternalStoreFn,
  opts?: MachineReactHooksOptions,
) {
  const useRefHook = opts?.useRef;
  const viewSubCache = new WeakMap<object, Map<string, (listener: () => void) => () => void>>();

  function getStableViewSubscribe<TViews extends object>(
    ctx: SubscribableContext<unknown, TViews>,
    viewName: keyof TViews & string,
  ): (listener: () => void) => () => void {
    const subView = ctx.subscribeView;
    if (!subView) return ctx.subscribe;
    let map = viewSubCache.get(ctx);
    if (!map) {
      map = new Map();
      viewSubCache.set(ctx, map);
    }
    let fn = map.get(viewName);
    if (!fn) {
      fn = (listener: () => void) => subView(viewName, listener);
      map.set(viewName, fn);
    }
    return fn;
  }

  function useMachineView<
    TViews extends object,
    TKey extends keyof TViews & string,
  >(
    ctx: SubscribableContext<unknown, TViews>,
    viewName: TKey,
  ): ViewReturn<TViews, TKey>;
  function useMachineView<
    TViews extends object,
    TKey extends keyof TViews & string,
    TSelected,
  >(
    ctx: SubscribableContext<unknown, TViews>,
    viewName: TKey,
    selector: (view: ViewReturn<TViews, TKey>) => TSelected,
  ): TSelected;
  function useMachineView<
    TViews extends object,
    TKey extends keyof TViews & string,
    TSelected = ViewReturn<TViews, TKey>,
  >(
    ctx: SubscribableContext<unknown, TViews>,
    viewName: TKey,
    selector?: (view: ViewReturn<TViews, TKey>) => TSelected,
  ): TSelected {
    const getView = ctx.views[viewName] as () => ViewReturn<TViews, TKey>;
    const subscribe = getStableViewSubscribe(ctx, viewName);
    const cacheRef = useRefHook
      ? useRefHook<{
          hasCached: boolean;
          raw: ViewReturn<TViews, TKey> | undefined;
          selector: ((view: ViewReturn<TViews, TKey>) => TSelected) | undefined;
          selected: TSelected;
        }>({
          hasCached: false,
          raw: undefined,
          selector: undefined,
          selected: undefined as TSelected,
        })
      : {
          current: {
            hasCached: false,
            raw: undefined as ViewReturn<TViews, TKey> | undefined,
            selector: undefined as ((view: ViewReturn<TViews, TKey>) => TSelected) | undefined,
            selected: undefined as TSelected,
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
      : (getView as () => TSelected);
    return useSyncExternalStore(subscribe, getSelected, getSelected);
  }

  function useMachineSnapshot<TSnapshot>(
    ctx: {
      readonly subscribe: (listener: () => void) => () => void;
      readonly getSnapshot: () => TSnapshot;
    },
  ): TSnapshot {
    return useSyncExternalStore(ctx.subscribe, ctx.getSnapshot, ctx.getSnapshot);
  }

  function useMachineInspector(
    group: MachineGroup | null | undefined,
  ): Record<string, ContextInspection> {
    const getSnap = group ? group.inspect : () => EMPTY_INSPECTION;
    return useSyncExternalStore(group ? group.subscribe : NOOP_SUBSCRIBE, getSnap, getSnap);
  }

  return {
    useMachineView,
    useMachineSnapshot,
    useMachineInspector,
  };
}

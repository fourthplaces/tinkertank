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

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_INSPECTION: Record<string, ContextInspection> = Object.freeze({});

/**
 * Creates strongly-typed `useMachineView`, `useMachineSnapshot`, and `useMachineInspector`
 * bound to your app's `React.useSyncExternalStore`
 * (zero hard React import in the core runtime; no silent missing-context fallbacks).
 */
export function createMachineReactHooks(useSyncExternalStore: UseSyncExternalStoreFn) {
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
    let hasCached = false;
    let cachedRaw: ViewReturn<TViews, TKey> | undefined;
    let cachedSelected!: TSelected;
    const getSelected = selector
      ? () => {
          const raw = getView();
          if (hasCached && Object.is(raw, cachedRaw)) {
            return cachedSelected;
          }
          cachedRaw = raw;
          cachedSelected = selector(raw);
          hasCached = true;
          return cachedSelected;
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

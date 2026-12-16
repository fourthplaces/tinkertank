//! Thin 1-line React 19 hooks for `.machine` contexts (zero hidden state, memoized snapshots).

import type { ContextInspection, MachineGroup } from './index';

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
 * Creates strongly-typed `useMachineView`, `useOptionalMachineView`, `useMachineSnapshot`,
 * `useMachineInspector`, and `bindContextHooks` bound to your app's `React.useSyncExternalStore`
 * (zero hard React import in the core runtime).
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
  ): ViewReturn<TViews, TKey> {
    const getView = ctx.views[viewName] as () => ViewReturn<TViews, TKey>;
    const subscribe = getStableViewSubscribe(ctx, viewName);
    return useSyncExternalStore(subscribe, getView, getView);
  }

  function useOptionalMachineView<
    TViews extends object,
    TKey extends keyof TViews & string,
  >(
    ctx: SubscribableContext<unknown, TViews> | null | undefined,
    viewName: TKey,
    fallback: ViewReturn<TViews, TKey>,
  ): ViewReturn<TViews, TKey> {
    const getView = ctx
      ? (ctx.views[viewName] as () => ViewReturn<TViews, TKey>)
      : () => fallback;
    const subscribe = ctx ? getStableViewSubscribe(ctx, viewName) : NOOP_SUBSCRIBE;
    return useSyncExternalStore(subscribe, getView, getView);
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

  /**
   * Binds a `.machine` context once into a lightweight `{ useView, useSnapshot, in }` bundle
   * so React apps can wire any new context in 1 line with full TypeScript inference.
   */
  function bindContextHooks<
    TSnapshot,
    TViews extends object,
    TIn extends object,
  >(ctx: SubscribableContext<TSnapshot, TViews> & { readonly in: TIn }) {
    return {
      useView: <TKey extends keyof TViews & string>(viewName: TKey): ViewReturn<TViews, TKey> =>
        useMachineView(ctx, viewName),
      useSnapshot: (): TSnapshot => useMachineSnapshot(ctx),
      in: ctx.in,
    } as const;
  }

  return {
    useMachineView,
    useOptionalMachineView,
    useMachineSnapshot,
    useMachineInspector,
    bindContextHooks,
  };
}

//! Thin 1-line React 19 hooks for `.machine` contexts (zero hidden state, memoized snapshots).

import type { ContextInspection, MachineGroup } from './index';

export interface SubscribableContext<
  TSnapshot = unknown,
  TViews extends Record<string, () => unknown> = Record<string, () => unknown>,
> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => TSnapshot;
  readonly views: TViews;
}

export type UseSyncExternalStoreFn = <T>(
  subscribe: (onStoreChange: () => void) => () => void,
  getSnapshot: () => T,
  getServerSnapshot?: () => T,
) => T;

/**
 * Creates strongly-typed `useMachineView`, `useMachineSnapshot`, and `useMachineInspector`
 * hooks bound to your app's `React.useSyncExternalStore` (zero hard React import in the core runtime).
 */
export function createMachineReactHooks(useSyncExternalStore: UseSyncExternalStoreFn) {
  function useMachineView<
    TViews extends Record<string, () => unknown>,
    TKey extends keyof TViews,
  >(
    ctx: SubscribableContext<unknown, TViews>,
    viewName: TKey,
  ): ReturnType<TViews[TKey]> {
    const getView = ctx.views[viewName] as () => ReturnType<TViews[TKey]>;
    return useSyncExternalStore(ctx.subscribe, getView, getView);
  }

  function useMachineSnapshot<TSnapshot>(
    ctx: SubscribableContext<TSnapshot, Record<string, () => unknown>>,
  ): TSnapshot {
    return useSyncExternalStore(ctx.subscribe, ctx.getSnapshot, ctx.getSnapshot);
  }

  function useMachineInspector(group: MachineGroup): Record<string, ContextInspection> {
    return useSyncExternalStore(group.subscribe, group.inspect, group.inspect);
  }

  return {
    useMachineView,
    useMachineSnapshot,
    useMachineInspector,
  };
}

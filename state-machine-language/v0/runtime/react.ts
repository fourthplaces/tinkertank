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

const NOOP_SUBSCRIBE = () => () => {};
const EMPTY_INSPECTION: Record<string, ContextInspection> = Object.freeze({});

/**
 * Creates strongly-typed `useMachineView`, `useOptionalMachineView`, `useMachineSnapshot`,
 * `useMachineInspector`, and `bindContextHooks` bound to your app's `React.useSyncExternalStore`
 * (zero hard React import in the core runtime).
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

  function useOptionalMachineView<
    TViews extends Record<string, () => unknown>,
    TKey extends keyof TViews,
  >(
    ctx: SubscribableContext<unknown, TViews> | null | undefined,
    viewName: TKey,
    fallback: ReturnType<TViews[TKey]>,
  ): ReturnType<TViews[TKey]> {
    const getView = ctx
      ? (ctx.views[viewName] as () => ReturnType<TViews[TKey]>)
      : () => fallback;
    return useSyncExternalStore(ctx ? ctx.subscribe : NOOP_SUBSCRIBE, getView, getView);
  }

  function useMachineSnapshot<TSnapshot>(
    ctx: SubscribableContext<TSnapshot, Record<string, () => unknown>>,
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
    TViews extends Record<string, () => unknown>,
    TIn extends Record<string, (...args: never[]) => unknown>,
  >(ctx: SubscribableContext<TSnapshot, TViews> & { readonly in: TIn }) {
    return {
      useView: <TKey extends keyof TViews>(viewName: TKey): ReturnType<TViews[TKey]> =>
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

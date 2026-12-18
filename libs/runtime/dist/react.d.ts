import type { ContextInspection, MachineGroup } from './index.ts';
export interface SubscribableContext<TSnapshot = unknown, TViews extends object = object> {
    readonly subscribe: (listener: () => void) => () => void;
    readonly subscribeView?: (viewName: keyof TViews & string, listener: () => void) => () => void;
    readonly getSnapshot: () => TSnapshot;
    readonly views: TViews;
}
export type ViewReturn<TViews extends object, TKey extends keyof TViews> = TViews[TKey] extends () => infer R ? R : never;
export type UseSyncExternalStoreFn = <T>(subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => T, getServerSnapshot?: () => T) => T;
export type UseRefFn = <T>(initialValue: T) => {
    current: T;
};
export interface MachineReactHooksOptions {
    /** Optional `React.useRef` enabling cross-render selector snapshot caching with shallow equality. */
    readonly useRef?: UseRefFn;
}
/**
 * Creates strongly-typed `useMachineView`, `useMachineSnapshot`, and `useMachineInspector`
 * bound to your app's `React.useSyncExternalStore`
 * (zero hard React import in the core runtime; no silent missing-context fallbacks).
 */
export declare function createMachineReactHooks(useSyncExternalStore: UseSyncExternalStoreFn, opts?: MachineReactHooksOptions): {
    useMachineView: {
        <TViews extends object, TKey extends keyof TViews & string>(ctx: SubscribableContext<unknown, TViews>, viewName: TKey): ViewReturn<TViews, TKey>;
        <TViews extends object, TKey extends keyof TViews & string, TSelected>(ctx: SubscribableContext<unknown, TViews>, viewName: TKey, selector: (view: ViewReturn<TViews, TKey>) => TSelected): TSelected;
    };
    useMachineSnapshot: <TSnapshot>(ctx: {
        readonly subscribe: (listener: () => void) => () => void;
        readonly getSnapshot: () => TSnapshot;
    }) => TSnapshot;
    useMachineInspector: (group: MachineGroup | null | undefined) => Record<string, ContextInspection>;
};

# `@fourthplaces/machine-runtime`

Zero-dependency TypeScript runtime for contexts compiled by `machine build --emit ts`.

Split into 3 explicit entrypoints so test harnesses never ship in production bundles:

| Entrypoint | Purpose | Key Exports |
| :--- | :--- | :--- |
| `@fourthplaces/machine-runtime` | Production runtime | `createContextRuntime`, `createMachineGroup`, `realClock` |
| `@fourthplaces/machine-runtime/react` | React 19 `useSyncExternalStore` bindings | `createMachineReactHooks` (`useMachineView`, `useMachineSnapshot`, `useMachineInspector`) |
| `@fourthplaces/machine-runtime/testing` | Deterministic verification & chaos fuzzing | `createFakeClock`, `verifyContext`, `autoVerifyContext` |

See [`state-machine-language/README.md`](../../README.md) for full documentation.

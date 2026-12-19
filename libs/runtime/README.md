# `@fourthplaces/machine-runtime`

Zero-dependency TypeScript runtime for contexts compiled by `machine build --emit ts` — featuring launch-fenced HSM execution, lexical `MachineGroup.createScope()` multi-window isolation, unified `StepOutcome` / `StepMeta` observability, deterministic flight-recorder replay, React 19 `useSyncExternalStore` bindings, and a schema-typed chaos fuzzer.

Split into 3 explicit entrypoints so test harnesses never ship in production bundles:

| Entrypoint | Purpose | Key Exports |
| :--- | :--- | :--- |
| `@fourthplaces/machine-runtime` | Production runtime | `createContextRuntime`, `createMachineGroup` (with `.createScope()`), `realClock`, `StepOutcome`, `StepMeta`, `BusPublicationMeta` |
| `@fourthplaces/machine-runtime/react` | React 19 `useSyncExternalStore` bindings | `createMachineReactHooks` (`useMachineView` with shallow-equal selector caching, `useMachineSnapshot`, `useMachineInspector`) |
| `@fourthplaces/machine-runtime/testing` | Deterministic verification & chaos fuzzing | `createFakeClock`, `verifyContext`, `autoVerifyContext` (supports `group` & `crossViews` stubs + mutation anti-vacuity) |

## Quick Example

```ts
import { createMachineGroup } from '@fourthplaces/machine-runtime';
import { createHubContext } from './gen/hub.gen.ts';
import { createPanelContext } from './gen/panel.gen.ts';

const root = createMachineGroup({ maxTraceEvents: 200 });
const hub = createHubContext({ pure: hubPure, group: root });

// Per-window scope: reads `hub/ui` from root, isolates local contexts & bus facts per window
const win1 = root.createScope({ id: 'win-1' });
const panel1 = createPanelContext({
  pure: panelPure,
  group: win1,
  onEvent(ev, _snap, meta) {
    // meta.outcome: 'accepted_transition' | 'accepted_stay' | 'accepted_effect_only' | 'rejected_illegal' | 'ignored_stale'
    console.log(ev.type, meta.outcome, meta.commitRevision);
  },
});

const trace = root.exportTrace(); // deterministic multi-window repro ('hub', 'win-1/panel')
win1.dispose();                   // tears down only Window 1 cleanly
```

See [`docs/GUIDE.md`](../../docs/GUIDE.md) and [`docs/GRAMMAR.md`](../../docs/GRAMMAR.md) for full documentation.

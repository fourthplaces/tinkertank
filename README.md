# Tinker Tank (`.machine`)

**Compiled, zero-dependency blueprints for the hardest part of modern software: state, timing, async cancellation, scoped multi-window isolation, typed projections, and deterministic verification.**

> Leaf algorithms are easy — both for humans and for LLMs. What quietly rots every interactive app and local daemon is **lifecycle coordination**: stale async responses overwriting newer state, leaked timers and streams across transitions, hidden `useEffect` / module globals, cross-window state bleed, and state logic that drifts out of sync across TypeScript and Rust.
>
> Tinker Tank compiles a tiny, expression-free `.machine` spec into **zero-`any` TypeScript** and **`#![forbid(unsafe_code)]` Rust** — making whole classes of coordination bugs unrepresentable by construction.

---

## Why Tinker Tank

- **One behavioral contract across TypeScript and Rust/WASM:** Identical hierarchical transitions, scoped timers, effect launch-fencing, observable `StepOutcome` (`accepted_transition`, `accepted_stay`, `accepted_effect_only`, `rejected_illegal`, `ignored_stale`), monotonic `stateEpoch` & `commitRevision`, atomic pre-commit property rollback, and `machine.manifest.v1` contracts.
- **Zero external compiler or runtime dependencies:** `Cargo.toml` `[dependencies]` is completely empty — the compiler builds from source in seconds, and `@fourthplaces/machine-runtime` ships compiled ESM + `.d.ts` with zero dependencies.
- **First-class multi-window & multi-pane scoping (`MachineGroup.createScope()`):** Share singleton kernel contexts (`hub`, `workspaceFiles`) at the root while isolating per-window contexts (`zenDiff`, `zenShape`, `zenChat`) in lexical child scopes — child `reads` shadow parent cleanly, child `pub fact`s never bleed across sibling windows, `batch()` stays atomic across parent + child, and multi-window `exportTrace()` / `replayTrace()` replays deterministically to the exact window.
- **Declarative `set` + declarative `when` guards + stateless routers:** Express routine updates (`set { query: ev.value }`), live view preconditions (`on confirm when ui.canConfirm -> submitting`), and 0-machine command/projection contexts right in the spec — keeping `canAccept(event)` live for UI buttons without manual snapshot mirroring, while heavy algorithms stay in pure `*.pure.ts` / `*.pure.rs` kernels enforced by a closed-world AST guard.
- **Typed `Record<K, V>` & windowed `pub view`s:** Split hot views (`draft`) from parameterized windowed views (`treeWindow(offset: u64, limit: u64)`) so UIs subscribe O(1) per view and never copy 10,000 rows on every keystroke.
- **Machine-checked proofs, not hope:** Schema-typed chaos fuzzing with mutation-kill anti-vacuity checks and `crossViews` stubbing in TypeScript (`autoVerifyContext`), plus bounded exhaustive **`bfs_verify(...)`** model checking in Rust that returns the shortest counterexample trace.

---

## Examples

### 1. Hierarchical States, Scoped Timers, Declarative `set` & `when` Guards, and Windowed Views

```text
types shared {
  enum NodeKind { folder, node }
  struct TreeRow { id: string, kind: NodeKind, label: string, depth: u64 }
  struct TreeWindow { total: u64, rows: TreeRow[] }
}
```

```text
context designer (layer: domain, reaches: [host]) {
  struct DraftView { query: string, saving: bool, canCommit: bool }

  in filterChanged(value: string)
  in renameStarted(id: string)
  in renameDraftChanged(value: string)
  in renameCommitted
  in dismissed

  pub fact renamed(id: string, value: string)

  machine flow {
    data {
      query: string = ""
      draft: string = ""
      notesById: Record<string, string> = {}
    }

    states initial idle {
      idle {
        on filterChanged -> stay set { query: ev.value }
        on renameStarted -> renaming set { draft: "" }
      }

      renaming(id: string) {
        after 30s                                  -> idle // auto-cancelled on exit
        on renameDraftChanged                      set { draft: ev.value }
        on dismissed                               -> idle
        on renameCommitted when draft.canCommit    -> saving
      }

      saving(id: string) {
        on persistRename.ok   -> idle emit pub renamed(id, value)
        on persistRename.fail -> idle
      }
    }

    property "dismissed always returns to idle"
  }

  // Hot view (keystroke-fast) separated from parameterized windowed tree projection
  pub view draft: DraftView reads flow
  pub view treeWindow(offset: u64, limit: u64): TreeWindow reads flow

  effect persistRename (in: saving, concurrency: leading, deadline: 10s, uses: [host]) {
    on enter saving
    ok   (id: string, value: string)
    fail (message: string)
  }
}
```

Notice what is **gone**: zero `useEffect`, zero `AbortController` boilerplate, zero `clearTimeout`, zero `isSaving` boolean soup, and `rt.canAccept('renameCommitted')` automatically evaluates `draft.canCommit` dynamically.

### 2. Multi-Window Isolation with `MachineGroup.createScope()` & Deterministic Replay

Share domain singletons at the root while giving every window or pane its own isolated scope — with shared atomic `batch()`, scoped `bus` routing, and 1-click multi-window flight-recorder replay:

```ts
import { createMachineGroup } from '@fourthplaces/machine-runtime';
import { createHubContext } from './gen/hub.gen.ts';
import { createZenDiffContext } from './gen/zenDiff.gen.ts';

// Root group owns shared singletons, shared clock, atomic batch(), and 200-event flight recorder
const root = createMachineGroup({ maxTraceEvents: 200 });
const hub = createHubContext({ pure: hubPure, group: root });

// Each window gets a lexical child scope:
// - `reads hub/ui` resolves upward to root; `reads shell/ui` stays strictly inside that window
// - root `pub fact`s flow down to all windows; window `pub fact`s never bleed across sibling windows
const win1 = root.createScope({ id: 'win-1' });
const win2 = root.createScope({ id: 'win-2' });

const diff1 = createZenDiffContext({
  pure: zenDiffPure,
  group: win1,
  onEvent(ev, _snapshot, meta) {
    // Same observable StepOutcome contract as Rust:
    // 'accepted_transition' | 'accepted_stay' | 'accepted_effect_only' | 'rejected_illegal' | 'ignored_stale'
    if (meta.outcome === 'accepted_transition') {
      console.log(`${ev.type} -> rev ${meta.commitRevision}, dirty:`, meta.dirtyViews);
    }
  },
});
const diff2 = createZenDiffContext({ pure: zenDiffPure, group: win2 });

// Atomic cross-scope batch: root + window subscribers flush ONCE after cascades settle
root.batch(() => {
  hub.in.branchUpdated({ branch: 'main' });
  diff1.in.messageChanged({ value: 'fix: tighten scope teardown' });
});

// Deterministic multi-window flight-recorder repro (keys: 'hub', 'win-1/zenDiff', 'win-2/zenDiff')
const trace = root.exportTrace();

// Closing Window 1 tears down only Window 1; Window 2 and `hub` stay completely untouched
win1.dispose();
```

### 3. Stateless Projection & Command Contexts (Zero Fake `ready` States)

For pure UI command routers or read-only multi-context projections, declare a 0-machine context with declarative `when` preconditions:

```text
context zenActions (layer: domain, allow: [hub, zenDiff]) {
  pub view eligibility: bool reads hub/ui, zenDiff/ui

  command refreshDiff
  command commitDiff when eligibility
}
```

### 4. Inspect, Verify, Diff-Ratchet, and Chaos-Fuzz

```bash
# Render a deterministic Samek Linear Statechart (zero 2D layout coords to maintain)
machine view examples/airail.machine

# Export machine.manifest.v1 JSON resolving shared types.machine (auto-discovers *.machine via --dir)
machine inspect --json --out ./manifests --dir ./machines

# Fail-closed behavioral PR review card
# (flags deleted `property` laws, removed `when` guards, widened `reaches`/`allow`/`effect`/`resource`, or relaxed deadlines)
machine diff machines/chat.machine --git-base origin/main --summary

# Closed-world static + TS purity verification (bans any, as, fetch, Date.now, timers, globals in *.pure.ts)
machine check --dir examples/gen \
  examples/workspace.machine examples/hub.machine examples/airail.machine \
  examples/agentRuns.machine examples/canvasTool.machine examples/dropdown.machine
```

Verify stateful or cross-context machines in TypeScript with zero boilerplate:

```ts
import { autoVerifyContext } from '@fourthplaces/machine-runtime/testing';
import { ZenDiffSpec } from './gen/zenDiff.gen.ts';
import { zenDiffPure } from './gen/zenDiff.pure.ts';

await autoVerifyContext(ZenDiffSpec, zenDiffPure, {
  steps: 1000,
  seed: 42,
  crossViews: {
    'diffs/ui': [
      { ready: false, nodeId: 'n1' },
      { ready: true, nodeId: 'n1' },
    ],
  },
  requiredStates: ['flow.browsing', 'flow.confirming'],
});
```

---

## Six Bug Classes Eliminated by Construction

| Bug class | How `.machine` prevents it |
| :--- | :--- |
| **Stale async responses** | Every `effect` is scoped to a state (`in: saving`), launch-fenced with a monotonic token, and aborted automatically on state exit — with explicit `latest`, `leading`, `leading_by`, `queue_by`, and `deadline` policies. |
| **Leaked timers & streams** | `after` timers and keyed `resource` subscriptions live strictly inside their owning state; leaving the state cancels timers and runs cleanup synchronously. |
| **Multi-window state & event bleed** | `MachineGroup.createScope()` isolates per-window `reads`, `pub fact`s, and `dispose()` while preserving root singleton access, shared FIFO cycle guards, and atomic `batch()`. |
| **Hidden state & side-effect sprawl** | `machine check --dir` enforces a closed-world directory (`*.gen.ts`, `*.pure.ts`, `*.io.ts`) and statically bans `any`, `as`, `fetch`, `Date.now`, `Math.random`, timers, DOM/Node globals, and mutable module globals in `*.pure.ts`. |
| **Rejected-event domain corruption** | Both TS and Rust expose live `canAccept(event)` (including `when` guards), exact `StepOutcome`, monotonic `stateEpoch` / `commitRevision`, and atomic pre-commit property rollback with zero leaked bus publications. |
| **Tautological / flaky tests** | `autoVerifyContext` chaos-fuzzes transitions (including `crossViews` flips) and rejects vacuous `() => true` properties via schema-typed mutation; Rust targets also emit bounded exhaustive `bfs_verify(...)`. |

---

## What Tinker Tank Is — and Is Not

| Tinker Tank **IS** | Tinker Tank **IS NOT** |
| :--- | :--- |
| A compiled, expression-free blueprint for **behavioral connective tissue** (hierarchical states, timers, async scopes, resources, `when` guards, typed views, invariants) | A general-purpose programming or query language (no `if`, loops, lambdas, or SQL joins inside `.machine` — heavy domain math stays in plain pure Rust / TS) |
| A **single source of state authority** compiling to both TypeScript and `#![forbid(unsafe_code)]` Rust with deterministic multi-window replay & model checking | A UI framework, DOM library, or styling system (visuals & interaction primitives live in Paperclip / Dotwork) |
| A clean **manifest producer (`machine.manifest.v1`)** consumed by [Air Rail](../airail) for cross-layer wiring and verification | A distributed workflow orchestrator, ORM, HTTP server, or OS security sandbox (boundaries live in [Air Rail](../airail); runtime sandboxing lives in [Airlock](../airlock)) |

---

## Battle-Tested in Production

- **Zero external Rust dependencies** in the `machine` compiler; **zero JS dependencies** in `@fourthplaces/machine-runtime`.
- **45+ live production contexts** across real codebases:
  - **Mothership** (desktop + headless kernel + Rust daemon): **30+ contexts** (FE + zero-I/O Rust BE), 0% legacy reducers, 0% Immer, 140,000+ chaos-fuzz steps green.
  - **Dotwork** (design studio + desktop): **16 contexts** (12 Studio + 4 Desktop), 0% legacy reducers, 0% legacy event buses.

---

## 30-Second Quick Start

Requires **Rust** (stable) and **Node.js 22+**.

```bash
# 1. Run all 37 Rust compiler, static-guard, inspect, diff, and Rust-emitter conformance tests
RUSTC_WRAPPER='' cargo test

# 2. Build the `machine` CLI binary
RUSTC_WRAPPER='' cargo build --release

# 3. Run all 35 TypeScript runtime, scoped-group, flight-recorder, chaos-fuzzer, and conformance tests
node --test libs/runtime/tests/*.test.ts
```

Install the compiled runtime directly from Git in any Node/TypeScript project:

```json
{
  "dependencies": {
    "@fourthplaces/machine-runtime": "github:fourthplaces/tinkertank"
  }
}
```

---

## Repository Map

- **[`libs/compiler/`](./libs/compiler/)** — Zero-dependency Rust `machine` compiler (`src/lib.rs`), CLI (`src/main.rs`), manifest inspector (`src/inspect.rs`), semantic diff ratchet (`src/diff.rs`), TS/Rust emitters (`src/emit/`), closed-world `ts_guard`, and integration tests (`tests/`)
- **[`libs/runtime/`](./libs/runtime/)** — `@fourthplaces/machine-runtime` zero-dependency TypeScript runtime (`index.ts`), React 19 hooks (`react.ts`), deterministic chaos-fuzzer (`testing.ts`), compiled ESM + `.d.ts` (`dist/`), and test suite (`tests/`)
- **[`examples/`](./examples/)** — Verified `.machine` example contexts and closed-world `examples/gen/` harnesses
- **[`docs/`](./docs/)** — [`GUIDE.md`](./docs/GUIDE.md), [`GRAMMAR.md`](./docs/GRAMMAR.md), [`EXAMPLES.md`](./docs/EXAMPLES.md), [`LANDSCAPE.md`](./docs/LANDSCAPE.md), [`VISION.md`](./docs/VISION.md)

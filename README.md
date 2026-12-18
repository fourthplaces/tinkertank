# Tinker Tank (`.machine`)

**Compiled, zero-dependency blueprints for the hardest part of modern software: state, timing, async cancellation, typed projections, and deterministic verification.**

> Leaf algorithms are easy — both for humans and for LLMs. What quietly rots every interactive app and local daemon is **lifecycle coordination**: stale async responses overwriting newer state, leaked timers and streams across transitions, hidden `useEffect` / module globals, and state logic that drifts out of sync across TypeScript and Rust.
>
> Tinker Tank compiles a tiny, expression-free `.machine` spec into **zero-`any` TypeScript** and **`#![forbid(unsafe_code)]` Rust** — making whole classes of coordination bugs unrepresentable by construction.

---

## Why Tinker Tank (The Selling Point)

- **Write the statechart once, run identically in TypeScript or Rust/WASM:** Same transitions, same timers, same effect cancellation, same `canAccept(event)` and monotonic `stateEpoch`, and the same `machine.manifest.v1` contract.
- **Zero external compiler dependencies:** `Cargo.toml` `[dependencies]` is empty — builds from source in seconds.
- **Declarative common mutations (`set`), pure kernels for everything heavy:** Handle routine field updates right inside transitions (`on filterChanged -> stay set { query: ev.query }`) and keep heavy algorithms (AST diffing, search, layout math) in strictly pure, side-effect-free `*.pure.ts` / `*.pure.rs` kernels enforced by a closed-world AST guard.
- **Windowed & multi-view projections (`pub view`):** Split hot views (`draft`) from heavy views (`treeWindow(offset: u64, limit: u64)`) so UIs subscribe per view and never copy 10,000 rows on every keystroke.
- **Machine-checked proofs, not hope:** Chaos-fuzzing with mutation-kill anti-vacuity checks in TypeScript (`autoVerifyContext`), plus bounded exhaustive **`bfs_verify(...)`** model checking in Rust that returns the shortest counterexample trace.

---

## Examples

### 1. Hierarchical States, Scoped Timers, Declarative `set`, and Windowed Views

```text
types shared {
  enum NodeKind { folder, node }
  struct TreeRow { id: string, kind: NodeKind, label: string, depth: u64 }
  struct TreeWindow { total: u64, rows: TreeRow[] }
}
```

```text
context designer (layer: domain, reaches: [host]) {
  struct DraftView { query: string, saving: bool }

  in filterChanged(value: string)
  in renameStarted(id: string)
  in renameCommitted(value: string)
  in dismissed

  pub fact renamed(id: string, value: string)

  machine flow {
    data { query: string = "", selectedId: string = "" }

    states initial idle {
      idle {
        on filterChanged -> stay set { query: ev.value }
        on renameStarted -> renaming
      }

      renaming(id: string) {
        after 30s          -> idle    // auto-cancelled the instant you leave `renaming`
        on dismissed       -> idle
        on renameCommitted -> saving
      }

      saving {
        on persistRename.ok   -> idle emit pub renamed(id, value)
        on persistRename.fail -> idle
      }
    }

    property "dismissed always returns to idle"
  }

  // Hot view (updates on every keystroke) separated from windowed tree projection
  pub view draft: DraftView reads flow
  pub view treeWindow(offset: u64, limit: u64): TreeWindow reads flow

  effect persistRename (in: saving, concurrency: leading, uses: [host]) {
    on enter saving
    ok   (id: string, value: string)
    fail (message: string)
  }
}
```

### 2. Inspect, Verify, and Emit Manifests

```bash
# Render a deterministic Samek Linear Statechart (zero 2D layout coords to maintain)
machine view examples/airail.machine

# Export machine.manifest.v1 JSON resolving shared types.machine (auto-discovers all *.machine via --dir!)
machine inspect --json --out ./manifests --dir ./machines

# Fail-closed behavioral PR review card (blocks deleted `property` laws, new `reaches`/`allow`/`effect`/`resource`, or relaxed deadlines)
machine diff machines/chat.machine --git-base origin/main --summary

# Closed-world static + TS purity verification (bans any, as, fetch, Date.now, timers, globals in *.pure.ts)
machine check --dir examples/gen \
  examples/workspace.machine examples/hub.machine examples/airail.machine \
  examples/agentRuns.machine examples/canvasTool.machine examples/dropdown.machine
```

---

## Five Bug Classes Eliminated by Construction

| Bug class | How `.machine` prevents it |
| :--- | :--- |
| **Stale async responses** | Every `effect` is scoped to a state (`in: saving`), launch-fenced with a monotonic token, and aborted automatically on state exit — with explicit `latest`, `leading`, `leading_by`, and `queue_by` policies. |
| **Leaked timers & streams** | `after` timers and keyed `resource` subscriptions live strictly inside their owning state; leaving the state cancels timers and runs cleanup synchronously. |
| **Hidden state & side-effect sprawl** | `machine check --dir` enforces a closed-world directory (`*.gen.ts`, `*.pure.ts`, `*.io.ts`) and statically bans `any`, `as`, `fetch`, `Date.now`, `Math.random`, timers, DOM/Node globals, and mutable module globals in `*.pure.ts`. |
| **Rejected-event domain corruption** | Generated TS & Rust handles expose `canAccept(event)` and monotonic `stateEpoch`; domain mutations execute only inside accepted transitions. |
| **Tautological / flaky tests** | `autoVerifyContext` chaos-fuzzes transitions and rejects vacuous `() => true` properties via mutation; Rust targets also emit bounded exhaustive `bfs_verify(...)`. |

---

## What Tinker Tank Is — and Is Not

| Tinker Tank **IS** | Tinker Tank **IS NOT** |
| :--- | :--- |
| A compiled, expression-free blueprint for **behavioral connective tissue** (hierarchical states, timers, async scopes, resources, typed views, invariants) | A general-purpose programming or query language (no `if`, loops, lambdas, or SQL joins inside `.machine` — heavy domain math stays in plain pure Rust / TS) |
| A **single source of state authority** that compiles to both TypeScript and `#![forbid(unsafe_code)]` Rust with deterministic replay & model checking | A UI framework, DOM library, or styling system (appearance & interaction primitives live in Paperclip / Dotwork) |
| A clean **manifest producer (`machine.manifest.v1`)** consumed by Air Rail for cross-layer wiring and verification | A distributed workflow orchestrator, ORM, HTTP server, or OS security sandbox (boundaries live in Air Rail; runtime sandboxing lives in Airlock) |

---

## Battle-Tested in Production

- **Zero external Rust dependencies** in the `machine` compiler.
- **45+ live production contexts** across real codebases:
  - **Mothership** (desktop + headless kernel + Rust daemon): **30 contexts** (20 FE + 10 zero-I/O Rust BE), 0% legacy reducers, 0% Immer, 140,000+ chaos-fuzz steps green.
  - **Dotwork** (design studio + desktop): **16 contexts** (12 Studio + 4 Desktop), 0% legacy reducers, 0% legacy event buses.

---

## 30-Second Quick Start

Requires **Rust** (stable) and **Node.js 22+**.

```bash
# 1. Run all 28 Rust compiler, static-guard, inspect, diff, and emitter tests
RUSTC_WRAPPER='' cargo test

# 2. Build the `machine` CLI binary
RUSTC_WRAPPER='' cargo build --release

# 3. Run all 26 TypeScript runtime, flight-recorder, chaos-fuzzer, and regression tests
node --test libs/runtime/tests/*.test.ts
```

---

## Repository Map

- **[`libs/compiler/`](./libs/compiler/)** — Zero-dependency Rust `machine` compiler (`src/lib.rs`), CLI (`src/main.rs`), manifest inspector (`src/inspect.rs`), TS/Rust emitters (`src/emit/`), closed-world `ts_guard`, and integration tests (`tests/`)
- **[`libs/runtime/`](./libs/runtime/)** — `@fourthplaces/machine-runtime` zero-dependency TypeScript runtime (`index.ts`), React 19 hooks (`react.ts`), deterministic chaos-fuzzer (`testing.ts`), and test suite (`tests/`)
- **[`examples/`](./examples/)** — Verified `.machine` example contexts and closed-world `examples/gen/` harnesses
- **[`docs/`](./docs/)** — [`GUIDE.md`](./docs/GUIDE.md), [`GRAMMAR.md`](./docs/GRAMMAR.md), [`EXAMPLES.md`](./docs/EXAMPLES.md), [`LANDSCAPE.md`](./docs/LANDSCAPE.md), [`VISION.md`](./docs/VISION.md)

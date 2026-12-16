# `.machine` v0.2 — Compiled Statechart Kernel (TS + Rust)

> **What problem does this solve?**
> In interactive apps and local daemons, the hardest bugs aren't leaf algorithms — they're **lifecycle coordination**: stale async responses overwriting newer views, leaked timers/subscriptions across transitions, hidden `useEffect`/module state, and scattered orchestration rules that AI agents drift out of sync.
>
> `.machine` lifts that coordination layer into a tiny, expression-free, compiler-checked map that compiles to **zero-`any` TypeScript** and **`#![forbid(unsafe_code)]` Rust**, while keeping real domain logic in pure `*.pure.*` / `kernels` and real I/O in thin `*.io.*` ports.

### What It Is — and What It Is Not

| `.machine` **IS** | `.machine` **IS NOT** |
| :--- | :--- |
| A small, expression-free map of **states, transitions, timers, scoped async effects, keyed resources, memoized views, and invariants** | A general-purpose programming language (no `if`, loops, or arithmetic inside `.machine`) |
| A **compiler-enforced purity & capability wall** (`ts_guard`, `reaches`, `allow` DAG) | A database/ORM, HTTP router, UI framework, or distributed workflow engine |
| **Connective tissue** that fences lifetimes around clean native organs (`*.pure.*`, `kernels`, `*.io.*`) | A replacement for Rust/TS leaf math, rendering, or persistence |

Proven across **42+ live production contexts** (**27 in Mothership**: 17 FE + 10 Rust BE with 0% `@fourthplaces/machine` & 0% `immer`; **15 in Dotwork**: Studio + Desktop).

---

## Architecture (The 3–4 Files of a Context)

```text
machines/airail.machine          ← 1. The Map (human + LLM readable; compiled by `machine build`)
src/machines/airail.gen.ts       ← 2. Generated types, RuntimeSpec, factories (never hand-edited)
src/machines/airail.pure.ts      ← 3. Closed-world pure logic (ts_guard bans I/O, timers, any, globals)
src/machines/airail.io.ts        ← 4. Thin I/O adapter (ONLY exists if context has effects/resources)
```

Pure contexts (zero `effect`s and zero `resource`s) emit **zero** `IoContract`, `defineXIo`, or `Ports` surface.

---

## Core Primitives

1. **`workspace` + `types`:** Acyclic layer DAG (`layers [core, domain, ui]`) + shared `struct`s, `enum`s, and readonly organ `value type Foo from "..."` imports.
2. **`context` + `machine`:** Bounded capability scope (`allow`, `reaches`, `kernels`) holding 1..N orthogonal HSMs (`machine`, `machine (each k: T)`, `ephemeral machine (each k: T)`), `data` defaults + `initialData` hydration, root/parent transition inheritance, scoped `after` timers (fixed & dynamic), expression-free `set { ... }` (on transitions, `-> stay set`, and `on_enter set`), and `property "..."` invariants.
3. **`view` / `pub view`:** Memoized local, compound, or acyclic cross-context (`lowerCtx/pubView`) read projections driving O(1) selective React re-renders (`useMachineView`).
4. **`effect`:** Scoped, launch-fenced, auto-aborted async I/O (`latest`, `leading`, `leading_by(k)`, `queue_by(k)`).
5. **`resource`:** Scoped long-lived subscriptions/streams (`each: view.<name>`) reconciled by key diff with guaranteed cleanup and open-vs-abort race safety.

---

## Runtime Package (`@fourthplaces/machine-runtime`)

Located in [`v0/runtime/`](v0/runtime/) and cleanly split into 3 entrypoints so test harnesses never ship in production bundles:

- **`@fourthplaces/machine-runtime` (`index.ts`):** Lean production runtime — `createContextRuntime`, `createMachineGroup` (owns shared FIFO bus, clock, atomic `batch()`, cross-context `reads`, `inspect()`, 200-event flight recorder `exportTrace()`/`replayTrace()`, reverse-order `dispose()`), `realClock`.
- **`@fourthplaces/machine-runtime/react` (`react.ts`):** Thin React 19 `useSyncExternalStore` hooks — `createMachineReactHooks` (`useMachineView`, `useMachineSnapshot`, `useMachineInspector`).
- **`@fourthplaces/machine-runtime/testing` (`testing.ts`):** Deterministic test harness — `createFakeClock`, `verifyContext`, `autoVerifyContext` (chaos fuzzer + mutation-based anti-vacuity + `valueSamples`).

---

## Compiler & Verification

```bash
cd state-machine-language/v0

# 1. Run all Rust compiler + ts-guard + emitter tests (23 tests)
RUSTC_WRAPPER='' cargo test

# 2. Build release binary
RUSTC_WRAPPER='' cargo build --release

# 3. Build & closed-world verify the 5 pilot contexts
./target/release/machine build --emit ts --runtime ../../runtime/index.ts --out pilot/gen \
  pilot/workspace.machine pilot/hub.machine pilot/airail.machine pilot/agentRuns.machine pilot/canvasTool.machine pilot/dropdown.machine
./target/release/machine check --dir pilot/gen \
  pilot/workspace.machine pilot/hub.machine pilot/airail.machine pilot/agentRuns.machine pilot/canvasTool.machine pilot/dropdown.machine

# 4. Run all TypeScript runtime, chaos-fuzzer, Phase A/B, and pilot-freshness tests (18 tests)
node --test pilot/replay.test.ts pilot/advanced.test.ts pilot/phase_a.test.ts

# 5. Print Samek Linear Statechart + views for any context
./target/release/machine view pilot/hub.machine
```

Rust targets (`--emit rust`) also emit a zero-dependency `auto_verify(...)` chaos fuzzer and a bounded exhaustive **`bfs_verify(...)`** model checker returning the shortest counterexample trace on any invariant breach.

---

## Files in This Directory

- [`GRAMMAR.md`](GRAMMAR.md) — Exact v0.2 EBNF grammar, uniform TS/Rust codegen contract, static checks, and CLI reference.
- [`EXAMPLES.md`](EXAMPLES.md) — Complete worked `.machine` specs (verified directly by `cargo test`).
- [`VISION.md`](VISION.md) — Deferred v1+ explorations (`protocol`, durable backend workflows, `.pc` binding, guided decoding).
- [`LANDSCAPE.md`](LANDSCAPE.md) — Honest comparison against XState, Statig, P/Stateright, Temporal, Elm/Roc, and prior art.
- [`v0/`](v0/) — Rust compiler (`src/`), 3-module runtime package (`runtime/`), and pilot verification suite (`pilot/`).

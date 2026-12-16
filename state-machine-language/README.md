# State Machine Language (`.machine`) — Companion to Paperclip

> **Status:** Hardened v0 kernel specification (post-Claude & Codex blind red-team, Dec 2026)  
> **Companion to:** Paperclip (`.pc`) — `.pc` is the compiled visual blueprint; `.machine` is the compiled lifecycle & async-wiring blueprint.

---

## 1. The Exact Problem This Solves (and Where It Fits)

LLMs are great at writing small, local pure functions and I/O calls—and **terrible** at keeping multi-file stateful lifecycles, async cancellation, state resets, and cross-boundary wiring straight as an app grows *(empirically confirmed by `arXiv:2602.07032` and visible directly in Mothership's `engine.ts`/`airail`, Omono's `connect-state.ts`, and Dotwork's `wsSessionSync.ts`)*.

```text
  DOORS / SHELLS (top)           ← Import `.machine` `pub view`s & `in` facts downward
    • React / Paperclip `.pc`, SwiftUI, HTTP/gRPC routes, MCP doors, CLI

  ═══════════════════════════════════════════════════════════════════════════
  COMPOSER / ORCHESTRATION       ← `.machine` SITS RIGHT HERE
    • Root Signal: inside `modules/core` — wiring `scout`, `almanac`, `murmur-*`, `budget`
    • Mothership:  `packages/mothership-kernel` (FE) · `mothership-core` / `engine` (BE)
    • Dotwork:     `libs/studio/src/{app,session}` (FE) · `dotwork-server/src/sessions` (BE)
    • Omono:       `packages/kernel` + `workbench-core` (FE) · `apps/omono` orchestration (BE)
  ═══════════════════════════════════════════════════════════════════════════

  LEAF ORGANS (bottom)           ← Stay plain native Rust / TS / Swift (zero `.machine`!)
    • Root Signal: `text`, `archive`, `rosetta`, `almanac`, `murmur-*`, `scout`
    • Mothership:  `mothership-store`, `mothership-runtimes`, `mothership-sandbox`, `liveMux`
    • Dotwork:     `dotwork-runtime`, `paperclip`, WGSL/Metal shaders
    • Omono:       Postgres routines, `accounts`, `wallets`, `research-client`
```

### Honest Scope & Trust Claim
- **What `.machine` guarantees mechanically (the Structural Envelope):**
  1. **Legal transitions & state-owned lifetimes:** Entering/exiting a state automatically allocates/drops that state's fields (no 25-field manual reset lists) and aborts scoped work.
  2. **Launch-fenced async callbacks:** Every `effect` and keyed `resource` invocation carries a unique `(incarnationId, stateActivationId, launchId)` token plus its resource `key`—late callbacks from previous hubs, threads, or superseded `latest` calls are dropped before reaching state.
  3. **Compile-time scope & dead-wire checks:** An effect's events may only be handled inside its `in:` scope (preventing self-cancelling deadlocks); every `effect` terminates with mandatory `ok` or `fail`; zero orphan events or accidental cross-context causal cycles.
  4. **Honest diffs & property checks:** `machine diff --git-base` surfaces **both** `.machine` graph changes **and** every changed `*.pure.*`, `*.io.*`, and `property` body (never showing a misleading "empty = safe" diff).
- **What `.machine` does NOT guarantee (honest boundary):**
  - Correctness of arithmetic, filtering, or authorization logic *inside* native `*.pure.*` / `*.io.*` slots still requires targeted review and property/integration tests.
  - `.machine` is **not** a UI framework, **not** an expression language, **not** a backend `World` database runtime, and **not** a Kubernetes/Terraform generator.

---

## 2. Spec Index

| Document | What It Covers |
| :--- | :--- |
| **`README.md`** *(this file)* | The problem, where `.machine` fits, honest trust claim, v0 5-primitive kernel, and kill criterion |
| **[`GRAMMAR.md`](./GRAMMAR.md)** | **Closed, parser-ready EBNF** (every lexical & syntactic rule defined), exact v0 runtime semantics (launch tokens, key equality, HSM exit/enter order, timers, static scope rules), generated TS slots, and `machine check`/`verify`/`diff` |
| **[`EXAMPLES.md`](./EXAMPLES.md)** | Parser-clean v0 examples (`hubClient` + `airail`) with every bug caught by Claude & Codex fixed (`airail` hub-switch reset, keyed `transcriptStream` thread safety, non-vacuous property checks, zero undeclared symbols) |
| **[`VISION.md`](./VISION.md)** | Deferred v1+ explorations kept cleanly **out** of v0: public introspectable `protocol` Seams (the GraphQL/MCP/Session-Type play), crash-safe BE machines (outbox + `restarted`), `workflow` DAGs, `topology` scaling hints, Swift/Rust emitters, and Linear Statechart / visual tooling |
| **[`LANDSCAPE.md`](./LANDSCAPE.md)** | Honest prior-art comparison (Samek Linear Statecharts, XState, Statig, P, Stateright, Elm/Roc, Encore, `airlock`, `arXiv:2602.07032`, Outlines/XGrammar) |

---

## 3. The v0 Kernel: Just 5 Headless Primitives

v0 targets **TypeScript frontends first** (Mothership, Dotwork, Omono Workbench—where `engine.ts`, `wsSessionSync.ts`, and `connect-state.ts` hurt most today), keeping the `.machine` language itself **100% UI-blind, language-blind, and expression-free**:

| Primitive | Sharp Single Job |
| :--- | :--- |
| **`context`** | Bounded DDD module (`layer`, `allow`, `reaches` capping `*.io.*` while `*.pure.*` is always pure); declares public `in` facts, `pub fact`s, and `pub view`s. |
| **`machine`** *(or `ephemeral machine`)* | Owns `data`, hierarchical `states` (`on_enter`, `on_exit`, `after <duration>`, `on` with closed `-> A \| B` branches), and named `property` tests. |
| **`view`** | Pure read-only projection with **explicit return type** (`pub view foo: T reads ...`), used for door selectors and resource key lists. |
| **`effect`** | Edge-triggered cancellable async task (`in: <state>`, `concurrency: latest \| leading \| leading_by \| queue_by`, optional progress `emits`, mandatory `ok` + `fail`). |
| **`resource`** | Level-triggered subscription (`in: <state>`, optional `each: view.<name>` yielding explicit keys, `return () => cleanup()`, key auto-attached to every `emit`). |

---

## 4. v0 Pilot & Hard Kill Criterion

Before building *anything* from [`VISION.md`](./VISION.md) (Rust BE, `protocol` Seam, `workflow`, scaling, or visual studio):

1. **Build the v0 parser, linker, static checker, TS emitter, and ~150-LoC launch-fenced runtime** (parsing `EXAMPLES.md` as golden CI tests).
2. **Pilot on Mothership `hubClient` + `airail`** (then Omono `connect-state` + Dotwork `wsSessionSync`).
3. **Hard Kill Criterion:** Replay real past Mothership race bugs (stale thread snapshot overwriting active thread, Hub switch leaking pending/airail state, rapid hold-click race, swallowed unblock error). **Stop** if v0 does not catch them cleanly with *less total complexity* than the current `engine.ts` + `check-walls.mjs`.

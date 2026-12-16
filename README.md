# Tinker Tank

**Compiled, zero-dependency blueprints for the hardest part of modern software: state, timing, async cancellation, and cross-module boundaries.**

> Leaf algorithms are easy — both for humans and for LLMs. What quietly rots every interactive app and local daemon is **lifecycle coordination**: stale async responses overwriting newer state, leaked timers and streams across transitions, hidden `useEffect` / module globals, and state logic that drifts out of sync across TypeScript and Rust.
>
> Tinker Tank builds small, expression-free compilers that make whole classes of coordination bugs **unrepresentable by construction**.

---

## Flagship: `.machine` v0.2

A tiny, expression-free statechart & async-wiring language that compiles to **zero-`any` TypeScript** and **`#![forbid(unsafe_code)]` Rust** — with a zero-dependency Rust compiler, a closed-world TypeScript purity guard, a deterministic flight recorder, a chaos fuzzer with anti-vacuity checks, and an exhaustive Rust BFS model checker.

### What a `.machine` file looks like

```text
context dropdown (layer: base) {
  struct DropdownView { open: bool, highlighted: i64, query: string }

  in triggerClicked(itemCount: u64)
  in arrowMoved(delta: i64)
  in charTyped(ch: string)
  in itemPicked(index: u64)
  in dismissed

  pub fact picked(index: u64)

  ephemeral machine menu {
    states initial closed {
      closed { on triggerClicked -> open }

      open(itemCount: u64, highlighted: u64 = 0) {
        initial browsing
        on triggerClicked -> closed
        on dismissed      -> closed
        on arrowMoved
        on itemPicked     -> closed emit pub picked(index)

        browsing { on charTyped -> typing }

        typing(query: string) {
          after 500ms  -> browsing     // auto-cancelled the instant you leave `typing`
          on charTyped -> typing
        }
      }
    }

    property "dismissed always closes the dropdown"
    property "highlighted index always stays within itemCount when open"
  }

  pub view ui: DropdownView reads menu
}
```

Run `machine view` on any context to inspect its computed **Samek Linear Statechart** (zero 2D coordinates to maintain, clean git diffs):

```text
context dropdown (layer: base)
  ephemeral machine menu
    ├─ closed [initial]
    │  ├─ on triggerClicked ──► open
    └─ open (itemCount, highlighted)
       ├─ on triggerClicked ──► closed
       ├─ on dismissed ──► closed
       ├─ on arrowMoved (in-state)
       ├─ on itemPicked ──► closed +pub:picked
       ├─ browsing [initial]
       │  ├─ on charTyped ──► typing
       └─ typing (query)
          ├─ after 500ms ──► browsing
          ├─ on charTyped ──► typing
  views
    pub view ui reads menu
```

### Five bug classes eliminated by construction

| Bug class | How `.machine` prevents it |
| :--- | :--- |
| **Stale async responses** | Every `effect` is scoped to a state (`in: attached`), launch-fenced with a monotonic token, and aborted automatically on state exit — plus explicit `latest`, `leading`, `leading_by`, and `queue_by` concurrency policies. |
| **Leaked timers & streams** | `after` timers and keyed `resource` subscriptions live strictly inside their owning state; leaving the state cancels timers and runs cleanup synchronously (even across open-vs-abort races). |
| **Hidden state & side-effect sprawl** | `machine check --dir` enforces a closed-world directory: only `<ctx>.gen.ts`, `<ctx>.pure.ts`, and `<ctx>.io.ts` may exist, and `ts_guard` bans `any`, `as`, `fetch`, `Date.now`, `Math.random`, timers, DOM/Node globals, and top-level mutable state in `*.pure.ts`. |
| **Spaghetti cross-module coupling** | `workspace.machine` enforces an acyclic `layers` DAG; cross-context `pub fact` subscriptions and synchronous `pub view` reads require explicit `allow: [...]`. |
| **Tautological / flaky tests** | `autoVerifyContext` chaos-fuzzes every transition and rejects vacuous `() => true` properties via mutation; Rust targets also emit a bounded exhaustive **`bfs_verify(...)`** model checker that returns the shortest counterexample trace. |

---

## Battle-Tested in Production

- **Zero external Rust dependencies** in the `machine` compiler (`Cargo.toml` `[dependencies]` is empty) — builds in seconds from source.
- **45+ live production contexts** across real apps:
  - **Mothership** (desktop + headless kernel + Rust daemon): **30 contexts** (20 FE + 10 zero-I/O Rust BE), 0% legacy reducers, 0% Immer, 140,000+ chaos-fuzz steps green.
  - **Dotwork** (design studio + desktop): **15 contexts**.

---

## 30-Second Quick Start

Requires **Rust** (stable) and **Node.js 22+**.

```bash
cd state-machine-language/v0

# 1. Run all 24 Rust compiler, static-guard, and emitter tests
cargo test

# 2. Build the `machine` CLI binary
cargo build --release

# 3. Inspect a compiled statechart
./target/release/machine view pilot/airail.machine

# 4. Run closed-world static + purity verification on all 5 pilot contexts
./target/release/machine check --dir pilot/gen \
  pilot/workspace.machine pilot/hub.machine pilot/airail.machine \
  pilot/agentRuns.machine pilot/canvasTool.machine pilot/dropdown.machine

# 5. Run all 20 TypeScript runtime, flight-recorder, chaos-fuzzer, and regression tests
node --test pilot/replay.test.ts pilot/advanced.test.ts pilot/phase_a.test.ts
```

---

## What Tinker Tank Is — and Is Not

| Tinker Tank **IS** | Tinker Tank **IS NOT** |
| :--- | :--- |
| Small, zero-dependency, compiled blueprints for **connective tissue** (states, timers, async scopes, resources, invariants, typed seams) | A general-purpose programming language (no `if`, arithmetic, or loops inside `.machine` — real domain logic stays in plain Rust / TypeScript) |
| Mechanically verified: closed-world AST guards, `#![forbid(unsafe_code)]`, zero-`any` output, chaos fuzzing, exhaustive BFS model checking | An ORM, database, HTTP framework, or UI renderer (storage, rendering, and transports stay clean native layers underneath) |
| Proven against production codebases before graduating into shared packages | A toy demo or slideware spec |

---

## Repository Map

- **[`state-machine-language/`](./state-machine-language/README.md)** — Full `.machine` v0.2 developer guide, architecture, and dual-target TS/Rust reference
  - [`GRAMMAR.md`](./state-machine-language/GRAMMAR.md) — Complete v0.2 EBNF grammar, generated API contract, static checks, and CLI reference
  - [`EXAMPLES.md`](./state-machine-language/EXAMPLES.md) — Worked production-style `.machine` specs (verified directly by `cargo test`)
  - [`LANDSCAPE.md`](./state-machine-language/LANDSCAPE.md) — Honest comparison with XState, Statig, P/Stateright, Temporal, Elm/Roc, and prior art
  - [`VISION.md`](./state-machine-language/VISION.md) — Parked v1+ roadmap (`protocol` session contracts, crash-safe BE workflows, `.pc` binding, guided decoding)
  - [`v0/`](./state-machine-language/v0/) — Zero-dependency Rust compiler (`src/`), 3-entrypoint runtime package (`runtime/`), and pilot test suite (`pilot/`)

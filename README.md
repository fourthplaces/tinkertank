# Tinker Tank

## The Problem We're Solving

**When AI writes the code, you can't rely on reading every line — you need mechanical trust in the bones of the app.**

LLMs are great at isolated pure functions and single API calls, and terrible at keeping **state, timers, async cancellation, and cross-module wiring** consistent as an application grows. That's where subtle race conditions, stale callbacks, hidden state, and silent bitrot creep in.

Tinker Tank is where we prototype minimal, compiled abstractions that make the right architecture the *only* architecture an LLM can express — before graduating them into shared tools.

---

## What Tinker Tank Is — And What It Is Not

**What Tinker Tank IS:**
- A workshop for **small, zero-dependency, compiled blueprints** that structurally eliminate whole classes of AI-authored bugs (stale callbacks, leaked timers, hidden state, drift across TS/Rust/Swift).
- Battle-tested against real production apps (**Mothership**, **Dotwork**, **Omono**, **RootSignal**) before anything graduates into shared packages.
- Ruthlessly focused on **connective tissue**: topology, concurrency, timing, resources, invariants, and typed seams.

**What Tinker Tank IS NOT:**
- **Not a general-purpose programming language.** No Turing-complete expressions, loops, or app business logic in DSLs — leaf algorithms and native organs stay in plain Rust / TypeScript / Swift.
- **Not an all-in-one framework, ORM, or UI renderer.** Storage (SQLite/git), rendering (React / Paperclip `.pc` / SwiftUI), and network transports stay clean, replaceable native layers underneath.
- **Not a toy demo repo.** Every prototype here is held to production walls: closed-world static guards, `#![forbid(unsafe_code)]`, zero-`any` output, exhaustive model checking, and adversarial red-team tests.

---

## Experiments

- **[State Machine Language (`.machine`)](./state-machine-language/README.md)** — A compiled, headless state-machine & async-wiring DSL (TypeScript + Rust emitters, closed-world purity guard, exhaustive Rust BFS model checker, 200-event deterministic flight recorder, and anti-vacuity chaos fuzzer) that makes *all* discrete state — from backend turn lifecycles down to UI dropdowns — explicit, launch-fenced, and mechanically verifiable.

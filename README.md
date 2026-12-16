# Tinker Tank

## The Problem We're Solving

**When AI writes the code, you can't rely on reading every line — you need mechanical trust in the bones of the app.**

LLMs are great at isolated pure functions and single API calls, and terrible at keeping **state, timers, async cancellation, and cross-module wiring** consistent as an application grows. That's where subtle race conditions, stale callbacks, hidden state, and silent bitrot creep in.

Tinker Tank is where we prototype minimal, compiled abstractions that make the right architecture the *only* architecture an LLM can express — before graduating them into shared tools.

---

## Experiments

- **[State Machine Language (`.machine`)](./state-machine-language/README.md)** — A compiled, headless state-machine & async-wiring DSL (TypeScript + Rust emitters, closed-world purity guard, and anti-vacuity chaos fuzzer) that makes *all* discrete state — from backend turn lifecycles down to UI dropdowns — explicit, launch-fenced, and mechanically verifiable.

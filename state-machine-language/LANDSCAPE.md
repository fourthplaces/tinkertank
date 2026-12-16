# Prior Art & Landscape Comparison

> Honest comparison against existing statechart, formal-verification, durable-execution, topology, and language systems—separated cleanly between what **v0 actually builds** and what stays in **`VISION.md`**.

---

## 1. Empirical Backing (`arXiv:2602.07032` & AI-Era Ergonomics)

- **`LLM-FSM` (`arXiv:2602.07032`, 2026):** Evaluated frontier LLMs on 1,000 FSM problems and showed **sharply declining accuracy as FSM complexity increases** when translating prose directly into code—whereas synthesizing code + testbenches deterministically from a structured FSM definition yields correct-by-construction implementations.
- **Outlines / XGrammar / SGLang (FSM-Guided Decoding):** Different layer (token-level logit masking during LLM generation), but directly complementary—a tiny closed `.machine` EBNF can be fed straight into guided decoding for 100% valid 1-shot `.machine` output.
- **Miro Samek's Linear Statechart Notation (2026, CC BY 4.0 / MIT):** Removes 2D `(x, y)` diagram coordinates so AI edits statecharts in ~10× fewer tokens with clean diffs while humans review a computed outline.

---

## 2. How Existing Tools Compare (No Vaporware Checkmarks)

| Family | Notable Systems | What They Nail | Why `.machine` v0 Still Adds Real Value |
| :--- | :--- | :--- | :--- |
| **TS Statecharts** | **XState v5 + Stately**, **Zag.js**, Robot, `@fourthplaces/machine` | XState nails full JS Harel statecharts; Zag nails accessible UI widgets; `@fourthplaces/machine` nails pure FIFO loop. | XState lacks closed-world AST purity walls, keyed return-cleanup `resource` reconcilers, launch-token fencing, and coordinate-free diffs; `@fourthplaces/machine` leaves lifetimes, resets, and cancellation to manual `engine.ts` convention. |
| **Rust / Embedded / BEAM** | **Statig**, `smlang`, **Samek QP/QM**, Boost.SML, Erlang `gen_statem`, Swift Enums | Zero-cost Rust/C/Swift HSMs; Erlang OTP supervision. | Single-runtime libraries; none pair a tiny language-agnostic map with closed-world TS AST walls + keyed FE resource reconciliation. |
| **Cross-Language Statechart DSLs** | **W3C SCXML**, **Frame**, Umple, itemis CREATE (Yakindu) | Multi-target statechart codegen. | Heavy XML/UML/OOP baggage or embedded target expressions; no modern launch-fenced `resource` reconciler or AI-oriented AST walls. |
| **Formal Specs & Model Checkers** | **AWS/Microsoft P**, **Rust Stateright**, TLA+, **Quint**, **FizzBee**, Esterel | Gold-standard formal verification & model checking (Stateright is a strong candidate to back future verification). | Detached specs (TLA+/Quint/FizzBee) drift from AI-edited prod code; P & Stateright target distributed Rust/C# protocols rather than TS FE apps. |
| **Durable Orchestrators** | **Temporal**, **Restate**, **DBOS**, `shared/rust/durable`, Step Functions | Crash-recoverable BE workflows & `Settled<E>` trees. | Pure BE runtimes (future `workflow` target in `VISION.md`), not FE lifecycle maps. |
| **Topology / Infra-from-Code** | **Encore**, **Google Service Weaver**, Winglang | Logical services/RPCs compiled to local monolith or cloud microservices. | No HSM lifecycles or FE state management; inspires our deferred `topology.json` hints in `VISION.md`. |
| **Languages** | **Haskell**, **Elm**, **Roc**, **Clojure** (`re-frame`/Electric), **Unison**, **Koka**, **Gleam** | Proven ideas we steal directly: Elm `Subscriptions`, Roc's Platform capability wall, Haskell ADTs + QuickCheck, Unison/Koka typed effects, Clojure code-as-data. | Switching languages abandons Rust (VMs, Metal, Naga), TypeScript (Web/Tauri), and Swift (iOS)—and still scatters the architectural map across dozens of code files. |
| **Agent Tool Guardrails** | **Statewright** | Constrains a single agent's tool calls per turn (FSL + patent exclusion). | Different problem (agent-loop tool gating, not app architecture). |

---

## 3. Lessons Reused From `fourthplaces/airlock`

`airlock` (Dec 2026 parked experiment) taught two non-negotiable lessons that shaped v0:
1. **Do NOT smuggle a heavy `World` runtime into v0** (no generated DB hydration, shard draining, or SQL procs). Start strictly with a tiny TS FE kernel (`context`, `machine`, `view`, `effect`, `resource`) and a hard kill criterion.
2. **Reuse `airlock`'s proven verification ideas:** closed-world file locks, AST/tokenizer purity checks (`airlock-core::purity`), and `diff --git-base` semantic PR diffs (explicitly including changed slot & property bodies so diffs never hide logic edits).

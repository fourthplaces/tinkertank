# State Machine Language (`.machine`)

> **Status:** Working v0 compiler & runtime in [`./v0`](./v0) — TypeScript + Rust emitters, closed-world static guard, and zero-boilerplate anti-vacuity chaos fuzzer. End-to-end tested on Mothership (14 FE contexts + 1 zero-I/O Rust BE HSM).  
> **Companion to:** Paperclip (`.pc`) — `.pc` is the compiled visual blueprint; `.machine` is the compiled state, timing, and async-wiring blueprint.

---

## 1. The Problem This Solves

**AI coding agents are great at local, isolated functions — and terrible at stateful orchestration.**

As an AI-authored app grows, bugs rarely hide inside pure leaf libraries. They hide in the **stateful connective tissue** between them:
- Forgotten `clearTimeout` / `AbortController` cancellations when a user switches workspaces, tabs, or accounts.
- Race conditions on rapid clicks or overlapping requests (stale response A overwriting newer state B).
- Silent `as any`, `catch {}`, or ambient `fetch`/`setTimeout` leaks that quietly bypass architectural boundaries.
- Half-reset state objects (20 fields reset in one reducer, 19 in another).
- Weak or tautological tests (`() => true`, or boundary conditions that are never actually exercised).

When you aren't reading every line of AI-generated code, **you shouldn't have to "sense bugs from the outside."**

`.machine` solves for **mechanical trust**: you can open a single ~50-line `.machine` file and *know* — enforced by compiler, runtime fencing, and automated chaos fuzzing — every legal state, every timer, every concurrency rule, every cancellation scope, and every cross-domain wire in that subsystem.

---

## 2. Where `.machine` Fits (Clear 3-Layer Boundary)

`.machine` is the **connective tissue** for application code — not a replacement for leaf libraries, organs, UI frameworks, or databases:

```text
  3. SHELL / VIEW (top)           ← Pure rendering & wire edge (zero domain state, zero fetch/timers)
     • React / Paperclip `.pc` (reads memoized `views.*`, emits `ctx.in.*`)
     • Axum / HTTP / GraphQL / gRPC / CLI edges (decodes requests → `machine.step(...)`)

  ═══════════════════════════════════════════════════════════════════════════
  2. CONNECTIVE TISSUE            ← `.machine` + `*.pure.*` SITS RIGHT HERE
     • Owns 100% of stateful lifecycles, timers, debouncers, pollers,
       concurrency (`latest` / `leading` / `queue_by`), cancellation,
       launch-fencing, cross-domain `pub fact` wiring, and read-only `views`.
     • Shared `types.machine` compiles identical types to both TS & Rust.
  ═══════════════════════════════════════════════════════════════════════════

  1. ORGANS & ADAPTERS (bottom)   ← Stay plain native Rust / TS (encapsulated black boxes)
     • Encapsulated organs: `scout`, `rosetta`, `airail-fence`, `keyframe`, `mothership-store`
     • Thin I/O ports (`*.io.*`): `http`, `storage`, `clock`, SSE/WS byte-stream framers
     • Pure stateless algorithms: force layout, markdown parsing, diffing, color math
```

### Key Architectural Rules (No Gray Zones)
- **Organs stay encapsulated:** To an outer app's `.machine`, an organ like `scout` is a single capability (`uses: [scout]`) invoked as an `effect` or `resource`. Inside its own boundary, `scout` freely makes HTTP/LLM/DB calls (and can optionally use its own private `.machine` internally).
- **No loose HTTP/timers in app code:** Inside the running app, HTTP requests and timers are declared inside a domain's `.machine` (even a 1-shot mutation is just a 4-line `effect` inside the domain's existing context — no extra states required).
- **Cohesive domain contexts, one source of truth:** Put one `.machine` context per bounded domain (not a separate 4-file context per lone timer), and let UI components read memoized `views.*` directly via `useSyncExternalStore` instead of mirroring state in a second store.
- **Same process vs. across the network (FE ↔ BE, BE ↔ BE):**
  - Same process: synchronous `ContextBus` (`pub fact` → `on otherCtx.fact`).
  - Across a network: shared `types.machine` structs/enums + explicit `resource` / `effect` boundary over a thin transport adapter (HTTP, SSE, WebSocket, GraphQL, gRPC, NATS) so disconnects, retries, and timeouts remain explicit states rather than invisible RPC magic.

---

## 3. What `.machine` Guarantees Mechanically

1. **Zero escape hatches (`machine check --dir`):**
   - Closed-world directory lock on `contexts/`: every file must belong to a declared `.machine` context.
   - Zero `extern type`, zero `: any`, `as any`, `as unknown`, `as never`, `@ts-ignore`, `@ts-expect-error`, `eslint-disable`, `eval`, or empty `catch {}`.
   - Zero ambient globals (`fetch`, `setTimeout`, `Date`, `Math.random`, `async`/`await`) in `*.pure.ts`; zero ambient globals in `*.io.ts` (ports only).
2. **Launch-fenced HSM execution (TS & Rust):**
   - Real Harel/Samek hierarchical states (LCA exit innermost-out, enter outermost-in, parent-field preservation, leaf-to-root bubbling).
   - Monotonic `activationId`, `launchId`, and `handleId` fences: late async replies, cancelled timers, and superseded `latest` requests are dropped before reaching state.
   - Compile-time checks prevent self-cancelling effect deadlocks, orphan events, unconstructible initial states, and cross-context causal cycles.
3. **Auto-compiled zero-logic edges:**
   - Single-target transitions whose fields are defaulted or bound by name compile automatically — `*.pure.ts` only contains real branching/data logic (often 8–20 lines).
4. **Zero-boilerplate chaos fuzzing with anti-vacuity proof (`autoVerifyContext`):**
   - Automatically generates randomized event/timer/effect chaos traces directly from the compiled `.machine` schema.
   - **Mutation-based anti-vacuity guard:** mutates post-transition state and fails if any `property "..."` still returns `true` across all mutations — catching tautologies (`() => true`) and unexercised boundary conditions automatically.
5. **Same DSL → TypeScript + `#![forbid(unsafe_code)]` Rust:**
   - `--emit ts`: zero-`any` TypeScript + `useSyncExternalStore`-compatible runtime with per-snapshot memoized `views`.
   - `--emit rust`: zero-dependency, zero-`unsafe`, zero-I/O pure Rust returning plain-value `EffectCmd` enums.

---

## 4. The v0 Kernel: 5 Headless Primitives (+ Shared `types`)

| Primitive | Sharp Single Job |
| :--- | :--- |
| **`types`** | Workspace-shared `struct` and `enum` definitions (`types.machine` → `types.gen.ts` / `types_gen.rs`). |
| **`context`** | Bounded DDD module (`layer`, `allow`, `reaches`); declares `in` facts, `pub fact`s, and `pub view`s. |
| **`machine`** | Owns `data`, hierarchical `states` (optional `each <key>` multi-instance, `on_enter`/`on_exit`, fixed or dynamic `after <delay>`, closed `on ... -> A \| B` transitions), and named `property` invariants. |
| **`view`** | Pure read-only projection (`pub view ui: MyView reads ...`), memoized per state snapshot. |
| **`effect`** | Edge-triggered cancellable async task (`in: <state>`, `concurrency: latest \| leading \| leading_by \| queue_by`, optional progress `emits`, mandatory `ok` + `fail`). |
| **`resource`** | Level-triggered subscription (`in: <state>`, optional `each: view.<name>` keyed instances, `return () => cleanup()`, key auto-attached to every `emit`). |

---

## 5. Quickstart (`./v0`)

Requires only `rustc`/`cargo` (zero crate dependencies) and Node 22+ (`--experimental-strip-types`):

```bash
cd state-machine-language/v0

# 1. Run compiler unit tests (parser, static checker, red-team deadlocks, ts_guard, closed-world lock)
cargo test

# 2. Run pilot replay + advanced HSM/keyed/orthogonal/backoff tests
node --experimental-strip-types --test pilot/replay.test.ts pilot/advanced.test.ts

# 3. Build CLI and compile/check a workspace
cargo build --release
./target/release/machine check pilot/*.machine
./target/release/machine build --emit ts --out /tmp/out-ts pilot/*.machine
./target/release/machine build --emit rust --out /tmp/out-rs pilot/airail.machine
```

---

## 6. Empirical Proof & Next Steps (`v0.2`)

Tested end-to-end on Mothership (`experiment/machine-dsl-migration`):
- **14 live FE `.machine` contexts** (802 lines of `.machine`, 501 lines of `*.pure.ts`), **-418 net lines deleted** from existing handwritten engines/reducers/state, **all 14 chaos-fuzzed + mutation-proven non-vacuous** in `<500ms`, **487/487** desktop tests passing.
- **1 live Rust BE HSM context** (`turnLifecycle.machine` compiled with `--emit rust` into `mothership-core`), `#![forbid(unsafe_code)]`, zero-I/O, **798/798** Rust workspace tests passing.
- Caught a real pre-existing copy-paste bug in Mothership's `roles/reducer.ts` during migration and caught weak/unexercised invariants via the anti-vacuity fuzzer.

### Sharp Edges to Seal in `v0.2` Before Broad Adoption
1. **Required `ports` in `.gen.ts`:** Make declared `reaches: [...]` ports non-optional at compile time (eliminating `if (!net)` runtime checks).
2. **Seal host-side fat port closures:** Wire a single shared dumb infrastructure port bundle (`http`, `storage`, `clock`) at app boot and ban ad-hoc host closures / raw `fetch` outside `*.io.ts`.
3. **Centralized `ClockPort` + `dispose()` group:** Inject one clock and one disposal registry at the kernel root.
4. **Full Rust emitter parity:** Add keyed `each`, orthogonal multi-machine regions, per-edge parent-preserving builders, and emitted `#[cfg(test)] auto_verify` Rust chaos fuzzing.
5. **Package as a shared tool:** Publish the CLI + TS runtime as a reusable workspace package instead of vendoring `runtime.ts` per repo.

---

## 7. Spec Index

| Document | What It Covers |
| :--- | :--- |
| **`README.md`** *(this file)* | The problem being solved, 3-layer boundary, mechanical trust guarantees, quickstart, and v0.2 roadmap |
| **[`GRAMMAR.md`](./GRAMMAR.md)** | Closed EBNF grammar, exact runtime semantics (launch tokens, HSM LCA exit/enter order, timers, static scope rules), generated slots, and CLI commands |
| **[`EXAMPLES.md`](./EXAMPLES.md)** | Golden parser-verified `.machine` examples (`hubClient`, `airail`, `canvasTool`) |
| **[`VISION.md`](./VISION.md)** | Deferred v1+ ideas kept cleanly out of v0: introspectable public `protocol` seams, crash-safe outbox machines, workflow DAGs, topology/scaling hints, and Linear Statechart visual tooling |
| **[`LANDSCAPE.md`](./LANDSCAPE.md)** | Prior-art comparison (Samek Linear Statecharts, XState, Statig, P, Stateright, Elm/Roc, Encore, `airlock`, `arXiv:2602.07032`, Outlines/XGrammar) |

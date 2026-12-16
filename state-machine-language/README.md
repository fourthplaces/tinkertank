# State Machine Language (`.machine`)

## The Problem Being Solved

**Preventing LLM state & async hallucinations — and making AI-authored software mechanically trustworthy without reading every line of imperative glue.**

AI coding agents are great at writing small, local functions and I/O calls, and **terrible** at keeping multi-file stateful lifecycles straight as an app grows. In real apps, 90% of subtle bugs don't live inside isolated leaf libraries — they live in the **stateful connective tissue** between them:
- Forgotten `clearTimeout` / `AbortController` cancellations when switching workspaces, tabs, or accounts.
- Race conditions on rapid clicks or overlapping requests (late response A overwriting newer state B).
- Hidden closure state (`let inFlight`, `seq += 1`, scattered `useState` flags) and half-reset state objects.
- Silent `as any`, `catch {}`, or ambient `fetch`/`setTimeout` leaks that bypass architectural boundaries.
- Weak or tautological tests (`() => true`, or timeout/retry paths never actually exercised).

`.machine` turns that connective tissue into a small (~30–80 line), compiled, launch-fenced contract: open one `.machine` file and **know** — enforced by compiler, runtime fencing, exhaustive Rust BFS model checking, and anti-vacuity chaos fuzzing — every legal state, timer, concurrency rule, cancellation scope, and cross-domain wire.

> **Status:** Working v0.2 compiler & runtime in [`./v0`](./v0) — TypeScript + `#![forbid(unsafe_code)]` Rust emitters (compile-time graph-enforced Rust traits, `Copy` enums, dynamic timers, keyed ABA-proof `&str` `KeyedMachine` + `ephemeral` auto-pruning, orthogonal regions, `value type` organ payloads, acyclic cross-context `reads`, shallow COW zero-clone snapshots + selective `subscribeView`, compile-time `readonly` TS collections/structs, **exhaustive Rust `bfs_verify` model checker**, **200-event deterministic flight recorder**, and zero-dependency TS + Rust `auto_verify` chaos fuzzers), red-team hardened closed-world static guard (`machine check --dir`), `machine dev` file watcher, React 19 `useSyncExternalStore`-safe memoized `MachineGroup` + `inspect()`, and 1-line React hooks. Battle-tested end-to-end across **26 live contexts in Mothership** (16 FE + 10 zero-I/O Rust BE, 47/47 Rust leaf states BFS-proven in 40ms).  
> **Companion to:** Paperclip (`.pc`) — `.pc` is the compiled visual blueprint; `.machine` is the compiled state, timing, and async-wiring blueprint.

---

## What `.machine` Is — And What It Is Not

| `.machine` **IS** | `.machine` **IS NOT** |
| --- | --- |
| **Connective tissue** for discrete state, timers, debouncers, pollers, streams, concurrency (`latest`/`leading`/`queue_by`), cancellation, and launch-fencing. | **A general-purpose programming language.** Zero loops, zero arbitrary expressions, zero Turing-complete logic inside `.machine`. |
| **A mechanically verified contract** across TS & Rust (closed-world purity guard, compile-time graph-enforced transitions, exhaustive BFS proofs, deterministic flight recorder). | **A replacement for native organs or libraries.** Algorithms (`hitTest`, markdown, diffing, layout), databases (SQLite/git), and encapsulated agents (`scout`, `airail`) stay in plain Rust / TS / Swift. |
| **A single source of truth** for UI & backend lifecycles (from 15-minute backend turns down to 500ms dropdown typeahead timers) with zero hidden state. | **An ORM, Protobuf replacement, or UI template language.** Rendering belongs to `.pc`/React/SwiftUI; durable storage belongs to the trusted host; `.machine` only owns stateful behavior and seams. |
| **Tiny, zero-dependency infrastructure you own** (~4k LOC Rust compiler, zero crate deps). | **A magic black-box framework** with runtime reflection, escape hatches, or unpredictable type-inference cliffs. |

---

## 1. Where `.machine` Fits (Clear 3-Layer Boundary)

`.machine` is the **connective tissue** for application code — not a replacement for leaf libraries, encapsulated organs, UI frameworks, or databases:

```text
  3. SHELL / VIEW (top)           ← Pure rendering & wire edge (zero domain state, zero fetch/timers)
     • React / Paperclip `.pc` (reads memoized `views.*`, emits `ctx.in.*`)
     • Axum / HTTP / GraphQL / gRPC / CLI edges (decodes requests → `machine.step(...)`)

  ═══════════════════════════════════════════════════════════════════════════
  2. CONNECTIVE TISSUE            ← `.machine` + `*.pure.*` SITS RIGHT HERE
     • Owns 100% of discrete state (both domain lifecycles AND UI widgets),
       timers, debouncers, pollers, concurrency (`latest` / `leading` / `queue_by`),
       cancellation, launch-fencing, cross-domain `pub fact` wiring, and `views`.
     • Shared `types.machine` compiles identical types to both TS & Rust.
  ═══════════════════════════════════════════════════════════════════════════

  1. ORGANS & ADAPTERS (bottom)   ← Stay plain native Rust / TS (encapsulated black boxes)
     • Encapsulated organs: `scout`, `rosetta`, `airail-fence`, `keyframe`, `mothership-store`
     • Thin I/O ports (`*.io.*`): `http`, `storage`, `clock`, SSE/WS byte-stream framers
     • Pure stateless algorithms: force layout, markdown parsing, diffing, color math
```

### Core Rules (No Gray Zones)
- **Zero hidden state — all discrete state is exposed:** Every piece of discrete application *and* UI-widget state (from a backend turn's 15-minute timeout down to a dropdown's open/highlighted/500ms-typeahead state or a tooltip's warm-group timer) lives in `.machine` and is inspectable via `getSnapshot()` / `views.*`. The only things left outside `.machine` are browser-owned DOM physics (`getBoundingClientRect`, `scrollTop`, 120fps drag pixels, native `<input>` IME caret) and encapsulated organs behind their own port door.
- **Organs stay encapsulated:** To an outer app's `.machine`, an organ like `scout` is a single capability (`uses: [scout]`) invoked as an `effect` or `resource`. Inside its own door, `scout` freely makes HTTP/LLM/DB calls (and can optionally use its own private `.machine` internally).
- **No loose HTTP/timers in app code:** Inside the running app, HTTP requests and timers are declared inside a domain's `.machine` (even a 1-shot mutation is just a 4-line `effect` inside the domain's existing context — no extra states required).
- **Cohesive domain contexts, one source of truth:** One `.machine` context per bounded domain (never a 4-file micro-context per lone timer), with UI reading memoized `views.*` directly via `useSyncExternalStore` rather than mirroring state in a second store.
- **Same process vs. across the network (FE ↔ BE, BE ↔ BE):**
  - Same process: synchronous `ContextBus` (`pub fact` → `on otherCtx.fact`).
  - Across a network: shared `types.machine` structs/enums + explicit `resource` / `effect` boundary over a thin transport adapter (HTTP, SSE, WebSocket, GraphQL, gRPC, NATS) so disconnects, retries, and timeouts stay explicit states.

---

## 2. Example: Zero-Hidden-State UI Dropdown (Same Pattern Everywhere)

Even UI widgets follow the exact same `.machine` contract — zero `useState`, zero `useEffect`, zero hidden `setTimeout`, written **once** in your UI kit ([full working pilot in `v0/pilot/dropdown.machine`](./v0/pilot/dropdown.machine) and [`EXAMPLES.md`](./EXAMPLES.md#5-ui-kit-zero-hidden-state-dropdown-contextsdropdown)):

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
      closed {
        on triggerClicked -> open
      }

      open(itemCount: u64, highlighted: u64 = 0) {
        initial browsing
        on triggerClicked -> closed
        on dismissed      -> closed
        on arrowMoved
        on itemPicked     -> closed emit pub picked(index)

        browsing {
          on charTyped -> typing
        }

        typing(query: string) {
          after 500ms  -> browsing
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

- Typing enters `open.typing` and starts a state-scoped `500ms` typeahead reset timer; each keystroke resets it; Escape (`dismissed`) exits `open` and auto-cancels the timer.
- React / Paperclip renders purely from `useSyncExternalStore(menu.subscribe, menu.views.ui)` and emits `menu.in.*`.
- Both `property` invariants are automatically chaos-fuzzed and mutation-proven non-vacuous in [`v0/pilot/advanced.test.ts`](./v0/pilot/advanced.test.ts).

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
   - Single-target transitions whose fields are defaulted or bound by name compile automatically — `*.pure.ts` only contains real branching/data logic.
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

# 1. Run compiler unit tests (parser, static checker, golden EXAMPLES.md, red-team deadlocks, ts_guard)
cargo test

# 2. Run pilot replay, HSM, and dropdown chaos-fuzzer tests
node --experimental-strip-types --test pilot/replay.test.ts pilot/advanced.test.ts

# 3. Build CLI and compile/check a workspace
cargo build --release
./target/release/machine check pilot/*.machine
./target/release/machine build --emit ts --out /tmp/out-ts pilot/*.machine
./target/release/machine build --emit rust --out /tmp/out-rs pilot/airail.machine

# 4. Watch mode (auto-rebuild + closed-world check on save)
./target/release/machine dev --emit ts --out pilot/gen --runtime ../../runtime/index.ts --check-dir pilot/gen pilot/*.machine
```

---

## 6. Empirical Proof & Next Steps (`v0.2`)

Tested end-to-end on Mothership (`experiment/machine-dsl-migration`):
- **14 live FE `.machine` contexts** (802 lines of `.machine`, 501 lines of `*.pure.ts`), **-418 net lines deleted** from existing handwritten engines/reducers/state, **all 14 chaos-fuzzed + mutation-proven non-vacuous** in `<500ms`, **487/487** desktop tests passing.
- **1 live Rust BE HSM context** (`turnLifecycle.machine` compiled with `--emit rust` into `mothership-core`), `#![forbid(unsafe_code)]`, zero-I/O, **798/798** Rust workspace tests passing.
- Caught a real pre-existing copy-paste bug in Mothership's `roles/reducer.ts` during migration and caught weak/unexercised invariants via the anti-vacuity fuzzer.

### Shipped in `v0.2` (and Remaining Packaging Step)
- **Shipped:** Required compile-time `ports`, `autoBind` for nested parent targets, top-level mutable-state ban in `ts_guard`, centralized `createMachineGroup({ clock, bus })` + live `inspect()` + `createMachineReactHooks`, `machine dev` watcher, and Rust emitter parity (`KeyedMachine`, orthogonal regions, parent-carrying sibling builders, and zero-dependency `auto_verify()` Rust chaos fuzzer).
- **Next:** Package `./v0` CLI + TS runtime as a reusable shared tool/package across Mothership, Dotwork, Omono, and RootSignal, and wire a repo-level wall banning raw `fetch` / fat host port closures outside `*.io.ts`.

---

## 7. Spec Index

| Document | What It Covers |
| :--- | :--- |
| **`README.md`** *(this file)* | The problem being solved, 3-layer boundary, dropdown example, mechanical trust guarantees, quickstart, and v0.2 roadmap |
| **[`GRAMMAR.md`](./GRAMMAR.md)** | Closed EBNF grammar, exact runtime semantics (launch tokens, HSM LCA exit/enter order, timers, static scope rules), generated slots, and CLI commands |
| **[`EXAMPLES.md`](./EXAMPLES.md)** | Golden parser-verified `.machine` examples (`hubClient`, `airail`, `canvasTool`, and zero-hidden-state UI-kit `dropdown`) |
| **[`VISION.md`](./VISION.md)** | Deferred v1+ ideas kept cleanly out of v0: introspectable public `protocol` seams, crash-safe outbox machines, workflow DAGs, topology/scaling hints, and Linear Statechart visual tooling |
| **[`LANDSCAPE.md`](./LANDSCAPE.md)** | Prior-art comparison (Samek Linear Statecharts, XState, Statig, P, Stateright, Elm/Roc, Encore, `airlock`, `arXiv:2602.07032`, Outlines/XGrammar) |

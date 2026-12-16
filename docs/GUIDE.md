# `.machine` v0.2 — Compiled Statechart Kernel (TypeScript + Rust)

**Write the lifecycle map once. Let the compiler fence every timer, async effect, subscription, and purity boundary.**

> In real apps and daemons, leaf functions are rarely where bugs hide. Bugs hide in **coordination**: a stale response from Thread A overwriting Thread B, an interval surviving a hub switch, a race between an open stream and an abort signal, or a `useEffect` smuggling hidden state.
>
> `.machine` extracts that entire coordination skeleton into a tiny, expression-free, compiler-checked spec that emits **zero-`any` TypeScript** and **`#![forbid(unsafe_code)]` Rust** — while keeping real business logic in plain `*.pure.*` / `kernels` and real I/O in thin `*.io.*` adapters.

---

## See It in 15 Seconds

A real production guard context (`examples/airail.machine`) with cross-context subscription, state-scoped fields, three distinct async concurrency policies (`latest`, `queue_by`, `leading_by`), a state-scoped live stream (`resource`), a memoized `pub view`, and two machine invariants:

```text
context airail (layer: domain, allow: [hubClient], reaches: [host]) {
  struct PendingHold { id: string, host: string, reason: string }
  struct BannerView  { enabled: bool, holds: PendingHold[], sessionDeniedDomains: string[], busyHoldIds: string[], unblockingHosts: string[], error: string? }
  enum HoldDecision  { allow_once_decision, allow_session, deny }

  in holdDecided(holdId: string, decision: HoldDecision)
  in domainUnblockClicked(host: string)
  in refreshTriggered

  machine guard {
    states initial detached {
      detached {
        on hubClient/connected -> attached
      }

      // Leaving `attached` (on hub switch OR disconnect) drops all fields below,
      // closes `holdsStream`, and aborts/fences every in-flight effect automatically.
      attached(
        enabled: bool = false,
        holds: PendingHold[] = [],
        sessionDeniedDomains: string[] = [],
        busyHoldIds: string[] = [],
        unblockingHosts: string[] = [],
        error: string? = null,
      ) {
        on hubClient/left -> detached
        on holdsStream.updated
        on refreshStatus.ok | refreshStatus.fail
        on holdDecided | decideHold.ok | decideHold.fail
        on domainUnblockClicked | unblockDomain.ok | unblockDomain.fail
      }
    }

    property "failed unblock never removes the host from sessionDeniedDomains"
    property "decideHold ok or fail always clears holdId from busyHoldIds"
  }

  pub view banner: BannerView reads guard.attached.{ enabled, holds, sessionDeniedDomains, busyHoldIds, unblockingHosts, error }

  effect refreshStatus (in: attached, concurrency: latest, uses: [host]) {
    on   enter attached | holdsStream.updated | refreshTriggered | decideHold.ok
    ok   (enabled: bool, sessionDeniedDomains: string[])
    fail (message: string)
  }

  effect decideHold (in: attached, concurrency: queue_by holdId, uses: [host]) {
    on   holdDecided
    ok   (holdId: string, holds: PendingHold[])
    fail (holdId: string, holds: PendingHold[], message: string?)
  }

  effect unblockDomain (in: attached, concurrency: leading_by host, uses: [host]) {
    on   domainUnblockClicked
    ok   (host: string, sessionDeniedDomains: string[])
    fail (host: string, message: string)
  }

  resource holdsStream (in: attached, uses: [host]) {
    emits updated(holds: PendingHold[])
  }
}
```

### What `machine view` prints for it

```text
context airail (layer: domain, allow: [hubClient], reaches: [host])
  machine guard
    ├─ detached [initial]
    │  ├─ on hubClient/connected ──► attached
    └─ attached (enabled, holds, sessionDeniedDomains, busyHoldIds, unblockingHosts, error) [effect:refreshStatus | effect:decideHold | effect:unblockDomain | resource:holdsStream]
       ├─ on hubClient/left ──► detached
       ├─ on holdsStream.updated (in-state)
       ├─ on refreshStatus.ok | refreshStatus.fail (in-state)
       ├─ on holdDecided | decideHold.ok | decideHold.fail (in-state)
       ├─ on domainUnblockClicked | unblockDomain.ok | unblockDomain.fail (in-state)
  views
    pub view banner reads guard.attached
```

Notice what you **didn't** have to write: zero `AbortController` maps, zero generation counters, zero `isDisposed()` checks, zero manual cleanup on hub switch, zero `useEffect` wiring, and zero duplicate TypeScript/Rust boilerplate.

---

## What It Is — and What It Is Not

| `.machine` **IS** | `.machine` **IS NOT** |
| :--- | :--- |
| A small, expression-free map of **states, transitions, timers, scoped async effects, keyed resources, memoized views, and invariants** | A general-purpose programming language (no `if`, loops, or arithmetic inside `.machine`) |
| A **compiler-enforced purity & capability wall** (`ts_guard`, `reaches`, `allow` DAG) | A database/ORM, HTTP router, UI framework, or distributed workflow engine |
| **Connective tissue** that fences lifetimes around clean native organs (`*.pure.*`, `kernels`, `*.io.*`) | A replacement for Rust/TS leaf algorithms, rendering, or persistence |

Proven across **45+ live production contexts**:
- **Mothership:** **30 contexts** (20 FE + 10 zero-I/O Rust BE) — 100% migrated, 0% `@fourthplaces/machine`, 0% Immer, 0% legacy domain reducers.
- **Dotwork:** **16 contexts** (12 Studio + 4 Desktop) — 100% migrated, 0% legacy reducers, 0% legacy event buses.

---

## Architecture: The 3–4 Files of a Context

```text
machines/airail.machine          ← 1. The Map (human + LLM readable; compiled by `machine build`)
src/machines/airail.gen.ts       ← 2. Generated types, RuntimeSpec, factories (gitignored, never hand-edited)
src/machines/airail.pure.ts      ← 3. Closed-world pure logic (ts_guard bans I/O, timers, any, globals)
src/machines/airail.io.ts        ← 4. Thin I/O adapter (ONLY exists when context has effects or resources)
```

Pure contexts (zero `effect`s and zero `resource`s) emit **zero** `IoContract`, `defineXIo`, or `Ports` surface.

---

## The 5 Core Primitives

1. **`workspace` + `types`:** Acyclic layer DAG (`layers [core, domain, ui]`) + shared `struct`s, `enum`s, and readonly organ `value type Foo from "..."` imports.
2. **`context` + `machine`:** Bounded capability scope (`allow`, `reaches`, `kernels`) holding 1..N orthogonal HSMs (`machine`, `machine (each k: T)`, `ephemeral machine (each k: T)`), `data` defaults + `initialData` hydration, parent/root transition inheritance, scoped `after` timers (fixed & dynamic), expression-free `set { ... }` bindings (`-> target set`, `-> stay set`, `on_enter set`), and `property "..."` invariants.
3. **`view` / `pub view`:** Memoized local, compound, or acyclic cross-context (`lowerCtx/pubView`) projections with copy-on-write snapshots and O(1) selective subscriptions (120fps camera/drag hot path triggers zero re-renders in unrelated views).
4. **`effect`:** Scoped or context-lifetime, launch-fenced, auto-aborted async I/O (`latest`, `leading`, `leading_by(k)`, `queue_by(k)`) with optional `ClockPort`-driven `deadline: 30s`.
5. **`resource`:** Scoped long-lived subscriptions/streams (singleton or keyed via `each: view.<name>`) reconciled by key diff with guaranteed cleanup and open-vs-abort race safety.

---

## Dual-Target Verification & Runtime

### TypeScript (`--emit ts`) + `@fourthplaces/machine-runtime`

Located in [`libs/runtime/`](../libs/runtime/) and split into 3 clean entrypoints so test harnesses never ship in production bundles:

- **`@fourthplaces/machine-runtime` (`index.ts`):** Lean production runtime — `createContextRuntime`, `createMachineGroup` (shared FIFO `ContextBus`, clock, atomic `batch()`, cross-context `reads`, `inspect()`, 200-event deterministic flight recorder `exportTrace()`/`replayTrace()`, reverse-order `dispose()`), `realClock`.
- **`@fourthplaces/machine-runtime/react` (`react.ts`):** React 19 `useSyncExternalStore` bindings — `createMachineReactHooks` (`useMachineView(ctx, viewName, selector?)`, `useMachineSnapshot`, `useMachineInspector`).
- **`@fourthplaces/machine-runtime/testing` (`testing.ts`):** Deterministic test harness — `createFakeClock`, `verifyContext`, `autoVerifyContext` (chaos fuzzer + mutation-based anti-vacuity guard that catches tautological `() => true` properties + `valueSamples`).

### Rust (`--emit rust`)

- Emits `#![forbid(unsafe_code)]`, zero-dependency pure step engines returning plain-value effect/timer commands (ideal for functional-core / imperative-shell daemons like `mothership-core`).
- Emits both a deterministic `auto_verify(...)` chaos fuzzer and a bounded exhaustive **`bfs_verify(...)`** model checker that proves invariants across reachable interleavings and returns the **shortest counterexample trace** on any breach.

---

## CLI & Verification Commands

```bash
# 1. Run all 25 Rust compiler, parser, checker, ts_guard, and emitter tests
cargo test

# 2. Build the zero-dependency release compiler
cargo build --release

# 3. Compile & closed-world verify the 5 example contexts
./target/release/machine build --emit ts --runtime ../../libs/runtime/index.ts --out examples/gen \
  examples/workspace.machine examples/hub.machine examples/airail.machine \
  examples/agentRuns.machine examples/canvasTool.machine examples/dropdown.machine

./target/release/machine check --dir examples/gen \
  examples/workspace.machine examples/hub.machine examples/airail.machine \
  examples/agentRuns.machine examples/canvasTool.machine examples/dropdown.machine

# 4. Run all 22 TypeScript runtime, flight-recorder, hot-path, and chaos-fuzzer tests
node --test libs/runtime/tests/*.test.ts

# 5. Print the computed Samek Linear Statechart + views for any context
./target/release/machine view examples/hub.machine

# 6. Watch mode during local development
./target/release/machine dev --emit ts --out src/machines/contexts --check-dir src/machines/contexts machines/*.machine
```

---

## Documentation Index

| Document | What's Inside |
| :--- | :--- |
| [`GRAMMAR.md`](GRAMMAR.md) | Complete v0.2 EBNF grammar, uniform TS/Rust codegen contract, static checks, and CLI flags |
| [`EXAMPLES.md`](EXAMPLES.md) | Full worked `.machine` specs (parsed and checked directly by `cargo test`) |
| [`LANDSCAPE.md`](LANDSCAPE.md) | Honest comparison against XState, Statig, P/Stateright, Temporal, Elm/Roc, and prior art |
| [`VISION.md`](VISION.md) | Deferred v1+ roadmap (`protocol` session contracts, crash-safe BE machines, durable `workflow`, `.pc` binding) |
| [`libs/compiler/`](../libs/compiler/) | Zero-dependency Rust `machine` compiler crate (`src/` + `tests/`) |
| [`libs/runtime/`](../libs/runtime/) | `@fourthplaces/machine-runtime` 3-entrypoint TS runtime package (`index.ts`, `react.ts`, `testing.ts`, `tests/`) |
| [`examples/`](../examples/) | Verified `.machine` example specs and closed-world `examples/gen/` harnesses |

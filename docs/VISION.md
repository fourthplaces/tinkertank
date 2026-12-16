# `.machine` v1+ Vision & Deferred Explorations

> **Rule:** Everything in this file is intentionally parked for v1+ — none of it bloats v0.2's 5-primitive core (`context`, `machine`, `view`, `effect`, `resource`). v0.2 already ships `--emit ts` (with `@fourthplaces/machine-runtime`, `ts_guard`, 200-event flight recorder, and `autoVerifyContext`) and zero-I/O `--emit rust` (with `#![forbid(unsafe_code)]`, `auto_verify`, and exhaustive `bfs_verify`), proven across 45+ production contexts in Mothership and Dotwork.

---

## 1. Public Introspectable `protocol` Seams (The "GraphQL + MCP + Session Types" Play)

A `protocol` file defines a public, transport-free contract between services or external systems without exposing private internal machine states:
- **Explicit Ownership (`serves` vs `uses`):** Exactly one server context `serves: protocol hub`; any number of clients/doors (`desktop`, `ios`, `agent_mcp`) `uses: protocol hub`.
- **Commands (`idempotent_by: <field>`):** Explicit reply path (`ok` | `rejected` | `unconfirmed`), explicit idempotency key field, and automatic rejection when a command is invalid in the current public phase (never silently ignored).
- **Queries (read-only):** Static `reaches` check forbidding `db_write` and `budget`.
- **Projection & Channel Streams:** Explicit revision + server incarnation cursors, bounded replay ring (`on_lag: reset | drop_oldest`), verified `caller` passed to every handler, and automatic stream closure when `auth` revokes an actor.
- **Public Introspection:** Exposing `hub.protocol.machine` lets external apps and AI agents discover every valid operation, error variant, and legal call sequence (session types) with zero hallucinated API calls.

## 2. Crash-Safe Backend Machines (Rust)

Persisted backend machines require solving **four hard distributed invariants** before they earn their weight over native Rust enums + `shared/rust/durable`:
1. **Per-instance serialized execution** (never one global FIFO lock per context).
2. **Transactional Outbox + Inbox Dedupe + Durable Timers:** State transitions, outbound `pub fact`s, effect launch tickets, and `after` deadlines must commit in the **same DB transaction** so a crash between commit and dispatch never deadlocks a machine.
3. **Mandatory `on restarted` rule:** Every non-terminal persisted state must declare how it recovers after a process restart (e.g., resume, re-verify, or roll back to `held`).
4. **Pure `on_exit` vs. I/O cleanup:** `on_exit` stays pure; external cleanup (revoking tokens, flushing checkpoints) runs through durable outbox/reconciler tasks.

## 3. Durable Fan-Out Pipelines (`workflow`)
Compiling 1-to-N crash-recoverable fan-out/fan-in pipelines (`discover → fetchSource → on_settled`) onto `shared/rust/durable` with explicit `cancel_on:`, retry/backoff policy, versioned rollout draining, and activity-level idempotency (Root Signal `investigations`, Omono `rollups`).

## 4. Advisory Topology & Cloud Scaling Hints (`topology.json`)
Declaring logical `service`s (`stateless`, `sharded(key)`, `worker_pool`, `singleton`) and allowed `link`s in `workspace.machine` to export **advisory** `topology.json` manifests (consumed by CDK/Terraform/K8s alongside `infra/prod.toml`)—keeping physical VPCs, IAM, shard lease protocols, and autoscaling policies in audited operational specs rather than pretending labels alone guarantee distributed correctness.

## 5. Additional Targets, Guided Decoding & Visual Map
- **Swift emitter & expanded Rust target** (`--emit swift`, plus multi-machine/resource/cross-context lowering for `--emit rust`).
- **FSM-Guided Decoding (XGrammar / Outlines):** Feeding `.machine`'s closed EBNF directly into LLM logit-masking so AI generates 100% syntactically valid `.machine` files on shot 1.
- **3-Zoom Visual Map (Dotwork Studio / Mothership Surface):** Zoom 0 service/context topology, Zoom 1 Samek Linear Statechart (zero stored 2D coordinates), Zoom 2 live `.pc` artboard playback + counterexample replay.

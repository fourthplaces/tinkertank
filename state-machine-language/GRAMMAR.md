# `.machine` v0 Closed Grammar & Runtime Semantics

> **Parser-Ready Contract:** Every lexical token and syntactic nonterminal used in [`EXAMPLES.md`](./EXAMPLES.md) is formally defined below. Zero undefined nonterminals, zero expressions, zero UI or target-language keywords.

---

## 1. Lexical Grammar

```ebnf
Whitespace  := [ \t\r\n]+ ;
LineComment := "//" [^\n]* ;                     (* discarded by lexer *)

Ident       := [a-zA-Z_] [a-zA-Z0-9_]* ;
IntLit      := [0-9]+ ;
FloatLit    := [0-9]+ "." [0-9]+ ;
DurationLit := [0-9]+ ( "ms" | "s" | "m" | "h" ) ;
BoolLit     := "true" | "false" ;
StringLit   := '"' ( [^"\\] | '\\' [ntr"\\] )* '"' ;

(* Reserved keywords — cannot be used as plain Ident unless escaped *)
Keyword     := "workspace" | "layers" | "not_there_yet" | "allow_once" | "reason"
             | "context" | "layer" | "allow" | "reaches" | "in" | "pub" | "fact"
             | "struct" | "enum" | "ephemeral" | "machine"
             | "data" | "states" | "initial" | "terminal" | "on" | "on_enter"
             | "on_exit" | "after" | "emit" | "enter" | "property" | "view"
             | "reads" | "effect" | "concurrency" | "latest" | "leading"
             | "leading_by" | "queue_by" | "uses" | "emits" | "ok" | "fail"
             | "resource" | "each" | "stay" | "null" | "true" | "false" ;
```

---

## 2. Syntactic Grammar (Closed EBNF)

```ebnf
File          := Workspace | Context ;

(* ---- Workspace (Module DAG & Shrinking Debt Ratchet) ---- *)
Workspace     := "workspace" Ident "{"
                   "layers" "[" IdentList "]"
                   NotThereYet?
                 "}" ;

NotThereYet   := "not_there_yet" "{" AllowOnce* "}" ;
AllowOnce     := "allow_once" StringLit "->" Ident StringLit "reason" StringLit ;

(* ---- Context (Bounded DDD Module) ---- *)
Context       := "context" Ident "("
                   "layer:" Ident
                   ("," "allow:" "[" IdentList "]")?
                   ("," "reaches:" "[" IdentList "]")?
                 ")" "{"
                   ContextItem*
                 "}" ;

ContextItem   := TypeDecl | InFact | PubFact | Machine | View | Effect | Resource ;

TypeDecl      := StructDecl | EnumDecl ;
StructDecl    := "struct" Ident "{" FieldList? "}" ;
EnumDecl      := "enum" Ident "{" EnumVariant (","? EnumVariant)* ","? "}" ;
EnumVariant   := Ident ( "(" FieldList ")" )? ;

InFact        := "in" Ident ( "(" FieldList ")" )? ;
PubFact       := "pub" "fact" Ident ( "(" FieldList ")" )? ;

(* ---- Machine (Hierarchical Statechart) ---- *)
Machine       := "ephemeral"? "machine" Ident "{"
                   ("data" "{" FieldList? "}")?
                   Transition*                           (* root transitions: valid from ANY state *)
                   ("states" "initial" Ident "{" State+ "}")?
                   PropertyDecl*
                 "}" ;

State         := Ident ( "(" FieldList ")" )? "terminal"? ( "{" StateMember* "}" )? ;
StateMember   := ("on_enter" HookOrEmit)
               | ("on_exit"  HookOrEmit)
               | Timer
               | Transition
               | State ;                                 (* nested substate; composite states MUST declare `initial` *)

(* Composite states with child `State`s must include `"initial" Ident` as their first StateMember: *)
CompositeInit := "initial" Ident ;

HookOrEmit    := Ident | ( "emit" "pub" Ident ( "(" ArgList? ")" )? ) ;

Timer         := "after" DurationLit "->" TargetUnion ;
Transition    := "on" EventPat ( "->" TargetUnion )? ;

TargetUnion   := TargetBranch ( "|" TargetBranch )* ;
TargetBranch  := "stay"
               | ( StatePath ( "(" ArgList? ")" )? ( "emit" "pub" Ident ( "(" ArgList? ")" )? )? ) ;

PropertyDecl  := "property" StringLit ;

(* ---- Views (Explicit Return Types!) ---- *)
View          := "pub"? "view" Ident ":" TypeRef "reads" ReadPath ("," ReadPath)* ;
ReadPath      := Ident "." StatePath ( "." "{" IdentList "}" )? ;

(* ---- Effects (Cancellable Edge-Triggered Tasks) ---- *)
Effect        := "effect" Ident "("
                   ("in:" StatePath ",")?
                   ("concurrency:" Concurrency ",")?
                   "uses:" "[" IdentList "]"
                 ")" "{"
                   "on" TriggerPat
                   ("emits" EmitList)?                   (* optional streaming progress *)
                   "ok"   "(" FieldList? ")"             (* mandatory success termination *)
                   "fail" "(" FieldList? ")"             (* mandatory failure termination *)
                 "}" ;

Concurrency   := "latest" | "leading" | ( "leading_by" Ident ) | ( "queue_by" Ident ) ;

(* ---- Resources (Keyed Level-Triggered Subscriptions) ---- *)
Resource      := "resource" Ident "("
                   ("in:" StatePath ",")?
                   ("each:" "view." Ident ",")?          (* view must return `Key[]` where `Key` is string/u64 or struct with `id: string` *)
                   "uses:" "[" IdentList "]"
                 ")" "{"
                   "emits" EmitList
                 "}" ;

(* ---- Shared Nonterminals ---- *)
IdentList     := Ident ("," Ident)* ","? ;
FieldList     := Field (","? Field)* ","? ;
Field         := Ident ":" TypeRef ( "=" Literal )? ;

TypeRef       := UnionType ;
UnionType     := AtomType ( "|" AtomType )* ;
AtomType      := PrimaryType ("?" | "[]")* ;             (* tightest precedence: `T?`, `T[]` bind before `|` *)
PrimaryType   := "string" | "bool" | "i64" | "u64" | "f64" | "bytes"
               | "Map" "<" TypeRef "," TypeRef ">"
               | StringLit                               (* string-literal singleton type *)
               | QualifiedIdent ;

QualifiedIdent := Ident ("." Ident)? ;

Literal       := StringLit | IntLit | FloatLit | BoolLit | "null" | "[]" | "{}" ;

EventPat      := EventRef ( "|" EventRef )* ;
TriggerPat    := TriggerAtom ( "|" TriggerAtom )* ;
TriggerAtom   := ( "enter" StatePath ) | EventRef ;

EventRef      := ( Ident "/" Ident )                     (* cross-context `pub fact`: context/fact *)
               | ( Ident "." Ident )                     (* local effect/resource: name.ok | name.fail | name.variant *)
               | Ident ;                                 (* local `in` fact *)

EmitList      := EmitVariant ( "|" EmitVariant )* ;
EmitVariant   := Ident ( "(" FieldList? ")" )? ;

StatePath     := Ident ("." Ident)* ;
ArgList       := Ident ("," Ident)* ","? ;               (* positional or named bindings verified against target fields *)
```

---

## 3. Exact Static Rules (`machine check` — Compile-Time Rejections)

These rules prevent the exact deadlocks and races exposed during blind dual-model review:

1. **Initial state constructibility:** Every `initial` state (at machine root or inside any composite state) must have **zero required parameters without defaults**.
2. **Effect scope confinement (kills self-cancelling deadlocks):**
   - Events emitted by an `effect` (`eff.ok`, `eff.fail`, `eff.<progress>`) may **only** be handled inside its declared `in:` state (or a substate of `in:`).
   - A transition triggered by an `effect`'s progress event (`eff.<progress>`) **cannot** exit `eff`'s `in:` scope (compiler rejects self-cancelling happy paths!).
3. **Zero dead wires & zero orphan events:**
   - Every local `in` fact, `effect` (`ok`, `fail`, `emits`), and `resource` (`emits`) must have **≥ 1 handler** in a reachable state.
   - Every referenced `context/fact`, `view.*`, `TypeRef`, and `StatePath` must resolve cleanly.
4. **Strict layer & dependency DAG:**
   - `layers [lowest, ..., highest]` defines an acyclic partial order; `context` `allow` edges may only point to the **same or lower** layer.
   - Cross-context causal cycles (`A emits f1 -> B emits f2 -> A emits f1`) are compile errors.
5. **View & Resource Key typing:**
   - Every `view` declares an explicit return `TypeRef`.
   - Every `resource` `each: view.X` requires `view.X` to return `K[]` where `K` is either a primitive (`string` | `u64`) or a `struct` with a stable `id: string` field (key equality compares `id`, never JS object reference identity!).
6. **Composite state & handler precedence:**
   - Leaf states take priority over ancestor superstates, which take priority over root transitions (standard Harel/Samek semantics).
   - Duplicate `on <event>` within the same state is a compile error.
   - Self-transitions (`connecting -> connecting`) are **external** (run `on_exit` → allocate new activation ID → run `on_enter` → abort previous `in: connecting` work). Passive in-state listeners (`on <event>` with no `->`) are **internal** (keep activation ID, keep scoped work alive).
7. **Target constructor binding:**
   - Single-target transitions (`-> target(a, b)`) bind arguments **strictly by field name** (from current state fields + event fields; ambiguity between state and event field name is a compile error requiring a pure branch handler).
   - Multi-target transitions (`-> A | B | stay`) delegate branch choice to a generated `next.A({...}) | next.B({...}) | next.stay()` return type in `*.pure.*` (zero undeclared `stay` backdoors!).
   - Per-branch `emit pub F` binds strictly to that specific branch; for shared exit/entry facts, use `on_enter` / `on_exit`.

---

## 4. Exact v0 Runtime Semantics

### 4.1 Per-Context FIFO Run-to-Completion
- Each `context` executes events through a strict FIFO queue. Re-entrant dispatches (e.g., `on_enter emit pub ...`) enqueue in deterministic order so all listeners observe one total causal order.
- Unhandled active-launch events (an event arriving in a state with no matching `on` clause) are **safely ignored** (logged in dev trace, never throws).

### 4.2 Launch-Token Fencing (Replaces Scalar State Epochs!)
A single scalar state epoch breaks nested states, `concurrency: latest`, and keyed resource replacement. Instead, the runtime assigns **three monotonic IDs**:
1. **`activationId`** — unique per active state node in the HSM stack (`running` and `running.streaming` have distinct activation IDs; leaving `running.streaming` invalidates `running.streaming` without disturbing `running`!).
2. **`launchId`** — unique per `effect` invocation (invalidated immediately when superseded by `concurrency: latest` OR when its `in:` state's `activationId` exits!).
3. **`handleId` + attached `key`** — unique per keyed `resource` instance. Every `emit` from a `resource` automatically carries `{ key, ...payload }` and is dropped if `handleId` was revoked/replaced.

**Result:** A late snapshot from Thread A (after `threadSelected` switched `each:` to Thread B while staying inside `active`) has a revoked `handleId` **and** carries `ev.key = threadA`—making Thread A → Thread B corruption structurally impossible.

### 4.3 Resource Cleanup Race Guarantee
- Resource implementations return a cleanup function `() => void | Promise<void>`.
- If a resource's key disappears (or its `in:` state exits) while its `async` startup is still awaiting, the reconciler marks `handleId` revoked immediately (suppressing all future `emit`s) and invokes the returned cleanup as soon as startup resolves.

### 4.4 State-Scoped Timers (`after <duration> -> <target>`)
- Scheduled through the injected `ClockPort` on entering the state and bound to that state's `activationId`.
- Automatically cancelled on state exit; advances deterministically under a fake clock in `machine verify`.

### 4.5 Purity & Capability Walls (`machine check`)
Every context has **1 map + 2 native files**:
- `<name>.machine` — the bones
- `<name>.gen.ts` — generated types, transition runner, launch-fenced reconciler, and headless `<name>.views.*` + `<name>.in.*`
- `<name>.pure.ts` — pure state handlers, views, and `property` predicates (AST-checked: zero `fetch`, `EventSource`, `WebSocket`, `localStorage`, `setTimeout`, `Date.now`, `Math.random`, `as any`, `as unknown as`, empty `catch {}`, or non-allowed imports)
- `<name>.io.ts` — effects & resources receiving **only** declared `uses: [...]` ports + typed `ok()` / `fail()` / `emit.*()` helpers. Both TS (`--emit ts`) and future Rust (`--emit rust`) generate a thin **`IoRunner`** helper owning `AbortController`/`CancellationToken` maps and `launchId`/`handleId` stamping—so user/LLM I/O code never touches raw launch tokens or manual cancel maps, while state stays a plain value (zero `World` runtime).

*(Closed-world rule: every `.ts` file inside `contexts/` must belong to a declared context; unlisted files fail `machine check`.)*

---

## 5. Honest Verification & Diffing (`machine check` / `verify` / `diff`)

```bash
machine build --emit ts              # emits *.gen.ts
machine check                        # parse + link + scope rules + AST purity & closed-world file lock
machine verify                       # HSM reachability + 10k seeded property fuzzer + vacuity/mutation check
machine diff --git-base origin/main  # Linear Statechart diff + EVERY changed pure/io/property slot
machine view contexts/hub/hub.machine # renders Samek Linear Statechart outline
```

- **No misleading empty diffs:** `machine diff --git-base` always lists **both** `.machine` behavioral diffs **and** every modified handler/view/effect/property in `*.pure.ts` and `*.io.ts`.
- **Anti-tautology guard on `property` tests:** `machine verify` tracks how often each `property` guard actually triggers during chaos fuzzing and fails any `property` that is **vacuously true** (never exercised or passes under seeded state mutations).
- **No false liveness proofs:** `property` predicates check safety properties over `(before, after, event)` across deterministic chaos runs (including fake-clock timer expiry and simulated effect failures); temporal "eventually" claims are not claimed as proven.

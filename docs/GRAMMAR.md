# `.machine` v0.2 Grammar & Static Rules

> **Design rule:** Every construct below earns its place across 45+ live production contexts (Mothership + Dotwork). Zero expression language inside `.machine` — real domain logic lives in `*.pure.ts` / `*.pure.rs` or pure `kernels`. Zero `any`, zero `unsafe`, zero ambient I/O.

---

## 1. File Kinds

A `.machine` file contains **one** top-level declaration:

1. **`workspace <name> { ... }`** — architectural layer DAG.
2. **`types <name> { ... }`** — workspace-shared pure types (`struct`, `enum`, `value type`).
3. **`context <name> (...) { ... }`** — one bounded behavioral unit (types, facts, machines, views, effects, resources).

---

## 2. EBNF Grammar

```ebnf
File          := WorkspaceDecl | TypesDecl | ContextDecl ;

WorkspaceDecl := "workspace" Ident "{" "layers" "[" IdentList "]" "}" ;

TypesDecl     := "types" Ident "{" TypeDecl* "}" ;

ContextDecl   := "context" Ident "(" ContextAttr ("," ContextAttr)* ","? ")" "{" ContextItem* "}" ;
ContextAttr   := "layer"   ":" Ident
               | "allow"   ":" "[" IdentList? "]"
               | "reaches" ":" "[" IdentList? "]"
               | "kernels" ":" "[" IdentList? "]" ;

ContextItem   := TypeDecl | InFact | CommandDecl | PubFact | MachineDecl | ViewDecl | EffectDecl | ResourceDecl ;

TypeDecl      := StructDecl | EnumDecl | ValueImport ;
StructDecl    := "struct" Ident "{" FieldList? "}" ;
EnumDecl      := "enum" Ident "{" EnumVariant ("," EnumVariant)* ","? "}" ;
EnumVariant   := Ident ("(" FieldList? ")")? ;
ValueImport   := "value" "type" Ident "from" StringLit ;

InFact        := "privileged"? "in" Ident ("(" FieldList? ")")? ;
CommandDecl   := "privileged"? "command" Ident ("(" FieldList? ")")? ("when" Ident ("." Ident)?)? ;
PubFact       := "pub" "fact" Ident ("(" FieldList? ")")? ;

MachineDecl   := "ephemeral"? "machine" Ident ("(" "each" Ident ":" TypeRef ")")? "{" MachineItem* "}" ;
MachineItem   := DataBlock | RootTrans | StatesBlock | PropertyDecl ;
DataBlock     := "data" "{" FieldList? "}" ;
StatesBlock   := "states" "initial" Ident "{" StateDecl* "}" ;
PropertyDecl  := "property" StringLit ;

StateDecl     := Ident ("(" FieldList? ")")? ("{" StateItem* "}")? ;
StateItem     := "initial" Ident
               | "on_enter" ("emit" "pub" Ident ("(" IdentList? ")")? | SetClause | Ident)
               | "on_exit"  "emit" "pub" Ident ("(" IdentList? ")")?
               | TimerDecl
               | Transition
               | StateDecl ;

TimerDecl     := "after" (DurationLit | Ident) "->" TargetUnion ;
Transition    := "on" EventRef ("|" EventRef)* ("when" Ident ("." Ident)?)? ("->" TargetUnion | SetClause?) ;
RootTrans     := Transition ;

TargetUnion   := TargetBranch ("|" TargetBranch)* ;
TargetBranch  := "stay" SetClause? EmitPubClause? SetClause?
               | StatePath ("(" IdentList? ")")? SetClause? EmitPubClause? SetClause? ;
EmitPubClause := "emit" "pub" Ident ("(" IdentList? ")")? ;

SetClause     := "set" "{" (Ident ":" SetValue ","?)* "}" ;
SetValue      := "ev" "." Ident | "state" "." Ident | "data" "." Ident | Literal ;

ViewDecl      := "pub"? "view" Ident ":" TypeRef "reads" ReadPath ("," ReadPath)* ;
ReadPath      := Ident "/" Ident                                        /* cross-context pub view */
               | Ident ("." StatePath ("." "{" IdentList "}")?)? ;      /* local machine or state */

EffectDecl    := "effect" Ident "(" EffectAttr ("," EffectAttr)* ","? ")" "{" EffectItem* "}" ;
EffectAttr    := "in" ":" StatePath
               | "concurrency" ":" ("latest" | "leading" | "leading_by" "(" Ident ")" | "queue_by" "(" Ident ")")
               | "deadline" ":" DurationLit
               | "uses" ":" "[" IdentList? "]" ;
EffectItem    := "on" ("enter" StatePath | EventRef)
               | "emits" Ident ("(" FieldList? ")")?
               | "ok"   "(" FieldList? ")"
               | "fail" "(" FieldList? ")" ;

ResourceDecl  := "resource" Ident "(" ResourceAttr ("," ResourceAttr)* ","? ")" "{" ResourceItem* "}" ;
ResourceAttr  := "in" ":" StatePath
               | "each" ":" "view" "." Ident
               | "uses" ":" "[" IdentList? "]" ;
ResourceItem  := "emits" Ident ("(" FieldList? ")")? ;

EventRef      := Ident "/" Ident    /* cross-context pub fact */
               | Ident "." Ident    /* effect.ok | effect.fail | effect.variant | resource.variant */
               | Ident ;            /* local `in` fact */

StatePath     := Ident ("." Ident)* ;
FieldList     := Field ("," Field)* ","? ;
Field         := Ident ":" TypeRef ("=" Literal)? ;
TypeRef       := TypeAtom ("|" TypeAtom)* ;
TypeAtom      := ("string" | "bool" | "i64" | "u64" | "f64" | "bytes" | StringLit
               |  ("Map" | "Record") "<" TypeRef "," TypeRef ">" | Ident) ("[" "]")* "?"? ;
Literal       := StringLit | IntLit | FloatLit | "true" | "false" | "null" | "[]" | "{}"
               | Ident "." Ident                                        /* unit enum variant */
               | Ident "(" (Ident ":" Literal ("," Ident ":" Literal)* ","?)? ")" ; /* struct init */
```

---

## 3. Uniform Generated TypeScript Shape (1 Rule for 1 or N Machines)

Every context emits the **exact same shape** regardless of whether it declares 1 machine or 5 orthogonal machines:

- **`PureContract`:** Always keyed by machine name (`{ guard: { idle: { ... }, properties: { ... } }, views: { ... } }`). Adding a 2nd machine later never breaks existing handlers or tests.
- **`Snapshot`:** Always `{ readonly <machine>: State | Record<string, State>; readonly <machine>Data: Data }`.
- **`initialData`:** Always `{ readonly <machine>?: Partial<Data> }`.
- **`views` pure fn:**
  - Single local machine read (`reads guard`): `(state, data[, kernels]) => Ret`
  - Multi-machine or cross-context read (`reads guard, probes, hub/status`): `(reads[, kernels]) => Ret`
- **Pure contexts (zero `effect`s and zero `resource`s):** Emit zero `IoContract`, zero `defineXIo`, zero `Ports`, and zero `io`/`ports` options on `createXContext`.
- **Keyed `each` contexts:** Expose `pruneIdle(): number` on `ContextHandle`; `ephemeral machine (each ...)` also auto-prunes idle instances after every step.
- **One snapshot reader:** `ctx.getSnapshot()` (memoized, React 19 `useSyncExternalStore`-safe).
- **One coordinator & lexical scopes:** `createMachineGroup({ clock })` owns the shared FIFO bus, clock, atomic `batch()`, cross-context `reads`, `inspect()`, 200-event flight recorder (`exportTrace()` / `replayTrace()`), and reverse-order `dispose()`. Passing both `group` and `clock` throws fast. Call `group.createScope({ id? })` for per-window / per-pane isolation: child scopes share the root clock, `batch()`, and bus cycle guard while resolving `reads` lexically (child shadows parent), isolating child `pub fact`s to their own subtree (parent facts still flow down), qualifying `instanceKey` as `<scopeId>/<context>` for multi-window traces/replay, and cascading `dispose()` cleanly.

---

## 4. Transition Inheritance & Expression-Free `set`

- **Parent & Root Inheritance:** Events bubble from active leaf state → parent compound states → machine root (`rootTransitions`); first match wins. Put shared exits/resets on the parent state or machine root rather than repeating them across sibling states.
- **Declarative `set { ... }`:** Supported on:
  - transitions (`on ev -> target set { ... }`),
  - explicit stays (`on ev -> stay set { ... }`),
  - passive in-state updates (`on ev set { ... }`),
  - state entry (`on_enter set { ... }`).
  When a transition's target and fields are fully determined by `set` / auto-bind, its handler in `*.pure.ts` / `*.pure.rs` becomes optional.

---

## 5. Static Checks (`machine check`)

1. **Workspace DAG:** Every `allow` edge respects `layers` order and has zero cycles; cross-context `pub fact`s and `pub view` reads require `allow`.
2. **Closed-World Scope:** Every `effect` / `resource` event is confined to its `in:` state; self-cancelling effect progress transitions are rejected; `reaches` capabilities are strictly enforced.
3. **Constructibility, Dead-Wire & Reachability:** Initial states/children cannot require undefaulted params; unreachable states, pointless self-transitions, and declared-but-never-emitted `pub fact`s are rejected; `extern type` is forbidden; `value type` forbids Node/IO modules.
4. **Type-Checked `set` & Defaults:** Every `set` target field and RHS (`ev.*`, `state.*`, `data.*`, literal) and every struct/enum default is checked against exact field types.
5. **Closed-World TS Guard (`--dir`):** Scans every file in the context directory — only `<ctx>.gen.ts`, `<ctx>.pure.ts`, `<ctx>.io.ts` (plus `types.gen.ts`) may exist. Bans `any`, `as`, `eval`, `fetch`, `Date.now`, `Math.random`, DOM/Node globals, timers, and top-level mutable state in `*.pure.ts`.
6. **Rust Emitter Honesty (`--emit rust`):** Emits `#![forbid(unsafe_code)]`, zero-dep pure step engine + `auto_verify` + exhaustive `bfs_verify`. Fails fast if a context uses features Rust doesn't lower yet (`>1 machine`, `kernels`, `resource`, cross-context `reads`).

---

## 6. CLI Commands

```bash
machine check [--dir <contexts_dir>] <file.machine...>
machine view <file.machine>
machine build --emit ts|rust [--runtime <import>] --out <dir> <file.machine...>
machine dev   --emit ts|rust [--runtime <import>] --out <dir> [--check-dir <dir>] [--interval-ms <ms>] <file.machine...>
```

Default `--runtime` is `@fourthplaces/machine-runtime`.

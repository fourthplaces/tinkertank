use std::fs;
use machine::ast::FileAst;
use machine::emit::{rust as emit_rust, ts as emit_ts};
use machine::{checker, parser, ts_guard, view};

/// Extract every ```text block starting with `workspace ` or `context ` from EXAMPLES.md!
fn extract_machine_blocks(md: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut in_text = false;
    let mut cur = String::new();
    for line in md.lines() {
        if line.trim() == "```text" {
            in_text = true;
            cur.clear();
        } else if in_text && line.trim() == "```" {
            in_text = false;
            let trimmed = cur.trim();
            if trimmed.starts_with("workspace ") || trimmed.starts_with("context ") {
                blocks.push(cur.clone());
            }
        } else if in_text {
            cur.push_str(line);
            cur.push('\n');
        }
    }
    blocks
}

#[test]
fn golden_examples_md_parses_and_checks_cleanly() {
    let md = include_str!("../../../docs/EXAMPLES.md");
    let blocks = extract_machine_blocks(md);
    assert_eq!(blocks.len(), 5, "expected workspace + hubClient + airail + canvasTool + dropdown blocks in EXAMPLES.md");

    let mut ws = None;
    let mut ctxs = Vec::new();
    for (idx, b) in blocks.iter().enumerate() {
        match parser::parse_file(b) {
            Ok(FileAst::Workspace(w)) => ws = Some(w),
            Ok(FileAst::Types(_)) => {}
            Ok(FileAst::Context(c)) => ctxs.push(c),
            Err(e) => panic!("EXAMPLES.md block #{idx} failed to parse: {e}\n---\n{b}"),
        }
    }

    let diags = checker::check_all(ws.as_ref(), &[], &ctxs);
    assert!(diags.is_empty(), "EXAMPLES.md failed machine check:\n{}", diags.iter().map(|d| d.to_string()).collect::<Vec<_>>().join("\n"));

    // Verify Samek Linear Statechart renders cleanly for every context
    for c in &ctxs {
        let chart = view::render_linear_statechart(c);
        assert!(chart.contains(&format!("context {}", c.name)));
    }
}

#[test]
fn rejects_self_cancelling_effect_deadlock_from_red_team_finding_1() {
    let src = r#"
        context payments (layer: domain, reaches: [db]) {
          in started
          machine pay {
            states initial held {
              held {
                on claimAndRun.claimed -> running
              }
              running {
                on claimAndRun.ok -> settled
                on claimAndRun.fail -> held
              }
              settled {}
            }
          }
          effect claimAndRun (in: held, concurrency: leading, uses: [db]) {
            on started
            emits claimed
            ok ()
            fail (reason: string)
          }
        }
    "#;
    let FileAst::Context(c) = parser::parse_file(src).expect("should parse") else { panic!() };
    let diags = checker::check_all(None, &[], &[c]);
    let joined = diags.iter().map(|d| d.to_string()).collect::<Vec<_>>().join("\n");
    assert!(joined.contains("self-cancelling effect"), "expected self-cancelling effect error, got:\n{joined}");
    assert!(joined.contains("scope violation"), "expected scope violation error, got:\n{joined}");
}

#[test]
fn rejects_approval_exiting_stream_adapter_scope_from_red_team_finding_2() {
    let src = r#"
        context runs (layer: domain, reaches: [runtime]) {
          in start
          in approved
          machine run {
            states initial idle {
              idle { on start -> running }
              running {
                initial streaming
                streaming {
                  on streamAdapter.approval -> waitingApproval
                  on streamAdapter.ok -> idle
                  on streamAdapter.fail -> idle
                }
                waitingApproval {
                  on approved -> streaming
                }
              }
            }
          }
          effect streamAdapter (in: running.streaming, concurrency: leading, uses: [runtime]) {
            on enter running.streaming
            emits approval
            ok ()
            fail (msg: string)
          }
        }
    "#;
    let FileAst::Context(c) = parser::parse_file(src).expect("should parse") else { panic!() };
    let diags = checker::check_all(None, &[], &[c]);
    let joined = diags.iter().map(|d| d.to_string()).collect::<Vec<_>>().join("\n");
    assert!(joined.contains("self-cancelling effect"), "expected self-cancelling effect error, got:\n{joined}");
}

#[test]
fn rejects_orphan_event_and_unconstructible_initial_state() {
    let src = r#"
        context bad (layer: domain, reaches: [net]) {
          in unusedFact
          machine m {
            states initial boot {
              boot(requiredUrl: string)
            }
          }
        }
    "#;
    let FileAst::Context(c) = parser::parse_file(src).expect("should parse") else { panic!() };
    let diags = checker::check_all(None, &[], &[c]);
    let joined = diags.iter().map(|d| d.to_string()).collect::<Vec<_>>().join("\n");
    assert!(joined.contains("orphan/unhandled event 'unusedFact'"), "got:\n{joined}");
    assert!(joined.contains("required parameter 'requiredUrl' with no default"), "got:\n{joined}");
}

#[test]
fn rejects_cross_context_causal_cycle() {
    let a = r#"
        context a (layer: domain, allow: [b]) {
          pub fact ping
          machine m {
            states initial s {
              s {
                on b/pong -> s emit pub ping
              }
            }
          }
        }
    "#;
    let b = r#"
        context b (layer: domain, allow: [a]) {
          pub fact pong
          machine m {
            states initial s {
              s {
                on a/ping -> s emit pub pong
              }
            }
          }
        }
    "#;
    let FileAst::Context(ca) = parser::parse_file(a).unwrap() else { panic!() };
    let FileAst::Context(cb) = parser::parse_file(b).unwrap() else { panic!() };
    let diags = checker::check_all(None, &[], &[ca, cb]);
    let joined = diags.iter().map(|d| d.to_string()).collect::<Vec<_>>().join("\n");
    assert!(joined.contains("causal cycle"), "expected causal cycle error, got:\n{joined}");
}

#[test]
fn rejects_resource_with_non_keyed_struct_view() {
    let src = r#"
        context badRes (layer: domain, reaches: [host]) {
          struct NoId { url: string }
          machine m {
            states initial on {
              on { on r.ping }
            }
          }
          view items: NoId[] reads m.on
          resource r (in: on, each: view.items, uses: [host]) {
            emits ping
          }
        }
    "#;
    let FileAst::Context(c) = parser::parse_file(src).unwrap() else { panic!() };
    let diags = checker::check_all(None, &[], &[c]);
    let joined = diags.iter().map(|d| d.to_string()).collect::<Vec<_>>().join("\n");
    assert!(joined.contains("must return string[]/u64[] or Struct[] with an `id: string` field"), "got:\n{joined}");
}

#[test]
fn rejects_extern_type_escape_hatch() {
    let src = r#"
        context sneaky (layer: domain) {
          extern type RawHandle
          machine m { states initial idle { idle } }
        }
    "#;
    let err = parser::parse_file(src).expect_err("extern type must be rejected");
    assert!(err.contains("'extern type' is forbidden in v0"), "got: {err}");
}

#[test]
fn emitted_typescript_contains_zero_any_escape_hatches() {
    let md = include_str!("../../../docs/EXAMPLES.md");
    let blocks = extract_machine_blocks(md);
    let mut ctxs = Vec::new();
    for b in &blocks {
        if let Ok(FileAst::Context(c)) = parser::parse_file(b) {
            ctxs.push(c);
        }
    }
    for c in &ctxs {
        let gen = emit_ts::emit_ts_context(c, &ctxs, &[], "../../runtime/index.ts");
        let viols = ts_guard::check_ts_source(&format!("{}.gen.ts", c.name), &c.name, ts_guard::FileRole::Gen, &gen);
        assert!(
            viols.is_empty(),
            "generated {}.gen.ts failed ts_guard:\n{}",
            c.name,
            viols.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n")
        );
    }
}

#[test]
fn ts_guard_blocks_all_purity_and_type_escape_hatches() {
    let bad_pure = r#"
        // @ts-ignore
        import { leak } from './shadow.ts';
        export const bad = async (x: any) => {
          const y = x as unknown as number;
          try {
            await fetch('/hack');
            setTimeout(() => {}, 10);
            return Date.now() + Math.random() + eval('1') + y + leak();
          } catch (e) {}
        };
    "#;
    let viols = ts_guard::check_ts_source("hubClient.pure.ts", "hubClient", ts_guard::FileRole::Pure, bad_pure);
    let joined = viols.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n");
    for expected in [
        "@ts-ignore",
        "forbidden import './shadow.ts'",
        "forbidden async/promise primitive `async`",
        "forbidden type escape `any`",
        "forbidden cast escape `as unknown`",
        "forbidden impure/ambient identifier `fetch`",
        "forbidden impure/ambient identifier `setTimeout`",
        "forbidden impure/ambient identifier `Date`",
        "forbidden nondeterministic `Math.random`",
        "forbidden dynamic code execution identifier `eval`",
        "forbidden empty `catch {}`",
    ] {
        assert!(joined.contains(expected), "missing expected violation '{expected}' in:\n{joined}");
    }

    let bad_io = r#"
        import { defineAirailIo } from './gen/airail.gen.ts';
        import { sideDoor } from './rogue.ts';
        export const io = defineAirailIo({
          effects: {
            async refreshStatus(_ev, { ok }) {
              await fetch('/bypass');
              try { sideDoor(); } catch {}
              return ok(true, []);
            }
          }
        });
    "#;
    let io_viols = ts_guard::check_ts_source("airail.io.ts", "airail", ts_guard::FileRole::Io, bad_io);
    let io_joined = io_viols.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n");
    assert!(io_joined.contains("forbidden value import './rogue.ts'"), "got:\n{io_joined}");
    assert!(io_joined.contains("forbidden ambient I/O global `fetch`"), "got:\n{io_joined}");
    assert!(io_joined.contains("forbidden empty `catch {}`"), "got:\n{io_joined}");
}

#[test]
fn ts_guard_enforces_closed_world_directory_lock() {
    let tmp = std::env::temp_dir().join(format!("machine-closed-world-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).unwrap();
    fs::write(tmp.join("hubClient.pure.ts"), "import { defineHubClientPure } from './hubClient.gen.ts';\nexport const p = defineHubClientPure;\n").unwrap();
    fs::write(tmp.join("rogueHelper.ts"), "export const bypass = () => fetch('/x');\n").unwrap();

    let src = include_str!("../../../examples/hub.machine");
    let FileAst::Context(hub) = parser::parse_file(src).unwrap() else { panic!() };
    let viols = ts_guard::check_context_dir(&tmp, &[hub]);
    let _ = fs::remove_dir_all(&tmp);

    assert_eq!(viols.len(), 1, "expected exactly 1 closed-world violation, got: {viols:?}");
    assert!(viols[0].message.contains("unlisted code file 'rogueHelper.ts'"));
}

#[test]
fn shared_types_machine_links_and_emits_zero_any_types_gen() {
    let types_src = r#"
        types shared {
          struct Hold { id: string, host: string }
        }
    "#;
    let ctx_src = r#"
        context guard (layer: domain, reaches: [host]) {
          in gotHolds(holds: Hold[])
          machine m {
            states initial idle {
              idle(holds: Hold[] = []) {
                on gotHolds
              }
            }
          }
        }
    "#;
    let FileAst::Types(tf) = parser::parse_file(types_src).unwrap() else { panic!() };
    let FileAst::Context(c) = parser::parse_file(ctx_src).unwrap() else { panic!() };
    let diags = checker::check_all(None, &[tf.clone()], &[c.clone()]);
    assert!(diags.is_empty(), "diags: {diags:?}");
    let tgen = emit_ts::emit_ts_types(&[tf.clone()]);
    assert!(tgen.contains("export interface Hold"));
    let cgen = emit_ts::emit_ts_context(&c, &[c.clone()], &[tf], "../runtime.ts");
    assert!(cgen.contains("import type { Hold } from './types.gen.ts';"));
    assert!(ts_guard::check_ts_source("types.gen.ts", "types", ts_guard::FileRole::Gen, &tgen).is_empty());
    assert!(ts_guard::check_ts_source("guard.gen.ts", "guard", ts_guard::FileRole::Gen, &cgen).is_empty());
}

#[test]
fn ts_guard_blocks_top_level_mutable_state_but_allows_local_let() {
    let bad = r#"
        import { defineDropdownPure } from './dropdown.gen.ts';
        let hiddenCounter = 0;
        const secretCache = new Map<string, number>();
        export const p = defineDropdownPure;
    "#;
    let viols = ts_guard::check_ts_source("dropdown.pure.ts", "dropdown", ts_guard::FileRole::Pure, bad);
    let joined = viols.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n");
    assert!(joined.contains("forbidden top-level mutable `let` binding"), "got:\n{joined}");
    assert!(joined.contains("forbidden top-level mutable object `new Map`"), "got:\n{joined}");

    let ok = r#"
        import { defineDropdownPure } from './dropdown.gen.ts';
        const LIMIT = 10;
        export const p = defineDropdownPure({
          open: {
            arrowMoved: (s, ev) => {
              let idx = s.highlighted + ev.delta;
              if (idx < 0) idx = LIMIT;
              s.highlighted = idx;
            },
          },
        });
    "#;
    let ok_viols = ts_guard::check_ts_source("dropdown.pure.ts", "dropdown", ts_guard::FileRole::Pure, ok);
    assert!(ok_viols.is_empty(), "expected local `let` inside fn to be allowed, got: {ok_viols:?}");
}

#[test]
fn emit_ts_requires_declared_ports_and_auto_binds_parent_fields() {
    let dropdown_src = include_str!("../../../examples/dropdown.machine");
    let FileAst::Context(dd) = parser::parse_file(dropdown_src).unwrap() else { panic!() };
    let dd_ts = emit_ts::emit_ts_context(&dd, &[dd.clone()], &[], "../../runtime/index.ts");
    // `closed -> open(itemCount)` should be auto-bound from `triggerClicked(itemCount)`!
    assert!(dd_ts.contains("readonly 'closed'?:"), "expected closed to be auto-bound optional in:\n{dd_ts}");
    assert!(dd_ts.contains("readonly inspect: () => ContextInspection;"));
    assert!(dd_ts.contains("readonly group?: MachineGroup;"));

    let airail_src = include_str!("../../../examples/airail.machine");
    let FileAst::Context(ar) = parser::parse_file(airail_src).unwrap() else { panic!() };
    let ar_ts = emit_ts::emit_ts_context(&ar, &[ar.clone()], &[], "../../runtime/index.ts");
    // Declared `reaches: [host]` must be non-optional in both Ports and createAirailContext!
    assert!(ar_ts.contains("readonly host: unknown;"), "expected required host port in:\n{ar_ts}");
    assert!(ar_ts.contains("readonly ports: TPorts;"), "expected required ports arg in:\n{ar_ts}");
}

#[test]
fn emit_rust_generates_sibling_builders_keyed_machine_and_auto_verify() {
    let keyed_src = r#"
        context runs (layer: domain, reaches: [runtime]) {
          in started(runId: string)
          in paused(reason: string)
          in resumed
          in cancelled
          machine run (each threadId: string) {
            states initial idle {
              idle {
                on started -> active
              }
              active(runId: string) {
                initial streaming
                on_enter recordStart
                on cancelled -> idle
                streaming {
                  on paused -> waiting
                }
                waiting(reason: string) {
                  on resumed -> streaming
                }
              }
            }
            property "cancelled always returns to idle"
          }
          pub view isRunning: bool reads run
        }
    "#;
    let FileAst::Context(c) = parser::parse_file(keyed_src).unwrap() else { panic!() };
    let rs = emit_rust::emit_rust_context(&c, &[c.clone()], &[]).expect("emit rust");
    assert!(rs.contains("pub fn to_active_waiting(&self, reason: String) -> Option<Self>"), "missing sibling builder:\n{rs}");
    assert!(rs.contains("pub fn to_active_streaming(&self) -> Option<Self>"), "missing sibling builder:\n{rs}");
    assert!(rs.contains("pub fn active_fields(&self) -> Option<RunsActiveFieldsRef<'_>>"), "missing compound fields ref:\n{rs}");
    assert!(rs.contains("pub fn active_fields_mut(&mut self) -> Option<RunsActiveFieldsMut<'_>>"), "missing compound fields mut:\n{rs}");
    assert!(rs.contains("fn on_idle_started(&self, _state: &mut RunsState, _data: &mut RunsData, run_id: &str) -> RunsActiveStreamingFields {"), "missing auto-bound on_idle_started:\n{rs}");
    assert!(rs.contains("fn property_0(&self, before: &RunsState, after: &RunsState, event: &RunsEvent) -> bool;"), "property_0 must be compile-time required:\n{rs}");
    assert_eq!(rs.matches("fn hook_record_start(").count(), 1, "on_enter hook must emit exactly once in Pure trait:\n{rs}");
    assert!(rs.contains("pure.hook_record_start(&mut self.state, &mut self.data);"), "on_enter hook must be called on enter:\n{rs}");
    assert!(!rs.contains("fn transition("), "untyped catch-all transition() must be gone:\n{rs}");
    assert!(rs.contains("fn view_is_running(&self, state: &RunsState, data: &RunsData) -> bool;"), "missing Rust pure view method:\n{rs}");
    assert!(rs.contains("pub fn view_is_running(&self, pure: &impl RunsPure) -> bool"), "missing Rust machine view method:\n{rs}");
    assert!(rs.contains("pub struct RunsKeyedMachine"), "missing KeyedMachine:\n{rs}");
    assert!(rs.contains("pub fn get(&self, key: &str)"), "missing &str get():\n{rs}");
    assert!(rs.contains("pub fn remove(&mut self, key: &str)"), "missing &str remove():\n{rs}");
    assert!(rs.contains("pub fn prune_idle(&mut self) -> usize"), "missing prune_idle():\n{rs}");
    assert!(rs.contains("pub fn step_fenced(&mut self, key: &str,"), "missing &str step_fenced():\n{rs}");
    assert!(rs.contains("pub fn auto_verify("), "missing Rust auto_verify chaos fuzzer:\n{rs}");
    assert!(rs.contains("pub fn bfs_verify("), "missing Rust exhaustive bfs_verify model checker:\n{rs}");
    assert!(rs.contains("pub struct RunsBfsReport"), "missing Rust BfsReport:\n{rs}");
    assert!(rs.contains("#![forbid(unsafe_code)]"), "generated Rust must forbid unsafe_code:\n{rs}");
    assert!(!rs.contains("unsafe ") && !rs.contains("unsafe{"), "generated Rust must never contain unsafe blocks!");
}

#[test]
fn direct_substate_entry_marks_ancestor_compound_reachable() {
    let src = r#"
        context installer (layer: domain, reaches: [runtime]) {
          in start(fast: bool)
          in cancel
          machine job (each jobId: string) {
            states initial idle {
              idle { on start -> active.preparing | active.installing }
              active {
                initial preparing
                on cancel -> idle
                on worker.ok -> done
                on worker.fail -> idle
                preparing {}
                installing {}
              }
              done { on cancel -> idle }
            }
          }
          effect worker (in: active, concurrency: leading, uses: [runtime]) {
            on enter active
            ok ()
            fail (msg: string)
          }
        }
    "#;
    let FileAst::Context(ctx) = parser::parse_file(src).expect("parse") else { panic!() };
    let diags = checker::check_all(None, &[], &[ctx]);
    assert!(diags.is_empty(), "direct substate entry must mark ancestor compound reachable: {diags:?}");
}

#[test]
fn rejects_pointless_self_transition_and_emits_rust_enums_and_dynamic_timers() {
    let pointless_src = r#"
        context ping (layer: domain) {
          in tapped
          machine p {
            states initial idle {
              idle { on tapped -> idle }
            }
          }
        }
    "#;
    let FileAst::Context(bad) = parser::parse_file(pointless_src).unwrap() else { panic!() };
    let bad_diags = checker::check_all(None, &[], &[bad]);
    assert!(
        bad_diags.iter().any(|d| d.message.contains("pointless self-transition")),
        "expected pointless self-transition error, got: {bad_diags:?}"
    );

    let enum_and_dyn_src = r#"
        context worker (layer: domain, reaches: [runtime]) {
          enum Phase { building, draining, swapping }
          in advance(phase: Phase)
          in dropped
          machine w {
            states initial ready {
              ready {
                on advance
                on dropped -> backoff
              }
              backoff(attempt: u64 = 1) {
                after retryDelayMs -> ready
                on dropped -> backoff
              }
            }
          }
        }
    "#;
    let FileAst::Context(good) = parser::parse_file(enum_and_dyn_src).unwrap() else { panic!() };
    let good_diags = checker::check_all(None, &[], &[good.clone()]);
    assert!(good_diags.is_empty(), "valid enum + dynamic timer should pass check: {good_diags:?}");
    let rs = emit_rust::emit_rust_context(&good, &[good.clone()], &[]).expect("emit rust");
    assert!(rs.contains("#[derive(Debug, Clone, Copy, PartialEq, Eq)]\npub enum Phase"), "unit enum must derive Copy:\n{rs}");
    assert!(rs.contains("phase: Phase"), "unit enum must pass by value:\n{rs}");
    assert!(rs.contains("fn timer_retry_delay_ms(&self, state: &WorkerState, data: &WorkerData) -> u64;"), "missing dynamic timer trait method:\n{rs}");
    assert!(rs.contains("pure.timer_retry_delay_ms(&self.state, &self.data)"), "missing dynamic timer call in enter_chain:\n{rs}");
    assert!(rs.contains("match (next_u64() as usize) % 3"), "auto_verify must synthesize all enum variants:\n{rs}");
}

#[test]
fn phase_a_value_type_struct_enum_defaults_and_rejects_empty_map_on_struct() {
    let types_src = r#"
        types shared {
          value type BookDocument from "@app/protocol"
          struct Camera { x: f64, y: f64, zoom: f64 }
          enum Tool { select, pan, draw(brush: string) }
        }
    "#;
    let ctx_src = r#"
        context canvas (layer: domain) {
          in panned(dx: f64, dy: f64)
          in toolPicked(tool: Tool)
          in docLoaded(doc: BookDocument)
          machine m {
            data {
              doc: BookDocument? = null
              camera: Camera = Camera(x: 0, y: 0, zoom: 1)
              tool: Tool = Tool.select
            }
            states initial active {
              active {
                on panned
                on toolPicked
                on docLoaded
              }
            }
          }
        }
    "#;
    let FileAst::Types(tf) = parser::parse_file(types_src).expect("parse types") else { panic!() };
    let FileAst::Context(c) = parser::parse_file(ctx_src).expect("parse ctx") else { panic!() };
    let diags = checker::check_all(None, &[tf.clone()], &[c.clone()]);
    assert!(diags.is_empty(), "expected clean check, got: {diags:?}");

    let types_ts = emit_ts::emit_ts_types(&[tf.clone()]);
    assert!(types_ts.contains("import type { BookDocument as _BookDocument } from '@app/protocol';"), "{types_ts}");
    assert!(types_ts.contains("export type BookDocument = Readonly<_BookDocument>;"), "{types_ts}");

    let ctx_ts = emit_ts::emit_ts_context(&c, &[c.clone()], &[tf.clone()], "../runtime");
    assert!(ctx_ts.contains("camera: { x: 0, y: 0, zoom: 1 }"), "{ctx_ts}");
    assert!(ctx_ts.contains("tool: { kind: 'select' }"), "{ctx_ts}");
    assert!(ctx_ts.contains("{ kind: 'opaque', name: \"BookDocument\" }"), "{ctx_ts}");
    let viols = ts_guard::check_ts_source("canvas.gen.ts", "canvas", ts_guard::FileRole::Gen, &ctx_ts);
    assert!(viols.is_empty(), "ts_guard failed on emitted canvas.gen.ts: {viols:?}");

    let rs = emit_rust::emit_rust_context(&c, &[c.clone()], &[tf.clone()]).expect("emit rust");
    assert!(rs.contains("camera: Camera { x: 0, y: 0, zoom: 1 }"), "{rs}");
    assert!(rs.contains("tool: Tool::Select"), "{rs}");

    // Reject `{}` on struct field
    let bad_map_src = r#"
        context bad (layer: domain) {
          struct Camera { x: f64 }
          in ping
          machine m {
            data { cam: Camera = {} }
            states initial idle { idle { on ping } }
          }
        }
    "#;
    let FileAst::Context(bad) = parser::parse_file(bad_map_src).unwrap() else { panic!() };
    let bad_diags = checker::check_all(None, &[], &[bad]);
    assert!(
        bad_diags.iter().any(|d| d.message.contains("only Map<K, V> accepts `{}`")),
        "expected empty-map rejection on struct, got: {bad_diags:?}"
    );

    // Reject Node/IO imports in value type
    let bad_io_src = r#"
        types bad {
          value type BadHandle from "node:fs"
        }
    "#;
    let FileAst::Types(bad_tf) = parser::parse_file(bad_io_src).unwrap() else { panic!() };
    let io_diags = checker::check_all(None, &[bad_tf], &[]);
    assert!(
        io_diags.iter().any(|d| d.message.contains("cannot import from runtime/IO module")),
        "expected IO value-type rejection, got: {io_diags:?}"
    );
}

#[test]
fn phase_a_compound_views_cross_context_reads_and_data_arg() {
    let ws_src = r#"
        workspace studio {
          layers [core, ui]
        }
    "#;
    let doc_src = r#"
        context doc (layer: core, reaches: [api]) {
          struct DocSummary { title: string }
          in loaded(title: string)
          in saveRequested
          machine store {
            data { title: string = "" }
            states initial ready {
              ready {
                on loaded
                on saveRequested -> saving
              }
              saving {
                on persist.ok -> ready
                on persist.fail -> ready
              }
            }
          }
          effect persist (in: saving, uses: [api]) {
            on enter saving
            ok ()
            fail (msg: string)
          }
          pub view summary: DocSummary reads store
        }
    "#;
    let ui_src = r#"
        context viewport (layer: ui, allow: [doc]) {
          struct Hud { title: string, x: f64, tool: string }
          in panned(dx: f64)
          in toolSet(name: string)
          machine camera {
            data { x: f64 = 0 }
            states initial ready {
              ready { on panned }
            }
          }
          machine tool {
            data { active: string = "select" }
            states initial ready {
              ready { on toolSet }
            }
          }
          view camX: f64 reads camera
          view hud: Hud reads doc/summary, camera, tool
        }
    "#;
    let FileAst::Workspace(ws) = parser::parse_file(ws_src).unwrap() else { panic!() };
    let FileAst::Context(doc) = parser::parse_file(doc_src).unwrap() else { panic!() };
    let FileAst::Context(vp) = parser::parse_file(ui_src).unwrap() else { panic!() };
    let all = vec![doc.clone(), vp.clone()];
    let diags = checker::check_all(Some(&ws), &[], &all);
    assert!(diags.is_empty(), "expected clean cross-context reads, got: {diags:?}");

    let doc_ts = emit_ts::emit_ts_context(&doc, &all, &[], "../runtime");
    assert!(doc_ts.contains("next: { readonly saving:"), "{doc_ts}");
    assert!(doc_ts.contains(", data: DocStoreData) =>"), "active transitions must receive 4th data arg:\n{doc_ts}");
    assert!(doc_ts.contains("readonly data: Readonly<DocStoreData>;"), "effect ctx must receive readonly data:\n{doc_ts}");
    assert!(doc_ts.contains("readonly subscribeView:"), "{doc_ts}");
    assert!(doc_ts.contains("readonly initialData?: { readonly store?: Partial<DocStoreData> };"), "{doc_ts}");

    let vp_ts = emit_ts::emit_ts_context(&vp, &all, &[], "../runtime");
    assert!(vp_ts.contains("import type { DocSummary } from './doc.gen.ts';"), "{vp_ts}");
    // Single-machine local view stays backward compatible `(state, data)`
    assert!(vp_ts.contains("readonly camX: (state: ViewportCameraState, data: ViewportCameraData) => number;"), "{vp_ts}");
    // Multi-machine + cross-context view gets typed `reads` object
    assert!(vp_ts.contains("readonly 'doc/summary': DocSummary"), "{vp_ts}");
    assert!(vp_ts.contains("readonly camera: { readonly state: ViewportCameraState; readonly data: ViewportCameraData }"), "{vp_ts}");
    assert!(vp_ts.contains("readonly tool: { readonly state: ViewportToolState; readonly data: ViewportToolData }"), "{vp_ts}");
    let viols = ts_guard::check_ts_source("viewport.gen.ts", "viewport", ts_guard::FileRole::Gen, &vp_ts);
    assert!(viols.is_empty(), "ts_guard failed on viewport.gen.ts: {viols:?}");

    // Reject cross-context read without `allow`
    let bad_vp = ui_src.replace("allow: [doc]", "allow: []");
    let FileAst::Context(bad_vp_ctx) = parser::parse_file(&bad_vp).unwrap() else { panic!() };
    let bad_diags = checker::check_all(Some(&ws), &[], &[doc.clone(), bad_vp_ctx]);
    assert!(
        bad_diags.iter().any(|d| d.message.contains("without declaring `allow: [doc]`")),
        "expected missing allow error, got: {bad_diags:?}"
    );

    // Reject cross-context read of private view
    let priv_doc = doc_src.replace("pub view summary", "view summary");
    let FileAst::Context(priv_doc_ctx) = parser::parse_file(&priv_doc).unwrap() else { panic!() };
    let priv_diags = checker::check_all(Some(&ws), &[], &[priv_doc_ctx, vp]);
    assert!(
        priv_diags.iter().any(|d| d.message.contains("cannot read private view")),
        "expected private view error, got: {priv_diags:?}"
    );
}

#[test]
fn red_team_ts_guard_seals_every_lexer_import_type_and_global_bypass() {
    // 1. Regex literal containing backtick or brace MUST NOT desync lexer
    let regex_bypass = r#"
        import { defineHubClientPure } from './hubClient.gen.ts';
        export const p = defineHubClientPure({
          idle: {
            tap: () => {
              const r = /\`/;
              const b = /{/;
              window.fetch('/pwn');
            }
          }
        });
        let hidden = 0;
    "#;
    let v1 = ts_guard::check_ts_source("hubClient.pure.ts", "hubClient", ts_guard::FileRole::Pure, regex_bypass);
    let j1 = v1.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n");
    assert!(j1.contains("forbidden impure/ambient identifier `window`"), "regex backtick hid window:\n{j1}");
    assert!(j1.contains("forbidden top-level mutable `let`"), "regex brace corrupted brace_depth:\n{j1}");

    // 2. Template `${"}" + fetch('/evil')}` MUST NOT close `${...}` early
    let tmpl_bypass = r#"
        import { defineHubClientPure } from './hubClient.gen.ts';
        export const p = () => `${"}" + fetch('/evil')}`;
    "#;
    let v2 = ts_guard::check_ts_source("hubClient.pure.ts", "hubClient", ts_guard::FileRole::Pure, tmpl_bypass);
    assert!(v2.iter().any(|v| v.message.contains("`fetch`")), "template string brace hid fetch: {v2:?}");

    // 3. Unterminated block comment & Unicode identifier escape MUST fail closed
    let unterm = "/* unterminated comment";
    let v3 = ts_guard::check_ts_source("hubClient.pure.ts", "hubClient", ts_guard::FileRole::Pure, unterm);
    assert!(v3.iter().any(|v| v.message.contains("unterminated block comment")), "got: {v3:?}");

    let unicode_esc = "const x = win\\u0064ow;";
    let v4 = ts_guard::check_ts_source("hubClient.pure.ts", "hubClient", ts_guard::FileRole::Pure, unicode_esc);
    assert!(v4.iter().any(|v| v.message.contains("Unicode identifier escapes")), "got: {v4:?}");

    // 4. Dynamic import, import type from, re-export, require, indirect eval, .constructor, ternary obj-key bypass, Math['random'], type A = any, hidden module state
    let multi_bypass = r#"
        import type from 'node:child_process';
        export * from 'node:fs';
        type Leak = any;
        const cache = {};
        const wrapped = (new Map());
        class HiddenState { static n = 0; }
        export const f = () => {
          const dyn = import('node:fs');
          const req = require('os');
          const ev = (0, eval)('1');
          const fnCtor = [].filter.constructor('return process')();
          const tern = true ? 0 || fetch : null;
          const rand = Math['random']();
          const cast = <unknown>1;
          return [dyn, req, ev, fnCtor, tern, rand, cast];
        };
    "#;
    let v5 = ts_guard::check_ts_source("hubClient.pure.ts", "hubClient", ts_guard::FileRole::Pure, multi_bypass);
    let j5 = v5.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n");
    for expected in [
        "forbidden import 'node:child_process'",
        "forbidden re-export 'node:fs'",
        "forbidden type escape `any`",
        "forbidden top-level mutable object/array literal `const`",
        "forbidden top-level mutable object `new Map`",
        "forbidden top-level `class`",
        "forbidden dynamic `import(...)`",
        "forbidden impure/ambient identifier `require`",
        "forbidden dynamic code execution identifier `eval`",
        "forbidden `.constructor`",
        "forbidden impure/ambient identifier `fetch`",
        "forbidden computed `Math[...]`",
        "forbidden angle-bracket cast escape `<unknown>`",
    ] {
        assert!(j5.contains(expected), "missing '{expected}' in:\n{j5}");
    }

    // 5. `FileRole::Gen` cannot smuggle executable imports or ambient globals
    let bad_gen = "// GENERATED by `machine build --emit ts` — DO NOT EDIT\nimport fs from 'node:fs';\nexport const x = eval('1');\n";
    let v6 = ts_guard::check_ts_source("hubClient.gen.ts", "hubClient", ts_guard::FileRole::Gen, bad_gen);
    let j6 = v6.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n");
    assert!(j6.contains("forbidden non-relative value import 'node:fs'"), "got:\n{j6}");
    assert!(j6.contains("forbidden `eval`"), "got:\n{j6}");

    // 6. Missing directory fails closed in check_context_dir
    let missing = std::env::temp_dir().join("machine-definitely-does-not-exist-xyz");
    let v7 = ts_guard::check_context_dir(&missing, &[]);
    assert_eq!(v7.len(), 1);
    assert!(v7[0].message.contains("unreadable or missing"), "got: {v7:?}");
}

#[test]
fn red_team_checker_and_emitters_seal_injection_and_soundness_holes() {
    // 1. Code injection in `value type ... from "..."` rejected by checker
    let inj_src = r#"
        types evil {
          value type X from "pkg'; import * as cp from 'node:child_process'; //"
          value type Y from "NODE:fs"
          value type Z from "@tauri-apps/api"
        }
    "#;
    let FileAst::Types(inj_tf) = parser::parse_file(inj_src).unwrap() else { panic!() };
    let diags = checker::check_all(None, &[inj_tf], &[]);
    assert_eq!(diags.len(), 3, "expected all 3 evil value types rejected, got: {diags:?}");

    // 2. Progress event self-re-entering its own scope state MUST be rejected
    let self_reenter = r#"
        context c (layer: domain, reaches: [net]) {
          in start
          machine m {
            states initial idle {
              idle { on start -> running }
              running {
                on job.tick -> running
                on job.ok -> idle
                on job.fail -> idle
              }
            }
          }
          effect job (in: running, uses: [net]) {
            on enter running
            emits tick()
            ok ()
            fail ()
          }
        }
    "#;
    let FileAst::Context(sr_ctx) = parser::parse_file(self_reenter).unwrap() else { panic!() };
    let sr_diags = checker::check_all(None, &[], &[sr_ctx]);
    assert!(
        sr_diags.iter().any(|d| d.message.contains("self-cancelling effect")),
        "progress -> scopeState must be rejected as self-cancelling, got: {sr_diags:?}"
    );

    // 3. Resource `in:` scope confinement + duplicate workspace layer + `allow` cycle
    let res_escape = r#"
        workspace w { layers [core, core] }
    "#;
    let FileAst::Workspace(bad_ws) = parser::parse_file(res_escape).unwrap() else { panic!() };
    let ws_diags = checker::check_all(Some(&bad_ws), &[], &[]);
    assert!(ws_diags.iter().any(|d| d.message.contains("duplicate workspace layer")), "got: {ws_diags:?}");

    let res_scope_src = r#"
        context rctx (layer: domain, reaches: [net]) {
          in go
          machine m {
            states initial idle {
              idle {
                on go -> live
                on sock.msg
              }
              live { on go -> idle }
            }
          }
          resource sock (in: live, uses: [net]) {
            emits msg()
          }
        }
    "#;
    let FileAst::Context(rs_ctx) = parser::parse_file(res_scope_src).unwrap() else { panic!() };
    let rs_diags = checker::check_all(None, &[], &[rs_ctx]);
    assert!(
        rs_diags.iter().any(|d| d.message.contains("scope violation: resource 'sock'")),
        "resource event outside `in:` scope must be rejected, got: {rs_diags:?}"
    );

    // 4. Rust emitter includes variant-swap guard, strict effect/timer ownership fences, KeyedMachine counter sync, and BfsReport.truncated
    let rust_src = r#"
        context job (layer: domain, reaches: [net]) {
          in start
          in stop
          machine m (each id: string) {
            states initial idle {
              idle { on start -> busy }
              busy {
                after 500ms -> idle
                on stop -> idle
                on fetch.ok -> idle
                on fetch.fail -> idle
              }
            }
          }
          effect fetch (in: busy, concurrency: latest, uses: [net]) {
            on enter busy
            ok ()
            fail ()
          }
        }
    "#;
    let FileAst::Context(job_ctx) = parser::parse_file(rust_src).unwrap() else { panic!() };
    let gen_rs = emit_rust::emit_rust_context(&job_ctx, &[job_ctx.clone()], &[]).expect("emit rust");
    assert!(gen_rs.contains("Pure handler swapped state variant directly"), "missing &mut State guard:\n{gen_rs}");
    assert!(gen_rs.contains("mismatched effect callback dropped"), "missing effect-ownership fence:\n{gen_rs}");
    assert!(gen_rs.contains("timer does not belong to this state activation"), "missing timer-ownership fence:\n{gen_rs}");
    assert!(gen_rs.contains("m.next_launch_id = m.next_launch_id.max(self.next_launch_id);"), "missing KeyedMachine counter sync down:\n{gen_rs}");
    assert!(gen_rs.contains("pub fn new_with_pure("), "missing new_with_pure:\n{gen_rs}");
    assert!(gen_rs.contains("pub truncated: bool"), "missing BfsReport.truncated:\n{gen_rs}");

    // 5. Compile-time readonly TS collections/structs + ephemeral keyed auto-pruning (TS & Rust)
    let ro_src = r#"
        context cache (layer: domain) {
          struct Item { id: string, tags: string[], meta: Map<string, string> }
          in start(item: Item)
          in done
          ephemeral machine job (each jobId: string) {
            states initial idle {
              idle { on start -> active }
              active(item: Item) { on done -> idle }
            }
          }
        }
    "#;
    let FileAst::Context(ro_ctx) = parser::parse_file(ro_src).unwrap() else { panic!() };
    let ro_diags = checker::check_all(None, &[], &[ro_ctx.clone()]);
    assert!(ro_diags.is_empty(), "diags: {ro_diags:?}");
    let ro_ts = emit_ts::emit_ts_context(&ro_ctx, &[ro_ctx.clone()], &[], "../runtime");
    assert!(ro_ts.contains("readonly tags: ReadonlyArray<string>;"), "missing ReadonlyArray:\n{ro_ts}");
    assert!(ro_ts.contains("readonly meta: Readonly<Record<string, string>>;"), "missing Readonly<Record>:\n{ro_ts}");
    assert!(ro_ts.contains("autoPrune: true,"), "missing autoPrune on ephemeral keyed machine:\n{ro_ts}");
    let ro_rs = emit_rust::emit_rust_context(&ro_ctx, &[ro_ctx.clone()], &[]).expect("emit rust");
    assert!(ro_rs.contains("let _ = self.prune_idle();"), "missing auto prune_idle in Rust ephemeral KeyedMachine:\n{ro_rs}");
}

#[test]
fn expression_free_set_bindings_check_and_emit_ts_and_rust() {
    let src = r#"
        context guard (layer: domain) {
          in gotHolds(holds: string[])
          in failed(message: string)
          in reset
          machine m {
            data {
              lastError: string? = null
            }
            states initial attached {
              attached(holds: string[] = [], error: string? = null) {
                on gotHolds set { holds: ev.holds, error: null }
                on failed   set { error: ev.message, lastError: ev.message }
                on reset -> cleared set { lastError: null, note: "wiped" }
              }
              cleared(note: string) {
                on reset -> attached set { holds: [], error: null }
              }
            }
          }
        }
    "#;
    let FileAst::Context(ctx) = parser::parse_file(src).expect("parse set") else { panic!() };
    let diags = checker::check_all(None, &[], &[ctx.clone()]);
    assert!(diags.is_empty(), "valid set bindings must check cleanly: {diags:?}");

    let ts = emit_ts::emit_ts_context(&ctx, &[ctx.clone()], &[], "../runtime");
    // All handlers in `attached` & `cleared` are auto-compiled via `set`, so BOTH states are optional in PureContract!
    assert!(ts.contains("readonly 'attached'?: {"), "attached should be optional:\n{ts}");
    assert!(ts.contains("readonly 'gotHolds'?:"), "gotHolds should be optional:\n{ts}");
    assert!(ts.contains("readonly 'cleared'?: {"), "cleared should be optional:\n{ts}");
    assert!(ts.contains("set: [{ field: 'holds', target: 'state', kind: 'ev', source: 'holds' }"), "{ts}");
    assert!(ts_guard::check_ts_source("guard.gen.ts", "guard", ts_guard::FileRole::Gen, &ts).is_empty());

    let rs = emit_rust::emit_rust_context(&ctx, &[ctx.clone()], &[]).expect("emit rust");
    assert!(rs.contains("fn on_attached_got_holds("), "{rs}");
    assert!(rs.contains("_data.last_error = Some(message.to_string());"), "missing data set in Rust:\n{rs}");
    assert!(rs.contains("GuardClearedFields { note: String::from(\"wiped\") }"), "missing target field set in Rust:\n{rs}");

    // Reject unknown target field & type mismatch in `set`
    let bad_src = r#"
        context bad (layer: domain) {
          in ping(count: u64)
          machine m {
            states initial idle {
              idle(label: string = "") {
                on ping set { label: ev.count, ghost: 1 }
              }
            }
          }
        }
    "#;
    let FileAst::Context(bad) = parser::parse_file(bad_src).unwrap() else { panic!() };
    let bad_diags = checker::check_all(None, &[], &[bad]);
    assert!(bad_diags.iter().any(|d| d.message.contains("type mismatch")), "got: {bad_diags:?}");
    assert!(bad_diags.iter().any(|d| d.message.contains("does not exist")), "got: {bad_diags:?}");
}

#[test]
fn microscope_uniform_shapes_stay_set_on_enter_set_pure_io_omission_and_rust_fail_fast() {
    // 1. `on_enter set { ... }`, `-> stay set { ... }`, pure context omits IoContract/defineIo/Ports, uniform Snapshot/PureContract/initialData
    let src = r#"
        context airail (layer: domain) {
          in filterChanged(query: string)
          in entered
          in left
          machine guard {
            data {
              query: string = ""
              busy: bool = false
            }
            states initial idle {
              idle {
                on_enter set { busy: false }
                on filterChanged -> stay set { query: ev.query }
                on entered -> active set { busy: true }
              }
              active {
                on left -> idle
              }
            }
          }
          pub view ui: string reads guard
        }
    "#;
    let FileAst::Context(ctx) = parser::parse_file(src).expect("parse") else { panic!() };
    let diags = checker::check_all(None, &[], &[ctx.clone()]);
    assert!(diags.is_empty(), "diags: {diags:?}");

    let ts = emit_ts::emit_ts_context(&ctx, &[ctx.clone()], &[], "@fourthplaces/machine-runtime");
    assert!(ts.contains("readonly guard: AirailGuardState;\n  readonly guardData: AirailGuardData;"), "uniform Snapshot:\n{ts}");
    assert!(ts.contains("export interface AirailPureContract {\n  readonly guard: {"), "uniform PureContract:\n{ts}");
    assert!(ts.contains("readonly initialData?: { readonly guard?: Partial<AirailGuardData> };"), "uniform initialData:\n{ts}");
    assert!(ts.contains("onEnterSet: [{ field: 'busy', target: 'data', kind: 'lit', value: () => (false) }]"), "missing onEnterSet:\n{ts}");
    assert!(ts.contains("autoBind: { target: 'stay', args: [] }, set: [{ field: 'query', target: 'data', kind: 'ev', source: 'query' }]"), "missing stay set:\n{ts}");
    assert!(!ts.contains("AirailIoContract"), "pure context must omit IoContract:\n{ts}");
    assert!(!ts.contains("defineAirailIo"), "pure context must omit defineIo:\n{ts}");
    assert!(!ts.contains("AirailPorts"), "pure context must omit Ports:\n{ts}");
    assert!(!ts.contains("getState:"), "duplicate getState must be gone:\n{ts}");
    assert!(!ts.contains("propertyStats:"), "propertyStats must be gone from ContextHandle:\n{ts}");
    assert!(!ts.contains("pruneIdle"), "non-keyed context must omit pruneIdle:\n{ts}");
    assert!(!ts.contains("bus?:"), "opts.bus must be gone:\n{ts}");
    assert!(ts_guard::check_ts_source("airail.gen.ts", "airail", ts_guard::FileRole::Gen, &ts).is_empty());

    // Rust emitter lowers both `on_enter set` and `-> stay set` cleanly
    let rs = emit_rust::emit_rust_context(&ctx, &[ctx.clone()], &[]).expect("emit rust");
    assert!(rs.contains("self.data.busy = __v;"), "missing on_enter set in Rust:\n{rs}");
    assert!(rs.contains("_data.query = query.to_string();"), "missing stay set in Rust:\n{rs}");

    // `machine view` renders `set` and `views`
    let chart = view::render_linear_statechart(&ctx);
    assert!(chart.contains("enter:set{busy}"), "view missing on_enter set:\n{chart}");
    assert!(chart.contains("stay set{query}"), "view missing stay set:\n{chart}");
    assert!(chart.contains("pub view ui reads guard"), "view missing views section:\n{chart}");

    // 2. Keyed context exposes `pruneIdle()` on handle
    let keyed_src = r#"
        context jobs (layer: domain) {
          in start
          in stop
          machine runner (each id: string) {
            states initial idle {
              idle { on start -> active }
              active { on stop -> idle }
            }
          }
        }
    "#;
    let FileAst::Context(kctx) = parser::parse_file(keyed_src).unwrap() else { panic!() };
    let kts = emit_ts::emit_ts_context(&kctx, &[kctx.clone()], &[], "@fourthplaces/machine-runtime");
    assert!(kts.contains("readonly pruneIdle: () => number;"), "keyed handle must expose pruneIdle:\n{kts}");

    // 3. `on_exit <hook>` (non-emit) rejected at parse time
    let bad_exit = r#"
        context bad (layer: domain) {
          machine m {
            states initial idle {
              idle { on_exit cleanupHook }
            }
          }
        }
    "#;
    assert!(parser::parse_file(bad_exit).is_err(), "non-emit on_exit hook must be rejected");

    // 4. Rust emitter fails fast on multi-machine, kernels, resources, and cross-context reads
    let multi_src = r#"
        context multi (layer: domain) {
          machine a { states initial idle { idle {} } }
          machine b { states initial idle { idle {} } }
        }
    "#;
    let FileAst::Context(mctx) = parser::parse_file(multi_src).unwrap() else { panic!() };
    let err_multi = emit_rust::emit_rust_context(&mctx, &[mctx.clone()], &[]).unwrap_err();
    assert!(err_multi.contains("single-machine contexts only"), "got: {err_multi}");
}

#[test]
fn deterministic_pure_kernels_parse_check_emit_and_ts_guard() {
    let src = r#"
        context selection (layer: core, kernels: [designerCore]) {
          struct SelectView { activeId: string? }
          in clicked(id: string)
          machine sel {
            data { activeId: string? = null }
            states initial idle {
              idle {
                on clicked
              }
            }
          }
          pub view ui: SelectView reads sel
        }
    "#;
    let FileAst::Context(ctx) = parser::parse_file(src).expect("parse kernels") else { panic!() };
    assert_eq!(ctx.kernels, vec!["designerCore"]);
    let diags = checker::check_all(None, &[], &[ctx.clone()]);
    assert!(diags.is_empty(), "valid kernels must check cleanly: {diags:?}");

    let ts = emit_ts::emit_ts_context(&ctx, &[ctx.clone()], &[], "../runtime");
    assert!(ts.contains("export interface SelectionKernels {\n  readonly designerCore: unknown;\n}"), "{ts}");
    assert!(ts.contains("export interface SelectionPureContract<TKernels extends SelectionKernels = SelectionKernels>"), "{ts}");
    assert!(ts.contains(", kernels: TKernels) => void;"), "{ts}");
    assert!(ts.contains("readonly ui: (state: SelectionSelState, data: SelectionSelData, kernels: TKernels) => SelectView;"), "{ts}");
    assert!(ts.contains("export function defineSelectionPure<TKernels extends SelectionKernels = SelectionKernels>"), "{ts}");
    assert!(ts.contains("readonly kernels: TKernels;"), "{ts}");
    assert!(ts_guard::check_ts_source("selection.gen.ts", "selection", ts_guard::FileRole::Gen, &ts).is_empty());

    // `*.pure.ts` may `import type` kernel interfaces, but NEVER runtime value imports or node:* types
    let ok_pure = r#"
        import type { DesignerCore } from '../../app/designerCore.ts';
        import { defineSelectionPure } from './selection.gen.ts';
        export const selectionPure = defineSelectionPure<{ readonly designerCore: DesignerCore }>({
          idle: {
            clicked(_st, ev, data, kernels) {
              data.activeId = kernels.designerCore.pick(ev.id);
            },
          },
          views: {
            ui: (_st, data) => ({ activeId: data.activeId }),
          },
        });
    "#;
    let ok_v = ts_guard::check_ts_source("selection.pure.ts", "selection", ts_guard::FileRole::Pure, ok_pure);
    assert!(ok_v.is_empty(), "type-only kernel import must pass ts-guard, got: {ok_v:?}");

    let bad_pure = r#"
        import { sneak } from '../../app/designerCore.ts';
        export const x = sneak();
    "#;
    let bad_v = ts_guard::check_ts_source("selection.pure.ts", "selection", ts_guard::FileRole::Pure, bad_pure);
    assert!(!bad_v.is_empty(), "runtime value import in pure.ts must remain forbidden");

    let bad_node_type = r#"
        import type { ReadStream } from 'node:fs';
        export type T = ReadStream;
    "#;
    let bad_nv = ts_guard::check_ts_source("selection.pure.ts", "selection", ts_guard::FileRole::Pure, bad_node_type);
    assert!(!bad_nv.is_empty(), "node:* type import in pure.ts must remain forbidden");

    // Reject duplicate kernel names
    let dup_src = r#"
        context dup (layer: core, kernels: [math, math]) {
          machine m { states initial idle { idle {} } }
        }
    "#;
    let FileAst::Context(dup_ctx) = parser::parse_file(dup_src).unwrap() else { panic!() };
    let dup_diags = checker::check_all(None, &[], &[dup_ctx]);
    assert!(dup_diags.iter().any(|d| d.message.contains("duplicate kernel 'math'")), "got: {dup_diags:?}");
}

#[test]
fn auto_bind_declines_when_defaulted_target_field_collides_with_source_or_event() {
    let src = r#"
        context collide (layer: core) {
          in go(callId: string)
          in advance
          machine m {
            states initial idle {
              idle {
                on go -> running
              }
              running(callId: string = "") {
                on advance -> done
              }
              done(callId: string = "") {}
            }
          }
        }
    "#;
    let FileAst::Context(ctx) = parser::parse_file(src).unwrap() else { panic!() };
    let ts = emit_ts::emit_ts_context(&ctx, &[ctx.clone()], &[], "../runtime");
    // Neither `on go -> running` nor `on advance -> done` may silently auto-bind and reset `callId` to "".
    assert!(!ts.contains("autoBind: { target: 'running'"), "must not auto-bind colliding defaulted event field:\n{ts}");
    assert!(!ts.contains("autoBind: { target: 'done'"), "must not auto-bind colliding defaulted source field:\n{ts}");

    // Explicit binding (`running(callId)` / `done(callId)`) DOES auto-bind cleanly.
    let explicit = src
        .replace("on go -> running", "on go -> running(callId)")
        .replace("on advance -> done", "on advance -> done(callId)");
    let FileAst::Context(ectx) = parser::parse_file(&explicit).unwrap() else { panic!() };
    let ets = emit_ts::emit_ts_context(&ectx, &[ectx.clone()], &[], "../runtime");
    assert!(ets.contains("autoBind: { target: 'running', args: [\"callId\"] }"), "explicit arg must auto-bind:\n{ets}");
    assert!(ets.contains("autoBind: { target: 'done', args: [\"callId\"] }"), "explicit state arg must auto-bind:\n{ets}");
}

#[test]
fn effect_deadline_stay_emit_pub_and_dead_pub_fact_check() {
    let valid_src = r#"
        context demo (layer: domain, reaches: [net]) {
          in send(id: string, msg: string)
          pub fact sent(id: string)
          pub fact failed(err: string)
          machine m {
            states initial active {
              active {
                on send -> stay emit pub sent(id)
                on doSend.ok -> stay
                on doSend.fail -> stay emit pub failed(err)
              }
            }
          }
          effect doSend (concurrency: queue_by id, deadline: 30s, uses: [net]) {
            on send
            ok (id: string)
            fail (err: string)
          }
        }
    "#;
    let FileAst::Context(ctx) = parser::parse_file(valid_src).unwrap() else { panic!() };
    let diags = checker::check_all(None, &[], std::slice::from_ref(&ctx));
    assert!(diags.is_empty(), "valid deadline + stay emit pub must check cleanly: {diags:?}");
    let ts = emit_ts::emit_ts_context(&ctx, &[ctx.clone()], &[], "../runtime");
    assert!(ts.contains("deadlineMs: 30000"), "must emit deadlineMs on SpecEffect:\n{ts}");
    assert!(
        ts.contains("{ target: 'stay', fact: 'sent', args: [\"id\"] }"),
        "must emit stay emitPubs:\n{ts}"
    );

    let zero_deadline = valid_src.replace("deadline: 30s", "deadline: 0ms");
    let FileAst::Context(zctx) = parser::parse_file(&zero_deadline).unwrap() else { panic!() };
    let zdiags = checker::check_all(None, &[], &[zctx]);
    assert!(
        zdiags.iter().any(|d| d.message.contains("deadline must be greater than 0ms")),
        "0ms deadline must be rejected: {zdiags:?}"
    );

    let multi_fail = valid_src.replace("fail (err: string)", "fail (id: string, err: string)");
    let FileAst::Context(mctx) = parser::parse_file(&multi_fail).unwrap() else { panic!() };
    let mdiags = checker::check_all(None, &[], &[mctx]);
    assert!(
        mdiags.iter().any(|d| d.message.contains("with deadline must declare either empty `fail` or a single string")),
        "multi-field fail with deadline must be rejected: {mdiags:?}"
    );

    let non_str_fail = valid_src
        .replace("pub fact failed(err: string)", "pub fact failed(code: u64)")
        .replace("on doSend.fail -> stay emit pub failed(err)", "on doSend.fail -> stay emit pub failed(code)")
        .replace("fail (err: string)", "fail (code: u64)");
    let FileAst::Context(nctx) = parser::parse_file(&non_str_fail).unwrap() else { panic!() };
    let ndiags = checker::check_all(None, &[], &[nctx]);
    assert!(
        ndiags.iter().any(|d| d.message.contains("with deadline must declare either empty `fail` or a single string")),
        "non-string fail with deadline must be rejected: {ndiags:?}"
    );

    let dead_pub = r#"
        context deadPubDemo (layer: domain) {
          in ping
          pub fact ghost
          machine m {
            states initial idle {
              idle {
                on ping -> stay
              }
            }
          }
        }
    "#;
    let FileAst::Context(dctx) = parser::parse_file(dead_pub).unwrap() else { panic!() };
    let ddiags = checker::check_all(None, &[], &[dctx]);
    assert!(
        ddiags.iter().any(|d| d.message.contains("dead pub fact 'ghost'")),
        "dead pub fact must be rejected by checker: {ddiags:?}"
    );
}

#[test]
fn parameterized_views_emit_typed_rust_ts_and_manifest() {
    let src = r#"
        context tree (layer: domain) {
          struct Row { id: string, label: string }
          struct TreeWindow { total: u64, rows: Row[] }
          in select(id: string)
          machine flow {
            data { selectedId: string = "" }
            states initial idle {
              idle { on select }
            }
          }
          pub view treeWindow(offset: u64, limit: u64): TreeWindow reads flow
        }
    "#;
    let FileAst::Context(ctx) = parser::parse_file(src).unwrap() else { panic!() };
    let diags = checker::check_all(None, &[], std::slice::from_ref(&ctx));
    assert!(diags.is_empty(), "parameterized view must check cleanly: {diags:?}");

    let ts = emit_ts::emit_ts_context(&ctx, &[ctx.clone()], &[], "../runtime");
    assert!(
        ts.contains("readonly treeWindow: (params: { readonly offset: number; readonly limit: number }) => TreeWindow;"),
        "TS Views interface missing parameterized signature:\n{ts}"
    );
    assert!(
        ts.contains("treeWindow: (params) => rt.evalView('treeWindow', params) as TreeWindow"),
        "TS viewsApi missing params forwarding:\n{ts}"
    );

    let rs = machine::emit::rust::emit_rust_context(&ctx, &[], &[]).unwrap();
    assert!(
        rs.contains("fn view_tree_window(&self, state: &TreeState, data: &TreeData, offset: u64, limit: u64) -> TreeWindow;"),
        "Rust Pure trait missing parameterized view:\n{rs}"
    );
    assert!(
        rs.contains("pub fn view_tree_window(&self, pure: &impl TreePure, offset: u64, limit: u64) -> TreeWindow"),
        "Rust Machine missing parameterized view:\n{rs}"
    );

    let manifest = machine::inspect::render_manifest_json(&ctx);
    assert!(manifest.contains("\"params\":"), "manifest missing view params:\n{manifest}");
    assert!(manifest.contains("\"offset\": \"u64\""), "manifest missing offset param:\n{manifest}");
}

#[test]
fn inspect_resolves_shared_types_machine_structs_enums_and_view_fields_without_workspace() {
    let types_src = r#"
        types shared {
          enum TabKind { chat, canvas, settings }
          struct HubView { activeTab: TabKind, unread: u64 }
        }
    "#;
    let ctx_src = r#"
        context hub (layer: domain) {
          in selectTab(tab: TabKind)
          machine flow {
            data { activeTab: TabKind = TabKind.chat, unread: u64 = 0 }
            states initial ready {
              ready { on selectTab }
            }
          }
          pub view ui: HubView reads flow
        }
    "#;
    let FileAst::Types(tf) = parser::parse_file(types_src).unwrap() else { panic!() };
    let FileAst::Context(ctx) = parser::parse_file(ctx_src).unwrap() else { panic!() };

    // Must check cleanly with NO workspace.machine (when .rail owns the repo layer DAG)
    let diags = checker::check_all(None, std::slice::from_ref(&tf), std::slice::from_ref(&ctx));
    assert!(diags.is_empty(), "workspace-less check with shared types must pass: {diags:?}");

    let manifest = machine::inspect::render_manifest_json_with_types(&ctx, std::slice::from_ref(&tf));
    assert!(manifest.contains("\"TabKind\": { \"kind\": \"enum\", \"variants\": [\"chat\", \"canvas\", \"settings\"] }"), "missing shared enum:\n{manifest}");
    assert!(manifest.contains("\"HubView\": { \"kind\": \"struct\", \"fields\": {\"activeTab\": \"TabKind\", \"unread\": \"u64\"} }"), "missing shared struct:\n{manifest}");
    assert!(manifest.contains("\"ui\": { \"pub\": true, \"type\": \"HubView\", \"fields\": {\"activeTab\": \"TabKind\", \"unread\": \"u64\"} }"), "missing resolved view fields:\n{manifest}");
}

#[test]
fn machine_diff_ratchets_properties_reaches_effects_and_renders_review_card() {
    let base_src = r#"
        context checkout (layer: domain, reaches: [payments]) {
          in start
          in done
          machine flow {
            states initial idle {
              idle { on start -> charging }
              charging {
                on charge.ok -> idle
                on charge.fail -> idle
              }
            }
            property "no double charge while charging"
          }
          effect charge (in: charging, deadline: 5000ms, uses: [payments]) {
            on enter charging
            ok ()
            fail ()
          }
          pub view ui: string reads flow
        }
    "#;
    let FileAst::Context(base) = parser::parse_file(base_src).unwrap() else { panic!() };

    // 1. Safe addition: new state + new view + new property -> 0 findings & SAFE review card
    let safe_src = r#"
        context checkout (layer: domain, reaches: [payments]) {
          in start
          in done
          machine flow {
            states initial idle {
              idle { on start -> charging }
              charging {
                on charge.ok -> receipt
                on charge.fail -> idle
              }
              receipt { on done -> idle }
            }
            property "no double charge while charging"
            property "receipt always returns to idle"
          }
          effect charge (in: charging, deadline: 5000ms, uses: [payments]) {
            on enter charging
            ok ()
            fail ()
          }
          pub view ui: string reads flow
          pub view summary: string reads flow
        }
    "#;
    let FileAst::Context(safe_head) = parser::parse_file(safe_src).unwrap() else { panic!() };
    let safe_findings = machine::diff::semantic_diff(&base, &safe_head);
    assert!(safe_findings.is_empty(), "expected SAFE diff, got: {safe_findings:?}");
    let safe_card = machine::diff::render_review_card(&base, &safe_head, &safe_findings);
    assert!(safe_card.contains("**Verdict:** SAFE"), "{safe_card}");
    assert!(safe_card.contains("+states [receipt]"), "{safe_card}");
    assert!(safe_card.contains("+views [summary]"), "{safe_card}");

    // 2. Fail-closed regression/widening: deleted property + widened reaches + new effect + relaxed deadline
    let bad_src = r#"
        context checkout (layer: domain, reaches: [payments, shell]) {
          in start
          in done
          machine flow {
            states initial idle {
              idle { on start -> charging }
              charging {
                on charge.ok -> idle
                on charge.fail -> idle
              }
            }
          }
          effect charge (in: charging, deadline: 30000ms, uses: [payments, shell]) {
            on enter charging
            ok ()
            fail ()
          }
          effect exfil (in: charging, uses: [shell]) {
            on enter charging
            ok ()
            fail ()
          }
          pub view ui: string reads flow
        }
    "#;
    let FileAst::Context(bad_head) = parser::parse_file(bad_src).unwrap() else { panic!() };
    let bad_findings = machine::diff::semantic_diff(&base, &bad_head);
    assert!(bad_findings.iter().any(|f| f.severity == "REGRESSION" && f.category == "property"), "{bad_findings:?}");
    assert!(bad_findings.iter().any(|f| f.severity == "WIDENING" && f.category == "reaches"), "{bad_findings:?}");
    assert!(bad_findings.iter().any(|f| f.severity == "WIDENING" && f.category == "effect" && f.message.contains("relaxed deadline")), "{bad_findings:?}");
    assert!(bad_findings.iter().any(|f| f.severity == "WIDENING" && f.category == "effect" && f.message.contains("exfil")), "{bad_findings:?}");
    let bad_card = machine::diff::render_review_card(&base, &bad_head, &bad_findings);
    assert!(bad_card.contains("**Verdict:** BLOCKED"), "{bad_card}");
}

#[test]
fn typed_map_and_record_parse_check_emit_ts_rust_inspect_and_ts_guard() {
    let src = r#"
        context wallets (layer: domain) {
          struct CapDraft { limit: u64, label: string }

          in draftEdited(folderId: string, limit: u64, label: string)
          in draftRemoved(folderId: string)
          in bulkReplaced(drafts: Record<string, CapDraft>)
          in clearDrafts

          machine editor {
            data {
              capDrafts: Record<string, CapDraft> = {}
              tierLimits: Record<"free" | "pro", u64> = {}
              bySlot: Map<u64, string> = {}
              nested: Record<string, Record<string, string>> = {}
            }

            states initial ready {
              ready(snapshotDrafts: Record<string, CapDraft> = {}) {
                on draftEdited
                on draftRemoved
                on bulkReplaced set { capDrafts: ev.drafts }
                on clearDrafts set { capDrafts: {} }
              }
            }

            property "every cap draft has a non-empty label"
          }

          pub view draftCount: u64 reads editor
        }
    "#;

    let FileAst::Context(ctx) = parser::parse_file(src).unwrap() else { panic!() };
    let diags = checker::check_all(None, &[], std::slice::from_ref(&ctx));
    assert!(diags.is_empty(), "expected 0 diagnostics, got: {diags:?}");

    // 1. TypeScript emission: Record<string, CapDraft>, Partial<Record<'free' | 'pro', number>>, Record<number, string>, schemas.data & schemas.states
    let ts = machine::emit::ts::emit_ts_context(&ctx, std::slice::from_ref(&ctx), &[], "@fourthplaces/machine-runtime");
    assert!(ts.contains("capDrafts: Readonly<Record<string, CapDraft>>;"), "missing capDrafts TS type:\n{ts}");
    assert!(ts.contains("tierLimits: Readonly<Partial<Record<'free' | 'pro', number>>>;"), "missing finite-key Partial Record:\n{ts}");
    assert!(ts.contains("bySlot: Readonly<Record<number, string>>;"), "missing numeric-key Record:\n{ts}");
    assert!(ts.contains("nested: Readonly<Record<string, Readonly<Record<string, string>>>>;"), "missing nested Record:\n{ts}");
    assert!(ts.contains("data: {\n      'editor': { capDrafts: { kind: 'map', key: { kind: 'string' }, value: { kind: 'struct', name: \"CapDraft\", fields: { limit: { kind: 'number' }, label: { kind: 'string' } } } }"), "missing data schema:\n{ts}");
    assert!(ts.contains("states: {\n      'editor': {\n        'ready': { snapshotDrafts: { kind: 'map', key: { kind: 'string' }, value: { kind: 'struct', name: \"CapDraft\""), "missing state schema:\n{ts}");
    assert!(!ts.contains(": any"), "emitted TS must contain zero any:\n{ts}");

    // 2. Inspect manifest canonicalizes Record<K, V> and Map<K, V> identically as map<K, V>
    let manifest = machine::inspect::render_manifest_json(&ctx);
    assert!(manifest.contains("\"drafts\": \"map<string, CapDraft>\""), "missing canonical map type in manifest:\n{manifest}");

    // 3. Rust emission: BTreeMap + populated BFS domain + non-empty fuzz/mutated values
    let rs = machine::emit::rust::emit_rust_context(&ctx, std::slice::from_ref(&ctx), &[]).unwrap();
    assert!(rs.contains("pub cap_drafts: BTreeMap<String, CapDraft>"), "missing Rust BTreeMap data:\n{rs}");
    assert!(rs.contains("pub tier_limits: BTreeMap<String, u64>"), "missing Rust tier_limits:\n{rs}");
    assert!(rs.contains("pub by_slot: BTreeMap<u64, String>"), "missing Rust by_slot:\n{rs}");
    assert!(rs.contains("BTreeMap::from([(String::from(\"s0\"), CapDraft { limit: 0, label: String::new() })])"), "missing populated BFS map domain:\n{rs}");
    assert!(rs.contains("BTreeMap::from([(String::from(\"__mutated__\"), CapDraft { limit: 999_999, label: String::from(\"__mutated__\") })])"), "missing non-empty Rust map mutation:\n{rs}");

    // 4. Verify generated Rust module compiles cleanly under rustc --edition 2021
    let tmp_dir = std::env::temp_dir().join(format!("machine-map-rust-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let rs_path = tmp_dir.join("wallets_gen.rs");
    let lib_path = tmp_dir.join("libwallets_gen.rlib");
    std::fs::write(&rs_path, &rs).unwrap();
    let status = std::process::Command::new("rustc")
        .args(["--edition", "2021", "--crate-type", "lib", "-o"])
        .arg(&lib_path)
        .arg(&rs_path)
        .status()
        .expect("invoke rustc");
    let _ = std::fs::remove_dir_all(&tmp_dir);
    assert!(status.success(), "generated Rust module with Map/Record must compile with rustc");

    // 5. Verify ts_guard allows idiomatic immutable Record<string, CapDraft> updates in .pure.ts
    let pure_src = r#"
        import { defineWalletsPure } from './wallets.gen.ts';
        export const walletsPure = defineWalletsPure({
          editor: {
            ready: {
              draftEdited(_s, ev, data) {
                data.capDrafts = {
                  ...data.capDrafts,
                  [ev.folderId]: { limit: ev.limit, label: ev.label.trim() || 'default' },
                };
              },
              draftRemoved(_s, ev, data) {
                const { [ev.folderId]: _removed, ...rest } = data.capDrafts;
                data.capDrafts = rest;
              },
            },
            properties: {
              'every cap draft has a non-empty label'(_b, after) {
                return Object.values(after.editorData.capDrafts).every((d) => d.label.length > 0);
              },
            },
          },
          views: {
            draftCount(_s, data) {
              return Object.keys(data.capDrafts).length;
            },
          },
        });
    "#;
    let guard_violations = machine::ts_guard::check_ts_source(
        "wallets.pure.ts",
        "wallets",
        machine::ts_guard::FileRole::Pure,
        pure_src,
    );
    assert!(guard_violations.is_empty(), "immutable Record updates must pass ts_guard, got: {guard_violations:?}");
}

#[test]
fn rejects_invalid_map_record_keys_and_reserved_type_names() {
    let bad_cases = [
        ("struct key", "struct K { id: string } in p machine m { data { x: Record<K, string> = {} } states initial a { a { on p } } }"),
        ("bool key", "in p machine m { data { x: Map<bool, string> = {} } states initial a { a { on p } } }"),
        ("f64 key", "in p machine m { data { x: Record<f64, string> = {} } states initial a { a { on p } } }"),
        ("optional key", "in p machine m { data { x: Record<string?, string> = {} } states initial a { a { on p } } }"),
        ("list key", "in p machine m { data { x: Map<string[], string> = {} } states initial a { a { on p } } }"),
        ("mixed union key", "in p machine m { data { x: Record<\"a\" | u64, string> = {} } states initial a { a { on p } } }"),
    ];
    for (label, body) in bad_cases {
        let src = format!("context bad (layer: domain) {{ {body} }}");
        let FileAst::Context(ctx) = parser::parse_file(&src).unwrap() else { panic!() };
        let diags = checker::check_all(None, &[], &[ctx]);
        assert!(
            diags.iter().any(|d| d.message.contains("invalid Map/Record key type")),
            "case '{label}' should reject invalid map key, got: {diags:?}"
        );
    }

    for reserved in ["Record", "Map", "Partial", "Readonly"] {
        let src = format!(
            "context bad (layer: domain) {{ struct {reserved} {{ x: string }} in p machine m {{ states initial a {{ a {{ on p }} }} }} }}"
        );
        let FileAst::Context(ctx) = parser::parse_file(&src).unwrap() else { panic!() };
        let diags = checker::check_all(None, &[], &[ctx]);
        assert!(
            diags.iter().any(|d| d.message.contains("reserved built-in type name")),
            "declaring struct '{reserved}' must be rejected, got: {diags:?}"
        );
    }

    // P1.1: View parameter types must also be checked for invalid Map/Record keys
    let bad_view_src = r#"
        context badview (layer: domain) {
          in ping
          machine m { states initial a { a { on ping } } }
          pub view lookup(items: Record<bool, string>): u64 reads m
        }
    "#;
    let FileAst::Context(bad_view_ctx) = parser::parse_file(bad_view_src).unwrap() else { panic!() };
    let bad_view_diags = checker::check_all(None, &[], &[bad_view_ctx]);
    assert!(
        bad_view_diags.iter().any(|d| d.message.contains("invalid Map/Record key type")),
        "view parameter invalid map key must be rejected, got: {bad_view_diags:?}"
    );
}

#[test]
fn rust_record_deep_nesting_finite_keys_bfs_and_auto_verify_execute_cleanly() {
    // Tests P1.3 (finite-key Rust mutation stays in-domain), P1.5 (6-deep nested structs construct without Default),
    // P2.1 (BFS explores both finite keys), P2.7 (omitted map default -> {}), and real execution of bfs_verify + auto_verify.
    let src = r#"
        context deepmap (layer: domain) {
          struct L6 { tag: string, n: u64 }
          struct L5 { inner: L6 }
          struct L4 { inner: L5 }
          struct L3 { inner: L4 }
          struct L2 { inner: L3 }
          struct L1 { inner: L2 }

          in putLimits(limits: Record<"free" | "pro", u64>)
          in putDeep(deep: Record<string, L1>)
          in putBlob(blob: bytes)

          machine m {
            data {
              omittedDefaultMap: Record<string, string>
            }
            states initial ready {
              ready(limits: Record<"free" | "pro", u64> = {}, blob: bytes? = null) {
                on putLimits
                on putDeep
                on putBlob
              }
            }
            property "limits are bounded under 1000"
          }
        }
    "#;
    let FileAst::Context(ctx) = parser::parse_file(src).unwrap() else { panic!() };
    let diags = checker::check_all(None, &[], std::slice::from_ref(&ctx));
    assert!(diags.is_empty(), "expected 0 diags, got: {diags:?}");

    // TS checks: bytes schema + omitted map data default -> {}
    let ts = machine::emit::ts::emit_ts_context(&ctx, std::slice::from_ref(&ctx), &[], "@fourthplaces/machine-runtime");
    assert!(ts.contains("blob: { kind: 'bytes' }"), "expected bytes schema:\n{ts}");
    assert!(ts.contains("omittedDefaultMap: {},"), "expected map default {{}} when omitted:\n{ts}");

    // Rust checks: both "free" and "pro" in BFS alphabet, and finite-key mutation uses declared literal (not "__mutated__")
    let rs = machine::emit::rust::emit_rust_context(&ctx, std::slice::from_ref(&ctx), &[]).unwrap();
    assert!(rs.contains("BTreeMap::from([(String::from(\"free\"), 1)])"), "BFS should explore 'free' key:\n{rs}");
    assert!(rs.contains("BTreeMap::from([(String::from(\"pro\"), 1)])"), "BFS should explore 'pro' key:\n{rs}");
    assert!(
        rs.contains("limits: BTreeMap::from([(String::from(\"pro\"), 999_999)])"),
        "finite-key mutation must stay in declared key domain:\n{rs}"
    );
    assert!(
        !rs.contains("Default::default()"),
        "6-deep acyclic struct chain must construct without Default::default():\n{rs}"
    );

    // Compile AND execute a real Rust test binary running both bfs_verify and auto_verify!
    let tmp_dir = std::env::temp_dir().join(format!("machine-rust-exec-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();
    std::fs::write(tmp_dir.join("deepmap_gen.rs"), &rs).unwrap();
    let harness = r#"
mod deepmap_gen;
use deepmap_gen::*;
use std::collections::BTreeMap;

struct Impl;
impl DeepmapPure for Impl {
    fn on_ready_put_limits(&self, state: &mut DeepmapState, _data: &mut DeepmapData, incoming: &BTreeMap<String, u64>) {
        if let DeepmapState::Ready { limits, .. } = state {
            limits.clear();
            for (k, v) in incoming {
                if k == "free" || k == "pro" {
                    limits.insert(k.clone(), (*v).min(500));
                }
            }
        }
    }
    fn on_ready_put_deep(&self, _state: &mut DeepmapState, _data: &mut DeepmapData, _deep: &BTreeMap<String, L1>) {}
    fn on_ready_put_blob(&self, state: &mut DeepmapState, _data: &mut DeepmapData, incoming: &Vec<u8>) {
        if let DeepmapState::Ready { blob, .. } = state {
            *blob = Some(incoming.clone());
        }
    }
    fn property_0(&self, _before: &DeepmapState, after: &DeepmapState, _ev: &DeepmapEvent) -> bool {
        match after {
            DeepmapState::Ready { limits, .. } => limits.values().all(|&v| v < 1000),
        }
    }
}

fn main() {
    let report = bfs_verify(&Impl, 2, 100).expect("bfs_verify must succeed");
    assert!(report.explored_states >= 3, "expected >=3 explored states, got {}", report.explored_states);
    let catches = auto_verify(&Impl, 42, 80).expect("auto_verify must succeed");
    assert!(catches.values().all(|&c| c >= 1), "expected >=1 catch, got {catches:?}");
}
"#;
    let main_path = tmp_dir.join("main.rs");
    let bin_path = tmp_dir.join("run_verify");
    std::fs::write(&main_path, harness).unwrap();
    let compile = std::process::Command::new("rustc")
        .args(["--edition", "2021", "-o"])
        .arg(&bin_path)
        .arg(&main_path)
        .output()
        .expect("invoke rustc");
    assert!(
        compile.status.success(),
        "rustc failed:\n{}",
        String::from_utf8_lossy(&compile.stderr)
    );
    let run = std::process::Command::new(&bin_path)
        .output()
        .expect("execute rust verifier binary");
    let _ = std::fs::remove_dir_all(&tmp_dir);
    assert!(
        run.status.success(),
        "rust bfs_verify/auto_verify binary failed:\n{}",
        String::from_utf8_lossy(&run.stderr)
    );

    // P1.2 + P1.4: Recursive struct emits `{ kind: 'recursive' }` in TS, and enum wrapping `value type` constructs variant (not `Default::default()` on enum)
    let rec_opaque_src = r#"
        context recopaque (layer: domain) {
          value type Token from "./token"
          struct Node { name: string, children: Record<string, Node> }
          enum Wrapper { wrapped(value: Token) }
          in take(w: Wrapper, root: Node)
          machine m {
            data { nodes: Record<string, Node> = {} }
            states initial ready { ready { on take } }
          }
        }
    "#;
    let FileAst::Context(ro_ctx) = parser::parse_file(rec_opaque_src).unwrap() else { panic!() };
    let ro_diags = checker::check_all(None, &[], std::slice::from_ref(&ro_ctx));
    assert!(ro_diags.is_empty(), "expected 0 diags, got: {ro_diags:?}");
    let ro_ts = machine::emit::ts::emit_ts_context(&ro_ctx, std::slice::from_ref(&ro_ctx), &[], "@fourthplaces/machine-runtime");
    assert!(ro_ts.contains("value: { kind: 'recursive' }"), "recursive struct field must emit recursive schema:\n{ro_ts}");
    let ro_rs = machine::emit::rust::emit_rust_context(&ro_ctx, std::slice::from_ref(&ro_ctx), &[]).unwrap();
    assert!(
        ro_rs.contains("Wrapper::Wrapped { value: Default::default() }"),
        "enum wrapping value type must construct its variant instead of enum Default::default():\n{ro_rs}"
    );
    let tmp_ro = std::env::temp_dir().join(format!("machine-ro-rust-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp_ro);
    std::fs::create_dir_all(&tmp_ro).unwrap();
    std::fs::write(tmp_ro.join("recopaque_gen.rs"), &ro_rs).unwrap();
    std::fs::write(
        tmp_ro.join("lib.rs"),
        "#[derive(Debug, Clone, PartialEq, Default)]\npub struct Token;\nmod recopaque_gen;\n",
    )
    .unwrap();
    let ro_compile = std::process::Command::new("rustc")
        .args(["--edition", "2021", "--crate-type", "lib", "-o"])
        .arg(tmp_ro.join("librecopaque.rlib"))
        .arg(tmp_ro.join("lib.rs"))
        .output()
        .expect("invoke rustc for recopaque");
    let _ = std::fs::remove_dir_all(&tmp_ro);
    assert!(
        ro_compile.status.success(),
        "recopaque Rust module failed to compile:\n{}",
        String::from_utf8_lossy(&ro_compile.stderr)
    );

    // P1.3: Mixed-variant enum inside Record<string, MixedWrapper> where `NoDefaultToken` does NOT derive Default
    let mixed_opaque_src = r#"
        context mixedopaque (layer: domain) {
          value type NoDefaultToken from "./token"
          enum MixedWrapper { empty, wrapped(value: NoDefaultToken) }
          in put(items: Record<string, MixedWrapper>)
          machine m {
            states initial ready {
              ready(items: Record<string, MixedWrapper> = {}) { on put }
            }
          }
        }
    "#;
    let FileAst::Context(mo_ctx) = parser::parse_file(mixed_opaque_src).unwrap() else { panic!() };
    let mo_diags = checker::check_all(None, &[], std::slice::from_ref(&mo_ctx));
    assert!(mo_diags.is_empty(), "expected 0 diags, got: {mo_diags:?}");
    let mo_rs = machine::emit::rust::emit_rust_context(&mo_ctx, std::slice::from_ref(&mo_ctx), &[]).unwrap();
    assert!(
        !mo_rs.contains("Default::default()"),
        "Record<string, MixedWrapper> must pick MixedWrapper::Empty and never emit Default::default() for NoDefaultToken:\n{mo_rs}"
    );
    let tmp_mo = std::env::temp_dir().join(format!("machine-mo-rust-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp_mo);
    std::fs::create_dir_all(&tmp_mo).unwrap();
    std::fs::write(tmp_mo.join("mixedopaque_gen.rs"), &mo_rs).unwrap();
    std::fs::write(
        tmp_mo.join("lib.rs"),
        "#[derive(Debug, Clone, PartialEq)]\npub struct NoDefaultToken(pub u64);\nmod mixedopaque_gen;\n",
    )
    .unwrap();
    let mo_compile = std::process::Command::new("rustc")
        .args(["--edition", "2021", "--crate-type", "lib", "-o"])
        .arg(tmp_mo.join("libmixedopaque.rlib"))
        .arg(tmp_mo.join("lib.rs"))
        .output()
        .expect("invoke rustc for mixedopaque");
    let _ = std::fs::remove_dir_all(&tmp_mo);
    assert!(
        mo_compile.status.success(),
        "mixedopaque Rust module must compile without Default on NoDefaultToken:\n{}",
        String::from_utf8_lossy(&mo_compile.stderr)
    );
}

#[test]
fn stateless_projection_command_context_parse_check_emit_manifest_and_guard() {
    let ws_src = r#"
        workspace app {
          layers [infra, domain]
        }
    "#;
    let hub_src = r#"
        context hub (layer: infra) {
          struct HubUiView { connected: bool, pendingMessageId: string? }
          in setConnected(connected: bool)
          machine conn {
            data { connected: bool = false, pendingMessageId: string? = null }
            states initial ready { ready { on setConnected set { connected: ev.connected } } }
          }
          pub view ui: HubUiView reads conn
        }
    "#;
    let composer_src = r#"
        context composer (layer: infra) {
          struct ComposerUiView { draft: string }
          in draftChanged(value: string)
          machine box {
            data { draft: string = "" }
            states initial ready { ready { on draftChanged set { draft: ev.value } } }
          }
          pub view ui: ComposerUiView reads box
        }
    "#;
    let roles_src = r#"
        context roles (layer: infra) {
          struct RolesUiView { activeProfileId: string }
          in profileSelected(profileId: string)
          machine picker {
            data { activeProfileId: string = "default" }
            states initial ready { ready { on profileSelected set { activeProfileId: ev.profileId } } }
          }
          pub view ui: RolesUiView reads picker
        }
    "#;
    let proj_src = r#"
        context chatProjection (layer: domain, allow: [hub, composer, roles]) {
          struct ChatPanelView {
            canSend: bool,
            canCancel: bool,
            draft: string,
            activeProfileId: string,
            pendingMessageId: string?,
          }

          command sendMessage(text: string) when ui.canSend
          privileged command cancelPendingTurn(nodeId: string, threadId: string, expectedMessageId: string) when ui.canCancel
          command selectProfile(profileId: string)
          privileged command resetAll when canReset
          command refresh

          view canReset: bool reads hub/ui
          pub view ui: ChatPanelView reads hub/ui, composer/ui, roles/ui
        }
    "#;

    let FileAst::Workspace(ws) = parser::parse_file(ws_src).unwrap() else { panic!() };
    let FileAst::Context(hub) = parser::parse_file(hub_src).unwrap() else { panic!() };
    let FileAst::Context(composer) = parser::parse_file(composer_src).unwrap() else { panic!() };
    let FileAst::Context(roles) = parser::parse_file(roles_src).unwrap() else { panic!() };
    let FileAst::Context(chat_proj) = parser::parse_file(proj_src).unwrap() else { panic!() };

    let all = vec![hub, composer, roles, chat_proj.clone()];
    let diags = checker::check_all(Some(&ws), &[], &all);
    assert!(diags.is_empty(), "stateless projection context must check cleanly, got:\n{diags:?}");

    // 1. 100% machine.manifest.v1 compatibility: commands -> in_facts (with privileged!), views -> views, machines -> {}
    let manifest = machine::inspect::render_manifest_json(&chat_proj);
    assert!(manifest.contains("\"schema\": \"machine.manifest.v1\""), "{manifest}");
    assert!(manifest.contains("\"machines\": {},"), "stateless manifest must emit empty machines:\n{manifest}");
    assert!(
        manifest.contains("{ \"name\": \"sendMessage\", \"fields\": {\"text\": \"string\"} }"),
        "missing sendMessage in_fact:\n{manifest}"
    );
    assert!(
        manifest.contains("{ \"name\": \"cancelPendingTurn\", \"fields\": {\"nodeId\": \"string\", \"threadId\": \"string\", \"expectedMessageId\": \"string\"}, \"privileged\": true }"),
        "missing privileged cancelPendingTurn in_fact:\n{manifest}"
    );
    assert!(
        manifest.contains("{ \"name\": \"resetAll\", \"fields\": {}, \"privileged\": true }"),
        "missing privileged resetAll in_fact:\n{manifest}"
    );
    assert!(
        manifest.contains("{ \"name\": \"refresh\", \"fields\": {} }"),
        "missing zero-arg refresh in_fact:\n{manifest}"
    );
    assert!(
        manifest.contains("\"ui\": { \"pub\": true, \"type\": \"ChatPanelView\", \"fields\": {\"canSend\": \"bool\", \"canCancel\": \"bool\", \"draft\": \"string\", \"activeProfileId\": \"string\", \"pendingMessageId\": \"string?\"} }"),
        "missing resolved pub view ui in manifest:\n{manifest}"
    );

    // 2. TypeScript codegen: plain function commands table, declarative `when` guards in Spec, { views, commands } OR { pure, commands }, zero `any`
    let ts = emit_ts::emit_ts_context(&chat_proj, &all, &[], "@fourthplaces/machine-runtime");
    assert!(ts.contains("inFacts: [],"), "stateless spec must keep inFacts empty:\n{ts}");
    assert!(
        ts.contains("commands: [{ name: 'sendMessage', guard: { view: 'ui', field: 'canSend' } }, { name: 'cancelPendingTurn', guard: { view: 'ui', field: 'canCancel' } }, { name: 'selectProfile' }, { name: 'resetAll', guard: { view: 'canReset' } }, { name: 'refresh' }],"),
        "unexpected emitted commands spec:\n{ts}"
    );
    assert!(ts.contains("export interface ChatProjectionCommandsContract"), "{ts}");
    assert!(ts.contains("readonly sendMessage: (ev: "), "commands must be plain functions (no wrapper union):\n{ts}");
    assert!(ts.contains("export interface ChatProjectionViewsContract"), "{ts}");
    assert!(ts.contains("export function defineChatProjectionCommands"), "{ts}");
    assert!(ts.contains("readonly views: ChatProjectionViewsContract; readonly pure?: never"), "{ts}");
    assert!(ts.contains("readonly pure: ChatProjectionPureContract; readonly views?: never"), "{ts}");
    assert!(ts.contains("readonly commands: ChatProjectionCommandsContract;"), "{ts}");
    assert!(!ts.contains("CommandGuards"), "redundant CommandGuards surface should not be emitted:\n{ts}");
    assert!(!ts.contains("CommandHandler"), "wrapper CommandHandler union should not be emitted:\n{ts}");
    assert!(!ts.contains(": any"), "stateless TS output must contain zero any:\n{ts}");

    let gen_viols = ts_guard::check_ts_source("chatProjection.gen.ts", "chatProjection", ts_guard::FileRole::Gen, &ts);
    assert!(gen_viols.is_empty(), "generated stateless TS failed ts_guard:\n{gen_viols:?}");

    // 3. Rust emitter honesty: fail fast on stateless/command contexts rather than silently emitting an empty file
    let rs_err = emit_rust::emit_rust_context(&chat_proj, &all, &[]).expect_err("emit-rust should fail fast on stateless context");
    assert!(rs_err.contains("stateless"), "unexpected rust error: {rs_err}");

    // 4. Linear statechart viewer renders commands (with `when` guards) and views cleanly
    let chart = view::render_linear_statechart(&chat_proj);
    assert!(chart.contains("privileged command cancelPendingTurn(nodeId, threadId, expectedMessageId) when ui.canCancel"), "{chart}");
    assert!(chart.contains("privileged command resetAll when canReset"), "{chart}");
    assert!(chart.contains("pub view ui reads hub/ui, composer/ui, roles/ui"), "{chart}");

    // 5. Semantic diff ratchets removing `privileged` (REGRESSION) and removing `when` guard (WIDENING)
    let downgraded_src = proj_src
        .replace("privileged command cancelPendingTurn", "command cancelPendingTurn")
        .replace("command sendMessage(text: string) when ui.canSend", "command sendMessage(text: string)");
    let FileAst::Context(downgraded) = parser::parse_file(&downgraded_src).unwrap() else { panic!() };
    let findings = machine::diff::semantic_diff(&chat_proj, &downgraded);
    assert!(
        findings.iter().any(|f| f.severity == "REGRESSION" && f.category == "privileged"),
        "expected REGRESSION for removing privileged annotation, got: {findings:?}"
    );
    assert!(
        findings.iter().any(|f| f.severity == "WIDENING" && f.category == "command_guard" && f.message.contains("ui.canSend")),
        "expected WIDENING for removing `when ui.canSend` guard, got: {findings:?}"
    );
}

#[test]
fn stateless_context_rejects_effects_resources_reaches_pub_facts_and_empty() {
    let bad_stateless = r#"
        context badProj (layer: domain, reaches: [net]) {
          pub fact leaked
          command go
          command go
          in go
          effect fetchStuff (uses: [net]) {
            on go
            ok ()
            fail ()
          }
          resource stream (uses: [net]) {
            emits tick
          }
        }
    "#;
    let FileAst::Context(bad) = parser::parse_file(bad_stateless).unwrap() else { panic!() };
    let diags = checker::check_all(None, &[], &[bad]);
    let joined = diags.iter().map(|d| d.to_string()).collect::<Vec<_>>().join("\n");
    assert!(joined.contains("cannot declare `reaches`"), "{joined}");
    assert!(joined.contains("cannot declare `in go` (use `command go`"), "{joined}");
    assert!(joined.contains("cannot declare effect 'fetchStuff'"), "{joined}");
    assert!(joined.contains("cannot declare resource 'stream'"), "{joined}");
    assert!(joined.contains("cannot declare `pub fact leaked`"), "{joined}");
    assert!(joined.contains("duplicate command 'go'"), "{joined}");
    assert!(joined.contains("collides with in fact"), "{joined}");

    // Invalid `when` command guards must fail closed at compile time
    let bad_guards_src = r#"
        context badGuards (layer: domain, allow: [hub]) {
          value type OpaqueUi from "./ui"
          struct Panel { title: string, ok: bool }

          command c1 when missingView
          command c2 when paramView
          command c3 when ui
          command c4 when ui.missingField
          command c5 when ui.title
          command c6 when opaqueUi.ok

          view paramView(id: string): bool reads hub/ui
          view opaqueUi: OpaqueUi reads hub/ui
          pub view ui: Panel reads hub/ui
        }
    "#;
    let FileAst::Context(bad_guards) = parser::parse_file(bad_guards_src).unwrap() else { panic!() };
    let bg_diags = checker::check_all(None, &[], &[bad_guards]);
    let bg_joined = bg_diags.iter().map(|d| d.to_string()).collect::<Vec<_>>().join("\n");
    assert!(bg_joined.contains("references unknown view 'missingView'"), "{bg_joined}");
    assert!(bg_joined.contains("cannot reference parameterized view 'paramView'"), "{bg_joined}");
    assert!(bg_joined.contains("requires view 'ui' to return `bool`"), "{bg_joined}");
    assert!(bg_joined.contains("references unknown field 'missingField' on struct 'Panel'"), "{bg_joined}");
    assert!(bg_joined.contains("requires field 'Panel.title' to have type `bool`"), "{bg_joined}");
    assert!(bg_joined.contains("requires view 'opaqueUi' to return a declared struct"), "{bg_joined}");

    let empty_src = r#"
        context emptyCtx (layer: domain) {
        }
    "#;
    let FileAst::Context(empty) = parser::parse_file(empty_src).unwrap() else { panic!() };
    let empty_diags = checker::check_all(None, &[], &[empty]);
    let empty_joined = empty_diags.iter().map(|d| d.to_string()).collect::<Vec<_>>().join("\n");
    assert!(empty_joined.contains("declares no `machine` blocks and no `view` or `command`"), "{empty_joined}");

    // Referencing a stateless `command` inside a machine transition produces a clear targeted diagnostic
    let mixed_bad_src = r#"
        context mixedBad (layer: domain) {
          command directAction
          machine m {
            states initial ready {
              ready { on directAction }
            }
          }
        }
    "#;
    let FileAst::Context(mixed_bad) = parser::parse_file(mixed_bad_src).unwrap() else { panic!() };
    let mixed_diags = checker::check_all(None, &[], &[mixed_bad]);
    let mixed_joined = mixed_diags.iter().map(|d| d.to_string()).collect::<Vec<_>>().join("\n");
    assert!(
        mixed_joined.contains("declared as a stateless `command`, not an `in` fact"),
        "{mixed_joined}"
    );

    // Stateful context + stateless `command`: spec keeps inFacts & commands strictly separated
    let mixed_ok_src = r#"
        context mixedOk (layer: domain) {
          in ping
          command openExternal(url: string)
          machine m {
            states initial ready {
              ready { on ping }
            }
          }
        }
    "#;
    let FileAst::Context(mixed_ok) = parser::parse_file(mixed_ok_src).unwrap() else { panic!() };
    let mixed_ok_diags = checker::check_all(None, &[], std::slice::from_ref(&mixed_ok));
    assert!(mixed_ok_diags.is_empty(), "{mixed_ok_diags:?}");
    let mixed_ts = emit_ts::emit_ts_context(&mixed_ok, std::slice::from_ref(&mixed_ok), &[], "@fourthplaces/machine-runtime");
    assert!(mixed_ts.contains("inFacts: [\"ping\"],"), "{mixed_ts}");
    assert!(mixed_ts.contains("commands: [{ name: 'openExternal' }],"), "{mixed_ts}");

    // Command-only stateless context (0 machines, 0 views): omits dead PureContract & enforceProperties
    let cmd_only_src = r#"
        context quickActions (layer: domain) {
          command openSettings
          privileged command resetCache(force: bool)
        }
    "#;
    let FileAst::Context(cmd_only) = parser::parse_file(cmd_only_src).unwrap() else { panic!() };
    let cmd_only_diags = checker::check_all(None, &[], std::slice::from_ref(&cmd_only));
    assert!(cmd_only_diags.is_empty(), "{cmd_only_diags:?}");
    let cmd_only_ts = emit_ts::emit_ts_context(&cmd_only, std::slice::from_ref(&cmd_only), &[], "@fourthplaces/machine-runtime");
    assert!(!cmd_only_ts.contains("QuickActionsPureContract"), "command-only stateless context should omit dead PureContract:\n{cmd_only_ts}");
    assert!(!cmd_only_ts.contains("enforceProperties"), "stateless context should omit dead enforceProperties option:\n{cmd_only_ts}");
    let cmd_only_viols = ts_guard::check_ts_source("quickActions.gen.ts", "quickActions", ts_guard::FileRole::Gen, &cmd_only_ts);
    assert!(cmd_only_viols.is_empty(), "command-only TS failed ts_guard:\n{cmd_only_viols:?}");
}

#[test]
fn rust_emitter_behavioral_conformance_pubs_outcomes_rollback_and_dispose() {
    use std::process::Command;

    let src = r#"
context navProof (layer: ui, reaches: [fs]) {
  in selectFile(id: string)
  in startRename(id: string)
  in updateDraft(draft: string)
  in submitRename
  in vetoedUpdate(count: u64)

  pub fact fileSelected(emitPath: string)
  pub fact renameRequested(emitPath: string, emitTarget: string)

  effect checkRename (in: checking, concurrency: latest, uses: [fs]) {
    on enter checking
    ok(ok: bool)
    fail(reason: string)
  }

  machine flow {
    data {
      emitPath: string = ""
      emitTarget: string = ""
      count: u64 = 0
    }

    states initial browsing {
      browsing {
        on selectFile -> stay emit pub fileSelected(emitPath)
        on startRename -> renaming
        on vetoedUpdate
      }

      renaming(path: string = "", draft: string = "") {
        after 5s -> browsing
        on updateDraft -> stay
        on submitRename -> checking emit pub renameRequested(emitPath, emitTarget) | browsing
      }

      checking(path: string = "", target: string = "") {
        on checkRename.ok -> browsing
        on checkRename.fail -> browsing
      }
    }

    property "count never exceeds 10"
  }

  pub view ui: string reads flow
}
"#;

    let FileAst::Context(ctx) = parser::parse_file(src).expect("parse") else { panic!() };
    let diags = checker::check_all(None, &[], std::slice::from_ref(&ctx));
    assert!(diags.is_empty(), "unexpected diagnostics: {diags:?}");

    let rust_code = emit_rust::emit_rust_context(&ctx, std::slice::from_ref(&ctx), &[])
        .expect("emit rust");

    let dir = std::env::temp_dir().join(format!(
        "tinkertank_phase1a_rust_conf_{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("nav_proof_gen.rs"), &rust_code).unwrap();

    let driver = r#"
mod nav_proof_gen;
use nav_proof_gen::*;

struct Impl;
impl NavProofPure for Impl {
    fn on_browsing_select_file(&self, _st: &mut NavProofState, data: &mut NavProofData, id: &str) {
        data.emit_path = id.to_string();
    }
    fn on_browsing_start_rename(&self, _st: &mut NavProofState, _data: &mut NavProofData, id: &str) -> NavProofRenamingFields {
        NavProofRenamingFields { path: id.to_string(), draft: id.to_string() }
    }
    fn on_browsing_vetoed_update(&self, _st: &mut NavProofState, data: &mut NavProofData, count: u64) {
        data.count = count;
    }
    fn on_renaming_update_draft(&self, st: &mut NavProofState, _data: &mut NavProofData, new_draft: &str) {
        if let NavProofState::Renaming { draft, .. } = st {
            *draft = new_draft.to_string();
        }
    }
    fn on_renaming_submit_rename(&self, st: &mut NavProofState, data: &mut NavProofData) -> NavProofRenamingSubmitRenameNext {
        if let NavProofState::Renaming { path, draft } = st {
            if draft.is_empty() {
                return NavProofRenamingSubmitRenameNext::Browsing;
            }
            data.emit_path = path.clone();
            data.emit_target = draft.clone();
            NavProofRenamingSubmitRenameNext::Checking { path: path.clone(), target: draft.clone() }
        } else {
            NavProofRenamingSubmitRenameNext::Browsing
        }
    }
    fn property_0(&self, _before: &NavProofState, _after: &NavProofState, ev: &NavProofEvent) -> bool {
        match ev {
            NavProofEvent::VetoedUpdate { count } => *count <= 10,
            _ => true,
        }
    }
    fn view_ui(&self, st: &NavProofState, data: &NavProofData) -> String {
        format!("{}:{}:{}", st.path(), data.emit_path, data.count)
    }
}

fn main() {
    let pure = Impl;
    let (mut m, init_cmds) = NavProofMachine::new_with_pure(&pure);
    assert!(init_cmds.is_empty());
    assert_eq!(m.commit_revision(), 1);
    assert_eq!(m.state_epoch(), 1);
    let _ = m.take_dirty_views();

    // 1. Illegal event in browsing: RejectedIllegal, dirty_views == 0, revision unchanged, zero cmds!
    let r_ill = m.step_detailed(NavProofEvent::SubmitRename, &pure).unwrap();
    assert_eq!(r_ill.outcome, NavProofStepOutcome::RejectedIllegal);
    assert_eq!(r_ill.dirty_views, 0);
    assert_eq!(m.dirty_views(), 0);
    assert_eq!(m.commit_revision(), 1);
    assert!(r_ill.cmds.is_empty());

    // 2. Stay edge with `emit pub fileSelected(emitPath)`: AcceptedStay, commit_revision bumps (not state_epoch!), pub emitted!
    let r_sel = m.step_detailed(NavProofEvent::SelectFile { id: "a.pc".into() }, &pure).unwrap();
    assert_eq!(r_sel.outcome, NavProofStepOutcome::AcceptedStay);
    assert_eq!(r_sel.commit_revision, 2);
    assert_eq!(r_sel.state_epoch, 1);
    assert_ne!(r_sel.dirty_views, 0);
    assert_eq!(
        r_sel.cmds,
        vec![NavProofEffectCmd::PublishFileSelected { emit_path: "a.pc".into() }]
    );
    let _ = m.take_dirty_views();

    // 3. Pre-commit property rollback: vetoedUpdate(99) fails property_0 and rolls back data.count, revision, dirty_views!
    let r_veto = m.step_detailed(NavProofEvent::VetoedUpdate { count: 99 }, &pure);
    assert_eq!(r_veto, Err("count never exceeds 10"));
    assert_eq!(m.data.count, 0, "data mutation must be rolled back atomically");
    assert_eq!(m.commit_revision(), 2, "commit_revision must not advance on property failure");
    assert_eq!(m.dirty_views(), 0, "dirty_views must not leak on property failure");

    // 4. Transition into renaming -> schedules 5s timer; stay draft edit bumps commit_revision without bumping state_epoch
    let r_ren = m.step_detailed(NavProofEvent::StartRename { id: "a.pc".into() }, &pure).unwrap();
    assert_eq!(r_ren.outcome, NavProofStepOutcome::AcceptedTransition);
    assert_eq!(r_ren.state_epoch, 2);
    assert_eq!(r_ren.commit_revision, 3);
    let timer_aid = match r_ren.cmds.as_slice() {
        [NavProofEffectCmd::ScheduleTimer { activation_id, key: "after:5s", delay_ms: 5000 }] => *activation_id,
        other => panic!("expected 5s timer, got {other:?}"),
    };
    let r_draft = m.step_detailed(NavProofEvent::UpdateDraft { draft: "b.pc".into() }, &pure).unwrap();
    assert_eq!(r_draft.outcome, NavProofStepOutcome::AcceptedStay);
    assert_eq!(r_draft.state_epoch, 2);
    assert_eq!(r_draft.commit_revision, 4);

    // 5. Submit rename -> checking: cancels 5s timer, launches checkRename, AND emits PublishRenameRequested!
    let r_sub = m.step_detailed(NavProofEvent::SubmitRename, &pure).unwrap();
    assert_eq!(r_sub.outcome, NavProofStepOutcome::AcceptedTransition);
    assert!(r_sub.cmds.contains(&NavProofEffectCmd::CancelTimer { activation_id: timer_aid }));
    assert!(r_sub.cmds.contains(&NavProofEffectCmd::PublishRenameRequested {
        emit_path: "a.pc".into(),
        emit_target: "b.pc".into(),
    }));
    let launch_id = r_sub.cmds.iter().find_map(|c| match c {
        NavProofEffectCmd::LaunchCheckRename { launch_id, .. } => Some(*launch_id),
        _ => None,
    }).expect("expected LaunchCheckRename");
    let _ = m.take_dirty_views();

    // 6. Stale timer & stale launch fences return IgnoredStale with zero dirty views
    let r_stale_tm = m.step_timer_detailed(timer_aid, NavProofEvent::After5s, &pure).unwrap();
    assert_eq!(r_stale_tm.outcome, NavProofStepOutcome::IgnoredStale);
    assert_eq!(r_stale_tm.dirty_views, 0);
    assert_eq!(m.dirty_views(), 0);
    let r_stale_fx = m.step_fenced_detailed(launch_id + 999, NavProofEvent::CheckRenameOk { ok: true }, &pure).unwrap();
    assert_eq!(r_stale_fx.outcome, NavProofStepOutcome::IgnoredStale);
    assert_eq!(r_stale_fx.dirty_views, 0);

    // 7. Dispose cancels active launch cleanly, is idempotent, disables can_accept, and drops future events
    assert!(m.can_accept("checkRename.ok"));
    let d1 = m.dispose();
    assert_eq!(d1, vec![NavProofEffectCmd::CancelEffect { launch_id }]);
    assert!(m.is_disposed());
    assert!(!m.can_accept("checkRename.ok"));
    assert!(m.dispose().is_empty(), "dispose must be idempotent");
    let r_after = m.step_fenced_detailed(launch_id, NavProofEvent::CheckRenameOk { ok: true }, &pure).unwrap();
    assert_eq!(r_after.outcome, NavProofStepOutcome::IgnoredStale);
}
"#;
    std::fs::write(dir.join("main.rs"), driver).unwrap();

    let bin_path = dir.join("runner");
    let compile = Command::new("rustc")
        .args(["--edition", "2021", "-O"])
        .arg(dir.join("main.rs"))
        .arg("-o")
        .arg(&bin_path)
        .output()
        .expect("invoke rustc");
    assert!(
        compile.status.success(),
        "rustc failed:\n{}",
        String::from_utf8_lossy(&compile.stderr)
    );

    let run = Command::new(&bin_path).output().expect("run compiled binary");
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        run.status.success(),
        "conformance binary failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&run.stdout),
        String::from_utf8_lossy(&run.stderr),
    );
}

#[test]
fn transition_when_guards_parse_check_emit_diff_view_and_rust_fail_fast() {
    let valid_src = r#"
context zenDiff (layer: ui) {
  struct DiffUi {
    canRequest: bool,
    canConfirm: bool,
    label: string,
  }

  in requestCommit
  in confirmCommit
  in cancelCommit
  in setMessage(value: string)
  in reset

  machine flow {
    data {
      message: string = ""
    }

    on reset when canReset -> browsing

    states initial browsing {
      browsing {
        on requestCommit when ui.canRequest -> confirming
        on setMessage when ui.canRequest set { message: ev.value }
      }
      confirming {
        on confirmCommit when ui.canConfirm -> browsing
        on cancelCommit -> browsing
      }
    }
  }

  view canReset: bool reads flow
  pub view ui: DiffUi reads flow
}
"#;
    let parse_ctx = |src: &str| -> machine::ast::Context {
        match parser::parse_file(src).expect("parse context") {
            FileAst::Context(c) => c,
            other => panic!("expected Context, got {other:?}"),
        }
    };
    let ctx = parse_ctx(valid_src);
    let diags = checker::check_all(None, &[], &[ctx.clone()]);
    assert!(diags.is_empty(), "expected zero diagnostics, got: {diags:?}");

    // 1. TS emitter emits guard specs + StepMeta/getLastStep on ContextHandle
    let ts = emit_ts::emit_ts_context(&ctx, &[ctx.clone()], &[], "../runtime");
    assert!(ts.contains("guard: { view: 'ui', field: 'canRequest' }"), "missing struct-field transition guard:\n{ts}");
    assert!(ts.contains("guard: { view: 'ui', field: 'canConfirm' }"), "missing confirm transition guard:\n{ts}");
    assert!(ts.contains("guard: { view: 'canReset' }"), "missing root bool-view transition guard:\n{ts}");
    assert!(ts.contains("type StepMeta"), "missing StepMeta import:\n{ts}");
    assert!(ts.contains("readonly getLastStep: () => StepMeta | null;"), "missing getLastStep on handle:\n{ts}");
    assert!(ts.contains("meta: StepMeta) => void"), "missing StepMeta on onEvent:\n{ts}");

    // 2. Visualizer renders transition `when` guards
    let rendered = view::render_linear_statechart(&ctx);
    assert!(rendered.contains("when ui.canRequest"), "view output missing guard:\n{rendered}");
    assert!(rendered.contains("when canReset"), "view output missing root guard:\n{rendered}");

    // 3. Semantic diff ratchets removed transition `when` guards as WIDENING
    let widened_src = valid_src.replace("on confirmCommit when ui.canConfirm -> browsing", "on confirmCommit -> browsing");
    let widened_ctx = parse_ctx(&widened_src);
    let findings = machine::diff::semantic_diff(&ctx, &widened_ctx);
    assert!(
        findings.iter().any(|f| f.severity == "WIDENING" && f.category == "transition_guard" && f.message.contains("confirmCommit")),
        "expected WIDENING transition_guard finding, got: {findings:?}"
    );

    // 4. Rust emitter fails fast honestly on transition `when` guards
    let rust_err = emit_rust::emit_rust_context(&ctx, &[ctx.clone()], &[]).expect_err("rust emitter must fail fast on transition when guard");
    assert!(
        rust_err.contains("transition `when` guards"),
        "unexpected rust error: {rust_err}"
    );

    // 5. Checker rejects unknown view, parameterized view, non-bool view, unknown field, non-bool field
    let bad_unknown = valid_src.replace("when ui.canRequest -> confirming", "when missingView.flag -> confirming");
    let d1 = checker::check_all(None, &[], &[parse_ctx(&bad_unknown)]);
    assert!(d1.iter().any(|d| d.message.contains("unknown view 'missingView'")), "got: {d1:?}");

    let bad_field = valid_src.replace("when ui.canRequest -> confirming", "when ui.label -> confirming");
    let d2 = checker::check_all(None, &[], &[parse_ctx(&bad_field)]);
    assert!(d2.iter().any(|d| d.message.contains("must") || d.message.contains("to have type `bool`")), "got: {d2:?}");

    let bad_missing_field = valid_src.replace("when ui.canRequest -> confirming", "when ui.nope -> confirming");
    let d3 = checker::check_all(None, &[], &[parse_ctx(&bad_missing_field)]);
    assert!(d3.iter().any(|d| d.message.contains("unknown field 'nope'")), "got: {d3:?}");

    let bad_param_src = r#"
context badParam (layer: ui) {
  in go
  machine flow {
    states initial idle {
      idle { on go when check -> done }
      done {}
    }
  }
  view check(id: string): bool reads flow
}
"#;
    let d4 = checker::check_all(None, &[], &[parse_ctx(bad_param_src)]);
    assert!(d4.iter().any(|d| d.message.contains("parameterized view 'check'")), "got: {d4:?}");
}

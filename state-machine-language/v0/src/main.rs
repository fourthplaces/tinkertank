mod ast;
mod checker;
mod emit_rust;
mod emit_ts;
mod lexer;
mod parser;
mod ts_guard;
mod view;

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process;

use ast::{Context, FileAst, TypesFile, Workspace};

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("Usage:\n  machine check [--dir <contexts_dir>] <file.machine...>\n  machine view <file.machine>\n  machine build --emit ts --runtime <import> --out <dir> <file.machine...>");
        process::exit(2);
    }

    match args[0].as_str() {
        "check" => {
            let mut check_dir: Option<PathBuf> = None;
            let mut files: Vec<String> = Vec::new();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--dir" => {
                        check_dir = Some(PathBuf::from(args.get(i + 1).cloned().unwrap_or_default()));
                        i += 2;
                    }
                    other => {
                        files.push(other.to_string());
                        i += 1;
                    }
                }
            }
            let (ws, shared_types, ctxs) = load_files(&files);
            let diags = checker::check_all(ws.as_ref(), &shared_types, &ctxs);
            let mut ts_viols = Vec::new();
            if let Some(dir) = &check_dir {
                ts_viols = ts_guard::check_context_dir(dir, &ctxs);
            }
            if diags.is_empty() && ts_viols.is_empty() {
                if let Some(dir) = &check_dir {
                    println!("machine check: OK ({} context(s), closed-world dir '{}' verified)", ctxs.len(), dir.display());
                } else {
                    println!("machine check: OK ({} context(s))", ctxs.len());
                }
            } else {
                for d in &diags {
                    eprintln!("ERROR {d}");
                }
                for v in &ts_viols {
                    eprintln!("ERROR {v}");
                }
                process::exit(1);
            }
        }
        "view" => {
            let path = args.get(1).unwrap_or_else(|| {
                eprintln!("Usage: machine view <file.machine>");
                process::exit(2);
            });
            let src = fs::read_to_string(path).unwrap_or_else(|e| {
                eprintln!("failed to read {path}: {e}");
                process::exit(1);
            });
            match parser::parse_file(&src) {
                Ok(FileAst::Context(c)) => print!("{}", view::render_linear_statechart(&c)),
                Ok(FileAst::Workspace(w)) => println!("workspace {} (layers: {:?})", w.name, w.layers),
                Ok(FileAst::Types(tf)) => println!("types {} ({} declarations)", tf.name, tf.types.len()),
                Err(e) => {
                    eprintln!("parse error in {path}: {e}");
                    process::exit(1);
                }
            }
        }
        "build" => {
            let mut emit_lang = "ts".to_string();
            let mut runtime_import = "../runtime/index.mjs".to_string();
            let mut out_dir = PathBuf::from(".");
            let mut files = Vec::new();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--emit" => {
                        emit_lang = args.get(i + 1).cloned().unwrap_or_else(|| "ts".into());
                        i += 2;
                    }
                    "--runtime" => {
                        runtime_import = args.get(i + 1).cloned().unwrap_or_default();
                        i += 2;
                    }
                    "--out" => {
                        out_dir = PathBuf::from(args.get(i + 1).cloned().unwrap_or_default());
                        i += 2;
                    }
                    other => {
                        files.push(other.to_string());
                        i += 1;
                    }
                }
            }
            let (ws, shared_types, ctxs) = load_files(&files);
            let diags = checker::check_all(ws.as_ref(), &shared_types, &ctxs);
            if !diags.is_empty() {
                for d in &diags {
                    eprintln!("ERROR {d}");
                }
                process::exit(1);
            }
            fs::create_dir_all(&out_dir).expect("create out dir");
            match emit_lang.as_str() {
                "rust" | "rs" => {
                    if !shared_types.is_empty() {
                        let types_rs = emit_rust::emit_rust_types(&shared_types);
                        let types_file = out_dir.join("types_gen.rs");
                        fs::write(&types_file, types_rs).expect("write types_gen.rs");
                        println!("emitted {}", types_file.display());
                    }
                    for c in &ctxs {
                        let rs = emit_rust::emit_rust_context(c, &ctxs, &shared_types);
                        let out_file = out_dir.join(format!("{}_gen.rs", emit_rust::to_snake(&c.name)));
                        fs::write(&out_file, rs).expect("write _gen.rs");
                        println!("emitted {}", out_file.display());
                    }
                }
                _ => {
                    if !shared_types.is_empty() {
                        let types_ts = emit_ts::emit_ts_types(&shared_types);
                        let types_file = out_dir.join("types.gen.ts");
                        fs::write(&types_file, types_ts).expect("write types.gen.ts");
                        println!("emitted {}", types_file.display());
                    }
                    for c in &ctxs {
                        let ts = emit_ts::emit_ts_context(c, &ctxs, &shared_types, &runtime_import);
                        let out_file = out_dir.join(format!("{}.gen.ts", c.name));
                        fs::write(&out_file, ts).expect("write gen.ts");
                        println!("emitted {}", out_file.display());
                    }
                }
            }
        }
        other => {
            eprintln!("unknown subcommand '{other}'");
            process::exit(2);
        }
    }
}

fn load_files(paths: &[String]) -> (Option<Workspace>, Vec<TypesFile>, Vec<Context>) {
    let mut ws = None;
    let mut shared_types = Vec::new();
    let mut ctxs = Vec::new();
    for p in paths {
        let src = fs::read_to_string(Path::new(p)).unwrap_or_else(|e| {
            eprintln!("failed to read {p}: {e}");
            process::exit(1);
        });
        match parser::parse_file(&src) {
            Ok(FileAst::Workspace(w)) => ws = Some(w),
            Ok(FileAst::Types(tf)) => shared_types.push(tf),
            Ok(FileAst::Context(c)) => ctxs.push(c),
            Err(e) => {
                eprintln!("parse error in {p}: {e}");
                process::exit(1);
            }
        }
    }
    (ws, shared_types, ctxs)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let md = include_str!("../../EXAMPLES.md");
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
                  settled terminal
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
        let md = include_str!("../../EXAMPLES.md");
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
            "forbidden dynamic code execution `eval(...)`",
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

        let src = include_str!("../pilot/hub.machine");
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
}

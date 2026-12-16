mod ast;
mod checker;
mod emit_rust;
mod emit_ts;
mod lexer;
mod parser;
mod ts_guard;
mod view;

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use ast::{Context, FileAst, TypesFile, Workspace};

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("Usage:\n  machine check [--dir <contexts_dir>] <file.machine...>\n  machine view <file.machine>\n  machine build --emit ts|rust [--runtime <import>] --out <dir> <file.machine...>\n  machine dev --emit ts|rust [--runtime <import>] --out <dir> [--check-dir <dir>] [--interval-ms <ms>] <file.machine...>");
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
                    println!(
                        "machine check: OK ({} context(s), closed-world dir '{}' verified)",
                        ctxs.len(),
                        dir.display()
                    );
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
            let mut runtime_import = "@fourthplaces/machine-runtime".to_string();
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
            if let Err(msg) = run_build(&emit_lang, &runtime_import, &out_dir, &files) {
                eprintln!("{msg}");
                process::exit(1);
            }
        }
        "dev" => {
            let mut emit_lang = "ts".to_string();
            let mut runtime_import = "@fourthplaces/machine-runtime".to_string();
            let mut out_dir = PathBuf::from(".");
            let mut check_dir: Option<PathBuf> = None;
            let mut interval_ms: u64 = 150;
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
                    "--check-dir" => {
                        check_dir = Some(PathBuf::from(args.get(i + 1).cloned().unwrap_or_default()));
                        i += 2;
                    }
                    "--interval-ms" => {
                        interval_ms = args.get(i + 1).and_then(|s| s.parse().ok()).unwrap_or(150);
                        i += 2;
                    }
                    other => {
                        files.push(other.to_string());
                        i += 1;
                    }
                }
            }
            println!(
                "[machine dev] watching {} .machine file(s){} (poll {}ms)...",
                files.len(),
                check_dir
                    .as_ref()
                    .map(|d| format!(" + '{}'", d.display()))
                    .unwrap_or_default(),
                interval_ms
            );
            let mut last_stamp = BTreeMap::new();
            loop {
                let stamp = snapshot_watch_mtimes(&files, check_dir.as_deref());
                if stamp != last_stamp {
                    let t0 = Instant::now();
                    match run_build_and_check(&emit_lang, &runtime_import, &out_dir, check_dir.as_deref(), &files) {
                        Ok(summary) => {
                            println!("[machine dev] OK in {}ms — {summary}", t0.elapsed().as_millis());
                        }
                        Err(err) => {
                            eprintln!("[machine dev] FAIL ({}ms):\n{err}", t0.elapsed().as_millis());
                        }
                    }
                    // Re-snapshot AFTER emit so generated files don't trigger a duplicate loop!
                    last_stamp = snapshot_watch_mtimes(&files, check_dir.as_deref());
                }
                thread::sleep(Duration::from_millis(interval_ms));
            }
        }
        other => {
            eprintln!("unknown subcommand '{other}'");
            process::exit(2);
        }
    }
}

fn run_build(emit_lang: &str, runtime_import: &str, out_dir: &Path, files: &[String]) -> Result<String, String> {
    run_build_and_check(emit_lang, runtime_import, out_dir, None, files)
}

fn run_build_and_check(
    emit_lang: &str,
    runtime_import: &str,
    out_dir: &Path,
    check_dir: Option<&Path>,
    files: &[String],
) -> Result<String, String> {
    let (ws, shared_types, ctxs) = try_load_files(files)?;
    let diags = checker::check_all(ws.as_ref(), &shared_types, &ctxs);
    if !diags.is_empty() {
        return Err(diags.iter().map(|d| format!("ERROR {d}")).collect::<Vec<_>>().join("\n"));
    }
    fs::create_dir_all(out_dir).map_err(|e| format!("create out dir failed: {e}"))?;
    let mut emitted = 0usize;
    match emit_lang {
        "rust" | "rs" => {
            if !shared_types.is_empty() {
                let types_rs = emit_rust::emit_rust_types(&shared_types);
                let types_file = out_dir.join("types_gen.rs");
                write_if_changed(&types_file, &types_rs)?;
                println!("emitted {}", types_file.display());
                emitted += 1;
            }
            for c in &ctxs {
                let rs = emit_rust::emit_rust_context(c, &ctxs, &shared_types)?;
                let out_file = out_dir.join(format!("{}_gen.rs", emit_rust::to_snake(&c.name)));
                write_if_changed(&out_file, &rs)?;
                println!("emitted {}", out_file.display());
                emitted += 1;
            }
        }
        _ => {
            if !shared_types.is_empty() {
                let types_ts = emit_ts::emit_ts_types(&shared_types);
                let types_file = out_dir.join("types.gen.ts");
                write_if_changed(&types_file, &types_ts)?;
                println!("emitted {}", types_file.display());
                emitted += 1;
            }
            for c in &ctxs {
                let ts = emit_ts::emit_ts_context(c, &ctxs, &shared_types, runtime_import);
                let out_file = out_dir.join(format!("{}.gen.ts", c.name));
                write_if_changed(&out_file, &ts)?;
                println!("emitted {}", out_file.display());
                emitted += 1;
            }
        }
    }
    if let Some(dir) = check_dir {
        let viols = ts_guard::check_context_dir(dir, &ctxs);
        if !viols.is_empty() {
            return Err(viols.iter().map(|v| format!("ERROR {v}")).collect::<Vec<_>>().join("\n"));
        }
    }
    Ok(format!("{} context(s), {} file(s) synced", ctxs.len(), emitted))
}

fn write_if_changed(path: &Path, content: &str) -> Result<(), String> {
    if let Ok(existing) = fs::read_to_string(path) {
        if existing == content {
            return Ok(());
        }
    }
    fs::write(path, content).map_err(|e| format!("write {} failed: {e}", path.display()))
}

fn snapshot_watch_mtimes(files: &[String], check_dir: Option<&Path>) -> BTreeMap<PathBuf, (u64, u128)> {
    let mut out = BTreeMap::new();
    for f in files {
        let p = PathBuf::from(f);
        if let Ok(meta) = fs::metadata(&p) {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            out.insert(p, (meta.len(), mtime));
        }
    }
    if let Some(dir) = check_dir {
        if let Ok(entries) = fs::read_dir(dir) {
            for ent in entries.flatten() {
                let p = ent.path();
                if p.is_file() {
                    if let Ok(meta) = ent.metadata() {
                        let mtime = meta
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                            .map(|d| d.as_nanos())
                            .unwrap_or(0);
                        out.insert(p, (meta.len(), mtime));
                    }
                }
            }
        }
    }
    out
}

fn try_load_files(
    paths: &[String],
) -> Result<(Option<Workspace>, Vec<TypesFile>, Vec<Context>), String> {
    let mut ws = None;
    let mut shared_types = Vec::new();
    let mut ctxs = Vec::new();
    for p in paths {
        let src = fs::read_to_string(Path::new(p)).map_err(|e| format!("failed to read {p}: {e}"))?;
        match parser::parse_file(&src) {
            Ok(FileAst::Workspace(w)) => ws = Some(w),
            Ok(FileAst::Types(tf)) => shared_types.push(tf),
            Ok(FileAst::Context(c)) => ctxs.push(c),
            Err(e) => return Err(format!("parse error in {p}: {e}")),
        }
    }
    Ok((ws, shared_types, ctxs))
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
        let dropdown_src = include_str!("../pilot/dropdown.machine");
        let FileAst::Context(dd) = parser::parse_file(dropdown_src).unwrap() else { panic!() };
        let dd_ts = emit_ts::emit_ts_context(&dd, &[dd.clone()], &[], "../../runtime/index.ts");
        // `closed -> open(itemCount)` should be auto-bound from `triggerClicked(itemCount)`!
        assert!(dd_ts.contains("readonly 'closed'?:"), "expected closed to be auto-bound optional in:\n{dd_ts}");
        assert!(dd_ts.contains("readonly inspect: () => ContextInspection;"));
        assert!(dd_ts.contains("readonly group?: MachineGroup;"));

        let airail_src = include_str!("../pilot/airail.machine");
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
}

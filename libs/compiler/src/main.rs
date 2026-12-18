use machine::ast::{Context, FileAst, TypesFile, Workspace};
use machine::emit::{rust as emit_rust, ts as emit_ts};
use machine::{checker, diff, inspect, parser, ts_guard, view};

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{self, Command};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("Usage:\n  machine check [--dir <contexts_dir>] <file.machine...>\n  machine view <file.machine>\n  machine inspect [--json] [--out <dir>] [--dir <machines_dir>...] [<file.machine...>]\n  machine diff <head.machine> --git-base <ref[:path]> [--summary] | machine diff <base.machine> <head.machine> [--summary]\n  machine build --emit ts|rust [--runtime <import>] --out <dir> <file.machine...>\n  machine dev --emit ts|rust [--runtime <import>] --out <dir> [--check-dir <dir>] [--interval-ms <ms>] <file.machine...>");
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
        "inspect" => {
            let mut out_dir: Option<PathBuf> = None;
            let mut files: Vec<String> = Vec::new();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--json" => i += 1,
                    "--out" => {
                        out_dir = args.get(i + 1).map(PathBuf::from);
                        i += 2;
                    }
                    "--dir" => {
                        let Some(d) = args.get(i + 1) else {
                            eprintln!("machine inspect: --dir requires a directory path");
                            process::exit(2);
                        };
                        collect_machine_files(Path::new(d), &mut files);
                        i += 2;
                    }
                    other if other.starts_with("--") => i += 1,
                    other => {
                        files.push(other.to_string());
                        i += 1;
                    }
                }
            }
            files.sort();
            files.dedup();
            if files.is_empty() {
                eprintln!("Usage: machine inspect [--json] [--out <dir>] [--dir <machines_dir>...] [<files.machine...>]");
                process::exit(2);
            }
            let (ws, shared_types, ctxs) = match try_load_files(&files) {
                Ok(v) => v,
                Err(msg) => {
                    eprintln!("{msg}");
                    process::exit(1);
                }
            };
            if let Some(dir) = out_dir {
                if let Err(e) = fs::create_dir_all(&dir) {
                    eprintln!("machine inspect: failed to create {}: {e}", dir.display());
                    process::exit(1);
                }
                for c in &ctxs {
                    let json = inspect::render_manifest_json_with_types(c, &shared_types);
                    let dest = dir.join(format!("{}.manifest.v1.json", c.name));
                    if let Err(e) = write_if_changed(&dest, &json) {
                        eprintln!("machine inspect: {e}");
                        process::exit(1);
                    }
                    println!("emitted {}", dest.display());
                }
            } else if ctxs.len() == 1 {
                print!("{}", inspect::render_manifest_json_with_types(&ctxs[0], &shared_types));
            } else if ctxs.len() > 1 {
                eprintln!(
                    "machine inspect: {} contexts loaded; pass `--out <dir>` to emit per-context `*.manifest.v1.json` files",
                    ctxs.len()
                );
                process::exit(2);
            } else if let Some(w) = ws {
                println!("{{\"schema\":\"machine.workspace.v1\",\"name\":\"{}\",\"layers\":{:?}}}", w.name, w.layers);
            } else if let Some(tf) = shared_types.first() {
                println!("{{\"schema\":\"machine.types.v1\",\"name\":\"{}\",\"count\":{}}}", tf.name, tf.types.len());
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
        "diff" => cmd_diff(&args[1..]),
        other => {
            eprintln!("unknown subcommand '{other}'");
            process::exit(2);
        }
    }
}

fn repo_relative_path(path: &Path) -> Option<String> {
    let abs = fs::canonicalize(path).ok().unwrap_or_else(|| {
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            env::current_dir()
                .map(|c| c.join(path))
                .unwrap_or_else(|_| path.to_path_buf())
        }
    });
    let search_dir = abs.parent().unwrap_or_else(|| Path::new("."));
    if let Ok(out) = Command::new("git")
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(search_dir)
        .output()
    {
        if out.status.success() {
            let root_str = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if let Ok(canon_root) = fs::canonicalize(&root_str) {
                if let Ok(rel) = abs.strip_prefix(&canon_root) {
                    let s = rel.to_string_lossy().replace('\\', "/");
                    if !s.is_empty() && !s.starts_with('/') && !s.contains("..") {
                        return Some(s);
                    }
                }
            }
        }
    }
    let raw = path.to_string_lossy().replace('\\', "/");
    let trimmed = raw.trim_start_matches("./");
    if !trimmed.is_empty() && !trimmed.starts_with('/') && !trimmed.contains("..") {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn git_show_file(spec: &str, context_dir: Option<&Path>) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(["show", spec]);
    if let Some(d) = context_dir {
        if !d.as_os_str().is_empty() {
            cmd.current_dir(d);
        }
    }
    let output = cmd
        .output()
        .map_err(|e| format!("failed to invoke git show '{spec}': {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "git show '{spec}' failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn parse_context_src(label: &str, src: &str) -> Context {
    match parser::parse_file(src) {
        Ok(FileAst::Context(c)) => c,
        Ok(_) => {
            eprintln!("machine diff: '{label}' is not a `context` .machine file");
            process::exit(1);
        }
        Err(e) => {
            eprintln!("machine diff: parse error in '{label}': {e}");
            process::exit(1);
        }
    }
}

fn cmd_diff(args: &[String]) {
    let mut git_base: Option<String> = None;
    let mut summary = false;
    let mut positional: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--git-base" => {
                let Some(v) = args.get(i + 1) else {
                    eprintln!("Usage: machine diff <head.machine> --git-base <ref[:path]> [--summary]");
                    process::exit(2);
                };
                git_base = Some(v.clone());
                i += 2;
            }
            "--base" => {
                let Some(v) = args.get(i + 1) else {
                    eprintln!("Usage: machine diff <head.machine> --base <base.machine> [--summary]");
                    process::exit(2);
                };
                positional.insert(0, v.clone());
                i += 2;
            }
            "--summary" => {
                summary = true;
                i += 1;
            }
            other if other.starts_with("--") => {
                eprintln!("machine diff: unknown flag '{other}'");
                process::exit(2);
            }
            other => {
                positional.push(other.to_string());
                i += 1;
            }
        }
    }

    let (base_label, base_src, head_path) = if let Some(git_ref) = git_base {
        let Some(head) = positional.first() else {
            eprintln!("Usage: machine diff <head.machine> --git-base <ref[:path]> [--summary]");
            process::exit(2);
        };
        let git_spec = if git_ref.contains(':') {
            git_ref
        } else {
            let rel = repo_relative_path(Path::new(head)).unwrap_or_else(|| {
                eprintln!(
                    "machine diff: cannot resolve repo-relative path for '{head}'; pass --git-base <ref:path>"
                );
                process::exit(1);
            });
            format!("{git_ref}:{rel}")
        };
        let raw = git_show_file(&git_spec, Path::new(head).parent()).unwrap_or_else(|e| {
            eprintln!("machine diff: {e}");
            process::exit(1);
        });
        (git_spec, raw, head.clone())
    } else if positional.len() >= 2 {
        let b = fs::read_to_string(&positional[0]).unwrap_or_else(|e| {
            eprintln!("machine diff: failed to read base '{}': {e}", positional[0]);
            process::exit(1);
        });
        (positional[0].clone(), b, positional[1].clone())
    } else {
        eprintln!(
            "Usage: machine diff <head.machine> --git-base <ref[:path]> [--summary] | machine diff <base.machine> <head.machine> [--summary]"
        );
        process::exit(2);
    };

    let head_src = fs::read_to_string(&head_path).unwrap_or_else(|e| {
        eprintln!("machine diff: failed to read head '{head_path}': {e}");
        process::exit(1);
    });
    let base_ctx = parse_context_src(&base_label, &base_src);
    let head_ctx = parse_context_src(&head_path, &head_src);

    let findings = diff::semantic_diff(&base_ctx, &head_ctx);
    if summary {
        print!("{}", diff::render_review_card(&base_ctx, &head_ctx, &findings));
        if !findings.is_empty() {
            process::exit(1);
        }
    } else if findings.is_empty() {
        println!(
            "machine diff: OK ('{}' — 0 invariant regressions or authority widenings)",
            head_ctx.name
        );
    } else {
        for f in &findings {
            eprintln!("BLOCKED {f}");
        }
        process::exit(1);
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

fn collect_machine_files(dir: &Path, out: &mut Vec<String>) {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) => {
            eprintln!("machine inspect: failed to read directory {}: {e}", dir.display());
            process::exit(1);
        }
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        if p.is_dir() {
            collect_machine_files(&p, out);
        } else if p.extension().and_then(|s| s.to_str()) == Some("machine") {
            out.push(p.to_string_lossy().into_owned());
        }
    }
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


use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::ast::Context;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileRole {
    Pure,
    Io,
    Gen,
}

#[derive(Debug, Clone)]
pub struct TsViolation {
    pub file: String,
    pub line: usize,
    pub message: String,
}

impl std::fmt::Display for TsViolation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[ts-guard] {}:{}: {}", self.file, self.line, self.message)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TokKind {
    Ident(String),
    StringLit(String),
    Punct(char),
}

#[derive(Debug, Clone)]
struct Tok {
    kind: TokKind,
    line: usize,
}

struct Comment {
    text: String,
    line: usize,
}

fn tokenize_ts(src: &str) -> (Vec<Tok>, Vec<Comment>) {
    let bytes: Vec<char> = src.chars().collect();
    let n = bytes.len();
    let mut i = 0;
    let mut line = 1;
    let mut toks = Vec::new();
    let mut comments = Vec::new();

    while i < n {
        let ch = bytes[i];
        if ch == '\n' {
            line += 1;
            i += 1;
            continue;
        }
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        // Line comment
        if ch == '/' && i + 1 < n && bytes[i + 1] == '/' {
            let start_line = line;
            i += 2;
            let mut text = String::new();
            while i < n && bytes[i] != '\n' {
                text.push(bytes[i]);
                i += 1;
            }
            comments.push(Comment { text, line: start_line });
            continue;
        }
        // Block comment
        if ch == '/' && i + 1 < n && bytes[i + 1] == '*' {
            let start_line = line;
            i += 2;
            let mut text = String::new();
            while i < n {
                if bytes[i] == '*' && i + 1 < n && bytes[i + 1] == '/' {
                    i += 2;
                    break;
                }
                if bytes[i] == '\n' {
                    line += 1;
                }
                text.push(bytes[i]);
                i += 1;
            }
            comments.push(Comment { text, line: start_line });
            continue;
        }
        // Single or double-quoted string
        if ch == '\'' || ch == '"' {
            let quote = ch;
            let start_line = line;
            i += 1;
            let mut val = String::new();
            while i < n && bytes[i] != quote {
                if bytes[i] == '\\' && i + 1 < n {
                    i += 1;
                    val.push(bytes[i]);
                    i += 1;
                } else {
                    if bytes[i] == '\n' {
                        line += 1;
                    }
                    val.push(bytes[i]);
                    i += 1;
                }
            }
            if i < n {
                i += 1;
            }
            toks.push(Tok { kind: TokKind::StringLit(val), line: start_line });
            continue;
        }
        // Template literal: skip literal text, lex `${ ... }` interpolations!
        if ch == '`' {
            let start_line = line;
            i += 1;
            let mut depth = 0usize;
            while i < n {
                if bytes[i] == '\\' && i + 1 < n {
                    i += 2;
                    continue;
                }
                if bytes[i] == '\n' {
                    line += 1;
                }
                if bytes[i] == '`' && depth == 0 {
                    i += 1;
                    break;
                }
                if bytes[i] == '$' && i + 1 < n && bytes[i + 1] == '{' {
                    i += 2;
                    depth += 1;
                    // Lex inner expression until matching '}'
                    let mut inner_src = String::new();
                    let inner_start = line;
                    let mut braces = 1usize;
                    while i < n && braces > 0 {
                        if bytes[i] == '{' {
                            braces += 1;
                        } else if bytes[i] == '}' {
                            braces -= 1;
                            if braces == 0 {
                                i += 1;
                                break;
                            }
                        }
                        if bytes[i] == '\n' {
                            line += 1;
                        }
                        inner_src.push(bytes[i]);
                        i += 1;
                    }
                    depth -= 1;
                    let (mut inner_toks, mut inner_comments) = tokenize_ts(&inner_src);
                    for t in &mut inner_toks {
                        t.line += inner_start - 1;
                    }
                    for c in &mut inner_comments {
                        c.line += inner_start - 1;
                    }
                    toks.extend(inner_toks);
                    comments.extend(inner_comments);
                    continue;
                }
                i += 1;
            }
            toks.push(Tok { kind: TokKind::StringLit(String::new()), line: start_line });
            continue;
        }
        // Identifier
        if ch.is_ascii_alphabetic() || ch == '_' || ch == '$' {
            let start_line = line;
            let mut id = String::new();
            while i < n && (bytes[i].is_ascii_alphanumeric() || bytes[i] == '_' || bytes[i] == '$') {
                id.push(bytes[i]);
                i += 1;
            }
            toks.push(Tok { kind: TokKind::Ident(id), line: start_line });
            continue;
        }
        // Number literal (skip)
        if ch.is_ascii_digit() {
            while i < n && (bytes[i].is_ascii_alphanumeric() || bytes[i] == '_' || bytes[i] == '.') {
                i += 1;
            }
            continue;
        }
        toks.push(Tok { kind: TokKind::Punct(ch), line });
        i += 1;
    }

    (toks, comments)
}

const PURE_FORBIDDEN_GLOBALS: &[&str] = &[
    "fetch",
    "EventSource",
    "WebSocket",
    "XMLHttpRequest",
    "localStorage",
    "sessionStorage",
    "indexedDB",
    "navigator",
    "window",
    "document",
    "globalThis",
    "process",
    "setTimeout",
    "setInterval",
    "setImmediate",
    "queueMicrotask",
    "requestAnimationFrame",
    "Date",
    "performance",
    "crypto",
];

const IO_FORBIDDEN_GLOBALS: &[&str] = &[
    "fetch",
    "EventSource",
    "WebSocket",
    "XMLHttpRequest",
    "localStorage",
    "sessionStorage",
    "indexedDB",
    "window",
    "document",
    "globalThis",
    "setTimeout",
    "setInterval",
];

const COMMENT_ESCAPES: &[&str] = &[
    "@ts-ignore",
    "@ts-expect-error",
    "@ts-nocheck",
    "eslint-disable",
];

pub fn check_ts_source(file_label: &str, ctx_name: &str, role: FileRole, src: &str) -> Vec<TsViolation> {
    let mut violations = Vec::new();
    let (toks, comments) = tokenize_ts(src);

    if role == FileRole::Gen {
        if !src.starts_with("// GENERATED by `machine build --emit ts` — DO NOT EDIT") {
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: 1,
                message: "generated file header missing or tampered with".into(),
            });
        }
        // Generated files must ALSO contain zero `any`!
        for (idx, t) in toks.iter().enumerate() {
            if is_type_any(&toks, idx) {
                violations.push(TsViolation {
                    file: file_label.to_string(),
                    line: t.line,
                    message: "generated file contains forbidden `any` type".into(),
                });
            }
        }
        return violations;
    }

    // 1. Comment escape directives (pure & io)
    for c in &comments {
        for pat in COMMENT_ESCAPES {
            if c.text.contains(pat) {
                violations.push(TsViolation {
                    file: file_label.to_string(),
                    line: c.line,
                    message: format!("forbidden compiler/linter bypass directive '{pat}'"),
                });
            }
        }
    }

    // 2. Token-level checks (pure & io)
    let len = toks.len();
    let mut brace_depth = 0usize;
    let mut paren_depth = 0usize;
    let mut bracket_depth = 0usize;
    for i in 0..len {
        let tok = &toks[i];
        let prev = if i > 0 { Some(&toks[i - 1].kind) } else { None };
        let next = if i + 1 < len { Some(&toks[i + 1].kind) } else { None };
        let at_top_level = brace_depth == 0 && paren_depth == 0 && bracket_depth == 0;

        match tok.kind {
            TokKind::Punct('{') => brace_depth += 1,
            TokKind::Punct('}') => brace_depth = brace_depth.saturating_sub(1),
            TokKind::Punct('(') => paren_depth += 1,
            TokKind::Punct(')') => paren_depth = paren_depth.saturating_sub(1),
            TokKind::Punct('[') => bracket_depth += 1,
            TokKind::Punct(']') => bracket_depth = bracket_depth.saturating_sub(1),
            _ => {}
        }

        // Zero hidden module-level state: ban `var` everywhere and top-level `let` / `new Map|Set|WeakMap|WeakSet`
        if matches!(&tok.kind, TokKind::Ident(s) if s == "var") && !matches!(prev, Some(TokKind::Punct('.'))) {
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: "forbidden `var` declaration inside pure/io file".into(),
            });
        }
        if at_top_level && matches!(&tok.kind, TokKind::Ident(s) if s == "let") && !matches!(prev, Some(TokKind::Punct('.'))) {
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: "forbidden top-level mutable `let` binding (no hidden module state allowed; keep state in `.machine`)".into(),
            });
        }
        if at_top_level
            && matches!(&tok.kind, TokKind::Ident(s) if s == "new")
            && matches!(next, Some(TokKind::Ident(c)) if matches!(c.as_str(), "Map" | "Set" | "WeakMap" | "WeakSet"))
        {
            let cname = match next {
                Some(TokKind::Ident(c)) => c.as_str(),
                _ => "",
            };
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: format!(
                    "forbidden top-level mutable collection `new {cname}` (no hidden module state allowed; keep state in `.machine`)"
                ),
            });
        }

        // Type escapes: `: any`, `as any`, `<any>`, `| any`, `& any`, `, any`
        if is_type_any(&toks, i) {
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: "forbidden type escape `any`".into(),
            });
        }

        // `as unknown` or `as never`
        if matches!(&tok.kind, TokKind::Ident(s) if s == "as") {
            if matches!(next, Some(TokKind::Ident(t)) if t == "unknown" || t == "never") {
                let target = match next {
                    Some(TokKind::Ident(t)) => t.as_str(),
                    _ => "",
                };
                violations.push(TsViolation {
                    file: file_label.to_string(),
                    line: tok.line,
                    message: format!("forbidden cast escape `as {target}`"),
                });
            }
        }

        // Dynamic code execution: `eval(...)`, `Function(...)`
        if matches!(&tok.kind, TokKind::Ident(s) if s == "eval" || s == "Function")
            && !matches!(prev, Some(TokKind::Punct('.')))
            && matches!(next, Some(TokKind::Punct('(')))
        {
            let name = match &tok.kind {
                TokKind::Ident(s) => s.as_str(),
                _ => "",
            };
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: format!("forbidden dynamic code execution `{name}(...)`"),
            });
        }

        // Empty catch block: `catch { }` or `catch (e) { }`
        if matches!(&tok.kind, TokKind::Ident(s) if s == "catch") {
            let mut j = i + 1;
            if j < len && toks[j].kind == TokKind::Punct('(') {
                let mut depth = 1usize;
                j += 1;
                while j < len && depth > 0 {
                    match toks[j].kind {
                        TokKind::Punct('(') => depth += 1,
                        TokKind::Punct(')') => depth -= 1,
                        _ => {}
                    }
                    j += 1;
                }
            }
            if j + 1 < len && toks[j].kind == TokKind::Punct('{') && toks[j + 1].kind == TokKind::Punct('}') {
                violations.push(TsViolation {
                    file: file_label.to_string(),
                    line: tok.line,
                    message: "forbidden empty `catch {}` block (silent error swallowing)".into(),
                });
            }
        }

        // Import whitelist
        if matches!(&tok.kind, TokKind::Ident(s) if s == "import") {
            let is_type_import = matches!(next, Some(TokKind::Ident(s)) if s == "type");
            // Find `from "..."` or bare `import "..."`
            let mut j = i + 1;
            let mut spec: Option<&str> = None;
            if j < len {
                if let TokKind::StringLit(s) = &toks[j].kind {
                    spec = Some(s.as_str());
                } else {
                    while j < len {
                        if matches!(&toks[j].kind, TokKind::Ident(s) if s == "from") {
                            if j + 1 < len {
                                if let TokKind::StringLit(s) = &toks[j + 1].kind {
                                    spec = Some(s.as_str());
                                }
                            }
                            break;
                        }
                        if toks[j].kind == TokKind::Punct(';') {
                            break;
                        }
                        j += 1;
                    }
                }
            }
            if let Some(import_path) = spec {
                let allowed_own_gen = is_own_gen_import(import_path, ctx_name);
                let allowed_shared_types = is_shared_types_gen_import(import_path);
                match role {
                    FileRole::Pure => {
                        if !allowed_own_gen && !(is_type_import && allowed_shared_types) {
                            violations.push(TsViolation {
                                file: file_label.to_string(),
                                line: tok.line,
                                message: format!(
                                    "pure file may only import from its own '{ctx_name}.gen.ts' or `import type` from 'types.gen.ts' (forbidden import '{import_path}')"
                                ),
                            });
                        }
                    }
                    FileRole::Io => {
                        if !allowed_own_gen && !is_type_import {
                            violations.push(TsViolation {
                                file: file_label.to_string(),
                                line: tok.line,
                                message: format!(
                                    "io file value imports must come from '{ctx_name}.gen.ts' (use `import type` for port interfaces; forbidden value import '{import_path}')"
                                ),
                            });
                        }
                    }
                    FileRole::Gen => {}
                }
            }
        }

        // Role-specific purity / capability walls
        if let TokKind::Ident(id) = &tok.kind {
            let is_prop_access = matches!(prev, Some(TokKind::Punct('.')));
            let is_obj_key = matches!(next, Some(TokKind::Punct(':'))) && !matches!(prev, Some(TokKind::Punct('?')));
            if !is_prop_access && !is_obj_key {
                match role {
                    FileRole::Pure => {
                        if id == "async" || id == "await" || id == "Promise" {
                            violations.push(TsViolation {
                                file: file_label.to_string(),
                                line: tok.line,
                                message: format!("forbidden async/promise primitive `{id}` inside pure file"),
                            });
                        }
                        if PURE_FORBIDDEN_GLOBALS.contains(&id.as_str()) {
                            violations.push(TsViolation {
                                file: file_label.to_string(),
                                line: tok.line,
                                message: format!("forbidden impure/ambient identifier `{id}` inside pure file"),
                            });
                        }
                        if id == "Math"
                            && i + 2 < len
                            && toks[i + 1].kind == TokKind::Punct('.')
                            && matches!(&toks[i + 2].kind, TokKind::Ident(m) if m == "random")
                        {
                            violations.push(TsViolation {
                                file: file_label.to_string(),
                                line: tok.line,
                                message: "forbidden nondeterministic `Math.random` inside pure file".into(),
                            });
                        }
                    }
                    FileRole::Io => {
                        let is_typeof_type = matches!(prev, Some(TokKind::Ident(k)) if k == "typeof");
                        if !is_typeof_type && IO_FORBIDDEN_GLOBALS.contains(&id.as_str()) {
                            violations.push(TsViolation {
                                file: file_label.to_string(),
                                line: tok.line,
                                message: format!(
                                    "forbidden ambient I/O global `{id}` inside io file (must go through declared `uses: [...]` ports)"
                                ),
                            });
                        }
                    }
                    FileRole::Gen => {}
                }
            }
        }
    }

    violations
}

fn is_type_any(toks: &[Tok], i: usize) -> bool {
    if !matches!(&toks[i].kind, TokKind::Ident(s) if s == "any") {
        return false;
    }
    let prev = if i > 0 { Some(&toks[i - 1].kind) } else { None };
    let next = if i + 1 < toks.len() { Some(&toks[i + 1].kind) } else { None };
    // Never flag property access `.any` or object key `any:`
    if matches!(prev, Some(TokKind::Punct('.'))) || matches!(next, Some(TokKind::Punct(':'))) {
        return false;
    }
    match prev {
        Some(TokKind::Punct(':' | '<' | '|' | '&' | ',')) => true,
        Some(TokKind::Ident(k)) if k == "as" => true,
        _ => false,
    }
}

fn is_own_gen_import(import_path: &str, ctx_name: &str) -> bool {
    let norm = import_path.trim();
    let expected_ts = format!("{ctx_name}.gen.ts");
    let expected_js = format!("{ctx_name}.gen.js");
    let expected_bare = format!("{ctx_name}.gen");
    norm == format!("./{expected_ts}")
        || norm == format!("./gen/{expected_ts}")
        || norm == format!("./{expected_js}")
        || norm == format!("./gen/{expected_js}")
        || norm == format!("./{expected_bare}")
        || norm == format!("./gen/{expected_bare}")
}

/// Closed-world directory check:
/// - Every `.ts`/`.tsx`/`.js`/`.mjs`/`.cjs` file under `dir` must belong to a declared context
///   as `<ctx>.gen.ts`, `<ctx>.pure.ts`, or `<ctx>.io.ts`.
/// - Every `*.pure.ts`, `*.io.ts`, and `*.gen.ts` is verified against the purity & type-escape walls.
pub fn check_context_dir(dir: &Path, contexts: &[Context]) -> Vec<TsViolation> {
    let mut violations = Vec::new();
    let declared: BTreeSet<&str> = contexts.iter().map(|c| c.name.as_str()).collect();
    let mut files = Vec::new();
    collect_files(dir, &mut files);
    files.sort();

    for path in files {
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if !matches!(ext, "ts" | "tsx" | "js" | "mjs" | "cjs") {
            continue;
        }
        let fname = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let label = path.display().to_string();

        let classified = classify_context_file(fname, &declared);
        let Some((ctx_name, role)) = classified else {
            violations.push(TsViolation {
                file: label,
                line: 1,
                message: format!(
                    "closed-world violation: unlisted code file '{fname}' (only <ctx>.gen.ts, <ctx>.pure.ts, <ctx>.io.ts for declared contexts are allowed)"
                ),
            });
            continue;
        };

        match fs::read_to_string(&path) {
            Ok(src) => violations.extend(check_ts_source(&label, ctx_name, role, &src)),
            Err(e) => violations.push(TsViolation {
                file: label,
                line: 1,
                message: format!("failed to read file: {e}"),
            }),
        }
    }

    violations
}

fn is_shared_types_gen_import(import_path: &str) -> bool {
    let norm = import_path.trim();
    norm == "./types.gen.ts"
        || norm == "./gen/types.gen.ts"
        || norm == "./types.gen.js"
        || norm == "./gen/types.gen.js"
        || norm == "./types.gen"
        || norm == "./gen/types.gen"
}

fn classify_context_file<'a>(fname: &str, declared: &BTreeSet<&'a str>) -> Option<(&'a str, FileRole)> {
    if fname == "types.gen.ts" {
        return Some(("types", FileRole::Gen));
    }
    for (suffix, role) in [
        (".gen.ts", FileRole::Gen),
        (".pure.ts", FileRole::Pure),
        (".io.ts", FileRole::Io),
    ] {
        if let Some(stem) = fname.strip_suffix(suffix) {
            if let Some(&ctx) = declared.get(stem) {
                return Some((ctx, role));
            }
        }
    }
    None
}

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_files(&p, out);
        } else {
            out.push(p);
        }
    }
}

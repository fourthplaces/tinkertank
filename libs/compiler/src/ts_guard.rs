use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::ast::Context;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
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
    NumberLit,
    RegexLit,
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

struct LexError {
    line: usize,
    message: String,
}

fn can_start_regex(toks: &[Tok]) -> bool {
    let Some(last) = toks.last() else {
        return true;
    };
    match &last.kind {
        TokKind::Punct(c) => matches!(
            c,
            '(' | '[' | '{' | ',' | ';' | ':' | '=' | '!' | '?' | '&' | '|' | '^' | '~' | '+'
                | '-' | '*' | '%' | '<' | '>' | '/'
        ),
        TokKind::Ident(k) => matches!(
            k.as_str(),
            "return"
                | "case"
                | "throw"
                | "in"
                | "of"
                | "instanceof"
                | "typeof"
                | "void"
                | "delete"
                | "yield"
                | "await"
                | "new"
                | "else"
                | "do"
        ),
        TokKind::StringLit(_) | TokKind::NumberLit | TokKind::RegexLit => false,
    }
}

fn scan_template_chunk(
    bytes: &[char],
    i: &mut usize,
    line: &mut usize,
    start_line: usize,
    toks: &mut Vec<Tok>,
    template_brace_stack: &mut Vec<usize>,
    errors: &mut Vec<LexError>,
) {
    let n = bytes.len();
    while *i < n {
        let ch = bytes[*i];
        if ch == '\\' {
            if *i + 1 < n {
                if bytes[*i + 1] == '\n' {
                    *line += 1;
                }
                *i += 2;
                continue;
            } else {
                *i += 1;
                errors.push(LexError {
                    line: start_line,
                    message: "unterminated escape at end of template literal".into(),
                });
                return;
            }
        }
        if ch == '\n' {
            *line += 1;
            *i += 1;
            continue;
        }
        if ch == '`' {
            *i += 1;
            toks.push(Tok {
                kind: TokKind::StringLit(String::new()),
                line: start_line,
            });
            return;
        }
        if ch == '$' && *i + 1 < n && bytes[*i + 1] == '{' {
            *i += 2;
            template_brace_stack.push(0);
            return;
        }
        *i += 1;
    }
    errors.push(LexError {
        line: start_line,
        message: "unterminated template literal".into(),
    });
}

fn tokenize_ts(src: &str) -> (Vec<Tok>, Vec<Comment>, Vec<LexError>) {
    let bytes: Vec<char> = src.chars().collect();
    let n = bytes.len();
    let mut i = 0;
    let mut line = 1;
    let mut toks = Vec::new();
    let mut comments = Vec::new();
    let mut errors = Vec::new();
    let mut template_brace_stack: Vec<usize> = Vec::new();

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
            comments.push(Comment {
                text,
                line: start_line,
            });
            continue;
        }
        // Block comment (fail closed if unterminated)
        if ch == '/' && i + 1 < n && bytes[i + 1] == '*' {
            let start_line = line;
            i += 2;
            let mut text = String::new();
            let mut closed = false;
            while i < n {
                if bytes[i] == '*' && i + 1 < n && bytes[i + 1] == '/' {
                    i += 2;
                    closed = true;
                    break;
                }
                if bytes[i] == '\n' {
                    line += 1;
                }
                text.push(bytes[i]);
                i += 1;
            }
            if !closed {
                errors.push(LexError {
                    line: start_line,
                    message: "unterminated block comment".into(),
                });
            }
            comments.push(Comment {
                text,
                line: start_line,
            });
            continue;
        }
        // RegExp literal (prevents `/\`/` or `/{/` from desynchronizing the lexer)
        if ch == '/' && can_start_regex(&toks) {
            let start_line = line;
            i += 1;
            let mut in_class = false;
            let mut closed = false;
            while i < n {
                let c = bytes[i];
                if c == '\n' || c == '\r' {
                    break;
                }
                if c == '\\' && i + 1 < n {
                    if bytes[i + 1] == '\n' || bytes[i + 1] == '\r' {
                        break;
                    }
                    i += 2;
                    continue;
                }
                if c == '[' {
                    in_class = true;
                } else if c == ']' {
                    in_class = false;
                } else if c == '/' && !in_class {
                    i += 1;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                errors.push(LexError {
                    line: start_line,
                    message: "unterminated regular expression literal".into(),
                });
            } else {
                // Consume regex flags (e.g. g, i, m, s, u, v, y, d)
                while i < n && bytes[i].is_ascii_alphabetic() {
                    i += 1;
                }
                toks.push(Tok {
                    kind: TokKind::RegexLit,
                    line: start_line,
                });
            }
            continue;
        }
        // Single or double-quoted string (fail closed if unterminated or raw newline)
        if ch == '\'' || ch == '"' {
            let quote = ch;
            let start_line = line;
            i += 1;
            let mut val = String::new();
            let mut closed = false;
            while i < n {
                let c = bytes[i];
                if c == quote {
                    i += 1;
                    closed = true;
                    break;
                }
                if c == '\n' || c == '\r' {
                    break;
                }
                if c == '\\' && i + 1 < n {
                    if bytes[i + 1] == '\n' {
                        line += 1;
                        i += 2;
                        continue;
                    }
                    i += 1;
                    val.push(bytes[i]);
                    i += 1;
                } else {
                    val.push(c);
                    i += 1;
                }
            }
            if !closed {
                errors.push(LexError {
                    line: start_line,
                    message: "unterminated string literal".into(),
                });
            }
            toks.push(Tok {
                kind: TokKind::StringLit(val),
                line: start_line,
            });
            continue;
        }
        // Template literal: scan chunk and push onto template_brace_stack on `${`
        if ch == '`' {
            let start_line = line;
            i += 1;
            scan_template_chunk(
                &bytes,
                &mut i,
                &mut line,
                start_line,
                &mut toks,
                &mut template_brace_stack,
                &mut errors,
            );
            continue;
        }
        // Backslash outside literal/comment (blocks Unicode identifier escapes like `win\u0064ow`)
        if ch == '\\' {
            errors.push(LexError {
                line,
                message: "forbidden escape sequence outside literal (Unicode identifier escapes are disallowed)".into(),
            });
            i += 1;
            continue;
        }
        // Brace tracking for template `${ ... }` interpolations
        if ch == '{' {
            if let Some(top) = template_brace_stack.last_mut() {
                *top += 1;
            }
            toks.push(Tok {
                kind: TokKind::Punct('{'),
                line,
            });
            i += 1;
            continue;
        }
        if ch == '}' {
            if template_brace_stack.last() == Some(&0) {
                template_brace_stack.pop();
                let resume_line = line;
                i += 1;
                scan_template_chunk(
                    &bytes,
                    &mut i,
                    &mut line,
                    resume_line,
                    &mut toks,
                    &mut template_brace_stack,
                    &mut errors,
                );
                continue;
            }
            if let Some(top) = template_brace_stack.last_mut() {
                *top = top.saturating_sub(1);
            }
            toks.push(Tok {
                kind: TokKind::Punct('}'),
                line,
            });
            i += 1;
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
            toks.push(Tok {
                kind: TokKind::Ident(id),
                line: start_line,
            });
            continue;
        }
        // Number literal
        if ch.is_ascii_digit() {
            let start_line = line;
            while i < n && (bytes[i].is_ascii_alphanumeric() || bytes[i] == '_' || bytes[i] == '.') {
                i += 1;
            }
            toks.push(Tok {
                kind: TokKind::NumberLit,
                line: start_line,
            });
            continue;
        }
        toks.push(Tok {
            kind: TokKind::Punct(ch),
            line,
        });
        i += 1;
    }

    if !template_brace_stack.is_empty() {
        errors.push(LexError {
            line,
            message: "unterminated template literal interpolation `${...}`".into(),
        });
    }

    (toks, comments, errors)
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
    "global",
    "self",
    "process",
    "Deno",
    "Bun",
    "require",
    "module",
    "exports",
    "setTimeout",
    "setInterval",
    "clearTimeout",
    "clearInterval",
    "setImmediate",
    "clearImmediate",
    "queueMicrotask",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "Date",
    "performance",
    "crypto",
    "console",
    "Reflect",
    "Proxy",
    "Worker",
    "SharedWorker",
    "BroadcastChannel",
    "MessageChannel",
    "importScripts",
    "AbortController",
    "AbortSignal",
];

const IO_FORBIDDEN_GLOBALS: &[&str] = &[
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
    "global",
    "self",
    "process",
    "Deno",
    "Bun",
    "require",
    "module",
    "exports",
    "setTimeout",
    "setInterval",
    "clearTimeout",
    "clearInterval",
    "setImmediate",
    "clearImmediate",
    "queueMicrotask",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "Date",
    "performance",
    "crypto",
    "Reflect",
    "Proxy",
    "Worker",
    "SharedWorker",
    "BroadcastChannel",
    "MessageChannel",
    "importScripts",
];

const GEN_FORBIDDEN_GLOBALS: &[&str] = &[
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
    "global",
    "self",
    "process",
    "Deno",
    "Bun",
    "require",
    "module",
    "exports",
    "setTimeout",
    "setInterval",
    "clearTimeout",
    "clearInterval",
    "setImmediate",
    "clearImmediate",
    "queueMicrotask",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "Date",
    "performance",
    "crypto",
    "Reflect",
    "Proxy",
    "Worker",
    "SharedWorker",
    "BroadcastChannel",
    "MessageChannel",
    "importScripts",
];

const DYNAMIC_EXEC_IDENTS: &[&str] = &[
    "eval",
    "Function",
    "AsyncFunction",
    "GeneratorFunction",
    "AsyncGeneratorFunction",
];

const MUTABLE_CONSTRUCTORS: &[&str] = &[
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "Array",
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
    "DataView",
    "ArrayBuffer",
    "SharedArrayBuffer",
    "Date",
    "RegExp",
];

const COMMENT_ESCAPES: &[&str] = &[
    "@ts-ignore",
    "@ts-expect-error",
    "@ts-nocheck",
    "eslint-disable",
];

fn is_forbidden_gen_type_pkg(spec: &str) -> bool {
    let lower = spec.trim().to_ascii_lowercase();
    lower.starts_with("node:")
        || lower.starts_with("bun:")
        || lower.starts_with("deno:")
        || lower.starts_with("@tauri-apps/")
        || matches!(
            lower.as_str(),
            "fs" | "fs/promises"
                | "path"
                | "os"
                | "child_process"
                | "worker_threads"
                | "net"
                | "http"
                | "https"
                | "http2"
                | "dgram"
                | "dns"
                | "tls"
                | "crypto"
                | "stream"
                | "cluster"
                | "process"
                | "vm"
                | "module"
                | "inspector"
                | "v8"
                | "async_hooks"
                | "perf_hooks"
                | "diagnostics_channel"
                | "tauri"
        )
}

pub fn check_ts_source(file_label: &str, ctx_name: &str, role: FileRole, src: &str) -> Vec<TsViolation> {
    let mut violations = Vec::new();
    let (toks, comments, lex_errors) = tokenize_ts(src);

    // 0. Lexer fail-closed errors
    for err in lex_errors {
        violations.push(TsViolation {
            file: file_label.to_string(),
            line: err.line,
            message: format!("lexer fail-closed error: {}", err.message),
        });
    }

    // 1. Comment escape directives (ALL roles, including Gen)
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

    if role == FileRole::Gen {
        if !src.starts_with("// GENERATED by `machine build --emit ts` — DO NOT EDIT") {
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: 1,
                message: "generated file header missing or tampered with".into(),
            });
        }
        let len = toks.len();
        let mut brace_depth = 0usize;
        for i in 0..len {
            let tok = &toks[i];
            let prev = if i > 0 { Some(&toks[i - 1].kind) } else { None };
            let next = if i + 1 < len { Some(&toks[i + 1].kind) } else { None };
            match tok.kind {
                TokKind::Punct('{') => brace_depth += 1,
                TokKind::Punct('}') => brace_depth = brace_depth.saturating_sub(1),
                _ => {}
            }
            if is_type_any(&toks, i) {
                violations.push(TsViolation {
                    file: file_label.to_string(),
                    line: tok.line,
                    message: "generated file contains forbidden `any` type".into(),
                });
            }
            // Dynamic import / import.meta / value imports from non-relative specs in Gen
            if matches!(&tok.kind, TokKind::Ident(s) if s == "import")
                && !matches!(prev, Some(TokKind::Punct('.')))
            {
                if matches!(next, Some(TokKind::Punct('('))) {
                    violations.push(TsViolation {
                        file: file_label.to_string(),
                        line: tok.line,
                        message: "generated file contains forbidden dynamic `import(...)`".into(),
                    });
                } else if matches!(next, Some(TokKind::Punct('.'))) {
                    violations.push(TsViolation {
                        file: file_label.to_string(),
                        line: tok.line,
                        message: "generated file contains forbidden `import.meta`".into(),
                    });
                } else if let Some((is_type_import, import_path)) = parse_import_clause(&toks, i) {
                    let is_rel = import_path.starts_with("./") || import_path.starts_with("../");
                    let is_runtime_pkg = import_path == "@fourthplaces/machine-runtime";
                    if !is_type_import && !is_rel && !is_runtime_pkg {
                        violations.push(TsViolation {
                            file: file_label.to_string(),
                            line: tok.line,
                            message: format!(
                                "generated file contains forbidden non-relative value import '{import_path}'"
                            ),
                        });
                    }
                    if is_type_import && !is_rel && is_forbidden_gen_type_pkg(import_path) {
                        violations.push(TsViolation {
                            file: file_label.to_string(),
                            line: tok.line,
                            message: format!(
                                "generated file contains forbidden package type import '{import_path}'"
                            ),
                        });
                    }
                }
            }
            if let TokKind::Ident(id) = &tok.kind {
                let is_prop_access = matches!(prev, Some(TokKind::Punct('.')));
                let is_obj_key = is_object_key(&toks, i, brace_depth > 0);
                if is_prop_access && id == "constructor" {
                    violations.push(TsViolation {
                        file: file_label.to_string(),
                        line: tok.line,
                        message: "generated file contains forbidden `.constructor` access".into(),
                    });
                }
                if !is_prop_access && !is_obj_key {
                    if DYNAMIC_EXEC_IDENTS.contains(&id.as_str()) {
                        violations.push(TsViolation {
                            file: file_label.to_string(),
                            line: tok.line,
                            message: format!("generated file contains forbidden `{id}`"),
                        });
                    }
                    if GEN_FORBIDDEN_GLOBALS.contains(&id.as_str()) {
                        violations.push(TsViolation {
                            file: file_label.to_string(),
                            line: tok.line,
                            message: format!("generated file contains forbidden ambient global `{id}`"),
                        });
                    }
                }
            }
        }
        return violations;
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
        let at_top_level_stmt = brace_depth == 0 && paren_depth == 0 && bracket_depth == 0;
        let at_module_scope = brace_depth == 0;

        match tok.kind {
            TokKind::Punct('{') => brace_depth += 1,
            TokKind::Punct('}') => brace_depth = brace_depth.saturating_sub(1),
            TokKind::Punct('(') => paren_depth += 1,
            TokKind::Punct(')') => paren_depth = paren_depth.saturating_sub(1),
            TokKind::Punct('[') => bracket_depth += 1,
            TokKind::Punct(']') => bracket_depth = bracket_depth.saturating_sub(1),
            _ => {}
        }

        // Zero hidden module-level state:
        // - ban `var` everywhere
        // - ban `let`, `class`, `new <MutableCollection>`, `Object.create(...)` at module scope (`brace_depth == 0`, even inside parens!)
        // - ban top-level mutable object/array literal bindings (`const x = {}` / `const x = []` unless `as const`)
        if matches!(&tok.kind, TokKind::Ident(s) if s == "var")
            && !matches!(prev, Some(TokKind::Punct('.')))
            && !is_object_key(&toks, i, brace_depth > 0)
        {
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: "forbidden `var` declaration inside pure/io file".into(),
            });
        }
        if at_module_scope
            && matches!(&tok.kind, TokKind::Ident(s) if s == "let")
            && !matches!(prev, Some(TokKind::Punct('.')))
        {
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: "forbidden top-level mutable `let` binding (no hidden module state allowed; keep state in `.machine`)".into(),
            });
        }
        if at_module_scope
            && matches!(&tok.kind, TokKind::Ident(s) if s == "class")
            && !matches!(prev, Some(TokKind::Punct('.')))
        {
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: "forbidden top-level `class` declaration inside pure/io file (no hidden static/instance state allowed)".into(),
            });
        }
        if at_module_scope
            && matches!(&tok.kind, TokKind::Ident(s) if s == "new")
            && !matches!(prev, Some(TokKind::Punct('.')))
            && matches!(next, Some(TokKind::Ident(c)) if MUTABLE_CONSTRUCTORS.contains(&c.as_str()))
        {
            let cname = match next {
                Some(TokKind::Ident(c)) => c.as_str(),
                _ => "",
            };
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: format!(
                    "forbidden top-level mutable object `new {cname}` (no hidden module state allowed; keep state in `.machine`)"
                ),
            });
        }
        if at_module_scope
            && matches!(&tok.kind, TokKind::Ident(s) if s == "Object")
            && !matches!(prev, Some(TokKind::Punct('.')))
            && i + 2 < len
            && toks[i + 1].kind == TokKind::Punct('.')
            && matches!(&toks[i + 2].kind, TokKind::Ident(m) if m == "create")
        {
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: "forbidden top-level `Object.create(...)` (no hidden module state allowed; keep state in `.machine`)".into(),
            });
        }
        if at_top_level_stmt
            && matches!(&tok.kind, TokKind::Ident(s) if s == "const")
            && !matches!(prev, Some(TokKind::Punct('.')))
            && is_top_level_mutable_literal_const(&toks, i)
        {
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: "forbidden top-level mutable object/array literal `const` (use `as const` or `Object.freeze(...)`, or keep state in `.machine`)".into(),
            });
        }

        // Type escapes: `: any`, `as any`, `<any>`, `| any`, `& any`, `, any`, `= any`, `[any]`, `(any)`, `readonly any`, `extends any`, `keyof any`, `satisfies any`, `any[]`
        if is_type_any(&toks, i) {
            violations.push(TsViolation {
                file: file_label.to_string(),
                line: tok.line,
                message: "forbidden type escape `any`".into(),
            });
        }

        // `as unknown`, `as never`, `as (unknown)`, `as (never)`
        if matches!(&tok.kind, TokKind::Ident(s) if s == "as")
            && !matches!(prev, Some(TokKind::Punct('.')))
        {
            let mut k = i + 1;
            while k < len && toks[k].kind == TokKind::Punct('(') {
                k += 1;
            }
            if k < len {
                if let TokKind::Ident(t) = &toks[k].kind {
                    if t == "unknown" || t == "never" {
                        violations.push(TsViolation {
                            file: file_label.to_string(),
                            line: tok.line,
                            message: format!("forbidden cast escape `as {t}`"),
                        });
                    }
                }
            }
        }

        // Legacy angle-bracket casts: `<unknown>x`, `<never>x`, `<any>x`
        if tok.kind == TokKind::Punct('<') && is_angle_cast_prefix(prev) {
            let mut k = i + 1;
            while k < len && toks[k].kind == TokKind::Punct('(') {
                k += 1;
            }
            if k < len {
                if let TokKind::Ident(t) = &toks[k].kind {
                    if t == "unknown" || t == "never" {
                        violations.push(TsViolation {
                            file: file_label.to_string(),
                            line: tok.line,
                            message: format!("forbidden angle-bracket cast escape `<{t}>`"),
                        });
                    }
                }
            }
        }

        // Empty catch block: `catch { }` or `catch (e) { }`
        if matches!(&tok.kind, TokKind::Ident(s) if s == "catch")
            && !matches!(prev, Some(TokKind::Punct('.')))
        {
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
            if j + 1 < len
                && toks[j].kind == TokKind::Punct('{')
                && toks[j + 1].kind == TokKind::Punct('}')
            {
                violations.push(TsViolation {
                    file: file_label.to_string(),
                    line: tok.line,
                    message: "forbidden empty `catch {}` block (silent error swallowing)".into(),
                });
            }
        }

        // Import whitelist + ban dynamic `import(...)` / `import.meta` / `import x = require(...)`
        if matches!(&tok.kind, TokKind::Ident(s) if s == "import")
            && !matches!(prev, Some(TokKind::Punct('.')))
            && !is_object_key(&toks, i, brace_depth > 0)
        {
            if matches!(next, Some(TokKind::Punct('('))) {
                violations.push(TsViolation {
                    file: file_label.to_string(),
                    line: tok.line,
                    message: "forbidden dynamic `import(...)` inside pure/io file".into(),
                });
            } else if matches!(next, Some(TokKind::Punct('.'))) {
                violations.push(TsViolation {
                    file: file_label.to_string(),
                    line: tok.line,
                    message: "forbidden `import.meta` inside pure/io file".into(),
                });
            } else if let Some((is_type_import, import_path)) = parse_import_clause(&toks, i) {
                check_import_spec(
                    file_label,
                    ctx_name,
                    role,
                    tok.line,
                    is_type_import,
                    import_path,
                    "import",
                    &mut violations,
                );
            }
        }

        // Re-export whitelist: `export ... from '...'` / `export * from '...'`
        if matches!(&tok.kind, TokKind::Ident(s) if s == "export")
            && !matches!(prev, Some(TokKind::Punct('.')))
            && !is_object_key(&toks, i, brace_depth > 0)
        {
            if let Some((is_type_export, export_path)) = parse_reexport_clause(&toks, i) {
                check_import_spec(
                    file_label,
                    ctx_name,
                    role,
                    tok.line,
                    is_type_export,
                    export_path,
                    "re-export",
                    &mut violations,
                );
            }
        }

        // Role-specific purity / capability walls
        if let TokKind::Ident(id) = &tok.kind {
            let is_prop_access = matches!(prev, Some(TokKind::Punct('.')));
            let is_obj_key = is_object_key(&toks, i, brace_depth > 0);

            // Ban `.constructor` escape (`[].filter.constructor("return process")()`)
            if is_prop_access && id == "constructor" {
                violations.push(TsViolation {
                    file: file_label.to_string(),
                    line: tok.line,
                    message: "forbidden `.constructor` access inside pure/io file".into(),
                });
            }

            if !is_prop_access && !is_obj_key {
                // Dynamic code execution: ban `eval`, `Function`, etc. anywhere (even `(0, eval)` or `const e = eval`)
                if DYNAMIC_EXEC_IDENTS.contains(&id.as_str()) {
                    violations.push(TsViolation {
                        file: file_label.to_string(),
                        line: tok.line,
                        message: format!("forbidden dynamic code execution identifier `{id}`"),
                    });
                }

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
                        if id == "Math" && matches!(next, Some(TokKind::Punct('['))) {
                            violations.push(TsViolation {
                                file: file_label.to_string(),
                                line: tok.line,
                                message: "forbidden computed `Math[...]` property access inside pure file".into(),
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

fn is_object_key(toks: &[Tok], i: usize, in_brace: bool) -> bool {
    let next = toks.get(i + 1).map(|t| &t.kind);
    if !matches!(next, Some(TokKind::Punct(':'))) {
        return false;
    }
    let prev = if i > 0 { Some(&toks[i - 1].kind) } else { None };
    match prev {
        Some(TokKind::Punct('{' | ';')) => true,
        Some(TokKind::Punct(',')) if in_brace => true,
        Some(TokKind::Ident(k)) if k == "readonly" && in_brace => true,
        _ => false,
    }
}

fn is_angle_cast_prefix(prev: Option<&TokKind>) -> bool {
    match prev {
        None => true,
        Some(TokKind::Punct(c)) => matches!(
            c,
            '=' | '(' | '[' | '{' | ',' | ';' | ':' | '?' | '!' | '&' | '|' | '+' | '-' | '*' | '/'
        ),
        Some(TokKind::Ident(k)) => matches!(
            k.as_str(),
            "return" | "throw" | "yield" | "await" | "case" | "else"
        ),
        _ => false,
    }
}

/// Detects top-level `const foo = { ... }` or `const foo = [ ... ]` that is NOT `as const`.
fn is_top_level_mutable_literal_const(toks: &[Tok], const_idx: usize) -> bool {
    let len = toks.len();
    let mut j = const_idx + 1;
    // Skip binding name and optional type annotation until top-level `=` (stop at `;` or statement end)
    let mut angle_depth = 0usize;
    let mut brace_depth = 0usize;
    let mut paren_depth = 0usize;
    let mut bracket_depth = 0usize;
    while j < len {
        match &toks[j].kind {
            TokKind::Punct('=') if angle_depth == 0 && brace_depth == 0 && paren_depth == 0 && bracket_depth == 0 => {
                // Skip `=>` inside type annotations
                if j + 1 < len && toks[j + 1].kind == TokKind::Punct('>') {
                    j += 2;
                    continue;
                }
                j += 1;
                break;
            }
            TokKind::Punct(';') if brace_depth == 0 => return false,
            TokKind::Punct('<') => angle_depth += 1,
            TokKind::Punct('>') => angle_depth = angle_depth.saturating_sub(1),
            TokKind::Punct('{') => brace_depth += 1,
            TokKind::Punct('}') => brace_depth = brace_depth.saturating_sub(1),
            TokKind::Punct('(') => paren_depth += 1,
            TokKind::Punct(')') => paren_depth = paren_depth.saturating_sub(1),
            TokKind::Punct('[') => bracket_depth += 1,
            TokKind::Punct(']') => bracket_depth = bracket_depth.saturating_sub(1),
            _ => {}
        }
        j += 1;
    }
    // Unwrap wrapping parens like `const x = ({})`
    let mut wrapped_parens = 0usize;
    while j < len && toks[j].kind == TokKind::Punct('(') {
        wrapped_parens += 1;
        j += 1;
    }
    if j >= len {
        return false;
    }
    let (open, close) = match toks[j].kind {
        TokKind::Punct('{') => ('{', '}'),
        TokKind::Punct('[') => ('[', ']'),
        _ => return false,
    };
    // Find matching closing delimiter
    let mut depth = 0usize;
    while j < len {
        if toks[j].kind == TokKind::Punct(open) {
            depth += 1;
        } else if toks[j].kind == TokKind::Punct(close) {
            depth -= 1;
            if depth == 0 {
                j += 1;
                break;
            }
        }
        j += 1;
    }
    // Consume closing parens matching the opening wrappers
    while wrapped_parens > 0 && j < len && toks[j].kind == TokKind::Punct(')') {
        wrapped_parens -= 1;
        j += 1;
    }
    // Allow if explicitly frozen with `as const`
    if j + 1 < len
        && matches!(&toks[j].kind, TokKind::Ident(a) if a == "as")
        && matches!(&toks[j + 1].kind, TokKind::Ident(c) if c == "const")
    {
        return false;
    }
    true
}

fn parse_import_clause<'a>(toks: &'a [Tok], i: usize) -> Option<(bool, &'a str)> {
    let len = toks.len();
    let next = toks.get(i + 1).map(|t| &t.kind);
    let next2 = toks.get(i + 2).map(|t| &t.kind);
    // `import type from '...'` and `import type, { x } from '...'` are VALUE default imports named `type`!
    let is_type_import = matches!(next, Some(TokKind::Ident(s)) if s == "type")
        && !matches!(next2, Some(TokKind::Ident(s)) if s == "from")
        && !matches!(next2, Some(TokKind::Punct(',')));

    let mut j = i + 1;
    if j < len {
        if let TokKind::StringLit(s) = &toks[j].kind {
            return Some((false, s.as_str()));
        }
        while j < len {
            if matches!(&toks[j].kind, TokKind::Ident(s) if s == "from") {
                if let Some(Tok {
                    kind: TokKind::StringLit(s),
                    ..
                }) = toks.get(j + 1)
                {
                    return Some((is_type_import, s.as_str()));
                }
                break;
            }
            if toks[j].kind == TokKind::Punct(';') {
                break;
            }
            j += 1;
        }
    }
    None
}

fn parse_reexport_clause<'a>(toks: &'a [Tok], i: usize) -> Option<(bool, &'a str)> {
    let len = toks.len();
    let mut j = i + 1;
    if j >= len {
        return None;
    }
    let mut is_type_export = false;
    if matches!(&toks[j].kind, TokKind::Ident(s) if s == "type") {
        // `export type { ... } from '...'` or `export type * from '...'`
        if matches!(
            toks.get(j + 1).map(|t| &t.kind),
            Some(TokKind::Punct('{') | TokKind::Punct('*'))
        ) {
            is_type_export = true;
            j += 1;
        } else {
            return None;
        }
    }
    // Only re-exports start with `{` or `*`
    if !matches!(toks[j].kind, TokKind::Punct('{') | TokKind::Punct('*')) {
        return None;
    }
    while j < len {
        if matches!(&toks[j].kind, TokKind::Ident(s) if s == "from") {
            if let Some(Tok {
                kind: TokKind::StringLit(s),
                ..
            }) = toks.get(j + 1)
            {
                return Some((is_type_export, s.as_str()));
            }
            break;
        }
        if toks[j].kind == TokKind::Punct(';') {
            break;
        }
        j += 1;
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn check_import_spec(
    file_label: &str,
    ctx_name: &str,
    role: FileRole,
    line: usize,
    is_type_only: bool,
    import_path: &str,
    verb: &str,
    violations: &mut Vec<TsViolation>,
) {
    let allowed_own_gen = is_own_gen_import(import_path, ctx_name);
    let allowed_shared_types = is_shared_types_gen_import(import_path);
    match role {
        FileRole::Pure => {
            if !allowed_own_gen && !(is_type_only && (allowed_shared_types || !is_forbidden_gen_type_pkg(import_path))) {
                violations.push(TsViolation {
                    file: file_label.to_string(),
                    line,
                    message: format!(
                        "pure file value {verb}s may only come from '{ctx_name}.gen.ts' (use `type` for kernel/protocol interfaces; forbidden {verb} '{import_path}')"
                    ),
                });
            }
        }
        FileRole::Io => {
            if !allowed_own_gen && !is_type_only {
                violations.push(TsViolation {
                    file: file_label.to_string(),
                    line,
                    message: format!(
                        "io file value {verb}s must come from '{ctx_name}.gen.ts' (use `type` for port interfaces; forbidden value {verb} '{import_path}')"
                    ),
                });
            }
        }
        FileRole::Gen => {}
    }
}

fn is_type_any(toks: &[Tok], i: usize) -> bool {
    if !matches!(&toks[i].kind, TokKind::Ident(s) if s == "any") {
        return false;
    }
    let prev = if i > 0 { Some(&toks[i - 1].kind) } else { None };
    let next = if i + 1 < toks.len() {
        Some(&toks[i + 1].kind)
    } else {
        None
    };
    // Never flag property access `.any` or object key `any:`
    if matches!(prev, Some(TokKind::Punct('.'))) || matches!(next, Some(TokKind::Punct(':'))) {
        return false;
    }
    if matches!(next, Some(TokKind::Punct('['))) {
        // `any[]`
        return matches!(toks.get(i + 2).map(|t| &t.kind), Some(TokKind::Punct(']')));
    }
    match prev {
        Some(TokKind::Punct(':' | '<' | '|' | '&' | ',' | '=' | '[' | '(' | '?')) => true,
        Some(TokKind::Ident(k))
            if matches!(
                k.as_str(),
                "as" | "extends" | "readonly" | "keyof" | "infer" | "satisfies" | "is" | "asserts"
            ) =>
        {
            true
        }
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
/// - Fail closed if `dir` does not exist or cannot be read.
/// - Every `.ts`/`.tsx`/`.mts`/`.cts`/`.js`/`.jsx`/`.mjs`/`.cjs` file under `dir` must belong to a declared context
///   as `<ctx>.gen.ts`, `<ctx>.pure.ts`, or `<ctx>.io.ts` (with no duplicate context roles across subdirectories).
/// - Every `*.pure.ts`, `*.io.ts`, and `*.gen.ts` is verified against the purity & type-escape walls.
pub fn check_context_dir(dir: &Path, contexts: &[Context]) -> Vec<TsViolation> {
    let mut violations = Vec::new();
    let declared: BTreeSet<&str> = contexts.iter().map(|c| c.name.as_str()).collect();
    let mut files = Vec::new();
    if let Err(e) = collect_files(dir, &mut files) {
        violations.push(TsViolation {
            file: dir.display().to_string(),
            line: 1,
            message: format!("closed-world directory unreadable or missing: {e}"),
        });
        return violations;
    }
    files.sort();

    let mut seen_roles: BTreeSet<(String, FileRole)> = BTreeSet::new();

    for path in files {
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if !matches!(ext, "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs") {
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

        // Ensure files only live directly in `dir` or `dir/gen/<file>.gen.ts`, with zero duplicates
        if let Ok(rel) = path.strip_prefix(dir) {
            let comps: Vec<_> = rel.components().collect();
            let valid_loc = match comps.len() {
                1 => true,
                2 => role == FileRole::Gen && comps[0].as_os_str() == "gen",
                _ => false,
            };
            if !valid_loc {
                violations.push(TsViolation {
                    file: label.clone(),
                    line: 1,
                    message: format!(
                        "closed-world violation: unexpected nested context file '{}' (must live directly under '{}')",
                        rel.display(),
                        dir.display()
                    ),
                });
                continue;
            }
        }
        if !seen_roles.insert((ctx_name.to_string(), role)) {
            violations.push(TsViolation {
                file: label.clone(),
                line: 1,
                message: format!(
                    "closed-world violation: duplicate context file for '{ctx_name}' ({role:?})"
                ),
            });
            continue;
        }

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

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) -> std::io::Result<()> {
    let entries = fs::read_dir(dir)?;
    for entry in entries {
        let entry = entry?;
        let p = entry.path();
        if p.is_dir() {
            collect_files(&p, out)?;
        } else {
            out.push(p);
        }
    }
    Ok(())
}

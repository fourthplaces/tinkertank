//! Fail-closed semantic behavioral diff & Markdown PR Review Card for `.machine` contexts.
//!
//! Catches behavioral regressions and external authority widenings across commits:
//! - Deleted or modified `property "..."` invariants (`REGRESSION`)
//! - Widened `reaches: [...]` or `allow: [...]` authority (`WIDENING`)
//! - Newly added `effect` / `resource` declarations, widened `uses: [...]`, or removed/relaxed `deadline` (`WIDENING`)
//!
//! Safe additions (new states, transitions, timers, views, new properties, narrowed `reaches`) pass with exit 0.

use crate::ast::{CommandGuard, Context, EffectDecl, Machine, ResourceDecl, StateDecl};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::{self, Write as _};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineDiffFinding {
    pub severity: &'static str, // "REGRESSION" | "WIDENING"
    pub category: &'static str, // "property" | "reaches" | "allow" | "effect" | "resource"
    pub message: String,
}

impl fmt::Display for MachineDiffFinding {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}:{}] {}", self.severity, self.category, self.message)
    }
}

pub fn semantic_diff(base: &Context, head: &Context) -> Vec<MachineDiffFinding> {
    let mut findings = Vec::new();

    // 1. `reaches: [...]` authority widening
    let base_reaches: BTreeSet<&str> = base.reaches.iter().map(String::as_str).collect();
    for r in &head.reaches {
        if !base_reaches.contains(r.as_str()) {
            findings.push(MachineDiffFinding {
                severity: "WIDENING",
                category: "reaches",
                message: format!(
                    "context '{}' added external capability `reaches: [{r}]`",
                    head.name
                ),
            });
        }
    }

    // 2. `allow: [...]` cross-context coupling widening
    let base_allow: BTreeSet<&str> = base.allow.iter().map(String::as_str).collect();
    for a in &head.allow {
        if !base_allow.contains(a.as_str()) {
            findings.push(MachineDiffFinding {
                severity: "WIDENING",
                category: "allow",
                message: format!(
                    "context '{}' added cross-context dependency `allow: [{a}]`",
                    head.name
                ),
            });
        }
    }

    // 3. `property "..."` invariant ratchet (deleted or modified law -> REGRESSION)
    let head_machines: BTreeMap<&str, &Machine> =
        head.machines.iter().map(|m| (m.name.as_str(), m)).collect();
    for bm in &base.machines {
        match head_machines.get(bm.name.as_str()) {
            None => {
                for (prop, _) in &bm.properties {
                    findings.push(MachineDiffFinding {
                        severity: "REGRESSION",
                        category: "property",
                        message: format!(
                            "machine '{}' (with property \"{}\") was removed",
                            bm.name, prop
                        ),
                    });
                }
            }
            Some(hm) => {
                let head_props: BTreeSet<&str> =
                    hm.properties.iter().map(|(p, _)| p.as_str()).collect();
                for (prop, _) in &bm.properties {
                    if !head_props.contains(prop.as_str()) {
                        findings.push(MachineDiffFinding {
                            severity: "REGRESSION",
                            category: "property",
                            message: format!(
                                "machine '{}' removed or weakened property \"{}\"",
                                bm.name, prop
                            ),
                        });
                    }
                }
            }
        }
    }

    // 4. `effect` authority & deadline ratchet
    let base_effects: BTreeMap<&str, &EffectDecl> =
        base.effects.iter().map(|e| (e.name.as_str(), e)).collect();
    for he in &head.effects {
        match base_effects.get(he.name.as_str()) {
            None => {
                let uses = if he.uses.is_empty() {
                    "none".to_string()
                } else {
                    he.uses.join(", ")
                };
                findings.push(MachineDiffFinding {
                    severity: "WIDENING",
                    category: "effect",
                    message: format!(
                        "added new effect '{}' (uses: [{}])",
                        he.name, uses
                    ),
                });
            }
            Some(be) => {
                let b_uses: BTreeSet<&str> = be.uses.iter().map(String::as_str).collect();
                for u in &he.uses {
                    if !b_uses.contains(u.as_str()) {
                        findings.push(MachineDiffFinding {
                            severity: "WIDENING",
                            category: "effect",
                            message: format!(
                                "effect '{}' added external capability `uses: [{u}]`",
                                he.name
                            ),
                        });
                    }
                }
                match (be.deadline_ms, he.deadline_ms) {
                    (Some(b_ms), None) => findings.push(MachineDiffFinding {
                        severity: "WIDENING",
                        category: "effect",
                        message: format!(
                            "effect '{}' removed its deadline ({b_ms}ms)",
                            he.name
                        ),
                    }),
                    (Some(b_ms), Some(h_ms)) if h_ms > b_ms => findings.push(MachineDiffFinding {
                        severity: "WIDENING",
                        category: "effect",
                        message: format!(
                            "effect '{}' relaxed deadline from {b_ms}ms to {h_ms}ms",
                            he.name
                        ),
                    }),
                    _ => {}
                }
            }
        }
    }

    // 5. `resource` authority ratchet
    let base_resources: BTreeMap<&str, &ResourceDecl> =
        base.resources.iter().map(|r| (r.name.as_str(), r)).collect();
    for hr in &head.resources {
        match base_resources.get(hr.name.as_str()) {
            None => {
                let uses = if hr.uses.is_empty() {
                    "none".to_string()
                } else {
                    hr.uses.join(", ")
                };
                findings.push(MachineDiffFinding {
                    severity: "WIDENING",
                    category: "resource",
                    message: format!(
                        "added new resource '{}' (uses: [{}])",
                        hr.name, uses
                    ),
                });
            }
            Some(br) => {
                let b_uses: BTreeSet<&str> = br.uses.iter().map(String::as_str).collect();
                for u in &hr.uses {
                    if !b_uses.contains(u.as_str()) {
                        findings.push(MachineDiffFinding {
                            severity: "WIDENING",
                            category: "resource",
                            message: format!(
                                "resource '{}' added external capability `uses: [{u}]`",
                                hr.name
                            ),
                        });
                    }
                }
            }
        }
    }

    // 6. `privileged` annotation downgrade ratchet (removing `privileged` on an existing command/in fact -> REGRESSION)
    let base_privileged: BTreeSet<&str> = base
        .in_facts
        .iter()
        .filter(|f| f.privileged)
        .map(|f| f.name.as_str())
        .chain(base.commands.iter().filter(|c| c.privileged).map(|c| c.name.as_str()))
        .collect();
    let head_privileged: BTreeSet<&str> = head
        .in_facts
        .iter()
        .filter(|f| f.privileged)
        .map(|f| f.name.as_str())
        .chain(head.commands.iter().filter(|c| c.privileged).map(|c| c.name.as_str()))
        .collect();
    let head_all_inputs: BTreeSet<&str> = head
        .in_facts
        .iter()
        .map(|f| f.name.as_str())
        .chain(head.commands.iter().map(|c| c.name.as_str()))
        .collect();
    for name in &base_privileged {
        if head_all_inputs.contains(name) && !head_privileged.contains(name) {
            findings.push(MachineDiffFinding {
                severity: "REGRESSION",
                category: "privileged",
                message: format!(
                    "context '{}' removed `privileged` annotation from input/command '{name}'",
                    head.name
                ),
            });
        }
    }

    // 7. `command ... when <guard>` widening ratchet (removing a declarative precondition guard -> WIDENING)
    let head_cmds: BTreeMap<&str, &crate::ast::CommandDecl> =
        head.commands.iter().map(|c| (c.name.as_str(), c)).collect();
    for bc in &base.commands {
        if let Some(bg) = &bc.when {
            if let Some(hc) = head_cmds.get(bc.name.as_str()) {
                if hc.when.is_none() {
                    findings.push(MachineDiffFinding {
                        severity: "WIDENING",
                        category: "command_guard",
                        message: format!(
                            "context '{}' removed `when {}` guard from command '{}'",
                            head.name,
                            bg.display(),
                            bc.name
                        ),
                    });
                }
            }
        }
    }

    // 8. `on <ev> when <guard>` widening ratchet (removing a transition precondition guard -> WIDENING)
    let head_machines_by_name: BTreeMap<&str, &Machine> =
        head.machines.iter().map(|m| (m.name.as_str(), m)).collect();
    for bm in &base.machines {
        let Some(hm) = head_machines_by_name.get(bm.name.as_str()) else {
            continue;
        };
        let mut base_guards: BTreeMap<(String, String), String> = BTreeMap::new();
        let mut head_guards: BTreeMap<(String, String), Option<String>> = BTreeMap::new();
        collect_transition_guards(bm, &mut base_guards);
        collect_head_transition_guards(hm, &mut head_guards);
        for ((scope, ev), bg) in base_guards {
            if let Some(None) = head_guards.get(&(scope.clone(), ev.clone())) {
                findings.push(MachineDiffFinding {
                    severity: "WIDENING",
                    category: "transition_guard",
                    message: format!(
                        "context '{}' machine '{}' removed `when {bg}` guard from transition '{ev}' in '{scope}'",
                        head.name, bm.name
                    ),
                });
            }
        }
    }

    findings
}

fn collect_transition_guards(m: &Machine, out: &mut BTreeMap<(String, String), String>) {
    for t in &m.root_transitions {
        if let Some(g) = &t.when {
            for ev in &t.events {
                out.insert(("root".into(), ev.display()), g.display());
            }
        }
    }
    fn walk(prefix: &str, states: &[StateDecl], out: &mut BTreeMap<(String, String), String>) {
        for st in states {
            let full = if prefix.is_empty() { st.name.clone() } else { format!("{prefix}.{}", st.name) };
            for t in &st.transitions {
                if let Some(g) = &t.when {
                    for ev in &t.events {
                        out.insert((full.clone(), ev.display()), g.display());
                    }
                }
            }
            walk(&full, &st.children, out);
        }
    }
    walk("", &m.states, out);
}

fn collect_head_transition_guards(m: &Machine, out: &mut BTreeMap<(String, String), Option<String>>) {
    for t in &m.root_transitions {
        let g = t.when.as_ref().map(CommandGuard::display);
        for ev in &t.events {
            out.insert(("root".into(), ev.display()), g.clone());
        }
    }
    fn walk(prefix: &str, states: &[StateDecl], out: &mut BTreeMap<(String, String), Option<String>>) {
        for st in states {
            let full = if prefix.is_empty() { st.name.clone() } else { format!("{prefix}.{}", st.name) };
            for t in &st.transitions {
                let g = t.when.as_ref().map(CommandGuard::display);
                for ev in &t.events {
                    out.insert((full.clone(), ev.display()), g.clone());
                }
            }
            walk(&full, &st.children, out);
        }
    }
    walk("", &m.states, out);
}

struct MachineMetrics {
    states: BTreeSet<String>,
    transitions: usize,
    timers: usize,
    properties: BTreeSet<String>,
}

fn collect_states(
    prefix: &str,
    states: &[StateDecl],
    out_states: &mut BTreeSet<String>,
    transitions: &mut usize,
    timers: &mut usize,
) {
    for st in states {
        let full = if prefix.is_empty() {
            st.name.clone()
        } else {
            format!("{prefix}.{}", st.name)
        };
        out_states.insert(full.clone());
        *transitions += st.transitions.len();
        *timers += st.timers.len();
        collect_states(&full, &st.children, out_states, transitions, timers);
    }
}

fn machine_metrics(m: &Machine) -> MachineMetrics {
    let mut states = BTreeSet::new();
    let mut transitions = m.root_transitions.len();
    let mut timers = 0;
    collect_states("", &m.states, &mut states, &mut transitions, &mut timers);
    let properties = m.properties.iter().map(|(p, _)| p.clone()).collect();
    MachineMetrics {
        states,
        transitions,
        timers,
        properties,
    }
}

/// Render a concise Markdown-ready PR Review Card summarizing behavioral deltas and ratchet findings.
pub fn render_review_card(
    base: &Context,
    head: &Context,
    findings: &[MachineDiffFinding],
) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "## Tinker Tank Behavioral Review — `{}`\n", head.name);

    if findings.is_empty() {
        let _ = writeln!(
            out,
            "- **Verdict:** SAFE (0 invariant regressions or authority widenings)\n"
        );
    } else {
        let _ = writeln!(
            out,
            "- **Verdict:** BLOCKED ({} finding(s) require human review)\n",
            findings.len()
        );
    }

    let _ = writeln!(out, "### Invariant & Authority Ratchet");
    if findings.is_empty() {
        let _ = writeln!(
            out,
            "- None (all `property` laws preserved; zero new `reaches`, `allow`, `effect`, or `resource` authority)\n"
        );
    } else {
        for f in findings {
            let _ = writeln!(out, "- `BLOCKED` {f}");
        }
        let _ = writeln!(out);
    }

    // States, transitions, timers delta
    let _ = writeln!(out, "### States & Transitions Delta");
    let base_ms: BTreeMap<&str, MachineMetrics> = base
        .machines
        .iter()
        .map(|m| (m.name.as_str(), machine_metrics(m)))
        .collect();
    let head_ms: BTreeMap<&str, MachineMetrics> = head
        .machines
        .iter()
        .map(|m| (m.name.as_str(), machine_metrics(m)))
        .collect();
    let mut state_lines = Vec::new();
    for (name, hm) in &head_ms {
        match base_ms.get(name) {
            None => {
                state_lines.push(format!(
                    "- `+ machine {name}` ({} state(s), {} transition(s), {} timer(s), {} property law(s))",
                    hm.states.len(),
                    hm.transitions,
                    hm.timers,
                    hm.properties.len()
                ));
            }
            Some(bm) => {
                let added_states: Vec<&String> = hm.states.difference(&bm.states).collect();
                let removed_states: Vec<&String> = bm.states.difference(&hm.states).collect();
                let added_props: Vec<&String> = hm.properties.difference(&bm.properties).collect();
                let removed_props: Vec<&String> = bm.properties.difference(&hm.properties).collect();
                if !added_states.is_empty()
                    || !removed_states.is_empty()
                    || bm.transitions != hm.transitions
                    || bm.timers != hm.timers
                    || !added_props.is_empty()
                    || !removed_props.is_empty()
                {
                    let mut parts = Vec::new();
                    if !added_states.is_empty() {
                        let s: Vec<&str> = added_states.iter().map(|x| x.as_str()).collect();
                        parts.push(format!("+states [{}]", s.join(", ")));
                    }
                    if !removed_states.is_empty() {
                        let s: Vec<&str> = removed_states.iter().map(|x| x.as_str()).collect();
                        parts.push(format!("-states [{}]", s.join(", ")));
                    }
                    if bm.transitions != hm.transitions {
                        parts.push(format!("transitions {} -> {}", bm.transitions, hm.transitions));
                    }
                    if bm.timers != hm.timers {
                        parts.push(format!("timers {} -> {}", bm.timers, hm.timers));
                    }
                    if !added_props.is_empty() {
                        parts.push(format!("+{} property", added_props.len()));
                    }
                    if !removed_props.is_empty() {
                        parts.push(format!("-{} property", removed_props.len()));
                    }
                    state_lines.push(format!("- `~ machine {name}` ({})", parts.join(", ")));
                }
            }
        }
    }
    for name in base_ms.keys() {
        if !head_ms.contains_key(name) {
            state_lines.push(format!("- `- machine {name}`"));
        }
    }
    if state_lines.is_empty() {
        let _ = writeln!(out, "- No machine state or transition changes\n");
    } else {
        for line in state_lines {
            let _ = writeln!(out, "{line}");
        }
        let _ = writeln!(out);
    }

    // Views, Effects & Guardrails summary
    let base_views: BTreeSet<&str> = base.views.iter().map(|v| v.name.as_str()).collect();
    let head_views: BTreeSet<&str> = head.views.iter().map(|v| v.name.as_str()).collect();
    let added_views: Vec<&str> = head_views.difference(&base_views).copied().collect();
    let removed_views: Vec<&str> = base_views.difference(&head_views).copied().collect();

    let total_props: usize = head.machines.iter().map(|m| m.properties.len()).sum();
    let _ = writeln!(out, "### Surface Summary");
    if !added_views.is_empty() || !removed_views.is_empty() {
        let mut vp = Vec::new();
        if !added_views.is_empty() {
            vp.push(format!("+views [{}]", added_views.join(", ")));
        }
        if !removed_views.is_empty() {
            vp.push(format!("-views [{}]", removed_views.join(", ")));
        }
        let _ = writeln!(out, "- Views delta: {}", vp.join(", "));
    }
    let _ = writeln!(
        out,
        "- Layer: `{}` · {} machine(s) · {} view(s) · {} effect(s) · {} resource(s) · {} property law(s) · reaches: [{}]",
        head.layer,
        head.machines.len(),
        head.views.len(),
        head.effects.len(),
        head.resources.len(),
        total_props,
        head.reaches.join(", ")
    );
    out
}

/// Computes a comment- and formatting-insensitive canonical SHA-256 digest of a pure kernel source
/// (`*.pure.ts` or `*.pure.rs`) while preserving string literals verbatim.
/// Language-aware (`is_rust`): properly handles Rust `'a` / `'static` lifetimes and char literals
/// without misinterpreting them as open string quotes!
pub fn canonical_kernel_sha256_for(name: &str, src: &str) -> String {
    let is_rust = name.ends_with(".rs");
    let bytes = src.as_bytes();
    let is_ident_byte = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'$';
    let mut norm = String::with_capacity(bytes.len());
    let mut i = 0usize;
    let mut pending_space = false;
    let mut last_byte: Option<u8> = None;
    let push_token_byte = |norm: &mut String, pending_space: &mut bool, last_byte: &mut Option<u8>, c: u8| {
        if *pending_space {
            if let Some(prev) = *last_byte {
                if is_ident_byte(prev) && is_ident_byte(c) {
                    norm.push(' ');
                }
            }
            *pending_space = false;
        }
        norm.push(c as char);
        *last_byte = Some(c);
    };
    while i < bytes.len() {
        let b = bytes[i];
        // Line comment `// ...`
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            pending_space = true;
            continue;
        }
        // Block comment `/* ... */`
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            pending_space = true;
            continue;
        }
        // Rust char literal vs lifetime (`'a` / `'static`)
        if is_rust && b == b'\'' {
            if i + 2 < bytes.len() && bytes[i + 1] != b'\\' && bytes[i + 2] == b'\'' {
                push_token_byte(&mut norm, &mut pending_space, &mut last_byte, b'\'');
                norm.push(bytes[i + 1] as char);
                norm.push('\'');
                last_byte = Some(b'\'');
                i += 3;
                continue;
            }
            if i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                push_token_byte(&mut norm, &mut pending_space, &mut last_byte, b'\'');
                norm.push('\\');
                i += 2;
                while i < bytes.len() {
                    let c = bytes[i];
                    norm.push(c as char);
                    last_byte = Some(c);
                    i += 1;
                    if c == b'\'' {
                        break;
                    }
                }
                continue;
            }
            // Rust lifetime (`'a`, `'static`)
            push_token_byte(&mut norm, &mut pending_space, &mut last_byte, b'\'');
            i += 1;
            continue;
        }
        // String literal (`"`, `` ` ``, and in TS `'`) — preserve exact contents including whitespace
        if b == b'"' || (!is_rust && (b == b'\'' || b == b'`')) {
            let quote = b;
            push_token_byte(&mut norm, &mut pending_space, &mut last_byte, quote);
            i += 1;
            while i < bytes.len() {
                let c = bytes[i];
                norm.push(c as char);
                last_byte = Some(c);
                i += 1;
                if c == b'\\' && i < bytes.len() {
                    let esc = bytes[i];
                    norm.push(esc as char);
                    last_byte = Some(esc);
                    i += 1;
                } else if c == quote {
                    break;
                }
            }
            continue;
        }
        if b.is_ascii_whitespace() {
            pending_space = true;
            i += 1;
            continue;
        }
        push_token_byte(&mut norm, &mut pending_space, &mut last_byte, b);
        i += 1;
    }
    crate::sha256::sha256_hex(norm.as_bytes())
}

pub fn canonical_kernel_sha256(src: &str) -> String {
    canonical_kernel_sha256_for("kernel.ts", src)
}

/// Extended semantic diff that ALSO compares raw SHA-256 digests of pure kernels whenever a context
/// declares `property "..."` laws. Uses exact raw source hashes (not lexical approximations) so no
/// behavior-bearing edit can ever slip past unnoticed. Reports `CHANGED — REVIEW REQUIRED`.
pub fn semantic_diff_with_kernels(
    base: &Context,
    head: &Context,
    base_kernels: &[(&str, &str)],
    head_kernels: &[(&str, &str)],
) -> Vec<MachineDiffFinding> {
    let mut findings = semantic_diff(base, head);
    let has_properties = head.machines.iter().any(|m| !m.properties.is_empty())
        || base.machines.iter().any(|m| !m.properties.is_empty());
    if !has_properties {
        return findings;
    }

    let base_map: BTreeMap<&str, String> = base_kernels
        .iter()
        .map(|(name, src)| (*name, crate::sha256::sha256_hex(src.as_bytes())))
        .collect();
    let head_map: BTreeMap<&str, String> = head_kernels
        .iter()
        .map(|(name, src)| (*name, crate::sha256::sha256_hex(src.as_bytes())))
        .collect();

    for (name, head_hash) in &head_map {
        match base_map.get(name) {
            Some(base_hash) if base_hash != head_hash => {
                findings.push(MachineDiffFinding {
                    severity: "CHANGED — REVIEW REQUIRED",
                    category: "property_predicate",
                    message: format!(
                        "pure kernel '{name}' backing properties in '{}' changed (base={} -> head={}); review executable predicates and transitive helpers",
                        head.name,
                        &base_hash[..12],
                        &head_hash[..12]
                    ),
                });
            }
            None => {
                findings.push(MachineDiffFinding {
                    severity: "CHANGED — REVIEW REQUIRED",
                    category: "property_predicate",
                    message: format!(
                        "pure kernel '{name}' added for '{}' (head={}); review executable property predicates",
                        head.name,
                        &head_hash[..12]
                    ),
                });
            }
            _ => {}
        }
    }
    for (name, base_hash) in &base_map {
        if !head_map.contains_key(name) {
            findings.push(MachineDiffFinding {
                severity: "REGRESSION",
                category: "property_predicate",
                message: format!(
                    "pure kernel '{name}' backing properties in '{}' was removed (base={})",
                    head.name,
                    &base_hash[..12]
                ),
            });
        }
    }
    findings
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ast::FileAst;

    #[test]
    fn transitive_kernel_hash_flags_weakened_helper_behind_unchanged_property_string() {
        let src = r#"
context transfer (layer: domain) {
  in submit
  machine flow {
    states initial idle {
      idle { on submit -> stay }
    }
    property "never exceeds daily cap"
  }
}
"#;
        let FileAst::Context(base) = crate::parser::parse_file(src).unwrap() else {
            panic!("expected context");
        };
        let FileAst::Context(head) = crate::parser::parse_file(src).unwrap() else {
            panic!("expected context");
        };

        let kernel_v1 = r#"
// Helper used by property predicate with Rust lifetimes
fn under_cap<'a>(_label: &'a str, v: u64) -> bool { v <= 500 }
fn check_prop(v: u64) -> bool { under_cap("daily", v) }
"#;
        // Identical source bytes -> zero findings!
        assert!(
            semantic_diff_with_kernels(
                &base,
                &head,
                &[("transfer.pure.rs", kernel_v1)],
                &[("transfer.pure.rs", kernel_v1)]
            )
            .is_empty()
        );

        // Opt-in lexical canonicalizer still handles Rust lifetimes & multi-line reformatting cleanly
        let kernel_v1_reformatted = r#"
fn under_cap<'a>(
    _label: &'a str,
    v: u64
) -> bool {
    v <= 500
}
fn check_prop(v: u64) -> bool {
    under_cap("daily", v)
}
"#;
        assert_eq!(
            canonical_kernel_sha256_for("transfer.pure.rs", kernel_v1),
            canonical_kernel_sha256_for("transfer.pure.rs", kernel_v1_reformatted)
        );
        // Default exact-hash mode flags even reformatting so no string/regex/lexer edge case can evade review.
        assert_eq!(
            semantic_diff_with_kernels(
                &base,
                &head,
                &[("transfer.pure.rs", kernel_v1)],
                &[("transfer.pure.rs", kernel_v1_reformatted)],
            )
            .len(),
            1
        );

        // Any edit to kernel (including formatting or weakening helper `500` -> `50000`) flags CHANGED — REVIEW REQUIRED!
        let kernel_weakened = r#"
fn under_cap<'a>(_label: &'a str, v: u64) -> bool { v <= 50000 }
fn check_prop(v: u64) -> bool { under_cap("daily", v) }
"#;
        let findings = semantic_diff_with_kernels(
            &base,
            &head,
            &[("transfer.pure.rs", kernel_v1)],
            &[("transfer.pure.rs", kernel_weakened)],
        );
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].severity, "CHANGED — REVIEW REQUIRED");
        assert_eq!(findings[0].category, "property_predicate");
    }
}

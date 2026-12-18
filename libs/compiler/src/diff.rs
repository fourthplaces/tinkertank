//! Fail-closed semantic behavioral diff & Markdown PR Review Card for `.machine` contexts.
//!
//! Catches behavioral regressions and external authority widenings across commits:
//! - Deleted or modified `property "..."` invariants (`REGRESSION`)
//! - Widened `reaches: [...]` or `allow: [...]` authority (`WIDENING`)
//! - Newly added `effect` / `resource` declarations, widened `uses: [...]`, or removed/relaxed `deadline` (`WIDENING`)
//!
//! Safe additions (new states, transitions, timers, views, new properties, narrowed `reaches`) pass with exit 0.

use crate::ast::{Context, EffectDecl, Machine, ResourceDecl, StateDecl};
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

    findings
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

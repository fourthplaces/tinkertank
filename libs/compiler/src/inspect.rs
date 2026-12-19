//! Zero-dependency `machine.manifest.v1` JSON exporter for Air Rail (`.rail`) and external tooling.

use crate::ast::{Context, EventRef, Field, Machine, StateDecl, TypeDecl, TypeRef, TypesFile};
use std::collections::{BTreeMap, BTreeSet};

pub fn render_manifest_json(ctx: &Context) -> String {
    render_manifest_json_with_types(ctx, &[])
}

pub fn render_manifest_json_with_types(ctx: &Context, shared_types: &[TypesFile]) -> String {
    render_manifest_json_with_provenance(ctx, shared_types, &[])
}

/// Renders `machine.manifest.v1` with optional `provenance.inputs` (`(path, sha256_hex)`)
/// so Air Rail closed-mode checks verify live source freshness on disk.
pub fn render_manifest_json_with_provenance(
    ctx: &Context,
    shared_types: &[TypesFile],
    provenance_inputs: &[(String, String)],
) -> String {
    let mut out = String::with_capacity(2048);
    out.push_str("{\n");
    out.push_str("  \"schema\": \"machine.manifest.v1\",\n");
    out.push_str("  \"producer\": \"tinkertank\",\n");
    out.push_str(&format!("  \"context\": {},\n", json_str(&ctx.name)));
    out.push_str(&format!("  \"layer\": {},\n", json_str(&ctx.layer)));
    out.push_str(&format!("  \"allow\": {},\n", json_str_array(&ctx.allow)));
    out.push_str(&format!("  \"reaches\": {},\n", json_str_array(&ctx.reaches)));

    // Collect shared `types.machine` declarations first, then context-local declarations
    // so imported structs & enums populate both `"types"` and `"views.*.fields"`.
    let mut all_type_decls: Vec<&TypeDecl> = Vec::new();
    let mut seen_names: BTreeSet<&str> = BTreeSet::new();
    for td in &ctx.types {
        match td {
            TypeDecl::Struct { name, .. }
            | TypeDecl::Enum { name, .. }
            | TypeDecl::ValueImport { name, .. } => {
                if seen_names.insert(name.as_str()) {
                    all_type_decls.push(td);
                }
            }
        }
    }
    for tf in shared_types {
        for td in &tf.types {
            match td {
                TypeDecl::Struct { name, .. }
                | TypeDecl::Enum { name, .. }
                | TypeDecl::ValueImport { name, .. } => {
                    if seen_names.insert(name.as_str()) {
                        all_type_decls.push(td);
                    }
                }
            }
        }
    }

    // structs & enums (exported for exhaustive union/field verification)
    let mut struct_fields: BTreeMap<&str, &[Field]> = BTreeMap::new();
    out.push_str("  \"types\": {");
    let mut type_idx = 0usize;
    for td in all_type_decls {
        match td {
            TypeDecl::Struct { name, fields, .. } => {
                struct_fields.insert(name.as_str(), fields.as_slice());
                if type_idx > 0 {
                    out.push(',');
                }
                type_idx += 1;
                out.push_str(&format!(
                    "\n    {}: {{ \"kind\": \"struct\", \"fields\": {} }}",
                    json_str(name),
                    render_fields(fields)
                ));
            }
            TypeDecl::Enum { name, variants, .. } => {
                if type_idx > 0 {
                    out.push(',');
                }
                type_idx += 1;
                let vnames: Vec<String> = variants.iter().map(|v| v.name.clone()).collect();
                out.push_str(&format!(
                    "\n    {}: {{ \"kind\": \"enum\", \"variants\": {} }}",
                    json_str(name),
                    json_str_array(&vnames)
                ));
            }
            TypeDecl::ValueImport { name, from, .. } => {
                if type_idx > 0 {
                    out.push(',');
                }
                type_idx += 1;
                out.push_str(&format!(
                    "\n    {}: {{ \"kind\": \"value\", \"from\": {} }}",
                    json_str(name),
                    json_str(from)
                ));
            }
        }
    }
    if type_idx > 0 {
        out.push_str("\n  ");
    }
    out.push_str("},\n");

    // in_facts (includes both `in` facts and stateless `command`s for 100% Air Rail / Paperclip compatibility)
    out.push_str("  \"in_facts\": [");
    let mut in_idx = 0usize;
    for f in &ctx.in_facts {
        if in_idx > 0 {
            out.push(',');
        }
        in_idx += 1;
        let priv_part = if f.privileged { ", \"privileged\": true" } else { "" };
        out.push_str("\n    { ");
        out.push_str(&format!(
            "\"name\": {}, \"fields\": {}{}",
            json_str(&f.name),
            render_fields(&f.fields),
            priv_part
        ));
        out.push_str(" }");
    }
    for cmd in &ctx.commands {
        if in_idx > 0 {
            out.push(',');
        }
        in_idx += 1;
        let priv_part = if cmd.privileged { ", \"privileged\": true" } else { "" };
        out.push_str("\n    { ");
        out.push_str(&format!(
            "\"name\": {}, \"fields\": {}{}",
            json_str(&cmd.name),
            render_fields(&cmd.fields),
            priv_part
        ));
        out.push_str(" }");
    }
    if in_idx > 0 {
        out.push_str("\n  ");
    }
    out.push_str("],\n");

    // pub_facts
    out.push_str("  \"pub_facts\": [");
    for (idx, f) in ctx.pub_facts.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str("\n    { ");
        out.push_str(&format!("\"name\": {}, \"fields\": {}", json_str(&f.name), render_fields(&f.fields)));
        out.push_str(" }");
    }
    if !ctx.pub_facts.is_empty() {
        out.push_str("\n  ");
    }
    out.push_str("],\n");

    // machines
    out.push_str("  \"machines\": {");
    for (idx, m) in ctx.machines.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(&format!("\n    {}: {}", json_str(&m.name), render_machine(m, &ctx.in_facts)));
    }
    if !ctx.machines.is_empty() {
        out.push_str("\n  ");
    }
    out.push_str("},\n");

    // views
    out.push_str("  \"views\": {");
    for (idx, v) in ctx.views.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        let type_name = type_ref_display(&v.ret_ty);
        let resolved_fields = match &v.ret_ty {
            TypeRef::Named { name, .. } => struct_fields.get(name.as_str()).copied().unwrap_or(&[]),
            _ => &[],
        };
        let params_part = if v.params.is_empty() {
            String::new()
        } else {
            format!(", \"params\": {}", render_fields(&v.params))
        };
        out.push_str(&format!(
            "\n    {}: {{ \"pub\": {}, \"type\": {}, \"fields\": {}{} }}",
            json_str(&v.name),
            if v.is_pub { "true" } else { "false" },
            json_str(&type_name),
            render_fields(resolved_fields),
            params_part
        ));
    }
    if !ctx.views.is_empty() {
        out.push_str("\n  ");
    }
    out.push_str("},\n");

    // effects
    out.push_str("  \"effects\": [");
    for (idx, e) in ctx.effects.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        let in_state = e
            .in_state
            .as_ref()
            .map(|p| json_str(&p.join(".")))
            .unwrap_or_else(|| "null".to_string());
        let deadline = e
            .deadline_ms
            .map(|ms| ms.to_string())
            .unwrap_or_else(|| "null".to_string());
        out.push_str(&format!(
            "\n    {{ \"name\": {}, \"in_state\": {}, \"deadline_ms\": {}, \"uses\": {}, \"ok_fields\": {}, \"fail_fields\": {} }}",
            json_str(&e.name),
            in_state,
            deadline,
            json_str_array(&e.uses),
            render_fields(&e.ok_fields),
            render_fields(&e.fail_fields)
        ));
    }
    if !ctx.effects.is_empty() {
        out.push_str("\n  ");
    }
    out.push_str("],\n");

    // resources
    out.push_str("  \"resources\": [");
    for (idx, r) in ctx.resources.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        let in_state = r
            .in_state
            .as_ref()
            .map(|p| json_str(&p.join(".")))
            .unwrap_or_else(|| "null".to_string());
        out.push_str(&format!(
            "\n    {{ \"name\": {}, \"in_state\": {}, \"uses\": {} }}",
            json_str(&r.name),
            in_state,
            json_str_array(&r.uses)
        ));
    }
    if !ctx.resources.is_empty() {
        out.push_str("\n  ");
    }
    if provenance_inputs.is_empty() {
        out.push_str("]\n}\n");
    } else {
        out.push_str("],\n  \"provenance\": {\n    \"inputs\": [");
        for (idx, (path, sha)) in provenance_inputs.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            out.push_str(&format!(
                "\n      {{ \"path\": {}, \"sha256\": {} }}",
                json_str(path),
                json_str(&format!("sha256:{sha}"))
            ));
        }
        out.push_str("\n    ]\n  }\n}\n");
    }
    out
}

fn render_machine(m: &Machine, in_facts: &[crate::ast::FactDecl]) -> String {
    let in_fact_names: BTreeSet<&str> = in_facts.iter().map(|f| f.name.as_str()).collect();
    let mut state_names: Vec<String> = Vec::new();
    let mut legal_by_state: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

    let mut root_inputs: BTreeSet<String> = BTreeSet::new();
    for tr in &m.root_transitions {
        for ev in &tr.events {
            if let EventRef::Local(name) = ev {
                if in_fact_names.contains(name.as_str()) {
                    root_inputs.insert(name.clone());
                }
            }
        }
    }

    for st in &m.states {
        collect_states(st, "", &root_inputs, &in_fact_names, &mut state_names, &mut legal_by_state);
    }

    let props: Vec<String> = m.properties.iter().map(|(p, _)| p.clone()).collect();
    let initial = m
        .initial_state
        .as_deref()
        .map(json_str)
        .unwrap_or_else(|| "null".to_string());

    let mut s = String::new();
    s.push_str("{\n");
    s.push_str(&format!("      \"ephemeral\": {},\n", if m.ephemeral { "true" } else { "false" }));
    s.push_str(&format!("      \"initial\": {},\n", initial));
    s.push_str(&format!("      \"states\": {},\n", json_str_array(&state_names)));
    s.push_str("      \"legal_inputs_by_state\": {");
    for (idx, (st_name, evs)) in legal_by_state.iter().enumerate() {
        if idx > 0 {
            s.push(',');
        }
        let arr: Vec<String> = evs.iter().cloned().collect();
        s.push_str(&format!("\n        {}: {}", json_str(st_name), json_str_array(&arr)));
    }
    if !legal_by_state.is_empty() {
        s.push_str("\n      ");
    }
    s.push_str("},\n");
    s.push_str(&format!("      \"properties\": {}\n", json_str_array(&props)));
    s.push_str("    }");
    s
}

fn collect_states(
    st: &StateDecl,
    prefix: &str,
    inherited: &BTreeSet<String>,
    in_fact_names: &BTreeSet<&str>,
    state_names: &mut Vec<String>,
    legal_by_state: &mut BTreeMap<String, BTreeSet<String>>,
) {
    let full = if prefix.is_empty() {
        st.name.clone()
    } else {
        format!("{prefix}.{}", st.name)
    };
    let mut allowed = inherited.clone();
    for tr in &st.transitions {
        for ev in &tr.events {
            if let EventRef::Local(name) = ev {
                if in_fact_names.contains(name.as_str()) {
                    allowed.insert(name.clone());
                }
            }
        }
    }
    state_names.push(full.clone());
    legal_by_state.insert(full.clone(), allowed.clone());
    for child in &st.children {
        collect_states(child, &full, &allowed, in_fact_names, state_names, legal_by_state);
    }
}

fn render_fields(fields: &[Field]) -> String {
    let mut out = String::from("{");
    for (idx, f) in fields.iter().enumerate() {
        if idx > 0 {
            out.push_str(", ");
        }
        out.push_str(&format!("{}: {}", json_str(&f.name), json_str(&type_ref_display(&f.ty))));
    }
    out.push('}');
    out
}

fn type_ref_display(ty: &TypeRef) -> String {
    match ty {
        TypeRef::Primitive(p) => p.clone(),
        TypeRef::StringLit(s) => json_str(s),
        TypeRef::Named { qualifier: Some(q), name } => format!("{q}.{name}"),
        TypeRef::Named { qualifier: None, name } => name.clone(),
        TypeRef::Optional(inner) => format!("{}?", type_ref_display(inner)),
        TypeRef::List(inner) => format!("{}[]", type_ref_display(inner)),
        TypeRef::Map(k, v) => format!("map<{}, {}>", type_ref_display(k), type_ref_display(v)),
        TypeRef::Union(items) => items.iter().map(type_ref_display).collect::<Vec<_>>().join(" | "),
    }
}

fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_str_array(items: &[String]) -> String {
    let mut out = String::from("[");
    for (idx, s) in items.iter().enumerate() {
        if idx > 0 {
            out.push_str(", ");
        }
        out.push_str(&json_str(s));
    }
    out.push(']');
    out
}

use std::collections::{BTreeMap, BTreeSet};

use crate::ast::*;
use crate::checker::{resolve_scoped_state, resolve_target_in_machine};

#[derive(Clone)]
struct FlatState<'a> {
    full_path: String,
    parent: Option<String>,
    decl: &'a StateDecl,
    all_fields: Vec<&'a Field>,
    leaf_descendants: Vec<String>,
}

fn flatten_machine<'a>(m: &'a Machine) -> (Vec<FlatState<'a>>, BTreeMap<String, usize>, BTreeMap<String, &'a StateDecl>) {
    let mut flat = Vec::new();
    let mut idx_map = BTreeMap::new();
    let mut decl_map = BTreeMap::new();
    for s in &m.states {
        flatten_state_rec(s, None, &[], &mut flat, &mut idx_map, &mut decl_map);
    }
    (flat, idx_map, decl_map)
}

fn flatten_state_rec<'a>(
    st: &'a StateDecl,
    parent: Option<&str>,
    ancestor_fields: &[&'a Field],
    out: &mut Vec<FlatState<'a>>,
    idx_map: &mut BTreeMap<String, usize>,
    decl_map: &mut BTreeMap<String, &'a StateDecl>,
) -> Vec<String> {
    let full_path = match parent {
        Some(p) => format!("{p}.{}", st.name),
        None => st.name.clone(),
    };
    let mut all_fields: Vec<&'a Field> = ancestor_fields.to_vec();
    for f in &st.fields {
        all_fields.push(f);
    }
    let my_idx = out.len();
    idx_map.insert(full_path.clone(), my_idx);
    decl_map.insert(full_path.clone(), st);
    out.push(FlatState {
        full_path: full_path.clone(),
        parent: parent.map(|s| s.to_string()),
        decl: st,
        all_fields: all_fields.clone(),
        leaf_descendants: Vec::new(),
    });

    let leaves = if st.children.is_empty() {
        vec![full_path.clone()]
    } else {
        let mut ls = Vec::new();
        for ch in &st.children {
            ls.extend(flatten_state_rec(ch, Some(&full_path), &all_fields, out, idx_map, decl_map));
        }
        ls
    };
    out[my_idx].leaf_descendants = leaves.clone();
    leaves
}

fn ancestors_chain(flat: &[FlatState<'_>], idx_map: &BTreeMap<String, usize>, path: &str) -> Vec<String> {
    let mut chain = Vec::new();
    let mut cur = Some(path.to_string());
    while let Some(p) = cur {
        chain.push(p.clone());
        cur = idx_map.get(&p).and_then(|&i| flat[i].parent.clone());
    }
    chain.reverse();
    chain
}

fn descend_to_leaf(flat: &[FlatState<'_>], idx_map: &BTreeMap<String, usize>, path: &str) -> Vec<String> {
    let mut chain = ancestors_chain(flat, idx_map, path);
    let mut cur = path.to_string();
    while let Some(&i) = idx_map.get(&cur) {
        if let Some(init_ch) = &flat[i].decl.initial_child {
            cur = format!("{cur}.{init_ch}");
            chain.push(cur.clone());
        } else {
            break;
        }
    }
    chain
}

fn entered_fields_for<'a>(
    current_state: Option<&str>,
    target_path: &str,
    flat: &[FlatState<'a>],
    idx_map: &BTreeMap<String, usize>,
) -> Vec<&'a Field> {
    let target_chain = descend_to_leaf(flat, idx_map, target_path);
    let lca = if let Some(cur) = current_state {
        let cur_chain = ancestors_chain(flat, idx_map, cur);
        if let Some(self_idx) = cur_chain.iter().position(|p| p == target_path) {
            self_idx
        } else {
            let mut k = 0;
            while k < cur_chain.len() && k < target_chain.len() && cur_chain[k] == target_chain[k] {
                k += 1;
            }
            k
        }
    } else {
        0
    };
    let mut fields = Vec::new();
    for p in &target_chain[lca..] {
        if let Some(&i) = idx_map.get(p) {
            for f in &flat[i].decl.fields {
                fields.push(f);
            }
        }
    }
    fields
}

fn event_fields_for<'a>(
    ev: &EventRef,
    ctx: &'a Context,
    ctx_map: &BTreeMap<&str, &'a Context>,
) -> Option<Vec<&'a Field>> {
    match ev {
        EventRef::Local(name) => ctx
            .in_facts
            .iter()
            .find(|f| &f.name == name)
            .map(|f| f.fields.iter().collect()),
        EventRef::CrossContext { context, fact } => ctx_map
            .get(context.as_str())
            .and_then(|c| c.pub_facts.iter().find(|f| &f.name == fact))
            .map(|f| f.fields.iter().collect()),
        EventRef::Member { owner, variant } => {
            if let Some(eff) = ctx.effects.iter().find(|e| &e.name == owner) {
                match variant.as_str() {
                    "ok" => Some(eff.ok_fields.iter().collect()),
                    "fail" => Some(eff.fail_fields.iter().collect()),
                    other => eff
                        .emits
                        .iter()
                        .find(|em| em.name == other)
                        .map(|em| em.fields.iter().collect()),
                }
            } else {
                ctx.resources
                    .iter()
                    .find(|r| &r.name == owner)
                    .and_then(|r| r.emits.iter().find(|em| &em.name == variant))
                    .map(|em| em.fields.iter().collect())
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_auto_bind(
    current_state: Option<&str>,
    events: &[EventRef],
    targets: &[TargetBranch],
    flat: &[FlatState<'_>],
    idx_map: &BTreeMap<String, usize>,
    decl_map: &BTreeMap<String, &StateDecl>,
    ctx: &Context,
    ctx_map: &BTreeMap<&str, &Context>,
) -> Option<(String, Vec<String>)> {
    if targets.len() != 1 {
        return None;
    }
    match &targets[0] {
        TargetBranch::Stay { .. } => Some(("stay".into(), Vec::new())),
        TargetBranch::State { path, args, set, .. } => {
            let resolved = resolve_target_in_machine(current_state, path, decl_map)?;
            let entered = entered_fields_for(current_state, &resolved, flat, idx_map);
            let cur_fields: &[&Field] = current_state
                .and_then(|cs| idx_map.get(cs))
                .map(|&i| flat[i].all_fields.as_slice())
                .unwrap_or(&[]);
            let ev_field_sets: Vec<Vec<&Field>> = events
                .iter()
                .filter_map(|e| event_fields_for(e, ctx, ctx_map))
                .collect();
            let all_events_resolved = !events.is_empty() && ev_field_sets.len() == events.len();

            let mut bound_args = args.clone();
            for f in &entered {
                if bound_args.iter().any(|a| a == &f.name) || set.iter().any(|sa| sa.field == f.name) {
                    continue;
                }
                let in_cur_state = cur_fields
                    .iter()
                    .any(|cf| cf.name == f.name && cf.ty == f.ty);
                let in_all_events = all_events_resolved
                    && ev_field_sets
                        .iter()
                        .all(|fs| fs.iter().any(|ef| ef.name == f.name && ef.ty == f.ty));
                if f.default.is_none() {
                    if in_all_events || in_cur_state {
                        bound_args.push(f.name.clone());
                    } else {
                        return None;
                    }
                } else if in_all_events || in_cur_state {
                    // Decline implicit auto-bind when a defaulted target field collides
                    // with a same-named/same-typed event or source-state field so we never
                    // silently reset it to its default.
                    return None;
                }
            }
            Some((resolved, bound_args))
        }
    }
}

fn ts_schema_for_type<'a>(
    ty: &TypeRef,
    type_decls: &BTreeMap<&'a str, &'a TypeDecl>,
    depth: usize,
    visiting: &mut BTreeSet<&'a str>,
) -> String {
    if depth > 12 {
        return "{ kind: 'recursive' }".into();
    }
    match ty {
        TypeRef::Primitive(p) => match p.as_str() {
            "bool" => "{ kind: 'bool' }".into(),
            "i64" | "u64" | "f64" => "{ kind: 'number' }".into(),
            "bytes" => "{ kind: 'bytes' }".into(),
            _ => "{ kind: 'string' }".into(),
        },
        TypeRef::StringLit(s) => format!("{{ kind: 'literal', value: {s:?} }}"),
        TypeRef::Optional(inner) => format!(
            "{{ kind: 'optional', inner: {} }}",
            ts_schema_for_type(inner, type_decls, depth + 1, visiting)
        ),
        TypeRef::List(inner) => format!(
            "{{ kind: 'list', inner: {} }}",
            ts_schema_for_type(inner, type_decls, depth + 1, visiting)
        ),
        TypeRef::Map(k, v) => format!(
            "{{ kind: 'map', key: {}, value: {} }}",
            ts_schema_for_type(k, type_decls, depth + 1, visiting),
            ts_schema_for_type(v, type_decls, depth + 1, visiting)
        ),
        TypeRef::Union(parts) => {
            let ps: Vec<String> = parts
                .iter()
                .map(|p| ts_schema_for_type(p, type_decls, depth + 1, visiting))
                .collect();
            format!("{{ kind: 'union', parts: [{}] }}", ps.join(", "))
        }
        TypeRef::Named { name, .. } => match type_decls.get_key_value(name.as_str()) {
            Some((&key_name, TypeDecl::Struct { fields, .. })) => {
                if !visiting.insert(key_name) {
                    return "{ kind: 'recursive' }".into();
                }
                let fs: Vec<String> = fields
                    .iter()
                    .map(|f| format!("{}: {}", f.name, ts_schema_for_type(&f.ty, type_decls, depth + 1, visiting)))
                    .collect();
                visiting.remove(key_name);
                format!("{{ kind: 'struct', name: {:?}, fields: {{ {} }} }}", key_name, fs.join(", "))
            }
            Some((&key_name, TypeDecl::Enum { variants, .. })) => {
                if !visiting.insert(key_name) {
                    return "{ kind: 'recursive' }".into();
                }
                let vs: Vec<String> = variants
                    .iter()
                    .map(|v| {
                        let mut fs = vec![format!("kind: {{ kind: 'literal', value: {:?} }}", v.name)];
                        for f in &v.fields {
                            fs.push(format!(
                                "{}: {}",
                                f.name,
                                ts_schema_for_type(&f.ty, type_decls, depth + 1, visiting)
                            ));
                        }
                        format!("{{ kind: 'struct', fields: {{ {} }} }}", fs.join(", "))
                    })
                    .collect();
                visiting.remove(key_name);
                format!("{{ kind: 'union', parts: [{}] }}", vs.join(", "))
            }
            Some((_, TypeDecl::ValueImport { name, .. })) => {
                format!("{{ kind: 'opaque', name: {:?} }}", name)
            }
            None => "{ kind: 'opaque' }".into(),
        },
    }
}

fn ts_fields_schema(fields: &[Field], type_decls: &BTreeMap<&str, &TypeDecl>) -> String {
    let mut visiting = BTreeSet::new();
    let fs: Vec<String> = fields
        .iter()
        .map(|f| format!("{}: {}", f.name, ts_schema_for_type(&f.ty, type_decls, 0, &mut visiting)))
        .collect();
    format!("{{ {} }}", fs.join(", "))
}

/// Emits workspace-shared types (`types.gen.ts`) from one or more `types <name> { ... }` files.
pub fn emit_ts_types(shared_types: &[TypesFile]) -> String {
    let mut out = String::new();
    out.push_str("// GENERATED by `machine build --emit ts` — DO NOT EDIT\n\n");
    let mut has_imports = false;
    for tf in shared_types {
        for td in &tf.types {
            if let TypeDecl::ValueImport { name, from, .. } = td {
                let q = ts_single_quoted(from);
                out.push_str(&format!("import type {{ {name} as _{name} }} from {q};\n"));
                has_imports = true;
            }
        }
    }
    if has_imports {
        out.push('\n');
    }
    for tf in shared_types {
        for td in &tf.types {
            emit_type_decl(td, &mut out);
        }
    }
    out
}

fn emit_type_decl(td: &TypeDecl, out: &mut String) {
    match td {
        TypeDecl::Struct { name, fields, .. } => {
            out.push_str(&format!("export interface {name} {{\n"));
            for f in fields {
                out.push_str(&format!("  readonly {}: {};\n", f.name, ts_type(&f.ty)));
            }
            out.push_str("}\n\n");
        }
        TypeDecl::Enum { name, variants, .. } => {
            let parts: Vec<String> = variants
                .iter()
                .map(|v| {
                    if v.fields.is_empty() {
                        format!("{{ readonly kind: '{}' }}", v.name)
                    } else {
                        let fs: Vec<String> = v
                            .fields
                            .iter()
                            .map(|f| format!("readonly {}: {}", f.name, ts_type(&f.ty)))
                            .collect();
                        format!("{{ readonly kind: '{}'; {} }}", v.name, fs.join("; "))
                    }
                })
                .collect();
            out.push_str(&format!("export type {name} =\n  | {};\n\n", parts.join("\n  | ")));
        }
        TypeDecl::ValueImport { name, .. } => {
            out.push_str(&format!("export type {name} = Readonly<_{name}>;\n\n"));
        }
    }
}

/// Emits a strictly-typed, zero-`any`, self-contained `<context>.gen.ts` binding onto the launch-fenced HSM runtime.
pub fn emit_ts_context(
    ctx: &Context,
    all_contexts: &[Context],
    shared_types: &[TypesFile],
    runtime_import: &str,
) -> String {
    let pascal = to_pascal(&ctx.name);
    let ctx_map: BTreeMap<&str, &Context> = all_contexts.iter().map(|c| (c.name.as_str(), c)).collect();
    let is_stateless = ctx.is_stateless();
    let has_io = !ctx.effects.is_empty() || !ctx.resources.is_empty();
    let has_keyed = ctx.machines.iter().any(|m| m.each_key.is_some());

    // Unified inputs (`in` facts + `command`s) for InApi & Event union.
    // `in` facts always route to machines; `command`s always route directly to `commands`.
    let all_inputs: Vec<(&str, &[Field])> = ctx
        .in_facts
        .iter()
        .map(|f| (f.name.as_str(), f.fields.as_slice()))
        .chain(ctx.commands.iter().map(|c| (c.name.as_str(), c.fields.as_slice())))
        .collect();
    let has_commands = !ctx.commands.is_empty();

    // Pre-flatten every machine in this context
    let mut machine_flats: BTreeMap<&str, (Vec<FlatState<'_>>, BTreeMap<String, usize>, BTreeMap<String, &StateDecl>)> =
        BTreeMap::new();
    let mut machine_decl_maps: BTreeMap<&str, BTreeMap<String, &StateDecl>> = BTreeMap::new();
    let mut machine_by_name: BTreeMap<&str, &Machine> = BTreeMap::new();
    for m in &ctx.machines {
        let (f, im, dm) = flatten_machine(m);
        machine_decl_maps.insert(m.name.as_str(), dm.clone());
        machine_flats.insert(m.name.as_str(), (f, im, dm));
        machine_by_name.insert(m.name.as_str(), m);
    }

    // Resolve each effect's & resource's (inMachine, inState)
    let mut effect_scopes: BTreeMap<&str, Option<(String, String)>> = BTreeMap::new();
    for eff in &ctx.effects {
        let resolved = eff.in_state.as_ref().and_then(|sp| {
            resolve_scoped_state(sp, &machine_decl_maps)
                .ok()
                .map(|(m, s)| (m.to_string(), s))
        });
        effect_scopes.insert(eff.name.as_str(), resolved);
    }
    let mut resource_scopes: BTreeMap<&str, Option<(String, String)>> = BTreeMap::new();
    for res in &ctx.resources {
        let resolved = res.in_state.as_ref().and_then(|sp| {
            resolve_scoped_state(sp, &machine_decl_maps)
                .ok()
                .map(|(m, s)| (m.to_string(), s))
        });
        resource_scopes.insert(res.name.as_str(), resolved);
    }

    let mut out = String::new();
    out.push_str("// GENERATED by `machine build --emit ts` — DO NOT EDIT\n");
    let res_cleanup_imp = if ctx.resources.is_empty() {
        ""
    } else {
        ", type ResourceCleanup"
    };
    out.push_str(&format!(
        "import {{ createContextRuntime, type ClockPort, type ContextInspection, type MachineGroup{res_cleanup_imp}, type RuntimeSpec, type StepMeta }} from '{runtime_import}';\n"
    ));

    // Import shared types from `./types.gen.ts` (when workspace defines `types.machine`)
    let shared_names: Vec<&str> = shared_types
        .iter()
        .flat_map(|tf| tf.types.iter())
        .map(|td| match td {
            TypeDecl::Struct { name, .. }
            | TypeDecl::Enum { name, .. }
            | TypeDecl::ValueImport { name, .. } => name.as_str(),
        })
        .collect();
    if !shared_names.is_empty() {
        out.push_str(&format!(
            "import type {{ {} }} from './types.gen.ts';\n",
            shared_names.join(", ")
        ));
    }
    // Import context-local `value type` declarations
    for td in &ctx.types {
        if let TypeDecl::ValueImport { name, from, .. } = td {
            let q = ts_single_quoted(from);
            out.push_str(&format!("import type {{ {name} as _{name} }} from {q};\n"));
        }
    }
    // Import any context-local types referenced by cross-context `pub view` return types
    let shared_set: BTreeSet<&str> = shared_names.iter().copied().collect();
    let local_type_set: BTreeSet<&str> = ctx
        .types
        .iter()
        .map(|td| match td {
            TypeDecl::Struct { name, .. }
            | TypeDecl::Enum { name, .. }
            | TypeDecl::ValueImport { name, .. } => name.as_str(),
        })
        .collect();
    let mut cross_type_imports: BTreeMap<&str, BTreeSet<String>> = BTreeMap::new();
    for v in &ctx.views {
        for rp in &v.reads {
            if let Some(target_ctx_name) = &rp.context {
                if let Some(target_ctx) = ctx_map.get(target_ctx_name.as_str()) {
                    if let Some(tv) = target_ctx.views.iter().find(|tv| tv.name == rp.machine) {
                        let mut referenced = BTreeSet::new();
                        collect_named_types(&tv.ret_ty, &mut referenced);
                        for tname in referenced {
                            if !shared_set.contains(tname.as_str()) && !local_type_set.contains(tname.as_str()) {
                                cross_type_imports
                                    .entry(target_ctx_name.as_str())
                                    .or_default()
                                    .insert(tname);
                            }
                        }
                    }
                }
            }
        }
    }
    for (target_ctx_name, names) in &cross_type_imports {
        let list: Vec<&str> = names.iter().map(|s| s.as_str()).collect();
        out.push_str(&format!(
            "import type {{ {} }} from './{target_ctx_name}.gen.ts';\n",
            list.join(", ")
        ));
    }
    out.push('\n');

    // 1. Context-local Structs & Enums
    for td in &ctx.types {
        emit_type_decl(td, &mut out);
    }

    // 2. Public `in` API & `pub fact` payloads
    out.push_str(&format!("export interface {pascal}InApi {{\n"));
    for (name, fields) in &all_inputs {
        if fields.is_empty() {
            out.push_str(&format!("  readonly {name}: () => void;\n"));
        } else {
            out.push_str(&format!(
                "  readonly {name}: (payload: {}) => void;\n",
                ts_payload_obj(fields)
            ));
        }
    }
    out.push_str("}\n\n");

    out.push_str(&format!("export interface {pascal}PubFacts {{\n"));
    for f in &ctx.pub_facts {
        out.push_str(&format!(
            "  readonly '{}/{}': {};\n",
            ctx.name,
            f.name,
            ts_payload_obj(&f.fields)
        ));
    }
    out.push_str("}\n\n");

    // 3. Machine state types (leaf interfaces + composite unions + Go tokens + Data)
    for m in &ctx.machines {
        let mp = to_pascal(&m.name);
        let (flat, _, _) = &machine_flats[m.name.as_str()];
        let mut leaf_types = Vec::new();

        for fs in flat {
            let sp = path_to_pascal(&fs.full_path);
            if fs.decl.children.is_empty() {
                out.push_str(&format!("export interface {pascal}{mp}{sp}State {{\n"));
                out.push_str(&format!("  state: '{}';\n", fs.full_path));
                for f in &fs.all_fields {
                    out.push_str(&format!("  {}: {};\n", f.name, ts_type(&f.ty)));
                }
                out.push_str("}\n\n");
                leaf_types.push(format!("{pascal}{mp}{sp}State"));
            }
        }
        // Composite state union types
        for fs in flat {
            if !fs.decl.children.is_empty() {
                let sp = path_to_pascal(&fs.full_path);
                let union_parts: Vec<String> = fs
                    .leaf_descendants
                    .iter()
                    .map(|lp| format!("{pascal}{mp}{}State", path_to_pascal(lp)))
                    .collect();
                out.push_str(&format!(
                    "export type {pascal}{mp}{sp}State =\n  | {};\n\n",
                    union_parts.join("\n  | ")
                ));
            }
        }
        // Go tokens for every state path
        for fs in flat {
            let sp = path_to_pascal(&fs.full_path);
            out.push_str(&format!(
                "export interface {pascal}{mp}Go{sp} {{\n  readonly __target: '{}';\n  readonly fields: Record<string, unknown>;\n}}\n\n",
                fs.full_path
            ));
        }

        if leaf_types.is_empty() {
            out.push_str(&format!("export type {pascal}{mp}State = Record<string, never>;\n\n"));
        } else {
            out.push_str(&format!(
                "export type {pascal}{mp}State =\n  | {};\n\n",
                leaf_types.join("\n  | ")
            ));
        }
        out.push_str(&format!("export interface {pascal}{mp}Data {{\n"));
        for f in &m.data {
            out.push_str(&format!("  {}: {};\n", f.name, ts_type(&f.ty)));
        }
        out.push_str("}\n\n");
    }

    if !is_stateless {
        out.push_str(&format!("export interface {pascal}Stay {{\n  readonly __target: 'stay';\n}}\n\n"));
    }

    // Snapshot type (100% uniform across 1-machine and multi-machine contexts: `<machine>` + `<machine>Data`)
    out.push_str(&format!("export interface {pascal}Snapshot {{\n"));
    for m in &ctx.machines {
        let mp = to_pascal(&m.name);
        if m.each_key.is_some() {
            out.push_str(&format!("  readonly {}: Readonly<Record<string, {pascal}{mp}State>>;\n", m.name));
        } else {
            out.push_str(&format!("  readonly {}: {pascal}{mp}State;\n", m.name));
        }
        out.push_str(&format!("  readonly {}Data: {pascal}{mp}Data;\n", m.name));
    }
    out.push_str("}\n\n");

    // 4. Exhaustive discriminated union of every event observable by this context
    let mut event_union: Vec<String> = Vec::new();
    let mut seen_events: BTreeSet<String> = BTreeSet::new();
    let mut push_ev = |key: String, ty: String| {
        if seen_events.insert(key) {
            event_union.push(ty);
        }
    };
    for (name, fields) in &all_inputs {
        push_ev((*name).to_string(), ts_stamped_event(name, fields, &[]));
    }
    for eff in &ctx.effects {
        let extra = effect_extra_keys(eff.name.as_str(), &effect_scopes, &machine_by_name);
        push_ev(
            format!("{}.ok", eff.name),
            ts_stamped_event(&format!("{}.ok", eff.name), &eff.ok_fields, &extra),
        );
        push_ev(
            format!("{}.fail", eff.name),
            ts_stamped_event(&format!("{}.fail", eff.name), &eff.fail_fields, &extra),
        );
        for em in &eff.emits {
            let k = format!("{}.{}", eff.name, em.name);
            push_ev(k.clone(), ts_stamped_event(&k, &em.fields, &extra));
        }
    }
    for res in &ctx.resources {
        let extra = resource_extra_keys(res, &resource_scopes, &machine_by_name);
        for em in &res.emits {
            let k = format!("{}.{}", res.name, em.name);
            push_ev(k.clone(), ts_stamped_event(&k, &em.fields, &extra));
        }
    }
    for m in &ctx.machines {
        let m_extra: Vec<String> = m.each_key.iter().map(|(k, _)| k.clone()).collect();
        let (flat, _, _) = &machine_flats[m.name.as_str()];
        for t in &m.root_transitions {
            for ev in &t.events {
                if let EventRef::CrossContext { context, fact } = ev {
                    let k = ev.display();
                    let fields = lookup_cross_fact_fields(&ctx_map, context, fact);
                    push_ev(k.clone(), ts_stamped_event(&k, fields, &[]));
                }
            }
        }
        for fs in flat {
            for tm in &fs.decl.timers {
                let k = tm.delay.key();
                push_ev(k.clone(), ts_stamped_event(&k, &[], &m_extra));
            }
            for t in &fs.decl.transitions {
                for ev in &t.events {
                    if let EventRef::CrossContext { context, fact } = ev {
                        let k = ev.display();
                        let fields = lookup_cross_fact_fields(&ctx_map, context, fact);
                        push_ev(k.clone(), ts_stamped_event(&k, fields, &[]));
                    }
                }
            }
        }
    }
    if event_union.is_empty() {
        out.push_str(&format!("export type {pascal}Event = never;\n\n"));
    } else {
        out.push_str(&format!(
            "export type {pascal}Event =\n  | {};\n\n",
            event_union.join("\n  | ")
        ));
    }

    // 5. Views interface
    out.push_str(&format!("export interface {pascal}Views {{\n"));
    for v in &ctx.views {
        let is_state_scoped = v.reads.iter().any(|r| r.context.is_none() && !r.state_path.is_empty());
        let ret = if is_state_scoped {
            format!("{} | null", ts_type(&v.ret_ty))
        } else {
            ts_type(&v.ret_ty)
        };
        if v.params.is_empty() {
            out.push_str(&format!("  readonly {}: () => {ret};\n", v.name));
        } else {
            let pfields: Vec<String> = v
                .params
                .iter()
                .map(|p| format!("readonly {}: {}", p.name, ts_type(&p.ty)))
                .collect();
            out.push_str(&format!(
                "  readonly {}: (params: {{ {} }}) => {ret};\n",
                v.name,
                pfields.join("; ")
            ));
        }
    }
    out.push_str("}\n\n");

    // 6. Ports (only emitted when context has I/O), deterministic pure kernels & branded effect results
    if has_io {
        if ctx.reaches.is_empty() {
            out.push_str(&format!("export type {pascal}Ports = Record<string, never>;\n\n"));
        } else {
            out.push_str(&format!("export interface {pascal}Ports {{\n"));
            for cap in &ctx.reaches {
                out.push_str(&format!("  readonly {cap}: unknown;\n"));
            }
            out.push_str("}\n\n");
        }
    }

    let has_kernels = !ctx.kernels.is_empty();
    if has_kernels {
        out.push_str(&format!("export interface {pascal}Kernels {{\n"));
        for cap in &ctx.kernels {
            out.push_str(&format!("  readonly {cap}: unknown;\n"));
        }
        out.push_str("}\n\n");
    }

    for eff in &ctx.effects {
        let ep = to_pascal(&eff.name);
        out.push_str(&format!(
            "export interface {pascal}{ep}Result {{\n  readonly __effect: '{}';\n  readonly __kind: 'ok' | 'fail';\n  readonly args: readonly unknown[];\n}}\n\n",
            eff.name
        ));
    }

    // 7. RuntimeSpec metadata (full HSM tree + all orthogonal machines + keyed machines + dynamic timers)
    out.push_str(&format!("export const {pascal}Spec: RuntimeSpec = {{\n"));
    out.push_str(&format!("  name: '{}',\n", ctx.name));
    let machine_in_facts: Vec<&str> = ctx.in_facts.iter().map(|f| f.name.as_str()).collect();
    out.push_str(&format!("  inFacts: {machine_in_facts:?},\n"));
    if has_commands {
        let cmd_entries: Vec<String> = ctx
            .commands
            .iter()
            .map(|c| match &c.when {
                None => format!("{{ name: '{}' }}", c.name),
                Some(CommandGuard { view, field: None, .. }) => {
                    format!("{{ name: '{}', guard: {{ view: '{view}' }} }}", c.name)
                }
                Some(CommandGuard { view, field: Some(f), .. }) => {
                    format!("{{ name: '{}', guard: {{ view: '{view}', field: '{f}' }} }}", c.name)
                }
            })
            .collect();
        out.push_str(&format!("  commands: [{}],\n", cmd_entries.join(", ")));
    }
    out.push_str("  machines: [\n");
    for m in &ctx.machines {
        let (flat, idx_map, decl_map) = &machine_flats[m.name.as_str()];
        out.push_str("    {\n");
        out.push_str(&format!("      name: '{}',\n", m.name));
        match &m.each_key {
            Some((k, _)) => out.push_str(&format!("      eachKey: '{k}',\n")),
            None => out.push_str("      eachKey: null,\n"),
        }
        if m.ephemeral && m.each_key.is_some() {
            out.push_str("      autoPrune: true,\n");
        }
        match &m.initial_state {
            Some(init) => out.push_str(&format!("      initialState: '{init}',\n")),
            None => out.push_str("      initialState: null,\n"),
        }
        out.push_str("      dataDefaults: () => ({\n");
        for f in &m.data {
            out.push_str(&format!("        {}: {},\n", f.name, ts_default_for_field(&f.ty, &f.default)));
        }
        out.push_str("      }),\n");
        out.push_str("      rootTransitions: [\n");
        for t in &m.root_transitions {
            emit_transition_meta(t, m, None, flat, idx_map, decl_map, ctx, &ctx_map, "        ", &mut out);
        }
        out.push_str("      ],\n");
        out.push_str("      states: {\n");
        for fs in flat {
            let st = fs.decl;
            let parent_lit = match &fs.parent {
                Some(p) => format!("'{p}'"),
                None => "null".into(),
            };
            let init_ch_lit = match &st.initial_child {
                Some(c) => format!("'{c}'"),
                None => "null".into(),
            };
            let own_fields: Vec<&str> = st.fields.iter().map(|f| f.name.as_str()).collect();
            let enter_hooks: Vec<&str> = st
                .on_enter
                .iter()
                .filter_map(|h| match h {
                    HookOrEmit::Hook { name, .. } => Some(name.as_str()),
                    _ => None,
                })
                .collect();
            let enter_set_assigns: Vec<SetAssign> = st
                .on_enter
                .iter()
                .flat_map(|h| match h {
                    HookOrEmit::Set { assigns, .. } => assigns.clone(),
                    _ => Vec::new(),
                })
                .collect();
            let enter_set_items = emit_ts_set_items(&enter_set_assigns, Some(&fs.full_path), m, flat, idx_map);
            let enters: Vec<String> = st
                .on_enter
                .iter()
                .filter_map(|h| match h {
                    HookOrEmit::EmitPub { fact, args, .. } => {
                        Some(format!("{{ fact: '{}/{}', args: {:?} }}", ctx.name, fact, args))
                    }
                    _ => None,
                })
                .collect();
            let exits: Vec<String> = st
                .on_exit
                .iter()
                .filter_map(|h| match h {
                    HookOrEmit::EmitPub { fact, args, .. } => {
                        Some(format!("{{ fact: '{}/{}', args: {:?} }}", ctx.name, fact, args))
                    }
                    _ => None,
                })
                .collect();
            let timers: Vec<String> = st
                .timers
                .iter()
                .map(|tm| {
                    let tgts: Vec<String> = tm
                        .targets
                        .iter()
                        .map(|br| fmt_ts_target_name(br, Some(&fs.full_path), decl_map))
                        .collect();
                    let delay_obj = match &tm.delay {
                        TimerDelay::Fixed { ms, .. } => format!("{{ kind: 'fixed', ms: {ms} }}"),
                        TimerDelay::Dynamic { fn_name } => format!("{{ kind: 'dynamic', fnName: '{fn_name}' }}"),
                    };
                    let auto_str = match compute_auto_bind(Some(&fs.full_path), &[], &tm.targets, flat, idx_map, decl_map, ctx, &ctx_map) {
                        Some((tgt, args)) => format!(", autoBind: {{ target: '{tgt}', args: {args:?} }}"),
                        None => String::new(),
                    };
                    let set_str = emit_ts_set_field_for_targets(&tm.targets, Some(&fs.full_path), m, flat, idx_map, decl_map);
                    format!(
                        "{{ key: '{}', delay: {delay_obj}, targets: [{}]{auto_str}{set_str} }}",
                        tm.delay.key(),
                        tgts.join(", ")
                    )
                })
                .collect();

            out.push_str(&format!("        '{}': {{\n", fs.full_path));
            out.push_str(&format!("          path: '{}',\n", fs.full_path));
            out.push_str(&format!("          parent: {parent_lit},\n"));
            out.push_str(&format!("          initialChild: {init_ch_lit},\n"));
            out.push_str(&format!("          ownFields: {:?},\n", own_fields));
            out.push_str("          defaults: () => ({\n");
            for f in &st.fields {
                if let Some(def) = &f.default {
                    out.push_str(&format!("            {}: {},\n", f.name, ts_literal(def)));
                }
            }
            out.push_str("          }),\n");
            out.push_str(&format!("          onEnterHooks: {:?},\n", enter_hooks));
            if !enter_set_items.is_empty() {
                out.push_str(&format!("          onEnterSet: [{}],\n", enter_set_items.join(", ")));
            }
            out.push_str(&format!("          onEnterPub: [{}],\n", enters.join(", ")));
            out.push_str(&format!("          onExitPub: [{}],\n", exits.join(", ")));
            out.push_str(&format!("          timers: [{}],\n", timers.join(", ")));
            out.push_str("          transitions: [\n");
            for t in &st.transitions {
                emit_transition_meta(t, m, Some(&fs.full_path), flat, idx_map, decl_map, ctx, &ctx_map, "            ", &mut out);
            }
            out.push_str("          ],\n");
            out.push_str("        },\n");
        }
        out.push_str("      },\n");
        out.push_str(&format!(
            "      properties: {:?},\n",
            m.properties.iter().map(|(s, _)| s.as_str()).collect::<Vec<_>>()
        ));
        out.push_str("    },\n");
    }
    out.push_str("  ],\n");

    out.push_str("  effects: [\n");
    for eff in &ctx.effects {
        let (in_m, in_st) = match &effect_scopes[eff.name.as_str()] {
            Some((m, s)) => (format!("'{m}'"), format!("'{s}'")),
            None => ("null".into(), "null".into()),
        };
        let conc = match &eff.concurrency {
            None | Some(Concurrency::Latest) => "{ kind: 'latest' }".into(),
            Some(Concurrency::Leading) => "{ kind: 'leading' }".into(),
            Some(Concurrency::LeadingBy(f)) => format!("{{ kind: 'leading_by', field: '{f}' }}"),
            Some(Concurrency::QueueBy(f)) => format!("{{ kind: 'queue_by', field: '{f}' }}"),
        };
        let trigs: Vec<String> = eff
            .triggers
            .iter()
            .map(|tr| match tr {
                TriggerAtom::Enter(sp) => {
                    if let Ok((m, s)) = resolve_scoped_state(sp, &machine_decl_maps) {
                        format!("'enter:{m}.{s}'")
                    } else {
                        format!("'enter:{}'", sp.join("."))
                    }
                }
                TriggerAtom::Event(ev) => format!("'{}'", ev.display()),
            })
            .collect();
        let ok_fields: Vec<&str> = eff.ok_fields.iter().map(|f| f.name.as_str()).collect();
        let fail_fields: Vec<&str> = eff.fail_fields.iter().map(|f| f.name.as_str()).collect();
        let emits: Vec<String> = eff
            .emits
            .iter()
            .map(|em| {
                let fs: Vec<&str> = em.fields.iter().map(|f| f.name.as_str()).collect();
                format!("{{ name: '{}', fields: {:?} }}", em.name, fs)
            })
            .collect();
        let deadline_str = match eff.deadline_ms {
            Some(ms) => format!(", deadlineMs: {ms}"),
            None => String::new(),
        };
        out.push_str(&format!(
            "    {{ name: '{}', inMachine: {in_m}, inState: {in_st}, concurrency: {conc}{deadline_str}, uses: {:?}, triggers: [{}], okFields: {:?}, failFields: {:?}, emits: [{}] }},\n",
            eff.name,
            eff.uses,
            trigs.join(", "),
            ok_fields,
            fail_fields,
            emits.join(", ")
        ));
    }
    out.push_str("  ],\n");

    out.push_str("  resources: [\n");
    for res in &ctx.resources {
        let (in_m, in_st) = match &resource_scopes[res.name.as_str()] {
            Some((m, s)) => (format!("'{m}'"), format!("'{s}'")),
            None => ("null".into(), "null".into()),
        };
        let each_v = res
            .each_view
            .as_ref()
            .map(|v| format!("'{v}'"))
            .unwrap_or_else(|| "null".into());
        let emits: Vec<String> = res
            .emits
            .iter()
            .map(|em| {
                let fs: Vec<&str> = em.fields.iter().map(|f| f.name.as_str()).collect();
                format!("{{ name: '{}', fields: {:?} }}", em.name, fs)
            })
            .collect();
        out.push_str(&format!(
            "    {{ name: '{}', inMachine: {in_m}, inState: {in_st}, eachView: {each_v}, uses: {:?}, emits: [{}] }},\n",
            res.name,
            res.uses,
            emits.join(", ")
        ));
    }
    out.push_str("  ],\n");

    out.push_str("  views: [\n");
    for v in &ctx.views {
        let mut read_specs: Vec<String> = Vec::new();
        for r in &v.reads {
            if let Some(target_ctx) = &r.context {
                read_specs.push(format!("{{ kind: 'cross', context: '{target_ctx}', view: '{}' }}", r.machine));
            } else {
                let st_lit = if r.state_path.is_empty() {
                    "null".into()
                } else {
                    format!("'{}'", r.state_path.join("."))
                };
                read_specs.push(format!("{{ kind: 'local', machine: '{}', state: {st_lit} }}", r.machine));
            }
        }
        let params_part = if v.params.is_empty() {
            ""
        } else {
            ", hasParams: true"
        };
        out.push_str(&format!(
            "    {{ name: '{}', isPub: {}, reads: [{}]{params_part} }},\n",
            v.name,
            v.is_pub,
            read_specs.join(", ")
        ));
    }
    out.push_str("  ],\n");

    // Emit lightweight schemas for zero-boilerplate `autoVerifyContext` chaos fuzzing!
    let mut type_decls: BTreeMap<&str, &TypeDecl> = BTreeMap::new();
    for tf in shared_types {
        for td in &tf.types {
            let name = match td {
                TypeDecl::Struct { name, .. }
                | TypeDecl::Enum { name, .. }
                | TypeDecl::ValueImport { name, .. } => name.as_str(),
            };
            type_decls.insert(name, td);
        }
    }
    for td in &ctx.types {
        let name = match td {
            TypeDecl::Struct { name, .. }
            | TypeDecl::Enum { name, .. }
            | TypeDecl::ValueImport { name, .. } => name.as_str(),
        };
        type_decls.insert(name, td);
    }

    out.push_str("  schemas: {\n");
    out.push_str("    inFacts: {\n");
    if !is_stateless {
        for f in &ctx.in_facts {
            out.push_str(&format!("      '{}': {},\n", f.name, ts_fields_schema(&f.fields, &type_decls)));
        }
    }
    out.push_str("    },\n");
    out.push_str("    crossFacts: {\n");
    let mut seen_cross = BTreeSet::new();
    for m in &ctx.machines {
        let (flat, _, _) = &machine_flats[m.name.as_str()];
        for t in m.root_transitions.iter().chain(flat.iter().flat_map(|fs| fs.decl.transitions.iter())) {
            for ev in &t.events {
                if let EventRef::CrossContext { context, fact } = ev {
                    let k = ev.display();
                    if seen_cross.insert(k.clone()) {
                        let fields = lookup_cross_fact_fields(&ctx_map, context, fact);
                        out.push_str(&format!("      '{k}': {},\n", ts_fields_schema(fields, &type_decls)));
                    }
                }
            }
        }
    }
    out.push_str("    },\n");
    out.push_str("    effects: {\n");
    for eff in &ctx.effects {
        let emits: Vec<String> = eff
            .emits
            .iter()
            .map(|em| format!("'{}': {}", em.name, ts_fields_schema(&em.fields, &type_decls)))
            .collect();
        out.push_str(&format!(
            "      '{}': {{ ok: {}, fail: {}, emits: {{ {} }} }},\n",
            eff.name,
            ts_fields_schema(&eff.ok_fields, &type_decls),
            ts_fields_schema(&eff.fail_fields, &type_decls),
            emits.join(", ")
        ));
    }
    out.push_str("    },\n");
    out.push_str("    resources: {\n");
    for res in &ctx.resources {
        let emits: Vec<String> = res
            .emits
            .iter()
            .map(|em| format!("'{}': {}", em.name, ts_fields_schema(&em.fields, &type_decls)))
            .collect();
        out.push_str(&format!("      '{}': {{ emits: {{ {} }} }},\n", res.name, emits.join(", ")));
    }
    out.push_str("    },\n");
    out.push_str("    data: {\n");
    for m in &ctx.machines {
        out.push_str(&format!(
            "      '{}': {},\n",
            m.name,
            ts_fields_schema(&m.data, &type_decls)
        ));
    }
    out.push_str("    },\n");
    out.push_str("    states: {\n");
    for m in &ctx.machines {
        let (flat, _, _) = &machine_flats[m.name.as_str()];
        out.push_str(&format!("      '{}': {{\n", m.name));
        for fs in flat {
            if fs.decl.children.is_empty() {
                let fields: Vec<Field> = fs.all_fields.iter().map(|f| (*f).clone()).collect();
                out.push_str(&format!(
                    "        '{}': {},\n",
                    fs.full_path,
                    ts_fields_schema(&fields, &type_decls)
                ));
            }
        }
        out.push_str("      },\n");
    }
    out.push_str("    },\n");
    out.push_str("  },\n");
    out.push_str("};\n\n");

    // 8. Strict zero-`any` Commands, Views & PureContract
    if has_commands {
        out.push_str(&format!("export interface {pascal}CommandsContract {{\n"));
        for cmd in &ctx.commands {
            let ev_ty = ts_stamped_event(&cmd.name, &cmd.fields, &[]);
            out.push_str(&format!(
                "  readonly {}: (ev: {ev_ty}, views: {pascal}Views) => void;\n",
                cmd.name
            ));
        }
        out.push_str("}\n\n");
    }

    let kernel_param = if has_kernels { ", kernels: TKernels" } else { "" };
    let emit_views_contract_entries = |indent: &str, out: &mut String| {
        for v in &ctx.views {
            if !is_compound_view(v) {
                let mname = v
                    .reads
                    .first()
                    .map(|r| r.machine.as_str())
                    .or_else(|| ctx.machines.first().map(|m| m.name.as_str()))
                    .unwrap_or("");
                let mp = to_pascal(mname);
                let is_keyed = machine_by_name.get(mname).is_some_and(|m| m.each_key.is_some());
                let st_ty = ts_view_state_type(&pascal, &mp, v, is_keyed);
                let param_arg = if v.params.is_empty() {
                    String::new()
                } else {
                    let pfields: Vec<String> = v
                        .params
                        .iter()
                        .map(|p| format!("readonly {}: {}", p.name, ts_type(&p.ty)))
                        .collect();
                    format!(", params: {{ {} }}", pfields.join("; "))
                };
                out.push_str(&format!(
                    "{indent}readonly {}: (state: {st_ty}, data: {pascal}{mp}Data{param_arg}{kernel_param}) => {};\n",
                    v.name,
                    ts_type(&v.ret_ty)
                ));
            } else {
                let mut fields = Vec::new();
                for rp in &v.reads {
                    if let Some(target_ctx_name) = &rp.context {
                        let cross_ret = ctx_map
                            .get(target_ctx_name.as_str())
                            .and_then(|tc| tc.views.iter().find(|tv| tv.name == rp.machine))
                            .map(|tv| {
                                let is_scoped = tv.reads.iter().any(|r| r.context.is_none() && !r.state_path.is_empty());
                                if is_scoped {
                                    format!("{} | null", ts_type(&tv.ret_ty))
                                } else {
                                    ts_type(&tv.ret_ty)
                                }
                            })
                            .unwrap_or_else(|| "unknown".into());
                        fields.push(format!("readonly '{target_ctx_name}/{}': {cross_ret}", rp.machine));
                    } else {
                        let mname = rp.machine.as_str();
                        let mp = to_pascal(mname);
                        let is_keyed = machine_by_name.get(mname).is_some_and(|m| m.each_key.is_some());
                        let st_ty = ts_read_path_state_type(&pascal, &mp, rp, is_keyed);
                        fields.push(format!(
                            "readonly {mname}: {{ readonly state: {st_ty}; readonly data: {pascal}{mp}Data }}"
                        ));
                    }
                }
                let param_arg = if v.params.is_empty() {
                    String::new()
                } else {
                    let pfields: Vec<String> = v
                        .params
                        .iter()
                        .map(|p| format!("readonly {}: {}", p.name, ts_type(&p.ty)))
                        .collect();
                    format!(", params: {{ {} }}", pfields.join("; "))
                };
                out.push_str(&format!(
                    "{indent}readonly {}: (reads: {{ {} }}{param_arg}{kernel_param}) => {};\n",
                    v.name,
                    fields.join("; "),
                    ts_type(&v.ret_ty)
                ));
            }
        }
    };

    if is_stateless && !ctx.views.is_empty() {
        if has_kernels {
            out.push_str(&format!(
                "export interface {pascal}ViewsContract<TKernels extends {pascal}Kernels = {pascal}Kernels> {{\n"
            ));
        } else {
            out.push_str(&format!("export interface {pascal}ViewsContract {{\n"));
        }
        emit_views_contract_entries("  ", &mut out);
        out.push_str("}\n\n");
    }

    if !is_stateless || !ctx.views.is_empty() {
        if has_kernels {
            out.push_str(&format!(
                "export interface {pascal}PureContract<TKernels extends {pascal}Kernels = {pascal}Kernels> {{\n"
            ));
        } else {
            out.push_str(&format!("export interface {pascal}PureContract {{\n"));
        }
        for m in &ctx.machines {
            let (flat, idx_map, decl_map) = &machine_flats[m.name.as_str()];
            out.push_str(&format!("  readonly {}: {{\n", m.name));
            emit_machine_pure_fields(
                &pascal,
                m,
                flat,
                idx_map,
                decl_map,
                ctx,
                &ctx_map,
                &effect_scopes,
                &resource_scopes,
                &machine_by_name,
                kernel_param,
                "    ",
                &mut out,
            );
            out.push_str("  };\n");
        }

        if !ctx.views.is_empty() {
            if is_stateless {
                let vc_ty = if has_kernels {
                    format!("{pascal}ViewsContract<TKernels>")
                } else {
                    format!("{pascal}ViewsContract")
                };
                out.push_str(&format!("  readonly views: {vc_ty};\n"));
            } else {
                out.push_str("  readonly views: {\n");
                emit_views_contract_entries("    ", &mut out);
                out.push_str("  };\n");
            }
        }
        out.push_str("}\n\n");
    }

    // 9. Strict zero-`any` IoContract (omitted completely on pure contexts with zero effects/resources!)
    if has_io {
        out.push_str(&format!(
            "export interface {pascal}IoContract<TPorts extends {pascal}Ports = {pascal}Ports> {{\n"
        ));
        if !ctx.effects.is_empty() {
            out.push_str("  readonly effects: {\n");
            for eff in &ctx.effects {
                let ep = to_pascal(&eff.name);
                let input_ty = ts_effect_input_type(
                    &pascal,
                    eff,
                    ctx,
                    &ctx_map,
                    &machine_decl_maps,
                    &machine_by_name,
                    &effect_scopes,
                    &resource_scopes,
                );
                let ports_pick = ts_ports_pick(&eff.uses);
                let ok_params = ts_param_list(&eff.ok_fields);
                let fail_params = ts_param_list(&eff.fail_fields);
                let emit_obj = ts_emit_obj(&eff.emits);
                let data_field = ts_effect_data_field(&pascal, eff, ctx, &effect_scopes);
                out.push_str(&format!(
                    "    readonly {}: (input: {input_ty}, ctx: {ports_pick} & {{ readonly signal: AbortSignal;{data_field} readonly ok: ({ok_params}) => {pascal}{ep}Result; readonly fail: ({fail_params}) => {pascal}{ep}Result; readonly emit: {emit_obj} }}) => Promise<{pascal}{ep}Result>;\n",
                    eff.name
                ));
            }
            out.push_str("  };\n");
        }
        if !ctx.resources.is_empty() {
            out.push_str("  readonly resources: {\n");
            for res in &ctx.resources {
                let item_ty = ts_resource_item_type(res, ctx, &resource_scopes, &machine_by_name);
                let ports_pick = ts_ports_pick(&res.uses);
                let emit_obj = ts_emit_obj(&res.emits);
                out.push_str(&format!(
                    "    readonly {}: (item: {item_ty}, ctx: {ports_pick} & {{ readonly signal: AbortSignal; readonly emit: {emit_obj} }}) => ResourceCleanup | Promise<ResourceCleanup>;\n",
                    res.name
                ));
            }
            out.push_str("  };\n");
        }
        out.push_str("}\n\n");
    }

    // 10. Factories
    if !is_stateless || !ctx.views.is_empty() {
        if has_kernels {
            out.push_str(&format!(
                "export function define{pascal}Pure<TKernels extends {pascal}Kernels = {pascal}Kernels>(impl: {pascal}PureContract<TKernels>): {pascal}PureContract<TKernels> {{ return impl; }}\n"
            ));
        } else {
            out.push_str(&format!(
                "export function define{pascal}Pure(impl: {pascal}PureContract): {pascal}PureContract {{ return impl; }}\n"
            ));
        }
    }
    if has_commands {
        out.push_str(&format!(
            "export function define{pascal}Commands(impl: {pascal}CommandsContract): {pascal}CommandsContract {{ return impl; }}\n"
        ));
    }
    if has_io {
        out.push_str(&format!(
            "export function define{pascal}Io<TPorts extends {pascal}Ports = {pascal}Ports>(impl: {pascal}IoContract<TPorts>): {pascal}IoContract<TPorts> {{ return impl; }}\n"
        ));
    }
    out.push('\n');

    out.push_str(&format!("export interface {pascal}ContextHandle {{\n"));
    out.push_str(&format!("  readonly getSnapshot: () => {pascal}Snapshot;\n"));
    out.push_str("  readonly subscribe: (listener: () => void) => () => void;\n");
    out.push_str(&format!(
        "  readonly subscribeView: (viewName: keyof {pascal}Views & string, listener: () => void) => () => void;\n"
    ));
    out.push_str(&format!("  readonly in: {pascal}InApi;\n"));
    out.push_str("  readonly canAccept: (event: string, key?: string | number) => boolean;\n");
    out.push_str("  readonly getStateEpoch: () => number;\n");
    out.push_str("  readonly getCommitRevision: () => number;\n");
    out.push_str("  readonly getLastStep: () => StepMeta | null;\n");
    out.push_str("  readonly instanceKey: string;\n");
    out.push_str("  readonly mountGeneration: number;\n");
    out.push_str(&format!("  readonly views: {pascal}Views;\n"));
    out.push_str("  readonly inspect: () => ContextInspection;\n");
    if has_keyed {
        out.push_str("  readonly pruneIdle: () => number;\n");
    }
    out.push_str("  readonly dispose: () => void;\n");
    out.push_str("}\n\n");

    let initial_data_field = if !ctx.machines.is_empty() {
        let parts: Vec<String> = ctx
            .machines
            .iter()
            .map(|m| format!("readonly {}?: Partial<{pascal}{}Data>", m.name, to_pascal(&m.name)))
            .collect();
        format!("  readonly initialData?: {{ {} }};\n", parts.join("; "))
    } else {
        String::new()
    };

    let needs_ports = has_io && !ctx.reaches.is_empty();
    let generics = match (has_kernels, has_io) {
        (true, true) => format!("<TKernels extends {pascal}Kernels = {pascal}Kernels, TPorts extends {pascal}Ports = {pascal}Ports>"),
        (true, false) => format!("<TKernels extends {pascal}Kernels = {pascal}Kernels>"),
        (false, true) => format!("<TPorts extends {pascal}Ports = {pascal}Ports>"),
        (false, false) => String::new(),
    };
    let pure_ty = if has_kernels {
        format!("{pascal}PureContract<TKernels>")
    } else {
        format!("{pascal}PureContract")
    };
    let kernels_field = if has_kernels {
        "  readonly kernels: TKernels;\n"
    } else {
        ""
    };
    let io_and_ports = if has_io {
        let ports_field = if needs_ports {
            "  readonly ports: TPorts;\n"
        } else {
            "  readonly ports?: TPorts;\n"
        };
        format!("  readonly io: {pascal}IoContract<TPorts>;\n{ports_field}")
    } else {
        String::new()
    };
    let commands_fields = if has_commands {
        format!("  readonly commands: {pascal}CommandsContract;\n")
    } else {
        String::new()
    };
    let commands_pass = if has_commands {
        "    commands: opts.commands,\n"
    } else {
        ""
    };
    let kernels_pass = if has_kernels {
        "    kernels: opts.kernels as Readonly<Record<string, unknown>>,\n"
    } else {
        ""
    };
    let io_pass = if has_io {
        "    io: opts.io,\n    ports: opts.ports as Readonly<Record<string, unknown>> | undefined,\n"
    } else {
        ""
    };
    let init_data_pass = if ctx.machines.is_empty() {
        String::new()
    } else {
        "    initialData: opts.initialData as Readonly<Record<string, unknown>> | undefined,\n".into()
    };

    if is_stateless && !ctx.views.is_empty() {
        let views_ty = if has_kernels {
            format!("{pascal}ViewsContract<TKernels>")
        } else {
            format!("{pascal}ViewsContract")
        };
        out.push_str(&format!(
            "export function create{pascal}Context{generics}(opts: (\n  | {{ readonly views: {views_ty}; readonly pure?: never }}\n  | {{ readonly pure: {pure_ty}; readonly views?: never }}\n) & {{\n{kernels_field}{commands_fields}  readonly group?: MachineGroup;\n  readonly clock?: ClockPort;\n  readonly instanceKey?: string;\n  readonly onEvent?: (ev: {pascal}Event, state: {pascal}Snapshot, meta: StepMeta) => void;\n}}): {pascal}ContextHandle {{\n"
        ));
        out.push_str("  const pureImpl = opts.pure ? opts.pure : { views: opts.views };\n");
        out.push_str(&format!(
            "  const rt = createContextRuntime({pascal}Spec, {{\n    pure: pureImpl,\n{commands_pass}{kernels_pass}{io_pass}{init_data_pass}    group: opts.group,\n    clock: opts.clock,\n    instanceKey: opts.instanceKey,\n    onEvent: opts.onEvent ? (ev, st, meta) => opts.onEvent!(ev as unknown as {pascal}Event, st as unknown as {pascal}Snapshot, meta) : undefined,\n  }});\n"
        ));
    } else if is_stateless {
        out.push_str(&format!(
            "export function create{pascal}Context{generics}(opts: {{\n{kernels_field}{commands_fields}  readonly group?: MachineGroup;\n  readonly clock?: ClockPort;\n  readonly instanceKey?: string;\n  readonly onEvent?: (ev: {pascal}Event, state: {pascal}Snapshot, meta: StepMeta) => void;\n}}): {pascal}ContextHandle {{\n"
        ));
        out.push_str(&format!(
            "  const rt = createContextRuntime({pascal}Spec, {{\n{commands_pass}{kernels_pass}{io_pass}{init_data_pass}    group: opts.group,\n    clock: opts.clock,\n    instanceKey: opts.instanceKey,\n    onEvent: opts.onEvent ? (ev, st, meta) => opts.onEvent!(ev as unknown as {pascal}Event, st as unknown as {pascal}Snapshot, meta) : undefined,\n  }});\n"
        ));
    } else {
        out.push_str(&format!(
            "export function create{pascal}Context{generics}(opts: {{\n  readonly pure: {pure_ty};\n{commands_fields}{kernels_field}{io_and_ports}{initial_data_field}  readonly group?: MachineGroup;\n  readonly clock?: ClockPort;\n  readonly instanceKey?: string;\n  readonly enforceProperties?: boolean;\n  readonly onEvent?: (ev: {pascal}Event, state: {pascal}Snapshot, meta: StepMeta) => void;\n}}): {pascal}ContextHandle {{\n"
        ));
        out.push_str(&format!(
            "  const rt = createContextRuntime({pascal}Spec, {{\n    pure: opts.pure,\n{commands_pass}{kernels_pass}{io_pass}{init_data_pass}    group: opts.group,\n    clock: opts.clock,\n    instanceKey: opts.instanceKey,\n    enforceProperties: opts.enforceProperties,\n    onEvent: opts.onEvent ? (ev, st, meta) => opts.onEvent!(ev as unknown as {pascal}Event, st as unknown as {pascal}Snapshot, meta) : undefined,\n  }});\n"
        ));
    }

    out.push_str(&format!("  const inApi: {pascal}InApi = Object.freeze({{\n"));
    for (name, fields) in &all_inputs {
        if fields.is_empty() {
            out.push_str(&format!("    {name}: () => rt.dispatch('{name}'),\n"));
        } else {
            out.push_str(&format!(
                "    {name}: (payload: {}) => rt.dispatch('{name}', {{ ...payload }}),\n",
                ts_payload_obj(fields)
            ));
        }
    }
    out.push_str("  });\n");

    out.push_str(&format!("  const viewsApi: {pascal}Views = Object.freeze({{\n"));
    for v in &ctx.views {
        let is_state_scoped = v.reads.iter().any(|r| r.context.is_none() && !r.state_path.is_empty());
        let ret = if is_state_scoped {
            format!("{} | null", ts_type(&v.ret_ty))
        } else {
            ts_type(&v.ret_ty)
        };
        if v.params.is_empty() {
            out.push_str(&format!(
                "    {}: () => rt.evalView('{}') as {ret},\n",
                v.name, v.name
            ));
        } else {
            out.push_str(&format!(
                "    {}: (params) => rt.evalView('{}', params) as {ret},\n",
                v.name, v.name
            ));
        }
    }
    out.push_str("  });\n");

    let prune_line = if has_keyed {
        "    pruneIdle: () => rt.pruneIdle(),\n"
    } else {
        ""
    };
    out.push_str(&format!(
        "  return {{\n    getSnapshot: () => rt.getSnapshot() as unknown as {pascal}Snapshot,\n    subscribe: (listener) => rt.subscribe(listener),\n    subscribeView: (viewName, listener) => rt.subscribeView(viewName, listener),\n    in: inApi,\n    canAccept: (event, key) => rt.canAccept(event, key),\n    getStateEpoch: () => rt.getStateEpoch(),\n    getCommitRevision: () => rt.getCommitRevision(),\n    getLastStep: () => rt.getLastStep(),\n    get instanceKey() {{ return rt.instanceKey; }},\n    get mountGeneration() {{ return rt.mountGeneration; }},\n    views: viewsApi,\n    inspect: () => rt.inspect(),\n{prune_line}    dispose: () => rt.dispose(),\n  }};\n}}\n"
    ));

    out
}

#[allow(clippy::too_many_arguments)]
fn emit_machine_pure_fields(
    pascal: &str,
    m: &Machine,
    flat: &[FlatState<'_>],
    idx_map: &BTreeMap<String, usize>,
    decl_map: &BTreeMap<String, &StateDecl>,
    ctx: &Context,
    ctx_map: &BTreeMap<&str, &Context>,
    effect_scopes: &BTreeMap<&str, Option<(String, String)>>,
    resource_scopes: &BTreeMap<&str, Option<(String, String)>>,
    machine_by_name: &BTreeMap<&str, &Machine>,
    kernel_param: &str,
    indent: &str,
    out: &mut String,
) {
    let mp = to_pascal(&m.name);
    let m_extra: Vec<String> = m.each_key.iter().map(|(k, _)| k.clone()).collect();

    if !m.root_transitions.is_empty() {
        let all_root_auto = m.root_transitions.iter().all(|t| {
            if t.targets.is_empty() {
                !t.set.is_empty()
            } else {
                compute_auto_bind(None, &t.events, &t.targets, flat, idx_map, decl_map, ctx, ctx_map).is_some()
            }
        });
        let root_opt = if all_root_auto { "?" } else { "" };
        out.push_str(&format!("{indent}readonly root{root_opt}: {{\n"));
        for t in &m.root_transitions {
            let is_auto = if t.targets.is_empty() {
                !t.set.is_empty()
            } else {
                compute_auto_bind(None, &t.events, &t.targets, flat, idx_map, decl_map, ctx, ctx_map).is_some()
            };
            let opt = if is_auto { "?" } else { "" };
            for ev in &t.events {
                let ev_ty = ts_event_type(ev, ctx, ctx_map, effect_scopes, resource_scopes, machine_by_name);
                if t.targets.is_empty() {
                    out.push_str(&format!(
                        "{indent}  readonly '{}'{opt}: (state: {pascal}{mp}State, ev: {ev_ty}, data: {pascal}{mp}Data{kernel_param}) => void;\n",
                        ev.display()
                    ));
                } else {
                    let (next_ty, ret_ty) =
                        ts_next_and_return(pascal, &mp, None, &t.targets, flat, idx_map, decl_map);
                    out.push_str(&format!(
                        "{indent}  readonly '{}'{opt}: (state: {pascal}{mp}State, ev: {ev_ty}, next: {next_ty}, data: {pascal}{mp}Data{kernel_param}) => {ret_ty};\n",
                        ev.display()
                    ));
                }
            }
        }
        out.push_str(&format!("{indent}}};\n"));
    }

    let mut dyn_timers: Vec<(String, String)> = Vec::new();
    let mut pure_hooks: Vec<(String, String)> = Vec::new();
    let mut seen_hooks: BTreeSet<String> = BTreeSet::new();
    let mut seen_dyn_timers: BTreeSet<String> = BTreeSet::new();

    for fs in flat {
        let st = fs.decl;
        let sp = path_to_pascal(&fs.full_path);
        let st_ty = format!("{pascal}{mp}{sp}State");

        for h in st.on_enter.iter().chain(st.on_exit.iter()) {
            if let HookOrEmit::Hook { name, .. } = h {
                if seen_hooks.insert(name.clone()) {
                    pure_hooks.push((name.clone(), st_ty.clone()));
                }
            }
        }
        for tm in &st.timers {
            if let TimerDelay::Dynamic { fn_name } = &tm.delay {
                if seen_dyn_timers.insert(fn_name.clone()) {
                    dyn_timers.push((fn_name.clone(), st_ty.clone()));
                }
            }
        }

        if st.transitions.is_empty() && st.timers.is_empty() {
            continue;
        }
        let all_st_auto = st
            .timers
            .iter()
            .all(|tm| compute_auto_bind(Some(&fs.full_path), &[], &tm.targets, flat, idx_map, decl_map, ctx, ctx_map).is_some())
            && st.transitions.iter().all(|t| {
                if t.targets.is_empty() {
                    !t.set.is_empty()
                } else {
                    compute_auto_bind(Some(&fs.full_path), &t.events, &t.targets, flat, idx_map, decl_map, ctx, ctx_map).is_some()
                }
            });
        let st_opt = if all_st_auto { "?" } else { "" };
        out.push_str(&format!("{indent}readonly '{}'{st_opt}: {{\n", fs.full_path));
        for tm in &st.timers {
            let k = tm.delay.key();
            let ev_ty = ts_stamped_event(&k, &[], &m_extra);
            let is_auto = compute_auto_bind(Some(&fs.full_path), &[], &tm.targets, flat, idx_map, decl_map, ctx, ctx_map).is_some();
            let opt = if is_auto { "?" } else { "" };
            let (next_ty, ret_ty) =
                ts_next_and_return(pascal, &mp, Some(&fs.full_path), &tm.targets, flat, idx_map, decl_map);
            out.push_str(&format!(
                "{indent}  readonly '{k}'{opt}: (state: {st_ty}, ev: {ev_ty}, next: {next_ty}, data: {pascal}{mp}Data{kernel_param}) => {ret_ty};\n"
            ));
        }
        for t in &st.transitions {
            let is_auto = if t.targets.is_empty() {
                !t.set.is_empty()
            } else {
                compute_auto_bind(Some(&fs.full_path), &t.events, &t.targets, flat, idx_map, decl_map, ctx, ctx_map).is_some()
            };
            let opt = if is_auto { "?" } else { "" };
            for ev in &t.events {
                let ev_ty = ts_event_type(ev, ctx, ctx_map, effect_scopes, resource_scopes, machine_by_name);
                if t.targets.is_empty() {
                    out.push_str(&format!(
                        "{indent}  readonly '{}'{opt}: (state: {st_ty}, ev: {ev_ty}, data: {pascal}{mp}Data{kernel_param}) => void;\n",
                        ev.display()
                    ));
                } else {
                    let (next_ty, ret_ty) = ts_next_and_return(
                        pascal,
                        &mp,
                        Some(&fs.full_path),
                        &t.targets,
                        flat,
                        idx_map,
                        decl_map,
                    );
                    out.push_str(&format!(
                        "{indent}  readonly '{}'{opt}: (state: {st_ty}, ev: {ev_ty}, next: {next_ty}, data: {pascal}{mp}Data{kernel_param}) => {ret_ty};\n",
                        ev.display()
                    ));
                }
            }
        }
        out.push_str(&format!("{indent}}};\n"));
    }

    if !dyn_timers.is_empty() {
        out.push_str(&format!("{indent}readonly timers: {{\n"));
        for (fname, st_ty) in &dyn_timers {
            out.push_str(&format!(
                "{indent}  readonly {fname}: (state: {st_ty}, data: {pascal}{mp}Data{kernel_param}) => number | null;\n"
            ));
        }
        out.push_str(&format!("{indent}}};\n"));
    }

    if !pure_hooks.is_empty() {
        out.push_str(&format!("{indent}readonly hooks: {{\n"));
        for (hname, st_ty) in &pure_hooks {
            out.push_str(&format!(
                "{indent}  readonly {hname}: (state: {st_ty}, data: {pascal}{mp}Data{kernel_param}) => void;\n"
            ));
        }
        out.push_str(&format!("{indent}}};\n"));
    }

    if !m.properties.is_empty() {
        out.push_str(&format!("{indent}readonly properties: {{\n"));
        for (p, _) in &m.properties {
            out.push_str(&format!(
                "{indent}  readonly {p:?}: (before: {pascal}Snapshot, after: {pascal}Snapshot, ev: {pascal}Event{kernel_param}) => boolean;\n"
            ));
        }
        out.push_str(&format!("{indent}}};\n"));
    }
}

fn effect_extra_keys(
    eff_name: &str,
    effect_scopes: &BTreeMap<&str, Option<(String, String)>>,
    machine_by_name: &BTreeMap<&str, &Machine>,
) -> Vec<String> {
    if let Some(Some((mname, _))) = effect_scopes.get(eff_name) {
        if let Some(m) = machine_by_name.get(mname.as_str()) {
            if let Some((k, _)) = &m.each_key {
                return vec![k.clone()];
            }
        }
    }
    Vec::new()
}

fn resource_extra_keys(
    res: &ResourceDecl,
    resource_scopes: &BTreeMap<&str, Option<(String, String)>>,
    machine_by_name: &BTreeMap<&str, &Machine>,
) -> Vec<String> {
    let mut keys = Vec::new();
    if res.each_view.is_some() {
        keys.push("key".to_string());
    }
    if let Some(Some((mname, _))) = resource_scopes.get(res.name.as_str()) {
        if let Some(m) = machine_by_name.get(mname.as_str()) {
            if let Some((k, _)) = &m.each_key {
                if !keys.contains(k) {
                    keys.push(k.clone());
                }
            }
        }
    }
    keys
}

fn ts_ports_pick(uses: &[String]) -> String {
    if uses.is_empty() {
        "Record<string, never>".into()
    } else {
        let keys: Vec<String> = uses.iter().map(|u| format!("'{u}'")).collect();
        format!("Pick<TPorts, {}>", keys.join(" | "))
    }
}

fn ts_param_list(fields: &[Field]) -> String {
    fields
        .iter()
        .map(|f| format!("{}: {}", f.name, ts_type(&f.ty)))
        .collect::<Vec<_>>()
        .join(", ")
}

fn ts_emit_obj(emits: &[EmitVariant]) -> String {
    if emits.is_empty() {
        "Record<string, never>".into()
    } else {
        let parts: Vec<String> = emits
            .iter()
            .map(|em| format!("readonly {}: ({}) => void", em.name, ts_param_list(&em.fields)))
            .collect();
        format!("{{ {} }}", parts.join("; "))
    }
}

fn is_compound_view(v: &ViewDecl) -> bool {
    v.reads.len() > 1 || v.reads.iter().any(|r| r.context.is_some())
}

fn collect_named_types(ty: &TypeRef, out: &mut BTreeSet<String>) {
    match ty {
        TypeRef::Primitive(_) | TypeRef::StringLit(_) => {}
        TypeRef::Optional(inner) | TypeRef::List(inner) => collect_named_types(inner, out),
        TypeRef::Map(k, v) => {
            collect_named_types(k, out);
            collect_named_types(v, out);
        }
        TypeRef::Union(parts) => {
            for p in parts {
                collect_named_types(p, out);
            }
        }
        TypeRef::Named { qualifier: None, name } => {
            out.insert(name.clone());
        }
        TypeRef::Named { qualifier: Some(_), .. } => {}
    }
}

fn ts_effect_data_field(
    pascal: &str,
    eff: &EffectDecl,
    ctx: &Context,
    effect_scopes: &BTreeMap<&str, Option<(String, String)>>,
) -> String {
    if let Some(Some((mname, _))) = effect_scopes.get(eff.name.as_str()) {
        let mp = to_pascal(mname);
        return format!(" readonly data: Readonly<{pascal}{mp}Data>;");
    }
    if ctx.machines.len() == 1 {
        let mp = to_pascal(&ctx.machines[0].name);
        return format!(" readonly data: Readonly<{pascal}{mp}Data>;");
    }
    if ctx.machines.len() > 1 {
        let parts: Vec<String> = ctx
            .machines
            .iter()
            .map(|m| format!("readonly {}: Readonly<{pascal}{}Data>", m.name, to_pascal(&m.name)))
            .collect();
        return format!(" readonly data: {{ {} }};", parts.join("; "));
    }
    String::new()
}

fn ts_read_path_state_type(pascal: &str, mp: &str, r: &ReadPath, is_keyed: bool) -> String {
    if is_keyed {
        return format!("Readonly<Record<string, {pascal}{mp}State>>");
    }
    if !r.state_path.is_empty() {
        let full_sp = r.state_path.join(".");
        let sp = path_to_pascal(&full_sp);
        let full = format!("{pascal}{mp}{sp}State");
        if !r.fields.is_empty() {
            let keys: Vec<String> = r.fields.iter().map(|f| format!("'{f}'")).collect();
            return format!("Pick<{full}, {}>", keys.join(" | "));
        }
        return full;
    }
    format!("{pascal}{mp}State")
}

fn ts_view_state_type(pascal: &str, mp: &str, v: &ViewDecl, is_keyed: bool) -> String {
    if v.reads.len() == 1 {
        return ts_read_path_state_type(pascal, mp, &v.reads[0], is_keyed);
    }
    if is_keyed {
        return format!("Readonly<Record<string, {pascal}{mp}State>>");
    }
    format!("{pascal}{mp}State")
}

fn ts_resource_item_type(
    res: &ResourceDecl,
    ctx: &Context,
    resource_scopes: &BTreeMap<&str, Option<(String, String)>>,
    machine_by_name: &BTreeMap<&str, &Machine>,
) -> String {
    if let Some(vname) = &res.each_view {
        if let Some(v) = ctx.views.iter().find(|v| &v.name == vname) {
            if let TypeRef::List(inner) = &v.ret_ty {
                return ts_type(inner);
            }
        }
        return "unknown".into();
    }
    if let Some(Some((mname, _))) = resource_scopes.get(res.name.as_str()) {
        if let Some(m) = machine_by_name.get(mname.as_str()) {
            if m.each_key.is_some() {
                return "string".into();
            }
        }
    }
    "undefined".into()
}

#[allow(clippy::too_many_arguments)]
fn ts_effect_input_type(
    pascal: &str,
    eff: &EffectDecl,
    ctx: &Context,
    ctx_map: &BTreeMap<&str, &Context>,
    machine_decl_maps: &BTreeMap<&str, BTreeMap<String, &StateDecl>>,
    machine_by_name: &BTreeMap<&str, &Machine>,
    effect_scopes: &BTreeMap<&str, Option<(String, String)>>,
    resource_scopes: &BTreeMap<&str, Option<(String, String)>>,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    for tr in &eff.triggers {
        let ty = match tr {
            TriggerAtom::Enter(sp) => {
                if let Ok((mname, s_path)) = resolve_scoped_state(sp, machine_decl_maps) {
                    let mp = to_pascal(mname);
                    let base = format!("{pascal}{mp}{}State", path_to_pascal(&s_path));
                    if let Some(m) = machine_by_name.get(mname) {
                        if let Some((k, _)) = &m.each_key {
                            format!("({base} & {{ readonly {k}: string }})")
                        } else {
                            base
                        }
                    } else {
                        base
                    }
                } else {
                    "Record<string, never>".into()
                }
            }
            TriggerAtom::Event(ev) => {
                ts_raw_event_payload(ev, ctx, ctx_map, effect_scopes, resource_scopes, machine_by_name)
            }
        };
        if !parts.contains(&ty) {
            parts.push(ty);
        }
    }
    if parts.is_empty() {
        "Record<string, never>".into()
    } else {
        parts.join(" | ")
    }
}

fn ts_next_and_return(
    pascal: &str,
    mp: &str,
    current_state: Option<&str>,
    targets: &[TargetBranch],
    flat: &[FlatState<'_>],
    idx_map: &BTreeMap<String, usize>,
    decl_map: &BTreeMap<String, &StateDecl>,
) -> (String, String) {
    let mut next_fields = Vec::new();
    let mut ret_parts = Vec::new();
    let mut seen = BTreeSet::new();
    for br in targets {
        match br {
            TargetBranch::Stay { .. } => {
                if seen.insert("stay".to_string()) {
                    next_fields.push(format!("readonly stay: () => {pascal}Stay"));
                    ret_parts.push(format!("{pascal}Stay"));
                }
            }
            TargetBranch::State { path, .. } => {
                let raw_name = path.join(".");
                let resolved = resolve_target_in_machine(current_state, path, decl_map)
                    .unwrap_or_else(|| raw_name.clone());
                if seen.insert(resolved.clone()) {
                    let sp = path_to_pascal(&resolved);
                    let entered = entered_fields_for(current_state, &resolved, flat, idx_map);
                    let has_req = entered.iter().any(|f| f.default.is_none());
                    let input_obj = if entered.is_empty() {
                        "Record<string, never>".into()
                    } else {
                        let fs: Vec<String> = entered
                            .iter()
                            .map(|f| {
                                let opt = if f.default.is_some() { "?" } else { "" };
                                format!("readonly {}{opt}: {}", f.name, ts_type(&f.ty))
                            })
                            .collect();
                        format!("{{ {} }}", fs.join("; "))
                    };
                    let param = if has_req {
                        format!("fields: {input_obj}")
                    } else {
                        format!("fields?: {input_obj}")
                    };
                    let key_quote = if raw_name.contains('.') {
                        format!("'{raw_name}'")
                    } else {
                        raw_name.clone()
                    };
                    next_fields.push(format!("readonly {key_quote}: ({param}) => {pascal}{mp}Go{sp}"));
                    ret_parts.push(format!("{pascal}{mp}Go{sp}"));
                }
            }
        }
    }
    (format!("{{ {} }}", next_fields.join("; ")), ret_parts.join(" | "))
}

fn lookup_cross_fact_fields<'a>(
    ctx_map: &'a BTreeMap<&str, &'a Context>,
    context: &str,
    fact: &str,
) -> &'a [Field] {
    ctx_map
        .get(context)
        .and_then(|c| c.pub_facts.iter().find(|f| f.name == fact))
        .map(|f| f.fields.as_slice())
        .unwrap_or(&[])
}

fn ts_event_type(
    ev: &EventRef,
    ctx: &Context,
    ctx_map: &BTreeMap<&str, &Context>,
    effect_scopes: &BTreeMap<&str, Option<(String, String)>>,
    resource_scopes: &BTreeMap<&str, Option<(String, String)>>,
    machine_by_name: &BTreeMap<&str, &Machine>,
) -> String {
    match ev {
        EventRef::Local(name) => {
            let fields = ctx
                .in_facts
                .iter()
                .find(|f| &f.name == name)
                .map(|f| f.fields.as_slice())
                .unwrap_or(&[]);
            ts_stamped_event(name, fields, &[])
        }
        EventRef::CrossContext { context, fact } => {
            let fields = lookup_cross_fact_fields(ctx_map, context, fact);
            ts_stamped_event(&format!("{context}/{fact}"), fields, &[])
        }
        EventRef::Member { owner, variant } => {
            if let Some(eff) = ctx.effects.iter().find(|e| &e.name == owner) {
                let extra = effect_extra_keys(eff.name.as_str(), effect_scopes, machine_by_name);
                let fields: &[Field] = if variant == "ok" {
                    &eff.ok_fields
                } else if variant == "fail" {
                    &eff.fail_fields
                } else {
                    eff.emits
                        .iter()
                        .find(|em| &em.name == variant)
                        .map(|em| em.fields.as_slice())
                        .unwrap_or(&[])
                };
                return ts_stamped_event(&format!("{owner}.{variant}"), fields, &extra);
            }
            if let Some(res) = ctx.resources.iter().find(|r| &r.name == owner) {
                let extra = resource_extra_keys(res, resource_scopes, machine_by_name);
                let fields = res
                    .emits
                    .iter()
                    .find(|em| &em.name == variant)
                    .map(|em| em.fields.as_slice())
                    .unwrap_or(&[]);
                return ts_stamped_event(&format!("{owner}.{variant}"), fields, &extra);
            }
            ts_stamped_event(&format!("{owner}.{variant}"), &[], &[])
        }
    }
}

fn ts_raw_event_payload(
    ev: &EventRef,
    ctx: &Context,
    ctx_map: &BTreeMap<&str, &Context>,
    effect_scopes: &BTreeMap<&str, Option<(String, String)>>,
    resource_scopes: &BTreeMap<&str, Option<(String, String)>>,
    machine_by_name: &BTreeMap<&str, &Machine>,
) -> String {
    match ev {
        EventRef::Local(name) => {
            let fields = ctx
                .in_facts
                .iter()
                .find(|f| &f.name == name)
                .map(|f| f.fields.as_slice())
                .unwrap_or(&[]);
            ts_payload_obj(fields)
        }
        EventRef::CrossContext { context, fact } => {
            let fields = lookup_cross_fact_fields(ctx_map, context, fact);
            ts_payload_obj(fields)
        }
        EventRef::Member { owner, variant } => {
            if let Some(eff) = ctx.effects.iter().find(|e| &e.name == owner) {
                let extra = effect_extra_keys(eff.name.as_str(), effect_scopes, machine_by_name);
                let fields: &[Field] = if variant == "ok" {
                    &eff.ok_fields
                } else if variant == "fail" {
                    &eff.fail_fields
                } else {
                    eff.emits
                        .iter()
                        .find(|em| &em.name == variant)
                        .map(|em| em.fields.as_slice())
                        .unwrap_or(&[])
                };
                return ts_payload_with_extra(fields, &extra);
            }
            if let Some(res) = ctx.resources.iter().find(|r| &r.name == owner) {
                let extra = resource_extra_keys(res, resource_scopes, machine_by_name);
                let fields = res
                    .emits
                    .iter()
                    .find(|em| &em.name == variant)
                    .map(|em| em.fields.as_slice())
                    .unwrap_or(&[]);
                return ts_payload_with_extra(fields, &extra);
            }
            "Record<string, never>".into()
        }
    }
}

fn ts_payload_with_extra(fields: &[Field], extra_string_keys: &[String]) -> String {
    let mut parts = Vec::new();
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    for k in extra_string_keys {
        if seen.insert(k.as_str()) {
            parts.push(format!("readonly {k}: string"));
        }
    }
    for f in fields {
        if seen.insert(f.name.as_str()) {
            parts.push(format!("readonly {}: {}", f.name, ts_type(&f.ty)));
        }
    }
    if parts.is_empty() {
        "Record<string, never>".into()
    } else {
        format!("{{ {} }}", parts.join("; "))
    }
}

fn ts_stamped_event(ev_type: &str, fields: &[Field], extra_string_keys: &[String]) -> String {
    let mut parts = vec![
        format!("readonly type: '{ev_type}'"),
        "readonly $id: string".to_string(),
        "readonly $at: number".to_string(),
    ];
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    for k in extra_string_keys {
        if seen.insert(k.as_str()) {
            parts.push(format!("readonly {k}: string"));
        }
    }
    for f in fields {
        if seen.insert(f.name.as_str()) {
            parts.push(format!("readonly {}: {}", f.name, ts_type(&f.ty)));
        }
    }
    format!("{{ {} }}", parts.join("; "))
}

fn emit_ts_set_items(
    assigns: &[SetAssign],
    target_state_path: Option<&str>,
    m: &Machine,
    flat: &[FlatState<'_>],
    idx_map: &BTreeMap<String, usize>,
) -> Vec<String> {
    if assigns.is_empty() {
        return Vec::new();
    }
    let state_field_names: BTreeSet<&str> = target_state_path
        .and_then(|tp| {
            let mut full = tp.to_string();
            while let Some(&i) = idx_map.get(&full) {
                if let Some(ch) = &flat[i].decl.initial_child {
                    full = format!("{full}.{ch}");
                } else {
                    break;
                }
            }
            idx_map.get(&full).map(|&i| &flat[i])
        })
        .map(|fs| fs.all_fields.iter().map(|f| f.name.as_str()).collect())
        .unwrap_or_default();
    let _ = m;
    assigns
        .iter()
        .map(|sa| {
            let target_kind = if state_field_names.contains(sa.field.as_str()) {
                "state"
            } else {
                "data"
            };
            match &sa.value {
                SetValue::Literal(lit) => format!(
                    "{{ field: '{}', target: '{target_kind}', kind: 'lit', value: () => ({}) }}",
                    sa.field,
                    ts_literal(lit)
                ),
                SetValue::EventField(ef) => format!(
                    "{{ field: '{}', target: '{target_kind}', kind: 'ev', source: '{}' }}",
                    sa.field, ef
                ),
                SetValue::StateField(sf) => format!(
                    "{{ field: '{}', target: '{target_kind}', kind: 'state', source: '{}' }}",
                    sa.field, sf
                ),
                SetValue::DataField(df) => format!(
                    "{{ field: '{}', target: '{target_kind}', kind: 'data', source: '{}' }}",
                    sa.field, df
                ),
            }
        })
        .collect()
}

fn emit_ts_set_assigns(
    assigns: &[SetAssign],
    target_state_path: Option<&str>,
    m: &Machine,
    flat: &[FlatState<'_>],
    idx_map: &BTreeMap<String, usize>,
) -> String {
    let items = emit_ts_set_items(assigns, target_state_path, m, flat, idx_map);
    if items.is_empty() {
        String::new()
    } else {
        format!(", set: [{}]", items.join(", "))
    }
}

fn emit_ts_set_field_for_targets(
    targets: &[TargetBranch],
    current_state: Option<&str>,
    m: &Machine,
    flat: &[FlatState<'_>],
    idx_map: &BTreeMap<String, usize>,
    decl_map: &BTreeMap<String, &StateDecl>,
) -> String {
    if targets.len() == 1 {
        match &targets[0] {
            TargetBranch::Stay { set, .. } if !set.is_empty() => {
                return emit_ts_set_assigns(set, current_state, m, flat, idx_map);
            }
            TargetBranch::State { path, set, .. } if !set.is_empty() => {
                let resolved = resolve_target_in_machine(current_state, path, decl_map)
                    .unwrap_or_else(|| path.join("."));
                return emit_ts_set_assigns(set, Some(&resolved), m, flat, idx_map);
            }
            _ => {}
        }
    }
    String::new()
}

#[allow(clippy::too_many_arguments)]
fn emit_transition_meta(
    t: &Transition,
    m: &Machine,
    current_state: Option<&str>,
    flat: &[FlatState<'_>],
    idx_map: &BTreeMap<String, usize>,
    decl_map: &BTreeMap<String, &StateDecl>,
    ctx: &Context,
    ctx_map: &BTreeMap<&str, &Context>,
    indent: &str,
    out: &mut String,
) {
    let evs: Vec<String> = t.events.iter().map(|e| format!("'{}'", e.display())).collect();
    let tgts: Vec<String> = t
        .targets
        .iter()
        .map(|br| fmt_ts_target_name(br, current_state, decl_map))
        .collect();
    let emit_pubs: Vec<String> = t
        .targets
        .iter()
        .filter_map(|b| match b {
            TargetBranch::Stay {
                emit_pub: Some((f, args)),
                ..
            } => Some(format!("{{ target: 'stay', fact: '{f}', args: {:?} }}", args)),
            TargetBranch::State {
                path,
                emit_pub: Some((f, args)),
                ..
            } => {
                let resolved = resolve_target_in_machine(current_state, path, decl_map)
                    .unwrap_or_else(|| path.join("."));
                Some(format!("{{ target: '{resolved}', fact: '{f}', args: {:?} }}", args))
            }
            _ => None,
        })
        .collect();
    let auto_str = match compute_auto_bind(current_state, &t.events, &t.targets, flat, idx_map, decl_map, ctx, ctx_map) {
        Some((tgt, args)) => format!(", autoBind: {{ target: '{tgt}', args: {args:?} }}"),
        None => String::new(),
    };
    let set_str = if t.targets.is_empty() {
        emit_ts_set_assigns(&t.set, current_state, m, flat, idx_map)
    } else {
        emit_ts_set_field_for_targets(&t.targets, current_state, m, flat, idx_map, decl_map)
    };
    let guard_str = match &t.when {
        None => String::new(),
        Some(CommandGuard { view, field: None, .. }) => format!(", guard: {{ view: '{view}' }}"),
        Some(CommandGuard { view, field: Some(f), .. }) => {
            format!(", guard: {{ view: '{view}', field: '{f}' }}")
        }
    };
    out.push_str(&format!(
        "{indent}{{ events: [{}], targets: [{}], emitPubs: [{}]{auto_str}{set_str}{guard_str} }},\n",
        evs.join(", "),
        tgts.join(", "),
        emit_pubs.join(", ")
    ));
}

fn fmt_ts_target_name(
    br: &TargetBranch,
    current_state: Option<&str>,
    decl_map: &BTreeMap<String, &StateDecl>,
) -> String {
    match br {
        TargetBranch::Stay { .. } => "'stay'".into(),
        TargetBranch::State { path, .. } => {
            let resolved =
                resolve_target_in_machine(current_state, path, decl_map).unwrap_or_else(|| path.join("."));
            format!("'{resolved}'")
        }
    }
}

fn is_finite_string_key(ty: &TypeRef) -> bool {
    match ty {
        TypeRef::StringLit(_) => true,
        TypeRef::Union(parts) => {
            !parts.is_empty() && parts.iter().all(|p| matches!(p, TypeRef::StringLit(_)))
        }
        _ => false,
    }
}

fn ts_type(ty: &TypeRef) -> String {
    match ty {
        TypeRef::Primitive(p) => match p.as_str() {
            "string" => "string".into(),
            "bool" => "boolean".into(),
            "i64" | "u64" | "f64" => "number".into(),
            "bytes" => "Uint8Array".into(),
            other => other.into(),
        },
        TypeRef::StringLit(s) => ts_single_quoted(s),
        TypeRef::Named { qualifier: None, name } => name.clone(),
        TypeRef::Named {
            qualifier: Some(q),
            name,
        } => format!("{q}_{name}"),
        TypeRef::Optional(inner) => format!("({} | null)", ts_type(inner)),
        TypeRef::List(inner) => format!("ReadonlyArray<{}>", ts_type(inner)),
        TypeRef::Map(k, v) => {
            if is_finite_string_key(k) {
                format!("Readonly<Partial<Record<{}, {}>>>", ts_type(k), ts_type(v))
            } else {
                format!("Readonly<Record<{}, {}>>", ts_type(k), ts_type(v))
            }
        }
        TypeRef::Union(parts) => parts.iter().map(ts_type).collect::<Vec<_>>().join(" | "),
    }
}

fn ts_payload_obj(fields: &[Field]) -> String {
    if fields.is_empty() {
        "Record<string, never>".into()
    } else {
        let fs: Vec<String> = fields
            .iter()
            .map(|f| format!("readonly {}: {}", f.name, ts_type(&f.ty)))
            .collect();
        format!("{{ {} }}", fs.join("; "))
    }
}

fn ts_single_quoted(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

fn ts_default_for_field(ty: &TypeRef, def: &Option<Literal>) -> String {
    match def {
        Some(l) => ts_literal(l),
        None => match ty {
            TypeRef::Map(_, _) => "{}".into(),
            _ => "undefined".into(),
        },
    }
}

fn ts_literal(lit: &Literal) -> String {
    match lit {
        Literal::String(s) => format!("{s:?}"),
        Literal::Int(n) => n.to_string(),
        Literal::Float(f) => format!("{f}"),
        Literal::Bool(b) => b.to_string(),
        Literal::Null => "null".into(),
        Literal::EmptyList => "[]".into(),
        Literal::EmptyMap => "{}".into(),
        Literal::EnumUnit { variant, .. } => format!("{{ kind: '{variant}' }}"),
        Literal::StructInit { fields, .. } => {
            if fields.is_empty() {
                "{}".into()
            } else {
                let fs: Vec<String> = fields
                    .iter()
                    .map(|(k, v)| format!("{k}: {}", ts_literal(v)))
                    .collect();
                format!("{{ {} }}", fs.join(", "))
            }
        }
    }
}

fn path_to_pascal(path: &str) -> String {
    path.split('.').map(to_pascal).collect()
}

fn to_pascal(s: &str) -> String {
    s.split(|c: char| c == '_' || c == '-')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let mut ch = p.chars();
            match ch.next() {
                None => String::new(),
                Some(first) => first.to_uppercase().collect::<String>() + ch.as_str(),
            }
        })
        .collect()
}

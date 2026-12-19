use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::ast::*;

#[derive(Debug, Clone)]
pub struct Diagnostic {
    pub context: String,
    pub span: Span,
    pub message: String,
}

impl std::fmt::Display for Diagnostic {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] {}:{}: {}", self.context, self.span.line, self.span.col, self.message)
    }
}

pub fn check_all(workspace: Option<&Workspace>, shared_types: &[TypesFile], contexts: &[Context]) -> Vec<Diagnostic> {
    let mut diags = Vec::new();
    let mut ctx_map: BTreeMap<&str, &Context> = BTreeMap::new();

    // 0. Collect and validate workspace-shared types (`types.machine`)
    let mut shared_type_names: BTreeSet<&str> = BTreeSet::new();
    let mut shared_structs: BTreeMap<&str, &Vec<Field>> = BTreeMap::new();
    let mut shared_enums: BTreeMap<&str, &Vec<EnumVariant>> = BTreeMap::new();
    for tf in shared_types {
        for td in &tf.types {
            match td {
                TypeDecl::Struct { name, fields, span } => {
                    if is_reserved_builtin_type(name) {
                        diags.push(Diagnostic {
                            context: format!("types:{}", tf.name),
                            span: *span,
                            message: format!("cannot declare type '{name}': reserved built-in type name"),
                        });
                    }
                    if !shared_type_names.insert(name.as_str()) {
                        diags.push(Diagnostic {
                            context: format!("types:{}", tf.name),
                            span: *span,
                            message: format!("duplicate shared type '{name}'"),
                        });
                    }
                    shared_structs.insert(name.as_str(), fields);
                }
                TypeDecl::Enum { name, variants, span } => {
                    if is_reserved_builtin_type(name) {
                        diags.push(Diagnostic {
                            context: format!("types:{}", tf.name),
                            span: *span,
                            message: format!("cannot declare type '{name}': reserved built-in type name"),
                        });
                    }
                    if !shared_type_names.insert(name.as_str()) {
                        diags.push(Diagnostic {
                            context: format!("types:{}", tf.name),
                            span: *span,
                            message: format!("duplicate shared type '{name}'"),
                        });
                    }
                    shared_enums.insert(name.as_str(), variants);
                }
                TypeDecl::ValueImport { name, from, span } => {
                    if is_reserved_builtin_type(name) {
                        diags.push(Diagnostic {
                            context: format!("types:{}", tf.name),
                            span: *span,
                            message: format!("cannot declare type '{name}': reserved built-in type name"),
                        });
                    }
                    if !shared_type_names.insert(name.as_str()) {
                        diags.push(Diagnostic {
                            context: format!("types:{}", tf.name),
                            span: *span,
                            message: format!("duplicate shared type '{name}'"),
                        });
                    }
                    check_value_import_specifier(&format!("types:{}", tf.name), name, from, *span, &mut diags);
                }
            }
        }
    }
    for tf in shared_types {
        let dummy_ctx = Context {
            name: format!("types:{}", tf.name),
            span: tf.span,
            layer: String::new(),
            allow: Vec::new(),
            reaches: Vec::new(),
            kernels: Vec::new(),
            types: Vec::new(),
            in_facts: Vec::new(),
            commands: Vec::new(),
            pub_facts: Vec::new(),
            machines: Vec::new(),
            views: Vec::new(),
            effects: Vec::new(),
            resources: Vec::new(),
        };
        for td in &tf.types {
            match td {
                TypeDecl::Struct { fields, .. } => {
                    for f in fields {
                        check_type_ref(&dummy_ctx, &f.ty, f.span, &shared_type_names, &mut diags);
                        if let Some(def) = &f.default {
                            check_field_default(&dummy_ctx, &f.name, &f.ty, def, f.span, &shared_structs, &shared_enums, &mut diags);
                        }
                    }
                }
                TypeDecl::Enum { variants, .. } => {
                    for v in variants {
                        for f in &v.fields {
                            check_type_ref(&dummy_ctx, &f.ty, f.span, &shared_type_names, &mut diags);
                        }
                    }
                }
                TypeDecl::ValueImport { .. } => {}
            }
        }
    }

    for c in contexts {
        if ctx_map.insert(c.name.as_str(), c).is_some() {
            diags.push(Diagnostic {
                context: c.name.clone(),
                span: c.span,
                message: format!("duplicate context '{}'", c.name),
            });
        }
    }

    // 1. Workspace layer validation & cross-context DAG
    if let Some(ws) = workspace {
        let mut layer_idx: BTreeMap<&str, usize> = BTreeMap::new();
        for (i, l) in ws.layers.iter().enumerate() {
            if layer_idx.insert(l.as_str(), i).is_some() {
                diags.push(Diagnostic {
                    context: "workspace".to_string(),
                    span: ws.span,
                    message: format!("duplicate workspace layer '{l}'"),
                });
            }
        }
        let mut allow_edges: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
        for c in contexts {
            let Some(&my_idx) = layer_idx.get(c.layer.as_str()) else {
                diags.push(Diagnostic {
                    context: c.name.clone(),
                    span: c.span,
                    message: format!("unknown layer '{}' (declared layers: {:?})", c.layer, ws.layers),
                });
                continue;
            };
            for dep in &c.allow {
                if dep == &c.name {
                    diags.push(Diagnostic {
                        context: c.name.clone(),
                        span: c.span,
                        message: format!("context '{}' cannot `allow` itself", c.name),
                    });
                    continue;
                }
                allow_edges
                    .entry(dep.as_str())
                    .or_default()
                    .insert(c.name.as_str());
                match ctx_map.get(dep.as_str()) {
                    None => diags.push(Diagnostic {
                        context: c.name.clone(),
                        span: c.span,
                        message: format!("allowed context '{dep}' is not declared"),
                    }),
                    Some(target_ctx) => {
                        if let Some(&dep_idx) = layer_idx.get(target_ctx.layer.as_str()) {
                            if dep_idx > my_idx {
                                diags.push(Diagnostic {
                                    context: c.name.clone(),
                                    span: c.span,
                                    message: format!(
                                        "upward layer dependency: '{}' (layer '{}') cannot allow '{}' (layer '{}')",
                                        c.name, c.layer, target_ctx.name, target_ctx.layer
                                    ),
                                });
                            }
                        }
                    }
                }
            }
        }
        if let Some(cycle) = find_cycle(&allow_edges) {
            diags.push(Diagnostic {
                context: cycle[0].to_string(),
                span: ws.span,
                message: format!("cyclic context `allow` graph: {}", cycle.join(" -> ")),
            });
        }
    }

    // Cross-context causal cycle detection (A subscribes to B/f -> edge B -> A; cycle = error)
    let mut causal_edges: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for c in contexts {
        for m in &c.machines {
            for t in &m.root_transitions {
                collect_cross_deps(c, &t.events, &mut causal_edges);
            }
            for s in &m.states {
                collect_state_cross_deps(c, s, &mut causal_edges);
            }
        }
        for eff in &c.effects {
            for tr in &eff.triggers {
                if let TriggerAtom::Event(ev) = tr {
                    collect_cross_deps(c, std::slice::from_ref(ev), &mut causal_edges);
                }
            }
        }
        for v in &c.views {
            for rp in &v.reads {
                if let Some(target_ctx) = &rp.context {
                    causal_edges
                        .entry(target_ctx.as_str())
                        .or_default()
                        .insert(c.name.as_str());
                }
            }
        }
    }
    if let Some(cycle) = find_cycle(&causal_edges) {
        diags.push(Diagnostic {
            context: cycle[0].to_string(),
            span: Span { line: 1, col: 1 },
            message: format!("accidental cross-context causal cycle: {}", cycle.join(" -> ")),
        });
    }

    // 2. Per-context deep checks
    for c in contexts {
        check_context(c, &ctx_map, &shared_type_names, &shared_structs, &shared_enums, &mut diags);
    }

    diags
}

fn collect_cross_deps<'a>(
    consumer: &'a Context,
    events: &'a [EventRef],
    edges: &mut BTreeMap<&'a str, BTreeSet<&'a str>>,
) {
    for ev in events {
        if let EventRef::CrossContext { context, .. } = ev {
            edges.entry(context.as_str()).or_default().insert(consumer.name.as_str());
        }
    }
}

fn collect_state_cross_deps<'a>(
    consumer: &'a Context,
    state: &'a StateDecl,
    edges: &mut BTreeMap<&'a str, BTreeSet<&'a str>>,
) {
    for t in &state.transitions {
        collect_cross_deps(consumer, &t.events, edges);
    }
    for ch in &state.children {
        collect_state_cross_deps(consumer, ch, edges);
    }
}

fn find_cycle<'a>(graph: &BTreeMap<&'a str, BTreeSet<&'a str>>) -> Option<Vec<&'a str>> {
    let mut state: BTreeMap<&'a str, u8> = BTreeMap::new(); // 0=unvisited, 1=visiting, 2=done
    let mut stack: Vec<&'a str> = Vec::new();

    fn dfs<'a>(
        u: &'a str,
        graph: &BTreeMap<&'a str, BTreeSet<&'a str>>,
        state: &mut BTreeMap<&'a str, u8>,
        stack: &mut Vec<&'a str>,
    ) -> Option<Vec<&'a str>> {
        state.insert(u, 1);
        stack.push(u);
        if let Some(neighbors) = graph.get(u) {
            for &v in neighbors {
                match state.get(v).copied().unwrap_or(0) {
                    1 => {
                        let pos = stack.iter().position(|&x| x == v).unwrap_or(0);
                        let mut cyc = stack[pos..].to_vec();
                        cyc.push(v);
                        return Some(cyc);
                    }
                    0 => {
                        if let Some(c) = dfs(v, graph, state, stack) {
                            return Some(c);
                        }
                    }
                    _ => {}
                }
            }
        }
        stack.pop();
        state.insert(u, 2);
        None
    }

    for &node in graph.keys() {
        if state.get(node).copied().unwrap_or(0) == 0 {
            if let Some(c) = dfs(node, graph, &mut state, &mut stack) {
                return Some(c);
            }
        }
    }
    None
}

fn check_context(
    c: &Context,
    ctx_map: &BTreeMap<&str, &Context>,
    shared_type_names: &BTreeSet<&str>,
    shared_structs: &BTreeMap<&str, &Vec<Field>>,
    shared_enums: &BTreeMap<&str, &Vec<EnumVariant>>,
    diags: &mut Vec<Diagnostic>,
) {
    let reaches_set: BTreeSet<&str> = c.reaches.iter().map(|s| s.as_str()).collect();
    let mut seen_kernels: BTreeSet<&str> = BTreeSet::new();
    for k in &c.kernels {
        if !seen_kernels.insert(k.as_str()) {
            diags.push(err(c, c.span, format!("duplicate kernel '{k}' in context '{}'", c.name)));
        }
    }
    let allow_set: BTreeSet<&str> = c.allow.iter().map(|s| s.as_str()).collect();

    // Symbol tables for this context (workspace-shared types + context-local types)
    let mut structs: BTreeMap<&str, &Vec<Field>> = shared_structs.clone();
    let mut enums: BTreeMap<&str, &Vec<EnumVariant>> = shared_enums.clone();
    let mut declared_types: BTreeSet<&str> = shared_type_names.clone();
    for td in &c.types {
        match td {
            TypeDecl::Struct { name, fields, span } => {
                if is_reserved_builtin_type(name) {
                    diags.push(err(c, *span, format!("cannot declare type '{name}': reserved built-in type name")));
                }
                if !declared_types.insert(name.as_str()) {
                    diags.push(err(c, *span, format!("duplicate type '{name}'")));
                }
                structs.insert(name.as_str(), fields);
            }
            TypeDecl::Enum { name, variants, span } => {
                if is_reserved_builtin_type(name) {
                    diags.push(err(c, *span, format!("cannot declare type '{name}': reserved built-in type name")));
                }
                if !declared_types.insert(name.as_str()) {
                    diags.push(err(c, *span, format!("duplicate type '{name}'")));
                }
                enums.insert(name.as_str(), variants);
            }
            TypeDecl::ValueImport { name, from, span } => {
                if is_reserved_builtin_type(name) {
                    diags.push(err(c, *span, format!("cannot declare type '{name}': reserved built-in type name")));
                }
                if !declared_types.insert(name.as_str()) {
                    diags.push(err(c, *span, format!("duplicate type '{name}'")));
                }
                check_value_import_specifier(&c.name, name, from, *span, diags);
            }
        }
    }

    let mut in_facts: BTreeSet<&str> = BTreeSet::new();
    for f in &c.in_facts {
        if !in_facts.insert(f.name.as_str()) {
            diags.push(err(c, f.span, format!("duplicate in fact '{}'", f.name)));
        }
        for fld in &f.fields {
            check_reserved_event_field(c, &f.name, fld, diags);
            check_type_ref(c, &fld.ty, fld.span, &declared_types, diags);
        }
    }

    let mut command_names: BTreeSet<&str> = BTreeSet::new();
    for cmd in &c.commands {
        if in_facts.contains(cmd.name.as_str()) {
            diags.push(err(
                c,
                cmd.span,
                format!("command '{}' collides with in fact of the same name", cmd.name),
            ));
        }
        if !command_names.insert(cmd.name.as_str()) {
            diags.push(err(c, cmd.span, format!("duplicate command '{}'", cmd.name)));
        }
        for fld in &cmd.fields {
            check_reserved_event_field(c, &cmd.name, fld, diags);
            check_type_ref(c, &fld.ty, fld.span, &declared_types, diags);
        }
    }

    if c.is_stateless() {
        if c.views.is_empty() && c.commands.is_empty() && c.in_facts.is_empty() {
            diags.push(err(
                c,
                c.span,
                format!(
                    "context '{}' declares no `machine` blocks and no `view` or `command` declarations",
                    c.name
                ),
            ));
        }
        for f in &c.in_facts {
            diags.push(err(
                c,
                f.span,
                format!(
                    "stateless context '{}' cannot declare `in {}` (use `command {}` for stateless command handlers, or add a `machine` block)",
                    c.name, f.name, f.name
                ),
            ));
        }
        if !c.reaches.is_empty() {
            diags.push(err(
                c,
                c.span,
                format!(
                    "stateless context '{}' cannot declare `reaches` (add a `machine` block for I/O effects or resources)",
                    c.name
                ),
            ));
        }
        for eff in &c.effects {
            diags.push(err(
                c,
                eff.span,
                format!(
                    "stateless context '{}' cannot declare effect '{}' (add a `machine` block for async effects/concurrency)",
                    c.name, eff.name
                ),
            ));
        }
        for res in &c.resources {
            diags.push(err(
                c,
                res.span,
                format!(
                    "stateless context '{}' cannot declare resource '{}' (add a `machine` block for stateful resources)",
                    c.name, res.name
                ),
            ));
        }
        for pf in &c.pub_facts {
            diags.push(err(
                c,
                pf.span,
                format!(
                    "stateless context '{}' cannot declare `pub fact {}` (add a `machine` block to emit pub facts)",
                    c.name, pf.name
                ),
            ));
        }
    }

    let mut pub_facts: BTreeMap<&str, &FactDecl> = BTreeMap::new();
    for f in &c.pub_facts {
        if pub_facts.insert(f.name.as_str(), f).is_some() {
            diags.push(err(c, f.span, format!("duplicate pub fact '{}'", f.name)));
        }
        for fld in &f.fields {
            check_reserved_event_field(c, &f.name, fld, diags);
            check_type_ref(c, &fld.ty, fld.span, &declared_types, diags);
        }
    }

    for td in &c.types {
        match td {
            TypeDecl::Struct { fields, .. } => {
                for f in fields {
                    check_type_ref(c, &f.ty, f.span, &declared_types, diags);
                    if let Some(def) = &f.default {
                        check_field_default(c, &f.name, &f.ty, def, f.span, &structs, &enums, diags);
                    }
                }
            }
            TypeDecl::Enum { variants, .. } => {
                for v in variants {
                    for f in &v.fields {
                        check_type_ref(c, &f.ty, f.span, &declared_types, diags);
                    }
                }
            }
            TypeDecl::ValueImport { .. } => {}
        }
    }

    // Collect all valid state paths per machine in this context (allows orthogonal machines to share state names like `idle`)
    let mut machine_states: BTreeMap<&str, BTreeMap<String, &StateDecl>> = BTreeMap::new();
    let mut machine_names: BTreeSet<&str> = BTreeSet::new();

    for m in &c.machines {
        if !machine_names.insert(m.name.as_str()) {
            diags.push(err(c, m.span, format!("duplicate machine '{}'", m.name)));
        }
        if let Some((kname, kty)) = &m.each_key {
            let valid_key = matches!(kty, TypeRef::Primitive(p) if matches!(p.as_str(), "string" | "u64" | "i64"));
            if !valid_key {
                diags.push(err(
                    c,
                    m.span,
                    format!("keyed machine '{}' each key '{kname}' must be string, u64, or i64", m.name),
                ));
            }
        }
        for f in &m.data {
            check_type_ref(c, &f.ty, f.span, &declared_types, diags);
            if let Some(def) = &f.default {
                check_field_default(c, &f.name, &f.ty, def, f.span, &structs, &enums, diags);
            }
        }
        let mut st_map: BTreeMap<String, &StateDecl> = BTreeMap::new();
        let mut st_parent: BTreeMap<String, Option<String>> = BTreeMap::new();
        for s in &m.states {
            index_state(c, s, None, &mut st_map, &mut st_parent, &declared_types, &structs, &enums, diags);
        }
        machine_states.insert(m.name.as_str(), st_map);
    }

    // Collect effects & resources metadata
    let mut effect_map: BTreeMap<&str, &EffectDecl> = BTreeMap::new();
    let mut effect_scope: BTreeMap<&str, (String, String)> = BTreeMap::new(); // effName -> (machineName, statePath)
    let mut resource_map: BTreeMap<&str, &ResourceDecl> = BTreeMap::new();
    let mut resource_scope: BTreeMap<&str, (String, String)> = BTreeMap::new(); // resName -> (machineName, statePath)

    // Expected local events that must be handled somewhere (zero dead wires!).
    // Skip for stateless contexts so invalid `in`/`effect`/`resource` items don't cascade secondary orphan errors.
    let mut required_events: BTreeMap<EventRef, Span> = BTreeMap::new();
    if !c.is_stateless() {
        for f in &c.in_facts {
            required_events.insert(EventRef::Local(f.name.clone()), f.span);
        }
    }

    for eff in &c.effects {
        if effect_map.insert(eff.name.as_str(), eff).is_some() {
            diags.push(err(c, eff.span, format!("duplicate effect '{}'", eff.name)));
        }
        for u in &eff.uses {
            if !reaches_set.contains(u.as_str()) {
                diags.push(err(c, eff.span, format!("effect '{}' uses undeclared capability '{u}' (add to context reaches)", eff.name)));
            }
        }
        if let Some(path) = &eff.in_state {
            match resolve_scoped_state(path, &machine_states) {
                Ok((mname, sp)) => {
                    effect_scope.insert(eff.name.as_str(), (mname.to_string(), sp));
                }
                Err(msg) => {
                    diags.push(err(c, eff.span, format!("effect '{}' in: {msg}", eff.name)));
                }
            }
        }
        for f in &eff.ok_fields {
            check_reserved_event_field(c, &format!("{}.ok", eff.name), f, diags);
            check_type_ref(c, &f.ty, f.span, &declared_types, diags);
        }
        for f in &eff.fail_fields {
            check_reserved_event_field(c, &format!("{}.fail", eff.name), f, diags);
            check_type_ref(c, &f.ty, f.span, &declared_types, diags);
        }
        for em in &eff.emits {
            if em.name == "ok" || em.name == "fail" {
                diags.push(err(
                    c,
                    em.span,
                    format!("effect '{}' cannot declare custom emit '{}' (reserved for built-in effect outcome)", eff.name, em.name),
                ));
            }
            for f in &em.fields {
                check_reserved_event_field(c, &format!("{}.{}", eff.name, em.name), f, diags);
                check_type_ref(c, &f.ty, f.span, &declared_types, diags);
            }
            if !c.is_stateless() {
                required_events.insert(
                    EventRef::Member { owner: eff.name.clone(), variant: em.name.clone() },
                    em.span,
                );
            }
        }
        if !c.is_stateless() {
            required_events.insert(EventRef::Member { owner: eff.name.clone(), variant: "ok".into() }, eff.span);
            required_events.insert(EventRef::Member { owner: eff.name.clone(), variant: "fail".into() }, eff.span);
        }
    }

    // Views
    let mut view_map: BTreeMap<&str, &ViewDecl> = BTreeMap::new();
    for v in &c.views {
        if view_map.insert(v.name.as_str(), v).is_some() {
            diags.push(err(c, v.span, format!("duplicate view '{}'", v.name)));
        }
        for p in &v.params {
            check_type_ref(c, &p.ty, p.span, &declared_types, diags);
            if let Some(def) = &p.default {
                check_field_default(c, &p.name, &p.ty, def, p.span, &structs, &enums, diags);
            }
        }
        check_type_ref(c, &v.ret_ty, v.span, &declared_types, diags);
        for rp in &v.reads {
            if let Some(target_ctx_name) = &rp.context {
                if !allow_set.contains(target_ctx_name.as_str()) {
                    diags.push(err(
                        c,
                        rp.span,
                        format!(
                            "view '{}' reads '{target_ctx_name}/{}' without declaring `allow: [{target_ctx_name}]`",
                            v.name, rp.machine
                        ),
                    ));
                }
                if !rp.state_path.is_empty() {
                    diags.push(err(
                        c,
                        rp.span,
                        format!("view '{}' cannot read substate path on cross-context view '{target_ctx_name}/{}'", v.name, rp.machine),
                    ));
                }
                if let Some(target_ctx) = ctx_map.get(target_ctx_name.as_str()) {
                    match target_ctx.views.iter().find(|tv| tv.name == rp.machine) {
                        None => diags.push(err(
                            c,
                            rp.span,
                            format!("view '{}' reads unknown view '{target_ctx_name}/{}'", v.name, rp.machine),
                        )),
                        Some(tv) if !tv.is_pub => diags.push(err(
                            c,
                            rp.span,
                            format!("view '{}' cannot read private view '{target_ctx_name}/{}' (mark it `pub view`)", v.name, rp.machine),
                        )),
                        Some(_) => {}
                    }
                } else if !ctx_map.is_empty() {
                    diags.push(err(
                        c,
                        rp.span,
                        format!("view '{}' reads unknown context '{target_ctx_name}'", v.name),
                    ));
                }
            } else if !machine_names.contains(rp.machine.as_str()) {
                diags.push(err(c, rp.span, format!("view '{}' reads unknown machine '{}'", v.name, rp.machine)));
            } else if !rp.state_path.is_empty() {
                let sp = rp.state_path.join(".");
                if !machine_states.get(rp.machine.as_str()).is_some_and(|m| m.contains_key(&sp)) {
                    diags.push(err(c, rp.span, format!("view '{}' reads unknown state '{}.{}'", v.name, rp.machine, sp)));
                }
            }
        }
    }

    // Check declarative `when <view>[.<boolField>]` guards on commands and machine transitions
    let check_view_guard = |owner: &str, guard: &CommandGuard, diags: &mut Vec<Diagnostic>| {
        let Some(vdecl) = view_map.get(guard.view.as_str()) else {
            diags.push(err(
                c,
                guard.span,
                format!(
                    "{owner} guard `when {}` references unknown view '{}'",
                    guard.display(),
                    guard.view
                ),
            ));
            return;
        };
        if !vdecl.params.is_empty() {
            diags.push(err(
                c,
                guard.span,
                format!(
                    "{owner} guard `when {}` cannot reference parameterized view '{}'",
                    guard.display(),
                    guard.view
                ),
            ));
            return;
        }
        match &guard.field {
            None => {
                if !matches!(&vdecl.ret_ty, TypeRef::Primitive(p) if p == "bool") {
                    diags.push(err(
                        c,
                        guard.span,
                        format!(
                            "{owner} guard `when {}` requires view '{}' to return `bool`",
                            guard.display(),
                            guard.view
                        ),
                    ));
                }
            }
            Some(field_name) => match &vdecl.ret_ty {
                TypeRef::Named { qualifier: None, name: struct_name } => match structs.get(struct_name.as_str()) {
                    Some(sfields) => match sfields.iter().find(|f| &f.name == field_name) {
                        None => diags.push(err(
                            c,
                            guard.span,
                            format!(
                                "{owner} guard `when {}` references unknown field '{field_name}' on struct '{struct_name}'",
                                guard.display()
                            ),
                        )),
                        Some(fld) if !matches!(&fld.ty, TypeRef::Primitive(p) if p == "bool") => {
                            diags.push(err(
                                c,
                                guard.span,
                                format!(
                                    "{owner} guard `when {}` requires field '{struct_name}.{field_name}' to have type `bool`",
                                    guard.display()
                                ),
                            ));
                        }
                        Some(_) => {}
                    },
                    None => diags.push(err(
                        c,
                        guard.span,
                        format!(
                            "{owner} guard `when {}` requires view '{}' to return a declared struct (or use a private `view canX: bool`)",
                            guard.display(),
                            guard.view
                        ),
                    )),
                },
                _ => diags.push(err(
                    c,
                    guard.span,
                    format!(
                        "{owner} guard `when {}` requires view '{}' to return a declared struct (or use a private `view canX: bool`)",
                        guard.display(),
                        guard.view
                    ),
                )),
            },
        }
    };

    for cmd in &c.commands {
        if let Some(guard) = &cmd.when {
            check_view_guard(&format!("command '{}'", cmd.name), guard, diags);
        }
    }

    fn walk_transition_guards<'a>(
        machine_name: &str,
        prefix: &str,
        states: &'a [StateDecl],
        out: &mut Vec<(String, &'a CommandGuard)>,
    ) {
        for st in states {
            let full = if prefix.is_empty() { st.name.clone() } else { format!("{prefix}.{}", st.name) };
            for t in &st.transitions {
                if let Some(g) = &t.when {
                    let evs: Vec<String> = t.events.iter().map(EventRef::display).collect();
                    out.push((
                        format!("transition 'on {}' in '{machine_name}.{full}'", evs.join(" | ")),
                        g,
                    ));
                }
            }
            walk_transition_guards(machine_name, &full, &st.children, out);
        }
    }

    for m in &c.machines {
        let mut tguards: Vec<(String, &CommandGuard)> = Vec::new();
        for t in &m.root_transitions {
            if let Some(g) = &t.when {
                let evs: Vec<String> = t.events.iter().map(EventRef::display).collect();
                tguards.push((format!("transition 'on {}' in '{}.root'", evs.join(" | "), m.name), g));
            }
        }
        walk_transition_guards(&m.name, "", &m.states, &mut tguards);
        for (owner, guard) in tguards {
            check_view_guard(&owner, guard, diags);
        }
    }

    for res in &c.resources {
        if effect_map.contains_key(res.name.as_str()) {
            diags.push(err(
                c,
                res.span,
                format!("resource '{}' collides with effect of the same name", res.name),
            ));
        }
        if resource_map.insert(res.name.as_str(), res).is_some() {
            diags.push(err(c, res.span, format!("duplicate resource '{}'", res.name)));
        }
        for u in &res.uses {
            if !reaches_set.contains(u.as_str()) {
                diags.push(err(c, res.span, format!("resource '{}' uses undeclared capability '{u}'", res.name)));
            }
        }
        if let Some(path) = &res.in_state {
            match resolve_scoped_state(path, &machine_states) {
                Ok((mname, sp)) => {
                    resource_scope.insert(res.name.as_str(), (mname.to_string(), sp));
                }
                Err(msg) => {
                    diags.push(err(c, res.span, format!("resource '{}' in: {msg}", res.name)));
                }
            }
        }
        // Static rule 5: `each: view.X` must return K[] where K is string/u64/i64 or struct with `id: string`
        if let Some(vname) = &res.each_view {
            match view_map.get(vname.as_str()) {
                None => diags.push(err(c, res.span, format!("resource '{}' references unknown view 'view.{vname}'", res.name))),
                Some(vdecl) => {
                    if !is_valid_resource_key_list(&vdecl.ret_ty, &structs) {
                        diags.push(err(
                            c,
                            res.span,
                            format!(
                                "resource '{}' each: view.{vname} must return string[]/u64[] or Struct[] with an `id: string` field",
                                res.name
                            ),
                        ));
                    }
                }
            }
        }
        for em in &res.emits {
            for f in &em.fields {
                check_reserved_event_field(c, &format!("{}.{}", res.name, em.name), f, diags);
                check_type_ref(c, &f.ty, f.span, &declared_types, diags);
            }
            if !c.is_stateless() {
                required_events.insert(
                    EventRef::Member { owner: res.name.clone(), variant: em.name.clone() },
                    em.span,
                );
            }
        }
    }

    // Track handled events & emitted pub facts
    let mut handled_events: BTreeSet<EventRef> = BTreeSet::new();
    let mut emitted_pubs: BTreeSet<String> = BTreeSet::new();

    // Check effect triggers & deadlines
    for eff in &c.effects {
        if let Some(ms) = eff.deadline_ms {
            if ms == 0 {
                diags.push(err(
                    c,
                    eff.span,
                    format!("effect '{}' deadline must be greater than 0ms", eff.name),
                ));
            }
            let valid_fail_sig = match eff.fail_fields.as_slice() {
                [] => true,
                [only] => matches!(&only.ty, TypeRef::Primitive(p) if p == "string"),
                _ => false,
            };
            if !valid_fail_sig {
                diags.push(err(
                    c,
                    eff.span,
                    format!(
                        "effect '{}' with deadline must declare either empty `fail` or a single string `fail(reason: string)`",
                        eff.name
                    ),
                ));
            }
        }
        for tr in &eff.triggers {
            match tr {
                TriggerAtom::Enter(sp) => {
                    match resolve_scoped_state(sp, &machine_states) {
                        Ok((trig_m, trig_s)) => {
                            if let Some((in_m, in_s)) = effect_scope.get(eff.name.as_str()) {
                                if trig_m != in_m.as_str() || !is_within_scope(&trig_s, in_s) {
                                    diags.push(err(
                                        c,
                                        eff.span,
                                        format!(
                                            "effect '{}' triggers on enter '{trig_m}.{trig_s}' outside its declared scope `in: {in_m}.{in_s}`",
                                            eff.name
                                        ),
                                    ));
                                }
                            }
                        }
                        Err(msg) => {
                            diags.push(err(c, eff.span, format!("effect '{}' triggers on 'enter': {msg}", eff.name)));
                        }
                    }
                }
                TriggerAtom::Event(ev) => {
                    check_event_ref(c, ev, eff.span, &in_facts, &command_names, &effect_map, &resource_map, &allow_set, ctx_map, diags);
                    handled_events.insert(ev.clone());
                }
            }
        }
    }

    // Check each machine: initial constructibility, reachability, scope confinement, duplicate handlers
    for m in &c.machines {
        let Some(state_paths) = machine_states.get(m.name.as_str()) else {
            continue;
        };
        if let Some(init) = &m.initial_state {
            if let Some(st) = state_paths.get(init) {
                for fld in &st.fields {
                    if fld.default.is_none() {
                        diags.push(err(
                            c,
                            fld.span,
                            format!(
                                "initial state '{}' has required parameter '{}' with no default value",
                                st.name, fld.name
                            ),
                        ));
                    }
                }
            } else {
                diags.push(err(c, m.span, format!("machine '{}' initial state '{init}' does not exist", m.name)));
            }
        }

        // Check root transitions
        let mut root_seen = BTreeSet::new();
        for t in &m.root_transitions {
            check_transition(
                c,
                &m.name,
                None,
                t,
                &mut root_seen,
                state_paths,
                &in_facts,
                &command_names,
                &pub_facts,
                &effect_map,
                &effect_scope,
                &resource_map,
                &resource_scope,
                &allow_set,
                ctx_map,
                &mut handled_events,
                &mut emitted_pubs,
                diags,
            );
        }

        // Check states recursively
        for s in &m.states {
            check_state(
                c,
                &m.name,
                s,
                &s.name,
                state_paths,
                &in_facts,
                &command_names,
                &pub_facts,
                &effect_map,
                &effect_scope,
                &resource_map,
                &resource_scope,
                &allow_set,
                ctx_map,
                &mut handled_events,
                &mut emitted_pubs,
                diags,
            );
        }

        // Validate declarative `set { ... }` bindings across transitions & timers
        check_machine_sets(c, m, state_paths, &structs, &enums, ctx_map, diags);

        // Reachability BFS from initial state
        if let Some(init) = &m.initial_state {
            let reachable = compute_reachable(m, init, state_paths);
            for (sp, st) in state_paths {
                if !reachable.contains(sp) {
                    diags.push(err(c, st.span, format!("state '{sp}' is unreachable from initial state '{init}'")));
                }
            }
        }
    }

    // Static rule 3: zero dead wires / orphan events & unemitted pub facts
    for (ev, span) in &required_events {
        if !handled_events.contains(ev) {
            diags.push(err(c, *span, format!("orphan/unhandled event '{}' (zero listeners in any state)", ev.display())));
        }
    }
    if !c.is_stateless() {
        for (pub_name, pub_decl) in &pub_facts {
            if !emitted_pubs.contains(*pub_name) {
                diags.push(err(
                    c,
                    pub_decl.span,
                    format!("dead pub fact '{pub_name}' (declared but never emitted via `emit pub {pub_name}`)"),
                ));
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn index_state<'a>(
    c: &Context,
    st: &'a StateDecl,
    prefix: Option<&str>,
    state_paths: &mut BTreeMap<String, &'a StateDecl>,
    state_parent: &mut BTreeMap<String, Option<String>>,
    declared_types: &BTreeSet<&str>,
    structs: &BTreeMap<&str, &Vec<Field>>,
    enums: &BTreeMap<&str, &Vec<EnumVariant>>,
    diags: &mut Vec<Diagnostic>,
) {
    let full = match prefix {
        Some(p) => format!("{p}.{}", st.name),
        None => st.name.clone(),
    };
    if state_paths.insert(full.clone(), st).is_some() {
        diags.push(err(c, st.span, format!("duplicate state '{full}'")));
    }
    state_parent.insert(full.clone(), prefix.map(|s| s.to_string()));
    for f in &st.fields {
        if f.name == "state" {
            diags.push(err(
                c,
                f.span,
                format!("state '{full}' cannot declare field named 'state' (reserved for state discriminant)"),
            ));
        }
        check_type_ref(c, &f.ty, f.span, declared_types, diags);
        if let Some(def) = &f.default {
            check_field_default(c, &f.name, &f.ty, def, f.span, structs, enums, diags);
        }
    }
    if !st.children.is_empty() {
        match &st.initial_child {
            None => diags.push(err(c, st.span, format!("composite state '{full}' must declare `initial <child>`"))),
            Some(init_child) => {
                if let Some(ch) = st.children.iter().find(|x| &x.name == init_child) {
                    for f in &ch.fields {
                        if f.default.is_none() {
                            diags.push(err(
                                c,
                                f.span,
                                format!("initial child state '{full}.{}' has required parameter '{}' with no default", ch.name, f.name),
                            ));
                        }
                    }
                } else {
                    diags.push(err(c, st.span, format!("composite state '{full}' initial child '{init_child}' not found")));
                }
            }
        }
    }
    for ch in &st.children {
        index_state(c, ch, Some(&full), state_paths, state_parent, declared_types, structs, enums, diags);
    }
}

#[allow(clippy::too_many_arguments)]
fn check_state(
    c: &Context,
    machine_name: &str,
    st: &StateDecl,
    full_path: &str,
    state_paths: &BTreeMap<String, &StateDecl>,
    in_facts: &BTreeSet<&str>,
    command_names: &BTreeSet<&str>,
    pub_facts: &BTreeMap<&str, &FactDecl>,
    effect_map: &BTreeMap<&str, &EffectDecl>,
    effect_scope: &BTreeMap<&str, (String, String)>,
    resource_map: &BTreeMap<&str, &ResourceDecl>,
    resource_scope: &BTreeMap<&str, (String, String)>,
    allow_set: &BTreeSet<&str>,
    ctx_map: &BTreeMap<&str, &Context>,
    handled_events: &mut BTreeSet<EventRef>,
    emitted_pubs: &mut BTreeSet<String>,
    diags: &mut Vec<Diagnostic>,
) {
    for h in st.on_enter.iter().chain(st.on_exit.iter()) {
        if let HookOrEmit::EmitPub { fact, span, .. } = h {
            if !pub_facts.contains_key(fact.as_str()) {
                diags.push(err(c, *span, format!("emit pub references undeclared pub fact '{fact}'")));
            } else {
                emitted_pubs.insert(fact.clone());
            }
        }
    }

    let mut seen_timers = BTreeSet::new();
    for timer in &st.timers {
        let tk = timer.delay.key();
        if !seen_timers.insert(tk.clone()) {
            diags.push(err(c, timer.span, format!("duplicate timer '{tk}' in state '{full_path}'")));
        }
        for br in &timer.targets {
            check_target_branch(c, Some(full_path), br, state_paths, pub_facts, emitted_pubs, diags);
        }
    }

    let mut seen_events = BTreeSet::new();
    for t in &st.transitions {
        check_transition(
            c,
            machine_name,
            Some(full_path),
            t,
            &mut seen_events,
            state_paths,
            in_facts,
            command_names,
            pub_facts,
            effect_map,
            effect_scope,
            resource_map,
            resource_scope,
            allow_set,
            ctx_map,
            handled_events,
            emitted_pubs,
            diags,
        );
    }

    for ch in &st.children {
        let ch_path = format!("{full_path}.{}", ch.name);
        check_state(
            c,
            machine_name,
            ch,
            &ch_path,
            state_paths,
            in_facts,
            command_names,
            pub_facts,
            effect_map,
            effect_scope,
            resource_map,
            resource_scope,
            allow_set,
            ctx_map,
            handled_events,
            emitted_pubs,
            diags,
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn check_transition(
    c: &Context,
    machine_name: &str,
    current_state: Option<&str>,
    t: &Transition,
    seen_events: &mut BTreeSet<EventRef>,
    state_paths: &BTreeMap<String, &StateDecl>,
    in_facts: &BTreeSet<&str>,
    command_names: &BTreeSet<&str>,
    pub_facts: &BTreeMap<&str, &FactDecl>,
    effect_map: &BTreeMap<&str, &EffectDecl>,
    effect_scope: &BTreeMap<&str, (String, String)>,
    resource_map: &BTreeMap<&str, &ResourceDecl>,
    resource_scope: &BTreeMap<&str, (String, String)>,
    allow_set: &BTreeSet<&str>,
    ctx_map: &BTreeMap<&str, &Context>,
    handled_events: &mut BTreeSet<EventRef>,
    emitted_pubs: &mut BTreeSet<String>,
    diags: &mut Vec<Diagnostic>,
) {
    for ev in &t.events {
        if !seen_events.insert(ev.clone()) {
            diags.push(err(
                c,
                t.span,
                format!("duplicate handler for '{}' in {}", ev.display(), current_state.unwrap_or("machine root")),
            ));
        }
        check_event_ref(c, ev, t.span, in_facts, command_names, effect_map, resource_map, allow_set, ctx_map, diags);
        handled_events.insert(ev.clone());

        // Static rule 2: Effect & Resource scope confinement!
        if let EventRef::Member { owner, variant } = ev {
            if let Some(eff) = effect_map.get(owner.as_str()) {
                if let Some((scope_machine, scope_str)) = effect_scope.get(eff.name.as_str()) {
                    let inside_scope = scope_machine == machine_name
                        && current_state.is_some_and(|cs| is_within_scope(cs, scope_str));
                    if !inside_scope {
                        diags.push(err(
                            c,
                            t.span,
                            format!(
                                "scope violation: effect '{}' is scoped `in: {scope_str}`, so '{}' cannot be handled in '{}' (aborted on exit!)",
                                eff.name,
                                ev.display(),
                                current_state.unwrap_or("root")
                            ),
                        ));
                    }
                    // Progress event cannot exit OR self-re-enter its own effect's `in:` scope!
                    let is_progress = variant != "ok" && variant != "fail";
                    if is_progress {
                        for br in &t.targets {
                            if let TargetBranch::State { path, span, .. } = br {
                                let resolved = resolve_target_in_machine(current_state, path, state_paths)
                                    .unwrap_or_else(|| path.join("."));
                                if !is_within_scope(&resolved, scope_str) || resolved == *scope_str {
                                    diags.push(err(
                                        c,
                                        *span,
                                        format!(
                                            "self-cancelling effect: progress event '{}' transitions to '{resolved}', exiting/re-entering effect '{}' scope `in: {scope_str}`!",
                                            ev.display(),
                                            eff.name
                                        ),
                                    ));
                                }
                            }
                        }
                    }
                }
            } else if let Some(res) = resource_map.get(owner.as_str()) {
                if let Some((scope_machine, scope_str)) = resource_scope.get(res.name.as_str()) {
                    let inside_scope = scope_machine == machine_name
                        && current_state.is_some_and(|cs| is_within_scope(cs, scope_str));
                    if !inside_scope {
                        diags.push(err(
                            c,
                            t.span,
                            format!(
                                "scope violation: resource '{}' is scoped `in: {scope_str}`, so '{}' cannot be handled in '{}' (torn down on exit!)",
                                res.name,
                                ev.display(),
                                current_state.unwrap_or("root")
                            ),
                        ));
                    }
                }
            }
        }
    }

    for br in &t.targets {
        check_target_branch(c, current_state, br, state_paths, pub_facts, emitted_pubs, diags);
    }

    // Static rule 4: pointless self-transition on a stateless leaf with no timers, effects, resources, or hooks
    if let (Some(cs), [TargetBranch::State { path, span, emit_pub: None, .. }]) =
        (current_state, t.targets.as_slice())
    {
        if let Some(st) = state_paths.get(cs) {
            let resolved = resolve_target_in_machine(current_state, path, state_paths);
            if resolved.as_deref() == Some(cs)
                && st.children.is_empty()
                && st.fields.is_empty()
                && st.timers.is_empty()
                && st.on_enter.is_empty()
                && st.on_exit.is_empty()
            {
                let has_effect_or_resource = effect_scope
                    .values()
                    .any(|(em, es)| em == machine_name && es == cs)
                    || resource_scope
                        .values()
                        .any(|(rm, rs)| rm == machine_name && rs == cs);
                if !has_effect_or_resource {
                    diags.push(err(
                        c,
                        *span,
                        format!(
                            "pointless self-transition '{cs}' -> '{cs}' on a stateless leaf with no timers, effects, or hooks; use passive 'on {}' instead",
                            t.events.iter().map(|e| e.display()).collect::<Vec<_>>().join(" | ")
                        ),
                    ));
                }
            }
        }
    }
}

fn check_target_branch(
    c: &Context,
    current_state: Option<&str>,
    br: &TargetBranch,
    state_paths: &BTreeMap<String, &StateDecl>,
    pub_facts: &BTreeMap<&str, &FactDecl>,
    emitted_pubs: &mut BTreeSet<String>,
    diags: &mut Vec<Diagnostic>,
) {
    match br {
        TargetBranch::Stay { emit_pub, span, .. } => {
            if let Some((fact, _)) = emit_pub {
                if !pub_facts.contains_key(fact.as_str()) {
                    diags.push(err(c, *span, format!("emit pub references undeclared pub fact '{fact}'")));
                } else {
                    emitted_pubs.insert(fact.clone());
                }
            }
        }
        TargetBranch::State { path, emit_pub, span, .. } => {
            if resolve_target_in_machine(current_state, path, state_paths).is_none() {
                let target = path.join(".");
                diags.push(err(c, *span, format!("transition target state '{target}' does not exist")));
            }
            if let Some((fact, _)) = emit_pub {
                if !pub_facts.contains_key(fact.as_str()) {
                    diags.push(err(c, *span, format!("emit pub references undeclared pub fact '{fact}'")));
                } else {
                    emitted_pubs.insert(fact.clone());
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn check_event_ref(
    c: &Context,
    ev: &EventRef,
    span: Span,
    in_facts: &BTreeSet<&str>,
    command_names: &BTreeSet<&str>,
    effect_map: &BTreeMap<&str, &EffectDecl>,
    resource_map: &BTreeMap<&str, &ResourceDecl>,
    allow_set: &BTreeSet<&str>,
    ctx_map: &BTreeMap<&str, &Context>,
    diags: &mut Vec<Diagnostic>,
) {
    match ev {
        EventRef::Local(name) => {
            if !in_facts.contains(name.as_str()) {
                if command_names.contains(name.as_str()) {
                    diags.push(err(
                        c,
                        span,
                        format!(
                            "event '{name}' is declared as a stateless `command`, not an `in` fact (use `in {name}` to route it into a machine or effect)"
                        ),
                    ));
                } else {
                    diags.push(err(c, span, format!("unknown local in fact '{name}'")));
                }
            }
        }
        EventRef::Member { owner, variant } => {
            if let Some(eff) = effect_map.get(owner.as_str()) {
                let ok = variant == "ok"
                    || variant == "fail"
                    || eff.emits.iter().any(|e| &e.name == variant);
                if !ok {
                    diags.push(err(c, span, format!("effect '{owner}' does not emit '{variant}'")));
                }
            } else if let Some(res) = resource_map.get(owner.as_str()) {
                if !res.emits.iter().any(|e| &e.name == variant) {
                    diags.push(err(c, span, format!("resource '{owner}' does not emit '{variant}'")));
                }
            } else {
                diags.push(err(c, span, format!("unknown effect or resource '{owner}' in '{owner}.{variant}'")));
            }
        }
        EventRef::CrossContext { context, fact } => {
            if !allow_set.contains(context.as_str()) {
                diags.push(err(
                    c,
                    span,
                    format!("context '{}' subscribes to '{context}/{fact}' without declaring `allow: [{context}]`", c.name),
                ));
            }
            if let Some(target) = ctx_map.get(context.as_str()) {
                if !target.pub_facts.iter().any(|f| &f.name == fact) {
                    diags.push(err(c, span, format!("context '{context}' has no pub fact '{fact}'")));
                }
            } else if !ctx_map.is_empty() {
                diags.push(err(c, span, format!("unknown context '{context}' in '{context}/{fact}'")));
            }
        }
    }
}

fn is_reserved_builtin_type(name: &str) -> bool {
    matches!(
        name,
        "Map"
            | "Record"
            | "Partial"
            | "Readonly"
            | "ReadonlyArray"
            | "Uint8Array"
            | "string"
            | "bool"
            | "i64"
            | "u64"
            | "f64"
            | "bytes"
    )
}

fn is_valid_map_key(ty: &TypeRef) -> bool {
    match ty {
        TypeRef::Primitive(p) => matches!(p.as_str(), "string" | "u64" | "i64"),
        TypeRef::StringLit(_) => true,
        TypeRef::Union(parts) => {
            !parts.is_empty() && parts.iter().all(|p| matches!(p, TypeRef::StringLit(_)))
        }
        _ => false,
    }
}

fn check_type_ref(
    c: &Context,
    ty: &TypeRef,
    span: Span,
    declared_types: &BTreeSet<&str>,
    diags: &mut Vec<Diagnostic>,
) {
    match ty {
        TypeRef::Primitive(_) | TypeRef::StringLit(_) => {}
        TypeRef::Optional(inner) | TypeRef::List(inner) => check_type_ref(c, inner, span, declared_types, diags),
        TypeRef::Map(k, v) => {
            if !is_valid_map_key(k) {
                diags.push(err(
                    c,
                    span,
                    "invalid Map/Record key type: keys must be `string`, `u64`, `i64`, or a string-literal union".into(),
                ));
            }
            check_type_ref(c, k, span, declared_types, diags);
            check_type_ref(c, v, span, declared_types, diags);
        }
        TypeRef::Union(parts) => {
            for p in parts {
                check_type_ref(c, p, span, declared_types, diags);
            }
        }
        TypeRef::Named { qualifier: None, name } => {
            if !declared_types.contains(name.as_str()) {
                diags.push(err(c, span, format!("undeclared type '{name}'")));
            }
        }
        TypeRef::Named { qualifier: Some(q), name } => {
            diags.push(err(c, span, format!("unresolved qualified type '{q}.{name}' (protocols are v1)")));
        }
    }
}

fn is_valid_resource_key_list(ty: &TypeRef, structs: &BTreeMap<&str, &Vec<Field>>) -> bool {
    let TypeRef::List(elem) = ty else { return false; };
    match elem.as_ref() {
        TypeRef::Primitive(p) => matches!(p.as_str(), "string" | "u64" | "i64"),
        TypeRef::Named { qualifier: None, name } => {
            if let Some(fields) = structs.get(name.as_str()) {
                fields.iter().any(|f| f.name == "id" && matches!(&f.ty, TypeRef::Primitive(p) if p == "string"))
            } else {
                false
            }
        }
        _ => false,
    }
}

pub fn resolve_scoped_state<'a>(
    path: &[String],
    machine_states: &BTreeMap<&'a str, BTreeMap<String, &StateDecl>>,
) -> Result<(&'a str, String), String> {
    if path.len() >= 2 {
        if let Some((&mname, smap)) = machine_states.get_key_value(path[0].as_str()) {
            let sp = path[1..].join(".");
            if smap.contains_key(&sp) {
                return Ok((mname, sp));
            }
        }
    }
    let full = path.join(".");
    let mut matches: Vec<&'a str> = Vec::new();
    for (&mname, smap) in machine_states {
        if smap.contains_key(&full) {
            matches.push(mname);
        }
    }
    match matches.len() {
        1 => Ok((matches[0], full)),
        0 => Err(format!("unknown state '{full}'")),
        _ => Err(format!(
            "ambiguous state '{full}' (present in machines: {}); qualify as '<machine>.{full}'",
            matches.join(", ")
        )),
    }
}

pub fn resolve_target_in_machine(
    current_state: Option<&str>,
    path: &[String],
    state_paths: &BTreeMap<String, &StateDecl>,
) -> Option<String> {
    let raw = path.join(".");
    if state_paths.contains_key(&raw) {
        return Some(raw);
    }
    // Check sibling / ancestor-relative shorthand (e.g. inside `running.streaming`, `waitingApproval` -> `running.waitingApproval`)
    if let Some(mut cur) = current_state {
        loop {
            let candidate_child = format!("{cur}.{raw}");
            if state_paths.contains_key(&candidate_child) {
                return Some(candidate_child);
            }
            if let Some((parent, _)) = cur.rsplit_once('.') {
                let candidate_sib = format!("{parent}.{raw}");
                if state_paths.contains_key(&candidate_sib) {
                    return Some(candidate_sib);
                }
                cur = parent;
            } else {
                break;
            }
        }
    }
    None
}

fn is_within_scope(state_path: &str, scope: &str) -> bool {
    state_path == scope || state_path.starts_with(&format!("{scope}."))
}

fn compute_reachable(m: &Machine, initial: &str, state_paths: &BTreeMap<String, &StateDecl>) -> BTreeSet<String> {
    fn mark(
        p: String,
        state_paths: &BTreeMap<String, &StateDecl>,
        visited: &mut BTreeSet<String>,
        q: &mut VecDeque<String>,
    ) {
        if state_paths.contains_key(&p) && visited.insert(p.clone()) {
            q.push_back(p.clone());
        }
        // Direct substate entry (`-> parent.child`) enters every ancestor compound state too.
        let mut cur = p.as_str();
        while let Some((parent, _)) = cur.rsplit_once('.') {
            if state_paths.contains_key(parent) && visited.insert(parent.to_string()) {
                q.push_back(parent.to_string());
            }
            cur = parent;
        }
    }

    let mut visited = BTreeSet::new();
    let mut q = VecDeque::new();
    mark(initial.to_string(), state_paths, &mut visited, &mut q);
    for t in &m.root_transitions {
        for br in &t.targets {
            if let TargetBranch::State { path, .. } = br {
                if let Some(p) = resolve_target_in_machine(None, path, state_paths) {
                    mark(p, state_paths, &mut visited, &mut q);
                }
            }
        }
    }
    while let Some(cur) = q.pop_front() {
        if let Some(st) = state_paths.get(&cur) {
            if let Some(init_ch) = &st.initial_child {
                let cp = format!("{cur}.{init_ch}");
                mark(cp, state_paths, &mut visited, &mut q);
            }
            for t in &st.transitions {
                for br in &t.targets {
                    if let TargetBranch::State { path, .. } = br {
                        if let Some(p) = resolve_target_in_machine(Some(&cur), path, state_paths) {
                            mark(p, state_paths, &mut visited, &mut q);
                        }
                    }
                }
            }
            for tm in &st.timers {
                for br in &tm.targets {
                    if let TargetBranch::State { path, .. } = br {
                        if let Some(p) = resolve_target_in_machine(Some(&cur), path, state_paths) {
                            mark(p, state_paths, &mut visited, &mut q);
                        }
                    }
                }
            }
        }
    }
    visited
}

fn collect_state_chain_fields<'a>(
    state_path: &str,
    state_paths: &BTreeMap<String, &'a StateDecl>,
    descend_initial: bool,
) -> Vec<&'a Field> {
    let mut full = state_path.to_string();
    if descend_initial {
        while let Some(st) = state_paths.get(&full) {
            if let Some(ch) = &st.initial_child {
                full = format!("{full}.{ch}");
            } else {
                break;
            }
        }
    }
    let parts: Vec<&str> = full.split('.').collect();
    let mut fields = Vec::new();
    let mut cur = String::new();
    for p in parts {
        if !cur.is_empty() {
            cur.push('.');
        }
        cur.push_str(p);
        if let Some(st) = state_paths.get(&cur) {
            for f in &st.fields {
                fields.push(f);
            }
        }
    }
    fields
}

fn lookup_event_fields_for_check<'a>(
    c: &'a Context,
    ctx_map: &'a BTreeMap<&str, &'a Context>,
    ev: &EventRef,
) -> Option<&'a [Field]> {
    match ev {
        EventRef::Local(name) => c.in_facts.iter().find(|f| &f.name == name).map(|f| f.fields.as_slice()),
        EventRef::CrossContext { context, fact } => ctx_map
            .get(context.as_str())
            .and_then(|tc| tc.pub_facts.iter().find(|f| &f.name == fact))
            .map(|f| f.fields.as_slice()),
        EventRef::Member { owner, variant } => {
            if let Some(eff) = c.effects.iter().find(|e| &e.name == owner) {
                if variant == "ok" {
                    return Some(&eff.ok_fields);
                }
                if variant == "fail" {
                    return Some(&eff.fail_fields);
                }
                return eff.emits.iter().find(|em| &em.name == variant).map(|em| em.fields.as_slice());
            }
            if let Some(res) = c.resources.iter().find(|r| &r.name == owner) {
                return res.emits.iter().find(|em| &em.name == variant).map(|em| em.fields.as_slice());
            }
            None
        }
    }
}

fn set_types_compatible(src: &TypeRef, dst: &TypeRef) -> bool {
    if src == dst {
        return true;
    }
    if let TypeRef::Optional(inner) = dst {
        if src == inner.as_ref() {
            return true;
        }
    }
    false
}

#[allow(clippy::too_many_arguments)]
fn check_set_assigns(
    c: &Context,
    m: &Machine,
    current_state: Option<&str>,
    target_state: Option<&str>,
    events: &[EventRef],
    assigns: &[SetAssign],
    state_paths: &BTreeMap<String, &StateDecl>,
    structs: &BTreeMap<&str, &Vec<Field>>,
    enums: &BTreeMap<&str, &Vec<EnumVariant>>,
    ctx_map: &BTreeMap<&str, &Context>,
    diags: &mut Vec<Diagnostic>,
) {
    if assigns.is_empty() {
        return;
    }
    let cur_fields: Vec<&Field> = current_state
        .map(|cs| collect_state_chain_fields(cs, state_paths, false))
        .unwrap_or_default();
    let tgt_fields: Vec<&Field> = target_state
        .map(|ts| collect_state_chain_fields(ts, state_paths, true))
        .unwrap_or_default();

    let mut seen_targets: BTreeSet<&str> = BTreeSet::new();
    for sa in assigns {
        if !seen_targets.insert(sa.field.as_str()) {
            diags.push(err(
                c,
                sa.span,
                format!("duplicate field '{}' in `set {{ ... }}` clause", sa.field),
            ));
        }
        let target_field = tgt_fields
            .iter()
            .copied()
            .find(|f| f.name == sa.field)
            .or_else(|| m.data.iter().find(|f| f.name == sa.field));
        let Some(tf) = target_field else {
            diags.push(err(
                c,
                sa.span,
                format!(
                    "`set` target field '{}' does not exist on target state '{}' or machine '{}' data",
                    sa.field,
                    target_state.unwrap_or("root"),
                    m.name
                ),
            ));
            continue;
        };
        match &sa.value {
            SetValue::Literal(lit) => {
                check_field_default(c, &sa.field, &tf.ty, lit, sa.span, structs, enums, diags);
            }
            SetValue::EventField(ef) => {
                if events.is_empty() {
                    diags.push(err(
                        c,
                        sa.span,
                        format!("`set` cannot read `ev.{ef}` on a timer transition (timers carry no event payload)"),
                    ));
                    continue;
                }
                for ev in events {
                    if let Some(ev_fields) = lookup_event_fields_for_check(c, ctx_map, ev) {
                        match ev_fields.iter().find(|f| &f.name == ef) {
                            None => diags.push(err(
                                c,
                                sa.span,
                                format!("`set` references unknown event field `ev.{ef}` on '{}'", ev.display()),
                            )),
                            Some(src_f) if !set_types_compatible(&src_f.ty, &tf.ty) => diags.push(err(
                                c,
                                sa.span,
                                format!(
                                    "`set` type mismatch: `ev.{ef}` is not assignable to '{}' on '{}'",
                                    sa.field,
                                    ev.display()
                                ),
                            )),
                            Some(_) => {}
                        }
                    }
                }
            }
            SetValue::StateField(sf) => match cur_fields.iter().find(|f| &f.name == sf) {
                None => diags.push(err(
                    c,
                    sa.span,
                    format!(
                        "`set` references unknown state field `state.{sf}` in '{}'",
                        current_state.unwrap_or("root")
                    ),
                )),
                Some(src_f) if !set_types_compatible(&src_f.ty, &tf.ty) => diags.push(err(
                    c,
                    sa.span,
                    format!("`set` type mismatch: `state.{sf}` is not assignable to '{}'", sa.field),
                )),
                Some(_) => {}
            },
            SetValue::DataField(df) => match m.data.iter().find(|f| &f.name == df) {
                None => diags.push(err(
                    c,
                    sa.span,
                    format!("`set` references unknown data field `data.{df}` on machine '{}'", m.name),
                )),
                Some(src_f) if !set_types_compatible(&src_f.ty, &tf.ty) => diags.push(err(
                    c,
                    sa.span,
                    format!("`set` type mismatch: `data.{df}` is not assignable to '{}'", sa.field),
                )),
                Some(_) => {}
            },
        }
    }
}

fn check_machine_sets(
    c: &Context,
    m: &Machine,
    state_paths: &BTreeMap<String, &StateDecl>,
    structs: &BTreeMap<&str, &Vec<Field>>,
    enums: &BTreeMap<&str, &Vec<EnumVariant>>,
    ctx_map: &BTreeMap<&str, &Context>,
    diags: &mut Vec<Diagnostic>,
) {
    let check_trans = |cur: Option<&str>, t: &Transition, diags: &mut Vec<Diagnostic>| {
        if t.targets.is_empty() {
            check_set_assigns(c, m, cur, cur, &t.events, &t.set, state_paths, structs, enums, ctx_map, diags);
        } else {
            for br in &t.targets {
                match br {
                    TargetBranch::Stay { set, .. } => {
                        check_set_assigns(c, m, cur, cur, &t.events, set, state_paths, structs, enums, ctx_map, diags);
                    }
                    TargetBranch::State { path, set, .. } => {
                        if let Some(resolved) = resolve_target_in_machine(cur, path, state_paths) {
                            check_set_assigns(c, m, cur, Some(&resolved), &t.events, set, state_paths, structs, enums, ctx_map, diags);
                        }
                    }
                }
            }
        }
    };
    for t in &m.root_transitions {
        check_trans(None, t, diags);
    }
    for (sp, st) in state_paths {
        for h in &st.on_enter {
            if let HookOrEmit::Set { assigns, .. } = h {
                check_set_assigns(c, m, Some(sp.as_str()), Some(sp.as_str()), &[], assigns, state_paths, structs, enums, ctx_map, diags);
            }
        }
        for t in &st.transitions {
            check_trans(Some(sp.as_str()), t, diags);
        }
        for tm in &st.timers {
            for br in &tm.targets {
                match br {
                    TargetBranch::Stay { set, .. } => {
                        check_set_assigns(c, m, Some(sp.as_str()), Some(sp.as_str()), &[], set, state_paths, structs, enums, ctx_map, diags);
                    }
                    TargetBranch::State { path, set, .. } => {
                        if let Some(resolved) = resolve_target_in_machine(Some(sp.as_str()), path, state_paths) {
                            check_set_assigns(c, m, Some(sp.as_str()), Some(&resolved), &[], set, state_paths, structs, enums, ctx_map, diags);
                        }
                    }
                }
            }
        }
    }
}

fn check_reserved_event_field(c: &Context, owner: &str, fld: &Field, diags: &mut Vec<Diagnostic>) {
    if matches!(fld.name.as_str(), "type" | "$id" | "$at") {
        diags.push(err(
            c,
            fld.span,
            format!("'{owner}' cannot declare field '{}' (reserved for runtime event envelope)", fld.name),
        ));
    }
}

fn check_value_import_specifier(
    context: &str,
    name: &str,
    from: &str,
    span: Span,
    diags: &mut Vec<Diagnostic>,
) {
    const FORBIDDEN: &[&str] = &[
        "fs",
        "fs/promises",
        "path",
        "child_process",
        "http",
        "https",
        "http2",
        "net",
        "tls",
        "os",
        "worker_threads",
        "cluster",
        "dgram",
        "dns",
        "process",
        "crypto",
        "stream",
        "url",
        "vm",
        "module",
        "inspector",
        "v8",
        "async_hooks",
        "perf_hooks",
        "diagnostics_channel",
        "tauri",
    ];
    if from.is_empty() || from != from.trim() {
        diags.push(Diagnostic {
            context: context.to_string(),
            span,
            message: format!("value type '{name}' must specify a clean non-empty module path in `from \"...\"`"),
        });
        return;
    }
    let lower = from.to_ascii_lowercase();
    if lower.starts_with("node:")
        || lower.starts_with("bun:")
        || lower.starts_with("deno:")
        || lower.starts_with("@tauri-apps/")
        || FORBIDDEN.contains(&lower.as_str())
    {
        diags.push(Diagnostic {
            context: context.to_string(),
            span,
            message: format!(
                "value type '{name}' cannot import from runtime/IO module '{from}'; value types are strictly for pure data packages"
            ),
        });
        return;
    }
    // Strict character whitelist blocks quotes, newlines, semicolons, spaces, URL schemes, and code injection!
    if !from
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '/' | '.' | '-' | '_'))
    {
        diags.push(Diagnostic {
            context: context.to_string(),
            span,
            message: format!(
                "value type '{name}' has invalid module specifier '{from}' (only ASCII package/relative paths with [A-Za-z0-9@/._-] are permitted)"
            ),
        });
    }
}

#[allow(clippy::too_many_arguments)]
fn check_field_default(
    c: &Context,
    field_name: &str,
    ty: &TypeRef,
    lit: &Literal,
    span: Span,
    structs: &BTreeMap<&str, &Vec<Field>>,
    enums: &BTreeMap<&str, &Vec<EnumVariant>>,
    diags: &mut Vec<Diagnostic>,
) {
    let eff_ty = match ty {
        TypeRef::Optional(inner) => {
            if matches!(lit, Literal::Null) {
                return;
            }
            inner.as_ref()
        }
        other => other,
    };

    match lit {
        Literal::Null => {
            diags.push(err(c, span, format!("field '{field_name}' is not optional (`?`) and cannot default to `null`")));
        }
        Literal::EmptyList => {
            if !matches!(eff_ty, TypeRef::List(_)) {
                diags.push(err(c, span, format!("field '{field_name}' cannot default to `[]` (not a list type)")));
            }
        }
        Literal::EmptyMap => {
            if !matches!(eff_ty, TypeRef::Map(_, _)) {
                diags.push(err(
                    c,
                    span,
                    format!(
                        "field '{field_name}' cannot default to `{{}}` (only Map<K, V> accepts `{{}}`, including Record<K, V>; use `Struct(...)` or `Enum.Variant` for structs/enums)"
                    ),
                ));
            }
        }
        Literal::Bool(_) => {
            if !matches!(eff_ty, TypeRef::Primitive(p) if p == "bool") {
                diags.push(err(c, span, format!("field '{field_name}' boolean default does not match field type")));
            }
        }
        Literal::Int(_) => {
            if !matches!(eff_ty, TypeRef::Primitive(p) if matches!(p.as_str(), "u64" | "i64" | "f64" | "u32" | "i32" | "usize")) {
                diags.push(err(c, span, format!("field '{field_name}' integer default does not match field type")));
            }
        }
        Literal::Float(_) => {
            if !matches!(eff_ty, TypeRef::Primitive(p) if p == "f64") {
                diags.push(err(c, span, format!("field '{field_name}' float default requires `f64`")));
            }
        }
        Literal::String(s) => {
            let ok = match eff_ty {
                TypeRef::Primitive(p) => p == "string",
                TypeRef::StringLit(lit_s) => lit_s == s,
                TypeRef::Union(parts) => parts.iter().any(|p| matches!(p, TypeRef::StringLit(ls) if ls == s) || matches!(p, TypeRef::Primitive(pr) if pr == "string")),
                _ => false,
            };
            if !ok {
                diags.push(err(c, span, format!("field '{field_name}' string default \"{s}\" does not match field type")));
            }
        }
        Literal::EnumUnit { enum_name, variant } => {
            let expected_name = match eff_ty {
                TypeRef::Named { qualifier: None, name } => Some(name.as_str()),
                _ => None,
            };
            if expected_name != Some(enum_name.as_str()) {
                diags.push(err(
                    c,
                    span,
                    format!("field '{field_name}' default `{enum_name}.{variant}` does not match field type"),
                ));
                return;
            }
            match enums.get(enum_name.as_str()) {
                None => diags.push(err(c, span, format!("unknown enum '{enum_name}' in default `{enum_name}.{variant}`"))),
                Some(variants) => match variants.iter().find(|v| &v.name == variant) {
                    None => diags.push(err(c, span, format!("enum '{enum_name}' has no variant '{variant}'"))),
                    Some(v) if !v.fields.is_empty() => diags.push(err(
                        c,
                        span,
                        format!("enum variant `{enum_name}.{variant}` has payload fields and cannot be used as a unit default"),
                    )),
                    Some(_) => {}
                },
            }
        }
        Literal::StructInit { struct_name, fields: init_fields } => {
            let expected_name = match eff_ty {
                TypeRef::Named { qualifier: None, name } => Some(name.as_str()),
                _ => None,
            };
            if expected_name != Some(struct_name.as_str()) {
                diags.push(err(
                    c,
                    span,
                    format!("field '{field_name}' default `{struct_name}(...)` does not match field type"),
                ));
                return;
            }
            let Some(struct_fields) = structs.get(struct_name.as_str()) else {
                diags.push(err(c, span, format!("unknown struct '{struct_name}' in default `{struct_name}(...)`")));
                return;
            };
            let mut provided: BTreeSet<&str> = BTreeSet::new();
            for (k, v) in init_fields {
                if !provided.insert(k.as_str()) {
                    diags.push(err(c, span, format!("duplicate field '{k}' in `{struct_name}(...)` default")));
                    continue;
                }
                match struct_fields.iter().find(|sf| &sf.name == k) {
                    None => diags.push(err(c, span, format!("struct '{struct_name}' has no field '{k}'"))),
                    Some(sf) => {
                        check_field_default(c, &format!("{struct_name}.{k}"), &sf.ty, v, span, structs, enums, diags);
                    }
                }
            }
            for sf in *struct_fields {
                if !provided.contains(sf.name.as_str()) && sf.default.is_none() && !matches!(sf.ty, TypeRef::Optional(_)) {
                    diags.push(err(
                        c,
                        span,
                        format!("struct default `{struct_name}(...)` is missing required field '{}'", sf.name),
                    ));
                }
            }
        }
    }
}

fn err(c: &Context, span: Span, message: String) -> Diagnostic {
    Diagnostic { context: c.name.clone(), span, message }
}

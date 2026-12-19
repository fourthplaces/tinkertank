use crate::ast::*;

/// Renders Samek's coordinate-free Linear Statechart outline directly from a Context AST.
pub fn render_linear_statechart(ctx: &Context) -> String {
    let mut out = String::new();
    out.push_str(&format!("context {} (layer: {}", ctx.name, ctx.layer));
    if !ctx.allow.is_empty() {
        out.push_str(&format!(", allow: [{}]", ctx.allow.join(", ")));
    }
    if !ctx.reaches.is_empty() {
        out.push_str(&format!(", reaches: [{}]", ctx.reaches.join(", ")));
    }
    if !ctx.kernels.is_empty() {
        out.push_str(&format!(", kernels: [{}]", ctx.kernels.join(", ")));
    }
    out.push_str(")\n");

    for m in &ctx.machines {
        let kind = if m.ephemeral { "ephemeral machine" } else { "machine" };
        let each_str = match &m.each_key {
            Some((k, _)) => format!(" (each {k})"),
            None => String::new(),
        };
        out.push_str(&format!("  {kind} {}{each_str}\n", m.name));
        for rt in &m.root_transitions {
            out.push_str(&format!("    [root] {}\n", fmt_transition(rt)));
        }
        for (idx, st) in m.states.iter().enumerate() {
            let last = idx + 1 == m.states.len();
            render_state(ctx, st, "", &st.name, m.initial_state.as_deref() == Some(st.name.as_str()), last, "    ", &mut out);
        }
    }
    if !ctx.commands.is_empty() {
        out.push_str("  commands\n");
        for cmd in &ctx.commands {
            let prefix = if cmd.privileged { "privileged command" } else { "command" };
            let fields = if cmd.fields.is_empty() {
                String::new()
            } else {
                let names: Vec<&str> = cmd.fields.iter().map(|f| f.name.as_str()).collect();
                format!("({})", names.join(", "))
            };
            let when_part = match &cmd.when {
                Some(g) => format!(" when {}", g.display()),
                None => String::new(),
            };
            out.push_str(&format!("    {prefix} {}{fields}{when_part}\n", cmd.name));
        }
    }
    if !ctx.views.is_empty() {
        out.push_str("  views\n");
        for v in &ctx.views {
            let vis = if v.is_pub { "pub view" } else { "view" };
            let reads: Vec<String> = v
                .reads
                .iter()
                .map(|r| match &r.context {
                    Some(c) => format!("{c}/{}", r.machine),
                    None if r.state_path.is_empty() => r.machine.clone(),
                    None => format!("{}.{}", r.machine, r.state_path.join(".")),
                })
                .collect();
            out.push_str(&format!("    {vis} {} reads {}\n", v.name, reads.join(", ")));
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn render_state(
    ctx: &Context,
    st: &StateDecl,
    _parent: &str,
    full_path: &str,
    is_initial: bool,
    is_last: bool,
    indent: &str,
    out: &mut String,
) {
    let branch = if is_last { "└─" } else { "├─" };
    let child_indent = if is_last { format!("{indent}   ") } else { format!("{indent}│  ") };

    let mut tags = Vec::new();
    if is_initial {
        tags.push("initial".to_string());
    }
    for e in &ctx.effects {
        if e.in_state.as_ref().is_some_and(|p| p.join(".") == full_path) {
            tags.push(format!("effect:{}", e.name));
        }
    }
    for r in &ctx.resources {
        if r.in_state.as_ref().is_some_and(|p| p.join(".") == full_path) {
            tags.push(format!("resource:{}", r.name));
        }
    }
    for h in &st.on_enter {
        tags.push(format!("enter:{}", fmt_hook(h)));
    }
    for h in &st.on_exit {
        tags.push(format!("exit:{}", fmt_hook(h)));
    }

    let fields = if st.fields.is_empty() {
        String::new()
    } else {
        let names: Vec<&str> = st.fields.iter().map(|f| f.name.as_str()).collect();
        format!(" ({})", names.join(", "))
    };
    let tag_str = if tags.is_empty() {
        String::new()
    } else {
        format!(" [{}]", tags.join(" | "))
    };
    out.push_str(&format!("{indent}{branch} {}{fields}{tag_str}\n", st.name));

    for tm in &st.timers {
        let tgts: Vec<String> = tm.targets.iter().map(fmt_target).collect();
        out.push_str(&format!("{child_indent}├─ after {} ──► {}\n", tm.delay.display(), tgts.join(" | ")));
    }
    for tr in &st.transitions {
        out.push_str(&format!("{child_indent}├─ {}\n", fmt_transition(tr)));
    }
    for (idx, ch) in st.children.iter().enumerate() {
        let ch_last = idx + 1 == st.children.len();
        let ch_path = format!("{full_path}.{}", ch.name);
        render_state(
            ctx,
            ch,
            full_path,
            &ch_path,
            st.initial_child.as_deref() == Some(ch.name.as_str()),
            ch_last,
            &child_indent,
            out,
        );
    }
}

fn fmt_hook(h: &HookOrEmit) -> String {
    match h {
        HookOrEmit::Hook { name, .. } => name.clone(),
        HookOrEmit::EmitPub { fact, .. } => format!("pub:{fact}"),
        HookOrEmit::Set { assigns, .. } => {
            let fs: Vec<&str> = assigns.iter().map(|a| a.field.as_str()).collect();
            format!("set{{{}}}", fs.join(","))
        }
    }
}

fn fmt_set(assigns: &[SetAssign]) -> String {
    if assigns.is_empty() {
        String::new()
    } else {
        let fs: Vec<&str> = assigns.iter().map(|a| a.field.as_str()).collect();
        format!(" set{{{}}}", fs.join(","))
    }
}

fn fmt_transition(t: &Transition) -> String {
    let evs: Vec<String> = t.events.iter().map(EventRef::display).collect();
    let when_str = match &t.when {
        Some(g) => format!(" when {}", g.display()),
        None => String::new(),
    };
    if t.targets.is_empty() {
        format!("on {}{when_str} (in-state){}", evs.join(" | "), fmt_set(&t.set))
    } else {
        let tgts: Vec<String> = t.targets.iter().map(fmt_target).collect();
        format!("on {}{when_str} ──► {}", evs.join(" | "), tgts.join(" | "))
    }
}

fn fmt_target(br: &TargetBranch) -> String {
    match br {
        TargetBranch::Stay { set, emit_pub, .. } => {
            let mut s = format!("stay{}", fmt_set(set));
            if let Some((f, _)) = emit_pub {
                s.push_str(&format!(" +pub:{f}"));
            }
            s
        }
        TargetBranch::State { path, set, emit_pub, .. } => {
            let mut s = format!("{}{}", path.join("."), fmt_set(set));
            if let Some((f, _)) = emit_pub {
                s.push_str(&format!(" +pub:{f}"));
            }
            s
        }
    }
}

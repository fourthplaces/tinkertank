use crate::ast::*;
use crate::lexer::{tokenize, Token, TokenKind};

pub fn parse_file(src: &str) -> Result<FileAst, String> {
    let tokens = tokenize(src)?;
    let mut p = Parser { tokens, pos: 0 };
    let ast = p.parse_top()?;
    if !matches!(p.peek().kind, TokenKind::Eof) {
        let t = p.peek();
        return Err(format!("{}:{}: unexpected trailing token {:?}", t.span.line, t.span.col, t.kind));
    }
    Ok(ast)
}

struct Parser {
    tokens: Vec<Token>,
    pos: usize,
}

impl Parser {
    fn peek(&self) -> &Token {
        &self.tokens[self.pos.min(self.tokens.len() - 1)]
    }

    fn peek_at(&self, offset: usize) -> &Token {
        &self.tokens[(self.pos + offset).min(self.tokens.len() - 1)]
    }

    fn next(&mut self) -> Token {
        let t = self.peek().clone();
        if self.pos + 1 < self.tokens.len() {
            self.pos += 1;
        }
        t
    }

    fn is_kw(&self, kw: &str) -> bool {
        matches!(&self.peek().kind, TokenKind::Ident(s) if s == kw)
    }

    fn eat_kw(&mut self, kw: &str) -> bool {
        if self.is_kw(kw) {
            self.next();
            true
        } else {
            false
        }
    }

    fn expect_kw(&mut self, kw: &str) -> Result<Span, String> {
        let t = self.peek().clone();
        if matches!(&t.kind, TokenKind::Ident(s) if s == kw) {
            self.next();
            Ok(t.span)
        } else {
            Err(format!("{}:{}: expected keyword '{kw}', found {:?}", t.span.line, t.span.col, t.kind))
        }
    }

    fn expect_ident(&mut self) -> Result<(String, Span), String> {
        let t = self.next();
        match t.kind {
            TokenKind::Ident(s) => Ok((s, t.span)),
            other => Err(format!("{}:{}: expected identifier, found {other:?}", t.span.line, t.span.col)),
        }
    }

    fn expect_string(&mut self) -> Result<(String, Span), String> {
        let t = self.next();
        match t.kind {
            TokenKind::String(s) => Ok((s, t.span)),
            other => Err(format!("{}:{}: expected string literal, found {other:?}", t.span.line, t.span.col)),
        }
    }

    fn expect_kind(&mut self, expected: TokenKind) -> Result<Span, String> {
        let t = self.next();
        if t.kind == expected {
            Ok(t.span)
        } else {
            Err(format!("{}:{}: expected {expected:?}, found {:?}", t.span.line, t.span.col, t.kind))
        }
    }

    fn eat_kind(&mut self, expected: TokenKind) -> bool {
        if self.peek().kind == expected {
            self.next();
            true
        } else {
            false
        }
    }

    fn parse_top(&mut self) -> Result<FileAst, String> {
        if self.is_kw("workspace") {
            Ok(FileAst::Workspace(self.parse_workspace()?))
        } else if self.is_kw("types") {
            Ok(FileAst::Types(self.parse_types_file()?))
        } else if self.is_kw("context") {
            Ok(FileAst::Context(self.parse_context()?))
        } else if self.is_kw("protocol") {
            Ok(FileAst::Protocol(self.parse_protocol()?))
        } else {
            let t = self.peek();
            Err(format!(
                "{}:{}: expected 'workspace', 'types', 'context', or 'protocol', found {:?}",
                t.span.line, t.span.col, t.kind
            ))
        }
    }

    fn parse_protocol(&mut self) -> Result<ProtocolDecl, String> {
        let span = self.expect_kw("protocol")?;
        let (name, _) = self.expect_ident()?;
        self.expect_kind(TokenKind::LBrace)?;
        let mut types = Vec::new();
        let mut states = Vec::new();
        while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
            if self.is_kw("struct") {
                types.push(self.parse_struct()?);
            } else if self.is_kw("enum") {
                types.push(self.parse_enum()?);
            } else if self.is_kw("value") {
                types.push(self.parse_value_import()?);
            } else if self.is_kw("initial") || self.is_kw("state") {
                let initial = self.eat_kw("initial");
                let sspan = self.expect_kw("state")?;
                let (sname, _) = self.expect_ident()?;
                self.expect_kind(TokenKind::LBrace)?;
                let mut ops = Vec::new();
                while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
                    let (kind, ospan) = if self.is_kw("call") {
                        (ProtocolOpKind::Call, self.expect_kw("call")?)
                    } else if self.is_kw("stream") {
                        (ProtocolOpKind::Stream, self.expect_kw("stream")?)
                    } else {
                        let t = self.peek();
                        return Err(format!(
                            "{}:{}: expected 'call' or 'stream' in protocol state '{sname}', found {:?}",
                            t.span.line, t.span.col, t.kind
                        ));
                    };
                    let (op_name, _) = self.expect_ident()?;
                    let params = if self.eat_kind(TokenKind::LParen) {
                        self.parse_field_list(TokenKind::RParen)?
                    } else {
                        Vec::new()
                    };
                    self.expect_kind(TokenKind::Arrow)?;
                    self.expect_kind(TokenKind::LParen)?;
                    let ok_fields = self.parse_field_list(TokenKind::RParen)?;
                    let err_fields = if self.eat_kind(TokenKind::Pipe) {
                        self.expect_kw("err")?;
                        self.expect_kind(TokenKind::LParen)?;
                        self.parse_field_list(TokenKind::RParen)?
                    } else {
                        Vec::new()
                    };
                    let next_state = if self.eat_kind(TokenKind::FatArrow) {
                        let (ns, _) = self.expect_ident()?;
                        Some(ns)
                    } else {
                        None
                    };
                    ops.push(ProtocolOp {
                        kind,
                        name: op_name,
                        params,
                        ok_fields,
                        err_fields,
                        next_state,
                        span: ospan,
                    });
                }
                self.expect_kind(TokenKind::RBrace)?;
                states.push(ProtocolState {
                    name: sname,
                    initial,
                    ops,
                    span: sspan,
                });
            } else {
                let t = self.peek();
                return Err(format!(
                    "{}:{}: unexpected token in protocol '{name}': {:?}",
                    t.span.line, t.span.col, t.kind
                ));
            }
        }
        self.expect_kind(TokenKind::RBrace)?;
        Ok(ProtocolDecl {
            name,
            span,
            types,
            states,
        })
    }

    fn parse_types_file(&mut self) -> Result<TypesFile, String> {
        let span = self.expect_kw("types")?;
        let (name, _) = self.expect_ident()?;
        self.expect_kind(TokenKind::LBrace)?;
        let mut types = Vec::new();
        while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
            if self.is_kw("struct") {
                types.push(self.parse_struct()?);
            } else if self.is_kw("enum") {
                types.push(self.parse_enum()?);
            } else if self.is_kw("value") {
                types.push(self.parse_value_import()?);
            } else if self.is_kw("extern") {
                let t = self.peek();
                return Err(format!(
                    "{}:{}: 'extern type' is forbidden in v0 (no opaque escape hatches); declare an explicit 'struct' or 'enum'",
                    t.span.line, t.span.col
                ));
            } else {
                let t = self.peek();
                return Err(format!("{}:{}: expected 'struct' or 'enum' in types '{name}', found {:?}", t.span.line, t.span.col, t.kind));
            }
        }
        self.expect_kind(TokenKind::RBrace)?;
        Ok(TypesFile { name, span, types })
    }

    fn parse_workspace(&mut self) -> Result<Workspace, String> {
        let span = self.expect_kw("workspace")?;
        let (name, _) = self.expect_ident()?;
        self.expect_kind(TokenKind::LBrace)?;
        let mut layers = Vec::new();
        let mut not_there_yet = Vec::new();

        while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
            if self.eat_kw("layers") {
                self.expect_kind(TokenKind::LBracket)?;
                layers = self.parse_ident_list(TokenKind::RBracket)?;
            } else if self.eat_kw("not_there_yet") {
                self.expect_kind(TokenKind::LBrace)?;
                while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
                    let aspan = self.expect_kw("allow_once")?;
                    let (subject, _) = self.expect_string()?;
                    self.expect_kind(TokenKind::Arrow)?;
                    let (kind, _) = self.expect_ident()?;
                    let (target, _) = self.expect_string()?;
                    self.expect_kw("reason")?;
                    let (reason, _) = self.expect_string()?;
                    not_there_yet.push(AllowOnce { subject, kind, target, reason, span: aspan });
                }
                self.expect_kind(TokenKind::RBrace)?;
            } else {
                let t = self.peek();
                return Err(format!("{}:{}: unexpected item in workspace: {:?}", t.span.line, t.span.col, t.kind));
            }
        }
        self.expect_kind(TokenKind::RBrace)?;
        Ok(Workspace { name, span, layers, not_there_yet })
    }

    fn parse_context(&mut self) -> Result<Context, String> {
        let span = self.expect_kw("context")?;
        let (name, _) = self.expect_ident()?;
        self.expect_kind(TokenKind::LParen)?;

        let mut layer = None;
        let mut allow = Vec::new();
        let mut reaches = Vec::new();
        let mut kernels = Vec::new();

        while !matches!(self.peek().kind, TokenKind::RParen | TokenKind::Eof) {
            let (k, kspan) = self.expect_ident()?;
            self.expect_kind(TokenKind::Colon)?;
            match k.as_str() {
                "layer" => {
                    let (v, _) = self.expect_ident()?;
                    layer = Some(v);
                }
                "allow" => {
                    self.expect_kind(TokenKind::LBracket)?;
                    allow = self.parse_ident_list(TokenKind::RBracket)?;
                }
                "reaches" => {
                    self.expect_kind(TokenKind::LBracket)?;
                    reaches = self.parse_ident_list(TokenKind::RBracket)?;
                }
                "kernels" => {
                    self.expect_kind(TokenKind::LBracket)?;
                    kernels = self.parse_ident_list(TokenKind::RBracket)?;
                }
                _ => return Err(format!("{}:{}: unknown context attribute '{k}'", kspan.line, kspan.col)),
            }
            self.eat_kind(TokenKind::Comma);
        }
        self.expect_kind(TokenKind::RParen)?;
        let layer = layer.ok_or_else(|| format!("{}:{}: context '{name}' missing 'layer:'", span.line, span.col))?;

        self.expect_kind(TokenKind::LBrace)?;
        let mut ctx = Context {
            name,
            span,
            layer,
            allow,
            reaches,
            kernels,
            types: Vec::new(),
            in_facts: Vec::new(),
            pub_facts: Vec::new(),
            machines: Vec::new(),
            views: Vec::new(),
            effects: Vec::new(),
            resources: Vec::new(),
        };

        while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
            if self.is_kw("struct") {
                ctx.types.push(self.parse_struct()?);
            } else if self.is_kw("enum") {
                ctx.types.push(self.parse_enum()?);
            } else if self.is_kw("value") {
                ctx.types.push(self.parse_value_import()?);
            } else if self.is_kw("extern") {
                let t = self.peek();
                return Err(format!(
                    "{}:{}: 'extern type' is forbidden in v0 (no opaque escape hatches); declare an explicit 'struct' or 'enum'",
                    t.span.line, t.span.col
                ));
            } else if self.is_kw("in") {
                ctx.in_facts.push(self.parse_in_fact()?);
            } else if self.is_kw("pub") {
                let pspan = self.expect_kw("pub")?;
                if self.eat_kw("fact") {
                    let (fname, fspan) = self.expect_ident()?;
                    let fields = if self.eat_kind(TokenKind::LParen) {
                        self.parse_field_list(TokenKind::RParen)?
                    } else {
                        Vec::new()
                    };
                    ctx.pub_facts.push(FactDecl { name: fname, fields, span: fspan });
                } else if self.is_kw("view") {
                    ctx.views.push(self.parse_view(true, pspan)?);
                } else {
                    let t = self.peek();
                    return Err(format!("{}:{}: expected 'fact' or 'view' after 'pub', found {:?}", t.span.line, t.span.col, t.kind));
                }
            } else if self.is_kw("view") {
                let vspan = self.peek().span;
                ctx.views.push(self.parse_view(false, vspan)?);
            } else if self.is_kw("ephemeral") || self.is_kw("machine") {
                ctx.machines.push(self.parse_machine()?);
            } else if self.is_kw("effect") {
                ctx.effects.push(self.parse_effect()?);
            } else if self.is_kw("resource") {
                ctx.resources.push(self.parse_resource()?);
            } else {
                let t = self.peek();
                return Err(format!("{}:{}: unexpected item in context: {:?}", t.span.line, t.span.col, t.kind));
            }
        }
        self.expect_kind(TokenKind::RBrace)?;
        Ok(ctx)
    }

    fn parse_value_import(&mut self) -> Result<TypeDecl, String> {
        let span = self.expect_kw("value")?;
        self.expect_kw("type")?;
        let (name, _) = self.expect_ident()?;
        self.expect_kw("from")?;
        let (from, _) = self.expect_string()?;
        Ok(TypeDecl::ValueImport { name, from, span })
    }

    fn parse_struct(&mut self) -> Result<TypeDecl, String> {
        let span = self.expect_kw("struct")?;
        let (name, _) = self.expect_ident()?;
        self.expect_kind(TokenKind::LBrace)?;
        let fields = self.parse_field_list(TokenKind::RBrace)?;
        Ok(TypeDecl::Struct { name, fields, span })
    }

    fn parse_enum(&mut self) -> Result<TypeDecl, String> {
        let span = self.expect_kw("enum")?;
        let (name, _) = self.expect_ident()?;
        self.expect_kind(TokenKind::LBrace)?;
        let mut variants = Vec::new();
        while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
            let (vname, vspan) = self.expect_ident()?;
            let fields = if self.eat_kind(TokenKind::LParen) {
                self.parse_field_list(TokenKind::RParen)?
            } else {
                Vec::new()
            };
            variants.push(EnumVariant { name: vname, fields, span: vspan });
            self.eat_kind(TokenKind::Comma);
        }
        self.expect_kind(TokenKind::RBrace)?;
        Ok(TypeDecl::Enum { name, variants, span })
    }

    fn parse_in_fact(&mut self) -> Result<FactDecl, String> {
        let span = self.expect_kw("in")?;
        let (name, _) = self.expect_ident()?;
        let fields = if self.eat_kind(TokenKind::LParen) {
            self.parse_field_list(TokenKind::RParen)?
        } else {
            Vec::new()
        };
        Ok(FactDecl { name, fields, span })
    }

    fn parse_machine(&mut self) -> Result<Machine, String> {
        let ephemeral = self.eat_kw("ephemeral");
        let span = self.expect_kw("machine")?;
        let (name, _) = self.expect_ident()?;
        let each_key = if self.eat_kind(TokenKind::LParen) {
            self.expect_kw("each")?;
            let (kname, _) = self.expect_ident()?;
            self.expect_kind(TokenKind::Colon)?;
            let kty = self.parse_type_ref()?;
            self.eat_kind(TokenKind::Comma);
            self.expect_kind(TokenKind::RParen)?;
            Some((kname, kty))
        } else {
            None
        };
        self.expect_kind(TokenKind::LBrace)?;

        let mut data = Vec::new();
        let mut root_transitions = Vec::new();
        let mut initial_state = None;
        let mut states = Vec::new();
        let mut properties = Vec::new();

        while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
            if self.eat_kw("data") {
                self.expect_kind(TokenKind::LBrace)?;
                data = self.parse_field_list(TokenKind::RBrace)?;
            } else if self.is_kw("on") {
                root_transitions.push(self.parse_transition()?);
            } else if self.eat_kw("states") {
                self.expect_kw("initial")?;
                let (init, _) = self.expect_ident()?;
                initial_state = Some(init);
                self.expect_kind(TokenKind::LBrace)?;
                while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
                    states.push(self.parse_state()?);
                }
                self.expect_kind(TokenKind::RBrace)?;
            } else if self.eat_kw("property") {
                let (prop, pspan) = self.expect_string()?;
                properties.push((prop, pspan));
            } else {
                let t = self.peek();
                return Err(format!("{}:{}: unexpected item in machine '{name}': {:?}", t.span.line, t.span.col, t.kind));
            }
        }
        self.expect_kind(TokenKind::RBrace)?;
        Ok(Machine { name, ephemeral, each_key, span, data, root_transitions, initial_state, states, properties })
    }

    fn parse_state(&mut self) -> Result<StateDecl, String> {
        let (name, span) = self.expect_ident()?;
        let fields = if self.eat_kind(TokenKind::LParen) {
            self.parse_field_list(TokenKind::RParen)?
        } else {
            Vec::new()
        };
        let terminal = self.eat_kw("terminal");

        let mut st = StateDecl {
            name,
            fields,
            terminal,
            span,
            initial_child: None,
            on_enter: Vec::new(),
            on_exit: Vec::new(),
            timers: Vec::new(),
            transitions: Vec::new(),
            children: Vec::new(),
        };

        if self.eat_kind(TokenKind::LBrace) {
            while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
                if self.eat_kw("initial") {
                    let (init, _) = self.expect_ident()?;
                    st.initial_child = Some(init);
                } else if self.eat_kw("on_enter") {
                    st.on_enter.push(self.parse_hook_or_emit()?);
                } else if self.eat_kw("on_exit") {
                    st.on_exit.push(self.parse_hook_or_emit()?);
                } else if self.is_kw("after") {
                    st.timers.push(self.parse_timer()?);
                } else if self.is_kw("on") {
                    st.transitions.push(self.parse_transition()?);
                } else {
                    st.children.push(self.parse_state()?);
                }
            }
            self.expect_kind(TokenKind::RBrace)?;
        }
        Ok(st)
    }

    fn parse_hook_or_emit(&mut self) -> Result<HookOrEmit, String> {
        if self.is_kw("emit") {
            let span = self.expect_kw("emit")?;
            self.expect_kw("pub")?;
            let (fact, _) = self.expect_ident()?;
            let args = if self.eat_kind(TokenKind::LParen) {
                self.parse_ident_list(TokenKind::RParen)?
            } else {
                Vec::new()
            };
            Ok(HookOrEmit::EmitPub { fact, args, span })
        } else {
            let (name, span) = self.expect_ident()?;
            Ok(HookOrEmit::Hook { name, span })
        }
    }

    fn parse_timer(&mut self) -> Result<TimerDecl, String> {
        let span = self.expect_kw("after")?;
        let t = self.next();
        let delay = match t.kind {
            TokenKind::Duration(raw, ms) => TimerDelay::Fixed { raw, ms },
            TokenKind::Ident(fn_name) => TimerDelay::Dynamic { fn_name },
            other => return Err(format!("{}:{}: expected duration literal (e.g. 2s) or dynamic delay identifier, found {other:?}", t.span.line, t.span.col)),
        };
        self.expect_kind(TokenKind::Arrow)?;
        let targets = self.parse_target_union()?;
        Ok(TimerDecl { delay, targets, span })
    }

    fn parse_transition(&mut self) -> Result<Transition, String> {
        let span = self.expect_kw("on")?;
        let mut events = vec![self.parse_event_ref()?];
        while self.eat_kind(TokenKind::Pipe) {
            events.push(self.parse_event_ref()?);
        }
        let (targets, set) = if self.eat_kind(TokenKind::Arrow) {
            (self.parse_target_union()?, Vec::new())
        } else {
            (Vec::new(), self.parse_set_clause()?)
        };
        Ok(Transition { events, targets, set, span })
    }

    fn parse_set_clause(&mut self) -> Result<Vec<SetAssign>, String> {
        if !self.eat_kw("set") {
            return Ok(Vec::new());
        }
        self.expect_kind(TokenKind::LBrace)?;
        let mut assigns = Vec::new();
        while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
            let (field, fspan) = self.expect_ident()?;
            self.expect_kind(TokenKind::Colon)?;
            let value = self.parse_set_value()?;
            assigns.push(SetAssign {
                field,
                value,
                span: fspan,
            });
            self.eat_kind(TokenKind::Comma);
        }
        self.expect_kind(TokenKind::RBrace)?;
        Ok(assigns)
    }

    fn parse_set_value(&mut self) -> Result<SetValue, String> {
        if let TokenKind::Ident(ref root) = self.peek().kind {
            if matches!(root.as_str(), "ev" | "state" | "data")
                && self.peek_at(1).kind == TokenKind::Dot
            {
                let root_owned = root.clone();
                self.next();
                self.next(); // '.'
                let (member, _) = self.expect_ident()?;
                return Ok(match root_owned.as_str() {
                    "ev" => SetValue::EventField(member),
                    "state" => SetValue::StateField(member),
                    _ => SetValue::DataField(member),
                });
            }
        }
        Ok(SetValue::Literal(self.parse_literal()?))
    }

    fn parse_target_union(&mut self) -> Result<Vec<TargetBranch>, String> {
        let mut branches = vec![self.parse_target_branch()?];
        while self.eat_kind(TokenKind::Pipe) {
            branches.push(self.parse_target_branch()?);
        }
        Ok(branches)
    }

    fn parse_target_branch(&mut self) -> Result<TargetBranch, String> {
        if self.is_kw("stay") {
            let span = self.expect_kw("stay")?;
            return Ok(TargetBranch::Stay { span });
        }
        let span = self.peek().span;
        let path = self.parse_state_path()?;
        let args = if self.eat_kind(TokenKind::LParen) {
            self.parse_ident_list(TokenKind::RParen)?
        } else {
            Vec::new()
        };
        let mut set = self.parse_set_clause()?;
        let emit_pub = if self.eat_kw("emit") {
            self.expect_kw("pub")?;
            let (fact, _) = self.expect_ident()?;
            let eargs = if self.eat_kind(TokenKind::LParen) {
                self.parse_ident_list(TokenKind::RParen)?
            } else {
                Vec::new()
            };
            Some((fact, eargs))
        } else {
            None
        };
        if set.is_empty() && self.is_kw("set") {
            set = self.parse_set_clause()?;
        }
        Ok(TargetBranch::State { path, args, set, emit_pub, span })
    }

    fn parse_view(&mut self, is_pub: bool, span: Span) -> Result<ViewDecl, String> {
        self.expect_kw("view")?;
        let (name, _) = self.expect_ident()?;
        self.expect_kind(TokenKind::Colon)?;
        let ret_ty = self.parse_type_ref()?;
        self.expect_kw("reads")?;

        let mut reads = Vec::new();
        loop {
            reads.push(self.parse_read_path()?);
            if !self.eat_kind(TokenKind::Comma) {
                break;
            }
        }
        Ok(ViewDecl { is_pub, name, ret_ty, reads, span })
    }

    fn parse_read_path(&mut self) -> Result<ReadPath, String> {
        let (first, span) = self.expect_ident()?;
        if self.eat_kind(TokenKind::Slash) {
            let (view_name, _) = self.expect_ident()?;
            return Ok(ReadPath {
                context: Some(first),
                machine: view_name,
                state_path: Vec::new(),
                fields: Vec::new(),
                span,
            });
        }
        let mut state_path = Vec::new();
        let mut fields = Vec::new();
        while self.eat_kind(TokenKind::Dot) {
            if self.eat_kind(TokenKind::LBrace) {
                fields = self.parse_ident_list(TokenKind::RBrace)?;
                break;
            } else {
                let (seg, _) = self.expect_ident()?;
                state_path.push(seg);
            }
        }
        Ok(ReadPath { context: None, machine: first, state_path, fields, span })
    }

    fn parse_effect(&mut self) -> Result<EffectDecl, String> {
        let span = self.expect_kw("effect")?;
        let (name, _) = self.expect_ident()?;
        self.expect_kind(TokenKind::LParen)?;

        let mut in_state = None;
        let mut concurrency = None;
        let mut uses = Vec::new();

        while !matches!(self.peek().kind, TokenKind::RParen | TokenKind::Eof) {
            let (k, kspan) = self.expect_ident()?;
            self.expect_kind(TokenKind::Colon)?;
            match k.as_str() {
                "in" => in_state = Some(self.parse_state_path()?),
                "concurrency" => {
                    let (mode, mspan) = self.expect_ident()?;
                    concurrency = Some(match mode.as_str() {
                        "latest" => Concurrency::Latest,
                        "leading" => Concurrency::Leading,
                        "leading_by" => Concurrency::LeadingBy(self.expect_ident()?.0),
                        "queue_by" => Concurrency::QueueBy(self.expect_ident()?.0),
                        _ => return Err(format!("{}:{}: unknown concurrency mode '{mode}'", mspan.line, mspan.col)),
                    });
                }
                "uses" => {
                    self.expect_kind(TokenKind::LBracket)?;
                    uses = self.parse_ident_list(TokenKind::RBracket)?;
                }
                _ => return Err(format!("{}:{}: unknown effect attribute '{k}'", kspan.line, kspan.col)),
            }
            self.eat_kind(TokenKind::Comma);
        }
        self.expect_kind(TokenKind::RParen)?;

        self.expect_kind(TokenKind::LBrace)?;
        let mut triggers = Vec::new();
        let mut emits = Vec::new();
        let mut ok_fields = None;
        let mut fail_fields = None;

        while !matches!(self.peek().kind, TokenKind::RBrace | TokenKind::Eof) {
            if self.eat_kw("on") {
                triggers.push(self.parse_trigger_atom()?);
                while self.eat_kind(TokenKind::Pipe) {
                    triggers.push(self.parse_trigger_atom()?);
                }
            } else if self.eat_kw("emits") {
                emits = self.parse_emit_list()?;
            } else if self.eat_kw("ok") {
                self.expect_kind(TokenKind::LParen)?;
                ok_fields = Some(self.parse_field_list(TokenKind::RParen)?);
            } else if self.eat_kw("fail") {
                self.expect_kind(TokenKind::LParen)?;
                fail_fields = Some(self.parse_field_list(TokenKind::RParen)?);
            } else {
                let t = self.peek();
                return Err(format!("{}:{}: unexpected clause in effect '{name}': {:?}", t.span.line, t.span.col, t.kind));
            }
        }
        self.expect_kind(TokenKind::RBrace)?;

        let ok_fields = ok_fields.ok_or_else(|| format!("{}:{}: effect '{name}' missing mandatory 'ok (...)'", span.line, span.col))?;
        let fail_fields = fail_fields.ok_or_else(|| format!("{}:{}: effect '{name}' missing mandatory 'fail (...)'", span.line, span.col))?;
        if triggers.is_empty() {
            return Err(format!("{}:{}: effect '{name}' missing 'on ...' trigger", span.line, span.col));
        }

        Ok(EffectDecl { name, in_state, concurrency, uses, triggers, emits, ok_fields, fail_fields, span })
    }

    fn parse_resource(&mut self) -> Result<ResourceDecl, String> {
        let span = self.expect_kw("resource")?;
        let (name, _) = self.expect_ident()?;
        self.expect_kind(TokenKind::LParen)?;

        let mut in_state = None;
        let mut each_view = None;
        let mut uses = Vec::new();

        while !matches!(self.peek().kind, TokenKind::RParen | TokenKind::Eof) {
            let (k, kspan) = self.expect_ident()?;
            self.expect_kind(TokenKind::Colon)?;
            match k.as_str() {
                "in" => in_state = Some(self.parse_state_path()?),
                "each" => {
                    self.expect_kw("view")?;
                    self.expect_kind(TokenKind::Dot)?;
                    each_view = Some(self.expect_ident()?.0);
                }
                "uses" => {
                    self.expect_kind(TokenKind::LBracket)?;
                    uses = self.parse_ident_list(TokenKind::RBracket)?;
                }
                _ => return Err(format!("{}:{}: unknown resource attribute '{k}'", kspan.line, kspan.col)),
            }
            self.eat_kind(TokenKind::Comma);
        }
        self.expect_kind(TokenKind::RParen)?;

        self.expect_kind(TokenKind::LBrace)?;
        self.expect_kw("emits")?;
        let emits = self.parse_emit_list()?;
        self.expect_kind(TokenKind::RBrace)?;

        Ok(ResourceDecl { name, in_state, each_view, uses, emits, span })
    }

    fn parse_trigger_atom(&mut self) -> Result<TriggerAtom, String> {
        if self.eat_kw("enter") {
            Ok(TriggerAtom::Enter(self.parse_state_path()?))
        } else {
            Ok(TriggerAtom::Event(self.parse_event_ref()?))
        }
    }

    fn parse_event_ref(&mut self) -> Result<EventRef, String> {
        let (first, _) = self.expect_ident()?;
        if self.eat_kind(TokenKind::Slash) {
            let (fact, _) = self.expect_ident()?;
            Ok(EventRef::CrossContext { context: first, fact })
        } else if self.eat_kind(TokenKind::Dot) {
            let (variant, _) = self.expect_ident()?;
            Ok(EventRef::Member { owner: first, variant })
        } else {
            Ok(EventRef::Local(first))
        }
    }

    fn parse_emit_list(&mut self) -> Result<Vec<EmitVariant>, String> {
        let mut list = vec![self.parse_emit_variant()?];
        while self.eat_kind(TokenKind::Pipe) {
            list.push(self.parse_emit_variant()?);
        }
        Ok(list)
    }

    fn parse_emit_variant(&mut self) -> Result<EmitVariant, String> {
        let (name, span) = self.expect_ident()?;
        let fields = if self.eat_kind(TokenKind::LParen) {
            self.parse_field_list(TokenKind::RParen)?
        } else {
            Vec::new()
        };
        Ok(EmitVariant { name, fields, span })
    }

    fn parse_state_path(&mut self) -> Result<Vec<String>, String> {
        let mut path = vec![self.expect_ident()?.0];
        while self.eat_kind(TokenKind::Dot) {
            path.push(self.expect_ident()?.0);
        }
        Ok(path)
    }

    fn parse_ident_list(&mut self, closing: TokenKind) -> Result<Vec<String>, String> {
        let mut items = Vec::new();
        while self.peek().kind != closing && !matches!(self.peek().kind, TokenKind::Eof) {
            items.push(self.expect_ident()?.0);
            if !self.eat_kind(TokenKind::Comma) {
                break;
            }
        }
        self.expect_kind(closing)?;
        Ok(items)
    }

    fn parse_field_list(&mut self, closing: TokenKind) -> Result<Vec<Field>, String> {
        let mut fields = Vec::new();
        while self.peek().kind != closing && !matches!(self.peek().kind, TokenKind::Eof) {
            let (name, span) = self.expect_ident()?;
            self.expect_kind(TokenKind::Colon)?;
            let ty = self.parse_type_ref()?;
            let default = if self.eat_kind(TokenKind::Equals) {
                Some(self.parse_literal()?)
            } else {
                None
            };
            fields.push(Field { name, ty, default, span });
            self.eat_kind(TokenKind::Comma);
        }
        self.expect_kind(closing)?;
        Ok(fields)
    }

    fn parse_type_ref(&mut self) -> Result<TypeRef, String> {
        let mut parts = vec![self.parse_atom_type()?];
        while self.eat_kind(TokenKind::Pipe) {
            parts.push(self.parse_atom_type()?);
        }
        if parts.len() == 1 {
            Ok(parts.remove(0))
        } else {
            Ok(TypeRef::Union(parts))
        }
    }

    fn parse_atom_type(&mut self) -> Result<TypeRef, String> {
        let mut ty = self.parse_primary_type()?;
        loop {
            if self.eat_kind(TokenKind::Question) {
                ty = TypeRef::Optional(Box::new(ty));
            } else if self.peek().kind == TokenKind::LBracket && self.peek_at(1).kind == TokenKind::RBracket {
                self.next();
                self.next();
                ty = TypeRef::List(Box::new(ty));
            } else {
                break;
            }
        }
        Ok(ty)
    }

    fn parse_primary_type(&mut self) -> Result<TypeRef, String> {
        let t = self.next();
        match t.kind {
            TokenKind::String(s) => Ok(TypeRef::StringLit(s)),
            TokenKind::Ident(name) => {
                match name.as_str() {
                    "string" | "bool" | "i64" | "u64" | "f64" | "bytes" => Ok(TypeRef::Primitive(name)),
                    "Map" => {
                        self.expect_kind(TokenKind::LAngle)?;
                        let k = self.parse_type_ref()?;
                        self.expect_kind(TokenKind::Comma)?;
                        let v = self.parse_type_ref()?;
                        self.expect_kind(TokenKind::RAngle)?;
                        Ok(TypeRef::Map(Box::new(k), Box::new(v)))
                    }
                    _ => {
                        if self.eat_kind(TokenKind::Dot) {
                            let (inner, _) = self.expect_ident()?;
                            Ok(TypeRef::Named { qualifier: Some(name), name: inner })
                        } else {
                            Ok(TypeRef::Named { qualifier: None, name })
                        }
                    }
                }
            }
            other => Err(format!("{}:{}: expected type, found {other:?}", t.span.line, t.span.col)),
        }
    }

    fn parse_literal(&mut self) -> Result<Literal, String> {
        let t = self.next();
        match t.kind {
            TokenKind::String(s) => Ok(Literal::String(s)),
            TokenKind::Int(n) => Ok(Literal::Int(n)),
            TokenKind::Float(f) => Ok(Literal::Float(f)),
            TokenKind::Ident(s) if s == "true" => Ok(Literal::Bool(true)),
            TokenKind::Ident(s) if s == "false" => Ok(Literal::Bool(false)),
            TokenKind::Ident(s) if s == "null" => Ok(Literal::Null),
            TokenKind::LBracket => {
                self.expect_kind(TokenKind::RBracket)?;
                Ok(Literal::EmptyList)
            }
            TokenKind::LBrace => {
                self.expect_kind(TokenKind::RBrace)?;
                Ok(Literal::EmptyMap)
            }
            TokenKind::Ident(type_name) => {
                if self.eat_kind(TokenKind::Dot) {
                    let (variant, _) = self.expect_ident()?;
                    Ok(Literal::EnumUnit { enum_name: type_name, variant })
                } else if self.eat_kind(TokenKind::LParen) {
                    let mut fields = Vec::new();
                    while !matches!(self.peek().kind, TokenKind::RParen | TokenKind::Eof) {
                        let (fname, _) = self.expect_ident()?;
                        self.expect_kind(TokenKind::Colon)?;
                        let fval = self.parse_literal()?;
                        fields.push((fname, fval));
                        if !self.eat_kind(TokenKind::Comma) {
                            break;
                        }
                    }
                    self.expect_kind(TokenKind::RParen)?;
                    Ok(Literal::StructInit { struct_name: type_name, fields })
                } else {
                    Err(format!("{}:{}: expected literal value (or Enum.Variant / Struct(...)), found identifier '{type_name}'", t.span.line, t.span.col))
                }
            }
            other => Err(format!("{}:{}: expected literal value, found {other:?}", t.span.line, t.span.col)),
        }
    }
}

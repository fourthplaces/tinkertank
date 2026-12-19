#![allow(dead_code)]

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    pub line: usize,
    pub col: usize,
}

#[derive(Debug, Clone)]
pub enum FileAst {
    Workspace(Workspace),
    Types(TypesFile),
    Context(Context),
}

#[derive(Debug, Clone)]
pub struct TypesFile {
    pub name: String,
    pub span: Span,
    pub types: Vec<TypeDecl>,
}

#[derive(Debug, Clone)]
pub struct Workspace {
    pub name: String,
    pub span: Span,
    pub layers: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Context {
    pub name: String,
    pub span: Span,
    pub layer: String,
    pub allow: Vec<String>,
    pub reaches: Vec<String>,
    pub kernels: Vec<String>,
    pub types: Vec<TypeDecl>,
    pub in_facts: Vec<FactDecl>,
    pub commands: Vec<CommandDecl>,
    pub pub_facts: Vec<FactDecl>,
    pub machines: Vec<Machine>,
    pub views: Vec<ViewDecl>,
    pub effects: Vec<EffectDecl>,
    pub resources: Vec<ResourceDecl>,
}

impl Context {
    /// True when this context declares zero stateful `machine` blocks (pure projection / command router).
    pub fn is_stateless(&self) -> bool {
        self.machines.is_empty()
    }
}

#[derive(Debug, Clone)]
pub enum TypeDecl {
    Struct {
        name: String,
        fields: Vec<Field>,
        span: Span,
    },
    Enum {
        name: String,
        variants: Vec<EnumVariant>,
        span: Span,
    },
    /// Strictly read-only immutable organ value type imported from a pure protocol/schema package
    /// (`value type DocumentSnapshot from "@app/protocol"`). Zero `any`, never deep-cloned.
    ValueImport {
        name: String,
        from: String,
        span: Span,
    },
}

#[derive(Debug, Clone)]
pub struct EnumVariant {
    pub name: String,
    pub fields: Vec<Field>,
    pub span: Span,
}

#[derive(Debug, Clone)]
pub struct Field {
    pub name: String,
    pub ty: TypeRef,
    pub default: Option<Literal>,
    pub span: Span,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TypeRef {
    Primitive(String),
    StringLit(String),
    Named { qualifier: Option<String>, name: String },
    Optional(Box<TypeRef>),
    List(Box<TypeRef>),
    Map(Box<TypeRef>, Box<TypeRef>),
    Union(Vec<TypeRef>),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Literal {
    String(String),
    Int(i64),
    Float(f64),
    Bool(bool),
    Null,
    EmptyList,
    EmptyMap,
    EnumUnit {
        enum_name: String,
        variant: String,
    },
    StructInit {
        struct_name: String,
        fields: Vec<(String, Literal)>,
    },
}

#[derive(Debug, Clone)]
pub struct FactDecl {
    pub name: String,
    pub fields: Vec<Field>,
    pub privileged: bool,
    pub span: Span,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandGuard {
    pub view: String,
    pub field: Option<String>,
    pub span: Span,
}

impl CommandGuard {
    pub fn display(&self) -> String {
        match &self.field {
            Some(f) => format!("{}.{f}", self.view),
            None => self.view.clone(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct CommandDecl {
    pub name: String,
    pub fields: Vec<Field>,
    pub privileged: bool,
    pub when: Option<CommandGuard>,
    pub span: Span,
}

#[derive(Debug, Clone)]
pub struct Machine {
    pub name: String,
    pub ephemeral: bool,
    pub each_key: Option<(String, TypeRef)>,
    pub span: Span,
    pub data: Vec<Field>,
    pub root_transitions: Vec<Transition>,
    pub initial_state: Option<String>,
    pub states: Vec<StateDecl>,
    pub properties: Vec<(String, Span)>,
}

#[derive(Debug, Clone)]
pub struct StateDecl {
    pub name: String,
    pub fields: Vec<Field>,
    pub span: Span,
    pub initial_child: Option<String>,
    pub on_enter: Vec<HookOrEmit>,
    pub on_exit: Vec<HookOrEmit>,
    pub timers: Vec<TimerDecl>,
    pub transitions: Vec<Transition>,
    pub children: Vec<StateDecl>,
}

#[derive(Debug, Clone)]
pub enum HookOrEmit {
    Hook { name: String, span: Span },
    EmitPub { fact: String, args: Vec<String>, span: Span },
    Set { assigns: Vec<SetAssign>, span: Span },
}

#[derive(Debug, Clone)]
pub enum TimerDelay {
    Fixed { raw: String, ms: u64 },
    Dynamic { fn_name: String },
}

impl TimerDelay {
    pub fn key(&self) -> String {
        match self {
            TimerDelay::Fixed { raw, .. } => format!("after:{raw}"),
            TimerDelay::Dynamic { fn_name } => format!("after:{fn_name}"),
        }
    }

    pub fn display(&self) -> &str {
        match self {
            TimerDelay::Fixed { raw, .. } => raw.as_str(),
            TimerDelay::Dynamic { fn_name } => fn_name.as_str(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct TimerDecl {
    pub delay: TimerDelay,
    pub targets: Vec<TargetBranch>,
    pub span: Span,
}

#[derive(Debug, Clone)]
pub enum SetValue {
    Literal(Literal),
    EventField(String),
    StateField(String),
    DataField(String),
}

#[derive(Debug, Clone)]
pub struct SetAssign {
    pub field: String,
    pub value: SetValue,
    pub span: Span,
}

#[derive(Debug, Clone)]
pub struct Transition {
    pub events: Vec<EventRef>,
    pub when: Option<CommandGuard>,
    pub targets: Vec<TargetBranch>, // empty = passive in-state listener
    pub set: Vec<SetAssign>,        // passive `on ev set { ... }`
    pub span: Span,
}

#[derive(Debug, Clone)]
pub enum TargetBranch {
    Stay {
        set: Vec<SetAssign>,
        emit_pub: Option<(String, Vec<String>)>,
        span: Span,
    },
    State {
        path: Vec<String>,
        args: Vec<String>,
        set: Vec<SetAssign>,
        emit_pub: Option<(String, Vec<String>)>,
        span: Span,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum EventRef {
    CrossContext { context: String, fact: String },
    Member { owner: String, variant: String },
    Local(String),
}

impl EventRef {
    pub fn display(&self) -> String {
        match self {
            EventRef::CrossContext { context, fact } => format!("{context}/{fact}"),
            EventRef::Member { owner, variant } => format!("{owner}.{variant}"),
            EventRef::Local(name) => name.clone(),
        }
    }
}

#[derive(Debug, Clone)]
pub enum TriggerAtom {
    Enter(Vec<String>),
    Event(EventRef),
}

#[derive(Debug, Clone)]
pub struct ViewDecl {
    pub is_pub: bool,
    pub name: String,
    pub params: Vec<Field>,
    pub ret_ty: TypeRef,
    pub reads: Vec<ReadPath>,
    pub span: Span,
}

#[derive(Debug, Clone)]
pub struct ReadPath {
    /// Optional lower-layer context name for acyclic cross-context reads (`lowerCtx/pubView`).
    pub context: Option<String>,
    pub machine: String,
    pub state_path: Vec<String>,
    pub fields: Vec<String>,
    pub span: Span,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Concurrency {
    Latest,
    Leading,
    LeadingBy(String),
    QueueBy(String),
}

#[derive(Debug, Clone)]
pub struct EmitVariant {
    pub name: String,
    pub fields: Vec<Field>,
    pub span: Span,
}

#[derive(Debug, Clone)]
pub struct EffectDecl {
    pub name: String,
    pub in_state: Option<Vec<String>>,
    pub concurrency: Option<Concurrency>,
    pub deadline_ms: Option<u64>,
    pub uses: Vec<String>,
    pub triggers: Vec<TriggerAtom>,
    pub emits: Vec<EmitVariant>,
    pub ok_fields: Vec<Field>,
    pub fail_fields: Vec<Field>,
    pub span: Span,
}

#[derive(Debug, Clone)]
pub struct ResourceDecl {
    pub name: String,
    pub in_state: Option<Vec<String>>,
    pub each_view: Option<String>,
    pub uses: Vec<String>,
    pub emits: Vec<EmitVariant>,
    pub span: Span,
}

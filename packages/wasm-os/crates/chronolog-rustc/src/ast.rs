//! Rust AST types for `chronolog-rustc`.

#![allow(dead_code)]

#[derive(Clone, Debug)]
pub struct Crate {
    pub items: Vec<Item>,
}

#[derive(Clone, Debug)]
pub struct Attr {
    pub name: String,
    pub args: Vec<String>,
}

#[derive(Clone, Debug)]
pub enum Item {
    Fn(FnItem),
    Struct(StructItem),
    Enum(EnumItem),
    Impl(ImplItem),
    Trait(TraitItem),
    Const { name: String, ty: Type, value: Expr },
    TypeAlias { name: String, ty: Type },
    Mod { name: String, items: Vec<Item> },
    Use { path: Vec<String> },
}

#[derive(Clone, Debug)]
pub struct FnItem {
    pub attrs: Vec<Attr>,
    pub name: String,
    pub is_async: bool,
    pub type_params: Vec<String>,
    pub params: Vec<Param>,
    pub ret_ty: Type,
    pub body: Block,
}

#[derive(Clone, Debug)]
pub struct Param {
    pub name: String,
    pub ty: Type,
    pub is_mut: bool,
    pub is_self: bool,
}

#[derive(Clone, Debug)]
pub struct StructItem {
    pub attrs: Vec<Attr>,
    pub name: String,
    pub type_params: Vec<String>,
    pub fields: Vec<(String, Type)>,
    pub is_tuple: bool,
}

#[derive(Clone, Debug)]
pub struct EnumItem {
    pub attrs: Vec<Attr>,
    pub name: String,
    pub type_params: Vec<String>,
    pub variants: Vec<Variant>,
}

#[derive(Clone, Debug)]
pub struct Variant {
    pub name: String,
    pub fields: Vec<(Option<String>, Type)>,
}

#[derive(Clone, Debug)]
pub struct ImplItem {
    pub type_params: Vec<String>,
    pub trait_name: Option<String>,
    pub target_ty: Type,
    pub methods: Vec<FnItem>,
}

#[derive(Clone, Debug)]
pub struct TraitItem {
    pub name: String,
    pub methods: Vec<FnItem>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Type {
    Unit,
    Bool,
    Char,
    I8, I16, I32, I64, Isize,
    U8, U16, U32, U64, Usize,
    F32, F64,
    Str,
    String,
    Ref(Box<Type>, bool),
    Slice(Box<Type>),
    Array(Box<Type>, usize),
    Tuple(Vec<Type>),
    Named(String, Vec<Type>),
    DynTrait(String),
    Infer,
}

impl Type {
    pub fn is_int(&self) -> bool {
        matches!(self, Type::I8 | Type::I16 | Type::I32 | Type::I64 | Type::Isize
            | Type::U8 | Type::U16 | Type::U32 | Type::U64 | Type::Usize)
    }
    pub fn is_float(&self) -> bool {
        matches!(self, Type::F32 | Type::F64)
    }
    pub fn strip_ref(&self) -> &Type {
        match self {
            Type::Ref(inner, _) => inner.strip_ref(),
            other => other,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Block {
    pub stmts: Vec<Stmt>,
    pub tail: Option<Box<Expr>>,
}

#[derive(Clone, Debug)]
pub enum Stmt {
    Let { pat: Pat, ty: Option<Type>, init: Option<Expr> },
    Expr(Expr),
    Item(Item),
}

#[derive(Clone, Debug)]
pub enum Pat {
    Wild,
    Ident { name: String, is_mut: bool },
    Lit(Lit),
    Range(Lit, Lit, bool),
    Tuple(Vec<Pat>),
    Variant { path: Vec<String>, fields: Vec<(Option<String>, Pat)> },
    Or(Vec<Pat>),
}

#[derive(Clone, Debug)]
pub enum Lit {
    Int(i128, Option<String>),
    Float(f64, Option<String>),
    Bool(bool),
    Char(char),
    Str(String),
}

#[derive(Clone, Debug)]
pub struct MatchArm {
    pub pat: Pat,
    pub guard: Option<Expr>,
    pub body: Expr,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BinOp {
    Add, Sub, Mul, Div, Rem,
    BitAnd, BitOr, BitXor, Shl, Shr,
    And, Or,
    Eq, Ne, Lt, Le, Gt, Ge,
    Assign, AddAssign, SubAssign, MulAssign, DivAssign, RemAssign,
    BitAndAssign, BitOrAssign, BitXorAssign, ShlAssign, ShrAssign,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UnOp {
    Neg, Not, Deref, Ref, RefMut,
}

#[derive(Clone, Debug)]
pub enum Expr {
    Lit(Lit),
    Path(Vec<String>, Vec<Type>),
    Block(Block),
    Bin { op: BinOp, left: Box<Expr>, right: Box<Expr> },
    Un { op: UnOp, expr: Box<Expr> },
    Cast { expr: Box<Expr>, ty: Type },
    Call { callee: Box<Expr>, args: Vec<Expr> },
    MethodCall { receiver: Box<Expr>, method: String, turbofish: Vec<Type>, args: Vec<Expr> },
    MacroCall { name: String, args: Vec<Expr> },
    Field { base: Box<Expr>, field: String },
    Index { base: Box<Expr>, index: Box<Expr> },
    Tuple(Vec<Expr>),
    Array(Vec<Expr>),
    ArrayRepeat(Box<Expr>, Box<Expr>),
    StructLit { path: Vec<String>, fields: Vec<(String, Expr)> },
    Range { start: Option<Box<Expr>>, end: Option<Box<Expr>>, inclusive: bool },
    If { cond: Box<Expr>, then_b: Block, else_b: Option<Box<Expr>> },
    IfLet { pat: Pat, expr: Box<Expr>, then_b: Block, else_b: Option<Box<Expr>> },
    While { cond: Box<Expr>, body: Block },
    WhileLet { pat: Pat, expr: Box<Expr>, body: Block },
    Loop { body: Block },
    For { pat: Pat, iter: Box<Expr>, body: Block },
    Match { expr: Box<Expr>, arms: Vec<MatchArm> },
    Return(Option<Box<Expr>>),
    Break(Option<Box<Expr>>),
    Continue,
    Try(Box<Expr>),
    Await(Box<Expr>),
    AsyncBlock(Block),
    Closure { params: Vec<(String, Option<Type>)>, body: Box<Expr> },
}

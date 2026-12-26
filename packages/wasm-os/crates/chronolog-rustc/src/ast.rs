//! Rust AST types for `chronolog-rustc`'s Rust 1.90 parser and CFG/NLL borrow checker.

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
    Const,
    TypeAlias,
    Mod { name: String, items: Vec<Item> },
    Use,
    ExternBlock,
    MacroItem,
}

#[derive(Clone, Debug)]
pub struct FnItem {
    pub name: String,
    pub params: Vec<Param>,
    pub ret_ty: Type,
    pub body: Option<Block>,
}

#[derive(Clone, Debug)]
pub struct Param {
    pub pat: Pat,
    pub name: String,
    pub ty: Type,
    pub is_mut: bool,
    pub is_self: bool,
}

#[derive(Clone, Debug)]
pub struct StructItem {
    pub attrs: Vec<Attr>,
    pub name: String,
}

#[derive(Clone, Debug)]
pub struct EnumItem {
    pub attrs: Vec<Attr>,
    pub name: String,
}

#[derive(Clone, Debug)]
pub struct ImplItem {
    pub target_ty: Type,
    pub methods: Vec<FnItem>,
}

#[derive(Clone, Debug)]
pub struct TraitItem {
    pub methods: Vec<FnItem>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Type {
    Unit,
    Bool,
    Char,
    I8, I16, I32, I64, I128, Isize,
    U8, U16, U32, U64, U128, Usize,
    F32, F64,
    Str,
    String,
    Ref(Box<Type>, bool),
    RawPtr(Box<Type>, bool),
    Slice(Box<Type>),
    Array(Box<Type>),
    Tuple(Vec<Type>),
    Named(String, Vec<Type>),
    DynTrait(String),
    ImplTrait(String),
    FnPtr,
    Never,
    Infer,
}

impl Type {
    pub fn strip_ref(&self) -> &Type {
        match self {
            Type::Ref(inner, _) | Type::RawPtr(inner, _) => inner.strip_ref(),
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
    LetElse { pat: Pat, ty: Option<Type>, init: Expr, else_b: Block },
    Expr(Expr),
    Item(Item),
}

#[derive(Clone, Debug)]
pub enum Pat {
    Wild,
    Ident { name: String, is_mut: bool, by_ref: bool },
    Lit,
    Tuple(Vec<Pat>),
    Slice(Vec<Pat>),
    Variant { fields: Vec<Pat> },
    Or(Vec<Pat>),
    Bind { name: String, is_mut: bool, sub: Box<Pat> },
}

#[derive(Clone, Debug)]
pub enum Lit {
    Int,
    Float,
    Bool,
    Char,
    Str,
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
    Path(Vec<String>),
    Block(Block),
    Bin { op: BinOp, left: Box<Expr>, right: Box<Expr> },
    Un { op: UnOp, expr: Box<Expr> },
    Cast { expr: Box<Expr>, ty: Type },
    Call { callee: Box<Expr>, args: Vec<Expr> },
    MethodCall { receiver: Box<Expr>, method: String, args: Vec<Expr> },
    MacroCall { name: String, args: Vec<Expr> },
    Field { base: Box<Expr> },
    Index { base: Box<Expr>, index: Box<Expr> },
    Tuple(Vec<Expr>),
    Array(Vec<Expr>),
    ArrayRepeat(Box<Expr>, Box<Expr>),
    StructLit { path: Vec<String>, fields: Vec<Expr>, rest: Option<Box<Expr>> },
    Range { start: Option<Box<Expr>>, end: Option<Box<Expr>> },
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
    Closure { is_move: bool, params: Vec<(Pat, Option<Type>)>, body: Box<Expr> },
}

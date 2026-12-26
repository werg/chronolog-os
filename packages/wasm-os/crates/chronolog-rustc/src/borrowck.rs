//! Rust ownership, mutability, and borrow checker (`E0382`, `E0384`, `E0596`, `E0499`, `E0502`).
//!
//! Runs after parsing & macro expansion and before C11 codegen:
//! - Tracks `Copy` vs move semantics (primitives, shared refs, `#[derive(Copy)]` types vs
//!   `String`, `Vec`, `HashMap`, `Box`, and structs/enums containing move types).
//! - Rejects use-after-move (`E0382`), mutation of immutable bindings (`E0384`),
//!   mutable borrow of immutable bindings (`E0596`), simultaneous mutable borrows (`E0499`),
//!   and conflicting mutable + immutable borrows (`E0502`).

use crate::ast::*;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug)]
struct VarInfo {
    ty: Type,
    is_mut: bool,
    moved: bool,
    imm_borrows: usize,
    mut_borrowed: bool,
}

pub struct BorrowChecker {
    copy_types: BTreeSet<String>,
    fn_sigs: BTreeMap<String, (Vec<Type>, Type)>,
    method_sigs: BTreeMap<(String, String), (bool, Vec<Type>, Type)>, // (wants_mut_self, param_tys, ret)
    scopes: Vec<BTreeMap<String, VarInfo>>,
    /// Active borrows introduced by `let r = &x` / `let r = &mut x` in each scope: `(ref_var, target_var, is_mut)`
    scope_borrows: Vec<Vec<(String, String, bool)>>,
}

impl BorrowChecker {
    pub fn check(crates: &[(&str, Crate)]) -> Result<(), String> {
        let mut bc = BorrowChecker {
            copy_types: BTreeSet::new(),
            fn_sigs: BTreeMap::new(),
            method_sigs: BTreeMap::new(),
            scopes: Vec::new(),
            scope_borrows: Vec::new(),
        };
        for (prefix, cr) in crates {
            bc.collect_items(prefix, &cr.items);
        }
        for (_, cr) in crates {
            bc.check_items(&cr.items)?;
        }
        Ok(())
    }

    fn collect_items(&mut self, prefix: &str, items: &[Item]) {
        for item in items {
            match item {
                Item::Struct(s) => {
                    if has_derive(&s.attrs, "Copy") {
                        self.copy_types.insert(s.name.clone());
                    }
                }
                Item::Enum(e) => {
                    if has_derive(&e.attrs, "Copy") {
                        self.copy_types.insert(e.name.clone());
                    }
                }
                Item::Fn(f) => {
                    let ptys: Vec<Type> = f.params.iter().map(|p| p.ty.clone()).collect();
                    let qname = if prefix.is_empty() { f.name.clone() } else { format!("{prefix}__{}", f.name) };
                    self.fn_sigs.insert(qname, (ptys.clone(), f.ret_ty.clone()));
                    if !prefix.is_empty() {
                        self.fn_sigs.entry(f.name.clone()).or_insert((ptys, f.ret_ty.clone()));
                    }
                }
                Item::Impl(imp) => {
                    if let Type::Named(tname, _) = &imp.target_ty {
                        for m in &imp.methods {
                            let wants_mut = m.params.first().is_some_and(|p| p.is_self && matches!(p.ty, Type::Ref(_, true)));
                            let ptys: Vec<Type> = m.params.iter().skip(usize::from(m.params.first().is_some_and(|p| p.is_self)))
                                .map(|p| p.ty.clone()).collect();
                            self.method_sigs.insert((tname.clone(), m.name.clone()), (wants_mut, ptys, m.ret_ty.clone()));
                        }
                    }
                }
                Item::Mod { name, items } => {
                    let sub = if prefix.is_empty() { name.clone() } else { format!("{prefix}__{name}") };
                    self.collect_items(&sub, items);
                }
                _ => {}
            }
        }
    }

    fn check_items(&mut self, items: &[Item]) -> Result<(), String> {
        for item in items {
            match item {
                Item::Fn(f) => self.check_fn(f, None)?,
                Item::Impl(imp) => {
                    for m in &imp.methods {
                        self.check_fn(m, Some(&imp.target_ty))?;
                    }
                }
                Item::Mod { items, .. } => self.check_items(items)?,
                _ => {}
            }
        }
        Ok(())
    }

    fn check_fn(&mut self, f: &FnItem, self_ty: Option<&Type>) -> Result<(), String> {
        self.push_scope();
        for p in &f.params {
            let mut ty = p.ty.clone();
            if let Some(st) = self_ty {
                if matches!(&ty, Type::Named(n, _) if n == "Self") {
                    ty = st.clone();
                } else if let Type::Ref(inner, m) = &ty {
                    if matches!(inner.as_ref(), Type::Named(n, _) if n == "Self") {
                        ty = Type::Ref(Box::new(st.clone()), *m);
                    }
                }
            }
            let is_mut = p.is_mut || matches!(&ty, Type::Ref(_, true));
            self.bind(&p.name, ty, is_mut);
        }
        self.check_block(&f.body)?;
        self.pop_scope();
        Ok(())
    }

    fn push_scope(&mut self) {
        self.scopes.push(BTreeMap::new());
        self.scope_borrows.push(Vec::new());
    }

    fn pop_scope(&mut self) {
        if let Some(borrows) = self.scope_borrows.pop() {
            for (_, target, is_mut) in borrows {
                if let Some(v) = self.lookup_mut(&target) {
                    if is_mut {
                        v.mut_borrowed = false;
                    } else {
                        v.imm_borrows = v.imm_borrows.saturating_sub(1);
                    }
                }
            }
        }
        self.scopes.pop();
    }

    fn bind(&mut self, name: &str, ty: Type, is_mut: bool) {
        if name == "_" {
            return;
        }
        if let Some(sc) = self.scopes.last_mut() {
            sc.insert(name.to_string(), VarInfo {
                ty,
                is_mut,
                moved: false,
                imm_borrows: 0,
                mut_borrowed: false,
            });
        }
    }

    fn lookup(&self, name: &str) -> Option<&VarInfo> {
        for sc in self.scopes.iter().rev() {
            if let Some(v) = sc.get(name) {
                return Some(v);
            }
        }
        None
    }

    fn lookup_mut(&mut self, name: &str) -> Option<&mut VarInfo> {
        for sc in self.scopes.iter_mut().rev() {
            if let Some(v) = sc.get_mut(name) {
                return Some(v);
            }
        }
        None
    }

    fn is_copy(&self, ty: &Type) -> bool {
        match ty {
            Type::Unit | Type::Bool | Type::Char | Type::Str
            | Type::I8 | Type::I16 | Type::I32 | Type::I64 | Type::Isize
            | Type::U8 | Type::U16 | Type::U32 | Type::U64 | Type::Usize
            | Type::F32 | Type::F64 | Type::Infer => true,
            Type::Ref(_, false) => true,
            Type::Ref(_, true) => false,
            Type::Tuple(elems) => elems.iter().all(|e| self.is_copy(e)),
            Type::Array(elem, _) => self.is_copy(elem),
            Type::String | Type::Slice(_) | Type::DynTrait(_) => false,
            Type::Named(name, args) => match name.as_str() {
                "Vec" | "HashMap" | "BTreeMap" | "HashSet" | "Box" | "String" | "Rc" | "Arc" | "Mutex" | "RefCell" => false,
                "Option" | "Result" => args.iter().all(|a| self.is_copy(a)),
                _ => self.copy_types.contains(name),
            },
        }
    }

    fn check_block(&mut self, block: &Block) -> Result<Type, String> {
        self.push_scope();
        for stmt in &block.stmts {
            match stmt {
                Stmt::Let { pat, ty, init } => {
                    let mut borrow_rec: Option<(String, bool)> = None;
                    let init_ty = if let Some(expr) = init {
                        if let Expr::Un { op: UnOp::Ref, expr: inner } = expr {
                            if let Expr::Path(p, _) = inner.as_ref() {
                                if p.len() == 1 {
                                    borrow_rec = Some((p[0].clone(), false));
                                }
                            }
                        } else if let Expr::Un { op: UnOp::RefMut, expr: inner } = expr {
                            if let Expr::Path(p, _) = inner.as_ref() {
                                if p.len() == 1 {
                                    borrow_rec = Some((p[0].clone(), true));
                                }
                            }
                        }
                        self.check_expr(expr, borrow_rec.is_none())?
                    } else {
                        Type::Infer
                    };
                    let final_ty = ty.clone().unwrap_or(init_ty);
                    if let Some((target, is_mut)) = borrow_rec {
                        self.record_borrow(&target, is_mut)?;
                        if let Pat::Ident { name, .. } = pat {
                            if let Some(sb) = self.scope_borrows.last_mut() {
                                sb.push((name.clone(), target, is_mut));
                            }
                        }
                    }
                    self.bind_pat(pat, &final_ty);
                }
                Stmt::Expr(e) => {
                    self.check_expr(e, false)?;
                }
                Stmt::Item(it) => {
                    self.check_items(std::slice::from_ref(it))?;
                }
            }
        }
        let ret = if let Some(tail) = &block.tail {
            self.check_expr(tail, true)?
        } else {
            Type::Unit
        };
        self.pop_scope();
        Ok(ret)
    }

    fn bind_pat(&mut self, pat: &Pat, ty: &Type) {
        match pat {
            Pat::Ident { name, is_mut } => self.bind(name, ty.clone(), *is_mut),
            Pat::Tuple(ps) => {
                let elems = if let Type::Tuple(ts) = ty { ts.as_slice() } else { &[] };
                for (i, p) in ps.iter().enumerate() {
                    self.bind_pat(p, elems.get(i).unwrap_or(&Type::Infer));
                }
            }
            Pat::Variant { fields, .. } => {
                for (_, p) in fields {
                    self.bind_pat(p, &Type::Infer);
                }
            }
            _ => {}
        }
    }

    fn record_borrow(&mut self, name: &str, is_mut: bool) -> Result<(), String> {
        let Some(v) = self.lookup_mut(name) else { return Ok(()) };
        if v.moved {
            return Err(format!("error[E0382]: borrow of moved value: `{name}`"));
        }
        if is_mut {
            if !v.is_mut {
                return Err(format!("error[E0596]: cannot borrow `{name}` as mutable, as it is not declared as mutable"));
            }
            if v.mut_borrowed {
                return Err(format!("error[E0499]: cannot borrow `{name}` as mutable more than once at a time"));
            }
            if v.imm_borrows > 0 {
                return Err(format!("error[E0502]: cannot borrow `{name}` as mutable because it is also borrowed as immutable"));
            }
            v.mut_borrowed = true;
        } else {
            if v.mut_borrowed {
                return Err(format!("error[E0502]: cannot borrow `{name}` as immutable because it is also borrowed as mutable"));
            }
            v.imm_borrows += 1;
        }
        Ok(())
    }

    fn check_expr(&mut self, expr: &Expr, by_value: bool) -> Result<Type, String> {
        match expr {
            Expr::Lit(Lit::Int(..)) => Ok(Type::I64),
            Expr::Lit(Lit::Float(..)) => Ok(Type::F64),
            Expr::Lit(Lit::Bool(_)) => Ok(Type::Bool),
            Expr::Lit(Lit::Char(_)) => Ok(Type::Char),
            Expr::Lit(Lit::Str(_)) => Ok(Type::Str),
            Expr::Path(segs, _) => {
                if segs.len() == 1 {
                    let name = &segs[0];
                    if let Some(info) = self.lookup(name).cloned() {
                        if info.moved {
                            return Err(format!("error[E0382]: use of moved value: `{name}`"));
                        }
                        if by_value && !self.is_copy(&info.ty) {
                            if info.imm_borrows > 0 || info.mut_borrowed {
                                return Err(format!("error[E0505]: cannot move out of `{name}` because it is borrowed"));
                            }
                            if let Some(v) = self.lookup_mut(name) {
                                v.moved = true;
                            }
                        }
                        return Ok(info.ty);
                    }
                }
                Ok(Type::Infer)
            }
            Expr::Un { op, expr: inner } => match op {
                UnOp::Ref => {
                    if let Expr::Path(p, _) = inner.as_ref() {
                        if p.len() == 1 {
                            if let Some(v) = self.lookup(&p[0]) {
                                if v.moved {
                                    return Err(format!("error[E0382]: borrow of moved value: `{}`", p[0]));
                                }
                                if v.mut_borrowed {
                                    return Err(format!("error[E0502]: cannot borrow `{}` as immutable because it is also borrowed as mutable", p[0]));
                                }
                                return Ok(Type::Ref(Box::new(v.ty.clone()), false));
                            }
                        }
                    }
                    let t = self.check_expr(inner, false)?;
                    Ok(Type::Ref(Box::new(t), false))
                }
                UnOp::RefMut => {
                    if let Expr::Path(p, _) = inner.as_ref() {
                        if p.len() == 1 {
                            if let Some(v) = self.lookup(&p[0]) {
                                if v.moved {
                                    return Err(format!("error[E0382]: borrow of moved value: `{}`", p[0]));
                                }
                                if !v.is_mut {
                                    return Err(format!("error[E0596]: cannot borrow `{}` as mutable, as it is not declared as mutable", p[0]));
                                }
                                if v.mut_borrowed {
                                    return Err(format!("error[E0499]: cannot borrow `{}` as mutable more than once at a time", p[0]));
                                }
                                if v.imm_borrows > 0 {
                                    return Err(format!("error[E0502]: cannot borrow `{}` as mutable because it is also borrowed as immutable", p[0]));
                                }
                                return Ok(Type::Ref(Box::new(v.ty.clone()), true));
                            }
                        }
                    }
                    let t = self.check_expr(inner, false)?;
                    Ok(Type::Ref(Box::new(t), true))
                }
                UnOp::Deref => {
                    let t = self.check_expr(inner, false)?;
                    Ok(t.strip_ref().clone())
                }
                _ => self.check_expr(inner, false),
            },
            Expr::Bin { op, left, right } => {
                let is_assign = matches!(
                    op,
                    BinOp::Assign | BinOp::AddAssign | BinOp::SubAssign | BinOp::MulAssign
                    | BinOp::DivAssign | BinOp::RemAssign | BinOp::BitAndAssign
                    | BinOp::BitOrAssign | BinOp::BitXorAssign | BinOp::ShlAssign | BinOp::ShrAssign
                );
                if is_assign {
                    let rt = self.check_expr(right, true)?;
                    if let Some(root) = root_ident(left) {
                        if let Some(v) = self.lookup_mut(root) {
                            if !v.is_mut && !matches!(v.ty, Type::Ref(_, true)) {
                                return Err(format!("error[E0384]: cannot assign twice to immutable variable `{root}`"));
                            }
                            if v.imm_borrows > 0 || v.mut_borrowed {
                                return Err(format!("error[E0506]: cannot assign to `{root}` because it is borrowed"));
                            }
                            if *op == BinOp::Assign && matches!(left.as_ref(), Expr::Path(p, _) if p.len() == 1) {
                                v.moved = false; // re-initialization un-moves the variable
                            }
                        }
                    }
                    let _ = rt;
                    Ok(Type::Unit)
                } else {
                    let lt = self.check_expr(left, false)?;
                    let _ = self.check_expr(right, false)?;
                    if matches!(op, BinOp::Eq | BinOp::Ne | BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge | BinOp::And | BinOp::Or) {
                        Ok(Type::Bool)
                    } else {
                        Ok(lt)
                    }
                }
            }
            Expr::Call { callee, args } => {
                let mut ret = Type::Infer;
                let mut param_tys: Vec<Type> = Vec::new();
                if let Expr::Path(segs, _) = callee.as_ref() {
                    let joined = segs.join("::");
                    if joined == "String::from" || joined == "String::new" {
                        ret = Type::String;
                    } else if joined == "Vec::new" || joined == "Vec::with_capacity" {
                        ret = Type::Named("Vec".into(), vec![Type::Infer]);
                    } else if joined == "HashMap::new" || joined == "std::collections::HashMap::new" {
                        ret = Type::Named("HashMap".into(), vec![Type::Infer, Type::Infer]);
                    } else if joined == "Box::new" {
                        ret = Type::Named("Box".into(), vec![Type::Infer]);
                    } else if let Some((pt, rt)) = self.fn_sigs.get(segs.last().map(String::as_str).unwrap_or("")) {
                        param_tys = pt.clone();
                        ret = rt.clone();
                    }
                }
                // Detect simultaneous `&mut x, &mut x` or `&x, &mut x` in the same call!
                let mut call_mut: BTreeSet<String> = BTreeSet::new();
                let mut call_imm: BTreeSet<String> = BTreeSet::new();
                for (i, a) in args.iter().enumerate() {
                    if let Expr::Un { op: UnOp::RefMut, expr: inner } = a {
                        if let Some(root) = root_ident(inner) {
                            if !call_mut.insert(root.to_string()) {
                                return Err(format!("error[E0499]: cannot borrow `{root}` as mutable more than once at a time"));
                            }
                            if call_imm.contains(root) {
                                return Err(format!("error[E0502]: cannot borrow `{root}` as mutable because it is also borrowed as immutable"));
                            }
                        }
                    } else if let Expr::Un { op: UnOp::Ref, expr: inner } = a {
                        if let Some(root) = root_ident(inner) {
                            if call_mut.contains(root) {
                                return Err(format!("error[E0502]: cannot borrow `{root}` as immutable because it is also borrowed as mutable"));
                            }
                            call_imm.insert(root.to_string());
                        }
                    }
                    let wants_ref = param_tys.get(i).is_some_and(|t| matches!(t, Type::Ref(..)));
                    self.check_expr(a, !wants_ref)?;
                }
                Ok(ret)
            }
            Expr::MethodCall { receiver, method, args, .. } => {
                let mutating = matches!(
                    method.as_str(),
                    "push" | "pop" | "push_str" | "clear" | "insert" | "remove" | "sort" | "reverse" | "extend"
                );
                let consuming = matches!(method.as_str(), "into_iter" | "into_bytes");
                let rty = self.check_expr(receiver, consuming)?;
                let mut wants_mut = mutating;
                if let Type::Named(tn, _) = rty.strip_ref() {
                    if let Some((wm, _, _)) = self.method_sigs.get(&(tn.clone(), method.clone())) {
                        wants_mut = *wm;
                    }
                }
                if wants_mut {
                    if let Some(root) = root_ident(receiver) {
                        if let Some(v) = self.lookup(root) {
                            if !v.is_mut && !matches!(v.ty, Type::Ref(_, true)) {
                                return Err(format!("error[E0596]: cannot borrow `{root}` as mutable, as it is not declared as mutable"));
                            }
                        }
                    }
                }
                for a in args {
                    self.check_expr(a, !matches!(method.as_str(), "get" | "contains" | "contains_key" | "starts_with" | "ends_with"))?;
                }
                match method.as_str() {
                    "clone" => Ok(rty.strip_ref().clone()),
                    "to_string" | "to_owned" => Ok(Type::String),
                    "len" => Ok(Type::Usize),
                    "is_empty" | "contains" | "contains_key" => Ok(Type::Bool),
                    _ => Ok(Type::Infer),
                }
            }
            Expr::MacroCall { args, .. } => {
                // Standard formatting/assertion macros borrow their arguments rather than moving them
                for a in args {
                    self.check_expr(a, false)?;
                }
                Ok(Type::Infer)
            }
            Expr::Block(b) => self.check_block(b),
            Expr::If { cond, then_b, else_b } => {
                self.check_expr(cond, false)?;
                let saved = self.scopes.clone();
                let t = self.check_block(then_b)?;
                let after_then = self.scopes.clone();
                if let Some(eb) = else_b {
                    self.scopes = saved;
                    let _ = self.check_expr(eb, by_value)?;
                    // A variable moved in either branch is treated as moved after the if
                    merge_moves(&mut self.scopes, &after_then);
                } else {
                    self.scopes = after_then;
                }
                Ok(t)
            }
            Expr::IfLet { pat, expr, then_b, else_b } => {
                let et = self.check_expr(expr, false)?;
                self.push_scope();
                self.bind_pat(pat, &et);
                let t = self.check_block(then_b)?;
                self.pop_scope();
                if let Some(eb) = else_b {
                    self.check_expr(eb, by_value)?;
                }
                Ok(t)
            }
            Expr::While { cond, body } => {
                self.check_expr(cond, false)?;
                self.check_block(body)?;
                Ok(Type::Unit)
            }
            Expr::WhileLet { pat, expr, body } => {
                let et = self.check_expr(expr, false)?;
                self.push_scope();
                self.bind_pat(pat, &et);
                self.check_block(body)?;
                self.pop_scope();
                Ok(Type::Unit)
            }
            Expr::Loop { body } => {
                self.check_block(body)?;
                Ok(Type::Unit)
            }
            Expr::For { pat, iter, body } => {
                let _ = self.check_expr(iter, false)?;
                self.push_scope();
                self.bind_pat(pat, &Type::Infer);
                self.check_block(body)?;
                self.pop_scope();
                Ok(Type::Unit)
            }
            Expr::Match { expr, arms } => {
                let et = self.check_expr(expr, false)?;
                let mut res = Type::Infer;
                for arm in arms {
                    self.push_scope();
                    self.bind_pat(&arm.pat, &et);
                    if let Some(g) = &arm.guard {
                        self.check_expr(g, false)?;
                    }
                    res = self.check_expr(&arm.body, by_value)?;
                    self.pop_scope();
                }
                Ok(res)
            }
            Expr::Return(e) | Expr::Break(e) => {
                if let Some(v) = e {
                    self.check_expr(v, true)?;
                }
                Ok(Type::Unit)
            }
            Expr::Continue => Ok(Type::Unit),
            Expr::Try(inner) | Expr::Await(inner) => self.check_expr(inner, true),
            Expr::AsyncBlock(b) => self.check_block(b),
            Expr::Cast { expr, ty } => {
                self.check_expr(expr, false)?;
                Ok(ty.clone())
            }
            Expr::Field { base, .. } => {
                self.check_expr(base, false)?;
                Ok(Type::Infer)
            }
            Expr::Index { base, index } => {
                self.check_expr(base, false)?;
                self.check_expr(index, false)?;
                Ok(Type::Infer)
            }
            Expr::Tuple(es) => {
                let mut ts = Vec::new();
                for e in es {
                    ts.push(self.check_expr(e, true)?);
                }
                Ok(Type::Tuple(ts))
            }
            Expr::Array(es) => {
                let mut et = Type::Infer;
                for e in es {
                    et = self.check_expr(e, true)?;
                }
                Ok(Type::Named("Vec".into(), vec![et]))
            }
            Expr::ArrayRepeat(v, c) => {
                let vt = self.check_expr(v, false)?;
                self.check_expr(c, false)?;
                Ok(Type::Named("Vec".into(), vec![vt]))
            }
            Expr::StructLit { path, fields } => {
                for (_, f) in fields {
                    self.check_expr(f, true)?;
                }
                Ok(Type::Named(path.last().cloned().unwrap_or_default(), vec![]))
            }
            Expr::Range { start, end, .. } => {
                if let Some(s) = start {
                    self.check_expr(s, false)?;
                }
                if let Some(e) = end {
                    self.check_expr(e, false)?;
                }
                Ok(Type::Infer)
            }
            Expr::Closure { params, body } => {
                self.push_scope();
                for (n, t) in params {
                    self.bind(n, t.clone().unwrap_or(Type::Infer), false);
                }
                let rt = self.check_expr(body, true)?;
                self.pop_scope();
                Ok(rt)
            }
        }
    }
}

fn root_ident(expr: &Expr) -> Option<&str> {
    match expr {
        Expr::Path(p, _) if p.len() == 1 => Some(p[0].as_str()),
        Expr::Field { base, .. } | Expr::Index { base, .. } => root_ident(base),
        Expr::Un { op: UnOp::Deref, expr } => root_ident(expr),
        _ => None,
    }
}

fn has_derive(attrs: &[Attr], trait_name: &str) -> bool {
    attrs.iter().any(|a| a.name == "derive" && a.args.iter().any(|t| t == trait_name))
}

fn merge_moves(dst: &mut [BTreeMap<String, VarInfo>], other: &[BTreeMap<String, VarInfo>]) {
    for (d, o) in dst.iter_mut().zip(other.iter()) {
        for (k, ov) in o {
            if ov.moved {
                if let Some(dv) = d.get_mut(k) {
                    dv.moved = true;
                }
            }
        }
    }
}

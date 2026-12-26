//! CFG-based Non-Lexical Lifetime (NLL) & Lifetime Borrow Checker for `chronolog-rustc`.
//!
//! Builds an explicit Control Flow Graph (CFG) per function, runs a backward liveness fixpoint
//! to compute Non-Lexical Lifetimes (borrows end immediately after their last use), and runs a
//! forward dataflow fixpoint across branches and loops to check:
//! - `E0382`: use or borrow of moved value (including conditional and cross-iteration loop moves)
//! - `E0384`: assignment to immutable variable (while allowing first-init of `let x;`)
//! - `E0499`: simultaneous mutable borrows (in calls or via live NLL loans)
//! - `E0502`: conflicting mutable and immutable borrows (in calls or via live NLL loans)
//! - `E0505`: moving out of a value while a borrow is still live
//! - `E0506`: assigning to a value while a borrow is still live
//! - `E0515`: returning a reference to a local variable or by-value parameter (direct or via ref var)
//! - `E0596`: mutable borrow or mutating method call on an immutable binding
//! - `E0597`: local variable dropped while still borrowed by a live outer reference

use crate::ast::*;
use std::collections::{BTreeMap, BTreeSet};

type BlockId = usize;
type VarId = usize;

#[derive(Clone, Debug)]
struct VarMeta {
    name: String,
    ty: Type,
    is_mut: bool,
    is_param: bool,
    is_ref_param: bool,
}

#[derive(Clone, Debug)]
enum CfgStmt {
    Declare(VarId),
    Init(VarId),
    Use { var: VarId, by_value: bool },
    Borrow { holder: Option<VarId>, target: VarId, is_mut: bool },
    PropagateLoans { dst: VarId, src: VarId },
    CallBorrows(Vec<(VarId, bool)>),
    Assign { target: VarId, is_deref_or_field: bool, full_reinit: bool },
    MutMethod { target: VarId },
    ReturnRef { expr_var: Option<VarId>, direct_target: Option<VarId> },
    StorageDead(VarId),
}

#[derive(Clone, Debug)]
enum Terminator {
    Goto(BlockId),
    Switch(Vec<BlockId>),
    Return,
    Unreachable,
}

impl Terminator {
    fn successors(&self) -> &[BlockId] {
        match self {
            Terminator::Goto(b) => std::slice::from_ref(b),
            Terminator::Switch(bs) => bs.as_slice(),
            Terminator::Return | Terminator::Unreachable => &[],
        }
    }
}

#[derive(Clone, Debug)]
struct BasicBlock {
    stmts: Vec<CfgStmt>,
    term: Terminator,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum InitState {
    Uninit,
    Init,
    MaybeMoved,
    Moved,
}

impl InitState {
    fn join(a: InitState, b: InitState) -> InitState {
        use InitState::*;
        match (a, b) {
            (x, y) if x == y => x,
            (Moved, _) | (_, Moved) | (MaybeMoved, _) | (_, MaybeMoved) => MaybeMoved,
            (Uninit, Init) | (Init, Uninit) => Uninit,
            _ => MaybeMoved,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Default)]
struct FlowState {
    vars: BTreeMap<VarId, InitState>,
    /// Active loans: `(holder_ref_var, target_var, is_mut)`
    loans: BTreeSet<(VarId, VarId, bool)>,
}

impl FlowState {
    fn join_from(&mut self, other: &FlowState) -> bool {
        let mut changed = false;
        for (&v, &st) in &other.vars {
            match self.vars.get_mut(&v) {
                Some(cur) => {
                    let joined = InitState::join(*cur, st);
                    if joined != *cur {
                        *cur = joined;
                        changed = true;
                    }
                }
                None => {
                    self.vars.insert(v, st);
                    changed = true;
                }
            }
        }
        for &loan in &other.loans {
            if self.loans.insert(loan) {
                changed = true;
            }
        }
        changed
    }
}

pub struct BorrowChecker {
    copy_types: BTreeSet<String>,
    defined_types: BTreeSet<String>,
    fn_sigs: BTreeMap<String, (Vec<Type>, Type)>,
    method_sigs: BTreeMap<(String, String), (bool, Vec<Type>, Type)>,
}

impl BorrowChecker {
    pub fn check(crates: &[(&str, Crate)]) -> Result<(), String> {
        let mut bc = BorrowChecker {
            copy_types: BTreeSet::new(),
            defined_types: BTreeSet::new(),
            fn_sigs: BTreeMap::new(),
            method_sigs: BTreeMap::new(),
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
                    self.defined_types.insert(s.name.clone());
                    if has_derive(&s.attrs, "Copy") {
                        self.copy_types.insert(s.name.clone());
                    }
                }
                Item::Enum(e) => {
                    self.defined_types.insert(e.name.clone());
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
                            let ptys: Vec<Type> = m.params.iter()
                                .skip(usize::from(m.params.first().is_some_and(|p| p.is_self)))
                                .map(|p| p.ty.clone())
                                .collect();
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
                Item::Trait(tr) => {
                    for m in &tr.methods {
                        self.check_fn(m, None)?;
                    }
                }
                Item::Mod { items, .. } => self.check_items(items)?,
                _ => {}
            }
        }
        Ok(())
    }

    fn is_copy(&self, ty: &Type) -> bool {
        match ty {
            Type::Unit | Type::Bool | Type::Char | Type::Str | Type::Never
            | Type::I8 | Type::I16 | Type::I32 | Type::I64 | Type::I128 | Type::Isize
            | Type::U8 | Type::U16 | Type::U32 | Type::U64 | Type::U128 | Type::Usize
            | Type::F32 | Type::F64 | Type::FnPtr | Type::RawPtr(..) | Type::Infer => true,
            // `&T` is Copy; `&mut T` supports implicit reborrowing in Rust so don't false-move on pass
            Type::Ref(_, _) => true,
            Type::Tuple(elems) => elems.iter().all(|e| self.is_copy(e)),
            Type::Array(elem) => self.is_copy(elem),
            Type::String | Type::Slice(_) | Type::DynTrait(_) | Type::ImplTrait(_) => false,
            Type::Named(name, args) => match name.as_str() {
                "Vec" | "HashMap" | "BTreeMap" | "HashSet" | "BTreeSet" | "VecDeque"
                | "Box" | "String" | "Rc" | "Arc" | "Mutex" | "RefCell" | "File"
                | "PathBuf" | "BufReader" | "BufWriter" | "OsString" | "CString" => false,
                "Option" | "Result" => args.iter().all(|a| self.is_copy(a)),
                _ => {
                    if self.copy_types.contains(name) {
                        true
                    } else if self.defined_types.contains(name) {
                        false
                    } else {
                        // External type whose Copy impl we cannot see: avoid false positives
                        true
                    }
                }
            },
        }
    }

    fn check_fn(&mut self, f: &FnItem, self_ty: Option<&Type>) -> Result<(), String> {
        let Some(ref body) = f.body else {
            return Ok(());
        };
        let mut builder = CfgBuilder {
            bc: self,
            blocks: vec![BasicBlock { stmts: Vec::new(), term: Terminator::Return }],
            cur: 0,
            vars: Vec::new(),
            scopes: vec![BTreeMap::new()],
            scope_vars: vec![Vec::new()],
            loop_stack: Vec::new(),
            fn_ret_has_ref: type_has_ref(&f.ret_ty),
            nested_items: Vec::new(),
        };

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
            let is_ref_param = matches!(&ty, Type::Ref(..) | Type::RawPtr(..));
            let is_mut = p.is_mut || matches!(&ty, Type::Ref(_, true));
            if matches!(p.pat, Pat::Ident { .. }) {
                let vid = builder.new_var(&p.name, ty, is_mut, true, is_ref_param);
                builder.emit(CfgStmt::Declare(vid));
                builder.emit(CfgStmt::Init(vid));
            } else {
                builder.bind_pat_param(&p.pat, &ty, is_ref_param);
            }
        }

        let tail_expr_info = builder.lower_block_with_tail_info(body);
        if let Some((expr_var, direct_target)) = tail_expr_info {
            if builder.fn_ret_has_ref || direct_target.is_some() {
                builder.emit(CfgStmt::ReturnRef { expr_var, direct_target });
            }
        }
        builder.pop_scope_emit_dead();
        builder.set_term_if_open(Terminator::Return);

        let nested = std::mem::take(&mut builder.nested_items);
        let blocks = builder.blocks;
        let vars = builder.vars;

        self.analyze_cfg(&blocks, &vars)?;
        self.check_items(&nested)?;
        Ok(())
    }

    fn analyze_cfg(&self, blocks: &[BasicBlock], vars: &[VarMeta]) -> Result<(), String> {
        let n = blocks.len();
        // 1. Backward liveness fixpoint (computes Non-Lexical Lifetimes!)
        let mut live_in: Vec<BTreeSet<VarId>> = vec![BTreeSet::new(); n];
        let mut live_out: Vec<BTreeSet<VarId>> = vec![BTreeSet::new(); n];
        let mut stmt_live_after: Vec<Vec<BTreeSet<VarId>>> = blocks
            .iter()
            .map(|b| vec![BTreeSet::new(); b.stmts.len()])
            .collect();

        for _ in 0..64 {
            let mut changed = false;
            for bb in (0..n).rev() {
                let mut live = BTreeSet::new();
                for &succ in blocks[bb].term.successors() {
                    live.extend(&live_in[succ]);
                }
                live_out[bb] = live.clone();
                let stmts = &blocks[bb].stmts;
                for i in (0..stmts.len()).rev() {
                    stmt_live_after[bb][i] = live.clone();
                    match &stmts[i] {
                        CfgStmt::Declare(v) | CfgStmt::StorageDead(v) => {
                            live.remove(v);
                        }
                        CfgStmt::Init(var) => {
                            live.remove(var);
                        }
                        CfgStmt::Use { var, .. } => {
                            live.insert(*var);
                        }
                        CfgStmt::Borrow { holder, target, .. } => {
                            if let Some(h) = holder {
                                live.remove(h);
                            }
                            live.insert(*target);
                        }
                        CfgStmt::PropagateLoans { dst, src } => {
                            live.remove(dst);
                            live.insert(*src);
                        }
                        CfgStmt::CallBorrows(bs) => {
                            for (t, _) in bs {
                                live.insert(*t);
                            }
                        }
                        CfgStmt::Assign { target, is_deref_or_field, full_reinit } => {
                            if *full_reinit && !*is_deref_or_field {
                                live.remove(target);
                            } else {
                                // `*r = val` or `x += val` uses `r` / `x`!
                                live.insert(*target);
                            }
                        }
                        CfgStmt::MutMethod { target } => {
                            live.insert(*target);
                        }
                        CfgStmt::ReturnRef { expr_var, direct_target } => {
                            if let Some(v) = expr_var {
                                live.insert(*v);
                            }
                            if let Some(t) = direct_target {
                                live.insert(*t);
                            }
                        }
                    }
                }
                if live != live_in[bb] {
                    live_in[bb] = live;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }

        // 2. Forward dataflow fixpoint (moves, init, active NLL loans, E0515/E0597)
        let mut entry_states: Vec<Option<FlowState>> = vec![None; n];
        entry_states[0] = Some(FlowState::default());

        let mut worklist: Vec<BlockId> = vec![0];
        let mut iters = 0usize;
        while let Some(bb) = worklist.pop() {
            iters += 1;
            if iters > n.saturating_mul(16).max(128) {
                break;
            }
            let Some(mut state) = entry_states[bb].clone() else {
                continue;
            };
            let stmts = &blocks[bb].stmts;
            for (i, stmt) in stmts.iter().enumerate() {
                let live_after = &stmt_live_after[bb][i];
                // Helper: prune loans whose holder is no longer live (NLL!).
                // A loan held by `h` is active at statement `i` if `h` is used later (`live_after`),
                // UNLESS `stmt` itself is creating/killing `h` or returning `h`.
                match stmt {
                    CfgStmt::Declare(v) => {
                        state.vars.insert(*v, InitState::Uninit);
                        state.loans.retain(|(h, t, _)| h != v && t != v);
                    }
                    CfgStmt::Init(var) => {
                        state.vars.insert(*var, InitState::Init);
                        state.loans.retain(|(h, _, _)| live_after.contains(h));
                    }
                    CfgStmt::Use { var, by_value } => {
                        let meta = &vars[*var];
                        if let Some(&st) = state.vars.get(var) {
                            if matches!(st, InitState::Moved | InitState::MaybeMoved) {
                                return Err(format!("error[E0382]: use of moved value: `{}`", meta.name));
                            }
                        }
                        if *by_value && !self.is_copy(&meta.ty) {
                            // Check if any OTHER live loan borrows `var` -> E0505
                            if state.loans.iter().any(|(h, t, _)| t == var && h != var && live_after.contains(h)) {
                                return Err(format!("error[E0505]: cannot move out of `{}` because it is borrowed", meta.name));
                            }
                            state.vars.insert(*var, InitState::Moved);
                        }
                        // After this use, drop any loans whose holder is now dead (NLL end!)
                        state.loans.retain(|(h, _, _)| live_after.contains(h));
                    }
                    CfgStmt::Borrow { holder, target, is_mut } => {
                        let meta = &vars[*target];
                        if let Some(&st) = state.vars.get(target) {
                            if matches!(st, InitState::Moved | InitState::MaybeMoved) {
                                return Err(format!("error[E0382]: borrow of moved value: `{}`", meta.name));
                            }
                        }
                        // Only loans whose holder is STILL LIVE after this borrow conflict!
                        // (Wait: if `holder` is being overwritten e.g. `r = &mut x`, exclude old loan of `holder` itself.)
                        let has_live_mut = state.loans.iter().any(|(h, t, m)| {
                            t == target && *m && Some(*h) != *holder && live_after.contains(h)
                        });
                        let has_live_imm = state.loans.iter().any(|(h, t, m)| {
                            t == target && !*m && Some(*h) != *holder && live_after.contains(h)
                        });
                        if *is_mut {
                            if !meta.is_mut && !matches!(meta.ty, Type::Ref(_, true)) {
                                return Err(format!(
                                    "error[E0596]: cannot borrow `{}` as mutable, as it is not declared as mutable",
                                    meta.name
                                ));
                            }
                            if has_live_mut {
                                return Err(format!(
                                    "error[E0499]: cannot borrow `{}` as mutable more than once at a time",
                                    meta.name
                                ));
                            }
                            if has_live_imm {
                                return Err(format!(
                                    "error[E0502]: cannot borrow `{}` as mutable because it is also borrowed as immutable",
                                    meta.name
                                ));
                            }
                        } else if has_live_mut {
                            return Err(format!(
                                "error[E0502]: cannot borrow `{}` as immutable because it is also borrowed as mutable",
                                meta.name
                            ));
                        }
                        if let Some(h) = holder {
                            // Overwriting `h` replaces its prior loans
                            state.loans.retain(|(old_h, _, _)| old_h != h);
                            if live_after.contains(h) {
                                state.loans.insert((*h, *target, *is_mut));
                                // If `target` is itself a reference variable holding loans, transitively link `h`
                                let transitive: Vec<(VarId, bool)> = state
                                    .loans
                                    .iter()
                                    .filter(|(lh, _, _)| lh == target)
                                    .map(|(_, lt, lm)| (*lt, *is_mut || *lm))
                                    .collect();
                                for (lt, lm) in transitive {
                                    state.loans.insert((*h, lt, lm));
                                }
                            }
                        }
                        state.loans.retain(|(h, _, _)| live_after.contains(h));
                    }
                    CfgStmt::PropagateLoans { dst, src } => {
                        state.loans.retain(|(old_h, _, _)| old_h != dst);
                        if live_after.contains(dst) {
                            let inherited: Vec<(VarId, bool)> = state
                                .loans
                                .iter()
                                .filter(|(h, _, _)| h == src)
                                .map(|(_, t, m)| (*t, *m))
                                .collect();
                            for (t, m) in inherited {
                                state.loans.insert((*dst, t, m));
                            }
                        }
                        state.loans.retain(|(h, _, _)| live_after.contains(h));
                    }
                    CfgStmt::CallBorrows(bs) => {
                        let mut seen_mut = BTreeSet::new();
                        let mut seen_imm = BTreeSet::new();
                        for &(target, is_mut) in bs {
                            let name = &vars[target].name;
                            if is_mut {
                                if !seen_mut.insert(target) {
                                    return Err(format!(
                                        "error[E0499]: cannot borrow `{name}` as mutable more than once at a time"
                                    ));
                                }
                                if seen_imm.contains(&target) {
                                    return Err(format!(
                                        "error[E0502]: cannot borrow `{name}` as mutable because it is also borrowed as immutable"
                                    ));
                                }
                            } else {
                                if seen_mut.contains(&target) {
                                    return Err(format!(
                                        "error[E0502]: cannot borrow `{name}` as immutable because it is also borrowed as mutable"
                                    ));
                                }
                                seen_imm.insert(target);
                            }
                        }
                    }
                    CfgStmt::Assign { target, is_deref_or_field, full_reinit } => {
                        let meta = &vars[*target];
                        let cur_state = state.vars.get(target).copied().unwrap_or(InitState::Init);
                        let allowed_mut = if *is_deref_or_field {
                            meta.is_mut || matches!(meta.ty, Type::Ref(_, true) | Type::RawPtr(_, true))
                        } else {
                            meta.is_mut || matches!(cur_state, InitState::Uninit)
                        };
                        if !allowed_mut {
                            return Err(format!(
                                "error[E0384]: cannot assign twice to immutable variable `{}`",
                                meta.name
                            ));
                        }
                        // Cannot assign to `target` while any OTHER live reference borrows `target` -> E0506!
                        // (For `*r = val`, `r` is the reference itself, not its referent, so `h != target`.)
                        if !*is_deref_or_field
                            && state.loans.iter().any(|(h, t, _)| t == target && h != target && live_after.contains(h))
                        {
                            return Err(format!(
                                "error[E0506]: cannot assign to `{}` because it is borrowed",
                                meta.name
                            ));
                        }
                        if *full_reinit && !*is_deref_or_field {
                            state.vars.insert(*target, InitState::Init);
                        }
                        state.loans.retain(|(h, _, _)| live_after.contains(h));
                    }
                    CfgStmt::MutMethod { target } => {
                        let meta = &vars[*target];
                        if !meta.is_mut && !matches!(meta.ty, Type::Ref(_, true)) {
                            return Err(format!(
                                "error[E0596]: cannot borrow `{}` as mutable, as it is not declared as mutable",
                                meta.name
                            ));
                        }
                        if state.loans.iter().any(|(h, t, m)| t == target && *m && h != target && live_after.contains(h)) {
                            return Err(format!(
                                "error[E0499]: cannot borrow `{}` as mutable more than once at a time",
                                meta.name
                            ));
                        }
                        if state.loans.iter().any(|(h, t, m)| t == target && !*m && h != target && live_after.contains(h)) {
                            return Err(format!(
                                "error[E0502]: cannot borrow `{}` as mutable because it is also borrowed as immutable",
                                meta.name
                            ));
                        }
                        state.loans.retain(|(h, _, _)| live_after.contains(h));
                    }
                    CfgStmt::ReturnRef { expr_var, direct_target } => {
                        if let Some(t) = direct_target {
                            let meta = &vars[*t];
                            if !meta.is_ref_param && !matches!(meta.ty, Type::Ref(..) | Type::RawPtr(..)) {
                                let kind = if meta.is_param { "function parameter" } else { "local variable" };
                                return Err(format!(
                                    "error[E0515]: cannot return reference to {kind} `{}`",
                                    meta.name
                                ));
                            }
                        }
                        if let Some(rv) = expr_var {
                            for &(h, t, _) in &state.loans {
                                if h == *rv {
                                    let meta = &vars[t];
                                    if !meta.is_ref_param && !matches!(meta.ty, Type::Ref(..) | Type::RawPtr(..)) {
                                        let kind = if meta.is_param { "function parameter" } else { "local variable" };
                                        return Err(format!(
                                            "error[E0515]: cannot return value referencing {kind} `{}`",
                                            meta.name
                                        ));
                                    }
                                }
                            }
                        }
                    }
                    CfgStmt::StorageDead(v) => {
                        // If a local variable `v` is dropped while a STILL-LIVE reference borrows it -> E0597!
                        let meta = &vars[*v];
                        if state.loans.iter().any(|(h, t, _)| t == v && h != v && live_after.contains(h)) {
                            return Err(format!(
                                "error[E0597]: `{}` does not live long enough",
                                meta.name
                            ));
                        }
                        state.loans.retain(|(h, t, _)| h != v && t != v);
                    }
                }
            }

            // Propagate state to successors
            for &succ in blocks[bb].term.successors() {
                let mut edge_state = state.clone();
                edge_state.loans.retain(|(h, _, _)| live_in[succ].contains(h));
                match &mut entry_states[succ] {
                    None => {
                        entry_states[succ] = Some(edge_state);
                        worklist.push(succ);
                    }
                    Some(existing) => {
                        if existing.join_from(&edge_state) {
                            worklist.push(succ);
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

struct LoopTargets {
    continue_bb: BlockId,
    break_bb: BlockId,
}

struct CfgBuilder<'a> {
    bc: &'a BorrowChecker,
    blocks: Vec<BasicBlock>,
    cur: BlockId,
    vars: Vec<VarMeta>,
    scopes: Vec<BTreeMap<String, VarId>>,
    scope_vars: Vec<Vec<VarId>>,
    loop_stack: Vec<LoopTargets>,
    fn_ret_has_ref: bool,
    nested_items: Vec<Item>,
}

impl<'a> CfgBuilder<'a> {
    fn new_block(&mut self) -> BlockId {
        let id = self.blocks.len();
        self.blocks.push(BasicBlock { stmts: Vec::new(), term: Terminator::Unreachable });
        id
    }

    fn emit(&mut self, stmt: CfgStmt) {
        self.blocks[self.cur].stmts.push(stmt);
    }

    fn set_term(&mut self, term: Terminator) {
        self.blocks[self.cur].term = term;
    }

    fn set_term_if_open(&mut self, term: Terminator) {
        if matches!(self.blocks[self.cur].term, Terminator::Unreachable) {
            self.blocks[self.cur].term = term;
        }
    }

    fn new_var(&mut self, name: &str, ty: Type, is_mut: bool, is_param: bool, is_ref_param: bool) -> VarId {
        let id = self.vars.len();
        self.vars.push(VarMeta {
            name: name.to_string(),
            ty,
            is_mut,
            is_param,
            is_ref_param,
        });
        if name != "_" {
            if let Some(sc) = self.scopes.last_mut() {
                sc.insert(name.to_string(), id);
            }
        }
        if let Some(sv) = self.scope_vars.last_mut() {
            sv.push(id);
        }
        id
    }

    fn lookup(&self, name: &str) -> Option<VarId> {
        for sc in self.scopes.iter().rev() {
            if let Some(&id) = sc.get(name) {
                return Some(id);
            }
        }
        None
    }

    fn push_scope(&mut self) {
        self.scopes.push(BTreeMap::new());
        self.scope_vars.push(Vec::new());
    }

    fn pop_scope_emit_dead(&mut self) {
        if let Some(vids) = self.scope_vars.pop() {
            for vid in vids.into_iter().rev() {
                self.emit(CfgStmt::StorageDead(vid));
            }
        }
        self.scopes.pop();
    }

    fn bind_pat_param(&mut self, pat: &Pat, ty: &Type, is_ref_param: bool) {
        match pat {
            Pat::Ident { name, is_mut, by_ref } => {
                let eff_ty = if *by_ref { Type::Ref(Box::new(ty.clone()), *is_mut) } else { ty.clone() };
                let vid = self.new_var(name, eff_ty, *is_mut, true, is_ref_param || *by_ref);
                self.emit(CfgStmt::Declare(vid));
                self.emit(CfgStmt::Init(vid));
            }
            Pat::Tuple(ps) => {
                let elems = if let Type::Tuple(ts) = ty { ts.as_slice() } else { &[] };
                for (i, p) in ps.iter().enumerate() {
                    self.bind_pat_param(p, elems.get(i).unwrap_or(&Type::Infer), is_ref_param);
                }
            }
            Pat::Slice(ps) | Pat::Variant { fields: ps } => {
                for p in ps {
                    self.bind_pat_param(p, &Type::Infer, is_ref_param);
                }
            }
            Pat::Bind { name, is_mut, sub } => {
                let vid = self.new_var(name, ty.clone(), *is_mut, true, is_ref_param);
                self.emit(CfgStmt::Declare(vid));
                self.emit(CfgStmt::Init(vid));
                self.bind_pat_param(sub, ty, is_ref_param);
            }
            Pat::Or(ps) => {
                if let Some(first) = ps.first() {
                    self.bind_pat_param(first, ty, is_ref_param);
                }
            }
            Pat::Wild | Pat::Lit => {}
        }
    }

    fn bind_pat(&mut self, pat: &Pat, ty: &Type, initialized: bool) -> Option<VarId> {
        match pat {
            Pat::Ident { name, is_mut, by_ref } => {
                let eff_ty = if *by_ref { Type::Ref(Box::new(ty.clone()), *is_mut) } else { ty.clone() };
                let vid = self.new_var(name, eff_ty, *is_mut, false, false);
                self.emit(CfgStmt::Declare(vid));
                if initialized {
                    self.emit(CfgStmt::Init(vid));
                }
                if name == "_" { None } else { Some(vid) }
            }
            Pat::Tuple(ps) => {
                let elems = if let Type::Tuple(ts) = ty { ts.as_slice() } else { &[] };
                for (i, p) in ps.iter().enumerate() {
                    self.bind_pat(p, elems.get(i).unwrap_or(&Type::Infer), initialized);
                }
                None
            }
            Pat::Slice(ps) | Pat::Variant { fields: ps } => {
                for p in ps {
                    self.bind_pat(p, &Type::Infer, initialized);
                }
                None
            }
            Pat::Bind { name, is_mut, sub } => {
                let vid = self.new_var(name, ty.clone(), *is_mut, false, false);
                self.emit(CfgStmt::Declare(vid));
                if initialized {
                    self.emit(CfgStmt::Init(vid));
                }
                self.bind_pat(sub, ty, initialized);
                Some(vid)
            }
            Pat::Or(ps) => ps.first().and_then(|p| self.bind_pat(p, ty, initialized)),
            Pat::Wild | Pat::Lit => None,
        }
    }

    fn lower_block(&mut self, block: &Block) -> (Type, bool) {
        self.push_scope();
        let mut diverged = false;
        for stmt in &block.stmts {
            if self.lower_stmt(stmt) {
                diverged = true;
                break;
            }
        }
        let ty = if !diverged {
            if let Some(ref tail) = block.tail {
                let (t, d) = self.lower_expr(tail, true);
                diverged = d;
                t
            } else {
                Type::Unit
            }
        } else {
            Type::Never
        };
        if !diverged {
            self.pop_scope_emit_dead();
        } else {
            // Still pop compile-time scopes so outer blocks don't see inner names
            self.scope_vars.pop();
            self.scopes.pop();
        }
        (ty, diverged)
    }

    /// Lower the function's top-level body block and return `(tail_var, direct_ref_target)` if not diverged.
    fn lower_block_with_tail_info(&mut self, block: &Block) -> Option<(Option<VarId>, Option<VarId>)> {
        self.push_scope();
        let mut diverged = false;
        for stmt in &block.stmts {
            if self.lower_stmt(stmt) {
                diverged = true;
                break;
            }
        }
        let mut info = None;
        if !diverged {
            if let Some(ref tail) = block.tail {
                let ret_info = self.inspect_return_expr(tail);
                let (_, d) = self.lower_expr(tail, true);
                if !d {
                    info = ret_info;
                }
            }
        }
        if !diverged {
            // Emit return-ref check BEFORE popping the function body scope's variables!
            if let Some((ev, dt)) = info.take() {
                if self.fn_ret_has_ref || dt.is_some() {
                    self.emit(CfgStmt::ReturnRef { expr_var: ev, direct_target: dt });
                }
            }
            self.pop_scope_emit_dead();
        } else {
            self.scope_vars.pop();
            self.scopes.pop();
        }
        info
    }

    fn lower_stmt(&mut self, stmt: &Stmt) -> bool {
        match stmt {
            Stmt::Let { pat, ty, init } => {
                let borrow_src = init.as_ref().and_then(|e| self.extract_borrow_target(e));
                let alias_src = init.as_ref().and_then(|e| self.extract_alias_var(e));
                let (init_ty, diverged) = if let Some(expr) = init {
                    self.lower_expr(expr, borrow_src.is_none())
                } else {
                    (Type::Infer, false)
                };
                if diverged {
                    return true;
                }
                let final_ty = ty.clone().unwrap_or(init_ty);
                let bound_vid = self.bind_pat(pat, &final_ty, init.is_some());
                if let Some((target_vid, is_mut)) = borrow_src {
                    self.emit(CfgStmt::Borrow { holder: bound_vid, target: target_vid, is_mut });
                } else if let (Some(dst), Some(src)) = (bound_vid, alias_src) {
                    self.emit(CfgStmt::PropagateLoans { dst, src });
                }
                false
            }
            Stmt::LetElse { pat, ty, init, else_b } => {
                let (init_ty, diverged) = self.lower_expr(init, false);
                if diverged {
                    return true;
                }
                let else_bb = self.new_block();
                let cont_bb = self.new_block();
                self.set_term(Terminator::Switch(vec![else_bb, cont_bb]));

                self.cur = else_bb;
                let (_, ed) = self.lower_block(else_b);
                if !ed {
                    self.set_term(Terminator::Unreachable);
                }

                self.cur = cont_bb;
                let final_ty = ty.clone().unwrap_or(init_ty);
                self.bind_pat(pat, &final_ty, true);
                false
            }
            Stmt::Expr(e) => {
                let (_, d) = self.lower_expr(e, false);
                d
            }
            Stmt::Item(it) => {
                self.nested_items.push(it.clone());
                false
            }
        }
    }

    fn extract_borrow_target(&self, expr: &Expr) -> Option<(VarId, bool)> {
        match expr {
            Expr::Un { op: UnOp::Ref, expr: inner } => {
                // `&*r` reborrows through `r`; `&x` or `&x.f` borrows `x`
                let root = root_ident_no_deref(inner)?;
                let vid = self.lookup(root)?;
                Some((vid, false))
            }
            Expr::Un { op: UnOp::RefMut, expr: inner } => {
                let root = root_ident_no_deref(inner)?;
                let vid = self.lookup(root)?;
                Some((vid, true))
            }
            _ => None,
        }
    }

    fn extract_alias_var(&self, expr: &Expr) -> Option<VarId> {
        match expr {
            Expr::Path(p) if p.len() == 1 => self.lookup(&p[0]),
            Expr::Un { op: UnOp::Ref | UnOp::RefMut, expr: inner } => {
                if let Expr::Un { op: UnOp::Deref, expr: deref_inner } = inner.as_ref() {
                    if let Expr::Path(p) = deref_inner.as_ref() {
                        if p.len() == 1 {
                            return self.lookup(&p[0]);
                        }
                    }
                }
                None
            }
            _ => None,
        }
    }

    /// Inspect an expression being returned from the function to detect dangling refs (`E0515`).
    fn inspect_return_expr(&self, expr: &Expr) -> Option<(Option<VarId>, Option<VarId>)> {
        match expr {
            Expr::Un { op: UnOp::Ref | UnOp::RefMut, expr: inner } => {
                // Only flag direct `&local`, `&mut local`, `&local.field`, `&local[i]` where `local` is NOT dereferenced!
                if let Some(root) = root_ident_no_deref(inner) {
                    if let Some(vid) = self.lookup(root) {
                        return Some((None, Some(vid)));
                    }
                }
                None
            }
            Expr::Path(p) if p.len() == 1 => {
                let vid = self.lookup(&p[0])?;
                Some((Some(vid), None))
            }
            _ => None,
        }
    }

    fn lower_expr(&mut self, expr: &Expr, by_value: bool) -> (Type, bool) {
        match expr {
            Expr::Lit(Lit::Int) => (Type::I64, false),
            Expr::Lit(Lit::Float) => (Type::F64, false),
            Expr::Lit(Lit::Bool) => (Type::Bool, false),
            Expr::Lit(Lit::Char) => (Type::Char, false),
            Expr::Lit(Lit::Str) => (Type::Str, false),
            Expr::Path(segs) => {
                if segs.len() == 1 {
                    if let Some(vid) = self.lookup(&segs[0]) {
                        let ty = self.vars[vid].ty.clone();
                        self.emit(CfgStmt::Use { var: vid, by_value });
                        return (ty, false);
                    }
                }
                (Type::Infer, false)
            }
            Expr::Un { op, expr: inner } => match op {
                UnOp::Ref => {
                    if let Some(root) = root_ident_no_deref(inner) {
                        if let Some(vid) = self.lookup(root) {
                            let ty = self.vars[vid].ty.clone();
                            self.emit(CfgStmt::Borrow { holder: None, target: vid, is_mut: false });
                            return (Type::Ref(Box::new(ty), false), false);
                        }
                    }
                    let (t, d) = self.lower_expr(inner, false);
                    (Type::Ref(Box::new(t), false), d)
                }
                UnOp::RefMut => {
                    if let Some(root) = root_ident_no_deref(inner) {
                        if let Some(vid) = self.lookup(root) {
                            let ty = self.vars[vid].ty.clone();
                            self.emit(CfgStmt::Borrow { holder: None, target: vid, is_mut: true });
                            return (Type::Ref(Box::new(ty), true), false);
                        }
                    }
                    let (t, d) = self.lower_expr(inner, false);
                    (Type::Ref(Box::new(t), true), d)
                }
                UnOp::Deref => {
                    let (t, d) = self.lower_expr(inner, false);
                    (t.strip_ref().clone(), d)
                }
                UnOp::Neg | UnOp::Not => self.lower_expr(inner, false),
            },
            Expr::Bin { op, left, right } => {
                let is_assign = matches!(
                    op,
                    BinOp::Assign | BinOp::AddAssign | BinOp::SubAssign | BinOp::MulAssign
                    | BinOp::DivAssign | BinOp::RemAssign | BinOp::BitAndAssign
                    | BinOp::BitOrAssign | BinOp::BitXorAssign | BinOp::ShlAssign | BinOp::ShrAssign
                );
                if is_assign {
                    let borrow_rhs = if *op == BinOp::Assign { self.extract_borrow_target(right) } else { None };
                    let alias_rhs = if *op == BinOp::Assign { self.extract_alias_var(right) } else { None };
                    let (_, rd) = self.lower_expr(right, borrow_rhs.is_none());
                    if rd {
                        return (Type::Never, true);
                    }
                    // Also lower any index expressions inside `left` (e.g. `arr[idx] = val`)
                    self.lower_lvalue_indices(left);
                    if let Some(root) = root_ident(left) {
                        if let Some(vid) = self.lookup(root) {
                            let is_direct = matches!(left.as_ref(), Expr::Path(p) if p.len() == 1);
                            self.emit(CfgStmt::Assign {
                                target: vid,
                                is_deref_or_field: !is_direct,
                                full_reinit: *op == BinOp::Assign && is_direct,
                            });
                            if is_direct {
                                if let Some((target_vid, is_mut)) = borrow_rhs {
                                    self.emit(CfgStmt::Borrow { holder: Some(vid), target: target_vid, is_mut });
                                } else if let Some(src_vid) = alias_rhs {
                                    self.emit(CfgStmt::PropagateLoans { dst: vid, src: src_vid });
                                }
                            }
                        }
                    }
                    (Type::Unit, false)
                } else {
                    let (lt, ld) = self.lower_expr(left, false);
                    if ld {
                        return (Type::Never, true);
                    }
                    let (_, rd) = self.lower_expr(right, false);
                    if rd {
                        return (Type::Never, true);
                    }
                    if matches!(op, BinOp::Eq | BinOp::Ne | BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge | BinOp::And | BinOp::Or) {
                        (Type::Bool, false)
                    } else {
                        (lt, false)
                    }
                }
            }
            Expr::Call { callee, args } => {
                let mut ret = Type::Infer;
                let mut param_tys: Vec<Type> = Vec::new();
                if let Expr::Path(segs) = callee.as_ref() {
                    let joined = segs.join("::");
                    match joined.as_str() {
                        "String::from" | "String::new" | "String::with_capacity" => ret = Type::String,
                        "Vec::new" | "Vec::with_capacity" => ret = Type::Named("Vec".into(), vec![Type::Infer]),
                        "HashMap::new" | "std::collections::HashMap::new" => {
                            ret = Type::Named("HashMap".into(), vec![Type::Infer, Type::Infer]);
                        }
                        "BTreeMap::new" | "std::collections::BTreeMap::new" => {
                            ret = Type::Named("BTreeMap".into(), vec![Type::Infer, Type::Infer]);
                        }
                        "HashSet::new" | "std::collections::HashSet::new" => {
                            ret = Type::Named("HashSet".into(), vec![Type::Infer]);
                        }
                        "VecDeque::new" | "VecDeque::from" => {
                            ret = Type::Named("VecDeque".into(), vec![Type::Infer]);
                        }
                        "Box::new" | "Box::pin" => ret = Type::Named("Box".into(), vec![Type::Infer]),
                        "Rc::new" | "Rc::clone" => ret = Type::Named("Rc".into(), vec![Type::Infer]),
                        "Arc::new" | "Arc::clone" => ret = Type::Named("Arc".into(), vec![Type::Infer]),
                        "RefCell::new" => ret = Type::Named("RefCell".into(), vec![Type::Infer]),
                        "PathBuf::from" | "PathBuf::new" => ret = Type::Named("PathBuf".into(), vec![]),
                        "File::open" | "File::create" => ret = Type::Named("Result".into(), vec![Type::Named("File".into(), vec![]), Type::Infer]),
                        "std::process::exit" | "process::exit" => {
                            for a in args {
                                self.lower_expr(a, true);
                            }
                            self.set_term(Terminator::Unreachable);
                            return (Type::Never, true);
                        }
                        _ => {
                            if let Some((pt, rt)) = self.bc.fn_sigs.get(segs.last().map(String::as_str).unwrap_or("")) {
                                param_tys = pt.clone();
                                ret = rt.clone();
                            }
                        }
                    }
                } else {
                    let (_, cd) = self.lower_expr(callee, false);
                    if cd {
                        return (Type::Never, true);
                    }
                }
                let mut call_borrows = Vec::new();
                for (i, a) in args.iter().enumerate() {
                    if let Expr::Un { op: UnOp::RefMut, expr: inner } = a {
                        if let Some(root) = root_ident_no_deref(inner) {
                            if let Some(vid) = self.lookup(root) {
                                call_borrows.push((vid, true));
                            }
                        }
                    } else if let Expr::Un { op: UnOp::Ref, expr: inner } = a {
                        if let Some(root) = root_ident_no_deref(inner) {
                            if let Some(vid) = self.lookup(root) {
                                call_borrows.push((vid, false));
                            }
                        }
                    }
                    let wants_ref = param_tys.get(i).is_some_and(|t| matches!(t, Type::Ref(..)));
                    let (_, ad) = self.lower_expr(a, !wants_ref);
                    if ad {
                        return (Type::Never, true);
                    }
                }
                if !call_borrows.is_empty() {
                    self.emit(CfgStmt::CallBorrows(call_borrows));
                }
                (ret, false)
            }
            Expr::MethodCall { receiver, method, args } => {
                let mutating = matches!(
                    method.as_str(),
                    "push" | "pop" | "push_str" | "clear" | "insert" | "remove" | "sort"
                    | "sort_by" | "sort_by_key" | "reverse" | "extend" | "push_back"
                    | "push_front" | "pop_back" | "pop_front" | "truncate" | "drain"
                );
                let consuming = matches!(method.as_str(), "into_iter" | "into_bytes" | "into_string");
                let (rty, rd) = self.lower_expr(receiver, consuming);
                if rd {
                    return (Type::Never, true);
                }
                let mut wants_mut = mutating;
                if let Type::Named(tn, _) = rty.strip_ref() {
                    if let Some((wm, _, _)) = self.bc.method_sigs.get(&(tn.clone(), method.clone())) {
                        wants_mut = *wm;
                    }
                }
                if wants_mut {
                    if let Some(root) = root_ident_no_deref(receiver) {
                        if let Some(vid) = self.lookup(root) {
                            self.emit(CfgStmt::MutMethod { target: vid });
                        }
                    }
                }
                for a in args {
                    let arg_by_val = !matches!(
                        method.as_str(),
                        "get" | "contains" | "contains_key" | "starts_with" | "ends_with" | "cmp"
                    );
                    let (_, ad) = self.lower_expr(a, arg_by_val);
                    if ad {
                        return (Type::Never, true);
                    }
                }
                let ret = match method.as_str() {
                    "clone" => rty.strip_ref().clone(),
                    "to_string" | "to_owned" => Type::String,
                    "len" => Type::Usize,
                    "is_empty" | "contains" | "contains_key" => Type::Bool,
                    _ => Type::Infer,
                };
                (ret, false)
            }
            Expr::MacroCall { name, args } => {
                let is_diverging = matches!(name.as_str(), "panic" | "unreachable" | "todo" | "unimplemented");
                let is_vec = matches!(name.as_str(), "vec" | "vec_repeat");
                for a in args {
                    let (_, ad) = self.lower_expr(a, is_vec);
                    if ad {
                        return (Type::Never, true);
                    }
                }
                if is_diverging {
                    self.set_term(Terminator::Unreachable);
                    return (Type::Never, true);
                }
                let ret = match name.as_str() {
                    "vec" | "vec_repeat" => Type::Named("Vec".into(), vec![Type::Infer]),
                    "format" => Type::String,
                    _ => Type::Infer,
                };
                (ret, false)
            }
            Expr::Block(b) | Expr::AsyncBlock(b) => self.lower_block(b),
            Expr::If { cond, then_b, else_b } => {
                let (_, cd) = self.lower_expr(cond, false);
                if cd {
                    return (Type::Never, true);
                }
                let then_bb = self.new_block();
                let else_bb = self.new_block();
                let join_bb = self.new_block();
                self.set_term(Terminator::Switch(vec![then_bb, else_bb]));

                self.cur = then_bb;
                let (t_ty, td) = self.lower_block(then_b);
                if !td {
                    self.set_term(Terminator::Goto(join_bb));
                }

                self.cur = else_bb;
                let ed = if let Some(eb) = else_b {
                    let (_, d) = self.lower_expr(eb, by_value);
                    d
                } else {
                    false
                };
                if !ed {
                    self.set_term(Terminator::Goto(join_bb));
                }

                self.cur = join_bb;
                if td && ed {
                    self.set_term(Terminator::Unreachable);
                    (Type::Never, true)
                } else {
                    (t_ty, false)
                }
            }
            Expr::IfLet { pat, expr, then_b, else_b } => {
                let (et, ed0) = self.lower_expr(expr, false);
                if ed0 {
                    return (Type::Never, true);
                }
                let then_bb = self.new_block();
                let else_bb = self.new_block();
                let join_bb = self.new_block();
                self.set_term(Terminator::Switch(vec![then_bb, else_bb]));

                self.cur = then_bb;
                self.push_scope();
                self.bind_pat(pat, &et, true);
                let (t_ty, td) = self.lower_block(then_b);
                if !td {
                    self.pop_scope_emit_dead();
                    self.set_term(Terminator::Goto(join_bb));
                } else {
                    self.scope_vars.pop();
                    self.scopes.pop();
                }

                self.cur = else_bb;
                let ed = if let Some(eb) = else_b {
                    let (_, d) = self.lower_expr(eb, by_value);
                    d
                } else {
                    false
                };
                if !ed {
                    self.set_term(Terminator::Goto(join_bb));
                }

                self.cur = join_bb;
                if td && ed {
                    self.set_term(Terminator::Unreachable);
                    (Type::Never, true)
                } else {
                    (t_ty, false)
                }
            }
            Expr::While { cond, body } => {
                let hdr_bb = self.new_block();
                let body_bb = self.new_block();
                let exit_bb = self.new_block();
                self.set_term(Terminator::Goto(hdr_bb));

                self.cur = hdr_bb;
                let (_, cd) = self.lower_expr(cond, false);
                if !cd {
                    self.set_term(Terminator::Switch(vec![body_bb, exit_bb]));
                }

                self.loop_stack.push(LoopTargets { continue_bb: hdr_bb, break_bb: exit_bb });
                self.cur = body_bb;
                let (_, bd) = self.lower_block(body);
                if !bd {
                    self.set_term(Terminator::Goto(hdr_bb));
                }
                self.loop_stack.pop();

                self.cur = exit_bb;
                (Type::Unit, false)
            }
            Expr::WhileLet { pat, expr, body } => {
                let hdr_bb = self.new_block();
                let body_bb = self.new_block();
                let exit_bb = self.new_block();
                self.set_term(Terminator::Goto(hdr_bb));

                self.cur = hdr_bb;
                let (et, ed) = self.lower_expr(expr, false);
                if !ed {
                    self.set_term(Terminator::Switch(vec![body_bb, exit_bb]));
                }

                self.loop_stack.push(LoopTargets { continue_bb: hdr_bb, break_bb: exit_bb });
                self.cur = body_bb;
                self.push_scope();
                self.bind_pat(pat, &et, true);
                let (_, bd) = self.lower_block(body);
                if !bd {
                    self.pop_scope_emit_dead();
                    self.set_term(Terminator::Goto(hdr_bb));
                } else {
                    self.scope_vars.pop();
                    self.scopes.pop();
                }
                self.loop_stack.pop();

                self.cur = exit_bb;
                (Type::Unit, false)
            }
            Expr::Loop { body } => {
                let hdr_bb = self.new_block();
                let exit_bb = self.new_block();
                self.set_term(Terminator::Goto(hdr_bb));

                self.loop_stack.push(LoopTargets { continue_bb: hdr_bb, break_bb: exit_bb });
                self.cur = hdr_bb;
                let (_, bd) = self.lower_block(body);
                if !bd {
                    self.set_term(Terminator::Goto(hdr_bb));
                }
                self.loop_stack.pop();

                self.cur = exit_bb;
                (Type::Unit, false)
            }
            Expr::For { pat, iter, body } => {
                let (_, id) = self.lower_expr(iter, false);
                if id {
                    return (Type::Never, true);
                }
                let hdr_bb = self.new_block();
                let body_bb = self.new_block();
                let exit_bb = self.new_block();
                self.set_term(Terminator::Goto(hdr_bb));

                self.cur = hdr_bb;
                self.set_term(Terminator::Switch(vec![body_bb, exit_bb]));

                self.loop_stack.push(LoopTargets { continue_bb: hdr_bb, break_bb: exit_bb });
                self.cur = body_bb;
                self.push_scope();
                self.bind_pat(pat, &Type::Infer, true);
                let (_, bd) = self.lower_block(body);
                if !bd {
                    self.pop_scope_emit_dead();
                    self.set_term(Terminator::Goto(hdr_bb));
                } else {
                    self.scope_vars.pop();
                    self.scopes.pop();
                }
                self.loop_stack.pop();

                self.cur = exit_bb;
                (Type::Unit, false)
            }
            Expr::Match { expr, arms } => {
                let (et, ed) = self.lower_expr(expr, false);
                if ed {
                    return (Type::Never, true);
                }
                if arms.is_empty() {
                    return (Type::Unit, false);
                }
                let join_bb = self.new_block();
                let arm_bbs: Vec<BlockId> = (0..arms.len()).map(|_| self.new_block()).collect();
                self.set_term(Terminator::Switch(arm_bbs.clone()));

                let mut res_ty = Type::Infer;
                let mut all_diverged = true;
                for (arm, arm_bb) in arms.iter().zip(arm_bbs) {
                    self.cur = arm_bb;
                    self.push_scope();
                    self.bind_pat(&arm.pat, &et, true);
                    let mut diverged = false;
                    if let Some(ref g) = arm.guard {
                        let (_, gd) = self.lower_expr(g, false);
                        diverged = gd;
                    }
                    if !diverged {
                        let (bt, bd) = self.lower_expr(&arm.body, by_value);
                        res_ty = bt;
                        diverged = bd;
                    }
                    if !diverged {
                        all_diverged = false;
                        self.pop_scope_emit_dead();
                        self.set_term(Terminator::Goto(join_bb));
                    } else {
                        self.scope_vars.pop();
                        self.scopes.pop();
                    }
                }
                self.cur = join_bb;
                if all_diverged {
                    self.set_term(Terminator::Unreachable);
                    (Type::Never, true)
                } else {
                    (res_ty, false)
                }
            }
            Expr::Return(e) => {
                if let Some(v) = e {
                    let ret_info = self.inspect_return_expr(v);
                    let (_, d) = self.lower_expr(v, true);
                    if !d {
                        if let Some((ev, dt)) = ret_info {
                            if self.fn_ret_has_ref || dt.is_some() {
                                self.emit(CfgStmt::ReturnRef { expr_var: ev, direct_target: dt });
                            }
                        }
                    }
                }
                self.set_term(Terminator::Return);
                (Type::Never, true)
            }
            Expr::Break(e) => {
                if let Some(v) = e {
                    self.lower_expr(v, true);
                }
                if let Some(lt) = self.loop_stack.last() {
                    self.set_term(Terminator::Goto(lt.break_bb));
                } else {
                    self.set_term(Terminator::Unreachable);
                }
                (Type::Never, true)
            }
            Expr::Continue => {
                if let Some(lt) = self.loop_stack.last() {
                    self.set_term(Terminator::Goto(lt.continue_bb));
                } else {
                    self.set_term(Terminator::Unreachable);
                }
                (Type::Never, true)
            }
            Expr::Try(inner) | Expr::Await(inner) => self.lower_expr(inner, true),
            Expr::Cast { expr, ty } => {
                let (_, d) = self.lower_expr(expr, false);
                (ty.clone(), d)
            }
            Expr::Field { base } => {
                let (_, d) = self.lower_expr(base, false);
                (Type::Infer, d)
            }
            Expr::Index { base, index } => {
                let (_, bd) = self.lower_expr(base, false);
                if bd {
                    return (Type::Never, true);
                }
                let (_, id) = self.lower_expr(index, false);
                (Type::Infer, id)
            }
            Expr::Tuple(es) => {
                let mut ts = Vec::new();
                for e in es {
                    let (t, d) = self.lower_expr(e, true);
                    if d {
                        return (Type::Never, true);
                    }
                    ts.push(t);
                }
                (Type::Tuple(ts), false)
            }
            Expr::Array(es) => {
                let mut et = Type::Infer;
                for e in es {
                    let (t, d) = self.lower_expr(e, true);
                    if d {
                        return (Type::Never, true);
                    }
                    et = t;
                }
                (Type::Array(Box::new(et)), false)
            }
            Expr::ArrayRepeat(v, c) => {
                let (vt, vd) = self.lower_expr(v, false);
                if vd {
                    return (Type::Never, true);
                }
                let (_, cd) = self.lower_expr(c, false);
                (Type::Array(Box::new(vt)), cd)
            }
            Expr::StructLit { path, fields, rest } => {
                for f in fields {
                    let (_, fd) = self.lower_expr(f, true);
                    if fd {
                        return (Type::Never, true);
                    }
                }
                if let Some(r) = rest {
                    let (_, rd) = self.lower_expr(r, true);
                    if rd {
                        return (Type::Never, true);
                    }
                }
                (Type::Named(path.last().cloned().unwrap_or_default(), vec![]), false)
            }
            Expr::Range { start, end } => {
                if let Some(s) = start {
                    let (_, sd) = self.lower_expr(s, false);
                    if sd {
                        return (Type::Never, true);
                    }
                }
                if let Some(e) = end {
                    let (_, ed) = self.lower_expr(e, false);
                    if ed {
                        return (Type::Never, true);
                    }
                }
                (Type::Infer, false)
            }
            Expr::Closure { is_move, params, body } => {
                // Save outer return-ref context and check closure body in an isolated branch so
                // an inner `return` doesn't terminate the enclosing function's CFG!
                let body_bb = self.new_block();
                let cont_bb = self.new_block();
                self.set_term(Terminator::Switch(vec![body_bb, cont_bb]));

                self.cur = body_bb;
                let prev_ret_ref = self.fn_ret_has_ref;
                self.fn_ret_has_ref = false;
                self.push_scope();
                for (pat, ty) in params {
                    self.bind_pat(pat, ty.as_ref().unwrap_or(&Type::Infer), true);
                }
                let (rt, bd) = self.lower_expr(body, *is_move);
                if !bd {
                    self.pop_scope_emit_dead();
                    self.set_term(Terminator::Goto(cont_bb));
                } else {
                    self.scope_vars.pop();
                    self.scopes.pop();
                }
                self.fn_ret_has_ref = prev_ret_ref;

                self.cur = cont_bb;
                (rt, false)
            }
        }
    }

    fn lower_lvalue_indices(&mut self, expr: &Expr) {
        match expr {
            Expr::Index { base, index } => {
                self.lower_lvalue_indices(base);
                self.lower_expr(index, false);
            }
            Expr::Field { base } => self.lower_lvalue_indices(base),
            Expr::Un { op: UnOp::Deref, expr } => {
                // `*r = val` uses `r`!
                self.lower_lvalue_indices(expr);
                if let Expr::Path(p) = expr.as_ref() {
                    if p.len() == 1 {
                        if let Some(vid) = self.lookup(&p[0]) {
                            self.emit(CfgStmt::Use { var: vid, by_value: false });
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

fn root_ident(expr: &Expr) -> Option<&str> {
    match expr {
        Expr::Path(p) if p.len() == 1 => Some(p[0].as_str()),
        Expr::Field { base } | Expr::Index { base, .. } => root_ident(base),
        Expr::Un { op: UnOp::Deref, expr } => root_ident(expr),
        _ => None,
    }
}

/// Like `root_ident`, but stops at `*deref` so `&*param` or `&slice_ref[0]` doesn't blame
/// the local reference variable as if it owned the referent on the stack.
fn root_ident_no_deref(expr: &Expr) -> Option<&str> {
    match expr {
        Expr::Path(p) if p.len() == 1 => Some(p[0].as_str()),
        Expr::Field { base } | Expr::Index { base, .. } => root_ident_no_deref(base),
        _ => None,
    }
}

fn has_derive(attrs: &[Attr], trait_name: &str) -> bool {
    attrs.iter().any(|a| a.name == "derive" && a.args.iter().any(|t| t == trait_name))
}

fn type_has_ref(ty: &Type) -> bool {
    match ty {
        Type::Ref(..) => true,
        Type::Tuple(ts) => ts.iter().any(type_has_ref),
        Type::Slice(t) | Type::Array(t) => type_has_ref(t),
        Type::Named(_, args) => args.iter().any(type_has_ref),
        _ => false,
    }
}

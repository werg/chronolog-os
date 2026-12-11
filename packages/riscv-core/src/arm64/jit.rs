//! Deterministic Multi-Block Superblock Cranelift Native JIT for AArch64 (`Arm64Machine`).
//!
//! Compiles hot intra-page A64 loops into native host code with:
//! - Live-register SSA allocation for `x0..x30`, `sp` (`x[31]`), and `nzcv`
//! - Exact instruction/timer budget accounting (`cnt`, `instret`) on every edge
//! - Single-tag FastTLB + intra-block same-base TLB coalescing + cold C-ABI TLB refill helpers
//! - Exact instruction-level slow-path bailouts back to the canonical interpreter on any fault,
//!   MMIO access, cross-page unaligned access, exec-page write, or unsupported instruction.

use core::ffi::c_void;
use core::mem::offset_of;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use cranelift_codegen::ir::condcodes::IntCC;
use cranelift_codegen::ir::{types, AbiParam, Block, BlockArg, InstBuilder, MemFlags, Value};
use cranelift_codegen::settings::{self, Configurable};
use cranelift_frontend::{FunctionBuilder, FunctionBuilderContext, Variable};
use cranelift_jit::{JITBuilder, JITModule};
use cranelift_module::{FuncId, Linkage, Module};

use super::dcache::{DEntry, Op};
use super::TLB_SIZE;
use crate::cpu::FastTlbEntry;

pub(super) const MAX_SUPERBLOCK_BLOCKS: usize = 12;
pub(super) const MAX_BLOCK_INSNS: usize = 64;
const MAX_JIT_FUNCTIONS: usize = 4096;
pub(super) const FAST_JIT_CHAIN_SIZE: usize = 2048;

#[derive(Clone, Copy)]
pub(super) struct Arm64FastJitEntry {
    pub pc: u64,
    pub tag: u64,
    pub entry_len: u32,
    pub func: Option<Arm64JitFn>,
}

impl Default for Arm64FastJitEntry {
    fn default() -> Self {
        Self {
            pc: u64::MAX,
            tag: 0,
            entry_len: u32::MAX,
            func: None,
        }
    }
}

#[derive(Clone, Copy)]
enum CachedCompile {
    Compiled(Arm64JitFn, u32),
    Unjittable,
}

struct GlobalArm64JitCache {
    module: JITModule,
    fb_ctx: FunctionBuilderContext,
    next_id: usize,
    by_content: HashMap<(u64, u8, u64, u64), CachedCompile>,
    refill_read_id: FuncId,
    refill_write_id: FuncId,
}

unsafe impl Send for GlobalArm64JitCache {}

static GLOBAL_ARM64_JIT: LazyLock<Mutex<GlobalArm64JitCache>> = LazyLock::new(|| {
    let mut flag_builder = settings::builder();
    let _ = flag_builder.set("opt_level", "speed");
    let _ = flag_builder.set("is_pic", "false");
    let isa_builder = cranelift_native::builder().expect("host ISA supported by Cranelift");
    let isa = isa_builder
        .finish(settings::Flags::new(flag_builder))
        .expect("Cranelift ISA finish");
    let mut builder = JITBuilder::with_isa(isa, cranelift_module::default_libcall_names());
    builder.symbol(
        "arm64_jit_refill_read",
        super::arm64_jit_refill_read as *const u8,
    );
    builder.symbol(
        "arm64_jit_refill_write",
        super::arm64_jit_refill_write as *const u8,
    );
    let mut module = JITModule::new(builder);
    let ptr_ty = module.target_config().pointer_type();
    let mut sig = module.make_signature();
    sig.params.push(AbiParam::new(ptr_ty));
    sig.params.push(AbiParam::new(types::I64));
    sig.returns.push(AbiParam::new(ptr_ty));
    let refill_read_id = module
        .declare_function("arm64_jit_refill_read", Linkage::Import, &sig)
        .expect("declare arm64_jit_refill_read");
    let refill_write_id = module
        .declare_function("arm64_jit_refill_write", Linkage::Import, &sig)
        .expect("declare arm64_jit_refill_write");
    Mutex::new(GlobalArm64JitCache {
        module,
        fb_ctx: FunctionBuilderContext::new(),
        next_id: 0,
        by_content: HashMap::with_capacity(512),
        refill_read_id,
        refill_write_id,
    })
});

pub(super) struct Arm64RegionBlock {
    pub pc: u64,
    pub ops: Vec<DEntry>,
}

#[repr(C)]
pub(super) struct Arm64JitState {
    pub x_ptr: *mut u64,
    pub pc: u64,
    pub nzcv: u64,
    pub fast_read_tlb: *const FastTlbEntry,
    pub fast_write_tlb: *const FastTlbEntry,
    pub fast_tag: u64,
    pub machine_ptr: *mut c_void,
}

pub(super) type Arm64JitFn = unsafe extern "C" fn(state: *mut Arm64JitState, budget: u64) -> u64;

pub(super) struct Arm64JitEngine {
    funcs: Vec<(Arm64JitFn, u32)>,
    by_paddr: HashMap<(u64, u64, u8), u32>,
    chain: Box<[Arm64FastJitEntry; FAST_JIT_CHAIN_SIZE]>,
    enabled: bool,
}

impl core::fmt::Debug for Arm64JitEngine {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("Arm64JitEngine")
            .field("compiled", &self.funcs.len())
            .field("enabled", &self.enabled)
            .finish()
    }
}

#[inline(always)]
pub(super) fn is_jittable_op(d: &DEntry) -> bool {
    match d.op {
        Op::Nop
        | Op::AddImm
        | Op::LogImm
        | Op::MovW
        | Op::Bitfield
        | Op::Adr
        | Op::MovReg
        | Op::LogReg
        | Op::AddReg
        | Op::AddExt
        | Op::CSel
        | Op::CCmp
        | Op::Extr
        | Op::B
        | Op::BCond
        | Op::Cbz
        | Op::Tbz
        | Op::BrReg
        | Op::LdSt
        | Op::LdStReg
        | Op::LdStPair => true,
        Op::Dp2 => matches!(d.b, 2 | 3 | 8 | 9 | 10 | 11),
        Op::Dp3 => {
            if (d.word >> 29) & 3 != 0 {
                return false;
            }
            let sf = d.a & 1 != 0;
            let op31 = (d.word >> 21) & 7;
            let o0 = (d.word >> 15) & 1 != 0;
            matches!(
                (op31, sf, o0),
                (0, _, _) | (1, true, _) | (5, true, _) | (2, true, false) | (6, true, false)
            )
        }
        _ => false,
    }
}

#[inline(always)]
pub(super) fn is_terminator(op: Op) -> bool {
    matches!(op, Op::B | Op::BCond | Op::Cbz | Op::Tbz | Op::BrReg)
}

fn hash_region(blocks: &[Arm64RegionBlock]) -> (u64, u64) {
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    let mix = |h1: &mut u64, h2: &mut u64, v: u64| {
        *h1 ^= v;
        *h1 = h1.wrapping_mul(0x100000001b3);
        *h2 = h2.wrapping_add(v ^ (*h1 >> 27));
        *h2 = h2.wrapping_mul(0x9e3779b97f4a7c15);
    };
    mix(&mut h1, &mut h2, blocks.len() as u64);
    for rb in blocks {
        mix(&mut h1, &mut h2, rb.pc);
        mix(&mut h1, &mut h2, rb.ops.len() as u64);
        for d in &rb.ops {
            mix(&mut h1, &mut h2, d.word as u64);
        }
    }
    (h1, h2)
}

impl Arm64JitEngine {
    pub fn new() -> Self {
        let disabled = std::env::var_os("CHRONOLOG_NO_JIT").is_some();
        Self {
            funcs: Vec::with_capacity(128),
            by_paddr: HashMap::with_capacity(128),
            chain: vec![Arm64FastJitEntry::default(); FAST_JIT_CHAIN_SIZE]
                .into_boxed_slice()
                .try_into()
                .unwrap_or_else(|_| unreachable!()),
            enabled: !disabled,
        }
    }

    #[inline(always)]
    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    #[inline(always)]
    pub fn lookup(&self, pc: u64, paddr: u64, el: u8) -> Option<u32> {
        self.by_paddr.get(&(pc, paddr, el)).copied()
    }

    #[inline(always)]
    pub fn lookup_chain(&self, pc: u64, tag: u64, budget: u64) -> Option<Arm64JitFn> {
        let idx = ((pc >> 2) as usize) & (FAST_JIT_CHAIN_SIZE - 1);
        let e = unsafe { self.chain.get_unchecked(idx) };
        if e.pc == pc && e.tag == tag && budget >= e.entry_len as u64 {
            e.func
        } else {
            None
        }
    }

    #[inline(always)]
    pub fn insert_chain(&mut self, pc: u64, tag: u64, entry_len: u32, func: Arm64JitFn) {
        let idx = ((pc >> 2) as usize) & (FAST_JIT_CHAIN_SIZE - 1);
        let e = unsafe { self.chain.get_unchecked_mut(idx) };
        e.pc = pc;
        e.tag = tag;
        e.entry_len = entry_len;
        e.func = Some(func);
    }

    #[inline(always)]
    pub fn invalidate_chain(&mut self) {
        for e in self.chain.iter_mut() {
            e.tag = 0;
        }
    }

    #[inline(always)]
    pub fn get(&self, slot: u32) -> Option<(Arm64JitFn, u32)> {
        if slot == 0 || slot == u32::MAX {
            return None;
        }
        self.funcs.get((slot - 1) as usize).copied()
    }

    pub fn invalidate_code(&mut self) {
        self.by_paddr.clear();
        self.invalidate_chain();
    }

    pub fn compile_superblock(
        &mut self,
        blocks: &[Arm64RegionBlock],
        entry_paddr: u64,
        el: u8,
    ) -> u32 {
        if blocks.is_empty() || blocks[0].ops.is_empty() {
            return u32::MAX;
        }
        let entry_pc = blocks[0].pc;
        if let Some(&existing) = self.by_paddr.get(&(entry_pc, entry_paddr, el)) {
            return existing;
        }

        let (h1, h2) = hash_region(blocks);
        let content_key = (entry_pc, el, h1, h2);

        let mut guard = GLOBAL_ARM64_JIT.lock().unwrap();
        if let Some(&cached) = guard.by_content.get(&content_key) {
            return match cached {
                CachedCompile::Compiled(f, entry_len) => {
                    self.funcs.push((f, entry_len));
                    let slot = self.funcs.len() as u32;
                    self.by_paddr.insert((entry_pc, entry_paddr, el), slot);
                    slot
                }
                CachedCompile::Unjittable => {
                    self.by_paddr.insert((entry_pc, entry_paddr, el), u32::MAX);
                    u32::MAX
                }
            };
        }

        if guard.next_id >= MAX_JIT_FUNCTIONS {
            return u32::MAX;
        }

        let GlobalArm64JitCache {
            ref mut module,
            ref mut fb_ctx,
            ref mut next_id,
            ref mut by_content,
            ref refill_read_id,
            ref refill_write_id,
        } = *guard;

        // Build pc -> block index map and analyze register/flag/memory/loop usage.
        let mut pc_to_idx: HashMap<u64, usize> = HashMap::with_capacity(blocks.len());
        for (idx, rb) in blocks.iter().enumerate() {
            pc_to_idx.insert(rb.pc, idx);
        }

        let mut used_regs = 0u32;
        let mut uses_nzcv = false;
        let mut has_read = false;
        let mut has_write = false;
        let mut has_internal_loop = false;
        let mark_xr = |r: u8, mask: &mut u32| {
            if r < 31 {
                *mask |= 1u32 << r;
            }
        };
        let mark_xsp = |r: u8, mask: &mut u32| {
            if r < 32 {
                *mask |= 1u32 << r;
            }
        };

        for (idx, rb) in blocks.iter().enumerate() {
            let mut cur_pc = rb.pc;
            for d in &rb.ops {
                if !is_jittable_op(d) {
                    by_content.insert(content_key, CachedCompile::Unjittable);
                    self.by_paddr.insert((entry_pc, entry_paddr, el), u32::MAX);
                    return u32::MAX;
                }
                match d.op {
                    Op::Nop => {}
                    Op::AddImm => {
                        mark_xsp(d.rn, &mut used_regs);
                        if d.a & 4 != 0 {
                            uses_nzcv = true;
                            mark_xr(d.rd, &mut used_regs);
                        } else {
                            mark_xsp(d.rd, &mut used_regs);
                        }
                    }
                    Op::LogImm => {
                        mark_xr(d.rn, &mut used_regs);
                        if (d.a >> 1) == 3 {
                            uses_nzcv = true;
                            mark_xr(d.rd, &mut used_regs);
                        } else {
                            mark_xsp(d.rd, &mut used_regs);
                        }
                    }
                    Op::MovW => {
                        mark_xr(d.rd, &mut used_regs);
                    }
                    Op::Bitfield => {
                        mark_xr(d.rn, &mut used_regs);
                        mark_xr(d.rd, &mut used_regs);
                    }
                    Op::Adr => {
                        mark_xr(d.rd, &mut used_regs);
                    }
                    Op::MovReg => {
                        mark_xr(d.rm, &mut used_regs);
                        mark_xr(d.rd, &mut used_regs);
                    }
                    Op::LogReg => {
                        mark_xr(d.rn, &mut used_regs);
                        mark_xr(d.rm, &mut used_regs);
                        mark_xr(d.rd, &mut used_regs);
                        if ((d.a >> 1) & 3) == 3 {
                            uses_nzcv = true;
                        }
                    }
                    Op::AddReg => {
                        mark_xr(d.rn, &mut used_regs);
                        mark_xr(d.rm, &mut used_regs);
                        mark_xr(d.rd, &mut used_regs);
                        if d.a & 4 != 0 {
                            uses_nzcv = true;
                        }
                    }
                    Op::AddExt => {
                        mark_xsp(d.rn, &mut used_regs);
                        mark_xr(d.rm, &mut used_regs);
                        if d.a & 4 != 0 {
                            uses_nzcv = true;
                            mark_xr(d.rd, &mut used_regs);
                        } else {
                            mark_xsp(d.rd, &mut used_regs);
                        }
                    }
                    Op::CSel => {
                        uses_nzcv = true;
                        mark_xr(d.rn, &mut used_regs);
                        mark_xr(d.rm, &mut used_regs);
                        mark_xr(d.rd, &mut used_regs);
                    }
                    Op::CCmp => {
                        uses_nzcv = true;
                        mark_xr(d.rn, &mut used_regs);
                        if d.a & 4 == 0 {
                            mark_xr(d.rm, &mut used_regs);
                        }
                    }
                    Op::Extr | Op::Dp2 => {
                        mark_xr(d.rn, &mut used_regs);
                        mark_xr(d.rm, &mut used_regs);
                        mark_xr(d.rd, &mut used_regs);
                    }
                    Op::Dp3 => {
                        let ra = ((d.word >> 10) & 31) as u8;
                        mark_xr(d.rn, &mut used_regs);
                        mark_xr(d.rm, &mut used_regs);
                        mark_xr(ra, &mut used_regs);
                        mark_xr(d.rd, &mut used_regs);
                    }
                    Op::LdSt => {
                        mark_xsp(d.rn, &mut used_regs);
                        mark_xr(d.rd, &mut used_regs);
                        if d.b == 0 {
                            has_write = true;
                        } else {
                            has_read = true;
                        }
                    }
                    Op::LdStReg => {
                        mark_xsp(d.rn, &mut used_regs);
                        mark_xr(d.rm, &mut used_regs);
                        mark_xr(d.rd, &mut used_regs);
                        if d.b == 0 {
                            has_write = true;
                        } else {
                            has_read = true;
                        }
                    }
                    Op::LdStPair => {
                        mark_xsp(d.rn, &mut used_regs);
                        mark_xr(d.rd, &mut used_regs);
                        mark_xr(d.rm, &mut used_regs);
                        if d.b == 0 {
                            has_write = true;
                        } else {
                            has_read = true;
                        }
                    }
                    Op::B => {
                        if d.a != 0 {
                            used_regs |= 1u32 << 30;
                        }
                        let target = cur_pc.wrapping_add(d.imm);
                        if let Some(&tidx) = pc_to_idx.get(&target) {
                            if tidx <= idx {
                                has_internal_loop = true;
                            }
                        }
                    }
                    Op::BCond => {
                        uses_nzcv = true;
                        let target = cur_pc.wrapping_add(d.imm);
                        if let Some(&tidx) = pc_to_idx.get(&target) {
                            if tidx <= idx {
                                has_internal_loop = true;
                            }
                        }
                    }
                    Op::Cbz | Op::Tbz => {
                        mark_xr(d.rd, &mut used_regs);
                        let target = cur_pc.wrapping_add(d.imm);
                        if let Some(&tidx) = pc_to_idx.get(&target) {
                            if tidx <= idx {
                                has_internal_loop = true;
                            }
                        }
                    }
                    Op::BrReg => {
                        mark_xr(d.rn, &mut used_regs);
                        if d.a != 0 {
                            used_regs |= 1u32 << 30;
                        }
                    }
                    _ => unreachable!(),
                }
                cur_pc = cur_pc.wrapping_add(4);
            }
        }

        if !has_internal_loop {
            by_content.insert(content_key, CachedCompile::Unjittable);
            self.by_paddr.insert((entry_pc, entry_paddr, el), u32::MAX);
            return u32::MAX;
        }

        let has_mem = has_read || has_write;
        let ptr_ty = module.target_config().pointer_type();
        let mut ctx = module.make_context();
        ctx.func.signature.params.push(AbiParam::new(ptr_ty)); // state
        ctx.func.signature.params.push(AbiParam::new(types::I64)); // budget
        ctx.func.signature.returns.push(AbiParam::new(types::I64)); // executed | (bail << 63)

        let fn_name = format!("a64_sb_{}_{:x}", *next_id, entry_pc);
        let Ok(func_id) = module.declare_function(&fn_name, Linkage::Local, &ctx.func.signature) else {
            return u32::MAX;
        };

        {
            let refill_read_ref = if has_read {
                Some(module.declare_func_in_func(*refill_read_id, &mut ctx.func))
            } else {
                None
            };
            let refill_write_ref = if has_write {
                Some(module.declare_func_in_func(*refill_write_id, &mut ctx.func))
            } else {
                None
            };

            let mut b = FunctionBuilder::new(&mut ctx.func, fb_ctx);
            let entry_ir = b.create_block();
            b.append_block_params_for_function_params(entry_ir);
            b.switch_to_block(entry_ir);

            let state_ptr = b.block_params(entry_ir)[0];
            let init_budget = b.block_params(entry_ir)[1];
            let trusted = MemFlags::trusted();

            let x_base = b.ins().load(ptr_ty, trusted, state_ptr, offset_of!(Arm64JitState, x_ptr) as i32);
            let machine_ptr = if has_mem {
                Some(b.ins().load(ptr_ty, trusted, state_ptr, offset_of!(Arm64JitState, machine_ptr) as i32))
            } else {
                None
            };
            let r_tlb_base = if has_read {
                Some(b.ins().load(ptr_ty, trusted, state_ptr, offset_of!(Arm64JitState, fast_read_tlb) as i32))
            } else {
                None
            };
            let w_tlb_base = if has_write {
                Some(b.ins().load(ptr_ty, trusted, state_ptr, offset_of!(Arm64JitState, fast_write_tlb) as i32))
            } else {
                None
            };
            let tag_expected = if has_mem {
                Some(b.ins().load(types::I64, trusted, state_ptr, offset_of!(Arm64JitState, fast_tag) as i32))
            } else {
                None
            };

            let budget_var = b.declare_var(types::I64);
            b.def_var(budget_var, init_budget);

            let nzcv_var = if uses_nzcv {
                let v = b.declare_var(types::I32);
                let raw = b.ins().load(types::I64, trusted, state_ptr, offset_of!(Arm64JitState, nzcv) as i32);
                let low = b.ins().ireduce(types::I32, raw);
                b.def_var(v, low);
                Some(v)
            } else {
                None
            };

            let mut reg_vars: [Option<Variable>; 32] = [None; 32];
            for r in 0..32usize {
                if (used_regs & (1u32 << r)) != 0 {
                    let var = b.declare_var(types::I64);
                    let init_v = b.ins().load(types::I64, trusted, x_base, (r * 8) as i32);
                    b.def_var(var, init_v);
                    reg_vars[r] = Some(var);
                }
            }

            let ir_blocks: Vec<Block> = (0..blocks.len()).map(|_| b.create_block()).collect();
            let shared_exit = b.create_block();
            b.append_block_param(shared_exit, types::I64); // exit_pc
            let shared_bail = b.create_block();
            b.append_block_param(shared_bail, types::I64); // done_in_blk
            b.append_block_param(shared_bail, types::I64); // bail_pc

            let flush_state = |b: &mut FunctionBuilder, reg_vars: &[Option<Variable>; 32]| {
                for r in 0..32usize {
                    if let Some(var) = reg_vars[r] {
                        let v = b.use_var(var);
                        b.ins().store(trusted, v, x_base, (r * 8) as i32);
                    }
                }
                if let Some(nv) = nzcv_var {
                    let f32v = b.use_var(nv);
                    let f64v = b.ins().uextend(types::I64, f32v);
                    b.ins().store(trusted, f64v, state_ptr, offset_of!(Arm64JitState, nzcv) as i32);
                }
            };

            b.ins().jump(ir_blocks[0], &[]);

            let emit_exit_const = |b: &mut FunctionBuilder, target_pc: u64| {
                let pc_v = b.ins().iconst(types::I64, target_pc as i64);
                b.ins().jump(shared_exit, &[BlockArg::Value(pc_v)]);
            };

            let emit_edge = |b: &mut FunctionBuilder, target_pc: u64| {
                if let Some(&tidx) = pc_to_idx.get(&target_pc) {
                    let needed = blocks[tidx].ops.len() as i64;
                    let cur_b = b.use_var(budget_var);
                    let enough = b.ins().icmp_imm(IntCC::UnsignedGreaterThanOrEqual, cur_b, needed);
                    let exit_pc_v = b.ins().iconst(types::I64, target_pc as i64);
                    b.ins().brif(
                        enough,
                        ir_blocks[tidx],
                        &[],
                        shared_exit,
                        &[BlockArg::Value(exit_pc_v)],
                    );
                } else {
                    emit_exit_const(b, target_pc);
                }
            };

            for (blk_idx, rb) in blocks.iter().enumerate() {
                b.switch_to_block(ir_blocks[blk_idx]);
                let len = rb.ops.len();
                let mut cur_pc = rb.pc;
                let mut terminated = false;
                let mut cached_rpage: [Option<(Value, Value)>; 32] = [None; 32];
                let mut cached_wpage: [Option<(Value, Value)>; 32] = [None; 32];

                for (i, d) in rb.ops.iter().enumerate() {
                    let sf = (d.a & 1) != 0;
                    let rd = d.rd as usize;
                    let rn = d.rn as usize;
                    let rm = d.rm as usize;
                    let next_pc = cur_pc.wrapping_add(4);

                    let inv_reg = |r: usize, rp: &mut [Option<(Value, Value)>; 32], wp: &mut [Option<(Value, Value)>; 32]| {
                        if r < 32 {
                            rp[r] = None;
                            wp[r] = None;
                        }
                    };

                    match d.op {
                        Op::Nop => {}
                        Op::AddImm => {
                            let a = read_xsp(&mut b, rn, &reg_vars);
                            let sub = (d.a & 2) != 0;
                            let imm_v = b.ins().iconst(types::I64, d.imm as i64);
                            if (d.a & 4) != 0 {
                                let (res, fl) = emit_addsub(&mut b, a, imm_v, sub, sf);
                                b.def_var(nzcv_var.unwrap(), fl);
                                write_wx(&mut b, rd, res, &reg_vars);
                                if rd < 31 {
                                    inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                                }
                            } else {
                                let raw = if sub {
                                    b.ins().isub(a, imm_v)
                                } else {
                                    b.ins().iadd(a, imm_v)
                                };
                                let res = zext_if32(&mut b, raw, sf);
                                write_wsp(&mut b, rd, res, &reg_vars);
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::LogImm => {
                            let a = read_xr(&mut b, rn, &reg_vars);
                            let opc = d.a >> 1;
                            let imm_v = b.ins().iconst(types::I64, d.imm as i64);
                            let raw = match opc {
                                0 | 3 => b.ins().band(a, imm_v),
                                1 => b.ins().bor(a, imm_v),
                                _ => b.ins().bxor(a, imm_v),
                            };
                            let res = zext_if32(&mut b, raw, sf);
                            if opc == 3 {
                                let fl = emit_logic_flags(&mut b, res, sf);
                                b.def_var(nzcv_var.unwrap(), fl);
                                write_wx(&mut b, rd, res, &reg_vars);
                                if rd < 31 {
                                    inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                                }
                            } else {
                                write_wsp(&mut b, rd, res, &reg_vars);
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::MovW => {
                            let res = match d.a >> 1 {
                                0 => {
                                    let v = if sf { !d.imm } else { (!d.imm) & 0xffff_ffff };
                                    b.ins().iconst(types::I64, v as i64)
                                }
                                2 => {
                                    let v = if sf { d.imm } else { d.imm & 0xffff_ffff };
                                    b.ins().iconst(types::I64, v as i64)
                                }
                                _ => {
                                    let cur = read_xr(&mut b, rd, &reg_vars);
                                    let cleared = b.ins().band_imm(cur, !(0xffffu64 << d.b) as i64);
                                    let imm_v = b.ins().iconst(types::I64, d.imm as i64);
                                    let merged = b.ins().bor(cleared, imm_v);
                                    zext_if32(&mut b, merged, sf)
                                }
                            };
                            write_wx(&mut b, rd, res, &reg_vars);
                            if rd < 31 {
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::Bitfield => {
                            let immr = d.b as u32;
                            let imms = d.c as u32;
                            let width: u32 = if sf { 64 } else { 32 };
                            let src = read_xr(&mut b, rn, &reg_vars);
                            let raw = match d.a >> 1 {
                                0 => {
                                    // SBFM
                                    if imms >= immr {
                                        let shifted = if immr == 0 { src } else { b.ins().ushr_imm(src, immr as i64) };
                                        emit_sext(&mut b, shifted, imms - immr + 1)
                                    } else {
                                        let w = imms + 1;
                                        let m = mask_u64(w);
                                        let mv = b.ins().iconst(types::I64, m as i64);
                                        let masked = b.ins().band(src, mv);
                                        let se = emit_sext(&mut b, masked, w);
                                        b.ins().ishl_imm(se, (width - immr) as i64)
                                    }
                                }
                                1 => {
                                    // BFM
                                    let dst = read_xr(&mut b, rd, &reg_vars);
                                    if imms >= immr {
                                        let w = imms - immr + 1;
                                        let m = mask_u64(w);
                                        let inv_m = b.ins().iconst(types::I64, (!m) as i64);
                                        let m_v = b.ins().iconst(types::I64, m as i64);
                                        let d_clr = b.ins().band(dst, inv_m);
                                        let s_sh = if immr == 0 { src } else { b.ins().ushr_imm(src, immr as i64) };
                                        let s_m = b.ins().band(s_sh, m_v);
                                        b.ins().bor(d_clr, s_m)
                                    } else {
                                        let w = imms + 1;
                                        let lsb = width - immr;
                                        let m = mask_u64(w);
                                        let inv_m = b.ins().iconst(types::I64, (!(m << lsb)) as i64);
                                        let m_v = b.ins().iconst(types::I64, m as i64);
                                        let d_clr = b.ins().band(dst, inv_m);
                                        let s_m = b.ins().band(src, m_v);
                                        let s_sh = b.ins().ishl_imm(s_m, lsb as i64);
                                        b.ins().bor(d_clr, s_sh)
                                    }
                                }
                                _ => {
                                    // UBFM
                                    if imms >= immr {
                                        let w = imms - immr + 1;
                                        let s_sh = if immr == 0 { src } else { b.ins().ushr_imm(src, immr as i64) };
                                        if w >= 64 {
                                            s_sh
                                        } else {
                                            let m_v = b.ins().iconst(types::I64, mask_u64(w) as i64);
                                            b.ins().band(s_sh, m_v)
                                        }
                                    } else {
                                        let w = imms + 1;
                                        let m_v = b.ins().iconst(types::I64, mask_u64(w) as i64);
                                        let s_m = b.ins().band(src, m_v);
                                        b.ins().ishl_imm(s_m, (width - immr) as i64)
                                    }
                                }
                            };
                            let res = zext_if32(&mut b, raw, sf);
                            write_wx(&mut b, rd, res, &reg_vars);
                            if rd < 31 {
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::Adr => {
                            let val = if d.a != 0 {
                                (cur_pc & !0xfff).wrapping_add(d.imm << 12)
                            } else {
                                cur_pc.wrapping_add(d.imm)
                            };
                            let v = b.ins().iconst(types::I64, val as i64);
                            write_wx(&mut b, rd, v, &reg_vars);
                            if rd < 31 {
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::MovReg => {
                            let src = read_xr(&mut b, rm, &reg_vars);
                            let res = zext_if32(&mut b, src, sf);
                            write_wx(&mut b, rd, res, &reg_vars);
                            if rd < 31 {
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::LogReg => {
                            let m_val = read_xr(&mut b, rm, &reg_vars);
                            let mut rhs = emit_shift_reg(&mut b, m_val, d.b, d.c, sf);
                            if (d.a & 8) != 0 {
                                rhs = b.ins().bnot(rhs);
                            }
                            let a = read_xr(&mut b, rn, &reg_vars);
                            let opc = (d.a >> 1) & 3;
                            let raw = match opc {
                                0 | 3 => b.ins().band(a, rhs),
                                1 => b.ins().bor(a, rhs),
                                _ => b.ins().bxor(a, rhs),
                            };
                            let res = zext_if32(&mut b, raw, sf);
                            if opc == 3 {
                                let fl = emit_logic_flags(&mut b, res, sf);
                                b.def_var(nzcv_var.unwrap(), fl);
                            }
                            write_wx(&mut b, rd, res, &reg_vars);
                            if rd < 31 {
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::AddReg => {
                            let a = read_xr(&mut b, rn, &reg_vars);
                            let m_val = read_xr(&mut b, rm, &reg_vars);
                            let rhs = emit_shift_reg(&mut b, m_val, d.b, d.c, sf);
                            let sub = (d.a & 2) != 0;
                            let res = if (d.a & 4) != 0 {
                                let (r, fl) = emit_addsub(&mut b, a, rhs, sub, sf);
                                b.def_var(nzcv_var.unwrap(), fl);
                                r
                            } else {
                                let raw = if sub { b.ins().isub(a, rhs) } else { b.ins().iadd(a, rhs) };
                                zext_if32(&mut b, raw, sf)
                            };
                            write_wx(&mut b, rd, res, &reg_vars);
                            if rd < 31 {
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::AddExt => {
                            let a = read_xsp(&mut b, rn, &reg_vars);
                            let m_val = read_xr(&mut b, rm, &reg_vars);
                            let rhs = emit_extend_reg(&mut b, m_val, d.b, d.c);
                            let sub = (d.a & 2) != 0;
                            if (d.a & 4) != 0 {
                                let (res, fl) = emit_addsub(&mut b, a, rhs, sub, sf);
                                b.def_var(nzcv_var.unwrap(), fl);
                                write_wx(&mut b, rd, res, &reg_vars);
                                if rd < 31 {
                                    inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                                }
                            } else {
                                let raw = if sub { b.ins().isub(a, rhs) } else { b.ins().iadd(a, rhs) };
                                let res = zext_if32(&mut b, raw, sf);
                                write_wsp(&mut b, rd, res, &reg_vars);
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::CSel => {
                            let c_ok = emit_cond(&mut b, nzcv_var.unwrap(), d.b);
                            let a = read_xr(&mut b, rn, &reg_vars);
                            let m_val = read_xr(&mut b, rm, &reg_vars);
                            let alt = match d.c {
                                0 => m_val,
                                1 => b.ins().iadd_imm(m_val, 1),
                                2 => b.ins().bnot(m_val),
                                _ => b.ins().ineg(m_val),
                            };
                            let raw = b.ins().select(c_ok, a, alt);
                            let res = zext_if32(&mut b, raw, sf);
                            write_wx(&mut b, rd, res, &reg_vars);
                            if rd < 31 {
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::CCmp => {
                            let c_ok = emit_cond(&mut b, nzcv_var.unwrap(), d.b);
                            let a = read_xr(&mut b, rn, &reg_vars);
                            let rhs = if (d.a & 4) != 0 {
                                b.ins().iconst(types::I64, d.rm as i64)
                            } else {
                                read_xr(&mut b, rm, &reg_vars)
                            };
                            let (_, fl_true) = emit_addsub(&mut b, a, rhs, (d.a & 2) != 0, sf);
                            let fl_false = b.ins().iconst(types::I32, ((d.c as u32) << 28) as i32 as i64);
                            let fl = b.ins().select(c_ok, fl_true, fl_false);
                            b.def_var(nzcv_var.unwrap(), fl);
                        }
                        Op::Extr => {
                            let lsb = d.b as u32;
                            let hi = read_xr(&mut b, rn, &reg_vars);
                            let lo = read_xr(&mut b, rm, &reg_vars);
                            let res = if sf {
                                if lsb == 0 {
                                    lo
                                } else {
                                    let p1 = b.ins().ushr_imm(lo, lsb as i64);
                                    let p2 = b.ins().ishl_imm(hi, (64 - lsb) as i64);
                                    b.ins().bor(p1, p2)
                                }
                            } else {
                                let lo32 = b.ins().band_imm(lo, 0xffff_ffff);
                                let hi_sh = b.ins().ishl_imm(hi, 32);
                                let comb = b.ins().bor(hi_sh, lo32);
                                let sh = if lsb == 0 { comb } else { b.ins().ushr_imm(comb, lsb as i64) };
                                b.ins().band_imm(sh, 0xffff_ffff)
                            };
                            write_wx(&mut b, rd, res, &reg_vars);
                            if rd < 31 {
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::Dp2 => {
                            let a = read_xr(&mut b, rn, &reg_vars);
                            let rhs = read_xr(&mut b, rm, &reg_vars);
                            let res = match d.b {
                                8 => {
                                    // LSLV
                                    if sf {
                                        let sh = b.ins().band_imm(rhs, 63);
                                        b.ins().ishl(a, sh)
                                    } else {
                                        let a32 = b.ins().ireduce(types::I32, a);
                                        let sh = b.ins().band_imm(rhs, 31);
                                        let sh32 = b.ins().ireduce(types::I32, sh);
                                        let r32 = b.ins().ishl(a32, sh32);
                                        b.ins().uextend(types::I64, r32)
                                    }
                                }
                                9 => {
                                    // LSRV
                                    if sf {
                                        let sh = b.ins().band_imm(rhs, 63);
                                        b.ins().ushr(a, sh)
                                    } else {
                                        let a32 = b.ins().ireduce(types::I32, a);
                                        let sh = b.ins().band_imm(rhs, 31);
                                        let sh32 = b.ins().ireduce(types::I32, sh);
                                        let r32 = b.ins().ushr(a32, sh32);
                                        b.ins().uextend(types::I64, r32)
                                    }
                                }
                                10 => {
                                    // ASRV
                                    if sf {
                                        let sh = b.ins().band_imm(rhs, 63);
                                        b.ins().sshr(a, sh)
                                    } else {
                                        let a32 = b.ins().ireduce(types::I32, a);
                                        let sh = b.ins().band_imm(rhs, 31);
                                        let sh32 = b.ins().ireduce(types::I32, sh);
                                        let r32 = b.ins().sshr(a32, sh32);
                                        b.ins().uextend(types::I64, r32)
                                    }
                                }
                                11 => {
                                    // RORV
                                    if sf {
                                        let sh = b.ins().band_imm(rhs, 63);
                                        b.ins().rotr(a, sh)
                                    } else {
                                        let a32 = b.ins().ireduce(types::I32, a);
                                        let sh = b.ins().band_imm(rhs, 31);
                                        let sh32 = b.ins().ireduce(types::I32, sh);
                                        let r32 = b.ins().rotr(a32, sh32);
                                        b.ins().uextend(types::I64, r32)
                                    }
                                }
                                2 => {
                                    // UDIV (div by 0 -> 0 in ARM64)
                                    if sf {
                                        let is_zero = b.ins().icmp_imm(IntCC::Equal, rhs, 0);
                                        let z_blk = b.create_block();
                                        let d_blk = b.create_block();
                                        let m_blk = b.create_block();
                                        b.append_block_param(m_blk, types::I64);
                                        b.ins().brif(is_zero, z_blk, &[], d_blk, &[]);
                                        b.switch_to_block(z_blk);
                                        let z = b.ins().iconst(types::I64, 0);
                                        b.ins().jump(m_blk, &[BlockArg::Value(z)]);
                                        b.switch_to_block(d_blk);
                                        let q = b.ins().udiv(a, rhs);
                                        b.ins().jump(m_blk, &[BlockArg::Value(q)]);
                                        b.switch_to_block(m_blk);
                                        b.block_params(m_blk)[0]
                                    } else {
                                        let a32 = b.ins().ireduce(types::I32, a);
                                        let b32 = b.ins().ireduce(types::I32, rhs);
                                        let is_zero = b.ins().icmp_imm(IntCC::Equal, b32, 0);
                                        let z_blk = b.create_block();
                                        let d_blk = b.create_block();
                                        let m_blk = b.create_block();
                                        b.append_block_param(m_blk, types::I32);
                                        b.ins().brif(is_zero, z_blk, &[], d_blk, &[]);
                                        b.switch_to_block(z_blk);
                                        let z = b.ins().iconst(types::I32, 0);
                                        b.ins().jump(m_blk, &[BlockArg::Value(z)]);
                                        b.switch_to_block(d_blk);
                                        let q = b.ins().udiv(a32, b32);
                                        b.ins().jump(m_blk, &[BlockArg::Value(q)]);
                                        b.switch_to_block(m_blk);
                                        let r32 = b.block_params(m_blk)[0];
                                        b.ins().uextend(types::I64, r32)
                                    }
                                }
                                3 => {
                                    // SDIV (div by 0 -> 0; MIN / -1 -> MIN in ARM64)
                                    if sf {
                                        let is_zero = b.ins().icmp_imm(IntCC::Equal, rhs, 0);
                                        let is_min = b.ins().icmp_imm(IntCC::Equal, a, i64::MIN);
                                        let is_neg1 = b.ins().icmp_imm(IntCC::Equal, rhs, -1);
                                        let is_ovf = b.ins().band(is_min, is_neg1);
                                        let special = b.ins().bor(is_zero, is_ovf);
                                        let s_blk = b.create_block();
                                        let d_blk = b.create_block();
                                        let m_blk = b.create_block();
                                        b.append_block_param(m_blk, types::I64);
                                        b.ins().brif(special, s_blk, &[], d_blk, &[]);
                                        b.switch_to_block(s_blk);
                                        let z = b.ins().iconst(types::I64, 0);
                                        let minv = b.ins().iconst(types::I64, i64::MIN);
                                        let sv = b.ins().select(is_zero, z, minv);
                                        b.ins().jump(m_blk, &[BlockArg::Value(sv)]);
                                        b.switch_to_block(d_blk);
                                        let q = b.ins().sdiv(a, rhs);
                                        b.ins().jump(m_blk, &[BlockArg::Value(q)]);
                                        b.switch_to_block(m_blk);
                                        b.block_params(m_blk)[0]
                                    } else {
                                        let a32 = b.ins().ireduce(types::I32, a);
                                        let b32 = b.ins().ireduce(types::I32, rhs);
                                        let is_zero = b.ins().icmp_imm(IntCC::Equal, b32, 0);
                                        let is_min = b.ins().icmp_imm(IntCC::Equal, a32, i32::MIN as i64);
                                        let is_neg1 = b.ins().icmp_imm(IntCC::Equal, b32, -1);
                                        let is_ovf = b.ins().band(is_min, is_neg1);
                                        let special = b.ins().bor(is_zero, is_ovf);
                                        let s_blk = b.create_block();
                                        let d_blk = b.create_block();
                                        let m_blk = b.create_block();
                                        b.append_block_param(m_blk, types::I32);
                                        b.ins().brif(special, s_blk, &[], d_blk, &[]);
                                        b.switch_to_block(s_blk);
                                        let z = b.ins().iconst(types::I32, 0);
                                        let minv = b.ins().iconst(types::I32, i32::MIN as i64);
                                        let sv = b.ins().select(is_zero, z, minv);
                                        b.ins().jump(m_blk, &[BlockArg::Value(sv)]);
                                        b.switch_to_block(d_blk);
                                        let q = b.ins().sdiv(a32, b32);
                                        b.ins().jump(m_blk, &[BlockArg::Value(q)]);
                                        b.switch_to_block(m_blk);
                                        let r32 = b.block_params(m_blk)[0];
                                        b.ins().uextend(types::I64, r32)
                                    }
                                }
                                _ => unreachable!(),
                            };
                            write_wx(&mut b, rd, res, &reg_vars);
                            if rd < 31 {
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::Dp3 => {
                            let op31 = (d.word >> 21) & 7;
                            let o0 = (d.word >> 15) & 1 != 0;
                            let ra = ((d.word >> 10) & 31) as usize;
                            let a = read_xr(&mut b, rn, &reg_vars);
                            let m_val = read_xr(&mut b, rm, &reg_vars);
                            let c = read_xr(&mut b, ra, &reg_vars);
                            let res = match op31 {
                                0 => {
                                    let p = b.ins().imul(a, m_val);
                                    let r = if o0 { b.ins().isub(c, p) } else { b.ins().iadd(c, p) };
                                    zext_if32(&mut b, r, sf)
                                }
                                1 => {
                                    let a32 = b.ins().ireduce(types::I32, a);
                                    let b32 = b.ins().ireduce(types::I32, m_val);
                                    let a64 = b.ins().sextend(types::I64, a32);
                                    let b64 = b.ins().sextend(types::I64, b32);
                                    let p = b.ins().imul(a64, b64);
                                    if o0 { b.ins().isub(c, p) } else { b.ins().iadd(c, p) }
                                }
                                5 => {
                                    let a32 = b.ins().ireduce(types::I32, a);
                                    let b32 = b.ins().ireduce(types::I32, m_val);
                                    let a64 = b.ins().uextend(types::I64, a32);
                                    let b64 = b.ins().uextend(types::I64, b32);
                                    let p = b.ins().imul(a64, b64);
                                    if o0 { b.ins().isub(c, p) } else { b.ins().iadd(c, p) }
                                }
                                2 => b.ins().smulhi(a, m_val),
                                6 => b.ins().umulhi(a, m_val),
                                _ => unreachable!(),
                            };
                            write_wx(&mut b, rd, res, &reg_vars);
                            if rd < 31 {
                                inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::LdSt | Op::LdStReg => {
                            let bytes = d.a as i64;
                            let base = read_xsp(&mut b, rn, &reg_vars);
                            let (vaddr, wb_kind) = if matches!(d.op, Op::LdSt) {
                                let va = if d.c == 1 {
                                    base
                                } else if d.imm == 0 {
                                    base
                                } else {
                                    let imm_v = b.ins().iconst(types::I64, d.imm as i64);
                                    b.ins().iadd(base, imm_v)
                                };
                                (va, d.c)
                            } else {
                                let scale = (d.a as u32).trailing_zeros() as u8;
                                let m_val = read_xr(&mut b, rm, &reg_vars);
                                let off = emit_extend_reg(&mut b, m_val, d.c & 7, if (d.c & 8) != 0 { scale } else { 0 });
                                (b.ins().iadd(base, off), 0)
                            };
                            let page_off = b.ins().band_imm(vaddr, 0xfff);
                            let vpn = b.ins().ushr_imm(vaddr, 12);
                            let intra = if bytes == 1 {
                                None
                            } else {
                                Some(b.ins().icmp_imm(IntCC::UnsignedLessThanOrEqual, page_off, 0x1000 - bytes))
                            };

                            if d.b == 0 {
                                // Store
                                let val = read_xr(&mut b, rd, &reg_vars);
                                let hptr = emit_tlb_lookup(
                                    &mut b,
                                    vaddr,
                                    vpn,
                                    intra,
                                    cached_wpage[rn],
                                    w_tlb_base.unwrap(),
                                    tag_expected.unwrap(),
                                    refill_write_ref.unwrap(),
                                    machine_ptr.unwrap(),
                                    shared_bail,
                                    i,
                                    cur_pc,
                                    ptr_ty,
                                    trusted,
                                );
                                let addr = b.ins().iadd(hptr, page_off);
                                emit_host_store(&mut b, trusted, addr, 0, bytes, val);
                                cached_wpage[rn] = Some((vpn, hptr));
                            } else {
                                // Load
                                let hptr = emit_tlb_lookup(
                                    &mut b,
                                    vaddr,
                                    vpn,
                                    intra,
                                    cached_rpage[rn],
                                    r_tlb_base.unwrap(),
                                    tag_expected.unwrap(),
                                    refill_read_ref.unwrap(),
                                    machine_ptr.unwrap(),
                                    shared_bail,
                                    i,
                                    cur_pc,
                                    ptr_ty,
                                    trusted,
                                );
                                let addr = b.ins().iadd(hptr, page_off);
                                let raw = emit_host_load(&mut b, trusted, addr, 0, bytes);
                                let res = match d.b {
                                    1 => raw,
                                    2 => emit_sext(&mut b, raw, (bytes * 8) as u32),
                                    _ => {
                                        let se = emit_sext(&mut b, raw, (bytes * 8) as u32);
                                        b.ins().band_imm(se, 0xffff_ffff)
                                    }
                                };
                                cached_rpage[rn] = Some((vpn, hptr));
                                write_wx(&mut b, rd, res, &reg_vars);
                                if rd < 31 {
                                    inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                                }
                            }
                            if wb_kind == 1 {
                                let imm_v = b.ins().iconst(types::I64, d.imm as i64);
                                let nw = b.ins().iadd(base, imm_v);
                                write_wsp(&mut b, rn, nw, &reg_vars);
                                inv_reg(rn, &mut cached_rpage, &mut cached_wpage);
                            } else if wb_kind == 2 {
                                write_wsp(&mut b, rn, vaddr, &reg_vars);
                                inv_reg(rn, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::LdStPair => {
                            let bytes = d.a as i64;
                            let base = read_xsp(&mut b, rn, &reg_vars);
                            let vaddr = if d.c == 1 || d.imm == 0 {
                                base
                            } else {
                                let imm_v = b.ins().iconst(types::I64, d.imm as i64);
                                b.ins().iadd(base, imm_v)
                            };
                            let page_off = b.ins().band_imm(vaddr, 0xfff);
                            let vpn = b.ins().ushr_imm(vaddr, 12);
                            let intra = Some(b.ins().icmp_imm(
                                IntCC::UnsignedLessThanOrEqual,
                                page_off,
                                0x1000 - 2 * bytes,
                            ));
                            if d.b == 0 {
                                let v1 = read_xr(&mut b, rd, &reg_vars);
                                let v2 = read_xr(&mut b, rm, &reg_vars);
                                let hptr = emit_tlb_lookup(
                                    &mut b,
                                    vaddr,
                                    vpn,
                                    intra,
                                    cached_wpage[rn],
                                    w_tlb_base.unwrap(),
                                    tag_expected.unwrap(),
                                    refill_write_ref.unwrap(),
                                    machine_ptr.unwrap(),
                                    shared_bail,
                                    i,
                                    cur_pc,
                                    ptr_ty,
                                    trusted,
                                );
                                let addr = b.ins().iadd(hptr, page_off);
                                emit_host_store(&mut b, trusted, addr, 0, bytes, v1);
                                emit_host_store(&mut b, trusted, addr, bytes as i32, bytes, v2);
                                cached_wpage[rn] = Some((vpn, hptr));
                            } else {
                                let hptr = emit_tlb_lookup(
                                    &mut b,
                                    vaddr,
                                    vpn,
                                    intra,
                                    cached_rpage[rn],
                                    r_tlb_base.unwrap(),
                                    tag_expected.unwrap(),
                                    refill_read_ref.unwrap(),
                                    machine_ptr.unwrap(),
                                    shared_bail,
                                    i,
                                    cur_pc,
                                    ptr_ty,
                                    trusted,
                                );
                                let addr = b.ins().iadd(hptr, page_off);
                                let raw1 = emit_host_load(&mut b, trusted, addr, 0, bytes);
                                let raw2 = emit_host_load(&mut b, trusted, addr, bytes as i32, bytes);
                                let (r1, r2) = if d.b == 2 {
                                    (emit_sext(&mut b, raw1, 32), emit_sext(&mut b, raw2, 32))
                                } else {
                                    (raw1, raw2)
                                };
                                cached_rpage[rn] = Some((vpn, hptr));
                                write_wx(&mut b, rd, r1, &reg_vars);
                                write_wx(&mut b, rm, r2, &reg_vars);
                                if rd < 31 {
                                    inv_reg(rd, &mut cached_rpage, &mut cached_wpage);
                                }
                                if rm < 31 {
                                    inv_reg(rm, &mut cached_rpage, &mut cached_wpage);
                                }
                            }
                            if d.c == 1 {
                                let imm_v = b.ins().iconst(types::I64, d.imm as i64);
                                let nw = b.ins().iadd(base, imm_v);
                                write_wsp(&mut b, rn, nw, &reg_vars);
                                inv_reg(rn, &mut cached_rpage, &mut cached_wpage);
                            } else if d.c == 2 {
                                write_wsp(&mut b, rn, vaddr, &reg_vars);
                                inv_reg(rn, &mut cached_rpage, &mut cached_wpage);
                            }
                        }
                        Op::B => {
                            if d.a != 0 {
                                let lr = b.ins().iconst(types::I64, next_pc as i64);
                                write_wx(&mut b, 30, lr, &reg_vars);
                            }
                            let pb = b.use_var(budget_var);
                            let nb = b.ins().iadd_imm(pb, -(len as i64));
                            b.def_var(budget_var, nb);
                            let target = cur_pc.wrapping_add(d.imm);
                            emit_edge(&mut b, target);
                            terminated = true;
                        }
                        Op::BCond => {
                            let taken = emit_cond(&mut b, nzcv_var.unwrap(), d.a);
                            let pb = b.use_var(budget_var);
                            let nb = b.ins().iadd_imm(pb, -(len as i64));
                            b.def_var(budget_var, nb);
                            let taken_pc = cur_pc.wrapping_add(d.imm);
                            let taken_blk = b.create_block();
                            let fall_blk = b.create_block();
                            b.ins().brif(taken, taken_blk, &[], fall_blk, &[]);
                            b.switch_to_block(taken_blk);
                            emit_edge(&mut b, taken_pc);
                            b.switch_to_block(fall_blk);
                            emit_edge(&mut b, next_pc);
                            terminated = true;
                        }
                        Op::Cbz => {
                            let raw = read_xr(&mut b, rd, &reg_vars);
                            let v = zext_if32(&mut b, raw, sf);
                            let cc = if (d.a & 2) != 0 { IntCC::NotEqual } else { IntCC::Equal };
                            let taken = b.ins().icmp_imm(cc, v, 0);
                            let pb = b.use_var(budget_var);
                            let nb = b.ins().iadd_imm(pb, -(len as i64));
                            b.def_var(budget_var, nb);
                            let taken_pc = cur_pc.wrapping_add(d.imm);
                            let taken_blk = b.create_block();
                            let fall_blk = b.create_block();
                            b.ins().brif(taken, taken_blk, &[], fall_blk, &[]);
                            b.switch_to_block(taken_blk);
                            emit_edge(&mut b, taken_pc);
                            b.switch_to_block(fall_blk);
                            emit_edge(&mut b, next_pc);
                            terminated = true;
                        }
                        Op::Tbz => {
                            let raw = read_xr(&mut b, rd, &reg_vars);
                            let bit = b.ins().ushr_imm(raw, d.a as i64);
                            let masked = b.ins().band_imm(bit, 1);
                            let cc = if d.b != 0 { IntCC::NotEqual } else { IntCC::Equal };
                            let taken = b.ins().icmp_imm(cc, masked, 0);
                            let pb = b.use_var(budget_var);
                            let nb = b.ins().iadd_imm(pb, -(len as i64));
                            b.def_var(budget_var, nb);
                            let taken_pc = cur_pc.wrapping_add(d.imm);
                            let taken_blk = b.create_block();
                            let fall_blk = b.create_block();
                            b.ins().brif(taken, taken_blk, &[], fall_blk, &[]);
                            b.switch_to_block(taken_blk);
                            emit_edge(&mut b, taken_pc);
                            b.switch_to_block(fall_blk);
                            emit_edge(&mut b, next_pc);
                            terminated = true;
                        }
                        Op::BrReg => {
                            let target = read_xr(&mut b, rn, &reg_vars);
                            if d.a != 0 {
                                let lr = b.ins().iconst(types::I64, next_pc as i64);
                                write_wx(&mut b, 30, lr, &reg_vars);
                            }
                            let pb = b.use_var(budget_var);
                            let nb = b.ins().iadd_imm(pb, -(len as i64));
                            b.def_var(budget_var, nb);
                            b.ins().jump(shared_exit, &[BlockArg::Value(target)]);
                            terminated = true;
                        }
                        _ => unreachable!(),
                    }
                    cur_pc = next_pc;
                }

                if !terminated {
                    let pb = b.use_var(budget_var);
                    let nb = b.ins().iadd_imm(pb, -(len as i64));
                    b.def_var(budget_var, nb);
                    let fall_pc = rb.pc.wrapping_add((len as u64) * 4);
                    emit_edge(&mut b, fall_pc);
                }
            }

            // Shared exit
            b.switch_to_block(shared_exit);
            let exit_pc = b.block_params(shared_exit)[0];
            flush_state(&mut b, &reg_vars);
            b.ins().store(trusted, exit_pc, state_ptr, offset_of!(Arm64JitState, pc) as i32);
            let rem = b.use_var(budget_var);
            let ret = b.ins().isub(init_budget, rem);
            b.ins().return_(&[ret]);

            // Shared bail
            b.switch_to_block(shared_bail);
            let bail_done = b.block_params(shared_bail)[0];
            let bail_pc = b.block_params(shared_bail)[1];
            flush_state(&mut b, &reg_vars);
            b.ins().store(trusted, bail_pc, state_ptr, offset_of!(Arm64JitState, pc) as i32);
            let rem = b.use_var(budget_var);
            let prior = b.ins().isub(init_budget, rem);
            let total = b.ins().iadd(prior, bail_done);
            let flag = b.ins().iconst(types::I64, i64::MIN);
            let bail_ret = b.ins().bor(total, flag);
            b.ins().return_(&[bail_ret]);

            b.seal_all_blocks();
            b.finalize();
        }

        if module.define_function(func_id, &mut ctx).is_err() {
            return u32::MAX;
        }
        module.clear_context(&mut ctx);
        if module.finalize_definitions().is_err() {
            return u32::MAX;
        }

        let code_ptr = module.get_finalized_function(func_id);
        let jit_fn: Arm64JitFn = unsafe { core::mem::transmute(code_ptr) };
        let entry_len = blocks[0].ops.len() as u32;
        *next_id += 1;
        by_content.insert(content_key, CachedCompile::Compiled(jit_fn, entry_len));
        self.funcs.push((jit_fn, entry_len));
        let slot = self.funcs.len() as u32;
        self.by_paddr.insert((entry_pc, entry_paddr, el), slot);
        slot
    }
}

#[inline(always)]
fn mask_u64(bits: u32) -> u64 {
    if bits >= 64 { u64::MAX } else { (1u64 << bits) - 1 }
}

#[inline(always)]
fn read_xr(b: &mut FunctionBuilder, r: usize, vars: &[Option<Variable>; 32]) -> Value {
    if r == 31 {
        b.ins().iconst(types::I64, 0)
    } else {
        b.use_var(vars[r].unwrap())
    }
}

#[inline(always)]
fn read_xsp(b: &mut FunctionBuilder, r: usize, vars: &[Option<Variable>; 32]) -> Value {
    b.use_var(vars[r].unwrap())
}

#[inline(always)]
fn write_wx(b: &mut FunctionBuilder, r: usize, v: Value, vars: &[Option<Variable>; 32]) {
    if r < 31 {
        b.def_var(vars[r].unwrap(), v);
    }
}

#[inline(always)]
fn write_wsp(b: &mut FunctionBuilder, r: usize, v: Value, vars: &[Option<Variable>; 32]) {
    b.def_var(vars[r].unwrap(), v);
}

#[inline(always)]
fn zext_if32(b: &mut FunctionBuilder, v: Value, sf: bool) -> Value {
    if sf {
        v
    } else {
        b.ins().band_imm(v, 0xffff_ffff)
    }
}

#[inline(always)]
fn emit_sext(b: &mut FunctionBuilder, v: Value, bits: u32) -> Value {
    if bits >= 64 {
        v
    } else {
        let sh = (64 - bits) as i64;
        let up = b.ins().ishl_imm(v, sh);
        b.ins().sshr_imm(up, sh)
    }
}

fn emit_addsub(b: &mut FunctionBuilder, a: Value, rhs: Value, sub: bool, sf: bool) -> (Value, Value) {
    if sf {
        let res = if sub { b.ins().isub(a, rhs) } else { b.ins().iadd(a, rhs) };
        let n_bit = b.ins().ushr_imm(res, 63);
        let n32 = b.ins().ireduce(types::I32, n_bit);
        let n_sh = b.ins().ishl_imm(n32, 31);

        let z_cmp = b.ins().icmp_imm(IntCC::Equal, res, 0);
        let z32 = b.ins().uextend(types::I32, z_cmp);
        let z_sh = b.ins().ishl_imm(z32, 30);

        let c_cmp = if sub {
            b.ins().icmp(IntCC::UnsignedGreaterThanOrEqual, a, rhs)
        } else {
            b.ins().icmp(IntCC::UnsignedLessThan, res, a)
        };
        let c32 = b.ins().uextend(types::I32, c_cmp);
        let c_sh = b.ins().ishl_imm(c32, 29);

        let v_raw = if sub {
            let x1 = b.ins().bxor(a, rhs);
            let x2 = b.ins().bxor(a, res);
            b.ins().band(x1, x2)
        } else {
            let x1 = b.ins().bxor(res, a);
            let x2 = b.ins().bxor(res, rhs);
            b.ins().band(x1, x2)
        };
        let v_bit = b.ins().ushr_imm(v_raw, 63);
        let v32 = b.ins().ireduce(types::I32, v_bit);
        let v_sh = b.ins().ishl_imm(v32, 28);

        let nz = b.ins().bor(n_sh, z_sh);
        let cv = b.ins().bor(c_sh, v_sh);
        let nzcv = b.ins().bor(nz, cv);
        (res, nzcv)
    } else {
        let a32 = b.ins().ireduce(types::I32, a);
        let b32 = b.ins().ireduce(types::I32, rhs);
        let r32 = if sub { b.ins().isub(a32, b32) } else { b.ins().iadd(a32, b32) };

        let n_sh = b.ins().band_imm(r32, i32::MIN as i64);

        let z_cmp = b.ins().icmp_imm(IntCC::Equal, r32, 0);
        let z32 = b.ins().uextend(types::I32, z_cmp);
        let z_sh = b.ins().ishl_imm(z32, 30);

        let c_cmp = if sub {
            b.ins().icmp(IntCC::UnsignedGreaterThanOrEqual, a32, b32)
        } else {
            b.ins().icmp(IntCC::UnsignedLessThan, r32, a32)
        };
        let c32 = b.ins().uextend(types::I32, c_cmp);
        let c_sh = b.ins().ishl_imm(c32, 29);

        let v_raw = if sub {
            let x1 = b.ins().bxor(a32, b32);
            let x2 = b.ins().bxor(a32, r32);
            b.ins().band(x1, x2)
        } else {
            let x1 = b.ins().bxor(r32, a32);
            let x2 = b.ins().bxor(r32, b32);
            b.ins().band(x1, x2)
        };
        let v_bit = b.ins().ushr_imm(v_raw, 31);
        let v_sh = b.ins().ishl_imm(v_bit, 28);

        let nz = b.ins().bor(n_sh, z_sh);
        let cv = b.ins().bor(c_sh, v_sh);
        let nzcv = b.ins().bor(nz, cv);
        let res64 = b.ins().uextend(types::I64, r32);
        (res64, nzcv)
    }
}

fn emit_logic_flags(b: &mut FunctionBuilder, res: Value, sf: bool) -> Value {
    if sf {
        let n_bit = b.ins().ushr_imm(res, 63);
        let n32 = b.ins().ireduce(types::I32, n_bit);
        let n_sh = b.ins().ishl_imm(n32, 31);
        let z_cmp = b.ins().icmp_imm(IntCC::Equal, res, 0);
        let z32 = b.ins().uextend(types::I32, z_cmp);
        let z_sh = b.ins().ishl_imm(z32, 30);
        b.ins().bor(n_sh, z_sh)
    } else {
        let r32 = b.ins().ireduce(types::I32, res);
        let n_sh = b.ins().band_imm(r32, i32::MIN as i64);
        let z_cmp = b.ins().icmp_imm(IntCC::Equal, r32, 0);
        let z32 = b.ins().uextend(types::I32, z_cmp);
        let z_sh = b.ins().ishl_imm(z32, 30);
        b.ins().bor(n_sh, z_sh)
    }
}

fn emit_cond(b: &mut FunctionBuilder, nzcv_var: Variable, cond: u8) -> Value {
    let f = b.use_var(nzcv_var);
    if (cond >> 1) == 7 {
        return b.ins().iconst(types::I8, 1);
    }
    let raw = match cond >> 1 {
        0 => {
            // EQ: Z == 1
            let z = b.ins().band_imm(f, 1 << 30);
            b.ins().icmp_imm(IntCC::NotEqual, z, 0)
        }
        1 => {
            // CS: C == 1
            let c = b.ins().band_imm(f, 1 << 29);
            b.ins().icmp_imm(IntCC::NotEqual, c, 0)
        }
        2 => {
            // MI: N == 1
            let n = b.ins().band_imm(f, i32::MIN as i64);
            b.ins().icmp_imm(IntCC::NotEqual, n, 0)
        }
        3 => {
            // VS: V == 1
            let v = b.ins().band_imm(f, 1 << 28);
            b.ins().icmp_imm(IntCC::NotEqual, v, 0)
        }
        4 => {
            // HI: C == 1 && Z == 0
            let cz = b.ins().band_imm(f, (1 << 30) | (1 << 29));
            b.ins().icmp_imm(IntCC::Equal, cz, 1 << 29)
        }
        5 => {
            // GE: N == V
            let n = b.ins().ushr_imm(f, 31);
            let v = b.ins().ushr_imm(f, 28);
            let diff = b.ins().bxor(n, v);
            let bit = b.ins().band_imm(diff, 1);
            b.ins().icmp_imm(IntCC::Equal, bit, 0)
        }
        6 => {
            // GT: N == V && Z == 0
            let n = b.ins().ushr_imm(f, 31);
            let v = b.ins().ushr_imm(f, 28);
            let diff = b.ins().bxor(n, v);
            let bit = b.ins().band_imm(diff, 1);
            let nv_eq = b.ins().icmp_imm(IntCC::Equal, bit, 0);
            let z_bit = b.ins().band_imm(f, 1 << 30);
            let z_zero = b.ins().icmp_imm(IntCC::Equal, z_bit, 0);
            b.ins().band(nv_eq, z_zero)
        }
        _ => unreachable!(),
    };
    if (cond & 1) != 0 {
        b.ins().bxor_imm(raw, 1)
    } else {
        raw
    }
}

fn emit_shift_reg(b: &mut FunctionBuilder, v: Value, ty: u8, amt: u8, sf: bool) -> Value {
    if amt == 0 {
        return zext_if32(b, v, sf);
    }
    if sf {
        match ty {
            0 => b.ins().ishl_imm(v, amt as i64),
            1 => b.ins().ushr_imm(v, amt as i64),
            2 => b.ins().sshr_imm(v, amt as i64),
            _ => b.ins().rotr_imm(v, amt as i64),
        }
    } else {
        let w = b.ins().ireduce(types::I32, v);
        let r = match ty {
            0 => b.ins().ishl_imm(w, amt as i64),
            1 => b.ins().ushr_imm(w, amt as i64),
            2 => b.ins().sshr_imm(w, amt as i64),
            _ => b.ins().rotr_imm(w, amt as i64),
        };
        b.ins().uextend(types::I64, r)
    }
}

fn emit_extend_reg(b: &mut FunctionBuilder, v: Value, option: u8, shift: u8) -> Value {
    let e = match option {
        0 => b.ins().band_imm(v, 0xff),
        1 => b.ins().band_imm(v, 0xffff),
        2 => b.ins().band_imm(v, 0xffff_ffff),
        3 => v,
        4 => emit_sext(b, v, 8),
        5 => emit_sext(b, v, 16),
        6 => emit_sext(b, v, 32),
        _ => v,
    };
    if shift == 0 {
        e
    } else {
        b.ins().ishl_imm(e, shift as i64)
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_tlb_lookup(
    b: &mut FunctionBuilder,
    vaddr: Value,
    vpn: Value,
    intra: Option<Value>,
    cached: Option<(Value, Value)>,
    tlb_base: Value,
    tag_expected: Value,
    refill_ref: cranelift_codegen::ir::FuncRef,
    machine_ptr: Value,
    shared_bail: Block,
    insn_idx: usize,
    cur_pc: u64,
    ptr_ty: types::Type,
    trusted: MemFlags,
) -> Value {
    let done_blk = b.create_block();
    b.append_block_param(done_blk, ptr_ty);
    let tlb_check = b.create_block();

    if let Some((prev_vpn, prev_hptr)) = cached {
        let same_vpn = b.ins().icmp(IntCC::Equal, vpn, prev_vpn);
        let fast_ok = match intra {
            Some(in_ok) => b.ins().band(same_vpn, in_ok),
            None => same_vpn,
        };
        b.ins().brif(fast_ok, done_blk, &[BlockArg::Value(prev_hptr)], tlb_check, &[]);
    } else {
        b.ins().jump(tlb_check, &[]);
    }

    b.switch_to_block(tlb_check);
    let slot = b.ins().band_imm(vpn, (TLB_SIZE - 1) as i64);
    let ent_off = b.ins().ishl_imm(slot, 5);
    let ent_ptr = b.ins().iadd(tlb_base, ent_off);
    let ent_vpn = b.ins().load(types::I64, trusted, ent_ptr, offset_of!(FastTlbEntry, vpn) as i32);
    let ent_tag = b.ins().load(types::I64, trusted, ent_ptr, offset_of!(FastTlbEntry, tag) as i32);
    let ok1 = b.ins().icmp(IntCC::Equal, ent_vpn, vpn);
    let ok2 = b.ins().icmp(IntCC::Equal, ent_tag, tag_expected);
    let ok12 = b.ins().band(ok1, ok2);
    let all_ok = match intra {
        Some(in_ok) => b.ins().band(ok12, in_ok),
        None => ok12,
    };
    let hit_blk = b.create_block();
    let miss_blk = b.create_block();
    b.ins().brif(all_ok, hit_blk, &[], miss_blk, &[]);

    b.switch_to_block(hit_blk);
    let hit_hptr = b.ins().load(ptr_ty, trusted, ent_ptr, offset_of!(FastTlbEntry, host_ptr) as i32);
    b.ins().jump(done_blk, &[BlockArg::Value(hit_hptr)]);

    b.switch_to_block(miss_blk);
    if let Some(in_ok) = intra {
        let call_blk = b.create_block();
        let d_val = b.ins().iconst(types::I64, insn_idx as i64);
        let p_val = b.ins().iconst(types::I64, cur_pc as i64);
        b.ins().brif(
            in_ok,
            call_blk,
            &[],
            shared_bail,
            &[BlockArg::Value(d_val), BlockArg::Value(p_val)],
        );
        b.switch_to_block(call_blk);
    }
    let call_inst = b.ins().call(refill_ref, &[machine_ptr, vaddr]);
    let refilled = b.inst_results(call_inst)[0];
    let non_null = b.ins().icmp_imm(IntCC::NotEqual, refilled, 0);
    let d_val2 = b.ins().iconst(types::I64, insn_idx as i64);
    let p_val2 = b.ins().iconst(types::I64, cur_pc as i64);
    b.ins().brif(
        non_null,
        done_blk,
        &[BlockArg::Value(refilled)],
        shared_bail,
        &[BlockArg::Value(d_val2), BlockArg::Value(p_val2)],
    );

    b.switch_to_block(done_blk);
    b.block_params(done_blk)[0]
}

#[inline(always)]
fn emit_host_load(b: &mut FunctionBuilder, flags: MemFlags, addr: Value, off: i32, bytes: i64) -> Value {
    match bytes {
        1 => {
            let raw = b.ins().load(types::I8, flags, addr, off);
            b.ins().uextend(types::I64, raw)
        }
        2 => {
            let raw = b.ins().load(types::I16, flags, addr, off);
            b.ins().uextend(types::I64, raw)
        }
        4 => {
            let raw = b.ins().load(types::I32, flags, addr, off);
            b.ins().uextend(types::I64, raw)
        }
        _ => b.ins().load(types::I64, flags, addr, off),
    }
}

#[inline(always)]
fn emit_host_store(b: &mut FunctionBuilder, flags: MemFlags, addr: Value, off: i32, bytes: i64, val: Value) {
    match bytes {
        1 => {
            let v = b.ins().ireduce(types::I8, val);
            b.ins().store(flags, v, addr, off);
        }
        2 => {
            let v = b.ins().ireduce(types::I16, val);
            b.ins().store(flags, v, addr, off);
        }
        4 => {
            let v = b.ins().ireduce(types::I32, val);
            b.ins().store(flags, v, addr, off);
        }
        _ => {
            b.ins().store(flags, val, addr, off);
        }
    }
}

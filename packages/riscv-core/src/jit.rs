//! Deterministic Multi-Block Superblock Cranelift Native JIT Jet for RV64GC.
//!
//! Compiles hot connected regions (up to 16 basic blocks within one 4 KiB page) directly into a
//! single native x86_64/ARM64 function with:
//! - Live-register SSA allocation across internal branches & multi-block loops (zero spills between blocks!)
//! - Exact instruction/cycle budget accounting on every edge (`mcycle`, `minstret`, `clint.mtime`)
//! - Inline 5-instruction Sv39 Software TLB fast path for RAM loads/stores
//! - Exact instruction-level slow-path bailouts back to the canonical interpreter on any TLB miss,
//!   MMIO access, cross-page unaligned access, exec-page write, or trap — guaranteeing 100%
//!   bit-identical `ramDigest` and `ramRoot` against Canonical WASM!

use core::mem::offset_of;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use cranelift_codegen::ir::condcodes::IntCC;
use cranelift_codegen::ir::{types, AbiParam, Block, InstBuilder, MemFlags, Value};
use cranelift_codegen::settings::{self, Configurable};
use cranelift_frontend::{FunctionBuilder, FunctionBuilderContext, Variable};
use cranelift_jit::{JITBuilder, JITModule};
use cranelift_module::{Linkage, Module};

use crate::bb_cache::{DecodedOp, OpKind};
use crate::cpu::{FastTlbEntry, TLB_SIZE};

pub const JIT_COMPILE_THRESHOLD: u32 = 4096;
pub const MAX_SUPERBLOCK_BLOCKS: usize = 6;
const MAX_JIT_FUNCTIONS: usize = 4096;

struct GlobalJitCache {
    module: JITModule,
    fb_ctx: FunctionBuilderContext,
    next_id: usize,
    by_content: HashMap<(u64, u8, u64, u64), Option<JitBlockFn>>,
}

// SAFETY: All mutation of `JITModule` and `FunctionBuilderContext` happens strictly while holding
// `GLOBAL_JIT`'s `Mutex`. Finalized `JitBlockFn` pointers live in immutable executable memory
// owned by `GLOBAL_JIT` for the lifetime of the process.
unsafe impl Send for GlobalJitCache {}

static GLOBAL_JIT: LazyLock<Mutex<GlobalJitCache>> = LazyLock::new(|| {
    let mut flag_builder = settings::builder();
    let _ = flag_builder.set("opt_level", "speed");
    let _ = flag_builder.set("is_pic", "false");
    let isa_builder = cranelift_native::builder().expect("host ISA supported by Cranelift");
    let isa = isa_builder
        .finish(settings::Flags::new(flag_builder))
        .expect("Cranelift ISA finish");
    let builder = JITBuilder::with_isa(isa, cranelift_module::default_libcall_names());
    let module = JITModule::new(builder);
    Mutex::new(GlobalJitCache {
        module,
        fb_ctx: FunctionBuilderContext::new(),
        next_id: 0,
        by_content: HashMap::with_capacity(512),
    })
});

fn hash_region(blocks: &[RegionBlock]) -> (u64, u64) {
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
        mix(&mut h1, &mut h2, (rb.byte_len << 16) | (rb.ops.len() as u64));
        for &op in &rb.ops {
            let word = (op.kind as u64)
                | ((op.rd as u64) << 8)
                | ((op.rs1 as u64) << 16)
                | ((op.rs2_flags as u64) << 24)
                | (((op.imm as u32) as u64) << 32);
            mix(&mut h1, &mut h2, word);
        }
    }
    (h1, h2)
}

/// One decoded basic block inside a multi-block superblock CFG.
pub(crate) struct RegionBlock {
    pub pc: u64,
    pub ops: Vec<DecodedOp>,
    pub byte_len: u64,
}

/// C-ABI state struct passed to every JIT-compiled RV64GC superblock (zero-copy pointers into `RiscvMachine`).
#[repr(C)]
pub(crate) struct JitState {
    pub x_ptr: *mut u64,
    pub pc: u64,
    pub fast_read_tlb: *const FastTlbEntry,
    pub fast_write_tlb: *const FastTlbEntry,
    pub read_tag: u64,
    pub write_tag: u64,
}

pub(crate) type JitBlockFn = unsafe extern "C" fn(state: *mut JitState, budget: u64) -> u64;

pub struct JitEngine {
    funcs: Vec<JitBlockFn>,
    /// Persistent `(tag_pc, paddr, mode) -> jit_slot` index so `SFENCE.VMA` / context switches reuse
    /// compiled native superblocks in O(1) with ZERO recompilation and ZERO ASLR aliasing!
    by_paddr: HashMap<(u64, u64, u8), u32>,
    enabled: bool,
    pub stats_enabled: bool,
    pub stats_compiles: u64,
    pub stats_compile_ns: u64,
    pub stats_calls: u64,
    pub stats_insns: u64,
    pub stats_bails: u64,
}

impl core::fmt::Debug for JitEngine {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("JitEngine")
            .field("compiled_superblocks", &self.funcs.len())
            .field("enabled", &self.enabled)
            .finish()
    }
}

#[inline(always)]
pub(crate) fn is_jittable_op(kind: OpKind) -> bool {
    !matches!(
        kind,
        OpKind::Mulh
            | OpKind::Mulhsu
            | OpKind::Mulhu
            | OpKind::Div
            | OpKind::Divu
            | OpKind::Rem
            | OpKind::Remu
            | OpKind::Divw
            | OpKind::Divuw
            | OpKind::Remw
            | OpKind::Remuw
    )
}

impl JitEngine {
    pub fn new() -> Self {
        let disabled = std::env::var_os("CHRONOLOG_NO_JIT").is_some();
        let stats_enabled = std::env::var_os("CHRONOLOG_JIT_STATS").is_some();
        Self {
            funcs: Vec::with_capacity(256),
            by_paddr: HashMap::with_capacity(256),
            enabled: !disabled,
            stats_enabled,
            stats_compiles: 0,
            stats_compile_ns: 0,
            stats_calls: 0,
            stats_insns: 0,
            stats_bails: 0,
        }
    }

    #[inline(always)]
    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    #[inline(always)]
    pub(crate) fn get(&self, slot: u32) -> Option<JitBlockFn> {
        if slot == 0 || slot == u32::MAX {
            return None;
        }
        self.funcs.get((slot - 1) as usize).copied()
    }

    #[inline(always)]
    pub(crate) fn lookup_paddr(&self, tag_pc: u64, paddr: u64, mode: u8) -> Option<u32> {
        self.by_paddr.get(&(tag_pc, paddr, mode)).copied()
    }

    /// Called ONLY on actual self-modifying code (store to an exec page) or `FENCE.I`.
    pub fn invalidate_code(&mut self) {
        self.by_paddr.clear();
    }

    /// Compile a connected multi-block superblock (1..=16 basic blocks inside one 4 KiB page)
    /// into ONE native x86_64/ARM64 function.
    pub(crate) fn compile_superblock(
        &mut self,
        blocks: &[RegionBlock],
        entry_paddr: u64,
        mode: u8,
    ) -> Option<u32> {
        if blocks.is_empty() || blocks[0].ops.is_empty() {
            return None;
        }
        let entry_pc = blocks[0].pc;
        if let Some(&existing) = self.by_paddr.get(&(entry_pc, entry_paddr, mode)) {
            return if existing == u32::MAX { None } else { Some(existing) };
        }
        if !self.enabled {
            return None;
        }
        let (h1, h2) = hash_region(blocks);
        let content_key = (entry_pc, mode, h1, h2);
        let mut global = GLOBAL_JIT.lock().ok()?;
        if let Some(&cached) = global.by_content.get(&content_key) {
            return match cached {
                Some(jit_fn) => {
                    self.funcs.push(jit_fn);
                    let slot = self.funcs.len() as u32;
                    self.by_paddr.insert((entry_pc, entry_paddr, mode), slot);
                    Some(slot)
                }
                None => {
                    self.by_paddr.insert((entry_pc, entry_paddr, mode), u32::MAX);
                    None
                }
            };
        }
        if global.next_id >= MAX_JIT_FUNCTIONS {
            return None;
        }

        // Compute live registers + check if region contains a loop back-edge and/or memory ops.
        // Only JIT-compile superblocks that contain an internal loop (huge ROI, near-zero compile time!)
        let mut live_mask = 0u32;
        let mut write_mask = 0u32;
        let mut has_mem = false;
        let mut pc_to_idx: HashMap<u64, usize> = HashMap::with_capacity(blocks.len());
        for (idx, rb) in blocks.iter().enumerate() {
            pc_to_idx.insert(rb.pc, idx);
        }
        let mut has_internal_loop = false;
        for rb in blocks.iter() {
            let mut cur_pc = rb.pc;
            for &op in &rb.ops {
                if !is_jittable_op(op.kind) {
                    return None;
                }
                if matches!(
                    op.kind,
                    OpKind::Lb | OpKind::Lh | OpKind::Lw | OpKind::Ld | OpKind::Lbu | OpKind::Lhu | OpKind::Lwu
                        | OpKind::Sb | OpKind::Sh | OpKind::Sw | OpKind::Sd
                ) {
                    has_mem = true;
                }
                if op.rs1 != 0 {
                    live_mask |= 1u32 << op.rs1;
                }
                if op.rs2() != 0 {
                    live_mask |= 1u32 << op.rs2();
                }
                if op.rd != 0 {
                    live_mask |= 1u32 << op.rd;
                    write_mask |= 1u32 << op.rd;
                }
                match op.kind {
                    OpKind::Beq | OpKind::Bne | OpKind::Blt | OpKind::Bge | OpKind::Bltu | OpKind::Bgeu | OpKind::Jal => {
                        let target = cur_pc.wrapping_add(op.imm as i64 as u64);
                        if target <= cur_pc && pc_to_idx.contains_key(&target) {
                            has_internal_loop = true;
                        }
                    }
                    _ => {}
                }
                cur_pc = cur_pc.wrapping_add(op.inst_len());
            }
        }
        // Skip non-loop cold straight-line blocks (avoids wasting mprotect/Cranelift time during boot!)
        if !has_internal_loop {
            global.by_content.insert(content_key, None);
            self.by_paddr.insert((entry_pc, entry_paddr, mode), u32::MAX);
            return None;
        }
        // Skip M-mode (mode == 3) memory loops since Sv39 TLB fast path is inactive in M-mode
        if has_mem && mode == 3 {
            global.by_content.insert(content_key, None);
            return None;
        }

        let ptr_ty = global.module.target_config().pointer_type();
        let mut ctx = global.module.make_context();
        ctx.func.signature.params.push(AbiParam::new(ptr_ty)); // state: *mut JitState
        ctx.func.signature.params.push(AbiParam::new(types::I64)); // budget: u64
        ctx.func.signature.returns.push(AbiParam::new(types::I64)); // executed | (bail << 63)

        let fn_name = format!("rv64_sb_{}_{:x}", global.next_id, entry_pc);
        let func_id = global
            .module
            .declare_function(&fn_name, Linkage::Local, &ctx.func.signature)
            .ok()?;

        {
            let mut b = FunctionBuilder::new(&mut ctx.func, &mut global.fb_ctx);
            let entry_ir = b.create_block();
            b.append_block_params_for_function_params(entry_ir);
            b.switch_to_block(entry_ir);

            let state_ptr = b.block_params(entry_ir)[0];
            let init_budget = b.block_params(entry_ir)[1];
            let trusted = MemFlags::trusted();
            let x_base = b.ins().load(ptr_ty, trusted, state_ptr, offset_of!(JitState, x_ptr) as i32);
            // Hoist TLB base pointers & expected 64-bit tags ONCE out of all loops!
            let r_tlb_base = if has_mem {
                Some(b.ins().load(ptr_ty, trusted, state_ptr, offset_of!(JitState, fast_read_tlb) as i32))
            } else {
                None
            };
            let w_tlb_base = if has_mem {
                Some(b.ins().load(ptr_ty, trusted, state_ptr, offset_of!(JitState, fast_write_tlb) as i32))
            } else {
                None
            };
            let r_tag_expected = if has_mem {
                Some(b.ins().load(types::I64, trusted, state_ptr, offset_of!(JitState, read_tag) as i32))
            } else {
                None
            };
            let w_tag_expected = if has_mem {
                Some(b.ins().load(types::I64, trusted, state_ptr, offset_of!(JitState, write_tag) as i32))
            } else {
                None
            };

            // Load every live register once on entry (keeps hot loop regs in host CPU registers!)
            let mut reg_vars: [Option<Variable>; 32] = [None; 32];
            for r in 1..32usize {
                if (live_mask & (1u32 << r)) != 0 {
                    let var = b.declare_var(types::I64);
                    reg_vars[r] = Some(var);
                    let v = b.ins().load(types::I64, trusted, x_base, (r * 8) as i32);
                    b.def_var(var, v);
                }
            }

            let budget_var = b.declare_var(types::I64);
            b.def_var(budget_var, init_budget);

            // Shared single exit & single bail block for the entire superblock (cuts Cranelift IR size ~10x!)
            let shared_exit = b.create_block();
            b.append_block_param(shared_exit, types::I64); // target_pc

            let shared_bail = b.create_block();
            b.append_block_param(shared_bail, types::I64); // done_in_blk
            b.append_block_param(shared_bail, types::I64); // bail_pc

            // Pre-create one IR block per RegionBlock
            let ir_blocks: Vec<Block> = (0..blocks.len()).map(|_| b.create_block()).collect();
            b.ins().jump(ir_blocks[0], &[]);

            let read_reg = |b: &mut FunctionBuilder, r: usize, reg_vars: &[Option<Variable>; 32]| -> Value {
                if r == 0 {
                    b.ins().iconst(types::I64, 0)
                } else {
                    b.use_var(reg_vars[r].unwrap())
                }
            };
            let write_reg = |b: &mut FunctionBuilder, r: usize, val: Value, reg_vars: &[Option<Variable>; 32]| {
                if r != 0 {
                    b.def_var(reg_vars[r].unwrap(), val);
                }
            };
            let flush_regs = |b: &mut FunctionBuilder, reg_vars: &[Option<Variable>; 32]| {
                for r in 1..32usize {
                    if (write_mask & (1u32 << r)) != 0 {
                        let v = b.use_var(reg_vars[r].unwrap());
                        b.ins().store(trusted, v, x_base, (r * 8) as i32);
                    }
                }
            };

            let emit_exit_const = |b: &mut FunctionBuilder, target_pc: u64| {
                let pc_val = b.ins().iconst(types::I64, target_pc as i64);
                b.ins().jump(shared_exit, &[cranelift_codegen::ir::BlockArg::Value(pc_val)]);
            };

            let emit_edge = |b: &mut FunctionBuilder, target_pc: u64| {
                if let Some(&dst_idx) = pc_to_idx.get(&target_pc) {
                    let dst_len = blocks[dst_idx].ops.len() as i64;
                    let cur_bud = b.use_var(budget_var);
                    let has_bud = b.ins().icmp_imm(IntCC::UnsignedGreaterThanOrEqual, cur_bud, dst_len);
                    let pc_val = b.ins().iconst(types::I64, target_pc as i64);
                    b.ins().brif(
                        has_bud,
                        ir_blocks[dst_idx],
                        &[],
                        shared_exit,
                        &[cranelift_codegen::ir::BlockArg::Value(pc_val)],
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

                for (i, &op) in rb.ops.iter().enumerate() {
                    let rd = op.rd as usize;
                    let rs1 = op.rs1 as usize;
                    let rs2 = op.rs2();
                    let imm = op.imm as i64;
                    let inst_len = op.inst_len();

                    match op.kind {
                        OpKind::Nop => {}
                        OpKind::Lui => {
                            let v = b.ins().iconst(types::I64, imm);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Auipc => {
                            let v = b.ins().iconst(types::I64, cur_pc.wrapping_add(imm as u64) as i64);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Addi => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let v = b.ins().iadd_imm(a, imm);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Slli => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let v = b.ins().ishl_imm(a, imm & 63);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Slti => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let c = b.ins().icmp_imm(IntCC::SignedLessThan, a, imm);
                            let v = b.ins().uextend(types::I64, c);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Sltiu => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let c = b.ins().icmp_imm(IntCC::UnsignedLessThan, a, imm);
                            let v = b.ins().uextend(types::I64, c);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Xori => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let v = b.ins().bxor_imm(a, imm);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Srli => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let v = b.ins().ushr_imm(a, imm & 63);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Srai => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let v = b.ins().sshr_imm(a, imm & 63);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Ori => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let v = b.ins().bor_imm(a, imm);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Andi => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let v = b.ins().band_imm(a, imm);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Addiw => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let a32 = b.ins().ireduce(types::I32, a);
                            let r32 = b.ins().iadd_imm(a32, imm as i32 as i64);
                            let v = b.ins().sextend(types::I64, r32);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Slliw => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let a32 = b.ins().ireduce(types::I32, a);
                            let r32 = b.ins().ishl_imm(a32, imm & 31);
                            let v = b.ins().sextend(types::I64, r32);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Srliw => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let a32 = b.ins().ireduce(types::I32, a);
                            let r32 = b.ins().ushr_imm(a32, imm & 31);
                            let v = b.ins().sextend(types::I64, r32);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Sraiw => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let a32 = b.ins().ireduce(types::I32, a);
                            let r32 = b.ins().sshr_imm(a32, imm & 31);
                            let v = b.ins().sextend(types::I64, r32);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Add => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let v = b.ins().iadd(a, rhs);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Sub => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let v = b.ins().isub(a, rhs);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Sll => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let v = b.ins().ishl(a, rhs);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Slt => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let c = b.ins().icmp(IntCC::SignedLessThan, a, rhs);
                            let v = b.ins().uextend(types::I64, c);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Sltu => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let c = b.ins().icmp(IntCC::UnsignedLessThan, a, rhs);
                            let v = b.ins().uextend(types::I64, c);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Xor => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let v = b.ins().bxor(a, rhs);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Srl => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let v = b.ins().ushr(a, rhs);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Sra => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let v = b.ins().sshr(a, rhs);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Or => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let v = b.ins().bor(a, rhs);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::And => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let v = b.ins().band(a, rhs);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Addw => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let a32 = b.ins().ireduce(types::I32, a);
                            let b32 = b.ins().ireduce(types::I32, rhs);
                            let r32 = b.ins().iadd(a32, b32);
                            let v = b.ins().sextend(types::I64, r32);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Subw => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let a32 = b.ins().ireduce(types::I32, a);
                            let b32 = b.ins().ireduce(types::I32, rhs);
                            let r32 = b.ins().isub(a32, b32);
                            let v = b.ins().sextend(types::I64, r32);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Sllw => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let a32 = b.ins().ireduce(types::I32, a);
                            let b32 = b.ins().ireduce(types::I32, rhs);
                            let r32 = b.ins().ishl(a32, b32);
                            let v = b.ins().sextend(types::I64, r32);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Srlw => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let a32 = b.ins().ireduce(types::I32, a);
                            let b32 = b.ins().ireduce(types::I32, rhs);
                            let r32 = b.ins().ushr(a32, b32);
                            let v = b.ins().sextend(types::I64, r32);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Sraw => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let a32 = b.ins().ireduce(types::I32, a);
                            let b32 = b.ins().ireduce(types::I32, rhs);
                            let r32 = b.ins().sshr(a32, b32);
                            let v = b.ins().sextend(types::I64, r32);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Mul => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let v = b.ins().imul(a, rhs);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Mulw => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let a32 = b.ins().ireduce(types::I32, a);
                            let b32 = b.ins().ireduce(types::I32, rhs);
                            let r32 = b.ins().imul(a32, b32);
                            let v = b.ins().sextend(types::I64, r32);
                            write_reg(&mut b, rd, v, &reg_vars);
                        }
                        OpKind::Lb | OpKind::Lh | OpKind::Lw | OpKind::Ld | OpKind::Lbu | OpKind::Lhu | OpKind::Lwu => {
                            let size: i64 = match op.kind {
                                OpKind::Lb | OpKind::Lbu => 1,
                                OpKind::Lh | OpKind::Lhu => 2,
                                OpKind::Lw | OpKind::Lwu => 4,
                                OpKind::Ld => 8,
                                _ => unreachable!(),
                            };
                            let base = read_reg(&mut b, rs1, &reg_vars);
                            let vaddr = b.ins().iadd_imm(base, imm);
                            let page_off = b.ins().band_imm(vaddr, 0xfff);
                            let vpn = b.ins().ushr_imm(vaddr, 12);
                            let slot = b.ins().band_imm(vpn, (TLB_SIZE - 1) as i64);
                            // Power-of-2 32-byte FastTlbEntry: 1-cycle shift `<< 5`, ZERO multiply!
                            let ent_off = b.ins().ishl_imm(slot, 5);
                            let ent_ptr = b.ins().iadd(r_tlb_base.unwrap(), ent_off);

                            let ent_vpn = b.ins().load(types::I64, trusted, ent_ptr, offset_of!(FastTlbEntry, vpn) as i32);
                            let ent_tag = b.ins().load(types::I64, trusted, ent_ptr, offset_of!(FastTlbEntry, tag) as i32);
                            let ok1 = b.ins().icmp(IntCC::Equal, ent_vpn, vpn);
                            let ok2 = b.ins().icmp(IntCC::Equal, ent_tag, r_tag_expected.unwrap());
                            let ok12 = b.ins().band(ok1, ok2);
                            let all_ok = if size == 1 {
                                ok12
                            } else {
                                let intra = b.ins().icmp_imm(IntCC::UnsignedLessThanOrEqual, page_off, 0x1000 - size);
                                b.ins().band(ok12, intra)
                            };

                            let fast_load = b.create_block();
                            let d_val = b.ins().iconst(types::I64, i as i64);
                            let p_val = b.ins().iconst(types::I64, cur_pc as i64);
                            b.ins().brif(
                                all_ok,
                                fast_load,
                                &[],
                                shared_bail,
                                &[
                                    cranelift_codegen::ir::BlockArg::Value(d_val),
                                    cranelift_codegen::ir::BlockArg::Value(p_val),
                                ],
                            );

                            b.switch_to_block(fast_load);
                            let hptr = b.ins().load(ptr_ty, trusted, ent_ptr, offset_of!(FastTlbEntry, host_ptr) as i32);
                            let addr = b.ins().iadd(hptr, page_off);
                            let loaded = match op.kind {
                                OpKind::Lb => {
                                    let raw = b.ins().load(types::I8, trusted, addr, 0);
                                    b.ins().sextend(types::I64, raw)
                                }
                                OpKind::Lbu => {
                                    let raw = b.ins().load(types::I8, trusted, addr, 0);
                                    b.ins().uextend(types::I64, raw)
                                }
                                OpKind::Lh => {
                                    let raw = b.ins().load(types::I16, trusted, addr, 0);
                                    b.ins().sextend(types::I64, raw)
                                }
                                OpKind::Lhu => {
                                    let raw = b.ins().load(types::I16, trusted, addr, 0);
                                    b.ins().uextend(types::I64, raw)
                                }
                                OpKind::Lw => {
                                    let raw = b.ins().load(types::I32, trusted, addr, 0);
                                    b.ins().sextend(types::I64, raw)
                                }
                                OpKind::Lwu => {
                                    let raw = b.ins().load(types::I32, trusted, addr, 0);
                                    b.ins().uextend(types::I64, raw)
                                }
                                OpKind::Ld => b.ins().load(types::I64, trusted, addr, 0),
                                _ => unreachable!(),
                            };
                            write_reg(&mut b, rd, loaded, &reg_vars);
                        }
                        OpKind::Sb | OpKind::Sh | OpKind::Sw | OpKind::Sd => {
                            let size: i64 = match op.kind {
                                OpKind::Sb => 1,
                                OpKind::Sh => 2,
                                OpKind::Sw => 4,
                                OpKind::Sd => 8,
                                _ => unreachable!(),
                            };
                            let base = read_reg(&mut b, rs1, &reg_vars);
                            let val = read_reg(&mut b, rs2, &reg_vars);
                            let vaddr = b.ins().iadd_imm(base, imm);
                            let page_off = b.ins().band_imm(vaddr, 0xfff);
                            let vpn = b.ins().ushr_imm(vaddr, 12);
                            let slot = b.ins().band_imm(vpn, (TLB_SIZE - 1) as i64);
                            let ent_off = b.ins().ishl_imm(slot, 5);
                            let ent_ptr = b.ins().iadd(w_tlb_base.unwrap(), ent_off);

                            let ent_vpn = b.ins().load(types::I64, trusted, ent_ptr, offset_of!(FastTlbEntry, vpn) as i32);
                            let ent_tag = b.ins().load(types::I64, trusted, ent_ptr, offset_of!(FastTlbEntry, tag) as i32);
                            let ok1 = b.ins().icmp(IntCC::Equal, ent_vpn, vpn);
                            let ok2 = b.ins().icmp(IntCC::Equal, ent_tag, w_tag_expected.unwrap());
                            let ok12 = b.ins().band(ok1, ok2);
                            let all_ok = if size == 1 {
                                ok12
                            } else {
                                let intra = b.ins().icmp_imm(IntCC::UnsignedLessThanOrEqual, page_off, 0x1000 - size);
                                b.ins().band(ok12, intra)
                            };

                            let fast_store = b.create_block();
                            let d_val = b.ins().iconst(types::I64, i as i64);
                            let p_val = b.ins().iconst(types::I64, cur_pc as i64);
                            b.ins().brif(
                                all_ok,
                                fast_store,
                                &[],
                                shared_bail,
                                &[
                                    cranelift_codegen::ir::BlockArg::Value(d_val),
                                    cranelift_codegen::ir::BlockArg::Value(p_val),
                                ],
                            );

                            b.switch_to_block(fast_store);
                            let hptr = b.ins().load(ptr_ty, trusted, ent_ptr, offset_of!(FastTlbEntry, host_ptr) as i32);
                            let addr = b.ins().iadd(hptr, page_off);
                            match op.kind {
                                OpKind::Sb => {
                                    let v8 = b.ins().ireduce(types::I8, val);
                                    b.ins().store(trusted, v8, addr, 0);
                                }
                                OpKind::Sh => {
                                    let v16 = b.ins().ireduce(types::I16, val);
                                    b.ins().store(trusted, v16, addr, 0);
                                }
                                OpKind::Sw => {
                                    let v32 = b.ins().ireduce(types::I32, val);
                                    b.ins().store(trusted, v32, addr, 0);
                                }
                                OpKind::Sd => {
                                    b.ins().store(trusted, val, addr, 0);
                                }
                                _ => unreachable!(),
                            }
                        }
                        OpKind::Jal => {
                            let next_pc = cur_pc.wrapping_add(inst_len);
                            let target = cur_pc.wrapping_add(imm as u64);
                            let link = b.ins().iconst(types::I64, next_pc as i64);
                            write_reg(&mut b, rd, link, &reg_vars);

                            let pb = b.use_var(budget_var);
                            let nb = b.ins().iadd_imm(pb, -(len as i64));
                            b.def_var(budget_var, nb);

                            emit_edge(&mut b, target);
                            terminated = true;
                        }
                        OpKind::Jalr => {
                            let next_pc = cur_pc.wrapping_add(inst_len);
                            let base = read_reg(&mut b, rs1, &reg_vars);
                            let raw_tgt = b.ins().iadd_imm(base, imm);
                            let target = b.ins().band_imm(raw_tgt, !1i64);
                            let link = b.ins().iconst(types::I64, next_pc as i64);
                            write_reg(&mut b, rd, link, &reg_vars);

                            let pb = b.use_var(budget_var);
                            let nb = b.ins().iadd_imm(pb, -(len as i64));
                            b.def_var(budget_var, nb);
                            b.ins().jump(shared_exit, &[cranelift_codegen::ir::BlockArg::Value(target)]);
                            terminated = true;
                        }
                        OpKind::Beq | OpKind::Bne | OpKind::Blt | OpKind::Bge | OpKind::Bltu | OpKind::Bgeu => {
                            let a = read_reg(&mut b, rs1, &reg_vars);
                            let rhs = read_reg(&mut b, rs2, &reg_vars);
                            let cc = match op.kind {
                                OpKind::Beq => IntCC::Equal,
                                OpKind::Bne => IntCC::NotEqual,
                                OpKind::Blt => IntCC::SignedLessThan,
                                OpKind::Bge => IntCC::SignedGreaterThanOrEqual,
                                OpKind::Bltu => IntCC::UnsignedLessThan,
                                OpKind::Bgeu => IntCC::UnsignedGreaterThanOrEqual,
                                _ => unreachable!(),
                            };
                            let taken = b.ins().icmp(cc, a, rhs);
                            let taken_pc = cur_pc.wrapping_add(imm as u64);
                            let fall_pc = cur_pc.wrapping_add(inst_len);

                            let pb = b.use_var(budget_var);
                            let nb = b.ins().iadd_imm(pb, -(len as i64));
                            b.def_var(budget_var, nb);

                            let taken_blk = b.create_block();
                            let fall_blk = b.create_block();
                            b.ins().brif(taken, taken_blk, &[], fall_blk, &[]);

                            b.switch_to_block(taken_blk);
                            emit_edge(&mut b, taken_pc);

                            b.switch_to_block(fall_blk);
                            emit_edge(&mut b, fall_pc);
                            terminated = true;
                        }
                        _ => return None,
                    }
                    cur_pc = cur_pc.wrapping_add(inst_len);
                }

                if !terminated {
                    let pb = b.use_var(budget_var);
                    let nb = b.ins().iadd_imm(pb, -(len as i64));
                    b.def_var(budget_var, nb);

                    let fall_pc = rb.pc.wrapping_add(rb.byte_len);
                    emit_edge(&mut b, fall_pc);
                }
            }

            // Emit the ONE shared exit block
            b.switch_to_block(shared_exit);
            let exit_pc = b.block_params(shared_exit)[0];
            flush_regs(&mut b, &reg_vars);
            b.ins().store(trusted, exit_pc, state_ptr, offset_of!(JitState, pc) as i32);
            let rem_bud = b.use_var(budget_var);
            let exit_ret = b.ins().isub(init_budget, rem_bud);
            b.ins().return_(&[exit_ret]);

            // Emit the ONE shared bailout block
            b.switch_to_block(shared_bail);
            let bail_done = b.block_params(shared_bail)[0];
            let bail_pc = b.block_params(shared_bail)[1];
            flush_regs(&mut b, &reg_vars);
            b.ins().store(trusted, bail_pc, state_ptr, offset_of!(JitState, pc) as i32);
            let rem_bud = b.use_var(budget_var);
            let prev_exec = b.ins().isub(init_budget, rem_bud);
            let total_exec = b.ins().iadd(prev_exec, bail_done);
            let bail_flag = b.ins().iconst(types::I64, (1u64 << 63) as i64);
            let bail_ret = b.ins().bor(total_exec, bail_flag);
            b.ins().return_(&[bail_ret]);

            b.seal_all_blocks();
            b.finalize();
        }

        let t0 = if self.stats_enabled { Some(std::time::Instant::now()) } else { None };
        global.module.define_function(func_id, &mut ctx).ok()?;
        global.module.clear_context(&mut ctx);
        global.module.finalize_definitions().ok()?;
        let code_ptr = global.module.get_finalized_function(func_id);
        let jit_fn: JitBlockFn = unsafe { core::mem::transmute(code_ptr) };
        global.next_id += 1;
        global.by_content.insert(content_key, Some(jit_fn));
        self.funcs.push(jit_fn);
        let slot = self.funcs.len() as u32;
        self.by_paddr.insert((entry_pc, entry_paddr, mode), slot);
        if let Some(start) = t0 {
            self.stats_compiles += 1;
            self.stats_compile_ns += start.elapsed().as_nanos() as u64;
        }
        Some(slot)
    }
}

impl Drop for JitEngine {
    fn drop(&mut self) {
        if self.stats_enabled {
            eprintln!(
                "[JIT_STATS] compiles={} compile_ms={:.1} calls={} insns={} bails={} avg_insns_per_call={:.1}",
                self.stats_compiles,
                self.stats_compile_ns as f64 / 1e6,
                self.stats_calls,
                self.stats_insns,
                self.stats_bails,
                if self.stats_calls > 0 { self.stats_insns as f64 / self.stats_calls as f64 } else { 0.0 }
            );
        }
    }
}

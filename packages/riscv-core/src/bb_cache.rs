//! Decoded RV64GC Basic-Block Cache (accelerates BOTH Native and Canonical WASM with 100% exact determinism).
//!
//! Compact 8-byte `DecodedOp` (every RV64 immediate fits in `i32`, sign-extended to `i64` in one register op)
//! executed ZERO-COPY directly from the heap-allocated `Box<[DecodedBlock; BB_CACHE_SIZE]>`.

pub const BB_CACHE_SIZE: usize = 4096;
pub const MAX_BLOCK_OPS: usize = 24;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum OpKind {
    Nop = 0,
    Lui,
    Auipc,
    Addi,
    Slli,
    Slti,
    Sltiu,
    Xori,
    Srli,
    Srai,
    Ori,
    Andi,
    Addiw,
    Slliw,
    Srliw,
    Sraiw,
    Add,
    Sub,
    Sll,
    Slt,
    Sltu,
    Xor,
    Srl,
    Sra,
    Or,
    And,
    Addw,
    Subw,
    Sllw,
    Srlw,
    Sraw,
    Mul,
    Mulh,
    Mulhsu,
    Mulhu,
    Div,
    Divu,
    Rem,
    Remu,
    Mulw,
    Divw,
    Divuw,
    Remw,
    Remuw,
    Lb,
    Lh,
    Lw,
    Ld,
    Lbu,
    Lhu,
    Lwu,
    Sb,
    Sh,
    Sw,
    Sd,
    Jal,
    Jalr,
    Beq,
    Bne,
    Blt,
    Bge,
    Bltu,
    Bgeu,
}

impl OpKind {
    #[inline(always)]
    pub fn is_terminator(self) -> bool {
        (self as u8) >= (OpKind::Jal as u8)
    }
}

/// Compact 8-byte decoded RV64 instruction (fits 8 ops per 64-byte CPU cache line!).
#[derive(Clone, Copy, Debug)]
#[repr(C)]
pub struct DecodedOp {
    pub kind: OpKind,
    pub rd: u8,
    pub rs1: u8,
    /// Bits 0..5: `rs2`; Bit 6: `is_rvc` (1 = 2-byte instruction, 0 = 4-byte instruction).
    pub rs2_flags: u8,
    pub imm: i32,
}

impl DecodedOp {
    #[inline(always)]
    pub fn rs2(self) -> usize {
        (self.rs2_flags & 0x1f) as usize
    }

    #[inline(always)]
    pub fn inst_len(self) -> u64 {
        if (self.rs2_flags & 0x40) != 0 { 2 } else { 4 }
    }
}

impl Default for DecodedOp {
    fn default() -> Self {
        Self {
            kind: OpKind::Nop,
            rd: 0,
            rs1: 0,
            rs2_flags: 0,
            imm: 0,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct DecodedBlock {
    pub tag_pc: u64,
    pub tag_paddr: u64,
    pub tag_satp: u64,
    pub tag_mode: u8,
    pub len: u8,
    pub byte_len: u16,
    pub gen: u32,
    pub exec_count: u32,
    /// Optional compiled native JIT entry point (index into `JitCache` + 1; 0 = not JIT-compiled, u32::MAX = unjittable).
    pub jit_slot: u32,
    pub ops: [DecodedOp; MAX_BLOCK_OPS],
}

impl Default for DecodedBlock {
    fn default() -> Self {
        Self {
            tag_pc: 0,
            tag_paddr: 0,
            tag_satp: 0,
            tag_mode: 0,
            len: 0,
            byte_len: 0,
            gen: 0,
            exec_count: 0,
            jit_slot: 0,
            ops: [DecodedOp::default(); MAX_BLOCK_OPS],
        }
    }
}

#[inline(always)]
fn sext32(val: u32, bits: u32) -> i32 {
    let shift = 32 - bits;
    ((val << shift) as i32) >> shift
}

#[inline]
pub fn decode_rv64_op(inst: u32, inst_len: u8) -> Option<DecodedOp> {
    let opcode = inst & 0x7f;
    let rd = ((inst >> 7) & 0x1f) as u8;
    let funct3 = (inst >> 12) & 0x7;
    let rs1 = ((inst >> 15) & 0x1f) as u8;
    let rs2 = ((inst >> 20) & 0x1f) as u8;
    let funct7 = (inst >> 25) & 0x7f;
    let rs2_flags = rs2 | if inst_len == 2 { 0x40 } else { 0 };

    let (kind, imm): (OpKind, i32) = match opcode {
        0x37 => (OpKind::Lui, (inst & 0xffff_f000) as i32),
        0x17 => (OpKind::Auipc, (inst & 0xffff_f000) as i32),
        0x6f => {
            let raw = (((inst >> 31) & 1) << 20)
                | (((inst >> 21) & 0x3ff) << 1)
                | (((inst >> 20) & 1) << 11)
                | (((inst >> 12) & 0xff) << 12);
            (OpKind::Jal, sext32(raw, 21))
        }
        0x67 => (OpKind::Jalr, sext32((inst >> 20) & 0xfff, 12)),
        0x63 => {
            let raw = (((inst >> 31) & 1) << 12)
                | (((inst >> 25) & 0x3f) << 5)
                | (((inst >> 8) & 0xf) << 1)
                | (((inst >> 7) & 1) << 11);
            let off = sext32(raw, 13);
            let k = match funct3 {
                0 => OpKind::Beq,
                1 => OpKind::Bne,
                4 => OpKind::Blt,
                5 => OpKind::Bge,
                6 => OpKind::Bltu,
                7 => OpKind::Bgeu,
                _ => return None,
            };
            (k, off)
        }
        0x03 => {
            let off = sext32((inst >> 20) & 0xfff, 12);
            let k = match funct3 {
                0 => OpKind::Lb,
                1 => OpKind::Lh,
                2 => OpKind::Lw,
                3 => OpKind::Ld,
                4 => OpKind::Lbu,
                5 => OpKind::Lhu,
                6 => OpKind::Lwu,
                _ => return None,
            };
            (k, off)
        }
        0x23 => {
            let raw = (((inst >> 25) & 0x7f) << 5) | ((inst >> 7) & 0x1f);
            let off = sext32(raw, 12);
            let k = match funct3 {
                0 => OpKind::Sb,
                1 => OpKind::Sh,
                2 => OpKind::Sw,
                3 => OpKind::Sd,
                _ => return None,
            };
            (k, off)
        }
        0x13 => {
            let imm12 = sext32((inst >> 20) & 0xfff, 12);
            let shamt = ((inst >> 20) & 0x3f) as i32;
            match funct3 {
                0 => (OpKind::Addi, imm12),
                1 => (OpKind::Slli, shamt),
                2 => (OpKind::Slti, imm12),
                3 => (OpKind::Sltiu, imm12),
                4 => (OpKind::Xori, imm12),
                5 => if ((inst >> 30) & 1) != 0 { (OpKind::Srai, shamt) } else { (OpKind::Srli, shamt) },
                6 => (OpKind::Ori, imm12),
                7 => (OpKind::Andi, imm12),
                _ => return None,
            }
        }
        0x1b => {
            let imm12 = sext32((inst >> 20) & 0xfff, 12);
            let shamt = ((inst >> 20) & 0x1f) as i32;
            match funct3 {
                0 => (OpKind::Addiw, imm12),
                1 => (OpKind::Slliw, shamt),
                5 => if ((inst >> 30) & 1) != 0 { (OpKind::Sraiw, shamt) } else { (OpKind::Srliw, shamt) },
                _ => return None,
            }
        }
        0x33 => {
            if funct7 == 1 {
                let k = match funct3 {
                    0 => OpKind::Mul,
                    1 => OpKind::Mulh,
                    2 => OpKind::Mulhsu,
                    3 => OpKind::Mulhu,
                    4 => OpKind::Div,
                    5 => OpKind::Divu,
                    6 => OpKind::Rem,
                    7 => OpKind::Remu,
                    _ => return None,
                };
                (k, 0)
            } else {
                let k = match (funct7, funct3) {
                    (0x00, 0) => OpKind::Add,
                    (0x20, 0) => OpKind::Sub,
                    (0x00, 1) => OpKind::Sll,
                    (0x00, 2) => OpKind::Slt,
                    (0x00, 3) => OpKind::Sltu,
                    (0x00, 4) => OpKind::Xor,
                    (0x00, 5) => OpKind::Srl,
                    (0x20, 5) => OpKind::Sra,
                    (0x00, 6) => OpKind::Or,
                    (0x00, 7) => OpKind::And,
                    _ => return None,
                };
                (k, 0)
            }
        }
        0x3b => {
            if funct7 == 1 {
                let k = match funct3 {
                    0 => OpKind::Mulw,
                    4 => OpKind::Divw,
                    5 => OpKind::Divuw,
                    6 => OpKind::Remw,
                    7 => OpKind::Remuw,
                    _ => return None,
                };
                (k, 0)
            } else {
                let k = match (funct7, funct3) {
                    (0x00, 0) => OpKind::Addw,
                    (0x20, 0) => OpKind::Subw,
                    (0x00, 1) => OpKind::Sllw,
                    (0x00, 5) => OpKind::Srlw,
                    (0x20, 5) => OpKind::Sraw,
                    _ => return None,
                };
                (k, 0)
            }
        }
        0x0f if funct3 == 0 => {
            // FENCE is a deterministic NOP on our single-hart in-order core;
            // keeping it in bb_cache avoids breaking Linux lock/RCU basic blocks.
            (OpKind::Nop, 0)
        }
        _ => return None,
    };

    Some(DecodedOp {
        kind,
        rd,
        rs1,
        rs2_flags,
        imm,
    })
}

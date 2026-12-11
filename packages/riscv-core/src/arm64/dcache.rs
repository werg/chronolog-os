//! Decoded-instruction cache for the AArch64 interpreter.
//!
//! A direct-mapped table indexed by PC holds each hot instruction pre-decoded into an operation
//! kind plus extracted operands (registers, shifted/bitmask immediates, branch offsets). An entry is
//! valid iff its `word` equals the instruction just fetched. Decoding is a pure function of the word
//! (PC-relative forms store offsets), so the cache needs no invalidation (self-modifying code,
//! remapping, snapshot restore and fork are all safe) and is not part of machine state.
//!
//! Every fast handler implements exactly the architectural behaviour of the generic `exec` path for
//! the encodings `decode` admits. Memory forms only handle the common case: MMU on, access within
//! one page, TLB hit with a cached host pointer. Otherwise they fall back to `exec` *before changing
//! any state*, so all faults, MMIO and page-crossing behaviour stay in one place. The guest-visible
//! result, including instruction counts and therefore determinism, is identical with or without
//! the cache: `arm64-difftest` and the boot determinism tests check that.

use super::exec::{add_with_carry32, add_with_carry64, addsub, decode_logical_imm, extend_reg, logic_flags, mask, shift_reg};
use super::{host_load, host_store, sext, Arm64Machine, R, TLB_SIZE};

/// 64 Ki entries x 24 B = 1.5 MiB: a 256 KiB direct-mapped code window (4x fewer conflict
/// misses than 16 Ki on a Linux boot; a hashed index measured worse).
pub(super) const DC_SIZE: usize = 65536;

#[derive(Clone, Copy, Debug)]
#[repr(C)]
pub(super) struct DEntry {
    pub word: u32,
    pub op: Op,
    pub rd: u8,
    pub rn: u8,
    pub rm: u8,
    /// Small per-op operands (flags, shift type/amount, bitfield immr/imms, size, mode...).
    pub a: u8,
    pub b: u8,
    pub c: u8,
    pub imm: u64,
}

impl DEntry {
    pub(super) const EMPTY: DEntry = DEntry { word: 0, op: Op::Slow, rd: 0, rn: 0, rm: 0, a: 0, b: 0, c: 0, imm: 0 };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub(super) enum Op {
    /// Not cached: generic `exec`.
    Slow,
    /// Pure FP/SIMD data-processing instruction (keeps same-page loop alive).
    SimdFp,
    /// ADD/SUB(S) immediate. a: sf | sub<<1 | s<<2; imm: shifted imm12
    AddImm,
    /// AND/ORR/EOR/ANDS immediate. a: sf | opc<<1; imm: decoded bitmask
    LogImm,
    /// MOVN/MOVZ/MOVK. a: sf | opc<<1; b: shift; imm: imm16 << shift
    MovW,
    /// SBFM/BFM/UBFM. a: sf | opc<<1; b: immr; c: imms
    Bitfield,
    /// ADR/ADRP. a: adrp; imm: sign-extended offset (pages for ADRP)
    Adr,
    /// Logical shifted register. a: sf | opc<<1 | invert<<3; b: shift type; c: amount
    LogReg,
    /// MOV Xd, Xm (ORR with XZR, no shift). a: sf
    MovReg,
    /// ADD/SUB(S) shifted register. a: sf | sub<<1 | s<<2; b: shift type; c: amount
    AddReg,
    /// ADD/SUB(S) extended register. a: sf | sub<<1 | s<<2; b: option; c: imm3
    AddExt,
    /// CSEL/CSINC/CSINV/CSNEG. a: sf; b: cond; c: op (0..3)
    CSel,
    /// CCMP/CCMN register/immediate. a: sf | sub<<1 | imm<<2; b: cond; c: nzcv
    CCmp,
    /// B / BL. a: link; imm: offset
    B,
    /// B.cond. a: cond; imm: offset
    BCond,
    /// CBZ/CBNZ. a: sf | nz<<1; imm: offset
    Cbz,
    /// TBZ/TBNZ. a: bit; b: nz; imm: offset
    Tbz,
    /// BR / BLR / RET. a: link
    BrReg,
    Nop,
    /// LDR/STR (GPR) immediate: unsigned offset, unscaled, pre/post-index.
    /// a: bytes; b: kind (0 store, 1 load zx, 2 load sx64, 3 load sx32); c: wb (0 none, 1 post, 2 pre); imm: offset
    LdSt,
    /// LDR/STR (GPR) register offset. a: bytes; b: kind; c: option | s<<3 (s = scale by size)
    LdStReg,
    /// LDP/STP/LDPSW (GPR). a: bytes; b: kind (0 store, 1 load, 2 ldpsw); c: wb; imm: offset
    LdStPair,
    /// LDR/STR (FP/SIMD) immediate: unsigned offset, unscaled, pre/post-index.
    /// a: bytes (1..16); b: is_load (0 store, 1 load); c: wb (0 none, 1 post, 2 pre); imm: offset
    FpLdSt,
    /// LDP/STP (FP/SIMD) S/D/Q. a: bytes (4/8/16); b: is_load (0 store, 1 load); c: wb; rm: rt2; imm: offset
    FpLdStPair,
    /// EXTR (and ROR immediate). a: sf; b: lsb
    Extr,
    /// Data processing (1 source: RBIT/REV*/CLZ/CLS). a: sf; b: opcode
    Dp1,
    /// Data processing (2 source: UDIV/SDIV/LSLV/LSRV/ASRV/RORV/CRC32...). a: sf; b: opcode
    Dp2,
    /// Data processing (3 source: MADD/MSUB/SMADDL/UMADDL/SMULH/UMULH...). a: sf
    Dp3,
    /// CAS{A}{L}{B,H}. a: bytes; rm: rs
    Cas,
    /// LSE LD<op>/ST<op>/SWP. a: bytes; b: opc | o3<<3; rm: rs
    Atomic,
    /// MRS/MSR of a hot system register. a: SysReg; b: is_read
    SysReg,
}

/// System registers with a fast MRS/MSR path (`a` of `Op::SysReg`).
const SR_TPIDR_EL0: u8 = 0;
const SR_NZCV: u8 = 1;
const SR_TPIDR_EL1: u8 = 2; // EL1-only from here on
const SR_ELR_EL1: u8 = 3;
const SR_SPSR_EL1: u8 = 4;
const SR_SP_EL0: u8 = 5;

#[inline]
fn sf_of(inst: u32) -> u8 {
    (inst >> 31) as u8
}

/// Pre-decode `inst`. Any encoding not handled here (or that the generic path treats as UNDEF or
/// special) is `Op::Slow`.
pub(super) fn decode(inst: u32) -> DEntry {
    let mut d = DEntry { word: inst, ..DEntry::EMPTY };
    let rd = (inst & 31) as u8;
    let rn = ((inst >> 5) & 31) as u8;
    let rm = ((inst >> 16) & 31) as u8;
    let sf = (inst >> 31) != 0;
    d.rd = rd;
    d.rn = rn;
    d.rm = rm;

    if inst == 0xd503_201f {
        d.op = Op::Nop;
        return d;
    }

    match (inst >> 25) & 0xf {
        // Data processing: immediate
        0b1000 | 0b1001 => match (inst >> 23) & 7 {
            0 | 1 => {
                let immlo = ((inst >> 29) & 3) as u64;
                let immhi = ((inst >> 5) & 0x7ffff) as u64;
                d.op = Op::Adr;
                d.a = sf_of(inst);
                d.imm = sext((immhi << 2) | immlo, 21);
            }
            2 => {
                let mut imm = ((inst >> 10) & 0xfff) as u64;
                if (inst >> 22) & 1 != 0 {
                    imm <<= 12;
                }
                d.op = Op::AddImm;
                d.a = sf_of(inst) | ((((inst >> 30) & 1) as u8) << 1) | ((((inst >> 29) & 1) as u8) << 2);
                d.imm = imm;
            }
            4 => {
                let n = (inst >> 22) & 1;
                let immr = (inst >> 16) & 0x3f;
                let imms = (inst >> 10) & 0x3f;
                if let Some(imm) = decode_logical_imm(n, imms, immr, sf) {
                    d.op = Op::LogImm;
                    d.a = sf_of(inst) | ((((inst >> 29) & 3) as u8) << 1);
                    d.imm = imm;
                }
            }
            5 => {
                let hw = (inst >> 21) & 3;
                let opc = (inst >> 29) & 3;
                if (sf || hw <= 1) && opc != 1 {
                    d.op = Op::MovW;
                    d.a = sf_of(inst) | ((opc as u8) << 1);
                    d.b = (hw * 16) as u8;
                    d.imm = (((inst >> 5) & 0xffff) as u64) << (hw * 16);
                }
            }
            6 => {
                let opc = (inst >> 29) & 3;
                let n = (inst >> 22) & 1;
                let immr = (inst >> 16) & 0x3f;
                let imms = (inst >> 10) & 0x3f;
                if !((sf && n == 0) || (!sf && (n != 0 || immr >= 32 || imms >= 32)) || opc == 3) {
                    d.op = Op::Bitfield;
                    d.a = sf_of(inst) | ((opc as u8) << 1);
                    d.b = immr as u8;
                    d.c = imms as u8;
                }
            }
            7 => {
                let lsb = (inst >> 10) & 0x3f;
                let n = (inst >> 22) & 1;
                if !((inst >> 29) & 3 != 0 || (inst >> 21) & 1 != 0 || (sf as u32) != n || (!sf && lsb >= 32)) {
                    d.op = Op::Extr;
                    d.a = sf_of(inst);
                    d.b = lsb as u8;
                }
            }
            _ => {}
        },
        // Branches, exception generation, system
        0b1010 | 0b1011 => {
            if (inst >> 26) & 0x1f == 0b00101 {
                d.op = Op::B;
                d.a = (inst >> 31) as u8;
                d.imm = sext(((inst & 0x03ff_ffff) as u64) << 2, 28);
            } else if (inst >> 25) & 0x3f == 0b011010 {
                d.op = Op::Cbz;
                d.a = sf_of(inst) | ((((inst >> 24) & 1) as u8) << 1);
                d.imm = sext((((inst >> 5) & 0x7ffff) as u64) << 2, 21);
            } else if (inst >> 25) & 0x3f == 0b011011 {
                d.op = Op::Tbz;
                d.a = (((inst >> 31) << 5) | ((inst >> 19) & 0x1f)) as u8;
                d.b = ((inst >> 24) & 1) as u8;
                d.imm = sext((((inst >> 5) & 0x3fff) as u64) << 2, 16);
            } else if inst >> 24 == 0x54 {
                d.op = Op::BCond;
                d.a = (inst & 0xf) as u8;
                d.imm = sext((((inst >> 5) & 0x7ffff) as u64) << 2, 21);
            } else if (inst >> 22) == 0x354 && (inst >> 19) & 3 >= 2 {
                // MRS / MSR (register): keys as in `exec::sr(op0, op1, crn, crm, op2)`
                let key = (inst >> 5) & 0xffff;
                let which = match key {
                    0xde82 => Some(SR_TPIDR_EL0), // S3_3_C13_C0_2
                    0xda10 => Some(SR_NZCV),      // S3_3_C4_C2_0
                    0xc684 => Some(SR_TPIDR_EL1), // S3_0_C13_C0_4
                    0xc201 => Some(SR_ELR_EL1),   // S3_0_C4_C0_1
                    0xc200 => Some(SR_SPSR_EL1),  // S3_0_C4_C0_0
                    0xc208 => Some(SR_SP_EL0),    // S3_0_C4_C1_0
                    _ => None,
                };
                if let Some(w) = which {
                    d.op = Op::SysReg;
                    d.a = w;
                    d.b = ((inst >> 21) & 1) as u8;
                }
            } else if (inst >> 25) == 0x6b {
                let opc = (inst >> 21) & 0xf;
                let op2 = (inst >> 16) & 0x1f;
                let op3 = (inst >> 10) & 0x3f;
                let op4 = inst & 31;
                if op2 == 0x1f && op3 == 0 && op4 == 0 && opc <= 2 {
                    d.op = Op::BrReg;
                    d.a = (opc == 1) as u8;
                }
            }
        }
        // Data processing: register
        0b0101 | 0b1101 => {
            if (inst >> 28) & 1 == 0 {
                let shift = (inst >> 22) & 3;
                let amt = (inst >> 10) & 0x3f;
                if (inst >> 24) & 1 == 0 {
                    if !sf && amt >= 32 {
                        return d;
                    }
                    let opc = (inst >> 29) & 3;
                    let invert = (inst >> 21) & 1;
                    if opc == 1 && invert == 0 && rn == 31 && amt == 0 {
                        d.op = Op::MovReg;
                        d.a = sf_of(inst);
                    } else {
                        d.op = Op::LogReg;
                        d.a = sf_of(inst) | ((opc as u8) << 1) | ((invert as u8) << 3);
                        d.b = shift as u8;
                        d.c = amt as u8;
                    }
                } else if (inst >> 21) & 1 == 0 {
                    if shift == 3 || (!sf && amt >= 32) {
                        return d;
                    }
                    d.op = Op::AddReg;
                    d.a = sf_of(inst) | ((((inst >> 30) & 1) as u8) << 1) | ((((inst >> 29) & 1) as u8) << 2);
                    d.b = shift as u8;
                    d.c = amt as u8;
                } else {
                    let option = (inst >> 13) & 7;
                    let imm3 = (inst >> 10) & 7;
                    if imm3 > 4 || (inst >> 22) & 3 != 0 {
                        return d;
                    }
                    d.op = Op::AddExt;
                    d.a = sf_of(inst) | ((((inst >> 30) & 1) as u8) << 1) | ((((inst >> 29) & 1) as u8) << 2);
                    d.b = option as u8;
                    d.c = imm3 as u8;
                }
            } else {
                match (inst >> 21) & 0xf {
                    0b0100 if (inst >> 29) & 1 == 0 && (inst >> 11) & 1 == 0 => {
                        d.op = Op::CSel;
                        d.a = sf_of(inst);
                        d.b = ((inst >> 12) & 0xf) as u8;
                        d.c = ((((inst >> 30) & 1) << 1) | ((inst >> 10) & 1)) as u8;
                    }
                    0b0110 if (inst >> 29) & 1 == 0 => {
                        let opcode = (inst >> 10) & 0x3f;
                        d.a = sf_of(inst);
                        d.b = opcode as u8;
                        if (inst >> 30) & 1 == 0 {
                            d.op = Op::Dp2;
                        } else if rm == 0 {
                            d.op = Op::Dp1;
                        }
                    }
                    op2 if op2 & 0b1000 != 0 => {
                        d.op = Op::Dp3;
                        d.a = sf_of(inst);
                    }
                    0b0010 if (inst >> 29) & 1 != 0 && (inst >> 10) & 1 == 0 && (inst >> 4) & 1 == 0 => {
                        d.op = Op::CCmp;
                        d.a = sf_of(inst) | ((((inst >> 30) & 1) as u8) << 1) | ((((inst >> 11) & 1) as u8) << 2);
                        d.b = ((inst >> 12) & 0xf) as u8;
                        d.c = (inst & 0xf) as u8;
                    }
                    _ => {}
                }
            }
        }
        // Loads and stores (GPR + FP/SIMD single & pair)
        0b0100 | 0b0110 | 0b1100 | 0b1110 => {
            let is_fp = (inst >> 26) & 1 != 0;
            if is_fp {
                match (inst >> 27) & 7 {
                    0b111 => {
                        let size = inst >> 30;
                        let opc = (inst >> 22) & 3;
                        let (bytes, scale) = if (opc & 2) != 0 {
                            if size != 0 {
                                return d;
                            }
                            (16u8, 4u32)
                        } else {
                            (1u8 << size, size)
                        };
                        d.a = bytes;
                        d.b = (opc & 1) as u8;
                        if (inst >> 24) & 1 != 0 {
                            d.op = Op::FpLdSt;
                            d.imm = (((inst >> 10) & 0xfff) as u64) << scale;
                        } else if (inst >> 21) & 1 == 0 {
                            let imm9 = sext(((inst >> 12) & 0x1ff) as u64, 9);
                            d.imm = imm9;
                            d.c = match (inst >> 10) & 3 {
                                0 => 0,
                                1 => 1,
                                3 => 2,
                                _ => return d,
                            };
                            d.op = Op::FpLdSt;
                        }
                    }
                    0b101 => {
                        let opc = inst >> 30;
                        if opc == 3 {
                            return d;
                        }
                        let ty = (inst >> 23) & 3;
                        let bytes = 4u8 << opc;
                        d.op = Op::FpLdStPair;
                        d.a = bytes;
                        d.b = ((inst >> 22) & 1) as u8;
                        d.c = match ty {
                            1 => 1,
                            3 => 2,
                            _ => 0,
                        };
                        d.rm = ((inst >> 10) & 31) as u8;
                        d.imm = sext(((inst >> 15) & 0x7f) as u64, 7).wrapping_mul(bytes as u64);
                    }
                    _ => {}
                }
            } else {
                match (inst >> 27) & 7 {
                    0b111 => {
                        let size = inst >> 30;
                        let opc = (inst >> 22) & 3;
                        let bytes = 1u8 << size;
                        if (inst >> 24) & 1 == 0 && (inst >> 21) & 1 != 0 && (inst >> 10) & 3 == 0 {
                            // LSE atomics (bits 23:22 are acquire/release, not a load/store opc)
                            let o3 = (inst >> 15) & 1;
                            let aopc = (inst >> 12) & 7;
                            if !(o3 == 1 && aopc != 0) {
                                d.op = Op::Atomic;
                                d.a = bytes;
                                d.b = (aopc as u8) | ((o3 as u8) << 3);
                            }
                            return d;
                        }
                        let kind = match opc {
                            0 => 0,
                            1 => 1,
                            2 if size != 3 => 2,
                            3 if size < 2 => 3,
                            _ => return d, // PRFM / unallocated
                        };
                        d.a = bytes;
                        d.b = kind;
                        if (inst >> 24) & 1 != 0 {
                            d.op = Op::LdSt;
                            d.imm = (((inst >> 10) & 0xfff) as u64) << size;
                        } else if (inst >> 21) & 1 == 0 {
                            let imm9 = sext(((inst >> 12) & 0x1ff) as u64, 9);
                            d.imm = imm9;
                            d.c = match (inst >> 10) & 3 {
                                0 => 0,
                                1 => 1,
                                3 => 2,
                                _ => return d, // LDTR/STTR: unprivileged, generic path
                            };
                            d.op = Op::LdSt;
                        } else if (inst >> 10) & 3 == 2 {
                            let option = (inst >> 13) & 7;
                            if option & 2 == 0 {
                                return d;
                            }
                            d.op = Op::LdStReg;
                            d.c = (option as u8) | ((((inst >> 12) & 1) as u8) << 3);
                        }
                    }
                    0b001 if (inst >> 24) & 7 == 0 => {
                        let size = inst >> 30;
                        let bytes = 1u8 << size;
                        match ((inst >> 23) & 1, (inst >> 21) & 1) {
                            (1, 1) => {
                                d.op = Op::Cas;
                                d.a = bytes;
                            }
                            (1, 0) => {
                                // LDAR / STLR / LDLAR / STLLR: ordinary single-copy accesses on this core
                                d.op = Op::LdSt;
                                d.a = bytes;
                                d.b = ((inst >> 22) & 1) as u8;
                                d.c = 0;
                                d.imm = 0;
                            }
                            _ => {}
                        }
                    }
                    0b101 => {
                        let opc = inst >> 30;
                        let ty = (inst >> 23) & 3;
                        let load = (inst >> 22) & 1 != 0;
                        let (bytes, kind) = match opc {
                            0 => (4u8, load as u8),
                            1 if load => (4, 2),
                            2 => (8, load as u8),
                            _ => return d,
                        };
                        d.op = Op::LdStPair;
                        d.a = bytes;
                        d.b = kind;
                        d.c = match ty {
                            1 => 1,
                            3 => 2,
                            _ => 0,
                        };
                        d.rm = ((inst >> 10) & 31) as u8; // rt2
                        d.imm = sext(((inst >> 15) & 0x7f) as u64, 7).wrapping_mul(bytes as u64);
                    }
                    _ => {}
                }
            }
        }
        0b0111 | 0b1111 => {
            d.op = Op::SimdFp;
        }
        _ => {}
    }
    d
}

impl Arm64Machine {
    /// Host pointer for a `size`-byte read at `va` if it is a RAM/FastTLB hit within one page, else null.
    #[inline(always)]
    fn fast_rd(&self, va: u64, size: usize) -> *const u8 {
        let off = (va & 0xfff) as usize;
        if off + size > 0x1000 {
            return core::ptr::null();
        }
        let vpn = va >> 12;
        let ent = self.fast_tlb_read[(vpn as usize) & (TLB_SIZE - 1)];
        if ent.vpn == vpn && ent.tag == self.fast_tag() {
            unsafe { (ent.host_ptr as *const u8).add(off) }
        } else {
            core::ptr::null()
        }
    }

    /// Host pointer for a `size`-byte write at `va` if it is a RAM/FastTLB hit within one page, else null.
    #[inline(always)]
    fn fast_wr(&mut self, va: u64, size: usize) -> *mut u8 {
        let off = (va & 0xfff) as usize;
        if off + size > 0x1000 {
            return core::ptr::null_mut();
        }
        let vpn = va >> 12;
        let ent = self.fast_tlb_write[(vpn as usize) & (TLB_SIZE - 1)];
        if ent.vpn == vpn && ent.tag == self.fast_tag() {
            unsafe { ent.host_ptr.add(off) }
        } else {
            core::ptr::null_mut()
        }
    }

    /// The generic path: may change anything, so it also ends the current same-page run.
    #[inline(never)]
    fn exec_fallback(&mut self, inst: u32, pc: u64) -> R<()> {
        self.fast_break = true;
        self.exec(inst, pc)
    }

    /// Execute a pre-decoded instruction (`d.word == inst`).
    #[inline(always)]
    pub(super) fn exec_decoded(&mut self, d: &DEntry, inst: u32, pc: u64) -> R<()> {
        let next = pc.wrapping_add(4);
        let sf = d.a & 1 != 0;
        let (rd, rn, rm) = (d.rd as u32, d.rn as u32, d.rm as u32);
        match d.op {
            Op::Slow => return self.exec_fallback(inst, pc),
            Op::SimdFp => {
                self.check_fp()?;
                self.simd_fp(inst)?;
                self.pc = next;
                return Ok(());
            }
            Op::Nop => {}
            Op::AddImm => {
                let a = self.xsp(rn);
                let sub = d.a & 2 != 0;
                if d.a & 4 != 0 {
                    let (r, flags) = if sf {
                        if sub { add_with_carry64(a, !d.imm, 1) } else { add_with_carry64(a, d.imm, 0) }
                    } else if sub {
                        add_with_carry32(a as u32, !(d.imm as u32), 1)
                    } else {
                        add_with_carry32(a as u32, d.imm as u32, 0)
                    };
                    self.nzcv = flags;
                    self.wx(rd, r);
                } else {
                    let r = if sub { a.wrapping_sub(d.imm) } else { a.wrapping_add(d.imm) };
                    self.x[rd as usize] = if sf { r } else { r & 0xffff_ffff };
                }
            }
            Op::LogImm => {
                let a = self.xr(rn);
                let opc = d.a >> 1;
                let r = match opc {
                    0 | 3 => a & d.imm,
                    1 => a | d.imm,
                    _ => a ^ d.imm,
                };
                let r = if sf { r } else { r & 0xffff_ffff };
                if opc == 3 {
                    self.nzcv = logic_flags(r, sf);
                    self.wx(rd, r);
                } else {
                    self.x[rd as usize] = r;
                }
            }
            Op::MovW => {
                let r = match d.a >> 1 {
                    0 => !d.imm,
                    2 => d.imm,
                    _ => (self.xr(rd) & !(0xffffu64 << d.b)) | d.imm,
                };
                self.wx(rd, if sf { r } else { r & 0xffff_ffff });
            }
            Op::Bitfield => {
                let (immr, imms) = (d.b as u32, d.c as u32);
                let width: u32 = if sf { 64 } else { 32 };
                let src = self.xr(rn);
                let r = match d.a >> 1 {
                    0 => {
                        if imms >= immr {
                            sext(src >> immr, imms - immr + 1)
                        } else {
                            sext(src & mask(imms + 1), imms + 1) << (width - immr)
                        }
                    }
                    1 => {
                        let dst = self.xr(rd);
                        if imms >= immr {
                            let w = imms - immr + 1;
                            (dst & !mask(w)) | ((src >> immr) & mask(w))
                        } else {
                            let w = imms + 1;
                            let lsb = width - immr;
                            (dst & !(mask(w) << lsb)) | ((src & mask(w)) << lsb)
                        }
                    }
                    _ => {
                        if imms >= immr {
                            (src >> immr) & mask(imms - immr + 1)
                        } else {
                            (src & mask(imms + 1)) << (width - immr)
                        }
                    }
                };
                self.wx(rd, if sf { r } else { r & 0xffff_ffff });
            }
            Op::Adr => {
                let v = if d.a != 0 { (pc & !0xfff).wrapping_add(d.imm << 12) } else { pc.wrapping_add(d.imm) };
                self.wx(rd, v);
            }
            Op::MovReg => {
                let v = self.xr(rm);
                self.wx(rd, if sf { v } else { v & 0xffff_ffff });
            }
            Op::LogReg => {
                let mut b = shift_reg(self.xr(rm), d.b as u32, d.c as u32, sf);
                if d.a & 8 != 0 {
                    b = !b;
                }
                let a = self.xr(rn);
                let opc = (d.a >> 1) & 3;
                let mut r = match opc {
                    0 | 3 => a & b,
                    1 => a | b,
                    _ => a ^ b,
                };
                if !sf {
                    r &= 0xffff_ffff;
                }
                if opc == 3 {
                    self.nzcv = logic_flags(r, sf);
                }
                self.wx(rd, r);
            }
            Op::AddReg => {
                let a = self.xr(rn);
                let b = shift_reg(self.xr(rm), d.b as u32, d.c as u32, sf);
                let (r, f) = addsub(a, b, d.a & 2 != 0, sf);
                if d.a & 4 != 0 {
                    self.nzcv = f;
                }
                self.wx(rd, r);
            }
            Op::AddExt => {
                let a = self.xsp(rn);
                let b = extend_reg(self.xr(rm), d.b as u32, d.c as u32);
                let (r, f) = addsub(a, b, d.a & 2 != 0, sf);
                if d.a & 4 != 0 {
                    self.nzcv = f;
                    self.wx(rd, r);
                } else {
                    self.x[rd as usize] = r;
                }
            }
            Op::CSel => {
                let r = if self.cond(d.b as u32) {
                    self.xr(rn)
                } else {
                    let b = self.xr(rm);
                    match d.c {
                        0 => b,
                        1 => b.wrapping_add(1),
                        2 => !b,
                        _ => b.wrapping_neg(),
                    }
                };
                self.wx(rd, if sf { r } else { r & 0xffff_ffff });
            }
            Op::CCmp => {
                if self.cond(d.b as u32) {
                    let a = self.xr(rn);
                    let b = if d.a & 4 != 0 { rm as u64 } else { self.xr(rm) };
                    let (_, f) = addsub(a, b, d.a & 2 != 0, sf);
                    self.nzcv = f;
                } else {
                    self.nzcv = (d.c as u32) << 28;
                }
            }
            Op::B => {
                if d.a != 0 {
                    self.x[30] = next;
                }
                self.pc = pc.wrapping_add(d.imm);
                return Ok(());
            }
            Op::BCond => {
                self.pc = if self.cond(d.a as u32) { pc.wrapping_add(d.imm) } else { next };
                return Ok(());
            }
            Op::Cbz => {
                let v = if sf { self.xr(rd) } else { self.xr(rd) & 0xffff_ffff };
                self.pc = if (v != 0) == (d.a & 2 != 0) { pc.wrapping_add(d.imm) } else { next };
                return Ok(());
            }
            Op::Tbz => {
                let set = (self.xr(rd) >> d.a) & 1 != 0;
                self.pc = if set == (d.b != 0) { pc.wrapping_add(d.imm) } else { next };
                return Ok(());
            }
            Op::BrReg => {
                let t = self.xr(rn);
                if d.a != 0 {
                    self.x[30] = next;
                }
                self.pc = t;
                return Ok(());
            }
            Op::LdSt => {
                let base = self.xsp(rn);
                let addr = if d.c == 1 { base } else { base.wrapping_add(d.imm) };
                let bytes = d.a as usize;
                if d.b == 0 {
                    let p = self.fast_wr(addr, bytes);
                    if p.is_null() {
                        return self.exec_fallback(inst, pc);
                    }
                    // SAFETY: `fast_wr` validated `bytes` within one resident page.
                    unsafe { host_store(p, bytes, self.xr(rd)) };
                } else {
                    let p = self.fast_rd(addr, bytes);
                    if p.is_null() {
                        return self.exec_fallback(inst, pc);
                    }
                    // SAFETY: `fast_rd` validated `bytes` within one resident page.
                    let v = unsafe { host_load(p, bytes) };
                    let v = match d.b {
                        1 => v,
                        2 => sext(v, 8 * bytes as u32),
                        _ => sext(v, 8 * bytes as u32) & 0xffff_ffff,
                    };
                    self.wx(rd, v);
                }
                match d.c {
                    1 => self.x[rn as usize] = base.wrapping_add(d.imm),
                    2 => self.x[rn as usize] = addr,
                    _ => {}
                }
            }
            Op::LdStReg => {
                let bytes = d.a as usize;
                let scale = bytes.trailing_zeros();
                let off = extend_reg(self.xr(rm), (d.c & 7) as u32, if d.c & 8 != 0 { scale } else { 0 });
                let addr = self.xsp(rn).wrapping_add(off);
                if d.b == 0 {
                    let p = self.fast_wr(addr, bytes);
                    if p.is_null() {
                        return self.exec_fallback(inst, pc);
                    }
                    // SAFETY: see `Op::LdSt`.
                    unsafe { host_store(p, bytes, self.xr(rd)) };
                } else {
                    let p = self.fast_rd(addr, bytes);
                    if p.is_null() {
                        return self.exec_fallback(inst, pc);
                    }
                    // SAFETY: see `Op::LdSt`.
                    let v = unsafe { host_load(p, bytes) };
                    let v = match d.b {
                        1 => v,
                        2 => sext(v, 8 * bytes as u32),
                        _ => sext(v, 8 * bytes as u32) & 0xffff_ffff,
                    };
                    self.wx(rd, v);
                }
            }
            Op::LdStPair => {
                let base = self.xsp(rn);
                let addr = if d.c == 1 { base } else { base.wrapping_add(d.imm) };
                let bytes = d.a as usize;
                if d.b == 0 {
                    let p = self.fast_wr(addr, 2 * bytes);
                    if p.is_null() {
                        return self.exec_fallback(inst, pc);
                    }
                    let (a, b) = (self.xr(rd), self.xr(rm));
                    // SAFETY: `fast_wr` validated both halves within one resident page.
                    unsafe {
                        host_store(p, bytes, a);
                        host_store(p.add(bytes), bytes, b);
                    }
                } else {
                    let p = self.fast_rd(addr, 2 * bytes);
                    if p.is_null() {
                        return self.exec_fallback(inst, pc);
                    }
                    // SAFETY: `fast_rd` validated both halves within one resident page.
                    let (a, b) = unsafe { (host_load(p, bytes), host_load(p.add(bytes), bytes)) };
                    let (a, b) = if d.b == 2 { (sext(a, 32), sext(b, 32)) } else { (a, b) };
                    self.wx(rd, a);
                    self.wx(rm, b);
                }
                match d.c {
                    1 => self.x[rn as usize] = base.wrapping_add(d.imm),
                    2 => self.x[rn as usize] = addr,
                    _ => {}
                }
            }
            Op::FpLdSt => {
                self.check_fp()?;
                let base = self.xsp(rn);
                let addr = if d.c == 1 { base } else { base.wrapping_add(d.imm) };
                let bytes = d.a as usize;
                if d.b == 0 {
                    let p = self.fast_wr(addr, bytes);
                    if p.is_null() {
                        return self.exec_fallback(inst, pc);
                    }
                    let v = self.v[rd as usize];
                    unsafe {
                        if bytes == 16 {
                            host_store(p, 8, v as u64);
                            host_store(p.add(8), 8, (v >> 64) as u64);
                        } else {
                            host_store(p, bytes, v as u64);
                        }
                    }
                } else {
                    let p = self.fast_rd(addr, bytes);
                    if p.is_null() {
                        return self.exec_fallback(inst, pc);
                    }
                    let v = unsafe {
                        if bytes == 16 {
                            let lo = host_load(p, 8) as u128;
                            let hi = host_load(p.add(8), 8) as u128;
                            lo | (hi << 64)
                        } else {
                            host_load(p, bytes) as u128
                        }
                    };
                    self.v[rd as usize] = v;
                }
                match d.c {
                    1 => self.x[rn as usize] = base.wrapping_add(d.imm),
                    2 => self.x[rn as usize] = addr,
                    _ => {}
                }
            }
            Op::FpLdStPair => {
                self.check_fp()?;
                let base = self.xsp(rn);
                let addr = if d.c == 1 { base } else { base.wrapping_add(d.imm) };
                let bytes = d.a as usize;
                if d.b == 0 {
                    let p = self.fast_wr(addr, 2 * bytes);
                    if p.is_null() {
                        return self.exec_fallback(inst, pc);
                    }
                    let a = self.v[rd as usize];
                    let b = self.v[rm as usize];
                    unsafe {
                        if bytes == 16 {
                            host_store(p, 8, a as u64);
                            host_store(p.add(8), 8, (a >> 64) as u64);
                            host_store(p.add(16), 8, b as u64);
                            host_store(p.add(24), 8, (b >> 64) as u64);
                        } else {
                            host_store(p, bytes, a as u64);
                            host_store(p.add(bytes), bytes, b as u64);
                        }
                    }
                } else {
                    let p = self.fast_rd(addr, 2 * bytes);
                    if p.is_null() {
                        return self.exec_fallback(inst, pc);
                    }
                    let (a, b) = unsafe {
                        if bytes == 16 {
                            let a = (host_load(p, 8) as u128) | ((host_load(p.add(8), 8) as u128) << 64);
                            let b = (host_load(p.add(16), 8) as u128) | ((host_load(p.add(24), 8) as u128) << 64);
                            (a, b)
                        } else {
                            (host_load(p, bytes) as u128, host_load(p.add(bytes), bytes) as u128)
                        }
                    };
                    self.v[rd as usize] = a;
                    self.v[rm as usize] = b;
                }
                match d.c {
                    1 => self.x[rn as usize] = base.wrapping_add(d.imm),
                    2 => self.x[rn as usize] = addr,
                    _ => {}
                }
            }
            Op::Extr => {
                let lsb = d.b as u32;
                let hi = self.xr(rn);
                let lo = self.xr(rm);
                let r = if sf {
                    if lsb == 0 { lo } else { (lo >> lsb) | (hi << (64 - lsb)) }
                } else {
                    let v = ((hi as u32 as u64) << 32) | (lo as u32 as u64);
                    (v >> lsb) & 0xffff_ffff
                };
                self.wx(rd, r);
            }
            Op::Dp1 => self.dp_1src(sf, d.b as u32, rd, rn)?,
            Op::Dp2 => self.dp_2src(sf, d.b as u32, rd, rn, rm)?,
            Op::Dp3 => self.dp_3src(inst, sf, rd, rn, rm)?,
            Op::Cas => {
                let bytes = d.a as usize;
                let va = self.xsp(rn);
                let p = if va & (bytes as u64 - 1) == 0 { self.fast_wr(va, bytes) } else { core::ptr::null_mut() };
                if p.is_null() {
                    return self.exec_fallback(inst, pc);
                }
                let m = mask(8 * bytes as u32);
                // SAFETY: `fast_wr` validated an aligned access within one resident page.
                let cur = unsafe { host_load(p, bytes) };
                if cur == self.xr(rm) & m {
                    let nv = self.xr(rd) & m;
                    unsafe { host_store(p, bytes, nv) };
                }
                self.wx(rm, cur);
                self.excl_addr = u64::MAX;
            }
            Op::Atomic => {
                let bytes = d.a as usize;
                let va = self.xsp(rn);
                let p = if va & (bytes as u64 - 1) == 0 { self.fast_wr(va, bytes) } else { core::ptr::null_mut() };
                if p.is_null() {
                    return self.exec_fallback(inst, pc);
                }
                // SAFETY: as for `Op::Cas`.
                let old = unsafe { host_load(p, bytes) };
                let m = mask(8 * bytes as u32);
                let src = self.xr(rm) & m;
                let bits = 8 * bytes as u32;
                let new = if d.b & 8 != 0 {
                    src
                } else {
                    match d.b {
                        0 => old.wrapping_add(src),
                        1 => old & !src,
                        2 => old ^ src,
                        3 => old | src,
                        4 => {
                            if (sext(old, bits) as i64) >= (sext(src, bits) as i64) { old } else { src }
                        }
                        5 => {
                            if (sext(old, bits) as i64) <= (sext(src, bits) as i64) { old } else { src }
                        }
                        6 => old.max(src),
                        _ => old.min(src),
                    }
                } & m;
                unsafe { host_store(p, bytes, new) };
                self.wx(rd, old);
                self.excl_addr = u64::MAX;
            }
            Op::SysReg => {
                if d.a >= SR_TPIDR_EL1 && self.el == 0 {
                    return self.exec_fallback(inst, pc); // EL1-only register at EL0: generic path traps
                }
                if d.b != 0 {
                    let v = match d.a {
                        SR_TPIDR_EL0 => self.tpidr_el0,
                        SR_NZCV => self.nzcv as u64,
                        SR_TPIDR_EL1 => self.tpidr_el1,
                        SR_ELR_EL1 => self.elr,
                        SR_SPSR_EL1 => self.spsr,
                        _ => self.read_sp_el0(),
                    };
                    self.wx(rd, v);
                } else {
                    let v = self.xr(rd);
                    match d.a {
                        SR_TPIDR_EL0 => self.tpidr_el0 = v,
                        SR_NZCV => self.nzcv = (v as u32) & 0xf000_0000,
                        SR_TPIDR_EL1 => self.tpidr_el1 = v,
                        SR_ELR_EL1 => self.elr = v,
                        SR_SPSR_EL1 => self.spsr = v,
                        _ => self.write_sp_el0(v),
                    }
                }
            }
        }
        self.pc = next;
        Ok(())
    }
}

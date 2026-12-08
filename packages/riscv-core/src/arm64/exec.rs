//! A64 integer, branch, system, and load/store execution.

use super::{sext, Acc, Arm64Machine, Exc, EC_BRK64, EC_FP_ACCESS, EC_SVC64, EC_SYS64, EC_WFX, R, CNTFRQ};

#[inline(always)]
pub(super) fn mask(bits: u32) -> u64 {
    if bits >= 64 { u64::MAX } else { (1u64 << bits) - 1 }
}

/// A64 `DecodeBitMasks` for logical immediates (returns `None` for reserved encodings).
pub(crate) fn decode_logical_imm(n: u32, imms: u32, immr: u32, is64: bool) -> Option<u64> {
    let combined = (n << 6) | (!imms & 0x3f);
    if combined == 0 {
        return None;
    }
    let len = 31 - combined.leading_zeros();
    if len < 1 || (!is64 && n != 0) {
        return None;
    }
    let esize = 1u32 << len;
    let levels = esize - 1;
    let s = imms & levels;
    let r = immr & levels;
    if s == levels {
        return None;
    }
    let welem = mask(s + 1);
    let emask = mask(esize);
    let elem = if r == 0 { welem } else { ((welem >> r) | (welem << (esize - r))) & emask };
    let mut v = elem;
    let mut e = esize;
    while e < 64 {
        v |= v << e;
        e <<= 1;
    }
    Some(if is64 { v } else { v & 0xffff_ffff })
}

const fn crc_table(poly: u32) -> [u32; 256] {
    let mut t = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 { (c >> 1) ^ poly } else { c >> 1 };
            k += 1;
        }
        t[i] = c;
        i += 1;
    }
    t
}
static CRC32_TABLE: [u32; 256] = crc_table(0xedb8_8320);
static CRC32C_TABLE: [u32; 256] = crc_table(0x82f6_3b78);

#[inline(always)]
pub(super) fn add_with_carry64(a: u64, b: u64, c: u64) -> (u64, u32) {
    let (r1, c1) = a.overflowing_add(b);
    let (r, c2) = r1.overflowing_add(c);
    let n = (r >> 63) as u32;
    let z = (r == 0) as u32;
    let cf = (c1 | c2) as u32;
    let v = (((a ^ r) & (b ^ r)) >> 63) as u32;
    (r, (n << 31) | (z << 30) | (cf << 29) | (v << 28))
}

#[inline(always)]
pub(super) fn add_with_carry32(a: u32, b: u32, c: u32) -> (u64, u32) {
    let (r1, c1) = a.overflowing_add(b);
    let (r, c2) = r1.overflowing_add(c);
    let n = r >> 31;
    let z = (r == 0) as u32;
    let cf = (c1 | c2) as u32;
    let v = ((a ^ r) & (b ^ r)) >> 31;
    (r as u64, (n << 31) | (z << 30) | (cf << 29) | (v << 28))
}

#[inline(always)]
pub(super) fn logic_flags(r: u64, sf: bool) -> u32 {
    let n = if sf { (r >> 63) as u32 } else { ((r >> 31) & 1) as u32 };
    let z = if sf { (r == 0) as u32 } else { (r as u32 == 0) as u32 };
    (n << 31) | (z << 30)
}

#[inline(always)]
pub(super) fn shift_reg(v: u64, ty: u32, amt: u32, sf: bool) -> u64 {
    if sf {
        match ty {
            0 => v << amt,
            1 => v >> amt,
            2 => ((v as i64) >> amt) as u64,
            _ => v.rotate_right(amt),
        }
    } else {
        let w = v as u32;
        (match ty {
            0 => w << amt,
            1 => w >> amt,
            2 => ((w as i32) >> amt) as u32,
            _ => w.rotate_right(amt),
        }) as u64
    }
}

#[inline(always)]
pub(super) fn extend_reg(v: u64, option: u32, shift: u32) -> u64 {
    let e = match option {
        0 => v & 0xff,
        1 => v & 0xffff,
        2 => v & 0xffff_ffff,
        3 => v,
        4 => sext(v & 0xff, 8),
        5 => sext(v & 0xffff, 16),
        6 => sext(v & 0xffff_ffff, 32),
        _ => v,
    };
    e << shift
}

impl Arm64Machine {
    #[inline(always)]
    pub(crate) fn xr(&self, n: u32) -> u64 {
        self.x[(n + (n == 31) as u32) as usize]
    }

    #[inline(always)]
    pub(crate) fn xsp(&self, n: u32) -> u64 {
        self.x[n as usize]
    }

    #[inline(always)]
    pub(crate) fn wx(&mut self, n: u32, v: u64) {
        if n != 31 {
            self.x[n as usize] = v;
        }
    }

    #[inline(always)]
    fn wsp(&mut self, n: u32, v: u64) {
        self.x[n as usize] = v;
    }

    #[inline(always)]
    pub(crate) fn cond(&self, c: u32) -> bool {
        let f = self.nzcv;
        let n = (f >> 31) & 1 != 0;
        let z = (f >> 30) & 1 != 0;
        let cf = (f >> 29) & 1 != 0;
        let v = (f >> 28) & 1 != 0;
        let r = match c >> 1 {
            0 => z,
            1 => cf,
            2 => n,
            3 => v,
            4 => cf && !z,
            5 => n == v,
            6 => n == v && !z,
            _ => true,
        };
        if (c & 1) != 0 && c != 0xf { !r } else { r }
    }

    #[inline(always)]
    pub(crate) fn check_fp(&self) -> R<()> {
        let fpen = (self.cpacr >> 20) & 3;
        if fpen == 3 || (fpen == 1 && self.el == 1) {
            Ok(())
        } else {
            Err(Exc::with_ec(EC_FP_ACCESS, 0))
        }
    }

    /// Execute one A64 instruction at `pc`; on success `self.pc` points at the next instruction.
    #[inline(always)]
    pub(crate) fn exec(&mut self, inst: u32, pc: u64) -> R<()> {
        match (inst >> 25) & 0xf {
            0b1000 | 0b1001 => {
                self.dp_imm(inst, pc)?;
                self.pc = pc.wrapping_add(4);
                Ok(())
            }
            0b1010 | 0b1011 => self.branch_sys(inst, pc),
            0b0100 | 0b0110 | 0b1100 | 0b1110 => {
                self.ldst(inst, pc)?;
                self.pc = pc.wrapping_add(4);
                Ok(())
            }
            0b0101 | 0b1101 => {
                self.dp_reg(inst)?;
                self.pc = pc.wrapping_add(4);
                Ok(())
            }
            0b0111 | 0b1111 => {
                self.check_fp()?;
                self.simd_fp(inst)?;
                self.pc = pc.wrapping_add(4);
                Ok(())
            }
            _ => Err(Exc::undef()),
        }
    }

    // ------------------------------------------------------------------------------------------
    // Data processing — immediate
    // ------------------------------------------------------------------------------------------

    fn dp_imm(&mut self, inst: u32, pc: u64) -> R<()> {
        let sf = (inst >> 31) != 0;
        let rd = inst & 31;
        let rn = (inst >> 5) & 31;
        match (inst >> 23) & 7 {
            0 | 1 => {
                let immlo = ((inst >> 29) & 3) as u64;
                let immhi = ((inst >> 5) & 0x7ffff) as u64;
                let imm = sext((immhi << 2) | immlo, 21);
                let v = if (inst >> 31) != 0 {
                    (pc & !0xfff).wrapping_add(imm << 12)
                } else {
                    pc.wrapping_add(imm)
                };
                self.wx(rd, v);
            }
            2 => {
                let mut imm = ((inst >> 10) & 0xfff) as u64;
                if (inst >> 22) & 1 != 0 {
                    imm <<= 12;
                }
                let sub = (inst >> 30) & 1 != 0;
                let s = (inst >> 29) & 1 != 0;
                let a = self.xsp(rn);
                let (r, flags) = if sf {
                    if sub { add_with_carry64(a, !imm, 1) } else { add_with_carry64(a, imm, 0) }
                } else if sub {
                    add_with_carry32(a as u32, !(imm as u32), 1)
                } else {
                    add_with_carry32(a as u32, imm as u32, 0)
                };
                if s {
                    self.nzcv = flags;
                    self.wx(rd, r);
                } else {
                    self.wsp(rd, r);
                }
            }
            4 => {
                let n = (inst >> 22) & 1;
                let immr = (inst >> 16) & 0x3f;
                let imms = (inst >> 10) & 0x3f;
                let imm = decode_logical_imm(n, imms, immr, sf).ok_or_else(Exc::undef)?;
                let a = self.xr(rn);
                let r = match (inst >> 29) & 3 {
                    0 | 3 => a & imm,
                    1 => a | imm,
                    _ => a ^ imm,
                };
                let r = if sf { r } else { r & 0xffff_ffff };
                if (inst >> 29) & 3 == 3 {
                    self.nzcv = logic_flags(r, sf);
                    self.wx(rd, r);
                } else {
                    self.wsp(rd, r);
                }
            }
            5 => {
                let hw = (inst >> 21) & 3;
                if !sf && hw > 1 {
                    return Err(Exc::undef());
                }
                let imm = ((inst >> 5) & 0xffff) as u64;
                let sh = hw * 16;
                let r = match (inst >> 29) & 3 {
                    0 => !(imm << sh),
                    2 => imm << sh,
                    3 => (self.xr(rd) & !(0xffffu64 << sh)) | (imm << sh),
                    _ => return Err(Exc::undef()),
                };
                self.wx(rd, if sf { r } else { r & 0xffff_ffff });
            }
            6 => {
                let opc = (inst >> 29) & 3;
                let n = (inst >> 22) & 1;
                let immr = (inst >> 16) & 0x3f;
                let imms = (inst >> 10) & 0x3f;
                let d: u32 = if sf { 64 } else { 32 };
                if (sf && n == 0) || (!sf && (n != 0 || immr >= 32 || imms >= 32)) || opc == 3 {
                    return Err(Exc::undef());
                }
                let src = self.xr(rn);
                let r = match opc {
                    0 => {
                        // SBFM
                        if imms >= immr {
                            sext(src >> immr, imms - immr + 1)
                        } else {
                            sext(src & mask(imms + 1), imms + 1) << (d - immr)
                        }
                    }
                    1 => {
                        // BFM
                        let dst = self.xr(rd);
                        if imms >= immr {
                            let w = imms - immr + 1;
                            (dst & !mask(w)) | ((src >> immr) & mask(w))
                        } else {
                            let w = imms + 1;
                            let lsb = d - immr;
                            (dst & !(mask(w) << lsb)) | ((src & mask(w)) << lsb)
                        }
                    }
                    _ => {
                        // UBFM
                        if imms >= immr {
                            (src >> immr) & mask(imms - immr + 1)
                        } else {
                            (src & mask(imms + 1)) << (d - immr)
                        }
                    }
                };
                self.wx(rd, if sf { r } else { r & 0xffff_ffff });
            }
            7 => {
                // EXTR
                let rm = (inst >> 16) & 31;
                let lsb = (inst >> 10) & 0x3f;
                let n = (inst >> 22) & 1;
                if (inst >> 29) & 3 != 0 || (inst >> 21) & 1 != 0 || (sf as u32) != n || (!sf && lsb >= 32) {
                    return Err(Exc::undef());
                }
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
            _ => return Err(Exc::undef()),
        }
        Ok(())
    }

    // ------------------------------------------------------------------------------------------
    // Branches, exception generation, system
    // ------------------------------------------------------------------------------------------

    fn branch_sys(&mut self, inst: u32, pc: u64) -> R<()> {
        // B / BL
        if (inst >> 26) & 0x1f == 0b00101 {
            let off = sext(((inst & 0x03ff_ffff) as u64) << 2, 28);
            if (inst >> 31) != 0 {
                self.x[30] = pc.wrapping_add(4);
            }
            self.pc = pc.wrapping_add(off);
            return Ok(());
        }
        match (inst >> 25) & 0x3f {
            0b011010 => {
                // CBZ / CBNZ
                let sf = (inst >> 31) != 0;
                let rt = inst & 31;
                let v = if sf { self.xr(rt) } else { self.xr(rt) & 0xffff_ffff };
                let nz = (inst >> 24) & 1 != 0;
                if (v != 0) == nz {
                    let off = sext((((inst >> 5) & 0x7ffff) as u64) << 2, 21);
                    self.pc = pc.wrapping_add(off);
                } else {
                    self.pc = pc.wrapping_add(4);
                }
                return Ok(());
            }
            0b011011 => {
                // TBZ / TBNZ
                let bit = ((inst >> 31) << 5) | ((inst >> 19) & 0x1f);
                let rt = inst & 31;
                let set = (self.xr(rt) >> bit) & 1 != 0;
                let nz = (inst >> 24) & 1 != 0;
                if set == nz {
                    let off = sext((((inst >> 5) & 0x3fff) as u64) << 2, 16);
                    self.pc = pc.wrapping_add(off);
                } else {
                    self.pc = pc.wrapping_add(4);
                }
                return Ok(());
            }
            _ => {}
        }
        let top8 = inst >> 24;
        if top8 == 0x54 {
            // B.cond
            if self.cond(inst & 0xf) {
                let off = sext((((inst >> 5) & 0x7ffff) as u64) << 2, 21);
                self.pc = pc.wrapping_add(off);
            } else {
                self.pc = pc.wrapping_add(4);
            }
            return Ok(());
        }
        if top8 == 0xd4 {
            return self.exception_gen(inst, pc);
        }
        if (inst >> 22) == 0x354 {
            self.system(inst, pc)?;
            self.pc = pc.wrapping_add(4);
            return Ok(());
        }
        if (inst >> 25) == 0x6b {
            // Unconditional branch (register)
            let opc = (inst >> 21) & 0xf;
            let op2 = (inst >> 16) & 0x1f;
            let op3 = (inst >> 10) & 0x3f;
            let rn = (inst >> 5) & 31;
            let op4 = inst & 31;
            if op2 != 0x1f || op3 != 0 || op4 != 0 {
                return Err(Exc::undef());
            }
            match opc {
                0 => {
                    self.pc = self.xr(rn);
                }
                1 => {
                    let t = self.xr(rn);
                    self.x[30] = pc.wrapping_add(4);
                    self.pc = t;
                }
                2 => {
                    self.pc = self.xr(rn);
                }
                4 if rn == 31 => {
                    self.exception_return()?;
                }
                _ => return Err(Exc::undef()),
            }
            return Ok(());
        }
        Err(Exc::undef())
    }

    fn exception_gen(&mut self, inst: u32, pc: u64) -> R<()> {
        let opc = (inst >> 21) & 7;
        let imm16 = (inst >> 5) & 0xffff;
        let ll = inst & 3;
        match (opc, ll) {
            (0, 1) => Err(Exc::next(EC_SVC64, imm16)),
            (0, 2) | (0, 3) => {
                // HVC / SMC: PSCI conduit (no EL2/EL3 is implemented, the machine answers directly)
                if self.el == 0 {
                    return Err(Exc::undef());
                }
                self.psci_call();
                self.pc = pc.wrapping_add(4);
                Ok(())
            }
            (1, 0) => Err(Exc::with_ec(EC_BRK64, imm16)),
            (2, 0) => {
                // HLT: semihosting-free halt => treat as debug halt (exit code = imm16)
                self.halted = Some(imm16 as i32);
                self.need_stop_check = true;
                self.pc = pc.wrapping_add(4);
                Ok(())
            }
            _ => Err(Exc::undef()),
        }
    }

    fn sys_trap(&self, inst: u32) -> Exc {
        let l = (inst >> 21) & 1;
        let op0 = (inst >> 19) & 3;
        let op1 = (inst >> 16) & 7;
        let crn = (inst >> 12) & 0xf;
        let crm = (inst >> 8) & 0xf;
        let op2 = (inst >> 5) & 7;
        let rt = inst & 31;
        let iss = (op0 << 20) | (op2 << 17) | (op1 << 14) | (crn << 10) | (rt << 5) | (crm << 1) | l;
        Exc::with_ec(EC_SYS64, iss)
    }

    fn system(&mut self, inst: u32, _pc: u64) -> R<()> {
        let l = (inst >> 21) & 1;
        let op0 = (inst >> 19) & 3;
        let op1 = (inst >> 16) & 7;
        let crn = (inst >> 12) & 0xf;
        let crm = (inst >> 8) & 0xf;
        let op2 = (inst >> 5) & 7;
        let rt = inst & 31;
        match op0 {
            0 => {
                if l != 0 {
                    return Err(Exc::undef());
                }
                match crn {
                    2 => {
                        // Hints
                        if rt != 31 {
                            return Err(Exc::undef());
                        }
                        let hint = (crm << 3) | op2;
                        if hint == 3 {
                            // WFI
                            if self.el == 0 && (self.sctlr >> 16) & 1 == 0 {
                                return Err(Exc::with_ec(EC_WFX, 1 << 24));
                            }
                            self.wfi_insn();
                        }
                        // NOP, YIELD, WFE (no events: behaves as NOP), SEV, SEVL, PAC/BTI hints: NOP
                        Ok(())
                    }
                    3 => {
                        // CLREX / DSB / DMB / ISB / SB
                        if op2 == 2 {
                            self.excl_addr = u64::MAX;
                        }
                        Ok(())
                    }
                    4 => {
                        // MSR (immediate) to PSTATE fields
                        match (op1, op2) {
                            (0, 5) => {
                                if self.el == 0 {
                                    return Err(Exc::undef());
                                }
                                self.set_spsel(crm & 1 != 0);
                                Ok(())
                            }
                            (3, 6) | (3, 7) => {
                                if self.el == 0 && (self.sctlr >> 9) & 1 == 0 {
                                    return Err(self.sys_trap(inst));
                                }
                                if op2 == 6 {
                                    self.daif |= crm << 6;
                                } else {
                                    self.daif &= !(crm << 6);
                                }
                                self.irq_check_needed = true;
                                Ok(())
                            }
                            // PAN / UAO / SSBS / DIT / TCO: not implemented -> ignore writes at EL1
                            (0, 3) | (0, 4) | (3, 1) | (3, 2) | (3, 4) if self.el == 1 => Ok(()),
                            _ => Err(Exc::undef()),
                        }
                    }
                    _ => Err(Exc::undef()),
                }
            }
            1 => {
                if l != 0 {
                    return Err(Exc::undef());
                }
                self.sys_op(inst, op1, crn, crm, op2, rt)
            }
            _ => {
                let key = (inst >> 5) & 0xffff;
                if l != 0 {
                    let v = self.mrs(key, inst)?;
                    self.wx(rt, v);
                } else {
                    let v = self.xr(rt);
                    self.msr(key, v, inst)?;
                }
                Ok(())
            }
        }
    }

    fn sys_op(&mut self, inst: u32, op1: u32, crn: u32, crm: u32, op2: u32, rt: u32) -> R<()> {
        let xt = self.xr(rt);
        match crn {
            7 => {
                if op1 == 3 && crm == 4 && op2 == 1 {
                    // DC ZVA
                    if self.el == 0 && (self.sctlr >> 14) & 1 == 0 {
                        return Err(self.sys_trap(inst));
                    }
                    let base = xt & !63;
                    let el = self.el;
                    self.probe_write(base, 64, el)?;
                    for i in 0..8u64 {
                        self.vwrite(base + i * 8, 8, 0, el)?;
                    }
                    return Ok(());
                }
                if op1 == 0 && crm == 8 {
                    // AT S1E1R / S1E1W / S1E0R / S1E0W
                    if self.el == 0 {
                        return Err(Exc::undef());
                    }
                    let write = op2 & 1 != 0;
                    let el = if op2 >= 2 { 0 } else { 1 };
                    self.address_translate(xt, write, el);
                    return Ok(());
                }
                // IC / DC maintenance: caches are coherent (CTR_EL0.DIC = IDC = 1)
                if self.el == 0 && op1 != 3 {
                    return Err(Exc::undef());
                }
                if self.el == 0 && (self.sctlr >> 26) & 1 == 0 {
                    return Err(self.sys_trap(inst));
                }
                Ok(())
            }
            8 => {
                if self.el == 0 || op1 != 0 {
                    return Err(Exc::undef());
                }
                match op2 {
                    1 | 3 | 5 | 7 => {
                        let va = sext((xt & 0x0000_0fff_ffff_ffff) << 12, 56);
                        self.flush_tlb_va(va);
                    }
                    _ => self.flush_tlb(),
                }
                Ok(())
            }
            _ => {
                if self.el == 0 {
                    return Err(Exc::undef());
                }
                Ok(())
            }
        }
    }

    // ------------------------------------------------------------------------------------------
    // System registers
    // ------------------------------------------------------------------------------------------

    fn mrs(&mut self, key: u32, inst: u32) -> R<u64> {
        if self.el == 0 && !self.el0_sysreg_ok(key, false) {
            return Err(self.sys_trap(inst));
        }
        Ok(match key {
            k if k == sr(3, 0, 0, 0, 0) => 0x000f_c010,      // MIDR_EL1: implementer 0 (software)
            k if k == sr(3, 0, 0, 0, 5) => 0x8000_0000,      // MPIDR_EL1
            k if k == sr(3, 0, 0, 0, 6) => 0,                // REVIDR
            k if k == sr(3, 0, 0, 4, 0) => (1u64 << 60) | (1u64 << 56) | 0x11, // PFR0: EL0/EL1 A64, FP+SIMD, CSV2, CSV3
            k if k == sr(3, 0, 0, 5, 0) => 0x6,              // DFR0: Debugv8, no PMU
            k if k == sr(3, 0, 0, 6, 0) => 0x0021_0000,      // ISAR0: Atomic(LSE)=2, CRC32=1
            k if k == sr(3, 0, 0, 7, 0) => 0x0f00_0002,      // MMFR0: 40-bit PA, 4K granule only
            k if (k >> 7) == (sr(3, 0, 0, 0, 0) >> 7) => 0,  // remaining ID space: RAZ
            k if k == sr(3, 1, 0, 0, 0) => 0,                // CCSIDR
            k if k == sr(3, 1, 0, 0, 1) => 0,                // CLIDR: no caches described
            k if k == sr(3, 1, 0, 0, 7) => 0,                // AIDR
            k if k == sr(3, 2, 0, 0, 0) => self.csselr,
            k if k == sr(3, 3, 0, 0, 1) => 0x3444_c004,      // CTR_EL0: DIC, IDC, 64B lines
            k if k == sr(3, 3, 0, 0, 7) => 4,                // DCZID_EL0: 64-byte DC ZVA
            k if k == sr(3, 0, 1, 0, 0) => self.sctlr,
            k if k == sr(3, 0, 1, 0, 1) => self.actlr,
            k if k == sr(3, 0, 1, 0, 2) => self.cpacr,
            k if k == sr(3, 0, 2, 0, 0) => self.ttbr0,
            k if k == sr(3, 0, 2, 0, 1) => self.ttbr1,
            k if k == sr(3, 0, 2, 0, 2) => self.tcr,
            k if k == sr(3, 0, 4, 0, 0) => self.spsr,
            k if k == sr(3, 0, 4, 0, 1) => self.elr,
            k if k == sr(3, 0, 4, 1, 0) => self.read_sp_el0(),
            k if k == sr(3, 0, 4, 2, 0) => self.spsel as u64,
            k if k == sr(3, 0, 4, 2, 2) => (self.el as u64) << 2,
            k if k == sr(3, 3, 4, 2, 0) => self.nzcv as u64,
            k if k == sr(3, 3, 4, 2, 1) => self.daif as u64,
            k if k == sr(3, 3, 4, 4, 0) => self.fpcr as u64,
            k if k == sr(3, 3, 4, 4, 1) => self.fpsr as u64,
            k if k == sr(3, 0, 5, 1, 0) => self.afsr0,
            k if k == sr(3, 0, 5, 1, 1) => self.afsr1,
            k if k == sr(3, 0, 5, 2, 0) => self.esr,
            k if k == sr(3, 0, 6, 0, 0) => self.far,
            k if k == sr(3, 0, 7, 4, 0) => self.par,
            k if k == sr(3, 0, 10, 2, 0) => self.mair,
            k if k == sr(3, 0, 10, 3, 0) => self.amair,
            k if k == sr(3, 0, 12, 0, 0) => self.vbar,
            k if k == sr(3, 0, 12, 1, 0) => {
                // ISR_EL1
                self.sync_timer_lines();
                if self.gic.irq_signal() { 1 << 7 } else { 0 }
            }
            k if k == sr(3, 0, 13, 0, 1) => self.contextidr,
            k if k == sr(3, 0, 13, 0, 4) => self.tpidr_el1,
            k if k == sr(3, 3, 13, 0, 2) => self.tpidr_el0,
            k if k == sr(3, 3, 13, 0, 3) => self.tpidrro_el0,
            k if k == sr(3, 0, 14, 1, 0) => self.cntkctl,
            k if k == sr(3, 3, 14, 0, 0) => CNTFRQ,
            k if k == sr(3, 3, 14, 0, 1) || k == sr(3, 3, 14, 0, 2) => self.cnt,
            k if k == sr(3, 3, 14, 2, 0) => (self.cntp_cval.wrapping_sub(self.cnt)) as u32 as u64,
            k if k == sr(3, 3, 14, 2, 1) => self.timer_ctl(self.cntp_ctl, self.cntp_cval),
            k if k == sr(3, 3, 14, 2, 2) => self.cntp_cval,
            k if k == sr(3, 3, 14, 3, 0) => (self.cntv_cval.wrapping_sub(self.cnt)) as u32 as u64,
            k if k == sr(3, 3, 14, 3, 1) => self.timer_ctl(self.cntv_ctl, self.cntv_cval),
            k if k == sr(3, 3, 14, 3, 2) => self.cntv_cval,
            k if k == sr(2, 0, 0, 2, 2) => self.mdscr,
            k if k == sr(2, 0, 1, 1, 4) => self.oslsr,
            k if k == sr(2, 0, 1, 3, 4) => 0, // OSDLR_EL1
            _ => {
                self.trace_sysreg(key, false);
                0
            }
        })
    }

    #[inline]
    fn timer_ctl(&self, ctl: u64, cval: u64) -> u64 {
        let istatus = ((ctl & 1) != 0 && self.cnt >= cval) as u64;
        (ctl & 3) | (istatus << 2)
    }

    fn msr(&mut self, key: u32, v: u64, inst: u32) -> R<()> {
        if self.el == 0 && !self.el0_sysreg_ok(key, true) {
            return Err(self.sys_trap(inst));
        }
        match key {
            k if k == sr(3, 0, 1, 0, 0) => {
                if (self.sctlr ^ v) & ((1 << 0) | (1 << 19)) != 0 {
                    self.flush_tlb();
                }
                self.sctlr = v;
            }
            k if k == sr(3, 0, 1, 0, 1) => self.actlr = v,
            k if k == sr(3, 0, 1, 0, 2) => self.cpacr = v,
            k if k == sr(3, 0, 2, 0, 0) => {
                if self.ttbr0 != v {
                    self.ttbr0 = v;
                    self.flush_tlb();
                }
            }
            k if k == sr(3, 0, 2, 0, 1) => {
                if self.ttbr1 != v {
                    self.ttbr1 = v;
                    self.flush_tlb();
                }
            }
            k if k == sr(3, 0, 2, 0, 2) => {
                if self.tcr != v {
                    self.tcr = v;
                    self.flush_tlb();
                }
            }
            k if k == sr(3, 0, 4, 0, 0) => self.spsr = v,
            k if k == sr(3, 0, 4, 0, 1) => self.elr = v,
            k if k == sr(3, 0, 4, 1, 0) => self.write_sp_el0(v),
            k if k == sr(3, 0, 4, 2, 0) => self.set_spsel(v & 1 != 0),
            k if k == sr(3, 3, 4, 2, 0) => self.nzcv = (v as u32) & 0xf000_0000,
            k if k == sr(3, 3, 4, 2, 1) => {
                self.daif = (v as u32) & 0x3c0;
                self.irq_check_needed = true;
            }
            k if k == sr(3, 3, 4, 4, 0) => self.fpcr = (v as u32) & 0x07ff_9f00,
            k if k == sr(3, 3, 4, 4, 1) => self.fpsr = (v as u32) & 0xf800_009f,
            k if k == sr(3, 0, 5, 1, 0) => self.afsr0 = v,
            k if k == sr(3, 0, 5, 1, 1) => self.afsr1 = v,
            k if k == sr(3, 0, 5, 2, 0) => self.esr = v,
            k if k == sr(3, 0, 6, 0, 0) => self.far = v,
            k if k == sr(3, 0, 7, 4, 0) => self.par = v,
            k if k == sr(3, 0, 10, 2, 0) => self.mair = v,
            k if k == sr(3, 0, 10, 3, 0) => self.amair = v,
            k if k == sr(3, 0, 12, 0, 0) => self.vbar = v & !0x7ff,
            k if k == sr(3, 0, 13, 0, 1) => self.contextidr = v,
            k if k == sr(3, 0, 13, 0, 4) => self.tpidr_el1 = v,
            k if k == sr(3, 3, 13, 0, 2) => self.tpidr_el0 = v,
            k if k == sr(3, 3, 13, 0, 3) => self.tpidrro_el0 = v,
            k if k == sr(3, 2, 0, 0, 0) => self.csselr = v,
            k if k == sr(3, 0, 14, 1, 0) => self.cntkctl = v,
            k if k == sr(3, 3, 14, 2, 0) => {
                self.cntp_cval = self.cnt.wrapping_add(sext(v & 0xffff_ffff, 32));
                self.timer_changed();
            }
            k if k == sr(3, 3, 14, 2, 1) => {
                self.cntp_ctl = v & 3;
                self.timer_changed();
            }
            k if k == sr(3, 3, 14, 2, 2) => {
                self.cntp_cval = v;
                self.timer_changed();
            }
            k if k == sr(3, 3, 14, 3, 0) => {
                self.cntv_cval = self.cnt.wrapping_add(sext(v & 0xffff_ffff, 32));
                self.timer_changed();
            }
            k if k == sr(3, 3, 14, 3, 1) => {
                self.cntv_ctl = v & 3;
                self.timer_changed();
            }
            k if k == sr(3, 3, 14, 3, 2) => {
                self.cntv_cval = v;
                self.timer_changed();
            }
            k if k == sr(2, 0, 0, 2, 2) => self.mdscr = v,
            k if k == sr(2, 0, 1, 0, 4) => self.oslsr = (self.oslsr & !2) | ((v & 1) << 1),
            k if k == sr(2, 0, 1, 3, 4) => {} // OSDLR_EL1: double lock not implemented (WI)
            _ => self.trace_sysreg(key, true),
        }
        Ok(())
    }

    #[inline]
    fn timer_changed(&mut self) {
        self.sync_timer_lines();
        self.irq_check_needed = true;
    }

    #[cfg_attr(target_arch = "wasm32", allow(unused_variables))]
    fn trace_sysreg(&self, key: u32, write: bool) {
        if self.trace_undef {
            #[cfg(not(target_arch = "wasm32"))]
            eprintln!(
                "[arm64] unhandled {} S{}_{}_C{}_C{}_{} pc={:016x}",
                if write { "MSR" } else { "MRS" },
                (key >> 14) & 3,
                (key >> 11) & 7,
                (key >> 7) & 15,
                (key >> 3) & 15,
                key & 7,
                self.pc
            );
        }
    }

    fn el0_sysreg_ok(&self, key: u32, write: bool) -> bool {
        let k = self.cntkctl;
        match key {
            x if x == sr(3, 3, 4, 2, 0) => true,                                  // NZCV
            x if x == sr(3, 3, 4, 2, 1) => (self.sctlr >> 9) & 1 != 0,            // DAIF (UMA)
            x if x == sr(3, 3, 4, 4, 0) || x == sr(3, 3, 4, 4, 1) => self.check_fp().is_ok(),
            x if x == sr(3, 3, 13, 0, 2) => true,                                 // TPIDR_EL0
            x if x == sr(3, 3, 13, 0, 3) => !write,                               // TPIDRRO_EL0
            x if x == sr(3, 3, 0, 0, 1) => !write && (self.sctlr >> 15) & 1 != 0, // CTR_EL0 (UCT)
            x if x == sr(3, 3, 0, 0, 7) => !write,                                // DCZID_EL0
            x if x == sr(3, 3, 14, 0, 0) => !write && (k & 3) != 0,               // CNTFRQ
            x if x == sr(3, 3, 14, 0, 1) => !write && (k & 1) != 0,               // CNTPCT
            x if x == sr(3, 3, 14, 0, 2) => !write && (k & 2) != 0,               // CNTVCT
            x if (x >> 3) == (sr(3, 3, 14, 2, 0) >> 3) => (k >> 9) & 1 != 0,     // CNTP_*
            x if (x >> 3) == (sr(3, 3, 14, 3, 0) >> 3) => (k >> 8) & 1 != 0,     // CNTV_*
            _ => false,
        }
    }

    // ------------------------------------------------------------------------------------------
    // Data processing — register
    // ------------------------------------------------------------------------------------------

    fn dp_reg(&mut self, inst: u32) -> R<()> {
        let sf = (inst >> 31) != 0;
        let rd = inst & 31;
        let rn = (inst >> 5) & 31;
        let rm = (inst >> 16) & 31;
        if (inst >> 28) & 1 == 0 {
            if (inst >> 24) & 1 == 0 {
                // Logical (shifted register)
                let shift = (inst >> 22) & 3;
                let amt = (inst >> 10) & 0x3f;
                if !sf && amt >= 32 {
                    return Err(Exc::undef());
                }
                let mut b = shift_reg(self.xr(rm), shift, amt, sf);
                if (inst >> 21) & 1 != 0 {
                    b = !b;
                }
                let a = self.xr(rn);
                let opc = (inst >> 29) & 3;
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
                return Ok(());
            }
            let sub = (inst >> 30) & 1 != 0;
            let s = (inst >> 29) & 1 != 0;
            if (inst >> 21) & 1 == 0 {
                // Add/sub (shifted register)
                let shift = (inst >> 22) & 3;
                let amt = (inst >> 10) & 0x3f;
                if shift == 3 || (!sf && amt >= 32) {
                    return Err(Exc::undef());
                }
                let a = self.xr(rn);
                let b = shift_reg(self.xr(rm), shift, amt, sf);
                let (r, f) = addsub(a, b, sub, sf);
                if s {
                    self.nzcv = f;
                }
                self.wx(rd, r);
            } else {
                // Add/sub (extended register)
                let option = (inst >> 13) & 7;
                let imm3 = (inst >> 10) & 7;
                if imm3 > 4 || (inst >> 22) & 3 != 0 {
                    return Err(Exc::undef());
                }
                let a = self.xsp(rn);
                let b = extend_reg(self.xr(rm), option, imm3);
                let (r, f) = addsub(a, b, sub, sf);
                if s {
                    self.nzcv = f;
                    self.wx(rd, r);
                } else {
                    self.wsp(rd, r);
                }
            }
            return Ok(());
        }
        let op2 = (inst >> 21) & 0xf;
        match op2 {
            0b0000 => {
                // ADC / ADCS / SBC / SBCS
                if (inst >> 10) & 0x3f != 0 {
                    return Err(Exc::undef());
                }
                let c = ((self.nzcv >> 29) & 1) as u64;
                let a = self.xr(rn);
                let mut b = self.xr(rm);
                if (inst >> 30) & 1 != 0 {
                    b = !b;
                }
                let (r, f) = if sf { add_with_carry64(a, b, c) } else { add_with_carry32(a as u32, b as u32, c as u32) };
                if (inst >> 29) & 1 != 0 {
                    self.nzcv = f;
                }
                self.wx(rd, r);
            }
            0b0010 => {
                // CCMN / CCMP (register / immediate)
                if (inst >> 29) & 1 == 0 || (inst >> 10) & 1 != 0 || (inst >> 4) & 1 != 0 {
                    return Err(Exc::undef());
                }
                let cond = (inst >> 12) & 0xf;
                if self.cond(cond) {
                    let a = self.xr(rn);
                    let b = if (inst >> 11) & 1 != 0 { rm as u64 } else { self.xr(rm) };
                    let sub = (inst >> 30) & 1 != 0;
                    let (_, f) = addsub(a, b, sub, sf);
                    self.nzcv = f;
                } else {
                    self.nzcv = (inst & 0xf) << 28;
                }
            }
            0b0100 => {
                // CSEL / CSINC / CSINV / CSNEG
                if (inst >> 29) & 1 != 0 || (inst >> 11) & 1 != 0 {
                    return Err(Exc::undef());
                }
                let cond = (inst >> 12) & 0xf;
                let r = if self.cond(cond) {
                    self.xr(rn)
                } else {
                    let b = self.xr(rm);
                    match (((inst >> 30) & 1) << 1) | ((inst >> 10) & 1) {
                        0 => b,
                        1 => b.wrapping_add(1),
                        2 => !b,
                        _ => b.wrapping_neg(),
                    }
                };
                self.wx(rd, if sf { r } else { r & 0xffff_ffff });
            }
            0b0110 => {
                if (inst >> 29) & 1 != 0 {
                    return Err(Exc::undef());
                }
                let opcode = (inst >> 10) & 0x3f;
                if (inst >> 30) & 1 == 0 {
                    self.dp_2src(sf, opcode, rd, rn, rm)?;
                } else {
                    if rm != 0 {
                        return Err(Exc::undef());
                    }
                    self.dp_1src(sf, opcode, rd, rn)?;
                }
            }
            _ if op2 & 0b1000 != 0 => self.dp_3src(inst, sf, rd, rn, rm)?,
            _ => return Err(Exc::undef()),
        }
        Ok(())
    }

    pub(super) fn dp_2src(&mut self, sf: bool, opcode: u32, rd: u32, rn: u32, rm: u32) -> R<()> {
        let a = self.xr(rn);
        let b = self.xr(rm);
        let r = match opcode {
            2 => {
                if sf {
                    if b == 0 { 0 } else { a / b }
                } else {
                    let (a, b) = (a as u32, b as u32);
                    (if b == 0 { 0 } else { a / b }) as u64
                }
            }
            3 => {
                if sf {
                    let (a, b) = (a as i64, b as i64);
                    if b == 0 { 0 } else { a.wrapping_div(b) as u64 }
                } else {
                    let (a, b) = (a as i32, b as i32);
                    (if b == 0 { 0 } else { a.wrapping_div(b) }) as u32 as u64
                }
            }
            8..=11 => {
                let amt = if sf { (b & 63) as u32 } else { (b & 31) as u32 };
                shift_reg(a, opcode - 8, amt, sf)
            }
            16..=23 => {
                // CRC32{B,H,W,X} / CRC32C{B,H,W,X}
                let sz = opcode & 3;
                if (sz == 3) != sf {
                    return Err(Exc::undef());
                }
                let table = if opcode & 4 != 0 { &CRC32C_TABLE } else { &CRC32_TABLE };
                let mut crc = a as u32;
                for i in 0..(1u32 << sz) {
                    let byte = (b >> (8 * i)) as u8;
                    crc = table[((crc ^ byte as u32) & 0xff) as usize] ^ (crc >> 8);
                }
                crc as u64
            }
            _ => return Err(Exc::undef()),
        };
        self.wx(rd, if sf { r } else { r & 0xffff_ffff });
        Ok(())
    }

    pub(super) fn dp_1src(&mut self, sf: bool, opcode: u32, rd: u32, rn: u32) -> R<()> {
        let a = self.xr(rn);
        let r = if sf {
            match opcode {
                0 => a.reverse_bits(),
                1 => {
                    ((a & 0x00ff_00ff_00ff_00ff) << 8) | ((a >> 8) & 0x00ff_00ff_00ff_00ff)
                }
                2 => {
                    let lo = (a as u32).swap_bytes() as u64;
                    let hi = ((a >> 32) as u32).swap_bytes() as u64;
                    (hi << 32) | lo
                }
                3 => a.swap_bytes(),
                4 => a.leading_zeros() as u64,
                5 => {
                    let x = (a ^ (a << 1)) | 1;
                    x.leading_zeros() as u64
                }
                _ => return Err(Exc::undef()),
            }
        } else {
            let w = a as u32;
            (match opcode {
                0 => w.reverse_bits(),
                1 => ((w & 0x00ff_00ff) << 8) | ((w >> 8) & 0x00ff_00ff),
                2 => w.swap_bytes(),
                4 => w.leading_zeros(),
                5 => ((w ^ (w << 1)) | 1).leading_zeros(),
                _ => return Err(Exc::undef()),
            }) as u64
        };
        self.wx(rd, r);
        Ok(())
    }

    pub(super) fn dp_3src(&mut self, inst: u32, sf: bool, rd: u32, rn: u32, rm: u32) -> R<()> {
        if (inst >> 29) & 3 != 0 {
            return Err(Exc::undef());
        }
        let op31 = (inst >> 21) & 7;
        let o0 = (inst >> 15) & 1 != 0;
        let ra = (inst >> 10) & 31;
        let a = self.xr(rn);
        let b = self.xr(rm);
        let c = self.xr(ra);
        let r = match (op31, sf) {
            (0, _) => {
                let p = a.wrapping_mul(b);
                let r = if o0 { c.wrapping_sub(p) } else { c.wrapping_add(p) };
                if sf { r } else { r & 0xffff_ffff }
            }
            (1, true) => {
                let p = ((a as i32 as i64).wrapping_mul(b as i32 as i64)) as u64;
                if o0 { c.wrapping_sub(p) } else { c.wrapping_add(p) }
            }
            (5, true) => {
                let p = (a as u32 as u64).wrapping_mul(b as u32 as u64);
                if o0 { c.wrapping_sub(p) } else { c.wrapping_add(p) }
            }
            (2, true) if !o0 => (((a as i64 as i128) * (b as i64 as i128)) >> 64) as u64,
            (6, true) if !o0 => (((a as u128) * (b as u128)) >> 64) as u64,
            _ => return Err(Exc::undef()),
        };
        self.wx(rd, r);
        Ok(())
    }

    // ------------------------------------------------------------------------------------------
    // Loads and stores
    // ------------------------------------------------------------------------------------------

    fn ldst(&mut self, inst: u32, pc: u64) -> R<()> {
        let v = (inst >> 26) & 1 != 0;
        let b2927 = (inst >> 27) & 7;
        match b2927 {
            0b001 => {
                if v {
                    self.check_fp()?;
                    return self.simd_ldst_struct(inst);
                }
                if (inst >> 24) & 7 == 0 {
                    return self.ldst_exclusive(inst);
                }
                Err(Exc::undef())
            }
            0b011 => {
                if (inst >> 24) & 1 != 0 {
                    return Err(Exc::undef());
                }
                // Load register (literal)
                let opc = inst >> 30;
                let rt = inst & 31;
                let addr = pc.wrapping_add(sext((((inst >> 5) & 0x7ffff) as u64) << 2, 21));
                let el = self.el;
                if v {
                    self.check_fp()?;
                    let size = match opc {
                        0 => 4,
                        1 => 8,
                        2 => 16,
                        _ => return Err(Exc::undef()),
                    };
                    let val = self.vread128(addr, size, el)?;
                    self.v[rt as usize] = val;
                } else {
                    match opc {
                        0 => {
                            let x = self.vread(addr, 4, el)?;
                            self.wx(rt, x);
                        }
                        1 => {
                            let x = self.vread(addr, 8, el)?;
                            self.wx(rt, x);
                        }
                        2 => {
                            let x = self.vread(addr, 4, el)?;
                            self.wx(rt, sext(x, 32));
                        }
                        _ => {} // PRFM literal
                    }
                }
                Ok(())
            }
            0b101 => self.ldst_pair(inst, v),
            0b111 => self.ldst_single(inst, v),
            _ => Err(Exc::undef()),
        }
    }

    /// Read `size` (1..16) bytes into a u128 (little endian).
    #[inline]
    pub(crate) fn vread128(&mut self, va: u64, size: usize, el: u8) -> R<u128> {
        if size <= 8 {
            Ok(self.vread(va, size, el)? as u128)
        } else {
            let lo = self.vread(va, 8, el)?;
            let hi = self.vread(va.wrapping_add(8), 8, el)?;
            Ok((lo as u128) | ((hi as u128) << 64))
        }
    }

    #[inline]
    pub(crate) fn vwrite128(&mut self, va: u64, size: usize, val: u128, el: u8) -> R<()> {
        if size <= 8 {
            self.vwrite(va, size, val as u64, el)
        } else {
            self.probe_write(va, 16, el)?;
            self.vwrite(va, 8, val as u64, el)?;
            self.vwrite(va.wrapping_add(8), 8, (val >> 64) as u64, el)
        }
    }

    fn ldst_pair(&mut self, inst: u32, v: bool) -> R<()> {
        let opc = inst >> 30;
        let ty = (inst >> 23) & 3;
        let load = (inst >> 22) & 1 != 0;
        let rt = inst & 31;
        let rn = (inst >> 5) & 31;
        let rt2 = (inst >> 10) & 31;
        let imm7 = sext(((inst >> 15) & 0x7f) as u64, 7);
        let (size, signed) = if v {
            if opc == 3 {
                return Err(Exc::undef());
            }
            (4usize << opc, false)
        } else {
            match opc {
                0 => (4usize, false),
                1 if load => (4, true),
                2 => (8, false),
                _ => return Err(Exc::undef()),
            }
        };
        if v {
            self.check_fp()?;
        }
        let off = imm7.wrapping_mul(size as u64);
        let base = self.xsp(rn);
        let addr = match ty {
            1 => base,                    // post-index
            0 | 2 | 3 => base.wrapping_add(off),
            _ => unreachable!(),
        };
        let el = self.el;
        if load {
            if v {
                let a = self.vread128(addr, size, el)?;
                let b = self.vread128(addr.wrapping_add(size as u64), size, el)?;
                self.v[rt as usize] = a;
                self.v[rt2 as usize] = b;
            } else {
                let a = self.vread(addr, size, el)?;
                let b = self.vread(addr.wrapping_add(size as u64), size, el)?;
                let (a, b) = if signed { (sext(a, 32), sext(b, 32)) } else { (a, b) };
                self.wx(rt, a);
                self.wx(rt2, b);
            }
        } else {
            self.probe_write(addr, size * 2, el)?;
            if v {
                let a = self.v[rt as usize];
                let b = self.v[rt2 as usize];
                self.vwrite128(addr, size, a, el)?;
                self.vwrite128(addr.wrapping_add(size as u64), size, b, el)?;
            } else {
                let a = self.xr(rt);
                let b = self.xr(rt2);
                self.vwrite(addr, size, a, el)?;
                self.vwrite(addr.wrapping_add(size as u64), size, b, el)?;
            }
        }
        match ty {
            1 => self.wsp(rn, base.wrapping_add(off)),
            3 => self.wsp(rn, addr),
            _ => {}
        }
        Ok(())
    }

    fn ldst_single(&mut self, inst: u32, v: bool) -> R<()> {
        let size = inst >> 30;
        let opc = (inst >> 22) & 3;
        let rt = inst & 31;
        let rn = (inst >> 5) & 31;
        let mut el = self.el;
        let base = self.xsp(rn);
        let (addr, wb): (u64, Option<u64>);
        // Access size + scale
        let (bytes, scale) = if v {
            if (opc & 2) != 0 {
                if size != 0 {
                    return Err(Exc::undef());
                }
                (16usize, 4u32)
            } else {
                (1usize << size, size)
            }
        } else {
            (1usize << size, size)
        };
        if (inst >> 24) & 1 != 0 {
            // Unsigned immediate offset
            let imm12 = ((inst >> 10) & 0xfff) as u64;
            addr = base.wrapping_add(imm12 << scale);
            wb = None;
        } else if (inst >> 21) & 1 == 0 {
            let imm9 = sext(((inst >> 12) & 0x1ff) as u64, 9);
            match (inst >> 10) & 3 {
                0 => {
                    addr = base.wrapping_add(imm9);
                    wb = None;
                }
                1 => {
                    addr = base;
                    wb = Some(base.wrapping_add(imm9));
                }
                2 => {
                    // Unprivileged LDTR/STTR
                    if v {
                        return Err(Exc::undef());
                    }
                    addr = base.wrapping_add(imm9);
                    wb = None;
                    el = 0;
                }
                _ => {
                    addr = base.wrapping_add(imm9);
                    wb = Some(addr);
                }
            }
        } else {
            match (inst >> 10) & 3 {
                2 => {
                    let rm = (inst >> 16) & 31;
                    let option = (inst >> 13) & 7;
                    if option & 2 == 0 {
                        return Err(Exc::undef());
                    }
                    let s = (inst >> 12) & 1 != 0;
                    let off = extend_reg(self.xr(rm), option, if s { scale } else { 0 });
                    addr = base.wrapping_add(off);
                    wb = None;
                }
                0 => {
                    if v {
                        return Err(Exc::undef());
                    }
                    return self.atomic_op(inst);
                }
                _ => return Err(Exc::undef()),
            }
        }
        if v {
            self.check_fp()?;
            if (opc & 1) != 0 {
                let val = self.vread128(addr, bytes, el)?;
                self.v[rt as usize] = val;
            } else {
                let val = self.v[rt as usize];
                self.vwrite128(addr, bytes, val, el)?;
            }
        } else {
            match opc {
                0 => {
                    let val = self.xr(rt);
                    self.vwrite(addr, bytes, val, el)?;
                }
                1 => {
                    let val = self.vread(addr, bytes, el)?;
                    self.wx(rt, val);
                }
                2 => {
                    if size == 3 {
                        // PRFM / PRFUM: no-op (never faults)
                        return Ok(());
                    }
                    let val = self.vread(addr, bytes, el)?;
                    self.wx(rt, sext(val, 8 * bytes as u32));
                }
                _ => {
                    if size >= 2 {
                        return Err(Exc::undef());
                    }
                    let val = self.vread(addr, bytes, el)?;
                    self.wx(rt, sext(val, 8 * bytes as u32) & 0xffff_ffff);
                }
            }
        }
        if let Some(w) = wb {
            self.wsp(rn, w);
        }
        Ok(())
    }

    /// Translate for an atomic/exclusive access, enforcing natural alignment.
    #[inline]
    fn atomic_pa(&mut self, va: u64, bytes: usize, acc: Acc) -> R<u64> {
        if (va & (bytes as u64 - 1)) != 0 {
            return Err(Exc::dabt(va, 0x21, acc == Acc::Write));
        }
        let el = self.el;
        self.translate(va, acc, el)
    }

    fn pread(&mut self, pa: u64, size: usize, va: u64) -> R<u64> {
        self.bus_read(pa, size).map_err(|_| Exc::dabt(va, 0x10, false))
    }

    fn pwrite(&mut self, pa: u64, size: usize, val: u64, va: u64) -> R<()> {
        self.bus_write(pa, size, val).map_err(|_| Exc::dabt(va, 0x10, true))
    }

    fn atomic_op(&mut self, inst: u32) -> R<()> {
        let size = inst >> 30;
        let bytes = 1usize << size;
        let rs = (inst >> 16) & 31;
        let o3 = (inst >> 15) & 1;
        let opc = (inst >> 12) & 7;
        let rn = (inst >> 5) & 31;
        let rt = inst & 31;
        if o3 == 1 && opc != 0 {
            return Err(Exc::undef());
        }
        let va = self.xsp(rn);
        let pa = self.atomic_pa(va, bytes, Acc::Write)?;
        let old = self.pread(pa, bytes, va)?;
        let m = mask(8 * bytes as u32);
        let src = self.xr(rs) & m;
        let bits = 8 * bytes as u32;
        let new = if o3 == 1 {
            src
        } else {
            match opc {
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
        self.pwrite(pa, bytes, new, va)?;
        self.wx(rt, old);
        self.excl_addr = u64::MAX;
        Ok(())
    }

    fn ldst_exclusive(&mut self, inst: u32) -> R<()> {
        let size = inst >> 30;
        let o2 = (inst >> 23) & 1;
        let l = (inst >> 22) & 1;
        let o1 = (inst >> 21) & 1;
        let rs = (inst >> 16) & 31;
        let rt2 = (inst >> 10) & 31;
        let rn = (inst >> 5) & 31;
        let rt = inst & 31;
        let va = self.xsp(rn);
        match (o2, o1) {
            (1, 1) => {
                // CAS{A}{L}{B,H,,}
                let bytes = 1usize << size;
                let pa = self.atomic_pa(va, bytes, Acc::Write)?;
                let m = mask(8 * bytes as u32);
                let cur = self.pread(pa, bytes, va)?;
                if cur == self.xr(rs) & m {
                    let nv = self.xr(rt) & m;
                    self.pwrite(pa, bytes, nv, va)?;
                }
                self.wx(rs, cur);
                self.excl_addr = u64::MAX;
                Ok(())
            }
            (0, 1) if size < 2 && rt2 == 31 => {
                // CASP{A}{L} (32/64-bit pairs)
                if rs & 1 != 0 || rt & 1 != 0 {
                    return Err(Exc::undef());
                }
                let bytes = 4usize << size;
                let pa = self.atomic_pa(va, bytes * 2, Acc::Write)?;
                let m = mask(8 * bytes as u32);
                let c0 = self.pread(pa, bytes, va)?;
                let c1 = self.pread(pa + bytes as u64, bytes, va)?;
                if c0 == self.xr(rs) & m && c1 == self.xr(rs + 1) & m {
                    let (n0, n1) = (self.xr(rt) & m, self.xr(rt + 1) & m);
                    self.pwrite(pa, bytes, n0, va)?;
                    self.pwrite(pa + bytes as u64, bytes, n1, va)?;
                }
                self.wx(rs, c0);
                self.wx(rs + 1, c1);
                self.excl_addr = u64::MAX;
                Ok(())
            }
            (1, 0) => {
                // LDAR / STLR / LDLAR / STLLR
                let bytes = 1usize << size;
                let el = self.el;
                if l != 0 {
                    let x = self.vread(va, bytes, el)?;
                    self.wx(rt, x);
                } else {
                    let x = self.xr(rt);
                    self.vwrite(va, bytes, x, el)?;
                }
                Ok(())
            }
            (0, o1) => {
                let pair = o1 == 1;
                if pair && size < 2 {
                    return Err(Exc::undef());
                }
                let bytes = 1usize << size;
                let total = if pair { bytes * 2 } else { bytes };
                if l != 0 {
                    let pa = self.atomic_pa(va, total, Acc::Read)?;
                    if pair {
                        let a = self.pread(pa, bytes, va)?;
                        let b = self.pread(pa + bytes as u64, bytes, va)?;
                        self.wx(rt, a);
                        self.wx(rt2, b);
                    } else {
                        let a = self.pread(pa, bytes, va)?;
                        self.wx(rt, a);
                    }
                    self.excl_addr = pa & !15;
                } else {
                    let pa = self.atomic_pa(va, total, Acc::Write)?;
                    let ok = self.excl_addr == (pa & !15);
                    if ok {
                        let a = self.xr(rt);
                        if pair {
                            let b = self.xr(rt2);
                            self.pwrite(pa, bytes, a, va)?;
                            self.pwrite(pa + bytes as u64, bytes, b, va)?;
                        } else {
                            self.pwrite(pa, bytes, a, va)?;
                        }
                    }
                    self.excl_addr = u64::MAX;
                    self.wx(rs, (!ok) as u64);
                }
                Ok(())
            }
            _ => Err(Exc::undef()),
        }
    }
}

#[inline(always)]
pub(super) fn addsub(a: u64, b: u64, sub: bool, sf: bool) -> (u64, u32) {
    if sf {
        if sub { add_with_carry64(a, !b, 1) } else { add_with_carry64(a, b, 0) }
    } else if sub {
        add_with_carry32(a as u32, !(b as u32), 1)
    } else {
        add_with_carry32(a as u32, b as u32, 0)
    }
}

/// Encode a system-register key exactly as it appears in MRS/MSR bits [20:5].
pub(crate) const fn sr(op0: u32, op1: u32, crn: u32, crm: u32, op2: u32) -> u32 {
    ((op0 & 3) << 14) | (op1 << 11) | (crn << 7) | (crm << 3) | op2
}

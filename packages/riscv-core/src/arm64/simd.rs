//! A64 scalar floating point + Advanced SIMD (NEON), bit-exact & host-independent.
//!
//! All FP arithmetic is exact integer soft-float (`softfp`, ARM `FPRoundBase`: every FPCR rounding
//! mode, FZ input/output flushing, tininess before rounding), with ARM NaN propagation (`FPProcessNaNs`, `FPCR.DN`), ARM default NaN, saturating ARM float->int
//! conversions, ARM `FRECPE`/`FRSQRTE` estimate tables, and software half-precision conversion.

use super::{sext, Arm64Machine, Exc, R};
use super::softfp::{self as sf, Fmt, Rnd, DZC, IOC, IXC, OFC};
use crate::fp;

const IDC: u32 = 0x80;

#[inline(always)]
fn umask(bits: u32) -> u64 {
    if bits >= 64 { u64::MAX } else { (1u64 << bits) - 1 }
}


#[inline(always)]
pub(crate) fn elem(v: u128, i: usize, esize: u32) -> u64 {
    ((v >> (i as u32 * esize)) as u64) & umask(esize)
}

#[inline(always)]
pub(crate) fn set_elem(v: &mut u128, i: usize, esize: u32, val: u64) {
    let m = (umask(esize) as u128) << (i as u32 * esize);
    *v = (*v & !m) | ((((val & umask(esize)) as u128) << (i as u32 * esize)) & m);
}

// ---------------------------------------------------------------------------------------------
// Floating point bit helpers (dbl = double precision, else single)
// ---------------------------------------------------------------------------------------------

#[inline(always)]
fn is_nan(b: u64, dbl: bool) -> bool {
    if dbl {
        (b & 0x7fff_ffff_ffff_ffff) > 0x7ff0_0000_0000_0000
    } else {
        (b as u32 & 0x7fff_ffff) > 0x7f80_0000
    }
}

#[inline(always)]
fn is_snan(b: u64, dbl: bool) -> bool {
    if dbl { fp::is_snan_f64(b) } else { fp::is_snan_f32(b as u32) }
}

#[inline(always)]
fn quiet(b: u64, dbl: bool) -> u64 {
    if dbl { b | 0x0008_0000_0000_0000 } else { (b as u32 | 0x0040_0000) as u64 }
}

#[inline(always)]
fn default_nan(dbl: bool) -> u64 {
    if dbl { 0x7ff8_0000_0000_0000 } else { 0x7fc0_0000 }
}

#[inline(always)]
fn sign_bit(dbl: bool) -> u64 {
    if dbl { 1u64 << 63 } else { 1u64 << 31 }
}

#[inline(always)]
fn is_inf(b: u64, dbl: bool) -> bool {
    if dbl { (b & 0x7fff_ffff_ffff_ffff) == 0x7ff0_0000_0000_0000 } else { (b as u32 & 0x7fff_ffff) == 0x7f80_0000 }
}

#[inline(always)]
fn is_zero(b: u64, dbl: bool) -> bool {
    if dbl { (b & 0x7fff_ffff_ffff_ffff) == 0 } else { (b as u32 & 0x7fff_ffff) == 0 }
}

#[inline(always)]
fn to_f64(b: u64, dbl: bool) -> f64 {
    if dbl { f64::from_bits(b) } else { f32::from_bits(b as u32) as f64 }
}

#[inline(always)]
fn fp_one(dbl: bool, v: f64) -> u64 {
    if dbl { v.to_bits() } else { (v as f32).to_bits() as u64 }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Fop {
    Add,
    Sub,
    Mul,
    Div,
    Max,
    Min,
    MaxNm,
    MinNm,
    MulX,
    Nmul,
    Abd,
    Recps,
    Rsqrts,
}

// ---------------------------------------------------------------------------------------------
// Half precision decoding (NaN payload handling in FPConvert)
// ---------------------------------------------------------------------------------------------

fn f16_to_f64(h: u16) -> (f64, bool) {
    let sign = if h & 0x8000 != 0 { -1.0 } else { 1.0 };
    let e = ((h >> 10) & 0x1f) as i32;
    let m = (h & 0x3ff) as f64;
    let v = if e == 0 {
        sign * m * (2f64).powi(-24)
    } else if e == 31 {
        if m == 0.0 { sign * f64::INFINITY } else { f64::NAN }
    } else {
        sign * (1.0 + m / 1024.0) * f64::from_bits(((e - 15 + 1023) as u64) << 52)
    };
    (v, e == 31 && m != 0.0)
}


// ---------------------------------------------------------------------------------------------
// ARM reciprocal estimates
// ---------------------------------------------------------------------------------------------

fn recip_estimate(a: u64) -> u64 {
    let a = a * 2 + 1;
    let b = (1u64 << 19) / a;
    (b + 1) / 2
}

fn recip_sqrt_estimate(mut a: u64) -> u64 {
    if a < 256 {
        a = a * 2 + 1;
    } else {
        a = (a >> 1) << 1;
        a = (a + 1) * 2;
    }
    let mut b = 512u64;
    while a * (b + 1) * (b + 1) < (1u64 << 28) {
        b += 1;
    }
    (b + 1) / 2
}

impl Arm64Machine {
    #[inline(always)]
    fn dn(&self) -> bool {
        (self.fpcr >> 25) & 1 != 0
    }

    #[inline(always)]
    fn fp_raise(&mut self, flags: u32) {
        self.fpsr |= flags;
    }

    /// FPCR rounding control for arithmetic (`RMode`, `FZ`).
    #[inline(always)]
    fn rnd(&self) -> Rnd {
        Rnd { mode: (self.fpcr >> 22) & 3, fz: (self.fpcr >> 24) & 1 != 0 }
    }

    /// FPUnpack input flushing: with FPCR.FZ a subnormal operand reads as a signed zero (IDC).
    #[inline(always)]
    fn fz_in(&mut self, a: u64, dbl: bool) -> u64 {
        let t = Fmt::of(dbl);
        if (self.fpcr >> 24) & 1 != 0 && t.is_subnormal(a) {
            self.fp_raise(IDC);
            a & t.sign()
        } else {
            a
        }
    }

    /// Run a soft-float operation with the current FPCR and accumulate its exception flags.
    #[inline(always)]
    fn sf<T>(&mut self, op: impl FnOnce(Rnd, &mut u32) -> T) -> T {
        let mut fl = 0;
        let r = op(self.rnd(), &mut fl);
        self.fpsr |= fl;
        r
    }

    fn process_nan(&mut self, a: u64, dbl: bool) -> u64 {
        if is_snan(a, dbl) {
            self.fp_raise(IOC);
        }
        if self.dn() { default_nan(dbl) } else { quiet(a, dbl) }
    }

    fn process_nans2(&mut self, a: u64, b: u64, dbl: bool) -> u64 {
        if is_snan(a, dbl) {
            return self.process_nan(a, dbl);
        }
        if is_snan(b, dbl) {
            return self.process_nan(b, dbl);
        }
        if is_nan(a, dbl) {
            return self.process_nan(a, dbl);
        }
        self.process_nan(b, dbl)
    }

    fn process_nans3(&mut self, a: u64, b: u64, c: u64, dbl: bool) -> u64 {
        for x in [a, b, c] {
            if is_snan(x, dbl) {
                return self.process_nan(x, dbl);
            }
        }
        for x in [a, b, c] {
            if is_nan(x, dbl) {
                return self.process_nan(x, dbl);
            }
        }
        default_nan(dbl)
    }

    pub(crate) fn fp_bin(&mut self, op: Fop, a: u64, b: u64, dbl: bool) -> u64 {
        let (a, b) = (self.fz_in(a, dbl), self.fz_in(b, dbl));
        let t = Fmt::of(dbl);
        let an = is_nan(a, dbl);
        let bn = is_nan(b, dbl);
        if an || bn {
            if matches!(op, Fop::MaxNm | Fop::MinNm) {
                let aq = an && !is_snan(a, dbl);
                let bq = bn && !is_snan(b, dbl);
                if aq && !bn {
                    return self.fp_bin(if op == Fop::MaxNm { Fop::Max } else { Fop::Min }, b, b, dbl);
                }
                if bq && !an {
                    return self.fp_bin(if op == Fop::MaxNm { Fop::Max } else { Fop::Min }, a, a, dbl);
                }
            }
            let r = self.process_nans2(a, b, dbl);
            return match op {
                Fop::Nmul => r ^ sign_bit(dbl),
                Fop::Abd => r & !sign_bit(dbl),
                _ => r,
            };
        }
        let sb = sign_bit(dbl);
        match op {
            Fop::Add => self.sf(|r, fl| sf::add(a, b, t, r, fl)),
            Fop::Sub | Fop::Abd => {
                let r = self.sf(|r, fl| sf::add(a, b ^ sb, t, r, fl));
                if op == Fop::Abd { r & !sb } else { r }
            }
            Fop::Mul | Fop::Nmul | Fop::MulX => {
                if op == Fop::MulX
                    && ((is_inf(a, dbl) && is_zero(b, dbl)) || (is_zero(a, dbl) && is_inf(b, dbl)))
                {
                    return fp_one(dbl, 2.0) | ((a ^ b) & sb);
                }
                let r = self.sf(|r, fl| sf::mul(a, b, t, r, fl));
                if op == Fop::Nmul { r ^ sb } else { r }
            }
            Fop::Div => self.sf(|r, fl| sf::div(a, b, t, r, fl)),
            Fop::Max | Fop::Min | Fop::MaxNm | Fop::MinNm => {
                let max = matches!(op, Fop::Max | Fop::MaxNm);
                if is_zero(a, dbl) && is_zero(b, dbl) {
                    return if max { a & b } else { a | b };
                }
                let (x, y) = (to_f64(a, dbl), to_f64(b, dbl));
                if max {
                    if x >= y { a } else { b }
                } else if x <= y {
                    a
                } else {
                    b
                }
            }
            Fop::Recps | Fop::Rsqrts => {
                let infzero = (is_inf(a, dbl) && is_zero(b, dbl)) || (is_zero(a, dbl) && is_inf(b, dbl));
                let base = if op == Fop::Recps { 2.0 } else { 3.0 };
                if infzero {
                    return fp_one(dbl, if op == Fop::Recps { 2.0 } else { 1.5 });
                }
                let c = fp_one(dbl, base);
                // FRECPS: 2 - a*b; FRSQRTS: (3 - a*b) / 2, each with a single rounding
                let scale = if op == Fop::Rsqrts { -1 } else { 0 };
                self.sf(|r, fl| sf::fma(c, a ^ sb, b, scale, t, r, fl))
            }
        }
    }

    /// Fused multiply-add: `addend + n * m` with optional negations applied to the operands first.
    pub(crate) fn fp_muladd(&mut self, addend: u64, n: u64, m: u64, neg_a: bool, neg_n: bool, dbl: bool) -> u64 {
        let sb = sign_bit(dbl);
        let (addend, n, m) = (self.fz_in(addend, dbl), self.fz_in(n, dbl), self.fz_in(m, dbl));
        let a = if neg_a { addend ^ sb } else { addend };
        let n = if neg_n { n ^ sb } else { n };
        let infzero = (is_inf(n, dbl) && is_zero(m, dbl)) || (is_zero(n, dbl) && is_inf(m, dbl));
        if is_nan(a, dbl) || is_nan(n, dbl) || is_nan(m, dbl) {
            if is_nan(a, dbl) && !is_snan(a, dbl) && !is_snan(n, dbl) && !is_snan(m, dbl) && infzero {
                self.fp_raise(IOC);
                return default_nan(dbl);
            }
            return self.process_nans3(a, n, m, dbl);
        }
        let t = Fmt::of(dbl);
        self.sf(|r, fl| sf::fma(a, n, m, 0, t, r, fl))
    }

    pub(crate) fn fp_sqrt(&mut self, a: u64, dbl: bool) -> u64 {
        if is_nan(a, dbl) {
            return self.process_nan(a, dbl);
        }
        let a = self.fz_in(a, dbl);
        self.sf(|r, fl| sf::sqrt(a, Fmt::of(dbl), r, fl))
    }

    /// FCMP/FCMPE -> NZCV
    pub(crate) fn fp_compare(&mut self, a: u64, b: u64, dbl: bool, signal: bool) -> u32 {
        let (a, b) = (self.fz_in(a, dbl), self.fz_in(b, dbl));
        if is_nan(a, dbl) || is_nan(b, dbl) {
            if signal || is_snan(a, dbl) || is_snan(b, dbl) {
                self.fp_raise(IOC);
            }
            return 0x3000_0000;
        }
        let (x, y) = (to_f64(a, dbl), to_f64(b, dbl));
        if x == y {
            0x6000_0000
        } else if x < y {
            0x8000_0000
        } else {
            0x2000_0000
        }
    }

    /// Vector compare predicate (all-ones / zeros); `kind`: 0 EQ, 1 GE, 2 GT
    fn fp_cmp_mask(&mut self, a: u64, b: u64, dbl: bool, kind: u32, abs: bool) -> bool {
        let (a, b) = (self.fz_in(a, dbl), self.fz_in(b, dbl));
        let (a, b) = if abs { (a & !sign_bit(dbl), b & !sign_bit(dbl)) } else { (a, b) };
        if is_nan(a, dbl) || is_nan(b, dbl) {
            if kind != 0 || is_snan(a, dbl) || is_snan(b, dbl) {
                self.fp_raise(IOC);
            }
            return false;
        }
        let (x, y) = (to_f64(a, dbl), to_f64(b, dbl));
        match kind {
            0 => x == y,
            1 => x >= y,
            _ => x > y,
        }
    }

    /// Round to integral (`rmode`: 0 N, 1 P, 2 M, 3 Z, 4 A ties-away)
    pub(crate) fn fp_round_int(&mut self, a: u64, dbl: bool, rmode: u32, exact: bool) -> u64 {
        if is_nan(a, dbl) {
            return self.process_nan(a, dbl);
        }
        let a = self.fz_in(a, dbl);
        let mut fl = 0;
        let r = sf::round_int(a, Fmt::of(dbl), rmode, exact, &mut fl);
        self.fp_raise(fl);
        r
    }

    /// Float -> integer with ARM saturation (`bits` 32/64, `fbits` fixed-point fraction bits)
    pub(crate) fn fp_to_int(&mut self, a: u64, dbl: bool, rmode: u32, signed: bool, bits: u32, fbits: u32) -> u64 {
        if is_nan(a, dbl) {
            self.fp_raise(IOC);
            return 0;
        }
        let a = self.fz_in(a, dbl);
        let mut fl = 0;
        let r = sf::to_int(a, Fmt::of(dbl), rmode, signed, bits, fbits, &mut fl);
        self.fp_raise(fl);
        r
    }

    /// Integer -> float (`fbits` fixed-point fraction bits)
    pub(crate) fn int_to_fp(&mut self, v: u64, signed: bool, bits: u32, dbl: bool, fbits: u32) -> u64 {
        let v = v & umask(bits);
        let iv: i128 = if signed { sext(v, bits) as i64 as i128 } else { v as i128 };
        self.sf(|r, fl| sf::from_int(iv < 0, iv.unsigned_abs(), fbits, Fmt::of(dbl), r, fl))
    }

    /// Precision conversion. `from`/`to`: 0 single, 1 double, 3 half
    pub(crate) fn fp_convert(&mut self, a: u64, from: u32, to: u32) -> u64 {
        // decode to f64 (+ NaN info)
        let fmt = |k: u32| match k {
            0 => sf::S,
            1 => sf::D,
            _ => sf::H,
        };
        let (x, nan_sign, nan_frac, snan) = match from {
            0 => {
                let b = a as u32;
                let nan = (b & 0x7fff_ffff) > 0x7f80_0000;
                (f32::from_bits(b) as f64, (b >> 31) as u64, ((b & 0x3f_ffff) as u64) << 30, nan && b & 0x40_0000 == 0)
            }
            1 => {
                let nan = (a & 0x7fff_ffff_ffff_ffff) > 0x7ff0_0000_0000_0000;
                (f64::from_bits(a), a >> 63, (a & 0x7_ffff_ffff_ffff) << 1, nan && a & 0x8_0000_0000_0000 == 0)
            }
            _ => {
                let h = a as u16;
                let (v, _) = f16_to_f64(h);
                let nan = (h & 0x7fff) > 0x7c00;
                (v, (h >> 15) as u64, ((h & 0x1ff) as u64) << 43, nan && h & 0x200 == 0)
            }
        };
        if x.is_nan() {
            if snan {
                self.fp_raise(IOC);
            }
            if self.dn() {
                return match to {
                    0 => 0x7fc0_0000,
                    1 => 0x7ff8_0000_0000_0000,
                    _ => 0x7e00,
                };
            }
            // nan_frac holds the payload below the quiet bit, left-aligned in 52 bits
            return match to {
                0 => (nan_sign << 31) | 0x7fc0_0000 | (nan_frac >> 30),
                1 => (nan_sign << 63) | 0x7ff8_0000_0000_0000 | (nan_frac >> 1),
                _ => (nan_sign << 15) | 0x7e00 | (nan_frac >> 43),
            };
        }
        // FPUnpackCV: single/double inputs honour FZ; FPRoundCV: half outputs never flush
        let a = if from == 3 { a } else { self.fz_in(a, from == 1) };
        let r = Rnd { fz: to != 3 && self.rnd().fz, ..self.rnd() };
        let mut fl = 0;
        let out = sf::convert(a, fmt(from), fmt(to), r, &mut fl);
        self.fp_raise(fl);
        out
    }

    pub(crate) fn fp_recip_estimate(&mut self, a: u64, dbl: bool) -> u64 {
        if is_nan(a, dbl) {
            return self.process_nan(a, dbl);
        }
        let sb = a & sign_bit(dbl);
        if is_inf(a, dbl) {
            return sb;
        }
        if is_zero(a, dbl) {
            self.fp_raise(DZC);
            return sb | if dbl { 0x7ff0_0000_0000_0000 } else { 0x7f80_0000 };
        }
        let (mut exp, mut frac): (i64, u64) = if dbl {
            (((a >> 52) & 0x7ff) as i64, a & 0xf_ffff_ffff_ffff)
        } else {
            (((a >> 23) & 0xff) as i64, ((a & 0x7f_ffff) as u64) << 29)
        };
        // Very small inputs overflow to infinity / max normal
        let tiny = if dbl { exp == 0 && (frac >> 50) == 0 } else { exp == 0 && (frac >> 50) == 0 };
        if tiny {
            self.fp_raise(OFC | IXC);
            return sb | if dbl { 0x7ff0_0000_0000_0000 } else { 0x7f80_0000 };
        }
        if exp == 0 {
            if (frac >> 51) & 1 == 0 {
                exp = -1;
                frac = (frac & ((1u64 << 50) - 1)) << 2;
            } else {
                frac = (frac & ((1u64 << 51) - 1)) << 1;
            }
        }
        let scaled = (1u64 << 8) | ((frac >> 44) & 0xff);
        let mut result_exp = if dbl { 2045 - exp } else { 253 - exp };
        let est = recip_estimate(scaled);
        let mut fr = (est & 0xff) << 44;
        if result_exp == 0 {
            fr = (1u64 << 51) | (fr >> 1);
        } else if result_exp == -1 {
            fr = (1u64 << 50) | (fr >> 2);
            result_exp = 0;
        }
        if dbl {
            sb | ((result_exp as u64 & 0x7ff) << 52) | fr
        } else {
            sb | ((result_exp as u64 & 0xff) << 23) | (fr >> 29)
        }
    }

    pub(crate) fn fp_rsqrt_estimate(&mut self, a: u64, dbl: bool) -> u64 {
        if is_nan(a, dbl) {
            return self.process_nan(a, dbl);
        }
        let sb = a & sign_bit(dbl);
        if is_zero(a, dbl) {
            self.fp_raise(DZC);
            return sb | if dbl { 0x7ff0_0000_0000_0000 } else { 0x7f80_0000 };
        }
        if sb != 0 {
            self.fp_raise(IOC);
            return default_nan(dbl);
        }
        if is_inf(a, dbl) {
            return 0;
        }
        let (mut exp, mut frac): (i64, u64) = if dbl {
            (((a >> 52) & 0x7ff) as i64, a & 0xf_ffff_ffff_ffff)
        } else {
            (((a >> 23) & 0xff) as i64, ((a & 0x7f_ffff) as u64) << 29)
        };
        if exp == 0 {
            while (frac >> 51) & 1 == 0 {
                frac = (frac << 1) & ((1u64 << 52) - 1);
                exp -= 1;
            }
            frac = (frac << 1) & ((1u64 << 52) - 1);
        }
        let scaled = if exp & 1 == 0 {
            (1u64 << 8) | ((frac >> 44) & 0xff)
        } else {
            (1u64 << 7) | ((frac >> 45) & 0x7f)
        };
        let result_exp = if dbl { (3068 - exp) / 2 } else { (380 - exp) / 2 };
        let est = recip_sqrt_estimate(scaled);
        if dbl {
            ((result_exp as u64 & 0x7ff) << 52) | ((est & 0xff) << 44)
        } else {
            ((result_exp as u64 & 0xff) << 23) | ((est & 0xff) << 15)
        }
    }

    fn fp_recpx(&mut self, a: u64, dbl: bool) -> u64 {
        if is_nan(a, dbl) {
            return self.process_nan(a, dbl);
        }
        if dbl {
            let e = (a >> 52) & 0x7ff;
            let s = a & (1 << 63);
            if e == 0 { s | (0x7feu64 << 52) } else { s | ((!e & 0x7ff) << 52) }
        } else {
            let e = (a >> 23) & 0xff;
            let s = a & (1 << 31);
            if e == 0 { s | (0xfeu64 << 23) } else { s | ((!e & 0xff) << 23) }
        }
    }

    // -----------------------------------------------------------------------------------------
    // Top-level FP / SIMD decode
    // -----------------------------------------------------------------------------------------

    pub(crate) fn simd_fp(&mut self, inst: u32) -> R<()> {
        let b28 = (inst >> 28) & 1;
        let b30 = (inst >> 30) & 1;
        let b31 = inst >> 31;
        if b28 == 1 && b30 == 0 {
            return self.fp_scalar(inst);
        }
        if b28 == 1 && b31 == 0 && b30 == 1 {
            return self.simd_scalar(inst);
        }
        if b28 == 0 && b31 == 0 {
            return self.simd_vector(inst);
        }
        Err(Exc::undef())
    }

    #[inline]
    fn vreg_fp(&self, n: u32, dbl: bool) -> u64 {
        let v = self.v[n as usize] as u64;
        if dbl { v } else { v & 0xffff_ffff }
    }

    #[inline]
    fn set_vreg_scalar(&mut self, d: u32, val: u64) {
        self.v[d as usize] = val as u128;
    }

    #[inline]
    fn set_vreg_q(&mut self, d: u32, val: u128, q: bool) {
        self.v[d as usize] = if q { val } else { val & (u64::MAX as u128) };
    }

    // -----------------------------------------------------------------------------------------
    // Scalar floating point
    // -----------------------------------------------------------------------------------------

    fn fp_scalar(&mut self, inst: u32) -> R<()> {
        let rd = inst & 31;
        let rn = (inst >> 5) & 31;
        let rm = (inst >> 16) & 31;
        let ftype = (inst >> 22) & 3;
        if (inst >> 29) & 1 != 0 {
            return Err(Exc::undef());
        }
        // FP data-processing (3 source)
        if (inst >> 24) & 0x1f == 0b11111 {
            if inst >> 31 != 0 || ftype > 1 {
                return Err(Exc::undef());
            }
            let dbl = ftype == 1;
            let ra = (inst >> 10) & 31;
            let o1 = (inst >> 21) & 1 != 0;
            let o0 = (inst >> 15) & 1 != 0;
            let (a, n, m) = (self.vreg_fp(ra, dbl), self.vreg_fp(rn, dbl), self.vreg_fp(rm, dbl));
            // FMADD: a + n*m; FMSUB: a - n*m; FNMADD: -a - n*m; FNMSUB: -a + n*m
            let r = self.fp_muladd(a, n, m, o1, o0 != o1, dbl);
            self.set_vreg_scalar(rd, r);
            return Ok(());
        }
        if (inst >> 24) & 0x1f != 0b11110 {
            return Err(Exc::undef());
        }
        if (inst >> 21) & 1 == 0 {
            return self.fp_fixed_conv(inst);
        }
        let dbl = ftype == 1;
        match (inst >> 10) & 3 {
            1 => {
                // FCCMP / FCCMPE
                if inst >> 31 != 0 || ftype > 1 {
                    return Err(Exc::undef());
                }
                let cond = (inst >> 12) & 0xf;
                if self.cond(cond) {
                    let (a, b) = (self.vreg_fp(rn, dbl), self.vreg_fp(rm, dbl));
                    self.nzcv = self.fp_compare(a, b, dbl, (inst >> 4) & 1 != 0);
                } else {
                    self.nzcv = (inst & 0xf) << 28;
                }
                return Ok(());
            }
            2 => {
                // FP data-processing (2 source)
                if inst >> 31 != 0 || ftype > 1 {
                    return Err(Exc::undef());
                }
                let op = match (inst >> 12) & 0xf {
                    0 => Fop::Mul,
                    1 => Fop::Div,
                    2 => Fop::Add,
                    3 => Fop::Sub,
                    4 => Fop::Max,
                    5 => Fop::Min,
                    6 => Fop::MaxNm,
                    7 => Fop::MinNm,
                    8 => Fop::Nmul,
                    _ => return Err(Exc::undef()),
                };
                let (a, b) = (self.vreg_fp(rn, dbl), self.vreg_fp(rm, dbl));
                let r = self.fp_bin(op, a, b, dbl);
                self.set_vreg_scalar(rd, r);
                return Ok(());
            }
            3 => {
                // FCSEL
                if inst >> 31 != 0 || ftype > 1 {
                    return Err(Exc::undef());
                }
                let cond = (inst >> 12) & 0xf;
                let r = if self.cond(cond) { self.vreg_fp(rn, dbl) } else { self.vreg_fp(rm, dbl) };
                self.set_vreg_scalar(rd, r);
                return Ok(());
            }
            _ => {}
        }
        // bits 11:10 == 00
        if (inst >> 10) & 0x3f == 0 {
            return self.fp_int_conv(inst);
        }
        if (inst >> 10) & 0x1f == 0b10000 {
            // FP data-processing (1 source)
            let opcode = (inst >> 15) & 0x3f;
            if inst >> 31 != 0 {
                return Err(Exc::undef());
            }
            if opcode & 0x3c == 0x04 {
                // FCVT between precisions
                let to = opcode & 3;
                if ftype == 2 || to == 2 || ftype == to {
                    return Err(Exc::undef());
                }
                let from_bits = match ftype {
                    0 => self.v[rn as usize] as u64 & 0xffff_ffff,
                    1 => self.v[rn as usize] as u64,
                    _ => self.v[rn as usize] as u64 & 0xffff,
                };
                let r = self.fp_convert(from_bits, ftype, to);
                self.set_vreg_scalar(rd, r);
                return Ok(());
            }
            if ftype > 1 {
                return Err(Exc::undef());
            }
            let a = self.vreg_fp(rn, dbl);
            let sb = sign_bit(dbl);
            let r = match opcode {
                0 => a,
                1 => a & !sb,
                2 => a ^ sb,
                3 => self.fp_sqrt(a, dbl),
                8 => self.fp_round_int(a, dbl, 0, false),
                9 => self.fp_round_int(a, dbl, 1, false),
                10 => self.fp_round_int(a, dbl, 2, false),
                11 => self.fp_round_int(a, dbl, 3, false),
                12 => self.fp_round_int(a, dbl, 4, false),
                14 => {
                    let rm = self.fpcr_rmode();
                    self.fp_round_int(a, dbl, rm, true)
                }
                15 => {
                    let rm = self.fpcr_rmode();
                    self.fp_round_int(a, dbl, rm, false)
                }
                _ => return Err(Exc::undef()),
            };
            self.set_vreg_scalar(rd, r);
            return Ok(());
        }
        if (inst >> 10) & 0xf == 0b1000 {
            // FCMP / FCMPE
            if inst >> 31 != 0 || ftype > 1 || (inst >> 14) & 3 != 0 {
                return Err(Exc::undef());
            }
            let a = self.vreg_fp(rn, dbl);
            let b = if (inst >> 3) & 1 != 0 { 0 } else { self.vreg_fp(rm, dbl) };
            self.nzcv = self.fp_compare(a, b, dbl, (inst >> 4) & 1 != 0);
            return Ok(());
        }
        if (inst >> 10) & 7 == 0b100 {
            // FMOV (scalar, immediate)
            if inst >> 31 != 0 || ftype > 1 || (inst >> 5) & 31 != 0 {
                return Err(Exc::undef());
            }
            let imm8 = (inst >> 13) & 0xff;
            let r = vfp_expand_imm(imm8, dbl);
            self.set_vreg_scalar(rd, r);
            return Ok(());
        }
        Err(Exc::undef())
    }

    #[inline]
    fn fpcr_rmode(&self) -> u32 {
        // FPCR.RMode: 0 RN, 1 RP, 2 RM, 3 RZ (same numbering as our internal rmode)
        (self.fpcr >> 22) & 3
    }

    fn fp_fixed_conv(&mut self, inst: u32) -> R<()> {
        let sf = inst >> 31 != 0;
        let ftype = (inst >> 22) & 3;
        let rmode = (inst >> 19) & 3;
        let opcode = (inst >> 16) & 7;
        let scale = (inst >> 10) & 0x3f;
        let rn = (inst >> 5) & 31;
        let rd = inst & 31;
        if ftype > 1 || (!sf && scale < 32) {
            return Err(Exc::undef());
        }
        let dbl = ftype == 1;
        let fbits = 64 - scale;
        let bits = if sf { 64 } else { 32 };
        match (rmode, opcode) {
            (3, 0) | (3, 1) => {
                let a = self.vreg_fp(rn, dbl);
                let r = self.fp_to_int(a, dbl, 3, opcode == 0, bits, fbits);
                self.wx(rd, r);
            }
            (0, 2) | (0, 3) => {
                let v = self.xr(rn);
                let r = self.int_to_fp(v, opcode == 2, bits, dbl, fbits);
                self.set_vreg_scalar(rd, r);
            }
            _ => return Err(Exc::undef()),
        }
        Ok(())
    }

    fn fp_int_conv(&mut self, inst: u32) -> R<()> {
        let sf = inst >> 31 != 0;
        let ftype = (inst >> 22) & 3;
        let rmode = (inst >> 19) & 3;
        let opcode = (inst >> 16) & 7;
        let rn = (inst >> 5) & 31;
        let rd = inst & 31;
        let bits = if sf { 64 } else { 32 };
        match opcode {
            0 | 1 | 4 | 5 => {
                if ftype > 1 || (opcode >= 4 && rmode != 0) {
                    return Err(Exc::undef());
                }
                let dbl = ftype == 1;
                let rm = if opcode >= 4 { 4 } else { [0, 1, 2, 3][rmode as usize] };
                let a = self.vreg_fp(rn, dbl);
                let r = self.fp_to_int(a, dbl, rm, opcode & 1 == 0, bits, 0);
                self.wx(rd, r);
            }
            2 | 3 => {
                if ftype > 1 || rmode != 0 {
                    return Err(Exc::undef());
                }
                let v = self.xr(rn);
                let r = self.int_to_fp(v, opcode == 2, bits, ftype == 1, 0);
                self.set_vreg_scalar(rd, r);
            }
            6 => {
                // FMOV to general
                match (sf, ftype, rmode) {
                    (false, 0, 0) => {
                        let v = self.v[rn as usize] as u64 & 0xffff_ffff;
                        self.wx(rd, v);
                    }
                    (true, 1, 0) => {
                        let v = self.v[rn as usize] as u64;
                        self.wx(rd, v);
                    }
                    (true, 2, 1) => {
                        let v = (self.v[rn as usize] >> 64) as u64;
                        self.wx(rd, v);
                    }
                    _ => return Err(Exc::undef()),
                }
            }
            7 => {
                // FMOV from general
                let x = self.xr(rn);
                match (sf, ftype, rmode) {
                    (false, 0, 0) => self.set_vreg_scalar(rd, x & 0xffff_ffff),
                    (true, 1, 0) => self.set_vreg_scalar(rd, x),
                    (true, 2, 1) => {
                        let lo = self.v[rd as usize] & (u64::MAX as u128);
                        self.v[rd as usize] = lo | ((x as u128) << 64);
                    }
                    _ => return Err(Exc::undef()),
                }
            }
            _ => return Err(Exc::undef()),
        }
        Ok(())
    }

    // -----------------------------------------------------------------------------------------
    // Advanced SIMD — vector
    // -----------------------------------------------------------------------------------------

    fn simd_vector(&mut self, inst: u32) -> R<()> {
        let q = (inst >> 30) & 1 != 0;
        let u = (inst >> 29) & 1 != 0;
        let rd = inst & 31;
        let rn = (inst >> 5) & 31;
        let rm = (inst >> 16) & 31;
        if inst & 0x9f20_0400 == 0x0e20_0400 {
            let size = (inst >> 22) & 3;
            let opcode = (inst >> 11) & 0x1f;
            let r = self.three_same(q, u, size, opcode, rn, rm, rd, false)?;
            self.set_vreg_q(rd, r, q);
            return Ok(());
        }
        if inst & 0x9f20_0c00 == 0x0e20_0000 {
            let size = (inst >> 22) & 3;
            let opcode = (inst >> 12) & 0xf;
            return self.three_different(q, u, size, opcode, rn, rm, rd);
        }
        if inst & 0x9f3e_0c00 == 0x0e20_0800 {
            let size = (inst >> 22) & 3;
            let opcode = (inst >> 12) & 0x1f;
            return self.two_reg_misc(q, u, size, opcode, rn, rd, false);
        }
        if inst & 0x9f3e_0c00 == 0x0e30_0800 {
            let size = (inst >> 22) & 3;
            let opcode = (inst >> 12) & 0x1f;
            return self.across_lanes(q, u, size, opcode, rn, rd);
        }
        if inst & 0x9fe0_8400 == 0x0e00_0400 {
            return self.simd_copy(inst, q, u, rn, rd);
        }
        if inst & 0x9ff8_0400 == 0x0f00_0400 {
            return self.mod_imm(inst, q, u, rd);
        }
        if inst & 0x9f80_0400 == 0x0f00_0400 {
            return self.shift_imm(inst, q, u, rn, rd, false);
        }
        if inst & 0x9f00_0400 == 0x0f00_0000 {
            return self.by_element(inst, q, u, rn, rd, false);
        }
        if inst & 0xbf20_8c00 == 0x0e00_0800 {
            return self.permute(inst, q, rn, rm, rd);
        }
        if inst & 0xbfe0_8400 == 0x2e00_0000 {
            // EXT
            let imm4 = (inst >> 11) & 0xf;
            if !q && imm4 >= 8 {
                return Err(Exc::undef());
            }
            let n = self.v[rn as usize];
            let m = self.v[rm as usize];
            let bytes = if q { 16 } else { 8 };
            let mut out = 0u128;
            for i in 0..bytes {
                let idx = imm4 as usize + i;
                let b = if idx < bytes { elem(n, idx, 8) } else { elem(m, idx - bytes, 8) };
                set_elem(&mut out, i, 8, b);
            }
            self.set_vreg_q(rd, out, q);
            return Ok(());
        }
        if inst & 0xbfe0_8c00 == 0x0e00_0000 {
            // TBL / TBX
            let len = ((inst >> 13) & 3) as usize + 1;
            let tbx = (inst >> 12) & 1 != 0;
            let idxv = self.v[rm as usize];
            let mut out = if tbx { self.v[rd as usize] } else { 0 };
            let bytes = if q { 16 } else { 8 };
            for i in 0..bytes {
                let idx = elem(idxv, i, 8) as usize;
                if idx < 16 * len {
                    let reg = self.v[((rn as usize) + idx / 16) % 32];
                    set_elem(&mut out, i, 8, elem(reg, idx % 16, 8));
                } else if !tbx {
                    set_elem(&mut out, i, 8, 0);
                }
            }
            self.set_vreg_q(rd, out, q);
            return Ok(());
        }
        Err(Exc::undef())
    }

    /// AdvSIMD three-same (vector or scalar when `scalar`), returns the result vector.
    #[allow(clippy::too_many_arguments)]
    fn three_same(&mut self, q: bool, u: bool, size: u32, opcode: u32, rn: u32, rm: u32, rd: u32, scalar: bool) -> R<u128> {
        let n = self.v[rn as usize];
        let m = self.v[rm as usize];
        let d = self.v[rd as usize];
        // Logical ops (opcode 00011)
        if opcode == 0b00011 {
            if scalar {
                return Err(Exc::undef());
            }
            let r = match (u, size) {
                (false, 0) => n & m,
                (false, 1) => n & !m,
                (false, 2) => n | m,
                (false, _) => n | !m,
                (true, 0) => n ^ m,
                (true, 1) => (d & n) | (!d & m),       // BSL
                (true, 2) => (d & !m) | (n & m),       // BIT
                (true, _) => (d & m) | (n & !m),       // BIF
            };
            return Ok(r);
        }
        // Floating point (opcode >= 0b11000)
        if opcode >= 0b11000 {
            let dbl = size & 1 != 0;
            if dbl && !q && !scalar {
                return Err(Exc::undef());
            }
            let es = if dbl { 64 } else { 32 };
            let lanes = if scalar { 1 } else if q { 128 / es } else { 64 / es } as usize;
            let hi = size >> 1 != 0;
            let mut out = 0u128;
            let pairwise = u && matches!(opcode, 0b11000 | 0b11010 | 0b11110) && !(opcode == 0b11010 && hi);
            for i in 0..lanes {
                let (a, b) = if pairwise {
                    let src = if 2 * i < lanes { n } else { m };
                    let j = (2 * i) % lanes;
                    (elem(src, j, es), elem(src, j + 1, es))
                } else {
                    (elem(n, i, es), elem(m, i, es))
                };
                let dv = elem(d, i, es);
                let r: u64 = match (u, opcode, hi) {
                    (false, 0b11000, false) | (true, 0b11000, false) => self.fp_bin(Fop::MaxNm, a, b, dbl),
                    (false, 0b11000, true) | (true, 0b11000, true) => self.fp_bin(Fop::MinNm, a, b, dbl),
                    (false, 0b11001, false) => self.fp_muladd(dv, a, b, false, false, dbl),
                    (false, 0b11001, true) => self.fp_muladd(dv, a, b, false, true, dbl),
                    (false, 0b11010, false) | (true, 0b11010, false) => self.fp_bin(Fop::Add, a, b, dbl),
                    (false, 0b11010, true) => self.fp_bin(Fop::Sub, a, b, dbl),
                    (true, 0b11010, true) => self.fp_bin(Fop::Abd, a, b, dbl),
                    (false, 0b11011, false) => self.fp_bin(Fop::MulX, a, b, dbl),
                    (true, 0b11011, false) => self.fp_bin(Fop::Mul, a, b, dbl),
                    (false, 0b11100, false) => mask_of(self.fp_cmp_mask(a, b, dbl, 0, false), es),
                    (true, 0b11100, false) => mask_of(self.fp_cmp_mask(a, b, dbl, 1, false), es),
                    (true, 0b11100, true) => mask_of(self.fp_cmp_mask(a, b, dbl, 2, false), es),
                    (true, 0b11101, false) => mask_of(self.fp_cmp_mask(a, b, dbl, 1, true), es),
                    (true, 0b11101, true) => mask_of(self.fp_cmp_mask(a, b, dbl, 2, true), es),
                    (_, 0b11110, false) => self.fp_bin(Fop::Max, a, b, dbl),
                    (_, 0b11110, true) => self.fp_bin(Fop::Min, a, b, dbl),
                    (false, 0b11111, false) => self.fp_bin(Fop::Recps, a, b, dbl),
                    (false, 0b11111, true) => self.fp_bin(Fop::Rsqrts, a, b, dbl),
                    (true, 0b11111, false) => self.fp_bin(Fop::Div, a, b, dbl),
                    _ => return Err(Exc::undef()),
                };
                set_elem(&mut out, i, es, r);
            }
            return Ok(out);
        }
        // Integer
        let es = 8u32 << size;
        if size == 3 && !q && !scalar {
            return Err(Exc::undef());
        }
        let lanes = if scalar { 1 } else if q { 128 / es } else { 64 / es } as usize;
        let mut out = 0u128;
        let mut sat = false;
        let smin = -(1i128 << (es - 1));
        let smax = (1i128 << (es - 1)) - 1;
        let umax = (1u128 << es) - 1;
        for i in 0..lanes {
            let pairwise = matches!(opcode, 0b10100 | 0b10101 | 0b10111);
            let (a, b) = if pairwise {
                let src = if 2 * i < lanes { n } else { m };
                let j = (2 * i) % lanes;
                (elem(src, j, es), elem(src, j + 1, es))
            } else {
                (elem(n, i, es), elem(m, i, es))
            };
            let sa = sext(a, es) as i64 as i128;
            let sb = sext(b, es) as i64 as i128;
            let ua = a as u128;
            let ub = b as u128;
            let dv = elem(d, i, es);
            let r: u64 = match (u, opcode) {
                (false, 0b00000) => ((sa + sb) >> 1) as u64,
                (true, 0b00000) => ((ua + ub) >> 1) as u64,
                (false, 0b00010) => ((sa + sb + 1) >> 1) as u64,
                (true, 0b00010) => ((ua + ub + 1) >> 1) as u64,
                (false, 0b00100) => ((sa - sb) >> 1) as u64,
                (true, 0b00100) => (((ua as i128) - (ub as i128)) >> 1) as u64,
                (false, 0b00001) => sat_s(sa + sb, smin, smax, &mut sat),
                (true, 0b00001) => sat_u((ua + ub) as i128, umax, &mut sat),
                (false, 0b00101) => sat_s(sa - sb, smin, smax, &mut sat),
                (true, 0b00101) => sat_u(ua as i128 - ub as i128, umax, &mut sat),
                (false, 0b00110) => mask_of(sa > sb, es),
                (true, 0b00110) => mask_of(ua > ub, es),
                (false, 0b00111) => mask_of(sa >= sb, es),
                (true, 0b00111) => mask_of(ua >= ub, es),
                (_, 0b01000) | (_, 0b01010) => {
                    // SSHL/USHL/SRSHL/URSHL: shift by signed low byte of b
                    let sh = (b as u8) as i8 as i32;
                    let round = opcode == 0b01010;
                    shl_signed(a, sh, es, !u, round)
                }
                (_, 0b01001) | (_, 0b01011) => {
                    let sh = (b as u8) as i8 as i32;
                    let round = opcode == 0b01011;
                    qshl(a, sh, es, !u, round, &mut sat)
                }
                (false, 0b01100) => if sa >= sb { a } else { b },
                (true, 0b01100) => if ua >= ub { a } else { b },
                (false, 0b01101) => if sa <= sb { a } else { b },
                (true, 0b01101) => if ua <= ub { a } else { b },
                (false, 0b01110) => (sa - sb).unsigned_abs() as u64,
                (true, 0b01110) => (ua as i128 - ub as i128).unsigned_abs() as u64,
                (false, 0b01111) => dv.wrapping_add((sa - sb).unsigned_abs() as u64),
                (true, 0b01111) => dv.wrapping_add((ua as i128 - ub as i128).unsigned_abs() as u64),
                (false, 0b10000) => a.wrapping_add(b),
                (true, 0b10000) => a.wrapping_sub(b),
                (false, 0b10001) => mask_of(a & b != 0, es),
                (true, 0b10001) => mask_of(a == b, es),
                (false, 0b10010) => dv.wrapping_add(a.wrapping_mul(b)),
                (true, 0b10010) => dv.wrapping_sub(a.wrapping_mul(b)),
                (false, 0b10011) => a.wrapping_mul(b),
                (true, 0b10011) => {
                    if size != 0 {
                        return Err(Exc::undef());
                    }
                    pmul8(a as u8, b as u8) as u64
                }
                (false, 0b10100) => if sa >= sb { a } else { b },
                (true, 0b10100) => if ua >= ub { a } else { b },
                (false, 0b10101) => if sa <= sb { a } else { b },
                (true, 0b10101) => if ua <= ub { a } else { b },
                (false, 0b10110) | (true, 0b10110) => {
                    // SQDMULH / SQRDMULH
                    let round = if u { 1i128 << (es - 1) } else { 0 };
                    let p = (2 * sa * sb + round) >> es;
                    sat_s(p, smin, smax, &mut sat)
                }
                (false, 0b10111) => a.wrapping_add(b),
                _ => return Err(Exc::undef()),
            };
            set_elem(&mut out, i, es, r);
        }
        if sat {
            self.fpsr |= 1 << 27;
        }
        Ok(out)
    }

    fn three_different(&mut self, q: bool, u: bool, size: u32, opcode: u32, rn: u32, rm: u32, rd: u32) -> R<()> {
        if size == 3 {
            return Err(Exc::undef());
        }
        let es = 8u32 << size;
        let wes = es * 2;
        let n = self.v[rn as usize];
        let m = self.v[rm as usize];
        let d = self.v[rd as usize];
        let half = if q { 64 / es as usize } else { 0 }; // element offset for "2" variants
        let lanes = 64 / es as usize;
        let mut out = 0u128;
        let ext = |v: u64, bits: u32| -> i128 { if u { v as i128 } else { sext(v, bits) as i64 as i128 } };
        let mut sat = false;
        match opcode {
            0b0000 | 0b0010 | 0b0101 | 0b0111 | 0b1000 | 0b1010 | 0b1100 | 0b1001 | 0b1011 | 0b1101 | 0b1110 => {
                // long: SADDL/SSUBL/SABAL/SABDL/SMLAL/SMLSL/SMULL/SQDMLAL/SQDMLSL/SQDMULL/PMULL
                for i in 0..lanes {
                    let a = ext(elem(n, half + i, es), es);
                    let b = ext(elem(m, half + i, es), es);
                    let acc = elem(d, i, wes) as i128;
                    let r: i128 = match opcode {
                        0b0000 => a + b,
                        0b0010 => a - b,
                        0b0101 => acc + (a - b).abs(),
                        0b0111 => (a - b).abs(),
                        0b1000 => acc + a * b,
                        0b1010 => acc - a * b,
                        0b1100 => a * b,
                        0b1001 | 0b1011 | 0b1101 => {
                            if u {
                                return Err(Exc::undef());
                            }
                            let lim = 1i128 << (wes - 1);
                            let p = sat_s_i(2 * a * b, -lim, lim - 1, &mut sat);
                            let sacc = sext(elem(d, i, wes), wes) as i64 as i128;
                            match opcode {
                                0b1001 => sat_s_i(sacc + p, -lim, lim - 1, &mut sat),
                                0b1011 => sat_s_i(sacc - p, -lim, lim - 1, &mut sat),
                                _ => p,
                            }
                        }
                        _ => {
                            // PMULL (8-bit -> 16-bit); 64-bit PMULL (crypto) not supported
                            if size != 0 || u {
                                return Err(Exc::undef());
                            }
                            pmull8(elem(n, half + i, 8) as u8, elem(m, half + i, 8) as u8) as i128
                        }
                    };
                    set_elem(&mut out, i, wes, r as u64);
                }
                if sat {
                    self.fpsr |= 1 << 27;
                }
                self.v[rd as usize] = out;
            }
            0b0001 | 0b0011 => {
                // SADDW / SSUBW (wide)
                for i in 0..lanes {
                    let a = elem(n, i, wes);
                    let b = ext(elem(m, half + i, es), es) as u64;
                    let r = if opcode == 1 { a.wrapping_add(b) } else { a.wrapping_sub(b) };
                    set_elem(&mut out, i, wes, r);
                }
                self.v[rd as usize] = out;
            }
            0b0100 | 0b0110 => {
                // ADDHN / SUBHN / RADDHN / RSUBHN
                let mut res = if q { self.v[rd as usize] & (u64::MAX as u128) } else { 0 };
                for i in 0..lanes {
                    let a = elem(n, i, wes) as u128;
                    let b = elem(m, i, wes) as u128;
                    let mut s = if opcode == 0b0100 { a.wrapping_add(b) } else { a.wrapping_sub(b) };
                    if u {
                        s = s.wrapping_add(1u128 << (es - 1));
                    }
                    set_elem(&mut res, half + i, es, (s >> es) as u64);
                }
                self.set_vreg_q(rd, res, q);
            }
            _ => return Err(Exc::undef()),
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn two_reg_misc(&mut self, q: bool, u: bool, size: u32, opcode: u32, rn: u32, rd: u32, scalar: bool) -> R<()> {
        let n = self.v[rn as usize];
        let d = self.v[rd as usize];
        let es = 8u32 << size;
        let lanes_for = |es: u32| -> usize { if scalar { 1 } else if q { (128 / es) as usize } else { (64 / es) as usize } };
        let mut sat = false;
        // FP-class opcodes (0b01100..=0b01111 with size<1>=1, and 0b10110.. / 0b11000..)
        let fp_class = opcode >= 0b11000 || (opcode >= 0b01100 && opcode <= 0b01111 && size >= 2) || opcode == 0b10110 || opcode == 0b10111;
        if fp_class {
            let sz = size & 1;
            let dbl = sz == 1;
            let hi = size >> 1 != 0;
            match (u, opcode) {
                (_, 0b10110) => {
                    // FCVTN/FCVTN2 (u=0) / FCVTXN (u=1): narrow double->single or single->half
                    let mut res = if q && !scalar { d & (u64::MAX as u128) } else { 0 };
                    let off = if q && !scalar { if dbl { 2 } else { 4 } } else { 0 };
                    let lanes = if scalar { 1 } else if dbl { 2 } else { 4 };
                    for i in 0..lanes {
                        if dbl {
                            let a = elem(n, i, 64);
                            let r = if u { self.fp_convert_odd(a) } else { self.fp_convert(a, 1, 0) };
                            set_elem(&mut res, off + i, 32, r);
                        } else {
                            if u {
                                return Err(Exc::undef());
                            }
                            let a = elem(n, i, 32);
                            let r = self.fp_convert(a, 0, 3);
                            set_elem(&mut res, off + i, 16, r);
                        }
                    }
                    if scalar {
                        self.v[rd as usize] = res;
                    } else {
                        self.set_vreg_q(rd, res, q);
                    }
                    return Ok(());
                }
                (false, 0b10111) => {
                    // FCVTL / FCVTL2: widen
                    let mut res = 0u128;
                    let lanes = if dbl { 2 } else { 4 };
                    let off = if q { lanes } else { 0 };
                    for i in 0..lanes {
                        if dbl {
                            let a = elem(n, off + i, 32);
                            set_elem(&mut res, i, 64, self.fp_convert(a, 0, 1));
                        } else {
                            let a = elem(n, off + i, 16);
                            set_elem(&mut res, i, 32, self.fp_convert(a, 3, 0));
                        }
                    }
                    self.v[rd as usize] = res;
                    return Ok(());
                }
                _ => {}
            }
            let fes = if dbl { 64 } else { 32 };
            if dbl && !q && !scalar {
                return Err(Exc::undef());
            }
            let lanes = lanes_for(fes);
            let mut out = 0u128;
            for i in 0..lanes {
                let a = elem(n, i, fes);
                let sb = sign_bit(dbl);
                let r: u64 = match (u, opcode, hi) {
                    (false, 0b11000, false) => self.fp_round_int(a, dbl, 0, false),
                    (false, 0b11000, true) => self.fp_round_int(a, dbl, 1, false),
                    (false, 0b11001, false) => self.fp_round_int(a, dbl, 2, false),
                    (false, 0b11001, true) => self.fp_round_int(a, dbl, 3, false),
                    (true, 0b11000, false) => self.fp_round_int(a, dbl, 4, false),
                    (true, 0b11001, false) => {
                        let rm = self.fpcr_rmode();
                        self.fp_round_int(a, dbl, rm, true)
                    }
                    (true, 0b11001, true) => {
                        let rm = self.fpcr_rmode();
                        self.fp_round_int(a, dbl, rm, false)
                    }
                    (_, 0b11010, false) => self.fp_to_int(a, dbl, 0, !u, fes, 0),
                    (_, 0b11010, true) => self.fp_to_int(a, dbl, 1, !u, fes, 0),
                    (_, 0b11011, false) => self.fp_to_int(a, dbl, 2, !u, fes, 0),
                    (_, 0b11011, true) => self.fp_to_int(a, dbl, 3, !u, fes, 0),
                    (_, 0b11100, false) => self.fp_to_int(a, dbl, 4, !u, fes, 0),
                    (_, 0b11101, false) => self.int_to_fp(a, !u, fes, dbl, 0),
                    (false, 0b11101, true) => self.fp_recip_estimate(a, dbl),
                    (true, 0b11101, true) => self.fp_rsqrt_estimate(a, dbl),
                    (false, 0b11111, true) => {
                        if !scalar {
                            return Err(Exc::undef());
                        }
                        self.fp_recpx(a, dbl)
                    }
                    (true, 0b11111, true) => self.fp_sqrt(a, dbl),
                    (false, 0b01100, true) => mask_of(self.fp_cmp_mask(a, 0, dbl, 2, false), fes),
                    (true, 0b01100, true) => mask_of(self.fp_cmp_mask(a, 0, dbl, 1, false), fes),
                    (false, 0b01101, true) => mask_of(self.fp_cmp_mask(a, 0, dbl, 0, false), fes),
                    (true, 0b01101, true) => mask_of(self.fp_cmp_mask(0, a, dbl, 1, false), fes),
                    (false, 0b01110, true) => mask_of(self.fp_cmp_mask(0, a, dbl, 2, false), fes),
                    (false, 0b01111, true) => a & !sb,
                    (true, 0b01111, true) => a ^ sb,
                    _ => return Err(Exc::undef()),
                };
                set_elem(&mut out, i, fes, r);
            }
            if scalar {
                self.v[rd as usize] = out;
            } else {
                self.set_vreg_q(rd, out, q);
            }
            return Ok(());
        }
        // Integer two-reg misc
        match (u, opcode) {
            (_, 0b00000) | (false, 0b00001) => {
                // REV64 / REV32 / REV16
                let container = match (u, opcode) {
                    (false, 0) => 64,
                    (true, 0) => 32,
                    _ => 16,
                };
                if es >= container || scalar {
                    return Err(Exc::undef());
                }
                let per = (container / es) as usize;
                let lanes = lanes_for(es);
                let mut out = 0u128;
                for i in 0..lanes {
                    let base = (i / per) * per;
                    let j = base + (per - 1 - (i - base));
                    set_elem(&mut out, i, es, elem(n, j, es));
                }
                self.set_vreg_q(rd, out, q);
            }
            (_, 0b00010) | (_, 0b00110) => {
                // SADDLP/UADDLP/SADALP/UADALP
                if size == 3 {
                    return Err(Exc::undef());
                }
                let wes = es * 2;
                let lanes = lanes_for(wes);
                let mut out = 0u128;
                for i in 0..lanes {
                    let a = elem(n, 2 * i, es);
                    let b = elem(n, 2 * i + 1, es);
                    let (a, b) = if u { (a, b) } else { (sext(a, es), sext(b, es)) };
                    let mut s = a.wrapping_add(b);
                    if opcode == 0b00110 {
                        s = s.wrapping_add(elem(d, i, wes));
                    }
                    set_elem(&mut out, i, wes, s);
                }
                self.set_vreg_q(rd, out, q);
            }
            (_, 0b00100) => {
                // CLS / CLZ
                let lanes = lanes_for(es);
                let mut out = 0u128;
                for i in 0..lanes {
                    let a = elem(n, i, es);
                    let r = if u {
                        (a << (64 - es)).leading_zeros().min(es) as u64
                    } else {
                        let s = sext(a, es) as i64;
                        let p = if s < 0 { !s } else { s } as u64;
                        (p.leading_zeros() - (64 - es) - 1) as u64
                    };
                    set_elem(&mut out, i, es, r);
                }
                self.set_vreg_q(rd, out, q);
            }
            (false, 0b00101) => {
                // CNT
                if size != 0 {
                    return Err(Exc::undef());
                }
                let lanes = lanes_for(8);
                let mut out = 0u128;
                for i in 0..lanes {
                    set_elem(&mut out, i, 8, elem(n, i, 8).count_ones() as u64);
                }
                self.set_vreg_q(rd, out, q);
            }
            (true, 0b00101) => {
                // NOT / RBIT
                let r = match size {
                    0 => !n,
                    1 => {
                        let mut out = 0u128;
                        for i in 0..16 {
                            set_elem(&mut out, i, 8, (elem(n, i, 8) as u8).reverse_bits() as u64);
                        }
                        out
                    }
                    _ => return Err(Exc::undef()),
                };
                self.set_vreg_q(rd, r, q);
            }
            (_, 0b00011) | (_, 0b00111) | (_, 0b01000) | (_, 0b01001) | (false, 0b01010) | (_, 0b01011) => {
                if size == 3 && !q && !scalar {
                    return Err(Exc::undef());
                }
                let lanes = lanes_for(es);
                let smin = -(1i128 << (es - 1));
                let smax = (1i128 << (es - 1)) - 1;
                let mut out = 0u128;
                for i in 0..lanes {
                    let a = elem(n, i, es);
                    let sa = sext(a, es) as i64 as i128;
                    let r: u64 = match (u, opcode) {
                        (false, 0b00011) => {
                            // SUQADD
                            let dv = sext(elem(d, i, es), es) as i64 as i128;
                            sat_s(dv + a as i128, smin, smax, &mut sat)
                        }
                        (true, 0b00011) => {
                            // USQADD
                            let dv = elem(d, i, es) as i128;
                            sat_u(dv + sa, (1u128 << es) - 1, &mut sat)
                        }
                        (false, 0b00111) => sat_s(sa.abs(), smin, smax, &mut sat),
                        (true, 0b00111) => sat_s(-sa, smin, smax, &mut sat),
                        (false, 0b01000) => mask_of(sa > 0, es),
                        (true, 0b01000) => mask_of(sa >= 0, es),
                        (false, 0b01001) => mask_of(sa == 0, es),
                        (true, 0b01001) => mask_of(sa <= 0, es),
                        (false, 0b01010) => mask_of(sa < 0, es),
                        (false, 0b01011) => sa.unsigned_abs() as u64,
                        (true, 0b01011) => (-sa) as u64,
                        _ => return Err(Exc::undef()),
                    };
                    set_elem(&mut out, i, es, r);
                }
                if scalar {
                    self.v[rd as usize] = out;
                } else {
                    self.set_vreg_q(rd, out, q);
                }
            }
            (_, 0b10010) | (_, 0b10100) => {
                // XTN / SQXTN / UQXTN / SQXTUN (narrow)
                if size == 3 {
                    return Err(Exc::undef());
                }
                let wes = es * 2;
                let lanes = if scalar { 1 } else { (64 / es) as usize };
                let off = if q && !scalar { lanes } else { 0 };
                let mut res = if q && !scalar { d & (u64::MAX as u128) } else { 0 };
                for i in 0..lanes {
                    let a = elem(n, i, wes);
                    let r = match (u, opcode) {
                        (false, 0b10010) => {
                            if scalar {
                                return Err(Exc::undef());
                            }
                            a
                        }
                        (true, 0b10010) => {
                            // SQXTUN
                            let s = sext(a, wes) as i64 as i128;
                            sat_u(s, (1u128 << es) - 1, &mut sat)
                        }
                        (false, _) => {
                            let s = sext(a, wes) as i64 as i128;
                            sat_s(s, -(1i128 << (es - 1)), (1i128 << (es - 1)) - 1, &mut sat)
                        }
                        (true, _) => sat_u(a as i128, (1u128 << es) - 1, &mut sat),
                    };
                    set_elem(&mut res, off + i, es, r);
                }
                if scalar {
                    self.v[rd as usize] = res;
                } else {
                    self.set_vreg_q(rd, res, q);
                }
            }
            (true, 0b10011) => {
                // SHLL / SHLL2
                if size == 3 || scalar {
                    return Err(Exc::undef());
                }
                let wes = es * 2;
                let lanes = (64 / es) as usize;
                let off = if q { lanes } else { 0 };
                let mut out = 0u128;
                for i in 0..lanes {
                    set_elem(&mut out, i, wes, elem(n, off + i, es) << es);
                }
                self.v[rd as usize] = out;
            }
            _ => return Err(Exc::undef()),
        }
        if sat {
            self.fpsr |= 1 << 27;
        }
        Ok(())
    }

    /// FCVTXN: double -> single with round-to-odd
    fn fp_convert_odd(&mut self, a: u64) -> u64 {
        if is_nan(a, true) {
            return self.fp_convert(a, 1, 0);
        }
        let a = self.fz_in(a, true);
        let r = Rnd { mode: 5, ..self.rnd() };
        let mut fl = 0;
        let out = sf::convert(a, sf::D, sf::S, r, &mut fl);
        self.fp_raise(fl);
        out
    }

    fn across_lanes(&mut self, q: bool, u: bool, size: u32, opcode: u32, rn: u32, rd: u32) -> R<()> {
        let n = self.v[rn as usize];
        if opcode == 0b01100 || opcode == 0b01111 {
            // FMAXNMV/FMINNMV/FMAXV/FMINV (single precision, Q=1 only)
            if !u || size & 1 != 0 || !q {
                return Err(Exc::undef());
            }
            let min = size >> 1 != 0;
            let op = match (opcode, min) {
                (0b01100, false) => Fop::MaxNm,
                (0b01100, true) => Fop::MinNm,
                (_, false) => Fop::Max,
                _ => Fop::Min,
            };
            let a = self.fp_bin(op, elem(n, 0, 32), elem(n, 1, 32), false);
            let b = self.fp_bin(op, elem(n, 2, 32), elem(n, 3, 32), false);
            let r = self.fp_bin(op, a, b, false);
            self.v[rd as usize] = r as u128;
            return Ok(());
        }
        let es = 8u32 << size;
        if size == 3 || (size == 2 && !q) {
            return Err(Exc::undef());
        }
        let lanes = if q { 128 / es } else { 64 / es } as usize;
        match opcode {
            0b00011 => {
                // SADDLV / UADDLV
                let mut s: i128 = 0;
                for i in 0..lanes {
                    let a = elem(n, i, es);
                    s += if u { a as i128 } else { sext(a, es) as i64 as i128 };
                }
                self.v[rd as usize] = (s as u64 & umask(es * 2)) as u128;
            }
            0b01010 | 0b11010 => {
                let max = opcode == 0b01010;
                let mut best = elem(n, 0, es);
                for i in 1..lanes {
                    let a = elem(n, i, es);
                    let better = if u {
                        if max { a > best } else { a < best }
                    } else {
                        let (sa, sb) = (sext(a, es) as i64, sext(best, es) as i64);
                        if max { sa > sb } else { sa < sb }
                    };
                    if better {
                        best = a;
                    }
                }
                self.v[rd as usize] = best as u128;
            }
            0b11011 if !u => {
                let mut s = 0u64;
                for i in 0..lanes {
                    s = s.wrapping_add(elem(n, i, es));
                }
                self.v[rd as usize] = (s & umask(es)) as u128;
            }
            _ => return Err(Exc::undef()),
        }
        Ok(())
    }

    fn simd_copy(&mut self, inst: u32, q: bool, op: bool, rn: u32, rd: u32) -> R<()> {
        let imm5 = (inst >> 16) & 0x1f;
        let imm4 = (inst >> 11) & 0xf;
        let sz = imm5.trailing_zeros();
        if sz > 3 {
            return Err(Exc::undef());
        }
        let es = 8u32 << sz;
        let idx = (imm5 >> (sz + 1)) as usize;
        if op {
            // INS (element)
            if !q {
                return Err(Exc::undef());
            }
            let src_idx = (imm4 >> sz) as usize;
            let v = elem(self.v[rn as usize], src_idx, es);
            let mut dv = self.v[rd as usize];
            set_elem(&mut dv, idx, es, v);
            self.v[rd as usize] = dv;
            return Ok(());
        }
        match imm4 {
            0b0000 => {
                // DUP (element)
                if sz == 3 && !q {
                    return Err(Exc::undef());
                }
                let v = elem(self.v[rn as usize], idx, es);
                let lanes = if q { 128 / es } else { 64 / es } as usize;
                let mut out = 0u128;
                for i in 0..lanes {
                    set_elem(&mut out, i, es, v);
                }
                self.set_vreg_q(rd, out, q);
            }
            0b0001 => {
                // DUP (general)
                if sz == 3 && !q {
                    return Err(Exc::undef());
                }
                let v = self.xr(rn);
                let lanes = if q { 128 / es } else { 64 / es } as usize;
                let mut out = 0u128;
                for i in 0..lanes {
                    set_elem(&mut out, i, es, v);
                }
                self.set_vreg_q(rd, out, q);
            }
            0b0011 => {
                // INS (general)
                if !q {
                    return Err(Exc::undef());
                }
                let v = self.xr(rn);
                let mut dv = self.v[rd as usize];
                set_elem(&mut dv, idx, es, v);
                self.v[rd as usize] = dv;
            }
            0b0101 | 0b0111 => {
                // SMOV / UMOV
                let v = elem(self.v[rn as usize], idx, es);
                let r = if imm4 == 0b0101 {
                    let s = sext(v, es);
                    if q { s } else { s & 0xffff_ffff }
                } else {
                    v
                };
                self.wx(rd, r);
            }
            _ => return Err(Exc::undef()),
        }
        Ok(())
    }

    fn mod_imm(&mut self, inst: u32, q: bool, op: bool, rd: u32) -> R<()> {
        let cmode = (inst >> 12) & 0xf;
        let o2 = (inst >> 11) & 1;
        if o2 != 0 {
            return Err(Exc::undef());
        }
        let imm8 = (((inst >> 16) & 7) << 5) | ((inst >> 5) & 0x1f);
        let imm8u = imm8 as u64;
        let rep32 = |x: u64| -> u64 { x | (x << 32) };
        let rep16 = |x: u64| -> u64 { x | (x << 16) | (x << 32) | (x << 48) };
        let imm64: u64 = match cmode >> 1 {
            0 => rep32(imm8u),
            1 => rep32(imm8u << 8),
            2 => rep32(imm8u << 16),
            3 => rep32(imm8u << 24),
            4 => rep16(imm8u),
            5 => rep16(imm8u << 8),
            6 => {
                if cmode & 1 == 0 {
                    rep32((imm8u << 8) | 0xff)
                } else {
                    rep32((imm8u << 16) | 0xffff)
                }
            }
            _ => {
                if cmode & 1 == 0 {
                    if !op {
                        imm8u * 0x0101_0101_0101_0101
                    } else {
                        let mut r = 0u64;
                        for i in 0..8 {
                            if (imm8 >> i) & 1 != 0 {
                                r |= 0xffu64 << (8 * i);
                            }
                        }
                        r
                    }
                } else if !op {
                    rep32(vfp_expand_imm(imm8, false))
                } else {
                    if !q {
                        return Err(Exc::undef());
                    }
                    vfp_expand_imm(imm8, true)
                }
            }
        };
        let imm = (imm64 as u128) | ((imm64 as u128) << 64);
        let d = self.v[rd as usize];
        let is_orr_bic = cmode < 12 && cmode & 1 == 1;
        let r = if is_orr_bic {
            if op { d & !imm } else { d | imm }
        } else if op && cmode != 14 && cmode != 15 {
            !imm // MVNI
        } else {
            imm
        };
        self.set_vreg_q(rd, r, q);
        Ok(())
    }

    fn shift_imm(&mut self, inst: u32, q: bool, u: bool, rn: u32, rd: u32, scalar: bool) -> R<()> {
        let immh = (inst >> 19) & 0xf;
        let immb = (inst >> 16) & 7;
        let opcode = (inst >> 11) & 0x1f;
        if immh == 0 {
            return Err(Exc::undef());
        }
        let hb = 31 - immh.leading_zeros(); // 0..3
        let es = 8u32 << hb;
        let immhb = (immh << 3) | immb;
        let rshift = 2 * es - immhb;
        let lshift = immhb - es;
        let n = self.v[rn as usize];
        let d = self.v[rd as usize];
        let mut sat = false;
        if hb == 3 && !q && !scalar {
            return Err(Exc::undef());
        }
        let lanes = if scalar { 1 } else if q { 128 / es } else { 64 / es } as usize;
        match opcode {
            0b00000 | 0b00010 | 0b00100 | 0b00110 | 0b01010 | 0b01000 | 0b01100 | 0b01110 => {
                let mut out = 0u128;
                for i in 0..lanes {
                    let a = elem(n, i, es);
                    let dv = elem(d, i, es);
                    let r = match (u, opcode) {
                        (_, 0b00000) | (_, 0b00010) | (_, 0b00100) | (_, 0b00110) => {
                            let round = opcode & 0b00100 != 0;
                            let accumulate = opcode & 0b00010 != 0;
                            let sh = rshift_round(a, rshift, es, !u, round);
                            if accumulate { dv.wrapping_add(sh) } else { sh }
                        }
                        (false, 0b01010) => a << lshift,
                        (true, 0b01010) => {
                            // SLI
                            let m = umask(es) << lshift & umask(es);
                            (dv & !m) | ((a << lshift) & m)
                        }
                        (true, 0b01000) => {
                            // SRI
                            if rshift >= es {
                                dv
                            } else {
                                let m = umask(es) >> rshift;
                                (dv & !m) | ((a >> rshift) & m)
                            }
                        }
                        (true, 0b01100) => qshl_imm(a, lshift, es, true, false, &mut sat), // SQSHLU
                        (false, 0b01110) => qshl_imm(a, lshift, es, true, true, &mut sat),
                        (true, 0b01110) => qshl_imm(a, lshift, es, false, false, &mut sat),
                        _ => return Err(Exc::undef()),
                    };
                    set_elem(&mut out, i, es, r);
                }
                if scalar {
                    self.v[rd as usize] = out;
                } else {
                    self.set_vreg_q(rd, out, q);
                }
            }
            0b10000 | 0b10001 | 0b10010 | 0b10011 => {
                // SHRN/RSHRN/SQSHRN/SQRSHRN/SQSHRUN/SQRSHRUN/UQSHRN/UQRSHRN (narrowing)
                if hb == 3 {
                    return Err(Exc::undef());
                }
                let wes = es * 2;
                let rs = 2 * es - immhb; // shift relative to narrow esize... (immh encodes narrow esize)
                let nl = if scalar { 1 } else { (64 / es) as usize };
                let off = if q && !scalar { nl } else { 0 };
                let mut res = if q && !scalar { d & (u64::MAX as u128) } else { 0 };
                let round = opcode & 1 != 0;
                for i in 0..nl {
                    let a = elem(n, i, wes);
                    let r = match (u, opcode >> 1) {
                        (false, 0b1000) => {
                            if scalar {
                                return Err(Exc::undef());
                            }
                            rshift_round(a, rs, wes, false, round)
                        }
                        (true, 0b1000) => {
                            // SQSHRUN / SQRSHRUN
                            let s = rshift_round_i(a, rs, wes, true, round);
                            sat_u(s, (1u128 << es) - 1, &mut sat)
                        }
                        (false, _) => {
                            let s = rshift_round_i(a, rs, wes, true, round);
                            sat_s(s, -(1i128 << (es - 1)), (1i128 << (es - 1)) - 1, &mut sat)
                        }
                        (true, _) => {
                            let s = rshift_round_i(a, rs, wes, false, round);
                            sat_u(s, (1u128 << es) - 1, &mut sat)
                        }
                    };
                    set_elem(&mut res, off + i, es, r);
                }
                if scalar {
                    self.v[rd as usize] = res;
                } else {
                    self.set_vreg_q(rd, res, q);
                }
            }
            0b10100 => {
                // SSHLL / USHLL (SXTL/UXTL)
                if hb == 3 || scalar {
                    return Err(Exc::undef());
                }
                let wes = es * 2;
                let nl = (64 / es) as usize;
                let off = if q { nl } else { 0 };
                let mut out = 0u128;
                for i in 0..nl {
                    let a = elem(n, off + i, es);
                    let a = if u { a } else { sext(a, es) };
                    set_elem(&mut out, i, wes, a << lshift);
                }
                self.v[rd as usize] = out;
            }
            0b11100 | 0b11111 => {
                // SCVTF/UCVTF (fixed) / FCVTZS/FCVTZU (fixed)
                if es < 32 {
                    return Err(Exc::undef());
                }
                let dbl = es == 64;
                let fbits = rshift;
                let mut out = 0u128;
                for i in 0..lanes {
                    let a = elem(n, i, es);
                    let r = if opcode == 0b11100 {
                        self.int_to_fp(a, !u, es, dbl, fbits)
                    } else {
                        self.fp_to_int(a, dbl, 3, !u, es, fbits)
                    };
                    set_elem(&mut out, i, es, r);
                }
                if scalar {
                    self.v[rd as usize] = out;
                } else {
                    self.set_vreg_q(rd, out, q);
                }
            }
            _ => return Err(Exc::undef()),
        }
        if sat {
            self.fpsr |= 1 << 27;
        }
        Ok(())
    }

    fn by_element(&mut self, inst: u32, q: bool, u: bool, rn: u32, rd: u32, scalar: bool) -> R<()> {
        let size = (inst >> 22) & 3;
        let l = (inst >> 21) & 1;
        let mbit = (inst >> 20) & 1;
        let rm4 = (inst >> 16) & 0xf;
        let opcode = (inst >> 12) & 0xf;
        let h = (inst >> 11) & 1;
        let n = self.v[rn as usize];
        let d = self.v[rd as usize];
        let fp_op = matches!((u, opcode), (false, 0b0001) | (false, 0b0101) | (false, 0b1001) | (true, 0b1001));
        if fp_op {
            if size < 2 {
                return Err(Exc::undef());
            }
            let dbl = size == 3;
            let (idx, rm) = if dbl {
                if l != 0 {
                    return Err(Exc::undef());
                }
                (h as usize, (mbit << 4) | rm4)
            } else {
                (((h << 1) | l) as usize, (mbit << 4) | rm4)
            };
            if dbl && !q && !scalar {
                return Err(Exc::undef());
            }
            let es = if dbl { 64 } else { 32 };
            let b = elem(self.v[rm as usize], idx, es);
            let lanes = if scalar { 1 } else if q { 128 / es } else { 64 / es } as usize;
            let mut out = 0u128;
            for i in 0..lanes {
                let a = elem(n, i, es);
                let r = match (u, opcode) {
                    (false, 0b0001) => self.fp_muladd(elem(d, i, es), a, b, false, false, dbl),
                    (false, 0b0101) => self.fp_muladd(elem(d, i, es), a, b, false, true, dbl),
                    (false, 0b1001) => self.fp_bin(Fop::Mul, a, b, dbl),
                    _ => self.fp_bin(Fop::MulX, a, b, dbl),
                };
                set_elem(&mut out, i, es, r);
            }
            if scalar {
                self.v[rd as usize] = out;
            } else {
                self.set_vreg_q(rd, out, q);
            }
            return Ok(());
        }
        // Integer by element
        let (idx, rm, es) = match size {
            1 => ((((h << 2) | (l << 1) | mbit) as usize), rm4, 16u32),
            2 => ((((h << 1) | l) as usize), (mbit << 4) | rm4, 32u32),
            _ => return Err(Exc::undef()),
        };
        let b_raw = elem(self.v[rm as usize], idx, es);
        let mut sat = false;
        match (u, opcode) {
            (false, 0b1000) | (true, 0b0000) | (true, 0b0100) | (false, 0b1100) | (false, 0b1101) => {
                let lanes = if scalar { 1 } else if q { 128 / es } else { 64 / es } as usize;
                let smin = -(1i128 << (es - 1));
                let smax = (1i128 << (es - 1)) - 1;
                let mut out = 0u128;
                for i in 0..lanes {
                    let a = elem(n, i, es);
                    let dv = elem(d, i, es);
                    let r = match (u, opcode) {
                        (false, 0b1000) => {
                            if scalar {
                                return Err(Exc::undef());
                            }
                            a.wrapping_mul(b_raw)
                        }
                        (true, 0b0000) => dv.wrapping_add(a.wrapping_mul(b_raw)),
                        (true, 0b0100) => dv.wrapping_sub(a.wrapping_mul(b_raw)),
                        _ => {
                            let sa = sext(a, es) as i64 as i128;
                            let sb = sext(b_raw, es) as i64 as i128;
                            let round = if opcode == 0b1101 { 1i128 << (es - 1) } else { 0 };
                            sat_s((2 * sa * sb + round) >> es, smin, smax, &mut sat)
                        }
                    };
                    set_elem(&mut out, i, es, r);
                }
                if scalar {
                    self.v[rd as usize] = out;
                } else {
                    self.set_vreg_q(rd, out, q);
                }
            }
            (_, 0b0010) | (_, 0b0110) | (_, 0b1010) | (false, 0b0011) | (false, 0b0111) | (false, 0b1011) => {
                // [SU]MLAL / [SU]MLSL / [SU]MULL / SQDMLAL / SQDMLSL / SQDMULL (by element)
                let wes = es * 2;
                let nl = if scalar { 1 } else { (64 / es) as usize };
                let off = if q && !scalar { nl } else { 0 };
                let ext = |v: u64| -> i128 { if u { v as i128 } else { sext(v, es) as i64 as i128 } };
                let b = ext(b_raw);
                let mut out = 0u128;
                let lim = 1i128 << (wes - 1);
                for i in 0..nl {
                    let a = ext(elem(n, off + i, es));
                    let acc = elem(d, i, wes) as i128;
                    let sacc = sext(elem(d, i, wes), wes) as i64 as i128;
                    let r: i128 = match opcode {
                        0b0010 => acc + a * b,
                        0b0110 => acc - a * b,
                        0b1010 => a * b,
                        0b0011 => sat_s_i(sacc + sat_s_i(2 * a * b, -lim, lim - 1, &mut sat), -lim, lim - 1, &mut sat),
                        0b0111 => sat_s_i(sacc - sat_s_i(2 * a * b, -lim, lim - 1, &mut sat), -lim, lim - 1, &mut sat),
                        _ => sat_s_i(2 * a * b, -lim, lim - 1, &mut sat),
                    };
                    set_elem(&mut out, i, wes, r as u64);
                }
                self.v[rd as usize] = out;
            }
            _ => return Err(Exc::undef()),
        }
        if sat {
            self.fpsr |= 1 << 27;
        }
        Ok(())
    }

    fn permute(&mut self, inst: u32, q: bool, rn: u32, rm: u32, rd: u32) -> R<()> {
        let size = (inst >> 22) & 3;
        let opcode = (inst >> 12) & 7;
        if size == 3 && !q {
            return Err(Exc::undef());
        }
        let es = 8u32 << size;
        let lanes = if q { 128 / es } else { 64 / es } as usize;
        let n = self.v[rn as usize];
        let m = self.v[rm as usize];
        let mut out = 0u128;
        let half = lanes / 2;
        for i in 0..lanes {
            let v = match opcode {
                0b001 | 0b101 => {
                    // UZP1 / UZP2
                    let part = (opcode >> 2) as usize;
                    let j = 2 * i + part;
                    if j < lanes { elem(n, j, es) } else { elem(m, j - lanes, es) }
                }
                0b010 | 0b110 => {
                    // TRN1 / TRN2
                    let part = (opcode >> 2) as usize;
                    let base = i & !1;
                    if i & 1 == 0 { elem(n, base + part, es) } else { elem(m, base + part, es) }
                }
                0b011 | 0b111 => {
                    // ZIP1 / ZIP2
                    let part = (opcode >> 2) as usize;
                    let j = part * half + i / 2;
                    if i & 1 == 0 { elem(n, j, es) } else { elem(m, j, es) }
                }
                _ => return Err(Exc::undef()),
            };
            set_elem(&mut out, i, es, v);
        }
        self.set_vreg_q(rd, out, q);
        Ok(())
    }

    // -----------------------------------------------------------------------------------------
    // Advanced SIMD — scalar
    // -----------------------------------------------------------------------------------------

    fn simd_scalar(&mut self, inst: u32) -> R<()> {
        let u = (inst >> 29) & 1 != 0;
        let rd = inst & 31;
        let rn = (inst >> 5) & 31;
        let rm = (inst >> 16) & 31;
        if inst & 0xdf20_0400 == 0x5e20_0400 {
            // scalar three same
            let size = (inst >> 22) & 3;
            let opcode = (inst >> 11) & 0x1f;
            let fp = opcode >= 0b11000;
            if !fp && size != 3 && !matches!(opcode, 0b00001 | 0b00101 | 0b01001 | 0b01011 | 0b10110) {
                return Err(Exc::undef());
            }
            let r = self.three_same(true, u, size, opcode, rn, rm, rd, true)?;
            let es = if fp { if size & 1 != 0 { 64 } else { 32 } } else { 8 << size };
            self.v[rd as usize] = r & (umask(es) as u128);
            return Ok(());
        }
        if inst & 0xdf3e_0c00 == 0x5e20_0800 {
            let size = (inst >> 22) & 3;
            let opcode = (inst >> 12) & 0x1f;
            return self.two_reg_misc(true, u, size, opcode, rn, rd, true);
        }
        if inst & 0xdf3e_0c00 == 0x5e30_0800 {
            // scalar pairwise
            let size = (inst >> 22) & 3;
            let opcode = (inst >> 12) & 0x1f;
            let n = self.v[rn as usize];
            if !u && opcode == 0b11011 && size == 3 {
                self.v[rd as usize] = (elem(n, 0, 64).wrapping_add(elem(n, 1, 64))) as u128;
                return Ok(());
            }
            if u {
                let dbl = size & 1 != 0;
                let es = if dbl { 64 } else { 32 };
                let min = size >> 1 != 0;
                let op = match (opcode, min) {
                    (0b01100, false) => Fop::MaxNm,
                    (0b01100, true) => Fop::MinNm,
                    (0b01101, false) => Fop::Add,
                    (0b01111, false) => Fop::Max,
                    (0b01111, true) => Fop::Min,
                    _ => return Err(Exc::undef()),
                };
                let r = self.fp_bin(op, elem(n, 0, es), elem(n, 1, es), dbl);
                self.v[rd as usize] = r as u128;
                return Ok(());
            }
            return Err(Exc::undef());
        }
        if inst & 0xdfe0_8400 == 0x5e00_0400 {
            // scalar DUP (element)
            if u || (inst >> 11) & 0xf != 0 {
                return Err(Exc::undef());
            }
            let imm5 = (inst >> 16) & 0x1f;
            let sz = imm5.trailing_zeros();
            if sz > 3 {
                return Err(Exc::undef());
            }
            let es = 8u32 << sz;
            let idx = (imm5 >> (sz + 1)) as usize;
            self.v[rd as usize] = elem(self.v[rn as usize], idx, es) as u128;
            return Ok(());
        }
        if inst & 0xdf80_0400 == 0x5f00_0400 {
            // scalar shift by immediate
            let immh = (inst >> 19) & 0xf;
            let opcode = (inst >> 11) & 0x1f;
            let narrowing = (0b10000..=0b10011).contains(&opcode);
            let fixed = opcode == 0b11100 || opcode == 0b11111;
            if !narrowing && !fixed && (immh >> 3) == 0 && !matches!(opcode, 0b01110 | 0b01100) {
                return Err(Exc::undef());
            }
            return self.shift_imm(inst, true, u, rn, rd, true);
        }
        if inst & 0xdf00_0400 == 0x5f00_0000 {
            return self.by_element(inst, true, u, rn, rd, true);
        }
        if inst & 0xdf20_0c00 == 0x5e20_0000 {
            // scalar three different: SQDMLAL / SQDMLSL / SQDMULL
            let size = (inst >> 22) & 3;
            let opcode = (inst >> 12) & 0xf;
            if u || !(size == 1 || size == 2) || !matches!(opcode, 0b1001 | 0b1011 | 0b1101) {
                return Err(Exc::undef());
            }
            let es = 8u32 << size;
            let wes = es * 2;
            let a = sext(elem(self.v[rn as usize], 0, es), es) as i64 as i128;
            let b = sext(elem(self.v[rm as usize], 0, es), es) as i64 as i128;
            let lim = 1i128 << (wes - 1);
            let mut sat = false;
            let p = sat_s_i(2 * a * b, -lim, lim - 1, &mut sat);
            let acc = sext(elem(self.v[rd as usize], 0, wes), wes) as i64 as i128;
            let r = match opcode {
                0b1001 => sat_s_i(acc + p, -lim, lim - 1, &mut sat),
                0b1011 => sat_s_i(acc - p, -lim, lim - 1, &mut sat),
                _ => p,
            };
            if sat {
                self.fpsr |= 1 << 27;
            }
            self.v[rd as usize] = (r as u64 & umask(wes)) as u128;
            return Ok(());
        }
        Err(Exc::undef())
    }

    // -----------------------------------------------------------------------------------------
    // Advanced SIMD — load/store structures
    // -----------------------------------------------------------------------------------------

    pub(crate) fn simd_ldst_struct(&mut self, inst: u32) -> R<()> {
        let q = (inst >> 30) & 1 != 0;
        let post = (inst >> 23) & 1 != 0;
        let single = (inst >> 24) & 1 != 0;
        let load = (inst >> 22) & 1 != 0;
        let rm = (inst >> 16) & 31;
        let rn = (inst >> 5) & 31;
        let rt = inst & 31;
        if !post && rm != 0 {
            return Err(Exc::undef());
        }
        let base = self.xsp(rn);
        let el = self.el;
        let total: u64;
        if !single {
            let opcode = (inst >> 12) & 0xf;
            let size = (inst >> 10) & 3;
            let (rpt, selem) = match opcode {
                0b0000 => (1usize, 4usize),
                0b0010 => (4, 1),
                0b0100 => (1, 3),
                0b0110 => (3, 1),
                0b0111 => (1, 1),
                0b1000 => (1, 2),
                0b1010 => (2, 1),
                _ => return Err(Exc::undef()),
            };
            if size == 3 && !q && selem != 1 {
                return Err(Exc::undef());
            }
            let es = 8u32 << size;
            let ebytes = (es / 8) as u64;
            let lanes = if q { 128 / es } else { 64 / es } as usize;
            let regbytes = if q { 16 } else { 8 };
            total = (rpt * selem * regbytes) as u64;
            if !load {
                self.probe_write(base, total as usize, el)?;
            }
            let mut addr = base;
            if selem == 1 {
                // LD1/ST1 multiple registers: whole-register contiguous transfers
                for r in 0..rpt {
                    let t = ((rt as usize) + r) % 32;
                    if load {
                        let v = self.vread128(addr, regbytes, el)?;
                        self.v[t] = v;
                    } else {
                        let v = self.v[t];
                        self.vwrite128(addr, regbytes, v, el)?;
                    }
                    addr = addr.wrapping_add(regbytes as u64);
                }
            } else {
                let mut regs = [0u128; 4];
                for (s, reg) in regs.iter_mut().enumerate().take(selem) {
                    *reg = if load { 0 } else { self.v[((rt as usize) + s) % 32] };
                }
                for e in 0..lanes {
                    for (s, reg) in regs.iter_mut().enumerate().take(selem) {
                        if load {
                            let v = self.vread(addr, ebytes as usize, el)?;
                            set_elem(reg, e, es, v);
                        } else {
                            let v = elem(*reg, e, es);
                            self.vwrite(addr, ebytes as usize, v, el)?;
                        }
                        addr = addr.wrapping_add(ebytes);
                        let _ = s;
                    }
                }
                if load {
                    for (s, reg) in regs.iter().enumerate().take(selem) {
                        self.v[((rt as usize) + s) % 32] = *reg;
                    }
                }
            }
        } else {
            let opcode = (inst >> 13) & 7;
            let s = (inst >> 12) & 1;
            let size = (inst >> 10) & 3;
            let r = (inst >> 21) & 1;
            let selem = ((((opcode & 1) << 1) | r) + 1) as usize;
            let mut scale = opcode >> 1;
            let mut replicate = false;
            let mut index: usize = 0;
            match scale {
                3 => {
                    if !load || s != 0 {
                        return Err(Exc::undef());
                    }
                    scale = size;
                    replicate = true;
                }
                0 => index = (((q as u32) << 3) | (s << 2) | size) as usize,
                1 => {
                    if size & 1 != 0 {
                        return Err(Exc::undef());
                    }
                    index = (((q as u32) << 2) | (s << 1) | (size >> 1)) as usize;
                }
                _ => {
                    if size & 2 != 0 {
                        return Err(Exc::undef());
                    }
                    if size & 1 == 0 {
                        index = (((q as u32) << 1) | s) as usize;
                    } else {
                        if s != 0 {
                            return Err(Exc::undef());
                        }
                        index = q as usize;
                        scale = 3;
                    }
                }
            }
            let es = 8u32 << scale;
            let ebytes = (es / 8) as u64;
            total = selem as u64 * ebytes;
            if !load {
                self.probe_write(base, total as usize, el)?;
            }
            let mut addr = base;
            if replicate {
                let lanes = if q { 128 / es } else { 64 / es } as usize;
                let mut vals = [0u64; 4];
                for v in vals.iter_mut().take(selem) {
                    *v = self.vread(addr, ebytes as usize, el)?;
                    addr = addr.wrapping_add(ebytes);
                }
                for (k, v) in vals.iter().enumerate().take(selem) {
                    let mut out = 0u128;
                    for i in 0..lanes {
                        set_elem(&mut out, i, es, *v);
                    }
                    let t = ((rt as usize) + k) % 32;
                    self.set_vreg_q(t as u32, out, q);
                }
            } else {
                let mut vals = [0u64; 4];
                if load {
                    for v in vals.iter_mut().take(selem) {
                        *v = self.vread(addr, ebytes as usize, el)?;
                        addr = addr.wrapping_add(ebytes);
                    }
                    for (k, v) in vals.iter().enumerate().take(selem) {
                        let t = ((rt as usize) + k) % 32;
                        let mut reg = self.v[t];
                        set_elem(&mut reg, index, es, *v);
                        self.v[t] = reg;
                    }
                } else {
                    for k in 0..selem {
                        let t = ((rt as usize) + k) % 32;
                        let v = elem(self.v[t], index, es);
                        self.vwrite(addr, ebytes as usize, v, el)?;
                        addr = addr.wrapping_add(ebytes);
                    }
                }
            }
        }
        if post {
            let off = if rm == 31 { total } else { self.xr(rm) };
            self.x[rn as usize] = base.wrapping_add(off);
        }
        Ok(())
    }
}

#[inline(always)]
fn mask_of(b: bool, es: u32) -> u64 {
    if b { umask(es) } else { 0 }
}

#[inline]
fn sat_s(v: i128, lo: i128, hi: i128, sat: &mut bool) -> u64 {
    if v < lo {
        *sat = true;
        lo as u64
    } else if v > hi {
        *sat = true;
        hi as u64
    } else {
        v as u64
    }
}

#[inline]
fn sat_s_i(v: i128, lo: i128, hi: i128, sat: &mut bool) -> i128 {
    if v < lo {
        *sat = true;
        lo
    } else if v > hi {
        *sat = true;
        hi
    } else {
        v
    }
}

#[inline]
fn sat_u(v: i128, hi: u128, sat: &mut bool) -> u64 {
    if v < 0 {
        *sat = true;
        0
    } else if v as u128 > hi {
        *sat = true;
        hi as u64
    } else {
        v as u64
    }
}

/// Register-controlled shift (SSHL/USHL/SRSHL/URSHL): positive = left, negative = right.
fn shl_signed(a: u64, sh: i32, es: u32, signed: bool, round: bool) -> u64 {
    let v: i128 = if signed { sext(a, es) as i64 as i128 } else { a as i128 };
    let r = if sh >= 0 {
        if sh as u32 >= es { 0 } else { v << sh }
    } else {
        let s = (-sh) as u32;
        if s > es + 1 {
            if signed && v < 0 && !round { -1 } else { 0 }
        } else {
            let rnd = if round { 1i128 << (s - 1) } else { 0 };
            (v + rnd) >> s
        }
    };
    (r as u64) & umask(es)
}

fn qshl(a: u64, sh: i32, es: u32, signed: bool, round: bool, sat: &mut bool) -> u64 {
    let v: i128 = if signed { sext(a, es) as i64 as i128 } else { a as i128 };
    let r: i128 = if sh >= 0 {
        let s = (sh as u32).min(es + 1);
        if v == 0 { 0 } else { v << s }
    } else {
        let s = ((-sh) as u32).min(es + 1);
        let rnd = if round { 1i128 << (s - 1) } else { 0 };
        (v + rnd) >> s
    };
    if signed {
        sat_s(r, -(1i128 << (es - 1)), (1i128 << (es - 1)) - 1, sat) & umask(es)
    } else {
        sat_u(r, (1u128 << es) - 1, sat)
    }
}

fn qshl_imm(a: u64, sh: u32, es: u32, src_signed: bool, dst_signed: bool, sat: &mut bool) -> u64 {
    let v: i128 = if src_signed { sext(a, es) as i64 as i128 } else { a as i128 };
    let r = v << sh;
    if dst_signed {
        sat_s(r, -(1i128 << (es - 1)), (1i128 << (es - 1)) - 1, sat) & umask(es)
    } else {
        sat_u(r, (1u128 << es) - 1, sat)
    }
}

fn rshift_round(a: u64, sh: u32, es: u32, signed: bool, round: bool) -> u64 {
    (rshift_round_i(a, sh, es, signed, round) as u64) & umask(es)
}

fn rshift_round_i(a: u64, sh: u32, es: u32, signed: bool, round: bool) -> i128 {
    let v: i128 = if signed { sext(a, es) as i64 as i128 } else { a as i128 };
    let rnd = if round && sh > 0 { 1i128 << (sh - 1) } else { 0 };
    (v + rnd) >> sh.min(127)
}

fn pmul8(a: u8, b: u8) -> u8 {
    let mut r = 0u8;
    for i in 0..8 {
        if (b >> i) & 1 != 0 {
            r ^= a << i;
        }
    }
    r
}

fn pmull8(a: u8, b: u8) -> u16 {
    let mut r = 0u16;
    for i in 0..8 {
        if (b >> i) & 1 != 0 {
            r ^= (a as u16) << i;
        }
    }
    r
}

/// VFPExpandImm
pub(crate) fn vfp_expand_imm(imm8: u32, dbl: bool) -> u64 {
    let sign = ((imm8 >> 7) & 1) as u64;
    let b6 = ((imm8 >> 6) & 1) as u64;
    let low = (imm8 & 0x3f) as u64;
    if dbl {
        let exp = ((b6 ^ 1) << 10) | (if b6 == 1 { 0xff } else { 0 } << 2) | ((low >> 4) & 3);
        let frac = (low & 0xf) << 48;
        (sign << 63) | (exp << 52) | frac
    } else {
        let exp = ((b6 ^ 1) << 7) | (if b6 == 1 { 0x1f } else { 0 } << 2) | ((low >> 4) & 3);
        let frac = (low & 0xf) << 19;
        (sign << 31) | (exp << 23) | frac
    }
}

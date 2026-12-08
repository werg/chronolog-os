//! Deterministic IEEE-754 soft-flags (`fflags`) & rounding helpers for RV64FD compliance.
//!
//! Pure zero-dependency Rust matching RISC-V `rv64uf-p-*` and `rv64ud-p-*` exact flag semantics
//! (`NV=0x10, DZ=0x08, OF=0x04, UF=0x02, NX=0x01`) across all platforms (native + wasm32).

pub const FFLAG_NX: u32 = 1 << 0; // Inexact
pub const FFLAG_UF: u32 = 1 << 1; // Underflow
pub const FFLAG_OF: u32 = 1 << 2; // Overflow
pub const FFLAG_DZ: u32 = 1 << 3; // Divide by zero
pub const FFLAG_NV: u32 = 1 << 4; // Invalid operation

pub const CANONICAL_F32_NAN: u32 = 0x7fc0_0000;
pub const CANONICAL_F64_NAN: u64 = 0x7ff8_0000_0000_0000;

#[inline]
pub fn is_snan_f32(bits: u32) -> bool {
    (bits & 0x7f80_0000) == 0x7f80_0000 && (bits & 0x007f_ffff) != 0 && (bits & 0x0040_0000) == 0
}

#[inline]
pub fn is_snan_f64(bits: u64) -> bool {
    (bits & 0x7ff0_0000_0000_0000) == 0x7ff0_0000_0000_0000
        && (bits & 0x000f_ffff_ffff_ffff) != 0
        && (bits & 0x0008_0000_0000_0000) == 0
}

#[inline]
pub fn unbox_f32_bits(raw: u64) -> u32 {
    if (raw >> 32) == 0xffff_ffff {
        raw as u32
    } else {
        CANONICAL_F32_NAN
    }
}

#[inline]
pub fn canon_f32(v: f32) -> u64 {
    let bits = if v.is_nan() { CANONICAL_F32_NAN } else { v.to_bits() };
    0xffff_ffff_0000_0000u64 | (bits as u64)
}

#[inline]
pub fn canon_f64(v: f64) -> u64 {
    if v.is_nan() { CANONICAL_F64_NAN } else { v.to_bits() }
}

/// Resolve dynamic rounding mode (`rm == 7` -> use `frm`).
#[inline]
pub fn resolve_rm(inst_rm: u32, fcsr: u32) -> u32 {
    if inst_rm == 7 { (fcsr >> 5) & 7 } else { inst_rm }
}

/// Round a finite `f64` to an integral `f64` under RISC-V rounding mode `rm` (0..=4).
fn round_f64_to_int(x: f64, rm: u32) -> f64 {
    match rm {
        0 => x.round_ties_even(), // RNE
        1 => x.trunc(),           // RTZ
        2 => x.floor(),           // RDN
        3 => x.ceil(),            // RUP
        4 => x.round(),           // RMM (ties away from zero)
        _ => x.round_ties_even(),
    }
}

pub fn fcvt_to_i32(x: f64, is_snan: bool, rm: u32) -> (i32, u32) {
    if x.is_nan() {
        return (i32::MAX, FFLAG_NV);
    }
    let r = round_f64_to_int(x, rm);
    if r < (i32::MIN as f64) {
        return (i32::MIN, FFLAG_NV);
    }
    if r > (i32::MAX as f64) {
        return (i32::MAX, FFLAG_NV);
    }
    let flags = if is_snan { FFLAG_NV } else if r != x { FFLAG_NX } else { 0 };
    (r as i32, flags)
}

pub fn fcvt_to_u32(x: f64, is_snan: bool, rm: u32) -> (u32, u32) {
    if x.is_nan() {
        return (u32::MAX, FFLAG_NV);
    }
    let r = round_f64_to_int(x, rm);
    if r < 0.0 {
        return (0, FFLAG_NV);
    }
    if r > (u32::MAX as f64) {
        return (u32::MAX, FFLAG_NV);
    }
    let flags = if is_snan { FFLAG_NV } else if r != x { FFLAG_NX } else { 0 };
    (r as u32, flags)
}

pub fn fcvt_to_i64(x: f64, is_snan: bool, rm: u32) -> (i64, u32) {
    if x.is_nan() {
        return (i64::MAX, FFLAG_NV);
    }
    let r = round_f64_to_int(x, rm);
    // 2^63 = 9223372036854775808.0 is exact in f64
    if r < -9223372036854775808.0 {
        return (i64::MIN, FFLAG_NV);
    }
    if r >= 9223372036854775808.0 {
        return (i64::MAX, FFLAG_NV);
    }
    let flags = if is_snan { FFLAG_NV } else if r != x { FFLAG_NX } else { 0 };
    (r as i64, flags)
}

pub fn fcvt_to_u64(x: f64, is_snan: bool, rm: u32) -> (u64, u32) {
    if x.is_nan() {
        return (u64::MAX, FFLAG_NV);
    }
    let r = round_f64_to_int(x, rm);
    if r < 0.0 {
        return (0, FFLAG_NV);
    }
    // 2^64 = 18446744073709551616.0 is exact in f64
    if r >= 18446744073709551616.0 {
        return (u64::MAX, FFLAG_NV);
    }
    let flags = if is_snan { FFLAG_NV } else if r != x { FFLAG_NX } else { 0 };
    (r as u64, flags)
}

/// Exact error-free TwoSum for f64 (Knuth) -> detects NX on `a + b`!
#[inline]
fn two_sum_f64(a: f64, b: f64) -> (f64, f64) {
    let s = a + b;
    let v = s - a;
    let e = (a - (s - v)) + (b - v);
    (s, e)
}

pub fn fadd_f64(a_bits: u64, b_bits: u64) -> (u64, u32) {
    let a = f64::from_bits(a_bits);
    let b = f64::from_bits(b_bits);
    let mut flags = 0u32;
    if is_snan_f64(a_bits) || is_snan_f64(b_bits) {
        return (CANONICAL_F64_NAN, FFLAG_NV);
    }
    if a.is_nan() || b.is_nan() {
        return (CANONICAL_F64_NAN, 0);
    }
    if a.is_infinite() && b.is_infinite() && a.is_sign_positive() != b.is_sign_positive() {
        return (CANONICAL_F64_NAN, FFLAG_NV);
    }
    let (s, e) = two_sum_f64(a, b);
    if s.is_infinite() && a.is_finite() && b.is_finite() {
        flags |= FFLAG_OF | FFLAG_NX;
    } else if s.is_finite() && e != 0.0 {
        flags |= FFLAG_NX;
    }
    (canon_f64(s), flags)
}

pub fn fadd_f32(a_bits: u32, b_bits: u32) -> (u64, u32) {
    let a = f32::from_bits(a_bits);
    let b = f32::from_bits(b_bits);
    let mut flags = 0u32;
    if is_snan_f32(a_bits) || is_snan_f32(b_bits) {
        return (canon_f32(f32::NAN), FFLAG_NV);
    }
    if a.is_nan() || b.is_nan() {
        return (canon_f32(f32::NAN), 0);
    }
    if a.is_infinite() && b.is_infinite() && a.is_sign_positive() != b.is_sign_positive() {
        return (canon_f32(f32::NAN), FFLAG_NV);
    }
    let s = a + b;
    if s.is_infinite() && a.is_finite() && b.is_finite() {
        flags |= FFLAG_OF | FFLAG_NX;
    } else if s.is_finite() && (s as f64) != (a as f64) + (b as f64) {
        flags |= FFLAG_NX;
    }
    (canon_f32(s), flags)
}

pub fn fmul_f64(a_bits: u64, b_bits: u64) -> (u64, u32) {
    let a = f64::from_bits(a_bits);
    let b = f64::from_bits(b_bits);
    if is_snan_f64(a_bits) || is_snan_f64(b_bits) {
        return (CANONICAL_F64_NAN, FFLAG_NV);
    }
    if a.is_nan() || b.is_nan() {
        return (CANONICAL_F64_NAN, 0);
    }
    if (a.is_infinite() && b == 0.0) || (b.is_infinite() && a == 0.0) {
        return (CANONICAL_F64_NAN, FFLAG_NV);
    }
    let p = a * b;
    let mut flags = 0u32;
    if p.is_infinite() && a.is_finite() && b.is_finite() {
        flags |= FFLAG_OF | FFLAG_NX;
    } else if p.is_finite() && a != 0.0 && b != 0.0 {
        let err = a.mul_add(b, -p);
        if err != 0.0 || p == 0.0 {
            flags |= FFLAG_NX;
            if p.abs() < f64::MIN_POSITIVE {
                flags |= FFLAG_UF;
            }
        }
    }
    (canon_f64(p), flags)
}

pub fn fmul_f32(a_bits: u32, b_bits: u32) -> (u64, u32) {
    let a = f32::from_bits(a_bits);
    let b = f32::from_bits(b_bits);
    if is_snan_f32(a_bits) || is_snan_f32(b_bits) {
        return (canon_f32(f32::NAN), FFLAG_NV);
    }
    if a.is_nan() || b.is_nan() {
        return (canon_f32(f32::NAN), 0);
    }
    if (a.is_infinite() && b == 0.0) || (b.is_infinite() && a == 0.0) {
        return (canon_f32(f32::NAN), FFLAG_NV);
    }
    let p = a * b;
    let mut flags = 0u32;
    if p.is_infinite() && a.is_finite() && b.is_finite() {
        flags |= FFLAG_OF | FFLAG_NX;
    } else if p.is_finite() && (p as f64) != (a as f64) * (b as f64) {
        flags |= FFLAG_NX;
        if p.abs() < f32::MIN_POSITIVE {
            flags |= FFLAG_UF;
        }
    }
    (canon_f32(p), flags)
}

pub fn fdiv_f64(a_bits: u64, b_bits: u64) -> (u64, u32) {
    let a = f64::from_bits(a_bits);
    let b = f64::from_bits(b_bits);
    if is_snan_f64(a_bits) || is_snan_f64(b_bits) {
        return (CANONICAL_F64_NAN, FFLAG_NV);
    }
    if a.is_nan() || b.is_nan() {
        return (CANONICAL_F64_NAN, 0);
    }
    if (a == 0.0 && b == 0.0) || (a.is_infinite() && b.is_infinite()) {
        return (CANONICAL_F64_NAN, FFLAG_NV);
    }
    if b == 0.0 && a.is_finite() {
        return (canon_f64(a / b), FFLAG_DZ);
    }
    let q = a / b;
    let mut flags = 0u32;
    if q.is_infinite() && a.is_finite() && b.is_finite() {
        flags |= FFLAG_OF | FFLAG_NX;
    } else if q.is_finite() && a.is_finite() && b.is_finite() && a != 0.0 {
        let rem = (-q).mul_add(b, a);
        if rem != 0.0 || q == 0.0 {
            flags |= FFLAG_NX;
            if q.abs() < f64::MIN_POSITIVE {
                flags |= FFLAG_UF;
            }
        }
    }
    (canon_f64(q), flags)
}

pub fn fdiv_f32(a_bits: u32, b_bits: u32) -> (u64, u32) {
    let a = f32::from_bits(a_bits);
    let b = f32::from_bits(b_bits);
    if is_snan_f32(a_bits) || is_snan_f32(b_bits) {
        return (canon_f32(f32::NAN), FFLAG_NV);
    }
    if a.is_nan() || b.is_nan() {
        return (canon_f32(f32::NAN), 0);
    }
    if (a == 0.0 && b == 0.0) || (a.is_infinite() && b.is_infinite()) {
        return (canon_f32(f32::NAN), FFLAG_NV);
    }
    if b == 0.0 && a.is_finite() {
        return (canon_f32(a / b), FFLAG_DZ);
    }
    let q = a / b;
    let mut flags = 0u32;
    if q.is_infinite() && a.is_finite() && b.is_finite() {
        flags |= FFLAG_OF | FFLAG_NX;
    } else if q.is_finite() && a.is_finite() && b.is_finite() && a != 0.0 {
        let rem = (-(q as f64)).mul_add(b as f64, a as f64);
        if rem != 0.0 || q == 0.0 {
            flags |= FFLAG_NX;
            if q.abs() < f32::MIN_POSITIVE {
                flags |= FFLAG_UF;
            }
        }
    }
    (canon_f32(q), flags)
}

pub fn fsqrt_f64(a_bits: u64) -> (u64, u32) {
    let a = f64::from_bits(a_bits);
    if is_snan_f64(a_bits) {
        return (CANONICAL_F64_NAN, FFLAG_NV);
    }
    if a.is_nan() {
        return (CANONICAL_F64_NAN, 0);
    }
    if a < 0.0 {
        return (CANONICAL_F64_NAN, FFLAG_NV);
    }
    let r = a.sqrt();
    let mut flags = 0u32;
    if r.is_finite() && a > 0.0 && (-r).mul_add(r, a) != 0.0 {
        flags |= FFLAG_NX;
    }
    (canon_f64(r), flags)
}

pub fn fsqrt_f32(a_bits: u32) -> (u64, u32) {
    let a = f32::from_bits(a_bits);
    if is_snan_f32(a_bits) {
        return (canon_f32(f32::NAN), FFLAG_NV);
    }
    if a.is_nan() {
        return (canon_f32(f32::NAN), 0);
    }
    if a < 0.0 {
        return (canon_f32(f32::NAN), FFLAG_NV);
    }
    let r = a.sqrt();
    let mut flags = 0u32;
    if r.is_finite() && a > 0.0 && (r as f64) * (r as f64) != (a as f64) {
        flags |= FFLAG_NX;
    }
    (canon_f32(r), flags)
}

pub fn fma_f64(a_bits: u64, b_bits: u64, c_bits: u64, neg_prod: bool, neg_c: bool) -> (u64, u32) {
    let a_raw = f64::from_bits(a_bits);
    let b_raw = f64::from_bits(b_bits);
    let c_raw = f64::from_bits(c_bits);
    let a = if neg_prod { -a_raw } else { a_raw };
    let b = b_raw;
    let c = if neg_c { -c_raw } else { c_raw };
    if is_snan_f64(a_bits) || is_snan_f64(b_bits) || is_snan_f64(c_bits) {
        return (CANONICAL_F64_NAN, FFLAG_NV);
    }
    if (a.is_infinite() && b == 0.0) || (b.is_infinite() && a == 0.0) {
        return (CANONICAL_F64_NAN, FFLAG_NV);
    }
    if a.is_nan() || b.is_nan() || c.is_nan() {
        return (CANONICAL_F64_NAN, 0);
    }
    let r = a.mul_add(b, c);
    if r.is_nan() {
        return (CANONICAL_F64_NAN, FFLAG_NV);
    }
    let mut flags = 0u32;
    if r.is_infinite() && a.is_finite() && b.is_finite() && c.is_finite() {
        flags |= FFLAG_OF | FFLAG_NX;
    } else if r.is_finite() && a.is_finite() && b.is_finite() && c.is_finite() {
        // Exact FMA inexact check via product split + TwoSum
        let p = a * b;
        let pe = a.mul_add(b, -p);
        let (s, se) = two_sum_f64(p, c);
        if (s != r) || (pe + se != 0.0) {
            flags |= FFLAG_NX;
            if r.abs() < f64::MIN_POSITIVE && (a != 0.0 && b != 0.0 || c != 0.0) {
                flags |= FFLAG_UF;
            }
        }
    }
    (canon_f64(r), flags)
}

pub fn fma_f32(a_bits: u32, b_bits: u32, c_bits: u32, neg_prod: bool, neg_c: bool) -> (u64, u32) {
    let a_raw = f32::from_bits(a_bits);
    let b_raw = f32::from_bits(b_bits);
    let c_raw = f32::from_bits(c_bits);
    let a = if neg_prod { -a_raw } else { a_raw };
    let b = b_raw;
    let c = if neg_c { -c_raw } else { c_raw };
    if is_snan_f32(a_bits) || is_snan_f32(b_bits) || is_snan_f32(c_bits) {
        return (canon_f32(f32::NAN), FFLAG_NV);
    }
    if (a.is_infinite() && b == 0.0) || (b.is_infinite() && a == 0.0) {
        return (canon_f32(f32::NAN), FFLAG_NV);
    }
    if a.is_nan() || b.is_nan() || c.is_nan() {
        return (canon_f32(f32::NAN), 0);
    }
    let r = a.mul_add(b, c);
    if r.is_nan() {
        return (canon_f32(f32::NAN), FFLAG_NV);
    }
    let mut flags = 0u32;
    if r.is_infinite() && a.is_finite() && b.is_finite() && c.is_finite() {
        flags |= FFLAG_OF | FFLAG_NX;
    } else if r.is_finite() && a.is_finite() && b.is_finite() && c.is_finite() {
        let exact_d = (a as f64).mul_add(b as f64, c as f64);
        if (r as f64) != exact_d {
            flags |= FFLAG_NX;
            if r.abs() < f32::MIN_POSITIVE {
                flags |= FFLAG_UF;
            }
        }
    }
    (canon_f32(r), flags)
}

//! Exact IEEE 754 binary16/32/64 arithmetic with the AArch64 `FPRoundBase` semantics: all five
//! FPCR rounding modes plus ties-away and round-to-odd, flush-to-zero of tiny results (FPCR.FZ),
//! tininess detected *before* rounding (UFC only when the result is also inexact) and the exact
//! IXC/OFC rules. Integer-only, so results are bit-identical on every host and in wasm32.
//!
//! Callers handle NaN operands (`process_nans*`) and input flushing (`FPUnpack` with FZ) first;
//! every function here receives non-NaN operands.

pub(crate) const IOC: u32 = 1;
pub(crate) const DZC: u32 = 2;
pub(crate) const OFC: u32 = 4;
pub(crate) const UFC: u32 = 8;
pub(crate) const IXC: u32 = 16;

/// An IEEE binary interchange format: `e` exponent bits, `f` fraction bits.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Fmt {
    pub e: u32,
    pub f: u32,
}

pub(crate) const H: Fmt = Fmt { e: 5, f: 10 };
pub(crate) const S: Fmt = Fmt { e: 8, f: 23 };
pub(crate) const D: Fmt = Fmt { e: 11, f: 52 };

impl Fmt {
    #[inline(always)]
    pub fn of(dbl: bool) -> Fmt {
        if dbl { D } else { S }
    }
    #[inline(always)]
    fn bias(self) -> i32 {
        (1 << (self.e - 1)) - 1
    }
    #[inline(always)]
    fn emin(self) -> i32 {
        1 - self.bias()
    }
    #[inline(always)]
    fn emax_field(self) -> u64 {
        (1 << self.e) - 1
    }
    #[inline(always)]
    pub fn sign(self) -> u64 {
        1 << (self.e + self.f)
    }
    #[inline(always)]
    fn fmask(self) -> u64 {
        (1 << self.f) - 1
    }
    #[inline(always)]
    pub fn zero(self, neg: bool) -> u64 {
        if neg { self.sign() } else { 0 }
    }
    #[inline(always)]
    pub fn inf(self, neg: bool) -> u64 {
        self.zero(neg) | (self.emax_field() << self.f)
    }
    #[inline(always)]
    pub fn default_nan(self) -> u64 {
        (self.emax_field() << self.f) | (1 << (self.f - 1))
    }
    #[inline(always)]
    fn max_normal(self, neg: bool) -> u64 {
        self.zero(neg) | ((self.emax_field() - 1) << self.f) | self.fmask()
    }
    /// A subnormal encoding (flushed to zero on input when FPCR.FZ is set).
    #[inline(always)]
    pub fn is_subnormal(self, bits: u64) -> bool {
        (bits >> self.f) & self.emax_field() == 0 && bits & self.fmask() != 0
    }
}

/// Unpacked non-NaN operand: the value is `m * 2^e` (m > 0) for `Num`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum V {
    Zero,
    Inf,
    Num(u128, i32),
}

#[inline]
pub(crate) fn unpack(bits: u64, t: Fmt) -> (bool, V) {
    let s = bits & t.sign() != 0;
    let ef = (bits >> t.f) & t.emax_field();
    let fr = bits & t.fmask();
    let v = if ef == 0 {
        if fr == 0 { V::Zero } else { V::Num(fr as u128, t.emin() - t.f as i32) }
    } else if ef == t.emax_field() {
        debug_assert!(fr == 0, "NaN reached softfp");
        V::Inf
    } else {
        V::Num((fr | (1 << t.f)) as u128, ef as i32 - t.bias() - t.f as i32)
    };
    (s, v)
}

/// Rounding control: `mode` 0 nearest-even, 1 +inf, 2 -inf, 3 zero, 4 nearest-away, 5 odd.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Rnd {
    pub mode: u32,
    /// Flush tiny results to zero (FPCR.FZ for single/double, FZ16 for half).
    pub fz: bool,
}

/// `floor(m / 2^sh)` and where the discarded part lies: 0 exact, 1 below half, 2 half, 3 above.
#[inline]
fn split(m: u128, sh: i32) -> (u128, u8) {
    if sh <= 0 {
        return (m << (-sh) as u32, 0);
    }
    if sh > 128 {
        return (0, 1);
    }
    let sh = sh as u32;
    let (q, rem) = if sh == 128 { (0, m) } else { (m >> sh, m & ((1u128 << sh) - 1)) };
    let half = 1u128 << (sh - 1);
    (q, if rem == 0 { 0 } else if rem < half { 1 } else if rem == half { 2 } else { 3 })
}

#[inline]
fn round_up(mode: u32, neg: bool, q: u128, cls: u8) -> bool {
    match mode {
        0 => cls == 3 || (cls == 2 && q & 1 == 1),
        1 => cls != 0 && !neg,
        2 => cls != 0 && neg,
        4 => cls >= 2,
        _ => false,
    }
}

/// FPRoundBase: round the exact value `(-1)^neg * m * 2^e` (m > 0) into format `t`.
/// A caller-supplied sticky bit must sit at least two bits below the result's rounding position.
pub(crate) fn round(neg: bool, m: u128, e: i32, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    debug_assert!(m != 0);
    let f = t.f as i32;
    let exponent = e + (127 - m.leading_zeros() as i32);
    if r.fz && exponent < t.emin() {
        *fl |= UFC;
        return t.zero(neg);
    }
    let lsb = exponent.max(t.emin()) - f;
    let (mut q, cls) = split(m, lsb - e);
    let mut be = if exponent < t.emin() { 0 } else { exponent - t.emin() + 1 };
    if be == 0 && cls != 0 {
        *fl |= UFC;
    }
    if round_up(r.mode, neg, q, cls) {
        q += 1;
        if q == 1u128 << (f + 1) {
            q >>= 1;
            be += 1;
        } else if be == 0 && q == 1u128 << f {
            be = 1;
        }
    }
    if r.mode == 5 && cls != 0 {
        q |= 1;
    }
    if be as u64 >= t.emax_field() {
        *fl |= OFC | IXC;
        let to_inf = match r.mode {
            0 | 4 => true,
            1 => !neg,
            2 => neg,
            _ => false,
        };
        return if to_inf { t.inf(neg) } else { t.max_normal(neg) };
    }
    if cls != 0 {
        *fl |= IXC;
    }
    t.zero(neg) | ((be as u64) << f) | (q as u64 & t.fmask())
}

#[inline]
fn msb(m: u128) -> i32 {
    127 - m.leading_zeros() as i32
}

/// Exact-enough sum of two finite non-zero values (mantissas < 2^107): `None` when it is exactly 0.
/// The larger operand is kept exact at bit 125; bits of the smaller one shifted out collapse into a
/// sticky bit, which can only happen when no cancellation beyond one bit is possible.
fn sum(sa: bool, ma: u128, ea: i32, sb: bool, mb: u128, eb: i32) -> Option<(bool, u128, i32)> {
    let (big, small) = if ea + msb(ma) >= eb + msb(mb) { ((sa, ma, ea), (sb, mb, eb)) } else { ((sb, mb, eb), (sa, ma, ea)) };
    let sh = 125 - msb(big.1);
    let mbig = big.1 << sh;
    let e = big.2 - sh;
    let d = small.2 - e;
    let msmall = if d >= 0 {
        small.1 << d
    } else if -d >= 127 {
        1
    } else {
        let k = (-d) as u32;
        (small.1 >> k) | ((small.1 & ((1u128 << k) - 1) != 0) as u128)
    };
    if big.0 == small.0 {
        return Some((big.0, mbig + msmall, e));
    }
    if mbig == msmall {
        None
    } else if mbig > msmall {
        Some((big.0, mbig - msmall, e))
    } else {
        Some((small.0, msmall - mbig, e))
    }
}

#[inline]
fn exact_zero(r: Rnd, t: Fmt) -> u64 {
    t.zero(r.mode == 2)
}

// ---------------------------------------------------------------------------------------------
// Host fast paths (round-to-nearest-even, no flushing). The host FPU result is the correctly
// rounded IEEE value; the flags come from error-free transformations, used only where those are
// provably exact. Anything else (specials, tiny or overflowing results) returns `None` and takes
// the soft-float path. `fast_paths_agree` checks them against soft-float bit-for-bit, flags too.
// ---------------------------------------------------------------------------------------------

#[inline(always)]
fn rne(r: Rnd) -> bool {
    r.mode == 0 && !r.fz
}

/// |x| >= 2^-969: products/quotients whose residuals are representable (no underflow).
const SAFE64: f64 = f64::from_bits((1023 - 969) << 52);
/// |x| <= 2^900: far enough below f64::MAX that TwoSum intermediates cannot overflow.
const MAX_SAFE64: f64 = f64::from_bits((1023 + 900) << 52);

#[inline(always)]
fn fast_add(a: u64, b: u64, t: Fmt) -> Option<(u64, u32)> {
    if t == D {
        let (x, y) = (f64::from_bits(a), f64::from_bits(b));
        let s = x + y;
        if !s.is_finite() || !x.is_finite() || !y.is_finite() || s == 0.0 {
            return None;
        }
        let v = s - x;
        let e = (x - (s - v)) + (y - v);
        Some((s.to_bits(), if e != 0.0 { IXC } else { 0 }))
    } else if t == S {
        let (x, y) = (f32::from_bits(a as u32), f32::from_bits(b as u32));
        let s = x + y;
        if !s.is_finite() || !x.is_finite() || !y.is_finite() || s == 0.0 {
            return None;
        }
        let v = s - x;
        let e = (x - (s - v)) + (y - v);
        Some((s.to_bits() as u64, if e != 0.0 { IXC } else { 0 }))
    } else {
        None
    }
}

#[inline(always)]
fn fast_mul(a: u64, b: u64, t: Fmt) -> Option<(u64, u32)> {
    if t == D {
        let (x, y) = (f64::from_bits(a), f64::from_bits(b));
        let p = x * y;
        if !p.is_finite() || p.abs() < SAFE64 {
            return None;
        }
        Some((p.to_bits(), if x.mul_add(y, -p) != 0.0 { IXC } else { 0 }))
    } else if t == S {
        // the f64 product of two f32 values is exact; one rounding to f32 is the IEEE result
        let p = f32::from_bits(a as u32) as f64 * f32::from_bits(b as u32) as f64;
        let r = p as f32;
        if !r.is_finite() || r == 0.0 || p.abs() < f32::MIN_POSITIVE as f64 {
            return None;
        }
        Some((r.to_bits() as u64, if r as f64 != p { IXC } else { 0 }))
    } else {
        None
    }
}

#[inline(always)]
fn fast_div(a: u64, b: u64, t: Fmt) -> Option<(u64, u32)> {
    if t == D {
        let (x, y) = (f64::from_bits(a), f64::from_bits(b));
        let q = x / y;
        if !q.is_finite() || q.abs() < SAFE64 || x.abs() < SAFE64 || !y.is_finite() {
            return None;
        }
        Some((q.to_bits(), if (-q).mul_add(y, x) != 0.0 { IXC } else { 0 }))
    } else if t == S {
        let (x, y) = (f32::from_bits(a as u32), f32::from_bits(b as u32));
        let q = x / y;
        if !q.is_finite() || q.abs() <= f32::MIN_POSITIVE || !y.is_finite() || y == 0.0 {
            return None;
        }
        // q*y is exact in f64 and within a factor 2 of x (Sterbenz), so the residual is exact
        let rem = x as f64 - q as f64 * y as f64;
        Some((q.to_bits() as u64, if rem != 0.0 { IXC } else { 0 }))
    } else {
        None
    }
}

#[inline(always)]
fn fast_sqrt(a: u64, t: Fmt) -> Option<(u64, u32)> {
    if t == D {
        let x = f64::from_bits(a);
        if !(x >= SAFE64) || x.is_infinite() {
            return None;
        }
        let r = x.sqrt();
        Some((r.to_bits(), if (-r).mul_add(r, x) != 0.0 { IXC } else { 0 }))
    } else if t == S {
        let x = f32::from_bits(a as u32);
        if !(x > 0.0) || x.is_infinite() {
            return None;
        }
        let r = x.sqrt();
        Some((r.to_bits() as u64, if r as f64 * r as f64 != x as f64 { IXC } else { 0 }))
    } else {
        None
    }
}

#[inline(always)]
fn fast_fma(c: u64, a: u64, b: u64, t: Fmt) -> Option<(u64, u32)> {
    if t == D {
        let (fa, fb, fc) = (f64::from_bits(a), f64::from_bits(b), f64::from_bits(c));
        if !fa.is_finite() || !fb.is_finite() || !fc.is_finite() || fa == 0.0 || fb == 0.0 {
            return None;
        }
        let r = fa.mul_add(fb, fc);
        if !r.is_finite() || r.abs() < SAFE64 || r.abs() > MAX_SAFE64 {
            return None;
        }
        let p = fa * fb;
        if !p.is_finite()
            || p.abs() < SAFE64
            || p.abs() > MAX_SAFE64
            || (fc != 0.0 && (fc.abs() < SAFE64 || fc.abs() > MAX_SAFE64))
        {
            return None;
        }
        // Exact product residual: fa * fb == p + pe
        let pe = fa.mul_add(fb, -p);
        // Exact TwoSum(p, fc): p + fc == s + se
        let s = p + fc;
        if !s.is_finite() || s.abs() > MAX_SAFE64 {
            return None;
        }
        let v = s - p;
        let se = (p - (s - v)) + (fc - v);
        if s == r {
            let exact = se == -pe;
            return Some((r.to_bits(), if exact { 0 } else { IXC }));
        }
        let d = s - r;
        let vd = d - s;
        let de = (s - (d - vd)) + ((-r) - vd);
        if de != 0.0 || (d != 0.0 && d.abs() < SAFE64) {
            return None;
        }
        let t1 = d + se;
        if t1 != 0.0 && t1.abs() < SAFE64 {
            return None;
        }
        let vt = t1 - d;
        let t2 = (d - (t1 - vt)) + (se - vt);
        if t2 == 0.0 {
            let exact = t1 == -pe;
            return Some((r.to_bits(), if exact { 0 } else { IXC }));
        }
        let u1 = t1 + pe;
        if u1 != 0.0 && u1.abs() < SAFE64 {
            return None;
        }
        let vu = u1 - t1;
        let u2 = (t1 - (u1 - vu)) + (pe - vu);
        if u2 == 0.0 {
            let exact = u1 == -t2;
            return Some((r.to_bits(), if exact { 0 } else { IXC }));
        }
        None
    } else if t == S {
        let (a32, b32, c32) = (
            f32::from_bits(a as u32),
            f32::from_bits(b as u32),
            f32::from_bits(c as u32),
        );
        if !a32.is_finite() || !b32.is_finite() || !c32.is_finite() || a32 == 0.0 || b32 == 0.0 {
            return None;
        }
        let r = a32.mul_add(b32, c32);
        if !r.is_finite() || r.abs() < f32::MIN_POSITIVE {
            return None;
        }
        let p = (a32 as f64) * (b32 as f64);
        let fc = c32 as f64;
        let s = p + fc;
        let v = s - p;
        let e = (p - (s - v)) + (fc - v);
        let exact = e == 0.0 && s == (r as f64);
        Some((r.to_bits() as u64, if exact { 0 } else { IXC }))
    } else {
        None
    }
}

#[inline(always)]
fn fast_convert(a: u64, from: Fmt, to: Fmt) -> Option<(u64, u32)> {
    if from == S && to == D {
        let x = f32::from_bits(a as u32);
        if x.is_nan() {
            return None;
        }
        Some(((x as f64).to_bits(), 0))
    } else if from == D && to == S {
        let x = f64::from_bits(a);
        if !x.is_finite() || x == 0.0 {
            return None;
        }
        let y = x as f32;
        if !y.is_finite() || y.abs() < f32::MIN_POSITIVE {
            return None;
        }
        Some((y.to_bits() as u64, if (y as f64) != x { IXC } else { 0 }))
    } else {
        None
    }
}

macro_rules! with_fast {
    ($fast:expr, $r:expr, $fl:expr) => {
        if rne($r) {
            if let Some((v, f)) = $fast {
                *$fl |= f;
                return v;
            }
        }
    };
}

pub(crate) fn add(a: u64, b: u64, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    with_fast!(fast_add(a, b, t), r, fl);
    add_soft(a, b, t, r, fl)
}

pub(crate) fn mul(a: u64, b: u64, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    with_fast!(fast_mul(a, b, t), r, fl);
    mul_soft(a, b, t, r, fl)
}

pub(crate) fn div(a: u64, b: u64, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    with_fast!(fast_div(a, b, t), r, fl);
    div_soft(a, b, t, r, fl)
}

pub(crate) fn sqrt(a: u64, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    with_fast!(fast_sqrt(a, t), r, fl);
    sqrt_soft(a, t, r, fl)
}

fn add_soft(a: u64, b: u64, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    let (sa, va) = unpack(a, t);
    let (sb, vb) = unpack(b, t);
    match (va, vb) {
        (V::Inf, V::Inf) if sa != sb => {
            *fl |= IOC;
            t.default_nan()
        }
        (V::Inf, _) => t.inf(sa),
        (_, V::Inf) => t.inf(sb),
        (V::Zero, V::Zero) => {
            if sa == sb { t.zero(sa) } else { exact_zero(r, t) }
        }
        (V::Zero, _) => b,
        (_, V::Zero) => a,
        (V::Num(ma, ea), V::Num(mb, eb)) => match sum(sa, ma, ea, sb, mb, eb) {
            None => exact_zero(r, t),
            Some((s, m, e)) => round(s, m, e, t, r, fl),
        },
    }
}

fn mul_soft(a: u64, b: u64, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    let (sa, va) = unpack(a, t);
    let (sb, vb) = unpack(b, t);
    let s = sa ^ sb;
    match (va, vb) {
        (V::Inf, V::Zero) | (V::Zero, V::Inf) => {
            *fl |= IOC;
            t.default_nan()
        }
        (V::Inf, _) | (_, V::Inf) => t.inf(s),
        (V::Zero, _) | (_, V::Zero) => t.zero(s),
        (V::Num(ma, ea), V::Num(mb, eb)) => round(s, ma * mb, ea + eb, t, r, fl),
    }
}

fn div_soft(a: u64, b: u64, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    let (sa, va) = unpack(a, t);
    let (sb, vb) = unpack(b, t);
    let s = sa ^ sb;
    match (va, vb) {
        (V::Inf, V::Inf) | (V::Zero, V::Zero) => {
            *fl |= IOC;
            t.default_nan()
        }
        (V::Inf, _) => t.inf(s),
        (_, V::Inf) | (V::Zero, _) => t.zero(s),
        (_, V::Zero) => {
            *fl |= DZC;
            t.inf(s)
        }
        (V::Num(ma, ea), V::Num(mb, eb)) => {
            // dividend at bit 125, divisor < 2^53: the quotient keeps >= 72 significant bits
            let sh = 125 - msb(ma);
            let n = ma << sh;
            let q = n / mb;
            let q = q | ((n % mb != 0) as u128);
            round(s, q, ea - sh - eb, t, r, fl)
        }
    }
}

fn isqrt(m: u128) -> u128 {
    if m == 0 {
        return 0;
    }
    // f64 estimate, then Newton steps (monotone from above) and a final exact correction.
    let mut x = ((m as f64).sqrt() as u128).max(1) + 2;
    loop {
        let y = (x + m / x) >> 1;
        if y >= x {
            break;
        }
        x = y;
    }
    while x * x > m {
        x -= 1;
    }
    while (x + 1) * (x + 1) <= m {
        x += 1;
    }
    x
}

fn sqrt_soft(a: u64, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    let (s, v) = unpack(a, t);
    match v {
        V::Zero => a,
        _ if s => {
            *fl |= IOC;
            t.default_nan()
        }
        V::Inf => a,
        V::Num(mut m, mut e) => {
            if e & 1 != 0 {
                m <<= 1;
                e -= 1;
            }
            let k = (124 - msb(m)) & !1;
            m <<= k;
            e -= k;
            let root = isqrt(m);
            let root = root | ((root * root != m) as u128);
            round(false, root, e / 2, t, r, fl)
        }
    }
}

/// Fused `c + a * b` with one rounding, then scaled by `2^scale` before that rounding
/// (`scale = -1` gives FRSQRTS's `(3 + a*b) / 2`).
pub(crate) fn fma(c: u64, a: u64, b: u64, scale: i32, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    if scale == 0 {
        with_fast!(fast_fma(c, a, b, t), r, fl);
    }
    fma_soft(c, a, b, scale, t, r, fl)
}

fn fma_soft(c: u64, a: u64, b: u64, scale: i32, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    let (sa, va) = unpack(a, t);
    let (sb, vb) = unpack(b, t);
    let (sc, vc) = unpack(c, t);
    let sp = sa ^ sb;
    let p = match (va, vb) {
        (V::Inf, V::Zero) | (V::Zero, V::Inf) => {
            *fl |= IOC;
            return t.default_nan();
        }
        (V::Inf, _) | (_, V::Inf) => V::Inf,
        (V::Zero, _) | (_, V::Zero) => V::Zero,
        (V::Num(ma, ea), V::Num(mb, eb)) => V::Num(ma * mb, ea + eb),
    };
    match (p, vc) {
        (V::Inf, V::Inf) if sp != sc => {
            *fl |= IOC;
            t.default_nan()
        }
        (V::Inf, _) => t.inf(sp),
        (_, V::Inf) => t.inf(sc),
        (V::Zero, V::Zero) => {
            if sp == sc { t.zero(sc) } else { exact_zero(r, t) }
        }
        (V::Zero, V::Num(mc, ec)) => {
            if scale == 0 { c } else { round(sc, mc, ec + scale, t, r, fl) }
        }
        (V::Num(mp, ep), V::Zero) => round(sp, mp, ep + scale, t, r, fl),
        (V::Num(mp, ep), V::Num(mc, ec)) => match sum(sp, mp, ep, sc, mc, ec) {
            None => exact_zero(r, t),
            Some((s, m, e)) => round(s, m, e + scale, t, r, fl),
        },
    }
}

/// FRINT*: round to an integral value in format `t` (`exact` = FRINTX: signal IXC).
pub(crate) fn round_int(a: u64, t: Fmt, mode: u32, exact: bool, fl: &mut u32) -> u64 {
    let (s, v) = unpack(a, t);
    let V::Num(m, e) = v else { return a };
    if e >= 0 {
        return a;
    }
    let (mut q, cls) = split(m, -e);
    if round_up(mode, s, q, cls) {
        q += 1;
    }
    if exact && cls != 0 {
        *fl |= IXC;
    }
    if q == 0 {
        return t.zero(s);
    }
    let mut ignore = 0;
    round(s, q, 0, t, Rnd { mode: 3, fz: false }, &mut ignore)
}

/// FPToFixed: `a * 2^fbits` rounded with `mode`, saturated to a `bits`-wide (un)signed integer.
pub(crate) fn to_int(a: u64, t: Fmt, mode: u32, signed: bool, bits: u32, fbits: u32, fl: &mut u32) -> u64 {
    let (s, v) = unpack(a, t);
    let mask = if bits == 64 { u64::MAX } else { (1u64 << bits) - 1 };
    let (lo, hi): (i128, i128) = if signed { (-(1i128 << (bits - 1)), (1i128 << (bits - 1)) - 1) } else { (0, (1i128 << bits) - 1) };
    let sat = |x: i128| -> u64 { (x as u64) & mask };
    let (q, cls) = match v {
        V::Zero => return 0,
        V::Inf => {
            *fl |= IOC;
            return sat(if s { lo } else { hi });
        }
        V::Num(m, e) => {
            let e = e + fbits as i32;
            if e > 0 && msb(m) + e > 66 {
                *fl |= IOC;
                return sat(if s { lo } else { hi });
            }
            split(m, -e)
        }
    };
    let q = q + round_up(mode, s, q, cls) as u128;
    let val = if s { -(q as i128) } else { q as i128 };
    if val < lo || val > hi {
        *fl |= IOC;
        return sat(if val < lo { lo } else { hi });
    }
    if cls != 0 {
        *fl |= IXC;
    }
    sat(val)
}

/// FixedToFP: the integer `neg ? -mag : mag` divided by `2^fbits`, rounded into `t`.
pub(crate) fn from_int(neg: bool, mag: u128, fbits: u32, t: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    if mag == 0 {
        return 0;
    }
    if fbits == 0 && rne(r) && mag <= u64::MAX as u128 {
        let m64 = mag as u64;
        let span = 64 - m64.leading_zeros() - m64.trailing_zeros();
        if t == D {
            let x = if neg { -(m64 as f64) } else { m64 as f64 };
            if span > 53 {
                *fl |= IXC;
            }
            return x.to_bits();
        } else if t == S {
            let x = if neg { -(m64 as f32) } else { m64 as f32 };
            if span > 24 {
                *fl |= IXC;
            }
            return x.to_bits() as u64;
        }
    }
    round(neg, mag, -(fbits as i32), t, r, fl)
}

/// FPConvert between formats (non-NaN input).
pub(crate) fn convert(a: u64, from: Fmt, to: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    if from == S && to == D {
        let x = f32::from_bits(a as u32);
        return (x as f64).to_bits();
    }
    with_fast!(fast_convert(a, from, to), r, fl);
    convert_soft(a, from, to, r, fl)
}

fn convert_soft(a: u64, from: Fmt, to: Fmt, r: Rnd, fl: &mut u32) -> u64 {
    let (s, v) = unpack(a, from);
    match v {
        V::Zero => to.zero(s),
        V::Inf => to.inf(s),
        V::Num(m, e) => round(s, m, e, to, r, fl),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RN: Rnd = Rnd { mode: 0, fz: false };

    fn xorshift(s: &mut u64) -> u64 {
        *s ^= *s << 13;
        *s ^= *s >> 7;
        *s ^= *s << 17;
        *s
    }

    fn interesting(s: &mut u64) -> u64 {
        let r = xorshift(s);
        match r % 8 {
            0 => r >> (r % 64),                        // includes subnormals and small ints
            1 => (r & 0x800f_ffff_ffff_ffff) | (1 << 52), // tiny normals
            2 => r & 0x801f_ffff_ffff_ffff,               // subnormal / near-min
            3 => (0x3ff0_0000_0000_0000 + (r % 1000)) ^ (r & (1 << 63)),
            4 => r & !(0x7ff << 52) | (0x7fe << 52), // huge
            _ => r,
        }
    }

    /// Round-to-nearest-even with no flushing must agree bit-for-bit with the host FPU (whose
    /// results are IEEE-exact), including subnormal results.
    #[test]
    fn matches_host_rne() {
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        for _ in 0..200_000 {
            let (a, b, c) = (interesting(&mut seed), interesting(&mut seed), interesting(&mut seed));
            let (fa, fb, fc) = (f64::from_bits(a), f64::from_bits(b), f64::from_bits(c));
            if fa.is_nan() || fb.is_nan() || fc.is_nan() {
                continue;
            }
            let mut fl = 0;
            let check = |name: &str, got: u64, want: f64| {
                if want.is_nan() {
                    assert_eq!(got, D.default_nan(), "{name} {a:016x} {b:016x} {c:016x}");
                } else {
                    assert_eq!(got, want.to_bits(), "{name} {a:016x} {b:016x} {c:016x}");
                }
            };
            check("add", add_soft(a, b, D, RN, &mut fl), fa + fb);
            check("mul", mul_soft(a, b, D, RN, &mut fl), fa * fb);
            check("div", div_soft(a, b, D, RN, &mut fl), fa / fb);
            check("fma", fma(c, a, b, 0, D, RN, &mut fl), fa.mul_add(fb, fc));
            check("sqrt", sqrt_soft(a, D, RN, &mut fl), fa.sqrt());
            let (sa, sb) = ((a >> 32) as u32 as u64, b as u32 as u64);
            let (ga, gb) = (f32::from_bits(sa as u32), f32::from_bits(sb as u32));
            if !ga.is_nan() && !gb.is_nan() {
                let want = (ga * gb).to_bits() as u64;
                let got = mul_soft(sa, sb, S, RN, &mut fl);
                if !(ga * gb).is_nan() {
                    assert_eq!(got, want, "mul32 {sa:08x} {sb:08x}");
                }
                assert_eq!(convert(a, D, S, RN, &mut fl), (fa as f32).to_bits() as u64, "cvt {a:016x}");
            }
        }
    }

    /// Every fast path must produce the soft-float result *and* flags.
    #[test]
    fn fast_paths_agree() {
        let mut seed = 0x0123_4567_89ab_cdefu64;
        let mut hits = 0;
        for i in 0..400_000 {
            let (a, b, c) = (interesting(&mut seed), interesting(&mut seed), interesting(&mut seed));
            let (a, b, c, t) = if i & 1 == 0 {
                (a, b, c, D)
            } else {
                (a >> 32, b & 0xffff_ffff, c >> 32, S)
            };
            let nan = |x: u64| (x >> t.f) & t.emax_field() == t.emax_field() && x & t.fmask() != 0;
            if nan(a) || nan(b) || nan(c) {
                continue;
            }
            type Fast = fn(u64, u64, Fmt) -> Option<(u64, u32)>;
            type Soft = fn(u64, u64, Fmt, Rnd, &mut u32) -> u64;
            let ops: [(&str, Fast, Soft); 4] = [
                ("add", fast_add, add_soft),
                ("mul", fast_mul, mul_soft),
                ("div", fast_div, div_soft),
                ("sqrt", |a, _, t| fast_sqrt(a, t), |a, _, t, r, fl| sqrt_soft(a, t, r, fl)),
            ];
            for (name, fast, soft) in ops {
                if let Some((v, f)) = fast(a, b, t) {
                    hits += 1;
                    let mut fl = 0;
                    let w = soft(a, b, t, RN, &mut fl);
                    assert_eq!((v, f), (w, fl), "{name} {t:?} {a:x} {b:x}");
                }
            }
            if let Some((v, f)) = fast_fma(c, a, b, t) {
                hits += 1;
                let mut fl = 0;
                let w = fma_soft(c, a, b, 0, t, RN, &mut fl);
                assert_eq!((v, f), (w, fl), "fma {t:?} {c:x} {a:x} {b:x}");
            }
            let to = if t == D { S } else { D };
            if let Some((v, f)) = fast_convert(a, t, to) {
                hits += 1;
                let mut fl = 0;
                let w = convert_soft(a, t, to, RN, &mut fl);
                assert_eq!((v, f), (w, fl), "cvt {t:?}->{to:?} {a:x}");
            }
        }
        assert!(hits > 300_000, "fast paths barely exercised: {hits}");
    }

    #[test]
    fn modes_and_flags() {
        let one = 1.0f64.to_bits();
        let third = div(one, 3.0f64.to_bits(), D, RN, &mut 0);
        let mut fl = 0;
        let up = div(one, 3.0f64.to_bits(), D, Rnd { mode: 1, fz: false }, &mut fl);
        assert_eq!(up, third + 1);
        assert_eq!(fl, IXC);
        assert_eq!(div(one, 3.0f64.to_bits(), D, Rnd { mode: 3, fz: false }, &mut 0), third);
        // tininess before rounding: largest subnormal + half ulp rounds up to MIN_POSITIVE but is UFC
        let mut fl = 0;
        let r = round(false, (1u128 << 53) - 1, -1075, D, RN, &mut fl);
        assert_eq!(r, f64::MIN_POSITIVE.to_bits());
        assert_eq!(fl, UFC | IXC);
        // FZ: tiny results flush to zero with UFC only
        let mut fl = 0;
        let tiny = f64::MIN_POSITIVE.to_bits();
        assert_eq!(mul(tiny, 0.5f64.to_bits(), D, Rnd { mode: 0, fz: true }, &mut fl), 0);
        assert_eq!(fl, UFC);
        // overflow in RZ saturates to max normal
        let mut fl = 0;
        assert_eq!(add(f64::MAX.to_bits(), f64::MAX.to_bits(), D, Rnd { mode: 3, fz: false }, &mut fl), f64::MAX.to_bits());
        assert_eq!(fl, OFC | IXC);
        // x - x is -0 only when rounding toward -inf
        assert_eq!(add(one, one | (1 << 63), D, Rnd { mode: 2, fz: false }, &mut 0), 1 << 63);
        assert_eq!(add(one, one | (1 << 63), D, RN, &mut 0), 0);
        // conversions
        let mut fl = 0;
        assert_eq!(to_int((-2.5f64).to_bits(), D, 0, true, 32, 0, &mut fl), (-2i32) as u32 as u64);
        assert_eq!(fl, IXC);
        assert_eq!(to_int((-2.5f64).to_bits(), D, 4, true, 64, 0, &mut 0), (-3i64) as u64);
        let mut fl = 0;
        assert_eq!(to_int(1e300f64.to_bits(), D, 3, false, 32, 0, &mut fl), u32::MAX as u64);
        assert_eq!(fl, IOC);
        assert_eq!(from_int(false, (1u128 << 64) - 1, 0, D, RN, &mut 0), 18446744073709551616f64.to_bits());
        assert_eq!(round_int(2.5f64.to_bits(), D, 0, false, &mut 0), 2.0f64.to_bits());
        assert_eq!(round_int((-0.4f64).to_bits(), D, 0, false, &mut 0), (-0.0f64).to_bits());
    }
}

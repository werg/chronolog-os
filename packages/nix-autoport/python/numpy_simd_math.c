/* SPDX-License-Identifier: MIT
 *
 * exp, log, sin, cos and tanh of whole arrays for numpy on Wasm, two or four numbers at a time.
 *
 * numpy has such loops for AVX2, AVX-512 and processors with fused multiply-add. Wasm has none of these, so there it called the C library
 * once for each number. These do what the C library does (musl, which wasi-libc has too: Arm's optimized routines and FreeBSD's msun), operation
 * for operation, on several numbers at once. So each result has the same bits as the library's (tests/python-wheels-runtime.test.mjs), wherever
 * in an array a number lies.
 *
 * A pair with a number the library treats apart (too large, too small, no number, too near a multiple of pi/2) goes to the library.
 *
 * The tables are musl's files, which the build puts into musl/.
 */
#include <math.h>
#include <stdint.h>
#include <string.h>
#include <wasm_simd128.h>

#define hidden __attribute__((visibility("hidden")))
#define __exp_data chronolog_exp_data
#define __log_data chronolog_log_data
#define __exp2f_data chronolog_exp2f_data
#define __logf_data chronolog_logf_data
#include "musl/exp_data.c"
#undef N
#include "musl/log_data.c"
#undef N
#include "musl/exp2f_data.c"
#undef N
#include "musl/logf_data.c"

typedef double f64x2 __attribute__((vector_size(16)));
typedef int64_t i64x2 __attribute__((vector_size(16)));
typedef float f32x4 __attribute__((vector_size(16)));
typedef int32_t i32x4 __attribute__((vector_size(16)));

#define INLINE static inline __attribute__((always_inline))
#define SPLAT(x) ((f64x2){ (x), (x) })
#define SPLATI(x) ((i64x2){ (int64_t)(x), (int64_t)(x) })
#define ALL(m) wasm_i64x2_all_true((v128_t)(m))
#define ANY(m) wasm_v128_any_true((v128_t)(m))
#define SIGN SPLATI(0x8000000000000000)

INLINE f64x2 pick(i64x2 mask, f64x2 yes, f64x2 no) { return (f64x2)wasm_v128_bitselect((v128_t)yes, (v128_t)no, (v128_t)mask); }
INLINE f64x2 magnitude(f64x2 x) { return (f64x2)wasm_f64x2_abs((v128_t)x); }
/* The high word of a number that is not negative, as an integer to compare */
INLINE i64x2 high(f64x2 x) { return (i64x2)wasm_u64x2_shr((v128_t)x, 32); }
/* From and to integers that 32 bits hold */
INLINE f64x2 from_int(i64x2 k) { return (f64x2)wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle((v128_t)k, (v128_t)k, 0, 2, 0, 2)); }
INLINE i64x2 to_int(f64x2 x) { return (i64x2)wasm_i64x2_extend_low_i32x4(wasm_i32x4_trunc_sat_f64x2_zero((v128_t)x)); }

/* ---- exp */
INLINE int exp_f64x2(f64x2 x, f64x2 *out)
{
    if (!ALL(magnitude(x) < SPLAT(512.0))) return 0;
    const double *C = __exp_data.poly;
    f64x2 kd = x * SPLAT(__exp_data.invln2N) + SPLAT(__exp_data.shift);
    const i64x2 ki = (i64x2)kd;
    kd -= SPLAT(__exp_data.shift);
    const f64x2 r = x + kd * SPLAT(__exp_data.negln2hiN) + kd * SPLAT(__exp_data.negln2loN);
    const unsigned a = 2 * (ki[0] & ((1 << EXP_TABLE_BITS) - 1)), b = 2 * (ki[1] & ((1 << EXP_TABLE_BITS) - 1));
    const v128_t ta = wasm_v128_load(&__exp_data.tab[a]), tb = wasm_v128_load(&__exp_data.tab[b]);
    const f64x2 tail = (f64x2)wasm_i64x2_shuffle(ta, tb, 0, 2);
    const f64x2 scale = (f64x2)((i64x2)wasm_i64x2_shuffle(ta, tb, 1, 3) + (i64x2)wasm_i64x2_shl((v128_t)ki, 52 - EXP_TABLE_BITS));
    const f64x2 r2 = r * r;
    const f64x2 tmp = tail + r + r2 * (SPLAT(C[0]) + r * SPLAT(C[1])) + r2 * r2 * (SPLAT(C[2]) + r * SPLAT(C[3]));
    *out = scale + scale * tmp;
    return 1;
}

INLINE f64x2 expf_f64x2(f64x2 x)
{
    const double *C = __exp2f_data.poly_scaled;
    const f64x2 z = SPLAT(__exp2f_data.invln2_scaled) * x;
    f64x2 kd = z + SPLAT(__exp2f_data.shift);
    const i64x2 ki = (i64x2)kd;
    kd -= SPLAT(__exp2f_data.shift);
    const f64x2 r = z - kd;
    const int mask = (1 << EXP2F_TABLE_BITS) - 1;
    const i64x2 t = { (int64_t)__exp2f_data.tab[ki[0] & mask], (int64_t)__exp2f_data.tab[ki[1] & mask] };
    const f64x2 s = (f64x2)(t + (i64x2)wasm_i64x2_shl((v128_t)ki, 52 - EXP2F_TABLE_BITS));
    const f64x2 p = SPLAT(C[0]) * r + SPLAT(C[1]), r2 = r * r;
    return (p * r2 + (SPLAT(C[2]) * r + SPLAT(1.0))) * s;
}

/* ---- log */
#define LOG_OFF 0x3fe6000000000000
INLINE f64x2 log_near_one(f64x2 x)
{
    const double *B = __log_data.poly1;
    const f64x2 r = x - SPLAT(1.0), r2 = r * r, r3 = r * r2;
    const f64x2 y = r3 * (SPLAT(B[1]) + r * SPLAT(B[2]) + r2 * SPLAT(B[3]) +
        r3 * (SPLAT(B[4]) + r * SPLAT(B[5]) + r2 * SPLAT(B[6]) + r3 * (SPLAT(B[7]) + r * SPLAT(B[8]) + r2 * SPLAT(B[9]) + r3 * SPLAT(B[10]))));
    f64x2 w = r * SPLAT(0x1p27);
    const f64x2 rhi = r + w - w, rlo = r - rhi;
    w = rhi * rhi * SPLAT(B[0]);
    const f64x2 hi = r + w;
    f64x2 lo = r - hi + w;
    lo += SPLAT(B[0]) * rlo * (rhi + r);
    return y + lo + hi;
}
INLINE int log_f64x2(f64x2 x, f64x2 *out)
{
    const i64x2 ix = (i64x2)x;
    if (!ALL((ix >= SPLATI(0x0010000000000000)) & (ix < SPLATI(0x7ff0000000000000)))) return 0;
    const double *A = __log_data.poly;
    const i64x2 tmp = ix - SPLATI(LOG_OFF);
    const unsigned a = ((uint64_t)tmp[0] >> (52 - LOG_TABLE_BITS)) & ((1 << LOG_TABLE_BITS) - 1), b = ((uint64_t)tmp[1] >> (52 - LOG_TABLE_BITS)) & ((1 << LOG_TABLE_BITS) - 1);
    const f64x2 z = (f64x2)(ix - (tmp & SPLATI(0xfff0000000000000)));
    const v128_t ta = wasm_v128_load(&__log_data.tab[a]), tb = wasm_v128_load(&__log_data.tab[b]);
    const v128_t ca = wasm_v128_load(&__log_data.tab2[a]), cb = wasm_v128_load(&__log_data.tab2[b]);
    const f64x2 invc = (f64x2)wasm_i64x2_shuffle(ta, tb, 0, 2), logc = (f64x2)wasm_i64x2_shuffle(ta, tb, 1, 3);
    const f64x2 r = (z - (f64x2)wasm_i64x2_shuffle(ca, cb, 0, 2) - (f64x2)wasm_i64x2_shuffle(ca, cb, 1, 3)) * invc;
    const f64x2 kd = from_int((i64x2)wasm_i64x2_shr((v128_t)tmp, 52));
    const f64x2 w = kd * SPLAT(__log_data.ln2hi) + logc, hi = w + r, lo = w - hi + r + kd * SPLAT(__log_data.ln2lo);
    const f64x2 r2 = r * r;
    const f64x2 y = lo + r2 * SPLAT(A[0]) + r * r2 * (SPLAT(A[1]) + r * SPLAT(A[2]) + r2 * (SPLAT(A[3]) + r * SPLAT(A[4]))) + hi;
    /* Between 1 - 2^-4 and 1 + 0x1.09p-4 */
    const i64x2 near = (ix >= SPLATI(0x3fee000000000000)) & (ix < SPLATI(0x3ff1090000000000));
    *out = ANY(near) ? pick(near, log_near_one(x), y) : y;
    return 1;
}

INLINE f64x2 logf_f64x2(f64x2 z, f64x2 k, unsigned a, unsigned b)
{
    const double *A = __logf_data.poly;
    const v128_t ta = wasm_v128_load(&__logf_data.tab[a]), tb = wasm_v128_load(&__logf_data.tab[b]);
    const f64x2 r = z * (f64x2)wasm_i64x2_shuffle(ta, tb, 0, 2) - SPLAT(1.0);
    const f64x2 y0 = (f64x2)wasm_i64x2_shuffle(ta, tb, 1, 3) + k * SPLAT(__logf_data.ln2), r2 = r * r;
    return (SPLAT(A[0]) * r2 + (SPLAT(A[1]) * r + SPLAT(A[2]))) * r2 + (y0 + r);
}

/* ---- sin and cos */
INLINE f64x2 sin_kernel(f64x2 x, f64x2 y, i64x2 small)
{
    const f64x2 z = x * x, w = z * z, v = z * x;
    const f64x2 r = SPLAT(8.33333333332248946124e-03) + z * (SPLAT(-1.98412698298579493134e-04) + z * SPLAT(2.75573137070700676789e-06)) +
        z * w * (SPLAT(-2.50507602534068634195e-08) + z * SPLAT(1.58969099521155010221e-10));
    const f64x2 S1 = SPLAT(-1.66666666666666324348e-01);
    const f64x2 reduced = x - ((z * (SPLAT(0.5) * y - v * r) - y) - v * S1);
    return pick(small, x + v * (S1 + z * r), reduced);
}
INLINE f64x2 cos_kernel(f64x2 x, f64x2 y)
{
    const f64x2 z = x * x, ww = z * z;
    const f64x2 r = z * (SPLAT(4.16666666666666019037e-02) + z * (SPLAT(-1.38888888888741095749e-03) + z * SPLAT(2.48015872894767294178e-05))) +
        ww * ww * (SPLAT(-2.75573143513906633035e-07) + z * (SPLAT(2.08757232129817482790e-09) + z * SPLAT(-1.13596475577881948265e-11)));
    const f64x2 hz = SPLAT(0.5) * z, w = SPLAT(1.0) - hz;
    return w + (((SPLAT(1.0) - w) - hz) + (z * r - x * y));
}
/* `quarter`: 0 for sin and 1 for cos, which is sin a quarter turn on */
INLINE int sincos_f64x2(f64x2 x, f64x2 *out, int quarter)
{
    const f64x2 ax = magnitude(x);
    const i64x2 ix = high(ax), small = ix <= SPLATI(0x3fe921fb);
    /* Where the library picks the multiple of pi/2 by the high word alone, it may pick another */
    const i64x2 edge = (ix == SPLATI(0x4002d97c)) | (ix == SPLATI(0x400f6a7a)) |
        (ix == SPLATI(0x4015fdbb)) | (ix == SPLATI(0x4015fdbc)) | (ix == SPLATI(0x401c463a)) | (ix == SPLATI(0x401c463b));
    if (!ALL((ix < SPLATI(0x413921fb)) & ~edge)) return 0;
    f64x2 y0 = ax, y1 = SPLAT(0.0), s, c;
    i64x2 n = SPLATI(0);
    if (!ALL(small)) {
        const f64x2 fn = (f64x2)wasm_v128_andnot(wasm_f64x2_nearest((v128_t)(ax * SPLAT(6.36619772367581382433e-01))), (v128_t)small);
        const f64x2 r = ax - fn * SPLAT(1.57079632673412561417e+00), w = fn * SPLAT(6.07710050650619224932e-11);
        y0 = r - w;
        /* So near a multiple of pi/2 that more of its digits are needed */
        const i64x2 lost = (i64x2)wasm_u64x2_shr((v128_t)ax, 52) - (i64x2)wasm_u64x2_shr((v128_t)magnitude(y0), 52) > SPLATI(16);
        if (ANY(lost & ~small)) return 0;
        y1 = (r - y0) - w;
        n = to_int(fn);
    }
    n += SPLATI(quarter);
    const i64x2 odd = (n & SPLATI(1)) != SPLATI(0);
    s = sin_kernel(y0, y1, small);
    c = cos_kernel(y0, y1);
    i64x2 sign = (i64x2)wasm_i64x2_shl((v128_t)(n & SPLATI(2)), 62);
    if (!quarter) sign ^= (i64x2)x & SIGN;
    *out = (f64x2)((i64x2)pick(odd, c, s) ^ sign);
    return 1;
}

INLINE int sincosf_f64x2(f64x2 x, f64x2 *out, int quarter)
{
    const f64x2 ax = magnitude(x);
    if (!ALL(ax < SPLAT(0x1.921fb6p+28))) return 0;
    const f64x2 fn = (f64x2)wasm_f64x2_nearest((v128_t)(ax * SPLAT(6.36619772367581382433e-01)));
    const f64x2 far = ax - fn * SPLAT(1.57079631090164184570e+00) - fn * SPLAT(1.58932547735281966916e-08);
    const f64x2 y = pick(fn <= SPLAT(4.0), ax - fn * SPLAT(1.57079632679489661923), far);
    const i64x2 n = to_int(fn) + SPLATI(quarter), odd = (n & SPLATI(1)) != SPLATI(0);
    const f64x2 z = y * y, w = z * z, v = z * y;
    const f64x2 s = (y + v * (SPLAT(-0x15555554cbac77.0p-55) + z * SPLAT(0x111110896efbb2.0p-59))) + v * w * (SPLAT(-0x1a00f9e2cae774.0p-65) + z * SPLAT(0x16cd878c3b46a7.0p-71));
    const f64x2 c = ((SPLAT(1.0) + z * SPLAT(-0x1ffffffd0c5e81.0p-54)) + w * SPLAT(0x155553e1053a42.0p-57)) + (w * z) * (SPLAT(-0x16c087e80f1e27.0p-62) + z * SPLAT(0x199342e0ee5069.0p-68));
    i64x2 sign = (i64x2)wasm_i64x2_shl((v128_t)(n & SPLATI(2)), 62);
    if (!quarter) sign ^= (i64x2)x & SIGN;
    *out = (f64x2)((i64x2)pick(odd, c, s) ^ sign);
    return 1;
}

/* ---- tanh, by e^x - 1 */
INLINE int tanh_f64x2(f64x2 x, f64x2 *out)
{
    const f64x2 ax = magnitude(x);
    if (!ALL(ax <= SPLAT(__builtin_inf()))) return 0;
    const i64x2 w = high(ax), most = w > SPLATI(0x40340000), large = w > SPLATI(0x3fe193ea), middle = w > SPLATI(0x3fd058ae);
    /* e^a - 1 */
    const f64x2 a = pick(middle, ax + ax, -(ax + ax));
    const i64x2 ha = high(magnitude(a));
    f64x2 kd = (f64x2)wasm_f64x2_trunc((v128_t)(SPLAT(1.44269504088896338700e+00) * a + SPLAT(0.5)));
    kd = pick(ha < SPLATI(0x3ff0a2b2), pick(middle, SPLAT(1.0), SPLAT(-1.0)), kd);
    kd = pick(ha > SPLATI(0x3fd62e42), kd, SPLAT(0.0));
    kd = pick(most, SPLAT(2.0), kd);
    const f64x2 hi = a - kd * SPLAT(6.93147180369123816490e-01), lo = kd * SPLAT(1.90821492927058770002e-10);
    const f64x2 v = hi - lo, c = (hi - v) - lo;
    const f64x2 hfx = SPLAT(0.5) * v, hxs = v * hfx;
    const f64x2 r1 = SPLAT(1.0) + hxs * (SPLAT(-3.33333333333331316428e-02) + hxs * (SPLAT(1.58730158725481460165e-03) + hxs * (SPLAT(-7.93650757867487942473e-05) +
        hxs * (SPLAT(4.00821782732936239552e-06) + hxs * SPLAT(-2.01099218183624371326e-07)))));
    const f64x2 q = SPLAT(3.0) - r1 * hfx, e0 = hxs * ((r1 - q) / (SPLAT(6.0) - v * q));
    const f64x2 e = v * (e0 - c) - c - hxs;
    const i64x2 k = to_int(kd);
    const f64x2 up = (f64x2)wasm_i64x2_shl((v128_t)(k + SPLATI(0x3ff)), 52), down = (f64x2)wasm_i64x2_shl((v128_t)(SPLATI(0x3ff) - k), 52);
    f64x2 t = pick(k < SPLATI(20), (v - e + (SPLAT(1.0) - down)) * up, (v - (e + down) + SPLAT(1.0)) * up);
    t = pick(k > SPLATI(56), (v - e + SPLAT(1.0)) * up - SPLAT(1.0), t);
    if (ANY(k < SPLATI(2))) {
        t = pick(k == SPLATI(1), pick(v < SPLAT(-0.25), SPLAT(-2.0) * (e - (v + SPLAT(0.5))), SPLAT(1.0) + SPLAT(2.0) * (v - e)), t);
        t = pick(k == SPLATI(0), v - (v * e0 - hxs), t);
        t = pick(k == SPLATI(-1), SPLAT(0.5) * (v - e) - SPLAT(0.5), t);
    }
    const f64x2 part = pick(large, SPLAT(2.0), pick(middle, t, -t)) / (t + SPLAT(2.0));
    const f64x2 y = pick(most, SPLAT(1.0), pick(large, SPLAT(1.0) - part, part));
    *out = (f64x2)((i64x2)y | ((i64x2)x & SIGN));
    return 1;
}

/* ---- arrays */
#define F64_LOOP(NAME, PAIR, ONE) \
void chronolog_##NAME##_f64(const char *in, intptr_t is, char *out, intptr_t os, intptr_t n) \
{ \
    while (n > 0) { \
        f64x2 y; \
        if (is == 8 && os == 8) { \
            for (; n >= 2 && PAIR((f64x2)wasm_v128_load(in), &y); n -= 2, in += 16, out += 16) wasm_v128_store(out, (v128_t)y); \
        } else { \
            for (; n >= 2 && PAIR((f64x2)wasm_v128_load64_lane(in + is, wasm_v128_load64_zero(in), 1), &y); n -= 2, in += 2 * is, out += 2 * os) { \
                wasm_v128_store64_lane(out, (v128_t)y, 0); \
                wasm_v128_store64_lane(out + os, (v128_t)y, 1); \
            } \
        } \
        for (int i = 0; i < 2 && n > 0; i++, n--, in += is, out += os) { \
            double x; \
            memcpy(&x, in, 8); \
            x = ONE(x); \
            memcpy(out, &x, 8); \
        } \
    } \
}
F64_LOOP(exp, exp_f64x2, exp)
F64_LOOP(log, log_f64x2, log)
INLINE int sin_f64x2(f64x2 x, f64x2 *out) { return sincos_f64x2(x, out, 0); }
INLINE int cos_f64x2(f64x2 x, f64x2 *out) { return sincos_f64x2(x, out, 1); }
F64_LOOP(sin, sin_f64x2, sin)
F64_LOOP(cos, cos_f64x2, cos)
F64_LOOP(tanh, tanh_f64x2, tanh)

INLINE f64x2 lower(f32x4 x) { return (f64x2)wasm_f64x2_promote_low_f32x4((v128_t)x); }
INLINE f64x2 upper(f32x4 x) { return (f64x2)wasm_f64x2_promote_low_f32x4(wasm_i64x2_shuffle((v128_t)x, (v128_t)x, 1, 1)); }
INLINE f32x4 joined(f64x2 a, f64x2 b) { return (f32x4)wasm_i64x2_shuffle(wasm_f32x4_demote_f64x2_zero((v128_t)a), wasm_f32x4_demote_f64x2_zero((v128_t)b), 0, 2); }

INLINE int exp_f32x4(f32x4 x, f32x4 *out)
{
    if (!wasm_i32x4_all_true(wasm_f32x4_lt(wasm_f32x4_abs((v128_t)x), wasm_f32x4_splat(88.0f)))) return 0;
    *out = joined(expf_f64x2(lower(x)), expf_f64x2(upper(x)));
    return 1;
}
INLINE int log_f32x4(f32x4 x, f32x4 *out)
{
    const v128_t ix = (v128_t)x;
    if (!wasm_i32x4_all_true(wasm_v128_and(wasm_i32x4_ge(ix, wasm_i32x4_splat(0x00800000)), wasm_i32x4_lt(ix, wasm_i32x4_splat(0x7f800000))))) return 0;
    const v128_t tmp = wasm_i32x4_sub(ix, wasm_i32x4_splat(0x3f330000)), k = wasm_i32x4_shr(tmp, 23);
    const i32x4 i = (i32x4)wasm_v128_and(wasm_u32x4_shr(tmp, 23 - LOGF_TABLE_BITS), wasm_i32x4_splat((1 << LOGF_TABLE_BITS) - 1));
    const f32x4 z = (f32x4)wasm_i32x4_sub(ix, wasm_v128_and(tmp, wasm_i32x4_splat((int32_t)0xff800000)));
    *out = joined(logf_f64x2(lower(z), (f64x2)wasm_f64x2_convert_low_i32x4(k), i[0], i[1]),
        logf_f64x2(upper(z), (f64x2)wasm_f64x2_convert_low_i32x4(wasm_i64x2_shuffle(k, k, 1, 1)), i[2], i[3]));
    return 1;
}
#define BY_HALVES(NAME, PAIR) \
INLINE int NAME(f32x4 x, f32x4 *out) \
{ \
    f64x2 a, b; \
    if (!PAIR(lower(x), &a) || !PAIR(upper(x), &b)) return 0; \
    *out = joined(a, b); \
    return 1; \
}
INLINE int sinf_f64x2(f64x2 x, f64x2 *out) { return sincosf_f64x2(x, out, 0); }
INLINE int cosf_f64x2(f64x2 x, f64x2 *out) { return sincosf_f64x2(x, out, 1); }
BY_HALVES(sin_f32x4, sinf_f64x2)
BY_HALVES(cos_f32x4, cosf_f64x2)

INLINE f32x4 pick4(i32x4 mask, f32x4 yes, f32x4 no) { return (f32x4)wasm_v128_bitselect((v128_t)yes, (v128_t)no, (v128_t)mask); }
#define FOUR(x) ((f32x4){ (x), (x), (x), (x) })
#define FOURI(x) ((i32x4){ (x), (x), (x), (x) })
INLINE int tanh_f32x4(f32x4 x, f32x4 *out)
{
    const f32x4 ax = (f32x4)wasm_f32x4_abs((v128_t)x);
    const i32x4 w = (i32x4)ax;
    if (!wasm_i32x4_all_true((v128_t)(w <= FOURI(0x7f800000)))) return 0;
    const i32x4 most = w > FOURI(0x41200000), large = w > FOURI(0x3f0c9f54), middle = w > FOURI(0x3e82c578);
    const f32x4 a = pick4(middle, ax + ax, -(ax + ax));
    const i32x4 ha = (i32x4)wasm_f32x4_abs((v128_t)a);
    f32x4 kd = (f32x4)wasm_f32x4_trunc((v128_t)(FOUR(1.4426950216e+00f) * a + FOUR(0.5f)));
    kd = pick4(ha < FOURI(0x3f851592), pick4(middle, FOUR(1.0f), FOUR(-1.0f)), kd);
    kd = pick4(ha > FOURI(0x3eb17218), kd, FOUR(0.0f));
    kd = pick4(most, FOUR(2.0f), kd);
    const f32x4 hi = a - kd * FOUR(6.9313812256e-01f), lo = kd * FOUR(9.0580006145e-06f);
    const f32x4 v = hi - lo, c = (hi - v) - lo;
    const f32x4 hfx = FOUR(0.5f) * v, hxs = v * hfx;
    const f32x4 r1 = FOUR(1.0f) + hxs * (FOUR(-3.3333212137e-2f) + hxs * FOUR(1.5807170421e-3f));
    const f32x4 q = FOUR(3.0f) - r1 * hfx, e0 = hxs * ((r1 - q) / (FOUR(6.0f) - v * q));
    const f32x4 e = v * (e0 - c) - c - hxs;
    const i32x4 k = (i32x4)wasm_i32x4_trunc_sat_f32x4((v128_t)kd);
    const f32x4 up = (f32x4)wasm_i32x4_shl((v128_t)(k + FOURI(0x7f)), 23), down = (f32x4)wasm_i32x4_shl((v128_t)(FOURI(0x7f) - k), 23);
    f32x4 t = pick4(k < FOURI(23), (v - e + (FOUR(1.0f) - down)) * up, (v - (e + down) + FOUR(1.0f)) * up);
    if (wasm_v128_any_true((v128_t)(k < FOURI(2)))) {
        t = pick4(k == FOURI(1), pick4(v < FOUR(-0.25f), FOUR(-2.0f) * (e - (v + FOUR(0.5f))), FOUR(1.0f) + FOUR(2.0f) * (v - e)), t);
        t = pick4(k == FOURI(0), v - (v * e0 - hxs), t);
        t = pick4(k == FOURI(-1), FOUR(0.5f) * (v - e) - FOUR(0.5f), t);
    }
    const f32x4 part = pick4(large, FOUR(2.0f), pick4(middle, t, -t)) / (t + FOUR(2.0f));
    const f32x4 y = pick4(most, FOUR(1.0f), pick4(large, FOUR(1.0f) - part, part));
    *out = (f32x4)((i32x4)y | ((i32x4)x & FOURI((int32_t)0x80000000)));
    return 1;
}

INLINE f32x4 gather(const char *in, intptr_t is)
{
    return (f32x4)wasm_v128_load32_lane(in + 3 * is, wasm_v128_load32_lane(in + 2 * is, wasm_v128_load32_lane(in + is, wasm_v128_load32_zero(in), 1), 2), 3);
}
#define F32_LOOP(NAME, FOUR, ONE) \
void chronolog_##NAME##_f32(const char *in, intptr_t is, char *out, intptr_t os, intptr_t n) \
{ \
    while (n > 0) { \
        f32x4 y; \
        if (is == 4 && os == 4) { \
            for (; n >= 4 && FOUR((f32x4)wasm_v128_load(in), &y); n -= 4, in += 16, out += 16) wasm_v128_store(out, (v128_t)y); \
        } else { \
            for (; n >= 4 && FOUR(gather(in, is), &y); n -= 4, in += 4 * is, out += 4 * os) { \
                wasm_v128_store32_lane(out, (v128_t)y, 0); \
                wasm_v128_store32_lane(out + os, (v128_t)y, 1); \
                wasm_v128_store32_lane(out + 2 * os, (v128_t)y, 2); \
                wasm_v128_store32_lane(out + 3 * os, (v128_t)y, 3); \
            } \
        } \
        for (int i = 0; i < 4 && n > 0; i++, n--, in += is, out += os) { \
            float x; \
            memcpy(&x, in, 4); \
            x = ONE(x); \
            memcpy(out, &x, 4); \
        } \
    } \
}
F32_LOOP(exp, exp_f32x4, expf)
F32_LOOP(log, log_f32x4, logf)
F32_LOOP(sin, sin_f32x4, sinf)
F32_LOOP(cos, cos_f32x4, cosf)
F32_LOOP(tanh, tanh_f32x4, tanhf)

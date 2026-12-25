/* SPDX-License-Identifier: BSD-3-Clause */
/* OpenBLAS's inner matrix product (GEMM, and TRMM with -DTRMMKERNEL) for Wasm SIMD: 8x4 numbers of
 * single and 4x4 of double precision at a time, GEMM_UNROLL_M by GEMM_UNROLL_N as param.h has them.
 * OpenBLAS's own for Wasm takes 2x2, and reorders all it reads. The packed A holds the numbers of a
 * block's rows one column after the other, and the packed B those of its columns one row after the
 * other. Each sum adds its products in their order, so a block of any size gives the same bits. */
#include "common.h"
#include <wasm_simd128.h>

typedef FLOAT vec __attribute__((vector_size(16), aligned(sizeof(FLOAT))));
#define LANES ((int)(16 / sizeof(FLOAT)))
#ifdef DOUBLE
#define SPLAT(at) ((vec)wasm_v128_load64_splat(at))
#else
#define SPLAT(at) ((vec)wasm_v128_load32_splat(at))
#endif

#if defined(LEFT)
#define ON_LEFT 1
#else
#define ON_LEFT 0
#endif
#if defined(TRANSA)
#define TRANSPOSED 1
#else
#define TRANSPOSED 0
#endif
#define BACKWARDS (ON_LEFT != TRANSPOSED)

/* C[m x n] += alpha * A * B, or = alpha * A * B for TRMM. m and n are constants where it is called. */
static inline __attribute__((always_inline)) void block(int m, int n, BLASLONG k, FLOAT alpha, const FLOAT *a, const FLOAT *b, FLOAT *c, BLASLONG ldc) {
  if (m >= LANES) {
    const int vecs = m / LANES;
    vec sum[4][2] = {{{0}}};
    for (; k > 0; k--, a += m, b += n) {
      vec row[2];
      for (int i = 0; i < vecs; i++) row[i] = *(const vec *)(a + i * LANES);
      for (int j = 0; j < n; j++) {
        const vec by = SPLAT(b + j);
        for (int i = 0; i < vecs; i++) sum[j][i] += row[i] * by;
      }
    }
    for (int j = 0; j < n; j++) for (int i = 0; i < vecs; i++) {
      vec *to = (vec *)(c + j * ldc + i * LANES);
#ifdef TRMMKERNEL
      *to = sum[j][i] * alpha;
#else
      *to += sum[j][i] * alpha;
#endif
    }
  } else {
    FLOAT sum[4][2] = {{0}};
    for (; k > 0; k--, a += m, b += n)
      for (int j = 0; j < n; j++) for (int i = 0; i < m; i++) sum[j][i] += a[i] * b[j];
    for (int j = 0; j < n; j++) for (int i = 0; i < m; i++) {
#ifdef TRMMKERNEL
      c[j * ldc + i] = sum[j][i] * alpha;
#else
      c[j * ldc + i] += sum[j][i] * alpha;
#endif
    }
  }
}

int CNAME(BLASLONG bm, BLASLONG bn, BLASLONG bk, FLOAT alpha, FLOAT *ba, FLOAT *bb, FLOAT *C, BLASLONG ldc
#ifdef TRMMKERNEL
          , BLASLONG offset
#endif
) {
#ifdef TRMMKERNEL
  BLASLONG off = ON_LEFT ? 0 : -offset;
  /* The part of the triangle that is not zero: from `off` on, or up to and with this block. */
#define PART(m, n) \
    const BLASLONG from = BACKWARDS ? off : 0, k = BACKWARDS ? bk - off : off + (ON_LEFT ? (m) : (n)); \
    if (ON_LEFT) off += (m);
#else
#define PART(m, n) const BLASLONG from = 0, k = bk;
#endif
#define ROWS(m, n) { \
    PART(m, n) \
    block(m, n, k, alpha, a + from * (m), bb + from * (n), c, ldc); \
    a += bk * (m); \
    c += (m); \
  }
#ifdef TRMMKERNEL
#define START if (ON_LEFT) off = offset;
#define END(n) if (!ON_LEFT) off += (n);
#else
#define START
#define END(n)
#endif
#if GEMM_DEFAULT_UNROLL_M == 8
#define MANY(n) for (; left >= 8; left -= 8) ROWS(8, n) if (left & 4) ROWS(4, n)
#else
#define MANY(n) for (; left >= 4; left -= 4) ROWS(4, n)
#endif
#define COLUMNS(n) { \
    const FLOAT *a = ba; \
    FLOAT *c = C; \
    BLASLONG left = bm; \
    START \
    MANY(n) \
    if (left & 2) ROWS(2, n) \
    if (left & 1) ROWS(1, n) \
    END(n) \
    bb += bk * (n); \
    C += ldc * (n); \
  }
  for (; bn >= 4; bn -= 4) COLUMNS(4)
  if (bn & 2) COLUMNS(2)
  if (bn & 1) COLUMNS(1)
  return 0;
}

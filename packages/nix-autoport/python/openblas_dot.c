/* SPDX-License-Identifier: BSD-3-Clause */
/* OpenBLAS's products with vectors for Wasm SIMD: DOT, and GEMV_T with ROWS defined. C may
 * not change the order of a sum, so a plain loop stays one number at a time: here the lanes of four
 * vectors are summed on their own and then together, the same way on every machine. */
#include "common.h"

typedef FLOAT vec __attribute__((vector_size(16), aligned(sizeof(FLOAT))));
#define LANES ((BLASLONG)(16 / sizeof(FLOAT)))

static inline __attribute__((always_inline)) FLOAT product(BLASLONG n, const FLOAT *x, const FLOAT *y) {
  vec sum[4] = {{0}};
  BLASLONG i = 0;
  for (; i + 4 * LANES <= n; i += 4 * LANES)
    for (int v = 0; v < 4; v++) sum[v] += *(const vec *)(x + i + v * LANES) * *(const vec *)(y + i + v * LANES);
  for (; i + LANES <= n; i += LANES) sum[0] += *(const vec *)(x + i) * *(const vec *)(y + i);
  const vec all = (sum[0] + sum[1]) + (sum[2] + sum[3]);
  FLOAT dot = 0;
  for (int lane = 0; lane < LANES; lane++) dot += all[lane];
  for (; i < n; i++) dot += x[i] * y[i];
  return dot;
}

#ifdef ROWS
int CNAME(BLASLONG m, BLASLONG n, BLASLONG unused, FLOAT alpha, FLOAT *a, BLASLONG lda, FLOAT *x, BLASLONG inc_x, FLOAT *y, BLASLONG inc_y, FLOAT *buffer) {
  if (inc_x != 1) {
    for (BLASLONG i = 0; i < m; i++) buffer[i] = x[i * inc_x];
    x = buffer;
  }
  for (BLASLONG j = 0; j < n; j++) y[j * inc_y] += alpha * product(m, a + j * lda, x);
  return 0;
}
#else
FLOAT CNAME(BLASLONG n, FLOAT *x, BLASLONG inc_x, FLOAT *y, BLASLONG inc_y) {
  if (n < 1) return 0;
  if (inc_x == 1 && inc_y == 1) return product(n, x, y);
  FLOAT dot = 0;
  for (BLASLONG i = 0; i < n; i++) dot += y[i * inc_y] * x[i * inc_x];
  return dot;
}
#endif

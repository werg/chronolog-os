/* SPDX-License-Identifier: MIT */
/* A large matrix product on several cores (docs/PYTHON_WHEELS.md, "One product on several cores"). */
#include <stdint.h>

/* C[m x n] = alpha * op(A)[m x k] * op(B)[k x n] + beta * C, column after column, of floats (size 4) or doubles (8) */
struct product {
  int32_t size, transa, transb, m, n, k, lda, ldb, ldc;
  const void *a, *b;
  void *c;
  double alpha, beta;
};
/* Computes the rows and columns of C from the first to before the second number, here */
typedef void block_here(void *of, const long rows[2], const long columns[2]);

/* What a helper finds in the file it is started with, at its number: where its matrices are, each without gaps */
struct part {
  int32_t size, transa, transb, m, n, k;
  int64_t a, b, c;
  double alpha, beta;
};

/* Set once the library knows its helper program: whether it has computed all of the product */
#define PRODUCT_IN_PARTS chronolog_product_in_parts

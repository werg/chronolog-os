# SPDX-License-Identifier: MIT
"""Lets OpenBLAS's matrix product of real numbers go in parts (openblas_parts.c), run in its source: python3 -I openblas_parts.py"""
import pathlib

PATH = pathlib.Path("interface/gemm.c")
REAL = "#if !defined(COMPLEX) && !defined(XDOUBLE) && !defined(BFLOAT16) && !defined(HFLOAT16)\n"
START = "#ifndef CBLAS\n\nvoid NAME("
CALL = "    (gemm[(transb << 2) | transa])(&args, NULL, NULL, sa, sb, 0);\n"

text = PATH.read_text()
if text.count(START) != 1 or text.count(CALL) != 1:
    raise SystemExit("OpenBLAS moved: interface/gemm.c")
text = text.replace(START, REAL + """#include "openblas_parts.h"
__attribute__((weak, visibility("hidden"))) int (*PRODUCT_IN_PARTS)(const struct product *, block_here *, void *);
struct here { blas_arg_t *args; int (*gemm)(blas_arg_t *, BLASLONG *, BLASLONG *, IFLOAT *, IFLOAT *, BLASLONG); IFLOAT *sa, *sb; };
static void compute_here(void *of, const long rows[2], const long columns[2]) {
  const struct here *h = of;
  h->gemm(h->args, (BLASLONG *)rows, (BLASLONG *)columns, h->sa, h->sb, 0);
}
#endif

""" + START)
text = text.replace(CALL, REAL + """    const struct product whole = { sizeof(FLOAT), transa, transb, args.m, args.n, args.k, args.lda, args.ldb, args.ldc,
      args.a, args.b, args.c, *(FLOAT *)args.alpha, *(FLOAT *)args.beta };
    struct here here = { &args, gemm[(transb << 2) | transa], sa, sb };
    if (PRODUCT_IN_PARTS == NULL || !PRODUCT_IN_PARTS(&whole, compute_here, &here))
#endif
""" + CALL)
PATH.write_text(text)

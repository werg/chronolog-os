
# Real numbers. Products with vectors are openblas_dot.c
SDOTKERNEL      = dot_simd.c
DDOTKERNEL      = dot_simd.c
SGEMVTKERNEL    = gemv_t_simd.c
DGEMVTKERNEL    = gemv_t_simd.c

# The matrix product is openblas_gemm.c, in blocks of 8x4 (single) and 4x4 (double)
STRMMKERNEL     = gemm_simd.c
DTRMMKERNEL     = gemm_simd.c
SGEMMKERNEL     = gemm_simd.c
SGEMMINCOPY     = ../generic/gemm_ncopy_8.c
SGEMMITCOPY     = ../generic/gemm_tcopy_8.c
SGEMMONCOPY     = ../generic/gemm_ncopy_4.c
SGEMMOTCOPY     = ../generic/gemm_tcopy_4.c
SGEMMINCOPYOBJ  = sgemm_incopy$(TSUFFIX).$(SUFFIX)
SGEMMITCOPYOBJ  = sgemm_itcopy$(TSUFFIX).$(SUFFIX)
SGEMMONCOPYOBJ  = sgemm_oncopy$(TSUFFIX).$(SUFFIX)
SGEMMOTCOPYOBJ  = sgemm_otcopy$(TSUFFIX).$(SUFFIX)
DGEMMKERNEL     = gemm_simd.c
DGEMMONCOPY     = ../generic/gemm_ncopy_4.c
DGEMMOTCOPY     = ../generic/gemm_tcopy_4.c
DGEMMONCOPYOBJ  = dgemm_oncopy$(TSUFFIX).$(SUFFIX)
DGEMMOTCOPYOBJ  = dgemm_otcopy$(TSUFFIX).$(SUFFIX)
STRSMKERNEL_LN  = ../generic/trsm_kernel_LN.c
STRSMKERNEL_LT  = ../generic/trsm_kernel_LT.c
STRSMKERNEL_RN  = ../generic/trsm_kernel_RN.c
STRSMKERNEL_RT  = ../generic/trsm_kernel_RT.c
DTRSMKERNEL_LN  = ../generic/trsm_kernel_LN.c
DTRSMKERNEL_LT  = ../generic/trsm_kernel_LT.c
DTRSMKERNEL_RN  = ../generic/trsm_kernel_RN.c
DTRSMKERNEL_RT  = ../generic/trsm_kernel_RT.c

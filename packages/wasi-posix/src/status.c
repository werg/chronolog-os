/* SPDX-License-Identifier: MIT */
#include <wasi/api.h>

/* An exit status has 8 bits: exit(-1) is 255. The linker sends every exit here (--wrap in default.nix). */
_Noreturn void __real___wasi_proc_exit(__wasi_exitcode_t status);
_Noreturn void __wrap___wasi_proc_exit(__wasi_exitcode_t status) { __real___wasi_proc_exit(status & 0xff); }

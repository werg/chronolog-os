/* SPDX-License-Identifier: MIT */
#include <wasi/api.h>

/* The linker sends every exit here (--wrap in packages/nix-autoport/default.nix). */

/* An exit status has 8 bits: exit(-1) is 255. */
_Noreturn void __real___wasi_proc_exit(__wasi_exitcode_t status);
_Noreturn void __wrap___wasi_proc_exit(__wasi_exitcode_t status) { __real___wasi_proc_exit(status & 0xff); }

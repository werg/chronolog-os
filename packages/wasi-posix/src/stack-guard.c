/* SPDX-License-Identifier: MIT */
/* The guard of code compiled with -fstack-protector. wasi-libc's file, which this one is in place of, draws it at the start
 * of every program: a start that draws a random number is another one for everybody who starts the program. A guard
 * that is known protects as well here: whoever can read the log can work out what a program drew, and the return
 * addresses of WebAssembly are not in its memory. */
#include <stdint.h>
#include <string.h>

uintptr_t __stack_chk_guard = (uintptr_t)0xa35bf100u; /* a NUL first, so no string function writes over it unseen */

void __init_ssp(void *entropy) {
  if (entropy) memcpy(&__stack_chk_guard, entropy, sizeof __stack_chk_guard);
}

_Noreturn void __stack_chk_fail(void) { __builtin_trap(); }
_Noreturn void __stack_chk_fail_local(void) __attribute__((weak, alias("__stack_chk_fail")));

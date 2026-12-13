/* SPDX-License-Identifier: MIT */
/* sigsetjmp on wasi-libc's setjmp (which needs -mllvm -wasm-enable-sjlj). The jmp_buf has musl's
 * layout, with room for the flag and signal mask; siglongjmp restores the mask when sigsetjmp
 * saved it. sigsetjmp is a macro because the setjmp transform works only in the caller. */
#include_next <setjmp.h>
#ifndef CHRONOLOG_POSIX_SETJMP_H
#define CHRONOLOG_POSIX_SETJMP_H
#ifdef __cplusplus
extern "C" {
#endif
void __chronolog_sigsave(jmp_buf, int);
#define sigsetjmp(env, savemask) (__chronolog_sigsave((env), (savemask)), setjmp(env))
#ifdef __cplusplus
}
#endif
#endif

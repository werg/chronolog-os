/* SPDX-License-Identifier: MIT */
/* chronolog-posix: musl's sigset_t, so every signal number (1..64) has a bit. This shadows
 * wasi-libc's one-byte placeholder of the same name, which no libc.a interface reads. */
#ifndef __wasilibc___typedef_sigset_t_h
#define __wasilibc___typedef_sigset_t_h
typedef struct __sigset_t { unsigned long __bits[128 / sizeof(long)]; } sigset_t;
#endif

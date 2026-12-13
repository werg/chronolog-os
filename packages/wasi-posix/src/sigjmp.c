/* SPDX-License-Identifier: MIT */
#include <setjmp.h>
#include <signal.h>
#include <stddef.h>
#include <string.h>

_Static_assert(sizeof(sigset_t) <= sizeof(((jmp_buf){0})->__ss), "jmp_buf holds a signal mask");

void __chronolog_sigsave(jmp_buf env, int savemask) {
  env->__fl = savemask != 0;
  if (savemask) {
    sigset_t mask;
    sigprocmask(SIG_BLOCK, NULL, &mask);
    memcpy(env->__ss, &mask, sizeof mask);
  }
}

_Noreturn void siglongjmp(sigjmp_buf env, int value) {
  if (env->__fl) {
    sigset_t mask;
    memcpy(&mask, env->__ss, sizeof mask);
    sigprocmask(SIG_SETMASK, &mask, NULL);
  }
  longjmp(env, value);
}

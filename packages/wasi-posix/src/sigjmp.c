/* SPDX-License-Identifier: MIT */
#include <setjmp.h>
#include <signal.h>
#include <stddef.h>
#include <string.h>

_Static_assert(sizeof(sigset_t) <= sizeof(((jmp_buf){0})->__ss), "jmp_buf holds a signal mask");

int __chronolog_signal_depth(void);
void __chronolog_signal_depth_restore(int saved);

/* `__fl` keeps whether the mask was saved (bit 0) and the handler depth at sigsetjmp (above it). */
void __chronolog_sigsave(jmp_buf env, int savemask) {
  env->__fl = (savemask != 0) | ((unsigned long)__chronolog_signal_depth() << 1);
  if (savemask) {
    sigset_t mask;
    sigprocmask(SIG_BLOCK, NULL, &mask);
    memcpy(env->__ss, &mask, sizeof mask);
  }
}

_Noreturn void siglongjmp(sigjmp_buf env, int value) {
  if (env->__fl & 1) {
    sigset_t mask;
    memcpy(&mask, env->__ss, sizeof mask);
    sigprocmask(SIG_SETMASK, &mask, NULL);
  }
  /* Leaving a handler this way ends it: the depth is again what it was at sigsetjmp. */
  __chronolog_signal_depth_restore((int)(env->__fl >> 1));
  longjmp(env, value);
}

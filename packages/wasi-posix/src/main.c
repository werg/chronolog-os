/* SPDX-License-Identifier: MIT */
/* wasi-libc calls `main(void)` and `main(argc, argv)`, which the compiler renames, and traps for
 * `main(argc, argv, envp)`, which keeps its name. This replaces the caller; a program with
 * `main(void)` defines `__main_void` itself and leaves this out. */
#include <errno.h>
#include <stdlib.h>
#include <unistd.h>
#include <wasi/api.h>

__attribute__((weak)) int __main_argc_argv(int argc, char **argv);
__attribute__((weak)) int __chronolog_main_envp(int argc, char **argv, char **envp) __asm__("main");

int __main_void(void) {
  size_t count, size;
  if (__wasi_args_sizes_get(&count, &size)) _Exit(71);
  char **argv = calloc(count + 1, sizeof *argv), *text = malloc(size + 1);
  if (!argv || !text || __wasi_args_get((uint8_t **)argv, (uint8_t *)text)) _Exit(71);
  if (__main_argc_argv) return __main_argc_argv((int)count, argv);
  return __chronolog_main_envp((int)count, argv, environ);
}

/* SPDX-License-Identifier: MIT */
/* _exit and exit end here. The status is its low byte, as for a kernel. */
#include <stdlib.h>
#include <unistd.h>
#include <wasi/api.h>

_Noreturn void _Exit(int status) {
  __wasi_proc_exit((__wasi_exitcode_t)status & 0xff);
}
_Noreturn void _exit(int status) { _Exit(status); }

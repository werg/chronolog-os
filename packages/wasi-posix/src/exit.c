/* SPDX-License-Identifier: MIT */
/* _exit and exit end here: file maps are saved, as a kernel keeps what was written to one. */
#include <stdlib.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

_Noreturn void _Exit(int status) {
  if (__chronolog_maps_save) __chronolog_maps_save();
  __wasi_proc_exit((__wasi_exitcode_t)status & 0xff);
}
_Noreturn void _exit(int status) { _Exit(status); }

/* SPDX-License-Identifier: MIT */
/* chronolog-posix: terminal ioctls (TCGETS/TCSETS*, TIOCGWINSZ/TIOCSWINSZ) next to wasi-libc's
 * FIONREAD and FIONBIO. */
#include_next <sys/ioctl.h>
#ifndef CHRONOLOG_POSIX_SYS_IOCTL_H
#define CHRONOLOG_POSIX_SYS_IOCTL_H
#define __NEED_struct_winsize
#include <bits/alltypes.h>
#define TCGETS 0x5401
#define TCSETS 0x5402
#define TCSETSW 0x5403
#define TCSETSF 0x5404
#define TIOCGPGRP 0x540F
#define TIOCSPGRP 0x5410
#define TIOCGWINSZ 0x5413
#define TIOCSWINSZ 0x5414
#endif

/* SPDX-License-Identifier: MIT */
#ifndef CHRONOLOG_POSIX_SYS_SYSMACROS_H
#define CHRONOLOG_POSIX_SYS_SYSMACROS_H
#define major(d) ((unsigned)((((d) >> 32) & 0xfffff000u) | (((d) >> 8) & 0xfffu)))
#define minor(d) ((unsigned)((((d) >> 12) & 0xffffff00u) | ((d) & 0xffu)))
#define makedev(a, b) ((((a) & 0xfffff000ull) << 32) | (((a) & 0xfffull) << 8) | (((b) & 0xffffff00ull) << 12) | ((b) & 0xffull))
#endif

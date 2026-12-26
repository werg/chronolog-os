/* SPDX-License-Identifier: MIT */
#pragma once
#include_next <semaphore.h>
#include <limits.h>
/* wasi-libc 32 has it only for programs built with threads. */
#ifndef SEM_VALUE_MAX
#define SEM_VALUE_MAX 0x7fffffff
#endif

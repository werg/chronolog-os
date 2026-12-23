/* SPDX-License-Identifier: MIT */
/* Functions wasi-libc declares and does not define: configure finds them missing, and a program's own
 * replacement then clashes with the declaration. Those whose failure programs expect are here. The
 * others (message queues, eventfd, mremap) stay undefined, so that configure says they are missing. */
#define _WASI_EMULATED_MMAN /* sys/mman.h asks for it; nothing here uses the emulation */
#include <errno.h>
#include <ifaddrs.h>
#include <stddef.h>
#include <sys/mman.h>

#define W __attribute__((weak))
static int missing(void) { errno = ENOSYS; return -1; }

W int memfd_create(const char *name, unsigned flags) { (void)name; (void)flags; return missing(); }
W int shm_open(const char *name, int flags, mode_t mode) { (void)name; (void)flags; (void)mode; return missing(); }
W int shm_unlink(const char *name) { (void)name; return missing(); }
W int msync(void *at, size_t n, int flags) { (void)at; (void)n; (void)flags; return missing(); }

/* No memory can be kept out of a checkpoint, which is what a program that locks a key asks for. */
W int mlock(const void *at, size_t n) { (void)at; (void)n; return missing(); }
W int munlock(const void *at, size_t n) { (void)at; (void)n; return missing(); }
W int mlockall(int flags) { (void)flags; return missing(); }
W int munlockall(void) { return missing(); }

/* There are no network interfaces. */
W int getifaddrs(struct ifaddrs **list) { *list = NULL; return 0; }
W void freeifaddrs(struct ifaddrs *list) { (void)list; }

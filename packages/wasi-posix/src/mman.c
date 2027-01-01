/* SPDX-License-Identifier: MIT */
/* mmap in memory of the program's own. A private map of a file holds a copy of its bytes, which is this
 * file's business alone. A shared map, of a file or with no file (MAP_ANON), is the runtime's: it keeps the
 * memory and the file the same, for this program and for all that share them (wasi_ext.map_shared). A program that
 * maps one part of a file twice gets the same address, and gives it back as often. All threads have the maps: the functions
 * named `_locked`, and those they call, run with the library's lock. */
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include "internal.h"

enum { PAGE = 65536, BLOCK = 4096 };

/* One more mmap that got a map's address, and what it asked for */
struct again { struct again *next; size_t length; };

struct map {
  struct map *next;
  struct again *again;
  char *at;
  size_t size;      /* whole pages */
  size_t left;      /* pages still mapped */
  size_t length;    /* what the program asked for */
  off_t offset;
  int shared;
  int file;         /* of a file, not MAP_ANON */
};
static struct map *maps;

static size_t whole(size_t length, size_t unit) { return (length + unit - 1) / unit; }

static int failed(int rc) {
  if (!rc) return 0;
  errno = rc;
  return -1;
}

/* The map that has the byte at `address`. */
static struct map *map_of(const void *address) {
  for (struct map *m = maps; m; m = m->next)
    if ((uintptr_t)address - (uintptr_t)m->at < m->size) return m;
  return NULL;
}

/* The file's bytes; zeros where it has none. */
static int fill(struct map *m, int fd) {
  size_t from = 0;
  while (from < m->length) {
    ssize_t n = pread(fd, m->at + from, m->length - from, m->offset + (off_t)from);
    if (n < 0) return errno;
    if (n == 0) break;
    from += (size_t)n;
  }
  memset(m->at + from, 0, m->size - from);
  return 0;
}

/* The runtime fills the blocks that it shares; the rest of the last page is the program's own. */
static void clear_rest(struct map *m) {
  size_t end = whole(m->length, BLOCK) * BLOCK;
  memset(m->at + end, 0, m->size - end);
}

static void drop(struct map *m) {
  for (struct map **p = &maps; *p; p = &(*p)->next)
    if (*p == m) { *p = m->next; break; }
  free(m->at);
  free(m);
}

/* The runtime says at `m->at` where the program has this part of the file. */
static void *mapped_again(struct map *m) {
  struct map *had = map_of((void *)(uintptr_t)*(uint32_t *)m->at);
  struct again *a = had ? malloc(sizeof *a) : NULL;
  if (!a) return NULL;
  *a = (struct again){ had->again, m->length };
  had->again = a;
  return had->at;
}

/* The bytes that are shared of [address, address + length), which a page may go past. */
static size_t shared_part(struct map *m, size_t from, size_t to) {
  size_t end = whole(m->length, BLOCK) * BLOCK;
  return from >= end ? 0 : (to < end ? to : end) - from;
}

/* Whether another mmap has [address, address + length) too. Then this one is given back, and the map stays. */
static int given_back(struct map *m, const void *address, size_t length) {
  struct again **p = &m->again, **longest = p;
  if (!*p) return 0;
  if (address != m->at) return 1;
  for (; *p; p = &(*p)->next) {
    if (whole((*p)->length, PAGE) == whole(length, PAGE)) { longest = p; break; }
    if ((*p)->length > (*longest)->length) longest = p;
  }
  struct again *a = *longest;
  if (!*p) { /* the one with all of it, or a part, which another may still have */
    if (whole(m->length, PAGE) != whole(length, PAGE)) return 1;
    size_t from = whole(a->length, PAGE) * PAGE, n = shared_part(m, from, m->size);
    if (n) __chronolog_ext_munmap(m->at + from, n);
    m->left -= (m->size - from) / PAGE;
    m->length = a->length;
  }
  *longest = a->next;
  free(a);
  return 1;
}

/* Puts `m`, whose memory is there, among the maps: where the program has it, or NULL and an errno at `rc`. */
static void *add_locked(struct map *m, int prot, int fd, int *rc) {
  if (m->shared) {
    *rc = __chronolog_ext_map_shared(m->at, m->length, prot & ~PROT_EXEC, fd, m->file ? m->offset : 0);
    if (*rc == EEXIST) { *rc = ENOMEM; return mapped_again(m); }
    if (*rc) return NULL;
    clear_rest(m);
  }
  m->next = maps;
  maps = m;
  return m->at;
}

void *mmap(void *hint, size_t length, int prot, int flags, int fd, off_t offset) {
  int type = flags & MAP_TYPE, file = !(flags & MAP_ANON), rc = 0;
  if (!length || offset < 0 || offset % BLOCK || (type != MAP_SHARED && type != MAP_PRIVATE && type != MAP_SHARED_VALIDATE)) { errno = EINVAL; return MAP_FAILED; }
  /* No program can run what it writes to memory. A file that is mapped to be run can be read. */
  if (flags & MAP_FIXED || (prot & PROT_EXEC && (prot & PROT_WRITE || !file))) { errno = ENOTSUP; return MAP_FAILED; }
  if (length > PTRDIFF_MAX - PAGE) { errno = ENOMEM; return MAP_FAILED; }
  int shared = type != MAP_PRIVATE;
  if (file) {
    struct stat st;
    int mode = fcntl(fd, F_GETFL);
    if (mode < 0 || fstat(fd, &st)) return MAP_FAILED;
    if (!S_ISREG(st.st_mode)) { errno = ENODEV; return MAP_FAILED; }
    mode &= O_ACCMODE;
    if (mode == O_WRONLY || (shared && prot & PROT_WRITE && mode != O_RDWR)) { errno = EACCES; return MAP_FAILED; }
  }
  struct map *m = calloc(1, sizeof *m);
  if (!m) return MAP_FAILED;
  *m = (struct map){ .size = whole(length, PAGE) * PAGE, .left = whole(length, PAGE), .length = length, .offset = offset, .shared = shared, .file = file };
  void *at = NULL;
  m->at = aligned_alloc(PAGE, m->size);
  if (!m->at) rc = ENOMEM;
  else if (!shared && file) rc = fill(m, fd);
  else if (!shared) memset(m->at, 0, m->size);
  if (!rc) {
    __chronolog_lock();
    at = add_locked(m, prot, file ? fd : -1, &rc);
    __chronolog_unlock();
  }
  /* Of no use if it isn't there, or if the program has that part at another address */
  if (!at || at != m->at) { free(m->at); free(m); }
  if (!at) { errno = rc; return MAP_FAILED; }
  return at;
}

/* The bytes [*from, *to) of a map that a call names by address and length, or an errno. */
static int range(struct map *m, const void *address, size_t length, size_t *from, size_t *to) {
  *from = (size_t)((const char *)address - m->at);
  size_t rest = m->size - *from;
  *to = *from + (length < rest ? length : rest);
  return length > whole(rest, PAGE) * PAGE ? ENOMEM : 0;
}

static int msync_locked(void *address, size_t length, int flags) {
  size_t from, to, n;
  struct map *m = map_of(address);
  if ((uintptr_t)address % BLOCK || flags & ~(MS_ASYNC | MS_SYNC | MS_INVALIDATE) || (flags & MS_ASYNC && flags & MS_SYNC)) return failed(EINVAL);
  if (!m || range(m, address, length, &from, &to)) return failed(ENOMEM);
  return m->shared && (n = shared_part(m, from, to)) ? failed(__chronolog_ext_msync(address, n, flags)) : 0;
}

int msync(void *address, size_t length, int flags) {
  __chronolog_lock();
  int done = msync_locked(address, length, flags);
  __chronolog_unlock();
  return done;
}

/* The memory is the program's again when the last page of a map goes. A page goes once. */
static int munmap_locked(void *address, size_t length) {
  size_t from, to, n;
  if ((uintptr_t)address % PAGE || !length) return failed(EINVAL);
  struct map *m = map_of(address);
  if (!m) return 0;
  if (given_back(m, address, length)) return 0;
  range(m, address, length, &from, &to);
  int rc = m->shared && (n = shared_part(m, from, to)) ? __chronolog_ext_munmap(address, n) : 0;
  m->left -= whole(to - from, PAGE);
  if (!m->left) drop(m);
  return failed(rc);
}

int munmap(void *address, size_t length) {
  __chronolog_lock();
  int done = munmap_locked(address, length);
  __chronolog_unlock();
  return done;
}

static void *mremap_locked(void *address, size_t length, int flags) {
  struct map *m = map_of(address);
  if (!length || !m || m->at != address || flags & ~MREMAP_MAYMOVE) { errno = EINVAL; return MAP_FAILED; }
  if (length > PTRDIFF_MAX - PAGE) { errno = ENOMEM; return MAP_FAILED; }
  size_t size = whole(length, PAGE) * PAGE, kept = m->length < length ? m->length : length;
  if ((size > m->size && !(flags & MREMAP_MAYMOVE)) || (length != m->length && m->again)) { errno = ENOMEM; return MAP_FAILED; }
  char *at = size == m->size ? m->at : aligned_alloc(PAGE, size);
  if (!at) { errno = ENOMEM; return MAP_FAILED; }
  int rc = m->shared ? __chronolog_ext_map_move(m->at, at, length) : 0;
  if (rc) {
    if (at != m->at) free(at);
    errno = rc;
    return MAP_FAILED;
  }
  if (at != m->at) {
    if (!m->shared) memcpy(at, m->at, kept);
    free(m->at);
    m->at = at;
    m->size = size;
    m->left = size / PAGE;
  }
  m->length = length;
  if (m->shared) clear_rest(m);
  else memset(at + kept, 0, size - kept);
  return at;
}

void *mremap(void *address, size_t was, size_t length, int flags, ...) {
  __chronolog_lock();
  void *done = mremap_locked(address, length, flags);
  __chronolog_unlock();
  return done;
}

/* All of a program's memory can be read and written. What is written to a shared map without PROT_WRITE stays in this program. */
static int mprotect_locked(void *address, size_t length, int prot) {
  size_t from, to, n;
  struct map *m = map_of(address);
  if ((uintptr_t)address % BLOCK) return failed(EINVAL);
  if (prot & PROT_EXEC) return failed(ENOTSUP);
  if (!m || !m->shared) return 0;
  range(m, address, length, &from, &to);
  return (n = shared_part(m, from, to)) ? failed(__chronolog_ext_mprotect(address, n, prot)) : 0;
}

int mprotect(void *address, size_t length, int prot) {
  __chronolog_lock();
  int done = mprotect_locked(address, length, prot);
  __chronolog_unlock();
  return done;
}

static int madvise_locked(void *address, size_t length, int advice) {
  size_t from, to;
  struct map *m = map_of(address);
  if ((uintptr_t)address % BLOCK) return failed(EINVAL);
  /* Private memory that is given back reads as zeros afterwards, but not where a file is mapped; other advice may be ignored. */
  if (advice == MADV_DONTNEED && m && !m->shared && !m->file && !range(m, address, length, &from, &to)) memset(m->at + from, 0, to - from);
  return 0;
}
int madvise(void *address, size_t length, int advice) {
  __chronolog_lock();
  int done = madvise_locked(address, length, advice);
  __chronolog_unlock();
  return done;
}
int posix_madvise(void *address, size_t length, int advice) { return 0; }
int mlock(const void *address, size_t length) { return 0; }
int munlock(const void *address, size_t length) { return 0; }
int mlockall(int flags) { return 0; }
int munlockall(void) { return 0; }
int mincore(void *address, size_t length, unsigned char *pages) { memset(pages, 1, whole(length, PAGE)); return 0; }

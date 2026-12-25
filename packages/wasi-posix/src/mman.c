/* SPDX-License-Identifier: MIT */
/* mmap in memory of the program's own. A map of a file holds a copy of its bytes. What a shared,
 * writable map has changed goes to the file with msync and munmap, before another program starts, and
 * when the process ends. Each block of such a map has a digest of what the file was given or gave
 * last, so only blocks that were written go out, and the rest of the file stays as others left it. */
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <wasi/api.h>
#include "internal.h"

void __chronolog_cloexec_set(int fd, int on); /* process.c */

enum { PAGE = 65536, BLOCK = 4096 };

struct map {
  struct map *next;
  char *at;
  size_t size;      /* whole pages */
  size_t left;      /* pages still mapped */
  size_t length;    /* what the program asked for */
  off_t offset;
  int fd;           /* of a shared, writable map; else -1 */
  int shared;       /* a file's, for reading */
  uint64_t *digests;
};
static struct map *maps;

static size_t whole(size_t length, size_t unit) { return (length + unit - 1) / unit; }

static uint64_t digest(const char *block) {
  uint64_t a = 1, b = 2, c = 3, d = 4, w[4];
  for (size_t i = 0; i < BLOCK; i += sizeof w) {
    memcpy(w, block + i, sizeof w);
    a = (a ^ w[0]) * 0x9e3779b97f4a7c15u; a ^= a >> 29;
    b = (b ^ w[1]) * 0xbf58476d1ce4e5b9u; b ^= b >> 31;
    c = (c ^ w[2]) * 0x94d049bb133111ebu; c ^= c >> 30;
    d = (d ^ w[3]) * 0xd6e8feb86659fd93u; d ^= d >> 32;
  }
  a = (a ^ (b << 17 | b >> 47)) * 0x9e3779b97f4a7c15u;
  c = (c ^ (d << 23 | d >> 41)) * 0xbf58476d1ce4e5b9u;
  return a ^ (c << 32 | c >> 32);
}

/* The map that has the byte at `address`. */
static struct map *map_of(const void *address) {
  for (struct map *m = maps; m; m = m->next)
    if ((uintptr_t)address - (uintptr_t)m->at < m->size) return m;
  return NULL;
}

/* The file's bytes from `from` to the end of the map; zeros where it has none. */
static int fill(struct map *m, int fd, size_t from) {
  while (from < m->length) {
    ssize_t n = pread(fd, m->at + from, m->length - from, m->offset + (off_t)from);
    if (n < 0) return errno;
    if (n == 0) break;
    from += (size_t)n;
  }
  /* The last page of the file shows what follows the length asked for as well; that is not kept up. */
  memset(m->at + from, 0, m->size - from);
  return 0;
}

static void remember(struct map *m, size_t from) {
  for (size_t i = from / BLOCK; i < whole(m->length, BLOCK); i++) m->digests[i] = digest(m->at + i * BLOCK);
}

static int put(struct map *m, size_t from, size_t to) {
  while (from < to) {
    ssize_t n = pwrite(m->fd, m->at + from, to - from, m->offset + (off_t)from);
    if (n < 0) return errno;
    from += (size_t)n;
  }
  return 0;
}

/* Give the file the written blocks of [from, to). A map never makes its file longer. */
static int save(struct map *m, size_t from, size_t to) {
  struct stat st;
  if (m->fd < 0) return 0;
  if (fstat(m->fd, &st)) return errno;
  size_t end = st.st_size <= m->offset ? 0 : st.st_size - m->offset < (off_t)m->length ? (size_t)(st.st_size - m->offset) : m->length;
  if (to > end) to = end;
  int failed = 0;
  size_t start = 0, stop = 0; /* neighbours go out in one write */
  for (size_t i = from / BLOCK; i * BLOCK < to; i++) {
    uint64_t now = digest(m->at + i * BLOCK);
    if (now == m->digests[i]) continue;
    m->digests[i] = now;
    if (stop != i * BLOCK) {
      int rc = put(m, start, stop);
      if (rc) failed = rc;
      start = i * BLOCK;
    }
    stop = (i + 1) * BLOCK < to ? (i + 1) * BLOCK : to;
  }
  int rc = put(m, start, stop);
  return rc ? rc : failed;
}

void __chronolog_maps_save(void) {
  int saved = errno;
  for (struct map *m = maps; m; m = m->next) save(m, 0, m->length);
  errno = saved;
}

/* After the handlers of atexit, which may still write. */
__attribute__((destructor)) static void at_end(void) { __chronolog_maps_save(); }

static void drop(struct map *m) {
  for (struct map **p = &maps; *p; p = &(*p)->next)
    if (*p == m) { *p = m->next; break; }
  if (m->fd >= 0) { /* not with close, which lets go of the process's record locks on the file */
    if (!__wasi_fd_close(m->fd)) __chronolog_cloexec_set(m->fd, 0);
  }
  free(m->digests);
  free(m->at);
  free(m);
}

void *mmap(void *hint, size_t length, int prot, int flags, int fd, off_t offset) {
  int type = flags & MAP_TYPE, file = !(flags & MAP_ANON), rc = 0;
  if (!length || offset < 0 || offset % BLOCK || (type != MAP_SHARED && type != MAP_PRIVATE && type != MAP_SHARED_VALIDATE)) { errno = EINVAL; return MAP_FAILED; }
  if (flags & MAP_FIXED || prot & PROT_EXEC) { errno = ENOTSUP; return MAP_FAILED; }
  if (length > PTRDIFF_MAX - PAGE) { errno = ENOMEM; return MAP_FAILED; }
  int shared = file && type != MAP_PRIVATE, keeps = shared && prot & PROT_WRITE;
  if (file) {
    struct stat st;
    int mode = fcntl(fd, F_GETFL);
    if (mode < 0 || fstat(fd, &st)) return MAP_FAILED;
    if (!S_ISREG(st.st_mode)) { errno = ENODEV; return MAP_FAILED; }
    mode &= O_ACCMODE;
    if (mode == O_WRONLY || (keeps && mode != O_RDWR)) { errno = EACCES; return MAP_FAILED; }
  }
  struct map *m = calloc(1, sizeof *m);
  if (!m) return MAP_FAILED;
  *m = (struct map){ .size = whole(length, PAGE) * PAGE, .left = whole(length, PAGE), .length = length, .offset = offset, .fd = -1, .shared = shared };
  m->at = aligned_alloc(PAGE, m->size);
  if (!m->at) rc = ENOMEM;
  else if (!file) memset(m->at, 0, m->size);
  else rc = fill(m, fd, 0);
  if (!rc && keeps) {
    if (!(m->digests = malloc(whole(length, BLOCK) * sizeof *m->digests))) rc = ENOMEM;
    else if ((m->fd = fcntl(fd, F_DUPFD_CLOEXEC, 3)) < 0) rc = errno;
    else remember(m, 0);
  }
  if (rc) { drop(m); errno = rc; return MAP_FAILED; }
  m->next = maps;
  maps = m;
  return m->at;
}

/* The bytes [*from, *to) of a map that a call names by address and length, or an errno. */
static int range(struct map *m, const void *address, size_t length, size_t *from, size_t *to) {
  *from = (size_t)((const char *)address - m->at);
  size_t rest = m->size - *from;
  *to = *from + (length < rest ? length : rest);
  return length > whole(rest, PAGE) * PAGE ? ENOMEM : 0;
}

int msync(void *address, size_t length, int flags) {
  size_t from, to;
  struct map *m = map_of(address);
  int rc = (uintptr_t)address % BLOCK || flags & ~(MS_ASYNC | MS_SYNC | MS_INVALIDATE) || (flags & MS_ASYNC && flags & MS_SYNC) ? EINVAL
    : !m || range(m, address, length, &from, &to) ? ENOMEM : save(m, from, to);
  if (rc) { errno = rc; return -1; }
  return 0;
}

/* The memory is the program's again when the last page of a map goes. A page goes once. */
int munmap(void *address, size_t length) {
  size_t from, to;
  if ((uintptr_t)address % PAGE || !length) { errno = EINVAL; return -1; }
  struct map *m = map_of(address);
  if (!m) return 0;
  range(m, address, length, &from, &to);
  int rc = save(m, from, to);
  m->left -= whole(to - from, PAGE);
  if (!m->left) drop(m);
  if (rc) { errno = rc; return -1; }
  return 0;
}

void *mremap(void *address, size_t was, size_t length, int flags, ...) {
  struct map *m = map_of(address);
  if (!length || !m || m->at != address || flags & ~MREMAP_MAYMOVE) { errno = EINVAL; return MAP_FAILED; }
  if (length > PTRDIFF_MAX - PAGE) { errno = ENOMEM; return MAP_FAILED; }
  size_t size = whole(length, PAGE) * PAGE, kept = m->length < length ? m->length : length;
  if (size > m->size && !(flags & MREMAP_MAYMOVE)) { errno = ENOMEM; return MAP_FAILED; }
  int rc = save(m, 0, m->length);
  if (rc) { errno = rc; return MAP_FAILED; }
  char *at = size == m->size ? m->at : aligned_alloc(PAGE, size);
  uint64_t *digests = m->digests ? realloc(m->digests, whole(length > m->length ? length : m->length, BLOCK) * sizeof *digests) : NULL;
  if (digests) m->digests = digests;
  if (!at || (m->fd >= 0 && !digests)) {
    if (at != m->at) free(at);
    errno = ENOMEM;
    return MAP_FAILED;
  }
  if (at != m->at) {
    memcpy(at, m->at, kept);
    free(m->at);
    m->at = at;
    m->size = size;
    m->left = size / PAGE;
  }
  m->length = length;
  if (m->fd >= 0) {
    if ((rc = fill(m, m->fd, kept))) { errno = rc; return MAP_FAILED; }
    remember(m, kept);
  } else memset(m->at + kept, 0, m->size - kept);
  return m->at;
}

/* All of a program's memory can be read and written. A shared map of a file for reading has no way back to it. */
int mprotect(void *address, size_t length, int prot) {
  struct map *m = map_of(address);
  int rc = (uintptr_t)address % BLOCK ? EINVAL : prot & PROT_EXEC ? ENOTSUP : prot & PROT_WRITE && m && m->shared && m->fd < 0 ? EACCES : 0;
  if (rc) { errno = rc; return -1; }
  return 0;
}

int madvise(void *address, size_t length, int advice) {
  size_t from, to;
  struct map *m = map_of(address);
  if ((uintptr_t)address % BLOCK) { errno = EINVAL; return -1; }
  /* Private memory that is given back reads as zeros afterwards; other advice may be ignored. */
  if (advice == MADV_DONTNEED && m && m->fd < 0 && !m->shared && !m->offset && !range(m, address, length, &from, &to)) memset(m->at + from, 0, to - from);
  return 0;
}
int posix_madvise(void *address, size_t length, int advice) { return 0; }
int mlock(const void *address, size_t length) { return 0; }
int munlock(const void *address, size_t length) { return 0; }
int mlockall(int flags) { return 0; }
int munlockall(void) { return 0; }
int mincore(void *address, size_t length, unsigned char *pages) { memset(pages, 1, whole(length, PAGE)); return 0; }

/* SPDX-License-Identifier: MIT */
/* malloc: blocks of up to 512 bytes come from runs of equal ones, which takes about a dozen instructions; all others
 * from dlmalloc (dlmalloc/malloc.c), which wasi-libc has for every size.
 *
 * A chunk is one 64 KiB page of memory that dlmalloc gave: sixteen runs of 4 KiB, the first of which begins with what
 * is known of each. `small` says of every page whether it is a chunk. A run whose blocks are all free may take
 * another size, and a chunk whose runs are goes back, except for the last one.
 *
 * Without a second thread nothing is locked. With one, one lock covers all, since a thread's turn may end anywhere. */
#include <errno.h>
#include <malloc.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define HAVE_MMAP 0
#define MORECORE_CANNOT_TRIM 1
#define ABORT __builtin_unreachable()
#define LACKS_TIME_H 1 /* nothing here depends on the time */
#define NO_MALLINFO 1
#define NO_MALLOC_STATS 1
#define MALLOC_ALIGNMENT 16
#define USE_LOCKS 0
#define USE_DL_PREFIX 1
#define DLMALLOC_EXPORT static inline
static size_t dlmalloc_usable_size(void *);
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Weverything"
#include "dlmalloc/malloc.c"
#pragma clang diagnostic pop

#define INLINE static inline __attribute__((always_inline))
#define SLOW static __attribute__((noinline))
#define LIKELY(x) __builtin_expect(!!(x), 1)
#define UNLIKELY(x) __builtin_expect(!!(x), 0)

enum { CHUNK = 65536, RUN = 4096, RUNS = CHUNK / RUN, SMALL = 512, SIZES = 16, HEAD = 512 };

/* The sizes, and for how many times 16 bytes which of them is the first that has room */
static const uint16_t sizes[SIZES] = {16, 32, 48, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512};
static const uint8_t class_of[SMALL / 16 + 1] = {0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 12, 12, 13, 13, 13, 13, 14, 14, 14, 14, 15, 15, 15, 15};

/* `free`: a list of the free blocks. A run is in the list of its size while it has any, and else in none.
 * `used`: 0 of a run that has no size. */
struct run { void *free; uint16_t used, class; struct run *next, *prev; };
struct chunk { struct run runs[RUNS]; uint32_t busy; };
_Static_assert(sizeof(struct chunk) <= HEAD, "a chunk's head");

static uint8_t small[65536];
/* The runs that have free blocks, by size: malloc takes of the first. `none` ends each list. */
static struct run none = {0};
static struct run *open[SIZES] = {[0 ... SIZES - 1] = &none};
/* The runs without a size, and how many chunks there are */
static struct run *empty;
static uint32_t chunks;

INLINE struct run *run_of(const void *p) {
  uintptr_t at = (uintptr_t)p;
  return &((struct chunk *)(at & -(uintptr_t)CHUNK))->runs[at / RUN % RUNS];
}
INLINE struct chunk *chunk_of(const struct run *run) { return (struct chunk *)((uintptr_t)run & -(uintptr_t)CHUNK); }

INLINE void link_run(struct run **list, struct run *run, struct run *end) {
  run->next = *list;
  run->prev = NULL;
  if (*list != end) (*list)->prev = run;
  *list = run;
}
INLINE void unlink_run(struct run **list, struct run *run, struct run *end) {
  if (run->prev) run->prev->next = run->next; else *list = run->next;
  if (run->next != end) run->next->prev = run->prev;
}

/* The first run of the size has no free block, or there is none. Any in the list may have lost its last one while it was the first. */
SLOW void *more(size_t class) {
  struct run *run;
  while ((run = open[class]) != &none) {
    if (run->free) goto have;
    unlink_run(&open[class], run, &none);
    run->prev = run; /* in no list */
  }
  if (!empty) {
    struct chunk *chunk = dlmemalign(CHUNK, CHUNK);
    if (!chunk) return NULL;
    chunk->busy = 0;
    chunks++;
    small[(uintptr_t)chunk / CHUNK] = 1;
    for (int i = RUNS; i-- > 0;) {
      chunk->runs[i].used = 0;
      link_run(&empty, &chunk->runs[i], NULL);
    }
  }
  run = empty;
  unlink_run(&empty, run, NULL);
  struct chunk *chunk = chunk_of(run);
  chunk->busy++;
  size_t size = sizes[class], index = (size_t)(run - chunk->runs);
  char *at = (char *)chunk + index * RUN, *end = at + RUN;
  if (index == 0) at += HEAD;
  run->class = (uint16_t)class;
  run->free = at;
  for (; at + 2 * size <= end; at += size) *(void **)at = at + size;
  *(void **)at = NULL;
  link_run(&open[class], run, &none);
have:;
  void *block = run->free;
  run->free = *(void **)block;
  run->used++;
  return block;
}

/* A block of `run` was freed and it was full, or now has no block in use. */
SLOW void settle(struct run *run) {
  struct run **list = &open[run->class];
  if (run->prev == run) link_run(list, run, &none);
  if (run->used || (*list == run && run->next == &none)) return;
  unlink_run(list, run, &none);
  struct chunk *chunk = chunk_of(run);
  link_run(&empty, run, NULL);
  if (--chunk->busy || chunks == 1) return;
  for (int i = 0; i < RUNS; i++) unlink_run(&empty, &chunk->runs[i], NULL);
  small[(uintptr_t)chunk / CHUNK] = 0;
  chunks--;
  dlfree(chunk);
}

INLINE void *get(size_t n) {
  if (UNLIKELY(n > SMALL)) return dlmalloc(n);
  size_t class = class_of[(n + 15) / 16];
  struct run *run = open[class];
  void *block = run->free;
  if (UNLIKELY(!block)) {
    block = more(class);
    if (!block) errno = ENOMEM;
    return block;
  }
  run->free = *(void **)block;
  run->used++;
  return block;
}

INLINE void put(void *p) {
  if (!small[(uintptr_t)p / CHUNK]) { dlfree(p); return; }
  struct run *run = run_of(p);
  void *was = run->free;
  *(void **)p = was;
  run->free = p;
  if (UNLIKELY(--run->used == 0 || !was)) settle(run);
}

INLINE size_t usable(void *p) { return small[(uintptr_t)p / CHUNK] ? sizes[run_of(p)->class] : dlmalloc_usable_size(p); }

INLINE void *resize(void *p, size_t n) {
  if (!p) return get(n);
  if (!small[(uintptr_t)p / CHUNK]) return dlrealloc(p, n);
  size_t class = run_of(p)->class, had = sizes[class];
  if (n <= had && (!class || n > sizes[class - 1])) return p;
  /* What grows is likely to grow again: half as much more room as it had */
  void *q = get(n > had && n <= SMALL ? n + had / 2 > SMALL ? SMALL : n + had / 2 : n);
  if (!q) return NULL;
  memcpy(q, p, had < n ? had : n);
  put(p);
  return q;
}

/* Blocks of a run lie at multiples of their size from an address that is one of 512. */
INLINE void *aligned(size_t align, size_t n) {
  if (align <= 16) return get(n);
  if (align <= SMALL && n <= SMALL) {
    size_t size = (n + align - 1) & -align;
    return get(size && size <= SMALL ? size : align);
  }
  return dlmemalign(align, n);
}

/* What the program's memory grows by for a large block is zero already, and stays so while nobody else allocates. A
   new run of small ones has a list through it */
INLINE void *zeroed(size_t n) {
  if (n <= SMALL) { void *p = get(n); return p ? memset(p, 0, n) : p; }
  uint64_t had = (uint64_t)__builtin_wasm_memory_size(0) * CHUNK;
  void *p = get(n);
  uint64_t at = (uintptr_t)p;
  return !p || at >= had ? p : memset(p, 0, at + n > had ? (size_t)(had - at) : n);
}

#ifdef _REENTRANT
extern struct { char threaded; volatile signed char need_locks; int threads_minus_1; } __libc;
#define SHARED UNLIKELY(__libc.need_locks)
static int lock;
/* sched_yield would run handlers, and who allocates may have the library's own lock (internal.h) */
int32_t __chronolog_ext_yield(void) __attribute__((import_module("wasi_snapshot_preview1"), import_name("sched_yield")));
SLOW void take(void) { while (__atomic_exchange_n(&lock, 1, __ATOMIC_ACQUIRE)) __chronolog_ext_yield(); }
SLOW void leave(void) { __atomic_store_n(&lock, 0, __ATOMIC_RELEASE); }

#define LOCKED(name, args, call) SLOW void *name args { take(); void *got = call; leave(); return got; }
LOCKED(locked_get, (size_t n), get(n))
LOCKED(locked_resize, (void *p, size_t n), resize(p, n))
LOCKED(locked_zeroed, (size_t n), zeroed(n))
LOCKED(locked_aligned, (size_t align, size_t n), aligned(align, n))
SLOW void locked_put(void *p) { take(); put(p); leave(); }

/* fork's child has only the thread that called: no other may be in the middle of something here. */
void __chronolog_malloc_fork(int before) { if (__libc.need_locks || lock) before ? take() : leave(); }
#else
#define SHARED 0
#define locked_get get
#define locked_resize resize
#define locked_aligned aligned
#define locked_zeroed zeroed
#define locked_put put
#endif

void *malloc(size_t n) { return SHARED ? locked_get(n) : get(n); }
void free(void *p) {
  if (SHARED) locked_put(p); else put(p);
}
void *realloc(void *p, size_t n) { return SHARED ? locked_resize(p, n) : resize(p, n); }
void *calloc(size_t count, size_t size) {
  size_t n;
  if (__builtin_mul_overflow(count, size, &n)) { errno = ENOMEM; return NULL; }
  return SHARED ? locked_zeroed(n) : zeroed(n);
}
void *aligned_alloc(size_t align, size_t n) {
  if (!align || align & (align - 1)) { errno = EINVAL; return NULL; }
  return SHARED ? locked_aligned(align, n) : aligned(align, n);
}
void *memalign(size_t align, size_t n) { return aligned_alloc(align, n); }
int posix_memalign(void **to, size_t align, size_t n) {
  if (align % sizeof(void *)) return EINVAL;
  int had = errno;
  void *p = aligned_alloc(align, n);
  if (!p) { int error = errno; errno = had; return error; }
  *to = p;
  return 0;
}
/* What it looks at stays as it is while the block is in use */
size_t malloc_usable_size(void *p) { return p ? usable(p) : 0; }

/* What musl calls */
void *__libc_malloc(size_t) __attribute__((alias("malloc")));
void __libc_free(void *) __attribute__((alias("free")));
void *__libc_calloc(size_t, size_t) __attribute__((alias("calloc")));

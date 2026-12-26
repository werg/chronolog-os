/* SPDX-License-Identifier: MIT */
/* Linked into a library that has thread_local variables (library.c): where the calling thread's own ones are.
 *
 * A program's thread has its variables where the linker put them, by a global that each thread has. A library
 * comes later, when threads may run already, so a thread's block is made when it first asks for one. */
#include <limits.h>
#include <pthread.h>
#include <stdlib.h>

/* The variables as they begin, which library.c finds and fills in: `self` and `image` are distances from the
 * library's first byte. Not zero, so that it is among the data that the file holds. */
struct image { unsigned self, image, size, align; };
__attribute__((visibility("hidden"))) volatile struct image __chronolog_tls_image = { 1, 1, 1, 1 };

static pthread_key_t key;
static pthread_once_t once = PTHREAD_ONCE_INIT;

static unsigned counter_at(void) { return (__chronolog_tls_image.size + 3) & ~3u; }

/* Destructors of other keys, such as C++'s of thread_local objects, may still use the block: it goes in the last round */
static void leave(void *block) {
  int *rounds = (int *)((char *)block + counter_at());
  if (++*rounds < PTHREAD_DESTRUCTOR_ITERATIONS) pthread_setspecific(key, block);
  else free(block);
}

static void begin(void) {
  if (pthread_key_create(&key, leave) != 0) abort();
}

__attribute__((visibility("hidden"))) void *__chronolog_tls_base(void) {
  pthread_once(&once, begin);
  void *block = pthread_getspecific(key);
  if (block != NULL) return block;
  const unsigned align = __chronolog_tls_image.align, size = counter_at() + sizeof(int);
  block = aligned_alloc(align, (size + align - 1) & -align);
  if (block == NULL || pthread_setspecific(key, block) != 0) abort();
  const char *from = (const char *)&__chronolog_tls_image - __chronolog_tls_image.self + __chronolog_tls_image.image;
  __builtin_memcpy(block, from, __chronolog_tls_image.size);
  *(int *)((char *)block + counter_at()) = 0;
  return block;
}

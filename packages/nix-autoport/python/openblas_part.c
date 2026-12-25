/* SPDX-License-Identifier: MIT */
/* The helper of openblas_parts.c: computes the part with the number it is given, of the product in the file that is its input. */
#include "openblas_parts.h"

#include <errno.h>
#include <sched.h>
#include <stdlib.h>
#include <unistd.h>

void sgemm_(const char *, const char *, const int *, const int *, const int *, const float *, const void *, const int *, const void *, const int *, const float *, void *, const int *);
void dgemm_(const char *, const char *, const int *, const int *, const int *, const double *, const void *, const int *, const void *, const int *, const double *, void *, const int *);

static void all(ssize_t (*step)(int, void *, size_t, off_t), void *bytes, size_t length, off_t at) {
  for (char *to = bytes; length > 0;) {
    const ssize_t done = step(0, to, length, at);
    if (done < 0 && errno == EINTR) continue;
    if (done <= 0) exit(1);
    to += done;
    at += done;
    length -= done;
  }
}
static ssize_t writes(int fd, void *bytes, size_t length, off_t at) { return pwrite(fd, bytes, length, at); }

static void *matrix(size_t bytes, off_t at, int read) {
  void *m = aligned_alloc(64, (bytes + 63) / 64 * 64);
  if (m == NULL) exit(1);
  if (read) all(pread, m, bytes, at);
  return m;
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  struct part p;
  all(pread, &p, sizeof p, atoi(argv[1]) * (off_t)sizeof p);
  const size_t c_bytes = (size_t)p.m * p.n * p.size;
  void *a = matrix((size_t)p.m * p.k * p.size, p.a, 1), *b = matrix((size_t)p.k * p.n * p.size, p.b, 1), *c = matrix(c_bytes, p.c, p.beta != 0);
  /* Nothing is asked of the host from here to the end, so a device with a core to spare can compute it there */
  sched_yield();
  const char *ta = p.transa ? "T" : "N", *tb = p.transb ? "T" : "N";
  const int lda = p.transa ? p.k : p.m, ldb = p.transb ? p.n : p.k;
  if (p.size == 8) dgemm_(ta, tb, &p.m, &p.n, &p.k, &p.alpha, a, &lda, b, &ldb, &p.beta, c, &p.m);
  else {
    const float alpha = p.alpha, beta = p.beta;
    sgemm_(ta, tb, &p.m, &p.n, &p.k, &alpha, a, &lda, b, &ldb, &beta, c, &p.m);
  }
  all(writes, c, c_bytes, p.c);
  return 0;
}

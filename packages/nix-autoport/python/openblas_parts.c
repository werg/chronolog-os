/* SPDX-License-Identifier: MIT */
/* Computes a large matrix product with helper processes, which a device with several cores runs at the same time.
 *
 * C is cut into PARTS strips along one side, always the same ones, and this process computes the first. Each other goes to a process
 * running openblas_part.c, which reads its matrices, yields and computes: from there on Chronolog can have it compute in a worker. A kernel gives the same bits
 * for a block of any size, so C is what one process alone computes. A strip whose helper fails is computed here. */
#include "openblas_parts.h"

#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

enum { PARTS = 4, STEP = 8, AT_ONCE = 64 };
/* Multiplications (1260 cubed) below which it isn't worth it: starting and feeding the processes takes some 0.1 s, which a device with one
 * core pays as well */
static const double WORTH = 2e9;
/* What a round's piece of the matrix that all strips need may take: each helper holds a copy */
static const long PIECE_BYTES = 32L << 20;

static char helper[1024];

struct matrix { char *at; long rows, columns, gap; };

/* Between a file, where the columns lie one after the other, and memory */
static bool move(int fd, off_t offset, struct matrix m, int size, bool to_file) {
  if (m.gap == m.rows) { m.rows *= m.columns; m.columns = m.rows > 0; }
  for (long j = 0; j < m.columns;) {
    struct iovec list[AT_ONCE];
    size_t bytes = 0;
    int n = 0;
    const size_t each = m.gap * (size_t)size, length = (size_t)m.rows * size;
    for (; n < AT_ONCE && j < m.columns; n++, j++, bytes += length) list[n] = (struct iovec){ m.at + j * each, length };
    for (struct iovec *next = list; bytes > 0;) {
      const ssize_t done = to_file ? pwritev(fd, next, n, offset) : preadv(fd, next, n, offset);
      if (done < 0 && errno == EINTR) continue;
      if (done <= 0) return false;
      offset += done;
      bytes -= done;
      size_t left = done;
      while (n > 0 && left >= next->iov_len) { left -= next->iov_len; next++; n--; }
      if (n > 0) { next->iov_base = (char *)next->iov_base + left; next->iov_len -= left; }
    }
  }
  return true;
}

static long cut(long length, int i) { return i == PARTS ? length : length * i / PARTS / STEP * STEP; }

/* Of a matrix with sides of length k and another: from..to of that other, which goes along its columns or its rows */
static struct matrix strip(const void *a, long gap, bool along_columns, long from, long to, long k, int size) {
  return along_columns ? (struct matrix){ (char *)a + from * gap * size, k, to - from, gap } : (struct matrix){ (char *)a + from * size, to - from, k, gap };
}

static int in_parts(const struct product *p, block_here *here, void *of) {
  if ((double)p->m * p->n * p->k < WORTH || helper[0] == 0) return 0;
  const bool by_columns = 2L * p->n >= p->m; /* the strips; the rounds go along the other side */
  const long strips = by_columns ? p->n : p->m, across = by_columns ? p->m : p->n;
  if (strips < PARTS * STEP) return 0;
  const long most = PIECE_BYTES / ((long)p->k * p->size) / STEP * STEP, round = most < STEP ? STEP : most;
  const int before = errno;
  char name[] = "/tmp/.openblas-XXXXXX";
  const int fd = mkstemp(name);
  if (fd < 0) { errno = before; return 0; }
  unlink(name);

  /* Every strip's own matrix is there for all rounds */
  struct part parts[PARTS] = {{0}};
  off_t end = sizeof parts;
  bool ready = true;
  for (int i = 1; i < PARTS && ready; i++) {
    const long from = cut(strips, i), to = cut(strips, i + 1);
    const struct matrix own = by_columns ? strip(p->b, p->ldb, !p->transb, from, to, p->k, p->size) : strip(p->a, p->lda, p->transa, from, to, p->k, p->size);
    parts[i] = (struct part){ .size = p->size, .transa = p->transa, .transb = p->transb, .k = p->k, .alpha = p->alpha, .beta = p->beta };
    *(by_columns ? &parts[i].b : &parts[i].a) = end;
    ready = move(fd, end, own, p->size, true);
    end += (off_t)(to - from) * p->k * p->size;
  }
  posix_spawn_file_actions_t files;
  if (ready && posix_spawn_file_actions_init(&files) == 0) {
    if (posix_spawn_file_actions_adddup2(&files, fd, 0) != 0) ready = false;
  } else ready = false;
  if (!ready) { close(fd); errno = before; return 0; }

  extern char **environ;
  for (long top = 0; top < across; top += round) {
    const long bottom = across - top <= round ? across : top + round;
    const struct matrix shared = by_columns ? strip(p->a, p->lda, p->transa, top, bottom, p->k, p->size) : strip(p->b, p->ldb, !p->transb, top, bottom, p->k, p->size);
    const off_t results = end + (off_t)(bottom - top) * p->k * p->size;
    bool there = move(fd, end, shared, p->size, true);
    struct matrix c[PARTS];
    long rows[PARTS][2], columns[PARTS][2];
    for (int i = 0; i < PARTS; i++) {
      long *strip_of = by_columns ? columns[i] : rows[i], *round_of = by_columns ? rows[i] : columns[i];
      strip_of[0] = cut(strips, i); strip_of[1] = cut(strips, i + 1);
      round_of[0] = top; round_of[1] = bottom;
      c[i] = (struct matrix){ (char *)p->c + (columns[i][0] * p->ldc + rows[i][0]) * p->size, rows[i][1] - rows[i][0], columns[i][1] - columns[i][0], p->ldc };
      if (i == 0) continue;
      parts[i].m = c[i].rows;
      parts[i].n = c[i].columns;
      *(by_columns ? &parts[i].a : &parts[i].b) = end;
      parts[i].c = results + (off_t)strip_of[0] * (bottom - top) * p->size;
      if (p->beta != 0) there = there && move(fd, parts[i].c, c[i], p->size, true);
    }
    there = there && move(fd, 0, (struct matrix){ (char *)parts, sizeof parts, 1, sizeof parts }, 1, true);
    pid_t pids[PARTS] = {0};
    for (int i = 1; i < PARTS && there; i++) {
      char number[4];
      snprintf(number, sizeof number, "%d", i);
      char *args[] = { "openblas-part", number, NULL };
      if (posix_spawn(&pids[i], helper, &files, NULL, args, environ) != 0) pids[i] = 0;
    }
    here(of, rows[0], columns[0]);
    for (int i = 1; i < PARTS; i++) {
      int status = -1;
      if (pids[i] > 0) while (waitpid(pids[i], &status, 0) < 0 && errno == EINTR) {}
      /* C is as it was until its result is read, and that only fails where it could not be written either */
      if (pids[i] == 0 || status != 0 || !move(fd, parts[i].c, c[i], p->size, false)) here(of, rows[i], columns[i]);
    }
  }
  posix_spawn_file_actions_destroy(&files);
  close(fd);
  errno = before;
  return 1;
}

extern int (*PRODUCT_IN_PARTS)(const struct product *, block_here *, void *);

/* `program` is the helper; NULL or one with too long a name: products are computed here */
void openblas_set_helper(const char *program) {
  const bool fits = program != NULL && strlen(program) < sizeof helper;
  strcpy(helper, fits ? program : "");
  PRODUCT_IN_PARTS = fits ? in_parts : NULL;
}

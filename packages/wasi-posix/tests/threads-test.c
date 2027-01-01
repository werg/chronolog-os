/* SPDX-License-Identifier: MIT */
/* Threads, a case for each argument. Each prints what it prints on Linux, where this builds too:
 *   cc -pthread tests/threads-test.c && ./a.out <case> */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <malloc.h>
#include <pthread.h>
#include <semaphore.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <threads.h>
#include <time.h>
#include <unistd.h>

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int state;
static _Thread_local int own = 7;
static pthread_t first;

static void set(int to) {
  pthread_mutex_lock(&lock);
  state = to;
  pthread_cond_broadcast(&changed);
  pthread_mutex_unlock(&lock);
}
static void until(int is) {
  pthread_mutex_lock(&lock);
  while (state < is) pthread_cond_wait(&changed, &lock);
  pthread_mutex_unlock(&lock);
}
static struct timespec in(int ms) {
  struct timespec t;
  clock_gettime(CLOCK_REALTIME, &t);
  t.tv_nsec += ms * 1000000l;
  t.tv_sec += t.tv_nsec / 1000000000;
  t.tv_nsec %= 1000000000;
  return t;
}

/* ---- */
static long count;
static atomic_int atomics;
static void *adds(void *arg) {
  own += (int)(long)arg;
  for (int i = 0; i < 1000; i++) {
    pthread_mutex_lock(&lock);
    count++;
    pthread_mutex_unlock(&lock);
    atomics++;
    if (i % 100 == 0) sched_yield();
  }
  errno = (int)(long)arg;
  return (void *)(long)(own * 100 + errno);
}
static int join(void) {
  pthread_t t[8];
  long sum = 0;
  for (long i = 0; i < 8; i++) if (pthread_create(&t[i], NULL, adds, (void *)i)) return 1;
  for (int i = 0; i < 8; i++) {
    void *result;
    pthread_join(t[i], &result);
    sum += (long)result;
  }
  printf("%ld %d %ld %d\n", count, atomics, sum, own);
  return 0;
}

static void *produces(void *arg) {
  int fd = *(int *)arg;
  for (int i = 0; i < 3; i++) dprintf(fd, "line %d\n", i);
  close(fd);
  return NULL;
}
static int reads(void) {
  int fds[2];
  char line[64];
  pthread_t t;
  if (pipe(fds)) return 1;
  /* The reader waits in a call while the writer has not begun */
  pthread_create(&t, NULL, produces, &fds[1]);
  FILE *f = fdopen(fds[0], "r");
  while (fgets(line, sizeof line, f)) fputs(line, stdout);
  pthread_join(t, NULL);
  return 0;
}

static sem_t sem;
static void *posts(void *arg) { sem_post(&sem); return arg; }
static int waits(void) {
  pthread_t t;
  struct timespec soon = in(20);
  sem_init(&sem, 0, 0);
  int rc = sem_timedwait(&sem, &soon);
  printf("%d %d\n", rc, errno == ETIMEDOUT);
  pthread_create(&t, NULL, posts, NULL);
  printf("%d\n", sem_wait(&sem));
  pthread_join(t, NULL);
  pthread_mutex_lock(&lock);
  soon = in(20);
  printf("%d\n", pthread_cond_timedwait(&changed, &lock, &soon) == ETIMEDOUT);
  pthread_rwlock_t rw = PTHREAD_RWLOCK_INITIALIZER;
  pthread_rwlock_rdlock(&rw);
  printf("%d %d\n", pthread_rwlock_tryrdlock(&rw), pthread_rwlock_trywrlock(&rw) == EBUSY);
  return 0;
}

/* ---- */
static void leaves(void *text) { puts(text); }
static pthread_key_t key;
static int deep(int n) {
  if (n) return deep(n - 1) + 1;
  static volatile int goes = 1;
  if (goes) pthread_exit("left");
  return 0;
}
static void *exits(void *arg) {
  pthread_setspecific(key, "key");
  pthread_cleanup_push(leaves, "pushed");
  deep(5);
  pthread_cleanup_pop(0);
  return arg;
}
static void at_exit(void) { puts("at exit"); }
static void *last(void *arg) {
  void *result;
  pthread_join(first, &result);
  printf("%s, then the last\n", (char *)result);
  return arg;
}
static int leave(void) {
  pthread_t t;
  void *result;
  pthread_key_create(&key, leaves);
  atexit(at_exit);
  pthread_create(&t, NULL, exits, NULL);
  pthread_join(t, &result);
  puts(result);
  first = pthread_self();
  pthread_create(&t, NULL, last, NULL);
  pthread_exit("the first");
}

/* ---- */
static void *waits_for(void *how) {
  static char byte;
  static int fds[2];
  pthread_cleanup_push(leaves, "cleaned");
  switch (*(char *)how) {
  case 'c':
    pthread_cleanup_push((void (*)(void *))(void *)pthread_mutex_unlock, &lock);
    pthread_mutex_lock(&lock);
    state = 1;
    for (;;) pthread_cond_wait(&changed, &lock);
    pthread_cleanup_pop(1);
    break;
  case 's': set(1); sem_wait(&sem); break;
  case 'r': if (pipe(fds)) break; set(1); if (read(fds[0], &byte, 1) == 0) puts("end"); break;
  case 'n': set(1); sleep(1000); break;
  case 't': for (set(1);; sched_yield()) pthread_testcancel();
  case 'd': /* not while it is disabled */
    pthread_setcancelstate(PTHREAD_CANCEL_DISABLE, NULL);
    set(1);
    until(2);
    puts("not yet");
    pthread_setcancelstate(PTHREAD_CANCEL_ENABLE, NULL);
    pthread_testcancel();
  }
  puts("goes on");
  pthread_cleanup_pop(0);
  return NULL;
}
static int cancel(void) {
  sem_init(&sem, 0, 0);
  for (char *how = "csrntd"; *how; how++) {
    pthread_t t;
    void *result = NULL;
    state = 0;
    pthread_create(&t, NULL, waits_for, how);
    until(0);
    while (pthread_mutex_lock(&lock), state == 0) { pthread_mutex_unlock(&lock); sched_yield(); }
    pthread_mutex_unlock(&lock);
    if (*how == 'n' || *how == 'r') usleep(1000);
    pthread_cancel(t);
    if (*how == 'd') set(2);
    pthread_join(t, &result);
    printf("%c %d\n", *how, result == PTHREAD_CANCELED);
  }
  return 0;
}

/* ---- */
static volatile int taken, by_first;
static void handler(int sig) { taken = sig; by_first = pthread_equal(pthread_self(), first); }
static void *sleeps(void *arg) {
  (void)arg;
  set(1);
  struct timespec left, t = {1000, 0};
  int rc = nanosleep(&t, &left);
  printf("%d %d %d\n", rc, errno == EINTR, left.tv_sec > 900);
  return NULL;
}
static void *takes(void *arg) {
  int sig;
  set(1);
  sigwait(arg, &sig);
  printf("sigwait %d\n", sig == SIGTERM);
  return NULL;
}
static int signals(void) {
  pthread_t t;
  sigset_t set_, old;
  first = pthread_self();
  struct sigaction act = {.sa_handler = handler};
  sigaction(SIGUSR1, &act, NULL);
  pthread_create(&t, NULL, sleeps, NULL);
  until(1);
  usleep(1000);
  printf("%d\n", pthread_kill(t, SIGUSR1));
  pthread_join(t, NULL);
  printf("%d %d\n", taken == SIGUSR1, by_first);
  /* One for the process, which the first thread blocks, is for the thread in sigwait */
  sigemptyset(&set_);
  sigaddset(&set_, SIGTERM);
  pthread_sigmask(SIG_BLOCK, &set_, &old);
  state = 0;
  pthread_create(&t, NULL, takes, &set_);
  until(1);
  usleep(1000);
  kill(getpid(), SIGTERM);
  pthread_join(t, NULL);
  /* A thread has the mask of the one that started it, and its own from there on */
  pthread_sigmask(SIG_SETMASK, NULL, &old);
  printf("%d %d\n", sigismember(&old, SIGTERM), pthread_kill(first, 0));
  /* For the first thread, which waits in a call, though another was there before it */
  taken = 0;
  pid_t pid = fork();
  if (!pid) { usleep(20000); kill(getppid(), SIGUSR1); _exit(0); }
  int status, rc = waitpid(pid, &status, 0);
  printf("%d\n", rc == pid || errno == EINTR);
  if (rc != pid) waitpid(pid, &status, 0);
  printf("%d %d\n", taken == SIGUSR1, by_first);
  return 0;
}

/* ---- */
static void before(void) { fputs("before ", stdout); }
static void parent(void) { }
static void child(void) { fputs("child ", stdout); }
static void *forks(void *arg) {
  own = 9;
  fflush(stdout);
  pid_t pid = fork();
  if (!pid) {
    pthread_t t;
    void *result;
    /* It is the first of its process, and starts others as one is */
    printf("%d %d ", own, gettid() == getpid());
    pthread_create(&t, NULL, adds, (void *)3l);
    pthread_join(t, &result);
    printf("%ld\n", (long)result);
    fflush(stdout);
    _exit(4);
  }
  int status;
  waitpid(pid, &status, 0);
  printf("%d\n", WEXITSTATUS(status));
  return arg;
}
static int fork_(void) {
  pthread_t t, other;
  sem_init(&sem, 0, 0);
  pthread_atfork(before, parent, child);
  pthread_create(&other, NULL, (void *(*)(void *))(void *)sem_wait, &sem);
  pthread_create(&t, NULL, forks, NULL);
  pthread_join(t, NULL);
  sem_post(&sem);
  pthread_join(other, NULL);
  printf("%d\n", gettid() == getpid());
  return 0;
}

/* ---- */
static once_flag once = ONCE_FLAG_INIT;
static mtx_t m;
static cnd_t c;
static void only_once(void) { puts("once"); }
static int c11_thread(void *arg) {
  call_once(&once, only_once);
  mtx_lock(&m);
  (*(int *)arg)++;
  cnd_signal(&c);
  mtx_unlock(&m);
  thrd_exit(40 + *(int *)arg);
}
static int c11(void) {
  thrd_t t[2];
  int n = 0, a, b;
  mtx_init(&m, mtx_plain);
  cnd_init(&c);
  mtx_lock(&m);
  for (int i = 0; i < 2; i++) if (thrd_create(&t[i], c11_thread, &n) != thrd_success) return 1;
  while (n < 2) cnd_wait(&c, &m);
  mtx_unlock(&m);
  thrd_join(t[0], &a);
  thrd_join(t[1], &b);
  printf("%d\n", a + b >= 83);
  struct timespec soon = in(5);
  mtx_lock(&m);
  printf("%d\n", cnd_timedwait(&c, &m, &soon) == thrd_timedout);
  return 0;
}

static void *names(void *arg) {
  char name[16];
  pthread_getname_np(pthread_self(), name, sizeof name);
  printf("%s ", name);
  set(1);
  until(2);
  pthread_getname_np(pthread_self(), name, sizeof name);
  puts(name);
  return arg;
}
static int attributes(void) {
  pthread_t t;
  pthread_attr_t a;
  size_t size;
  pthread_attr_init(&a);
  pthread_attr_setstacksize(&a, 1 << 20);
  pthread_attr_getstacksize(&a, &size);
  pthread_setname_np(pthread_self(), "starts");
  pthread_create(&t, &a, names, NULL);
  until(1);
  printf("%d %d %zu\n", pthread_setname_np(t, "sixteen letters!") == ERANGE, pthread_setname_np(t, "renamed"), size);
  set(2);
  pthread_join(t, NULL);
  pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
  state = 0;
  pthread_create(&t, &a, names, NULL);
  until(1);
  set(2);
  usleep(1000);
  return 0;
}

/* ---- */
static volatile int rings;
static void rings_(int sig) { rings++; taken = sig; by_first = pthread_equal(pthread_self(), first); }
static void again(int sig) { if (++rings < 3) alarm(1); taken = sig; }
static long ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000 + t.tv_nsec / 1000000; }
/* A child that would go on for ever, and what ended it */
static int ends_by(int how) {
  int status;
  fflush(stdout);
  pid_t pid = fork();
  if (!pid) {
    if (how == 2) alarm(0);
    if (how) signal(SIGALRM, SIG_DFL), alarm(1);
    if (how == 3) for (volatile unsigned n = 0;; n++);
    if (how) for (;;) pause();
    usleep(1500000);
    _exit(rings); /* fork's child has no timer */
  }
  waitpid(pid, &status, 0);
  return WIFSIGNALED(status) ? 128 + WTERMSIG(status) : WEXITSTATUS(status);
}
static int timers(void) {
  int fds[2], error;
  char c;
  struct itimerval t = {{0, 20000}, {0, 30000}}, is;
  struct sigaction act = {.sa_handler = rings_};
  sigset_t set_;
  first = pthread_self();
  if (pipe(fds)) return 1;
  /* It ends a read, by the first thread, when it is due */
  sigaction(SIGALRM, &act, NULL);
  long from = ms();
  printf("%u ", alarm(10));
  printf("%u ", alarm(1));
  int rc = read(fds[0], &c, 1);
  error = errno;
  printf("%d %d %d %d %d %u\n", rc, error == EINTR, taken == SIGALRM, by_first, ms() - from >= 990 && ms() - from < 1900, alarm(0));
  /* One that has been turned off does not ring */
  alarm(1);
  alarm(0);
  usleep(1200000);
  printf("%d ", rings);
  /* Every 20 ms, until it is turned off */
  setitimer(ITIMER_REAL, &t, NULL);
  getitimer(ITIMER_REAL, &is);
  printf("%d %d ", is.it_value.tv_sec == 0 && is.it_value.tv_usec > 0 && is.it_value.tv_usec <= 30000, (int)is.it_interval.tv_usec);
  while (rings < 5) pause();
  memset(&t, 0, sizeof t);
  setitimer(ITIMER_REAL, &t, &is);
  printf("%d ", (int)is.it_interval.tv_usec);
  getitimer(ITIMER_REAL, &is);
  usleep(100000);
  printf("%d %d\n", rings, is.it_value.tv_sec || is.it_value.tv_usec || is.it_interval.tv_usec);
  t.it_value.tv_usec = 1000000;
  printf("%d ", setitimer(ITIMER_REAL, &t, NULL) < 0 && errno == EINVAL);
  /* A handler sets the next one, and sigwait takes one */
  rings = 0;
  signal(SIGALRM, again);
  alarm(1);
  while (rings < 3) pause();
  sigemptyset(&set_);
  sigaddset(&set_, SIGALRM);
  sigprocmask(SIG_BLOCK, &set_, NULL);
  alarm(1);
  int got = 0;
  sigwait(&set_, &got);
  sigprocmask(SIG_UNBLOCK, &set_, NULL);
  printf("%d %d\n", got == SIGALRM, rings);
  /* Nobody takes it: it ends the process, which waits or computes; and fork's child has none */
  rings = 0;
  alarm(100);
  printf("%d %d %d %d ", ends_by(0), ends_by(1), ends_by(2), ends_by(3));
  printf("%d\n", alarm(0) > 80);
  return 0;
}

/* A mutex, a condition variable and a semaphore in memory that processes share: each adds under the lock,
 * and they take turns. */
static int shared(void) {
  struct { pthread_mutex_t lock; pthread_cond_t changed; sem_t done; int sum, turn; } *s =
    mmap(NULL, sizeof *s, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  pthread_mutexattr_t m;
  pthread_condattr_t c;
  pthread_mutexattr_init(&m);
  pthread_mutexattr_setpshared(&m, PTHREAD_PROCESS_SHARED);
  pthread_condattr_init(&c);
  pthread_condattr_setpshared(&c, PTHREAD_PROCESS_SHARED);
  printf("%d %d %d\n", pthread_mutex_init(&s->lock, &m), pthread_cond_init(&s->changed, &c), sem_init(&s->done, 1, 0));
  fflush(stdout);
  for (int id = 0; id < 3; id++) if (!fork()) {
    for (int i = 0; i < 20; i++) {
      pthread_mutex_lock(&s->lock);
      int was = s->sum;
      sched_yield();
      s->sum = was + 1;
      pthread_mutex_unlock(&s->lock);
    }
    pthread_mutex_lock(&s->lock);
    while (s->turn != 2 - id) pthread_cond_wait(&s->changed, &s->lock);
    printf("turn of %d\n", id);
    fflush(stdout);
    s->turn++;
    pthread_cond_broadcast(&s->changed);
    pthread_mutex_unlock(&s->lock);
    sem_post(&s->done);
    _exit(0);
  }
  for (int i = 0; i < 3; i++) sem_wait(&s->done);
  while (wait(NULL) > 0) { }
  printf("%d %d\n", s->sum, s->turn);
  return 0;
}

/* Semaphores with a name: for whoever opens it, in this process or another, as long as one has it. */
static int named(void) {
  sem_unlink("/a"), sem_unlink("/b");
  sem_t *a = sem_open("/a", O_CREAT, 0600, 2), *b = sem_open("/b", O_CREAT | O_EXCL, 0600, 0), *again = sem_open("/a", O_CREAT, 0600, 9);
  int value = -1;
  sem_getvalue(again, &value);
  printf("%d %d %d", a != SEM_FAILED && b != SEM_FAILED, a == again, value);
  printf(" %d", sem_open("/a", O_CREAT | O_EXCL, 0600, 1) == SEM_FAILED && errno == EEXIST);
  printf(" %d", sem_open("/none", 0) == SEM_FAILED && errno == ENOENT);
  printf(" %d\n", sem_open("/none", O_CREAT, 0600, SEM_VALUE_MAX + 1u) == SEM_FAILED && errno == EINVAL);
  sem_close(again);
  fflush(stdout);
  /* Two at a time, and each says when it is done; the children open them by name */
  for (int i = 0; i < 5; i++) if (!fork()) {
    sem_t *mine = sem_open("/a", 0), *done = sem_open("/b", 0);
    for (int n = 0; n < 10; n++) { sem_wait(mine); sched_yield(); sem_post(mine); }
    sem_post(done);
    _exit(sem_close(done));
  }
  for (int i = 0; i < 5; i++) sem_wait(b);
  while (wait(NULL) > 0) { }
  sem_getvalue(a, &value);
  /* One that nobody can find any more goes on, and the name is free for another */
  printf("%d %d", value, sem_unlink("/a"));
  printf(" %d", sem_unlink("/a") < 0 && errno == ENOENT);
  sem_t *new = sem_open("/a", O_CREAT | O_EXCL, 0600, 7);
  sem_post(a);
  sem_getvalue(a, &value);
  printf(" %d", value);
  sem_getvalue(new, &value);
  printf(" %d %d", value, new != a);
  struct timespec until;
  clock_gettime(CLOCK_REALTIME, &until);
  until.tv_nsec += 20000000;
  if (until.tv_nsec >= 1000000000) until.tv_nsec -= 1000000000, until.tv_sec++;
  printf(" %d\n", sem_timedwait(b, &until) < 0 && errno == ETIMEDOUT);
  printf("%d %d %d\n", sem_close(a), sem_close(b), sem_close(new));
  sem_unlink("/a"), sem_unlink("/b");
  return 0;
}

/* The heap: blocks of all sizes keep their bytes while three threads change theirs, and a child that is forked
 * while another thread is allocating can allocate. */
struct block { unsigned char *p; size_t n; unsigned char v; };
static _Atomic int heap_bad, heap_stop;
static void heap_check(const struct block *b, size_t n) {
  for (size_t i = 0; i < n; i++) if (b->p[i] != b->v) { heap_bad++; return; }
  if (b->p && ((uintptr_t)b->p % 16 || malloc_usable_size(b->p) < b->n)) heap_bad++;
}
static void *heap_thread(void *seed) {
  unsigned x = 77 + (unsigned)(uintptr_t)seed;
  struct block *at = calloc(1000, sizeof *at);
  for (int i = 0; i < 40000; i++) {
    x ^= x << 13, x ^= x >> 17, x ^= x << 5;
    struct block *b = &at[(x >> 4) % 1000];
    size_t had = b->n, n = x & 7 ? (x >> 8) % 700 : (x >> 8) % 20000, align = 16u << (x >> 6 & 7);
    heap_check(b, had);
    switch (x >> 3 & 7) {
      case 0: case 1:
        b->p = realloc(b->p, n + 1), b->n = n;
        heap_check(b, had < n ? had : n);
        break;
      case 2:
        free(b->p);
        b->p = aligned_alloc(align, n);
        if ((uintptr_t)b->p % align) heap_bad++;
        break;
      case 3:
        free(b->p);
        *b = (struct block){.p = calloc(1, n)};
        heap_check(b, n);
        break;
      default: free(b->p); b->p = malloc(n);
    }
    b->n = n, b->v = (unsigned char)x;
    memset(b->p, b->v, n);
  }
  for (int i = 0; i < 1000; i++) heap_check(&at[i], at[i].n), free(at[i].p);
  free(at);
  return NULL;
}
static void *heap_busy(void *unused) {
  for (size_t n = 0; !heap_stop; n++) { void *volatile p = malloc(n % 2000); free(p); }
  return unused;
}
static int heap(void) {
  pthread_t t[3];
  for (uintptr_t i = 0; i < 3; i++) pthread_create(&t[i], NULL, heap_thread, (void *)i);
  for (int i = 0; i < 3; i++) pthread_join(t[i], NULL);
  void *volatile p; /* or the compiler answers */
  void *aligned = NULL;
  volatile size_t huge = (size_t)-64;
  printf("%d", heap_bad);
  errno = 0, p = malloc(huge);
  printf(" %d", !p && errno == ENOMEM);
  errno = 0, p = calloc(huge, 16);
  printf(" %d", !p && errno == ENOMEM);
  printf(" %d\n", posix_memalign(&aligned, 3, 8) == EINVAL && !aligned);
  fflush(stdout);
  pthread_create(&t[0], NULL, heap_busy, NULL);
  int ended = 0;
  for (int i = 0; i < 12; i++) {
    sched_yield(); /* it goes on until its turn ends, wherever that is */
    pid_t child = fork();
    if (!child) { void *volatile q = malloc(100); free(q); _exit(q ? 3 : 4); }
    int status;
    waitpid(child, &status, 0);
    ended += WEXITSTATUS(status);
  }
  heap_stop = 1;
  pthread_join(t[0], NULL);
  printf("%d\n", ended);
  return 0;
}

/* What the library keeps for the whole program: three threads open, copy and map at once, and children are forked meanwhile. A copy
 * never gets the number of a file that another thread has just opened. A turn ends where it ends, so there are many of them. */
static int table_pipe[2];
static _Atomic int table_bad;
static int is_kind(int fd, mode_t kind) {
  struct stat st;
  return fd >= 0 && !fstat(fd, &st) && (st.st_mode & S_IFMT) == kind;
}
static void *table_thread(void *arg) {
  for (int i = 0; i < 10000; i++) {
    int fd = open("/tmp/tables", O_RDONLY), copy = i & 1 ? dup(table_pipe[0]) : fcntl(table_pipe[0], F_DUPFD, 3);
    if (!is_kind(fd, S_IFREG) || !is_kind(copy, S_IFIFO)) table_bad++;
    size_t size = 65536u * (1 + (i & 3));
    void **own_ = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    char *file = mmap(NULL, 1, PROT_READ, MAP_SHARED, fd, 0);
    if (own_ == MAP_FAILED || file == MAP_FAILED) { table_bad++; break; }
    *own_ = arg;
    if (*file != 't') table_bad++;
    if (munmap(file, 1) || *own_ != arg || munmap(own_, size)) table_bad++;
    if (close(copy) || close(fd)) table_bad++;
  }
  return NULL;
}
static int tables(void) {
  pthread_t t[3];
  int fd = open("/tmp/tables", O_CREAT | O_TRUNC | O_WRONLY, 0600), ended = 0;
  if (fd < 0 || write(fd, "t", 1) != 1 || close(fd) || pipe(table_pipe)) return 1;
  for (uintptr_t i = 0; i < 3; i++) pthread_create(&t[i], NULL, table_thread, (void *)(i + 1));
  for (int i = 0; i < 8; i++) {
    sched_yield();
    pid_t child = fork();
    if (!child) {
      char *p = mmap(NULL, 100000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
      _exit(p != MAP_FAILED && !p[99999] && !munmap(p, 100000) && is_kind(dup(table_pipe[1]), S_IFIFO) ? 3 : 4);
    }
    int status;
    waitpid(child, &status, 0);
    ended += WEXITSTATUS(status);
  }
  for (int i = 0; i < 3; i++) pthread_join(t[i], NULL);
  printf("%d %d\n", table_bad, ended);
  return 0;
}

/* A thread waits for another process's lock on one file while the first one locks parts of another file: each keeps its own. */
static int locked(int fd, int cmd, int type, off_t from, off_t bytes) {
  struct flock f = {.l_type = (short)type, .l_whence = SEEK_SET, .l_start = from, .l_len = bytes};
  return fcntl(fd, cmd, &f) ? -1 : f.l_type;
}
static void *waits_for_lock(void *fd) {
  set(1);
  return (void *)(intptr_t)locked(*(int *)fd, F_SETLKW, F_WRLCK, 0, 0);
}
static int ranges(void) {
  static int a, b;
  int fds[2], status;
  char c;
  void *got;
  pthread_t t;
  a = open("/tmp/ranges-a", O_CREAT | O_RDWR, 0600), b = open("/tmp/ranges-b", O_CREAT | O_RDWR, 0600);
  if (a < 0 || b < 0 || pipe(fds)) return 1;
  pid_t holds = fork();
  if (!holds) {
    int rc = locked(open("/tmp/ranges-a", O_RDWR), F_SETLK, F_WRLCK, 0, 0);
    if (write(fds[1], "x", 1) != 1) _exit(1);
    usleep(300000);
    _exit(rc == F_WRLCK ? 0 : 1);
  }
  if (read(fds[0], &c, 1) != 1) return 1;
  pthread_create(&t, NULL, waits_for_lock, &a);
  until(1);
  usleep(30000); /* now it waits */
  printf("%d", locked(b, F_SETLK, F_WRLCK, 0, 10) == F_WRLCK && locked(b, F_SETLK, F_WRLCK, 20, 10) == F_WRLCK);
  waitpid(holds, &status, 0);
  pthread_join(t, &got);
  printf(" %d %d", WEXITSTATUS(status), (intptr_t)got == F_WRLCK);
  /* Given up, the first is anyone's. The second is not */
  printf(" %d\n", locked(a, F_SETLK, F_UNLCK, 0, 0) == F_UNLCK);
  fflush(stdout);
  pid_t asks = fork();
  if (!asks) _exit((locked(open("/tmp/ranges-a", O_RDWR), F_GETLK, F_WRLCK, 0, 0) == F_UNLCK) + 2 * (locked(open("/tmp/ranges-b", O_RDWR), F_GETLK, F_WRLCK, 0, 0) == F_WRLCK));
  waitpid(asks, &status, 0);
  printf("%d\n", WEXITSTATUS(status));
  return 0;
}

static volatile sig_atomic_t vt_hits, prof_hits, pt_hits;
static void on_vt(int sig) { (void)sig; vt_hits++; }
static void on_prof(int sig) { (void)sig; prof_hits++; }
static void on_pt(int sig) { (void)sig; pt_hits++; }

static int posix_timers(void) {
  struct rusage ru0, ru1;
  if (getrusage(RUSAGE_SELF, &ru0) != 0) return 1;
  usleep(20000);
  if (getrusage(RUSAGE_SELF, &ru1) != 0) return 2;
  long long dt_us = (long long)(ru1.ru_utime.tv_sec - ru0.ru_utime.tv_sec) * 1000000LL
                  + (long long)(ru1.ru_utime.tv_usec - ru0.ru_utime.tv_usec);

  struct timespec pc, tc, pc2;
  clockid_t cid;
  int clk_ok = clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &pc) == 0
            && clock_gettime(CLOCK_THREAD_CPUTIME_ID, &tc) == 0
            && pthread_getcpuclockid(pthread_self(), &cid) == 0
            && clock_gettime(cid, &pc2) == 0;

  signal(SIGVTALRM, on_vt);
  signal(SIGPROF, on_prof);
  struct itimerval it = {{0, 0}, {0, 1000}};
  setitimer(ITIMER_VIRTUAL, &it, NULL);
  setitimer(ITIMER_PROF, &it, NULL);
  for (volatile unsigned i = 0; i < 5000000 && (vt_hits == 0 || prof_hits == 0); i++);
  struct itimerval off = {{0, 0}, {0, 0}};
  setitimer(ITIMER_VIRTUAL, &off, NULL);
  setitimer(ITIMER_PROF, &off, NULL);

  signal(SIGUSR2, on_pt);
  timer_t tid;
  struct sigevent sev;
  memset(&sev, 0, sizeof sev);
  sev.sigev_notify = SIGEV_SIGNAL;
  sev.sigev_signo = SIGUSR2;
  int pt_ok = timer_create(CLOCK_MONOTONIC, &sev, &tid) == 0;
  if (pt_ok) {
    struct itimerspec its = {{0, 0}, {0, 10000000}};
    pt_ok = timer_settime(tid, 0, &its, NULL) == 0;
    struct itimerspec cur;
    pt_ok = pt_ok && timer_gettime(tid, &cur) == 0 && timer_getoverrun(tid) >= 0;
    while (pt_ok && !pt_hits) pause();
    pt_ok = pt_ok && timer_delete(tid) == 0;
  }

  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR1);
  sigprocmask(SIG_BLOCK, &set, NULL);
  siginfo_t si;
  struct timespec short_ts = {0, 5000000};
  int tmo_ok = sigtimedwait(&set, &si, &short_ts) == -1 && errno == EAGAIN;
  raise(SIGUSR1);
  int wi_sig = sigwaitinfo(&set, &si);
  int wi_ok = wi_sig == SIGUSR1 && si.si_signo == SIGUSR1;
  sigprocmask(SIG_UNBLOCK, &set, NULL);

  printf("sleep_low=%d clk=%d vt=%d prof=%d pt=%d tmo=%d wi=%d\n",
         dt_us < 15000, clk_ok, vt_hits > 0, prof_hits > 0, pt_ok && pt_hits > 0, tmo_ok, wi_ok);
  return 0;
}

int main(int argc, char **argv) {
  static const struct { const char *name; int (*run)(void); } cases[] = {
    {"join", join}, {"reads", reads}, {"waits", waits}, {"leave", leave}, {"cancel", cancel},
    {"signals", signals}, {"fork", fork_}, {"c11", c11}, {"attributes", attributes}, {"timers", timers},
    {"posix_timers", posix_timers}, {"shared", shared}, {"named", named}, {"heap", heap},
    {"tables", tables}, {"ranges", ranges}};
  for (size_t i = 0; argc > 1 && i < sizeof cases / sizeof *cases; i++) if (!strcmp(argv[1], cases[i].name)) return cases[i].run();
  return 64;
}

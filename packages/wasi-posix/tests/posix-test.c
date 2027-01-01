/* SPDX-License-Identifier: MIT */
/* One test program for libchronolog-posix, installed under several package names.
 * `posix-test <case>` runs a case and prints lines that tests/wasi-posix.test.ts compares
 * exactly; as `child` it is the program the cases spawn. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE /* mremap */
#endif
#include <err.h>
#include <errno.h>
#include <dirent.h>
#include <fcntl.h>
#include <grp.h>
#include <pwd.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <poll.h>
#include <semaphore.h>
#include <sys/uio.h>
#include <sys/socket.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static volatile int got;
static void on_signal(int sig) { got = sig; }

static int child(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "";
  if (!strcmp(mode, "upper")) {
    int c;
    while ((c = getchar()) != EOF) putchar(c >= 'a' && c <= 'z' ? c - 32 : c);
    return 0;
  }
  if (!strcmp(mode, "exit")) return atoi(argv[2]);
  if (!strcmp(mode, "ids")) { printf("child pid=%d ppid=%d\n", getpid(), getppid()); return 0; }
  if (!strcmp(mode, "env")) { const char *v = getenv(argv[2]); printf("%s=%s\n", argv[2], v ? v : "(unset)"); return 0; }
  if (!strcmp(mode, "cwd")) { char buf[256]; printf("cwd=%s\n", getcwd(buf, sizeof buf)); return 0; }
  if (!strcmp(mode, "state")) {
    /* What a program was started with */
    char at[256];
    sigset_t blocked, waits;
    struct sigaction usr2, hup;
    sigprocmask(SIG_BLOCK, NULL, &blocked);
    sigpending(&waits);
    sigaction(SIGUSR2, NULL, &usr2);
    sigaction(SIGHUP, NULL, &hup);
    mode_t mask = umask(0);
    printf("%s, umask %03o, USR1 %s%s, USR2 %s, HUP %s, 40 %s, 41 %s\n", getcwd(at, sizeof at), mask, sigismember(&blocked, SIGUSR1) ? "blocked" : "open",
      sigismember(&waits, SIGUSR1) ? " and waits" : "", usr2.sa_handler == SIG_IGN ? "ignored" : "default", hup.sa_handler == SIG_DFL ? "default" : "not default",
      fcntl(40, F_GETFD) < 0 ? "closed" : "open", fcntl(41, F_GETFD) < 0 ? "closed" : "open");
    return 0;
  }
  if (!strcmp(mode, "fd")) {
    int fd = atoi(argv[2]);
    printf("fd %d %s\n", fd, fcntl(fd, F_GETFD) < 0 && errno == EBADF ? "closed" : "open");
    return 0;
  }
  if (!strcmp(mode, "big")) {
    for (int i = 0; i < 20000; i++) printf("line %05d\n", i);
    return 0;
  }
  if (!strcmp(mode, "stderr")) { fprintf(stderr, "to-stderr\n"); return 0; }
  if (!strcmp(mode, "pid")) { printf("%d\n", getpid()); return 0; }
  if (!strcmp(mode, "try-lock")) {
    /* What a second process can lock of a file, by either kind of lock. */
    int fd = open("/tmp/locked", O_RDWR);
    struct flock write = {.l_type = F_WRLCK, .l_start = 100, .l_len = 1}, read = {.l_type = F_RDLCK}, ask = {.l_type = F_WRLCK};
    fcntl(fd, F_GETLK, &ask);
    int shared = flock(fd, LOCK_SH | LOCK_NB);
    if (!shared) flock(fd, LOCK_UN);
    int reads = fcntl(fd, F_SETLK, &read), writes = fcntl(fd, F_SETLK, &write);
    printf("asked=%s flock-sh=%d read=%d write=%d\n", ask.l_type == F_UNLCK ? "free" : "held", shared, reads, writes);
    return writes < 0 && errno != EAGAIN;
  }
  if (!strcmp(mode, "sleep")) {
    /* A sleep that a signal ends, by a handler that lets reads go on. */
    signal(SIGTERM, on_signal);
    puts("ready");
    fflush(stdout);
    struct timespec left = {0, 0};
    int rc = nanosleep(&(struct timespec){.tv_sec = 30}, &left);
    if (rc != -1 || errno != EINTR || !got) return 5;
    return left.tv_sec > 0 && left.tv_sec <= 30 ? 4 : 6;
  }
  if (!strcmp(mode, "opens")) {
    /* Reads, writes, lists and appends by path, whatever descriptor 3 is. */
    char text[8] = "";
    int fd = open("/tmp/opened", O_CREAT | O_RDWR | O_TRUNC, 0644), wrote = (int)write(fd, "new", 3);
    FILE *f = fopen("/tmp/opened", "r");
    DIR *dir = opendir("/tmp");
    printf("open %s, wrote %d, fopen reads '%s', opendir %s\n", fd < 0 ? strerror(errno) : "works", wrote, f && fgets(text, sizeof text, f) ? text : "", dir ? "works" : strerror(errno));
    return 0;
  }
  if (!strcmp(mode, "map")) {
    /* Shows two bytes of the file, and changes the first through a map. */
    int fd = open("/tmp/map", O_RDWR);
    char *at = mmap(NULL, 10000, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    printf("child sees %c %c\n", at[0], at[5000]);
    at[0]++;
    return 0;
  }
  if (!strcmp(mode, "wait-for-signal")) {
    /* With a handler for SIGTERM, or with SIGINT ignored: says so, then waits for its input to end. */
    signal(SIGTERM, on_signal);
    signal(SIGINT, SIG_IGN);
    puts("ready");
    fflush(stdout);
    char byte;
    while (!got && read(0, &byte, 1) == 1) { }
    return got;
  }
  fprintf(stderr, "child: unknown mode %s\n", mode);
  return 2;
}

static void check(int ok, const char *what) {
  if (!ok) { printf("FAIL %s errno=%d\n", what, errno); exit(1); }
}

#ifndef CHILD
#define CHILD "/pkg/child"
#endif
static int run(char *const argv[], const posix_spawn_file_actions_t *fa, int *status) {
  pid_t pid;
  int rc = posix_spawn(&pid, CHILD, fa, NULL, argv, environ);
  if (rc) return rc;
  return waitpid(pid, status, 0) == pid ? 0 : errno;
}


static sem_t turn;
static void on_turn(int signal) { (void)signal; sem_post(&turn); }

static char first_directory[256];
__attribute__((constructor)) static void before_main(void) { if (!getcwd(first_directory, sizeof first_directory)) first_directory[0] = 0; }

/* Blocks of all sizes, new, used before, and at the end of what the memory grew by */
static int calloc_clears(void) {
  static unsigned char *held[4096];
  static size_t size[4096];
  unsigned seed = 7;
  int dirty = 0;
  for (int i = 0; i < 40000; i++) {
    seed = seed * 1103515245u + 12345u;
    size_t at = seed >> 16 & 4095, n = seed >> 8 & 255;
    n = n < 200 ? n * 4 + 1 : n < 250 ? n * 64 : n * 300;
    if (held[at]) {
      memset(held[at], 0xa5, size[at]);
      free(held[at]);
      held[at] = NULL;
      continue;
    }
    held[at] = i & 1 ? malloc(n) : calloc(1, n);
    size[at] = n;
    for (size_t k = 0; held[at] && !(i & 1) && k < n; k++) if (held[at][k]) { dirty++; break; }
    if (held[at] && i & 1) memset(held[at], 0x5a, n);
  }
  for (int at = 0; at < 4096; at++) free(held[at]);
  return !dirty;
}

int main(int argc, char **argv, char **envp) {
  if (envp != environ) return 3;
  const char *name = strrchr(argv[0], '/') ? strrchr(argv[0], '/') + 1 : argv[0];
  if (!strcmp(name, "child")) return child(argc, argv);
  const char *c = argc > 1 ? argv[1] : "";

  if (!strcmp(c, "modes")) {
    check(calloc_clears(), "calloc clears");
    struct stat st;
    int fd = open("note", O_CREAT | O_RDONLY, 0644);
    check(fd >= 0, "create note");
    check(stat("note", &st) == 0 && S_ISREG(st.st_mode), "stat note");
    printf("%o ", st.st_mode & 0777);
    check(fstat(fd, &st) == 0, "fstat note");
    printf("%o ", st.st_mode & 0777);
    close(fd);
    int dir = open("/tmp", O_RDONLY | O_DIRECTORY);
    check(dir >= 0 && fstatat(dir, "note", &st, 0) == 0, "relative stat");
    printf("%o ", st.st_mode & 0777);
    close(dir);
    check(access("note", W_OK) == 0, "writable");
    check(lstat("/pkg/child/child.wasm", &st) == 0, "package");
    printf("%o ", st.st_mode & 0777);
    check(access("/pkg/child/child.wasm", W_OK) < 0 && errno == EACCES, "immutable");
    check(stat("/", &st) == 0, "root");
    printf("%o\n", st.st_mode & 0777);
    check(access("missing", F_OK) < 0 && errno == ENOENT, "absent");
    return 0;
  }
  if (!strcmp(c, "pipe")) {
    int fds[2];
    check(pipe(fds) == 0, "pipe");
    check(write(fds[1], "round trip", 10) == 10, "write");
    char buf[32] = {0};
    check(read(fds[0], buf, sizeof buf) == 10, "read");
    struct stat st;
    check(fstat(fds[0], &st) == 0, "fstat");
    printf("fifo=%d nonblock=%d ", S_ISFIFO(st.st_mode), fcntl(fds[0], F_SETFL, O_NONBLOCK));
    close(fds[1]);
    printf("read '%s' then %zd\n", buf, read(fds[0], buf, sizeof buf));
    return 0;
  }
  if (!strcmp(c, "dup2")) {
    int fds[2];
    check(pipe(fds) == 0, "pipe");
    int saved = dup(1);
    check(saved > 2, "dup");
    check(dup2(fds[1], 1) == 1, "dup2");
    printf("captured line\n");
    fflush(stdout);
    check(dup2(saved, 1) == 1, "restore");
    close(fds[1]);
    char buf[64] = {0};
    ssize_t n = read(fds[0], buf, sizeof buf - 1);
    printf("pipe had %zd bytes: %s", n, buf);
    int high = fcntl(0, F_DUPFD, 10);
    printf("F_DUPFD -> %d, dup3 same fd -> %d errno=%s\n", high, dup3(high, high, 0), errno == EINVAL ? "EINVAL" : "?");
    return 0;
  }
  if (!strcmp(c, "spawn")) {
    int status, fds[2];
    char *exit7[] = {"child", "exit", "7", NULL};
    check(run(exit7, NULL, &status) == 0, "spawn exit");
    printf("exit: WIFEXITED=%d WEXITSTATUS=%d\n", WIFEXITED(status), WEXITSTATUS(status));
    check(pipe(fds) == 0, "pipe");
    check(write(fds[1], "hello child\n", 12) == 12, "write");
    close(fds[1]);
    int out[2];
    check(pipe(out) == 0, "pipe out");
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, fds[0], 0);
    posix_spawn_file_actions_adddup2(&fa, out[1], 1);
    posix_spawn_file_actions_addclose(&fa, fds[0]);
    posix_spawn_file_actions_addclose(&fa, out[1]);
    char *upper[] = {"child", "upper", NULL};
    check(run(upper, &fa, &status) == 0, "spawn upper");
    posix_spawn_file_actions_destroy(&fa);
    close(out[1]);
    char buf[64] = {0};
    read(out[0], buf, sizeof buf - 1);
    printf("upper: %s", buf);
    char *ids[] = {"child", "ids", NULL};
    printf("parent pid=%d ppid=%d\n", getpid(), getppid());
    fflush(stdout);
    check(run(ids, NULL, &status) == 0, "spawn ids");
    setenv("POSIX_TEST", "passed", 1);
    char *env[] = {"child", "env", "POSIX_TEST", NULL};
    fflush(stdout);
    check(run(env, NULL, &status) == 0, "spawn env");
    char *only[] = {"ONLY=this", NULL};
    char *envonly[] = {"child", "env", "POSIX_TEST", NULL};
    pid_t pid;
    fflush(stdout);
    check(posix_spawnp(&pid, "child", NULL, NULL, envonly, only) == 0, "spawnp");
    check(waitpid(pid, &status, 0) == pid, "wait spawnp");
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addchdir_np(&fa, "/tmp");
    char *cwd[] = {"child", "cwd", NULL};
    fflush(stdout);
    check(run(cwd, &fa, &status) == 0, "spawn chdir");
    posix_spawn_file_actions_destroy(&fa);
    int keep = open("/tmp/keep", O_CREAT | O_WRONLY, 0644), drop = open("/tmp/drop", O_CREAT | O_WRONLY, 0644);
    check(keep >= 0 && drop >= 0, "open");
    fcntl(drop, F_SETFD, FD_CLOEXEC);
    char kbuf[8], dbuf[8];
    snprintf(kbuf, sizeof kbuf, "%d", keep);
    snprintf(dbuf, sizeof dbuf, "%d", drop);
    char *fdk[] = {"child", "fd", kbuf, NULL}, *fdd[] = {"child", "fd", dbuf, NULL};
    fflush(stdout);
    check(run(fdk, NULL, &status) == 0 && run(fdd, NULL, &status) == 0, "spawn fd");
    return 0;
  }
  if (!strcmp(c, "cloexec")) {
    /* pipe2(O_CLOEXEC) ends do not reach a child; pipe2(0) ends do. */
    int status, ce[2], plain[2];
    check(pipe2(ce, O_CLOEXEC) == 0 && pipe2(plain, 0) == 0, "pipe2");
    printf("FD_CLOEXEC: %d %d, %d %d\n", fcntl(ce[0], F_GETFD), fcntl(ce[1], F_GETFD),
           fcntl(plain[0], F_GETFD), fcntl(plain[1], F_GETFD));
    char b1[8], b2[8];
    snprintf(b1, sizeof b1, "%d", ce[1]);
    snprintf(b2, sizeof b2, "%d", plain[1]);
    char *fd1[] = {"child", "fd", b1, NULL}, *fd2[] = {"child", "fd", b2, NULL};
    fflush(stdout);
    check(run(fd1, NULL, &status) == 0 && run(fd2, NULL, &status) == 0, "spawn fd");
    /* Closing what the child never gets, or closing twice, succeeds as with glibc and musl: a
     * close-on-exec descriptor the caller also closes, a descriptor closed by an earlier action,
     * and one that is not open at all. */
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addclose(&fa, ce[0]);
    posix_spawn_file_actions_addclose(&fa, plain[0]);
    posix_spawn_file_actions_addclose(&fa, plain[0]);
    posix_spawn_file_actions_addclose(&fa, 200);
    char *fd3[] = {"child", "fd", b2, NULL};
    fflush(stdout);
    int rc = run(fd3, &fa, &status);
    posix_spawn_file_actions_destroy(&fa);
    printf("closes: rc=%d exit=%d\n", rc, rc ? -1 : WEXITSTATUS(status));
    return 0;
  }
  if (!strcmp(c, "big")) {
    FILE *p = popen("child big", "r");
    check(p != NULL, "popen");
    char line[64];
    int n = 0;
    while (fgets(line, sizeof line, p)) { if (n == 19999) printf("last %s", line); n++; }
    printf("lines=%d status=%d\n", n, pclose(p));
    return 0;
  }
  if (!strcmp(c, "popen")) {
    FILE *r = popen("echo from-shell; child exit 3", "r");
    check(r != NULL, "popen r");
    char buf[64] = {0};
    fgets(buf, sizeof buf, r);
    int status = pclose(r);
    printf("popen r: %s", buf);
    printf("pclose r: WEXITSTATUS=%d\n", WEXITSTATUS(status));
    FILE *w = popen("child upper", "w");
    check(w != NULL, "popen w");
    /* gawk marks its pipe close-on-exec; closing it must forget the mark before pclose spawns. */
    check(fcntl(fileno(w), F_SETFD, FD_CLOEXEC) == 0, "cloexec");
    fputs("written through popen\n", w);
    fflush(stdout);
    status = pclose(w);
    printf("pclose w: WEXITSTATUS=%d\n", WEXITSTATUS(status));
    return 0;
  }
  if (!strcmp(c, "waits")) {
    /* More than a pipe holds, to a command that reads it, and ends that were asked not to wait. */
    FILE *w = popen("wc -c", "w");
    check(w != NULL, "popen wc");
    char line[100];
    memset(line, 'x', sizeof line);
    size_t put = 0;
    for (int i = 0; i < 3000; i++) put += fwrite(line, 1, sizeof line, w);
    int status = pclose(w), fds[2];
    printf("put=%zu status=%d\n", put, status);
    check(pipe2(fds, O_NONBLOCK) == 0, "pipe2");
    char byte;
    ssize_t got = read(fds[0], &byte, 1);
    printf("empty: %zd %s\n", got, errno == EAGAIN ? "EAGAIN" : strerror(errno));
    return 0;
  }
  if (!strcmp(c, "system")) {
    fflush(stdout);
    int status = system("echo via system; exit 5");
    printf("system: WIFEXITED=%d WEXITSTATUS=%d\n", WIFEXITED(status), WEXITSTATUS(status));
    printf("system(NULL)=%d\n", system(NULL));
    return 0;
  }
  if (!strcmp(c, "exec")) {
    printf("before exec\n");
    fflush(stdout);
    execlp("child", "child", "exit", "9", (char *)NULL);
    printf("exec returned\n");
    return 1;
  }
  if (!strcmp(c, "rejected")) {
    char buf[4];
    int fds[2];
    printf("read(99): %zd %s\n", read(99, buf, 1), errno == EBADF ? "EBADF" : strerror(errno));
    printf("dup2(99, 5): %d %s\n", dup2(99, 5), errno == EBADF ? "EBADF" : strerror(errno));
    printf("dup(99): %d %s\n", dup(99), errno == EBADF ? "EBADF" : strerror(errno));
    /* A flag pipe2 does not take (0x40000000 is O_CLOEXEC here, which it does). */
    int refused = pipe2(fds, O_APPEND);
    printf("pipe2(bad flags): %d %s\n", refused, errno == EINVAL ? "EINVAL" : strerror(errno));
    int status;
    printf("waitpid(4242): %d %s\n", waitpid(4242, &status, 0), errno == ECHILD ? "ECHILD" : strerror(errno));
    printf("wait() no children: %d %s\n", wait(&status), errno == ECHILD ? "ECHILD" : strerror(errno));
    pid_t pid;
    char *argv0[] = {"missing", NULL};
    int rc = posix_spawn(&pid, "/pkg/no-such-program", NULL, NULL, argv0, environ);
    printf("spawn missing: %s\n", rc == ENOENT ? "ENOENT" : strerror(rc));
    rc = posix_spawn(&pid, "/mnt/relative/prog", NULL, NULL, argv0, environ);
    printf("spawn outside /pkg: %s\n", rc == ENOENT ? "ENOENT" : strerror(rc));
    /* A path with a slash is a program file, relative to the child's directory: this one is text. */
    int text = open("/tmp/script", O_CREAT | O_WRONLY | O_TRUNC, 0644);
    check(text >= 0 && write(text, "echo text\n", 10) == 10 && close(text) == 0, "script");
    rc = posix_spawn(&pid, "./script", NULL, NULL, argv0, environ);
    printf("spawn a file that is no program: %s\n", rc == EACCES ? "EACCES" : strerror(rc));
    check(chmod("/tmp/script", 0755) == 0, "chmod");
    rc = posix_spawn(&pid, "./script", NULL, NULL, argv0, environ);
    printf("spawn text file: %s\n", rc == ENOEXEC ? "ENOEXEC" : strerror(rc));
    posix_spawn_file_actions_t root;
    posix_spawn_file_actions_init(&root);
    posix_spawn_file_actions_addchdir_np(&root, "/");
    rc = posix_spawn(&pid, "tmp/script", &root, NULL, argv0, environ);
    printf("spawn text file after chdir: %s\n", rc == ENOEXEC ? "ENOEXEC" : strerror(rc));
    posix_spawn_file_actions_destroy(&root);
    /* A chdir action names a directory that must exist, as the child's chdir would require. */
    char *exit0dir[] = {"child", "exit", "0", NULL};
    posix_spawn_file_actions_t nowhere;
    posix_spawn_file_actions_init(&nowhere);
    posix_spawn_file_actions_addchdir_np(&nowhere, "/tmp/no-such-dir");
    rc = posix_spawn(&pid, "/pkg/child", &nowhere, NULL, exit0dir, environ);
    printf("spawn chdir missing: %s\n", rc == ENOENT ? "ENOENT" : strerror(rc));
    posix_spawn_file_actions_destroy(&nowhere);
    posix_spawn_file_actions_init(&nowhere);
    posix_spawn_file_actions_addchdir_np(&nowhere, "/tmp/script");
    rc = posix_spawn(&pid, "/pkg/child", &nowhere, NULL, exit0dir, environ);
    printf("spawn chdir file: %s\n", rc == ENOTDIR ? "ENOTDIR" : strerror(rc));
    printf("addchdir NULL: %s\n", posix_spawn_file_actions_addchdir_np(&nowhere, NULL) == EINVAL ? "EINVAL" : "accepted");
    posix_spawn_file_actions_destroy(&nowhere);
    char *exit0[] = {"child", "exit", "0", NULL};
    check(posix_spawn(&pid, "/pkg/child", NULL, NULL, exit0, environ) == 0, "spawn");
    check(waitpid(pid, &status, 0) == pid, "wait");
    printf("waitpid reaped twice: %d %s\n", waitpid(pid, &status, 0), errno == ECHILD ? "ECHILD" : strerror(errno));
    printf("system missing shell-free: %d\n", WEXITSTATUS(system("no-such-command")));
    printf("execvp missing: %d %s\n", execlp("no-such-program", "x", (char *)NULL), errno == ENOENT ? "ENOENT" : strerror(errno));
    struct termios t;
    printf("tcgetattr(pipe): %d %s\n", (pipe(fds), tcgetattr(fds[0], &t)), errno == ENOTTY ? "ENOTTY" : strerror(errno));
    printf("isatty(pipe)=%d\n", isatty(fds[0]));
    printf("kill(4242): %d %s\n", kill(4242, SIGTERM), errno == ESRCH ? "ESRCH" : strerror(errno));
    printf("sigaction(SIGKILL): %d %s\n", sigaction(SIGKILL, &(struct sigaction){0}, NULL), errno == EINVAL ? "EINVAL" : strerror(errno));
    return 0;
  }
  if (!strcmp(c, "found")) {
    /* A name without a slash is looked for in the directories of PATH, in their order. */
    int status = 0;
    const char *hello = "#!/bin/sh\necho \"$0: $*\"\n";
    const struct { const char *path, *text; mode_t mode; } files[] = {
      {"/tmp/one/say", hello, 0644}, {"/tmp/two/say", hello, 0755}, {"/tmp/one/closed", hello, 0644}, {"/tmp/one/sh", "#!/bin/sh\necho \"instead of sh: $*\"\n", 0755},
      {"/tmp/two/here", "#!/bin/sh\necho in the working directory\n", 0755},
    };
    check(mkdir("/tmp/one", 0755) == 0 && mkdir("/tmp/two", 0755) == 0 && mkdir("/tmp/two/closed", 0755) == 0, "mkdir");
    for (size_t i = 0; i < sizeof files / sizeof *files; i++) {
      int fd = open(files[i].path, O_CREAT | O_WRONLY, files[i].mode);
      /* open gives this mode only in a program that also uses fchmod (CONTRACT.md) */
      check(fd >= 0 && write(fd, files[i].text, strlen(files[i].text)) > 0 && fchmod(fd, files[i].mode) == 0 && close(fd) == 0, "write a script");
    }
    check(symlink("/bin/sh", "/tmp/two/shell") == 0, "symlink");
    const struct { const char *path, *argv[4]; } calls[] = {
      {"/tmp/one:/bin:/tmp/two", {"say", "after the commands"}}, {"/tmp/one:/bin", {"sh", "-c", "exit 1"}}, {"/bin:/tmp/one", {"sh", "-c", "echo sh itself"}},
      {"/nothing:/tmp/two", {"shell", "-c", "echo by a link"}}, {"/tmp/one:/tmp/two", {"closed"}}, {"/tmp/one:/bin:/tmp/two", {"nowhere"}},
      {"/tmp/one:/tmp/two", {"two/say"}}, {"/tmp/one", {""}}, {"/bin::/tmp/one", {"here"}},
    };
    check(chdir("/tmp/two") == 0, "chdir");
    for (size_t i = 0; i < sizeof calls / sizeof *calls; i++) {
      pid_t pid;
      setenv("PATH", calls[i].path, 1);
      fflush(stdout);
      int rc = posix_spawnp(&pid, calls[i].argv[0], NULL, NULL, (char *const *)calls[i].argv, environ);
      if (rc) printf("%s: %s\n", calls[i].argv[0], strerror(rc));
      else check(waitpid(pid, &status, 0) == pid, "wait");
    }
    /* The PATH of the caller counts, not the one the program gets. */
    setenv("PATH", "/tmp/two", 1);
    fflush(stdout);
    execvpe("say", (char *[]){"say", "exec", NULL}, (char *[]){"PATH=/bin", NULL});
    printf("exec: %s\n", strerror(errno));
    return 1;
  }
  if (!strcmp(c, "regress")) {
    int status;
    /* addopen into slot 0 after an adddup2 onto the slot the parent's open lands on. */
    int seed = open("/tmp/in.txt", O_CREAT | O_WRONLY | O_TRUNC, 0644);
    check(seed >= 0 && write(seed, "from file\n", 10) == 10 && close(seed) == 0, "seed");
    int next = open("/tmp/in.txt", O_RDONLY);
    check(next > 2 && close(next) == 0, "next slot");
    char nbuf[8];
    snprintf(nbuf, sizeof nbuf, "%d", next);
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, 1, next);
    posix_spawn_file_actions_addopen(&fa, 0, "/tmp/in.txt", O_RDONLY, 0);
    char *upper[] = {"child", "upper", NULL}, *slot[] = {"child", "fd", nbuf, NULL};
    fflush(stdout);
    check(run(upper, &fa, &status) == 0 && run(slot, &fa, &status) == 0, "spawn addopen");
    posix_spawn_file_actions_destroy(&fa);
    /* A close-on-exec descriptor in a standard slot stays out of the child. */
    int in = dup(0), ce[2];
    check(in > 2 && pipe(ce) == 0 && dup3(ce[0], 0, O_CLOEXEC) == 0, "close-on-exec slot 0");
    char *fd0[] = {"child", "fd", "0", NULL};
    fflush(stdout);
    check(run(fd0, NULL, &status) == 0, "spawn fd 0");
    close(ce[0]);
    close(ce[1]);
    check(dup2(in, 0) == 0 && close(in) == 0, "restore stdin");
    /* popen with stdout closed (its read end lands on 1) and with stdin closed (its pipe on 0). */
    int out = dup(1);
    check(out > 2 && close(1) == 0, "close stdout");
    FILE *r = popen("echo through slot one", "r");
    char line[64] = {0};
    int got_line = r && fgets(line, sizeof line, r) != NULL;
    int rstatus = r ? pclose(r) : -1;
    check(dup2(out, 1) == 1 && close(out) == 0, "restore stdout");
    printf("popen with stdout closed: %s status=%d\n", got_line ? strtok(line, "\n") : "(nothing)", rstatus);
    in = dup(0);
    check(in > 2 && close(0) == 0, "close stdin");
    FILE *w = popen("child upper", "w");
    check(w != NULL, "popen w");
    fputs("via the stdin slot\n", w);
    fflush(stdout);
    int wstatus = pclose(w);
    check(dup2(in, 0) == 0 && close(in) == 0, "restore stdin");
    printf("pclose with stdin closed: %d\n", wstatus);
    /* tmpnam names fit wasi-libc's L_tmpnam whole. */
    char t1[L_tmpnam], t2[L_tmpnam];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    check(tmpnam(t1) && tmpnam(t2), "tmpnam");
#pragma clang diagnostic pop
    printf("tmpnam: %s %s (L_tmpnam=%d)\n", t1, t2, L_tmpnam);
    return 0;
  }
  if (!strcmp(c, "children")) {
    /* A full child table refuses the next spawn before it runs; every spawned child is reaped.
     * Kept in its own invocation so earlier spawns do not share the host's per-run spawn budget. */
    int status;
    char *exit0[] = {"child", "exit", "0", NULL};
    int spawned = 0, rc = 0;
    pid_t pid;
    while (!(rc = posix_spawn(&pid, "/pkg/child", NULL, NULL, exit0, environ))) spawned++;
    int reaped = 0;
    while (wait(&status) > 0) reaped++;
    printf("children: %d spawned, then %s; reaped %d\n", spawned, rc == EAGAIN ? "EAGAIN" : strerror(rc), reaped);
    return 0;
  }
  if (!strcmp(c, "exec-pid")) {
    printf("%d\n", getpid());
    fflush(stdout);
    execl("/pkg/child", "child", "pid", (char *)NULL);
    return 1;
  }
  if (!strcmp(c, "locks")) {
    int fd = open("/tmp/locked", O_CREAT | O_RDWR | O_TRUNC, 0644), again = open("/tmp/locked", O_RDWR);
    struct flock all = {.l_type = F_WRLCK}, half = {.l_type = F_UNLCK, .l_start = 10}, shared = {.l_type = F_RDLCK}, none = {.l_type = F_UNLCK};
    check(fcntl(fd, F_SETLK, &all) == 0 && fcntl(again, F_SETLK, &all) == 0, "a process does not exclude itself");
    fflush(stdout);
    system("/pkg/child try-lock");
    check(fcntl(fd, F_SETLK, &half) == 0, "a part is given up");
    system("/pkg/child try-lock");
    check(fcntl(fd, F_SETLK, &shared) == 0, "shared");
    system("/pkg/child try-lock");
    check(fcntl(fd, F_SETLK, &none) == 0, "unlocked");
    system("/pkg/child try-lock");
    check(fcntl(fd, F_SETLK, &all) == 0 && close(again) == 0, "closing another descriptor unlocks");
    system("/pkg/child try-lock");
    check(flock(fd, LOCK_EX) == 0, "flock");
    system("/pkg/child try-lock");
    /* One that waits gets it when the holder ends. */
    pid_t pid = fork();
    if (!pid) { usleep(1000); _exit(0); }
    close(fd);
    fd = open("/tmp/locked", O_RDWR);
    printf("waited: %d\n", flock(fd, LOCK_EX));
    return 0;
  }
  if (!strcmp(c, "root")) {
    /* Children start with descriptor 3 as it always is, closed, and a file that is only written. */
    char *opens[] = {"child", "opens", NULL};
    int status;
    for (int i = 0; i < 3; i++) {
      posix_spawn_file_actions_t fa;
      posix_spawn_file_actions_init(&fa);
      if (i == 1) posix_spawn_file_actions_addclose(&fa, 3);
      if (i == 2) posix_spawn_file_actions_addopen(&fa, 3, "/tmp/third", O_CREAT | O_WRONLY, 0644);
      check(run(opens, &fa, &status) == 0 && status == 0, "child");
      posix_spawn_file_actions_destroy(&fa);
    }
    return 0;
  }
  if (!strcmp(c, "map")) {
    char text[10000], seen[4];
    memset(text, 'a', sizeof text);
    int fd = open("/tmp/map", O_CREAT | O_RDWR | O_TRUNC, 0644), again = open("/tmp/map", O_RDWR), rd = open("/tmp/map", O_RDONLY), ends[2];
#define SEE(what) (pread(again, seen, 1, 0), pread(again, seen + 1, 1, 5000), pread(again, seen + 2, 1, 9000), seen[3] = 0, printf("%s: %s\n", what, seen))
#define REFUSED(what, call) (errno = 0, printf("%s: %s\n", what, (call) == MAP_FAILED ? strerror(errno) : "a map"))
    check(write(fd, text, sizeof text) == sizeof text, "write");
    char *at = mmap(NULL, sizeof text, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0), *own = mmap(NULL, sizeof text, PROT_READ | PROT_WRITE, MAP_PRIVATE, rd, 4096);
    check(at != MAP_FAILED && own != MAP_FAILED && close(fd) == 0, "maps outlive their descriptor");
    printf("aligned %d, private at 4096: %c, past the end: %d\n", (int)((uintptr_t)at % (uintptr_t)getpagesize()), own[0], own[9000]);
    at[5000] = 'b';
    own[0] = 'p';
    /* Another block of the file, changed by another descriptor, stays. */
    pwrite(again, "c", 1, 9000);
    SEE("written");
    check(msync(at, sizeof text, MS_SYNC) == 0, "msync");
    SEE("msync");
    at[0] = 'd';
    fflush(stdout);
    system("/pkg/child map");
    system("/pkg/child map");
    SEE("children");
    printf("in the map: %c\n", at[0]);
    at[5000] = 'e';
    check(munmap(at, sizeof text) == 0 && munmap(own, sizeof text) == 0, "munmap");
    SEE("munmap");
    at = mmap(NULL, 10000, PROT_READ | PROT_WRITE, MAP_SHARED, again, 0);
    check(ftruncate(again, 70000) == 0 && (at = mremap(at, 10000, 70000, MREMAP_MAYMOVE)) != MAP_FAILED, "mremap");
    at[69999] = 'f';
    printf("grown: %c%c %d\n", at[0], at[5000], at[20000]);
    munmap(at, 70000);
    own = mmap(NULL, 10000, PROT_READ | PROT_WRITE, MAP_PRIVATE, rd, 0);
    check(own != MAP_FAILED && madvise(own, 10000, MADV_DONTNEED) == 0 && own[0] == 'd' && own[1] == 'a', "a file's bytes after MADV_DONTNEED");
    munmap(own, 10000);
    own = mmap(NULL, 10000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    own[0] = 'x';
    check(madvise(own, 10000, MADV_DONTNEED) == 0 && own[0] == 0, "zeros after MADV_DONTNEED");
    munmap(own, 10000);
    struct stat st;
    printf("last byte: %c, %d bytes\n", pread(again, seen, 1, 69999) == 1 ? seen[0] : '?', fstat(again, &st) ? 0 : (int)st.st_size);
    /* A map lets go of no lock. */
    int locked = open("/tmp/locked", O_CREAT | O_RDWR | O_TRUNC, 0644);
    struct flock all = {.l_type = F_WRLCK};
    ftruncate(locked, 1);
    fcntl(locked, F_SETLK, &all);
    munmap(mmap(NULL, 1, PROT_READ | PROT_WRITE, MAP_SHARED, locked, 0), 1);
    fflush(stdout);
    system("/pkg/child try-lock");
    char *zero = mmap(NULL, 200000, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    zero[199999] = 1;
    check(munmap(zero, 65536) == 0 && zero[199999] == 1 && munmap(zero + 65536, 134464) == 0, "in parts");
    pipe(ends);
    REFUSED("writing through a descriptor that reads", mmap(NULL, 1, PROT_WRITE, MAP_SHARED, rd, 0));
    REFUSED("a pipe", mmap(NULL, 1, PROT_READ, MAP_PRIVATE, ends[0], 0));
    REFUSED("no length", mmap(NULL, 0, PROT_READ, MAP_PRIVATE, rd, 0));
    REFUSED("half a page in", mmap(NULL, 1, PROT_READ, MAP_PRIVATE, rd, 100));
    REFUSED("at an address", mmap(at, 1, PROT_READ, MAP_PRIVATE | MAP_FIXED, rd, 0));
    at = mmap(NULL, 1, PROT_READ, MAP_SHARED, rd, 0);
    printf("mprotect: %d %s\n", mprotect(at, 1, PROT_READ | PROT_WRITE), strerror(errno));
    /* Memory without a file, which a forked child shares; by name; and a file without one. */
    int *sum = mmap(NULL, sizeof *sum, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    pid_t child = fork();
    if (!child) { *sum = 41; _exit(0); }
    waitpid(child, NULL, 0);
    printf("shared with a child: %d\n", ++*sum);
    int one = shm_open("/named", O_CREAT | O_EXCL | O_RDWR, 0600), two = shm_open("named", O_RDWR, 0);
    check(ftruncate(one, 100) == 0 && (at = mmap(NULL, 100, PROT_READ | PROT_WRITE, MAP_SHARED, one, 0)) != MAP_FAILED, "shm");
    at[99] = 'n';
    printf("by name: %c %s\n", pread(two, seen, 1, 99) == 1 ? seen[0] : '?', shm_open("/named", O_CREAT | O_EXCL | O_RDWR, 0600) < 0 ? strerror(errno) : "twice");
    /* One part of it mapped several times, also shorter and only to read; each goes by itself */
    char *more = mmap(NULL, 100, PROT_READ | PROT_WRITE, MAP_SHARED, two, 0), *some = mmap(NULL, 9, PROT_READ, MAP_SHARED, two, 0);
    more[5] = 'x';
    printf("twice: %c%c", at[5], some[5]);
    munmap(at, 100);
    more[6] = 'y';
    printf("%c", some[6]);
    munmap(more, 100);
    printf("%c %d", some[99], munmap(some, 9));
    at = mmap(NULL, 100, PROT_READ, MAP_SHARED, two, 0);
    printf(" %c%c\n", at[5], at[6]);
    at = mmap(NULL, 1, PROT_READ | PROT_EXEC, MAP_SHARED, one, 0);
    printf("to run: %d %d\n", at != MAP_FAILED, mmap(NULL, 1, PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0) != MAP_FAILED);
    printf("shm_unlink: %d %d %s\n", shm_unlink("/named"), shm_open("/named", O_RDWR, 0), strerror(errno));
    printf("shm_open: %d %s\n", shm_open("/a/b", O_CREAT | O_RDWR, 0600), strerror(errno));
    int mem = memfd_create("none", MFD_CLOEXEC);
    printf("memfd: %d %d %d", (int)write(mem, "mem", 3), (int)pread(mem, seen, 3, 0), fcntl(mem, F_GETFD));
    printf(" %d %s\n", memfd_create("none", MFD_HUGETLB), strerror(errno));
    return 0;
  }
  if (!strcmp(c, "kill")) {
    static const struct { const char *mode; int signals[2]; } cases[] = {
      {"upper", {SIGTERM, 0}}, {"upper", {SIGKILL, 0}}, {"wait-for-signal", {SIGINT, SIGTERM}}, {"wait-for-signal", {SIGINT, SIGKILL}},
      {"sleep", {SIGTERM, 0}},
    };
    for (int i = 0; i < 5; i++) {
      int in[2], out[2], status = 0;
      pid_t pid;
      check(pipe2(in, O_CLOEXEC) == 0 && pipe2(out, O_CLOEXEC) == 0, "pipes");
      posix_spawn_file_actions_t fa;
      posix_spawn_file_actions_init(&fa);
      posix_spawn_file_actions_adddup2(&fa, in[0], 0);
      posix_spawn_file_actions_adddup2(&fa, out[1], 1);
      char *args[] = {"child", (char *)cases[i].mode, NULL};
      check(posix_spawn(&pid, "/pkg/child", &fa, NULL, args, environ) == 0, "spawn");
      close(out[1]);
      char said[6];
      if (i > 1) check(read(out[0], said, 6) == 6, "ready");
      int alive = kill(pid, 0);
      for (int k = 0; k < 2 && cases[i].signals[k]; k++) check(kill(pid, cases[i].signals[k]) == 0, "kill");
      close(in[1]);
      check(waitpid(pid, &status, 0) == pid, "wait");
      printf("%s: alive=%d signal=%d exit=%d, then %s\n", cases[i].mode, alive, WIFSIGNALED(status) ? WTERMSIG(status) : 0,
             WIFEXITED(status) ? WEXITSTATUS(status) : -1, kill(pid, 0) < 0 && errno == ESRCH ? "ESRCH" : "still there");
      close(in[0]);
      close(out[0]);
    }
    return 0;
  }
  if (!strcmp(c, "signals")) {
    struct sigaction sa = {0};
    sa.sa_handler = on_signal;
    sigaction(SIGUSR1, &sa, NULL);
    raise(SIGUSR1);
    printf("handler saw %d\n", got);
    sigset_t set, old;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    got = 0;
    sigprocmask(SIG_BLOCK, &set, &old);
    kill(getpid(), SIGUSR1);
    sigset_t pend;
    sigpending(&pend);
    printf("blocked: got=%d pending=%d\n", got, sigismember(&pend, SIGUSR1));
    sigprocmask(SIG_SETMASK, &old, NULL);
    printf("unblocked: got=%d\n", got);
    signal(SIGPIPE, on_signal);
    int fds[2];
    pipe(fds);
    close(fds[0]);
    got = 0;
    ssize_t n = write(fds[1], "x", 1);
    printf("write to closed pipe: %zd %s, SIGPIPE handler=%d\n", n, errno == EPIPE ? "EPIPE" : strerror(errno), got);
    signal(SIGTERM, SIG_DFL);
    fflush(stdout);
    raise(SIGTERM);
    printf("not reached\n");
    return 0;
  }
  if (!strcmp(c, "script")) {
    /* A file that starts with #! runs its interpreter with its path and arguments. */
    static const char text[] = "#! /bin/sh\necho \"$0: $1\"\nexit 6\n";
    int fd = open("/tmp/script", O_CREAT | O_WRONLY | O_TRUNC, 0755), status = 0;
    check(fd >= 0 && write(fd, text, sizeof text - 1) == sizeof text - 1 && close(fd) == 0, "script");
    pid_t pid;
    char *args[] = {"ignored", "an argument", NULL};
    int rc = posix_spawn(&pid, "./script", NULL, NULL, args, environ);
    check(rc == 0 && waitpid(pid, &status, 0) == pid, "spawn a script");
    printf("exit %d\n", WEXITSTATUS(status));
    return 0;
  }
  if (!strcmp(c, "account")) {
    /* The one account comes from the environment; nobody else exists. */
    struct passwd *pw = getpwuid(getuid());
    printf("before: %s\n", pw ? pw->pw_name : "none");
    setenv("USER", "ann", 1);
    setenv("HOME", "/home/ann", 1);
    pw = getpwnam("ann");
    printf("%s uid=%u home=%s\n", pw ? pw->pw_name : "none", pw ? (unsigned)pw->pw_uid : 0, pw ? pw->pw_dir : "");
    struct group *gr = getgrgid(getgid());
    printf("group %s, bob %s\n", gr ? gr->gr_name : "none", getpwnam("bob") ? "exists" : "unknown");
    struct stat st;
    printf("home owned by %u:%u\n", stat("/tmp", &st) ? 0 : (unsigned)st.st_uid, (unsigned)st.st_gid);
    printf("setuid(self)=%d setuid(0)=%d %s\n", setuid(getuid()), setuid(0), errno == EPERM ? "EPERM" : strerror(errno));
    return 0;
  }
  if (!strcmp(c, "input")) {
    /* A shell that this program starts goes on in its input, takes what it wants and leaves the rest */
    static const char *const commands[] = {"true", "echo no", "read a; echo $a", "head -n 1", "read a; sh -c 'read b; echo $b'"};
    char rest[32];
    for (int i = 0; i < 5; i++) {
      FILE *f = fopen("/tmp/numbers", "w");
      fputs("1\n2\n3\n4\n", f);
      fclose(f);
      int in = open("/tmp/numbers", O_RDONLY);
      dup2(in, 0);
      close(in);
      check(read(0, rest, 2) == 2, "first line");
      check(!system(commands[i]), commands[i]);
      ssize_t n = read(0, rest, sizeof rest);
      for (ssize_t k = 0; k < n; k++) putchar(rest[k] == '\n' ? ' ' : rest[k]);
      puts("left");
      fflush(stdout);
    }
    /* And from a pipe that stays open, no more than its line */
    int p[2];
    check(!pipe(p), "pipe");
    check(write(p[1], "one\ntwo\n", 8) == 8, "write");
    dup2(p[0], 0);
    close(p[0]);
    check(!system("read a; echo got $a"), "read");
    check(read(0, rest, sizeof rest) == 4 && !memcmp(rest, "two\n", 4), "the second line");
    puts("two is left");
    return 0;
  }
  if (!strcmp(c, "inherits")) {
    /* The kernel has a process's directory, umask and signal masks, and hands them on */
    char base[] = "/tmp/state", at[256];
    check(!mkdir(base, 0755) && !chdir(base) && !mkdir("old", 0755) && !chdir("old") && !rename("../old", "../new") && getcwd(at, sizeof at), "rename");
    printf("renamed: %s", at + strlen(base));
    umask(027);
    int made = open("file", O_CREAT | O_WRONLY | O_CLOEXEC, 0666);
    struct stat st;
    check(made >= 0 && !stat("../new/file", &st) && dup3(made, 40, O_CLOEXEC) == 40 && dup2(made, 41) == 41, "file");
    printf(", made %03o\n", st.st_mode & 0777);
    sigset_t one, none;
    sigemptyset(&none);
    sigemptyset(&one);
    sigaddset(&one, SIGUSR1);
    signal(SIGUSR1, on_signal);
    signal(SIGHUP, on_signal);
    signal(SIGUSR2, SIG_IGN);
    sigprocmask(SIG_BLOCK, &one, NULL);
    raise(SIGUSR1);
    char *state[] = {"child", "state", NULL};
    int status;
    fflush(stdout);
    check(run(state, NULL, &status) == 0, "spawn");
    posix_spawnattr_t attr;
    sigset_t usr2;
    sigemptyset(&usr2);
    sigaddset(&usr2, SIGUSR2);
    posix_spawnattr_init(&attr);
    posix_spawnattr_setsigmask(&attr, &none);
    posix_spawnattr_setsigdefault(&attr, &usr2);
    posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
    pid_t pid;
    check(!posix_spawn(&pid, CHILD, NULL, &attr, state, environ) && waitpid(pid, &status, 0) == pid, "spawn with attributes");
    struct timespec soon = {.tv_nsec = 1000000};
    int rc = ppoll(NULL, 0, &soon, &none);
    printf("ppoll lets it through: %d %s got=%d\n", rc, errno == EINTR ? "EINTR" : strerror(errno), got);
    raise(SIGUSR1);
    fflush(stdout);
    execv(CHILD, state);
    return 1;
  }
  if (!strcmp(c, "directories")) {
    printf("before main: %s\n", first_directory);
    /* fchdir: back to where it was, by a descriptor from openat, from opendir and of a copy; not into a file or a closed one */
    char base[] = "/tmp/dirsXXXXXX", at[4096];
    check(mkdtemp(base) && !chdir(base) && !mkdir("a", 0755) && !mkdir("a/b", 0755) && !mkdir("c", 0755), "directories");
    size_t n = strlen(base);
    int here = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC), a = open("a", O_RDONLY), b = openat(a, "b", O_RDONLY | O_DIRECTORY);
    check(!chdir("c") && !fchdir(here) && getcwd(at, sizeof at), "back");
    printf("back: '%s'", at + n);
    check(!fchdir(b) && getcwd(at, sizeof at), "openat");
    printf(", openat: %s", at + n);
    DIR *d = opendir("../../c");
    check(d && !fchdir(dirfd(d)) && getcwd(at, sizeof at), "opendir");
    printf(", opendir: %s", at + n);
    int copy = dup(a);
    close(a);
    check(!fchdir(copy) && getcwd(at, sizeof at), "copy");
    printf(", copy: %s\n", at + n);
    check(!chdir("b/../../c/.") && !symlink("a", "../link") && getcwd(at, sizeof at), "chdir");
    printf("chdir: %s", at + n);
    check(!chdir("../link/b") && getcwd(at, sizeof at), "chdir through a link");
    printf(", through a link: %s", at + n);
    printf(", to nothing: %d", chdir("nothing"));
    printf(" %s\n", errno == ENOENT ? "ENOENT" : strerror(errno));
    int file = open("file", O_CREAT | O_RDWR, 0644);
    printf("file: %d", fchdir(file));
    printf(" %s", errno == ENOTDIR ? "ENOTDIR" : strerror(errno));
    printf(", closed: %d", fchdir(77));
    printf(" %s, still in %s\n", errno == EBADF ? "EBADF" : strerror(errno), getcwd(at, sizeof at) + n);
    check(!chdir(base) && !symlink("loop", "loop") && !symlink("../link/b/", "c/far"), "links");
    const char *paths[] = {"link/b/../../c/./far/file", "c//far/", "c/far/file/", "c/far/file/.", "c/far/file/..", "nothing", "a/nothing/..", "loop", "", "../../..//."};
    for (size_t i = 0; i < sizeof paths / sizeof *paths; i++) {
      char *real = realpath(paths[i], i % 2 ? at : NULL);
      printf("%s'%s': %s", i ? ", " : "real: ", paths[i], real ? strncmp(real, base, n) ? real : real + n : errno == ENOENT ? "ENOENT" : errno == ENOTDIR ? "ENOTDIR" : errno == ELOOP ? "ELOOP" : strerror(errno));
      if (real != at) free(real);
    }
    putchar('\n');
    return 0;
  }
  if (!strcmp(c, "files")) {
    char name[] = "/tmp/partXXXXXX.txt";
    int fd = mkstemps(name, 4);
    check(fd >= 0 && !strcmp(name + strlen(name) - 4, ".txt") && !strstr(name, "XXXXXX"), "mkstemps");
    printf("chown: self=%d", chown(name, getuid(), getgid()));
    printf(" other=%d %s\n", chown(name, 7, 7), errno == EPERM ? "EPERM" : strerror(errno));
    struct flock lock = {.l_type = F_WRLCK};
    printf("lock: %d", fcntl(fd, F_SETLK, &lock));
    printf(", holder=%s\n", fcntl(fd, F_GETLK, &lock) == 0 && lock.l_type == F_UNLCK ? "none" : "?");
    int ends[2];
    pipe(ends);
    printf("seek: stdin %s", lseek(0, 0, SEEK_CUR) < 0 && errno == ESPIPE ? "ESPIPE" : strerror(errno));
    printf(", pipe %s", lseek(ends[0], 0, SEEK_END) < 0 && errno == ESPIPE ? "ESPIPE" : strerror(errno));
    printf(", closed %s\n", lseek(77, 0, SEEK_CUR) < 0 && errno == EBADF ? "EBADF" : strerror(errno));
    struct rusage use;
    memset(&use, 0xff, sizeof use);
    int self = getrusage(RUSAGE_SELF, &use);
    printf("rusage: self=%d maxrss=%ld nivcsw=%ld", self, use.ru_maxrss, use.ru_nivcsw);
    memset(&use, 0xff, sizeof use);
    pid_t child;
    char *argv[] = { "sh", "-c", "exit 3", NULL };
    int status = 0, spawned = posix_spawnp(&child, "sh", NULL, NULL, argv, environ);
    int reaped = wait4(child, &status, 0, &use) == child;
    printf(" child=%d,%d,%d maxrss=%ld nivcsw=%ld\n", spawned, reaped, WEXITSTATUS(status), use.ru_maxrss, use.ru_nivcsw);
    char dir[] = "/tmp/dirXXXXXX";
    struct stat st;
    check(mkdtemp(dir) && !stat(dir, &st) && S_ISDIR(st.st_mode), "mkdtemp");
    printf("mkdtemp ok\n");
    errno = 0;
    int none = open("", O_RDONLY) < 0 && errno == ENOENT;
    errno = 0;
    none = none && !opendir("") && errno == ENOENT;
    errno = 0;
    none = none && mkdir("", 0755) < 0 && errno == ENOENT;
    printf("empty name: %s\n", none ? "ENOENT" : "taken");
    return 0;
  }
  if (!strcmp(c, "suspend")) {
    signal(SIGUSR1, on_signal);
    sigset_t block, none;
    sigemptyset(&none);
    sigemptyset(&block);
    sigaddset(&block, SIGUSR1);
    sigprocmask(SIG_BLOCK, &block, NULL);
    raise(SIGUSR1);
    printf("blocked: got=%d\n", got);
    int rc = sigsuspend(&none);
    printf("sigsuspend: %d %s got=%d\n", rc, errno == EINTR ? "EINTR" : strerror(errno), got);
    raise(SIGUSR1);
    int before = got, waited = 0;
    got = 0;
    rc = sigwait(&block, &waited);
    printf("sigwait: %d signal %d, handler ran %d\n", rc, waited, got);
    got = before;
    rc = sigsuspend(&none);
    printf("nothing to wait for: %d %s\n", rc, errno == EDEADLK ? "EDEADLK" : strerror(errno));
    errno = ENOENT;
    fflush(stdout);
    dup2(1, 2);
    err(4, "cannot open %s", "it");
  }
  if (!strcmp(c, "semaphore")) {
    sem_t *sem = &turn;
    int value = -1;
    printf("init %d", sem_init(sem, 0, 1));
    printf(", wait %d", sem_wait(sem));
    int none = sem_trywait(sem);
    printf(", trywait %d %s", none, errno == EAGAIN ? "EAGAIN" : strerror(errno));
    struct timespec soon;
    clock_gettime(CLOCK_REALTIME, &soon);
    soon.tv_nsec += 20000000;
    if (soon.tv_nsec >= 1000000000) soon.tv_sec++, soon.tv_nsec -= 1000000000;
    int late = sem_timedwait(sem, &soon);
    printf(", timedwait %d %s\n", late, errno == ETIMEDOUT ? "ETIMEDOUT" : strerror(errno));
    signal(SIGUSR1, on_turn);
    pid_t child;
    char *kills[] = { "sh", "-c", "kill -USR1 $PPID", NULL };
    int started = posix_spawnp(&child, "sh", NULL, NULL, kills, environ), came = started ? -1 : sem_wait(sem);
    while (!started && waitpid(child, NULL, 0) < 0 && errno == EINTR) { }
    sem_getvalue(sem, &value);
    printf("posted by a handler: %d, left %d\n", came, value);
    int posted = sem_post(sem);
    sem_getvalue(sem, &value);
    printf("post %d, then %d, destroy %d\n", posted, value, sem_destroy(sem));
    return 0;
  }
  if (!strcmp(c, "zone")) {
    // UTC and the zone of TZ in one program, on both sides of a change of the clock
    setenv("TZ", "CET-1CEST,M3.5.0,M10.5.0/3", 1);
    time_t times[] = {1750000000, 1761440399, 1761440400};
    for (int i = 0; i < 3; i++) {
      struct tm utc, here;
      char a[64], b[64];
      gmtime_r(&times[i], &utc);
      localtime_r(&times[i], &here);
      strftime(a, sizeof a, "%F %T", &utc);
      strftime(b, sizeof b, "%F %T %Z %z", &here);
      printf("%s = %s, back %d %d\n", a, b, timegm(&utc) == times[i], mktime(&here) == times[i]);
    }
    return 0;
  }
  if (!strcmp(c, "control")) {
    // Two pieces of control data, walked as a receiver walks them; then a plain message, with which none comes
    union { char bytes[CMSG_SPACE(sizeof(int)) + CMSG_SPACE(3)]; struct cmsghdr align; } data;
    struct msghdr m = {.msg_control = data.bytes, .msg_controllen = sizeof data.bytes};
    memset(&data, 0, sizeof data);
    struct cmsghdr *first = CMSG_FIRSTHDR(&m);
    *first = (struct cmsghdr){.cmsg_len = CMSG_LEN(sizeof(int)), .cmsg_level = SOL_SOCKET, .cmsg_type = SCM_RIGHTS};
    memcpy(CMSG_DATA(first), &(int){42}, sizeof(int));
    struct cmsghdr *second = CMSG_NXTHDR(&m, first);
    *second = (struct cmsghdr){.cmsg_len = CMSG_LEN(3), .cmsg_level = SOL_SOCKET, .cmsg_type = 77};
    memcpy(CMSG_DATA(second), "ab", 3);
    for (struct cmsghdr *at = CMSG_FIRSTHDR(&m); at; at = CMSG_NXTHDR(&m, at))
      printf("type %d of %d\n", at->cmsg_type, (int)(at->cmsg_len - CMSG_LEN(0)));
    printf("data %d %s\n", *(int *)CMSG_DATA(first), CMSG_DATA(second));
    int ends[2];
    char got_text[8] = "";
    struct iovec out = {"hi", 3}, in = {got_text, sizeof got_text};
    check(socketpair(AF_UNIX, SOCK_STREAM, 0, ends) == 0, "socketpair");
    struct msghdr plain = {.msg_iov = &out, .msg_iovlen = 1};
    printf("sent %zd", sendmsg(ends[0], &plain, 0));
    m.msg_iov = &in, m.msg_iovlen = 1;
    printf(", received %zd '%s'", recvmsg(ends[1], &m, 0), got_text);
    printf(", with it %s\n", CMSG_FIRSTHDR(&m) ? "something" : "nothing");
    return 0;
  }
  fprintf(stderr, "unknown case %s\n", c);
  return 2;
}

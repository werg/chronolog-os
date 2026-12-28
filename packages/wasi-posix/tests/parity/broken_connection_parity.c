/* SPDX-License-Identifier: MIT */
/* Connections that break off (SO_LINGER, unread data, SO_ERROR, poll), reads at a position, and O_PATH. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

static const char *name(int e) {
  switch (e) {
  case 0: return "0";
  case EBADF: return "EBADF";
  case ECONNRESET: return "ECONNRESET";
  case EPIPE: return "EPIPE";
  case ESPIPE: return "ESPIPE";
  case EISDIR: return "EISDIR";
  case ENOENT: return "ENOENT";
  case ENOTDIR: return "ENOTDIR";
  case ELOOP: return "ELOOP";
  default: return "another";
  }
}
static void say(const char *what, long rc) { printf("%s: %ld %s\n", what, rc, rc < 0 ? name(errno) : "ok"); }

static void pair(int *client, int *server) {
  struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  socklen_t n = sizeof a;
  int l = socket(AF_INET, SOCK_STREAM, 0);
  bind(l, (struct sockaddr *)&a, n);
  listen(l, 1);
  getsockname(l, (struct sockaddr *)&a, &n);
  *client = socket(AF_INET, SOCK_STREAM, 0);
  if (connect(*client, (struct sockaddr *)&a, n)) perror("connect");
  *server = accept(l, 0, 0);
  close(l);
}
static void events(const char *what, int fd) {
  struct pollfd p = {.fd = fd, .events = POLLIN | POLLOUT};
  int n = poll(&p, 1, 1000);
  printf("%s: %d%s%s%s%s\n", what, n, p.revents & POLLIN ? " in" : "", p.revents & POLLOUT ? " out" : "", p.revents & POLLERR ? " err" : "", p.revents & POLLHUP ? " hup" : "");
}
static void pending(const char *what, int fd) {
  int e = -1;
  socklen_t n = sizeof e;
  getsockopt(fd, SOL_SOCKET, SO_ERROR, &e, &n);
  printf("%s: %s\n", what, name(e));
}

int main(void) {
  int c, s;
  char b[16];
  signal(SIGPIPE, SIG_IGN);

  /* An orderly end */
  pair(&c, &s);
  close(s);
  events("closed", c);
  say("read", read(c, b, 4));
  pending("error", c);
  close(c);

  /* Hang-ups */
  events("no connection", c = socket(AF_INET, SOCK_STREAM, 0));
  close(c);
  pair(&c, &s);
  close(s);
  shutdown(c, SHUT_WR);
  events("closed both ways", c);
  close(c);
  int u[2];
  socketpair(AF_UNIX, SOCK_STREAM, 0, u);
  shutdown(u[1], SHUT_WR);
  events("unix, shut there", u[0]);
  shutdown(u[0], SHUT_WR);
  events("and here", u[0]);
  close(u[0]);
  close(u[1]);
  socketpair(AF_UNIX, SOCK_STREAM, 0, u);
  close(u[1]);
  events("unix, closed", u[0]);
  close(u[0]);

  /* SO_LINGER of no seconds */
  pair(&c, &s);
  struct linger l = {1, 0};
  socklen_t n = sizeof l;
  say("set", setsockopt(s, SOL_SOCKET, SO_LINGER, &l, sizeof l));
  memset(&l, 9, sizeof l);
  say("get", getsockopt(s, SOL_SOCKET, SO_LINGER, &l, &n));
  printf("linger %d %d %u\n", l.l_onoff, l.l_linger, (unsigned)n);
  close(s);
  events("broken", c);
  say("read", read(c, b, 4));
  say("again", read(c, b, 4));
  say("write", write(c, "x", 1));
  close(c);

  /* The error is told once, by whichever asks first */
  pair(&c, &s);
  setsockopt(s, SOL_SOCKET, SO_LINGER, &(struct linger){1, 0}, sizeof l);
  close(s);
  pending("error", c);
  pending("error", c);
  say("read", read(c, b, 4));
  close(c);

  /* Taken back before the close */
  pair(&c, &s);
  setsockopt(s, SOL_SOCKET, SO_LINGER, &(struct linger){1, 0}, sizeof l);
  setsockopt(s, SOL_SOCKET, SO_LINGER, &(struct linger){0, 0}, sizeof l);
  close(s);
  say("read", read(c, b, 4));
  close(c);

  /* Closed with something unread */
  pair(&c, &s);
  say("write", write(c, "unread", 6));
  events("server", s);
  close(s);
  say("read", read(c, b, 4));
  close(c);

  /* Positions */
  int p[2];
  if (pipe(p)) return 1;
  say("pread of a pipe", pread(p[0], b, 1, 0));
  say("pwrite of a pipe", pwrite(p[1], b, 1, 0));
  int d = open(".", O_RDONLY | O_DIRECTORY);
  say("pread of a directory", pread(d, b, 1, 0));
  int z = open("/dev/zero", O_RDONLY);
  say("pread of /dev/zero", pread(z, b, 4, 100));

  /* O_PATH */
  int f = open("held", O_CREAT | O_TRUNC | O_RDWR, 0600);
  if (write(f, "held", 4) != 4) return 1;
  close(f);
  mkdir("dir", 0700);
  close(open("dir/inside", O_CREAT | O_WRONLY, 0600));
  int h = open("held", O_PATH | O_CLOEXEC);
  printf("held %d\n", h >= 0);
  say("read", read(h, b, 4));
  struct stat st;
  say("fstat", fstat(h, &st));
  printf("size %ld regular %d\n", (long)st.st_size, S_ISREG(st.st_mode) != 0);
  printf("cloexec %d\n", fcntl(h, F_GETFD));
  close(h);
  h = open("dir", O_PATH | O_DIRECTORY);
  f = openat(h, "inside", O_RDONLY);
  printf("through it %d\n", f >= 0);
  close(f);
  close(h);
  say("a file as a directory", open("held", O_PATH | O_DIRECTORY));
  say("nothing", open("absent", O_PATH));
  if (symlink("held", "link")) perror("symlink");
  h = open("link", O_PATH | O_NOFOLLOW);
  printf("a link %d\n", h >= 0);
  say("its target", readlinkat(h, "", b, sizeof b));
  close(h);
  unlink("link");
  unlink("held");
  unlink("dir/inside");
  rmdir("dir");
  return 0;
}

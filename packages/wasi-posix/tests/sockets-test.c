/* SPDX-License-Identifier: MIT */
/* Sockets between the processes and threads of one job. Each case prints the same on Linux. */
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static struct sockaddr_in at(int port) { return (struct sockaddr_in){.sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)}; }
static struct sockaddr_un path(const char *name) { struct sockaddr_un a = {.sun_family = AF_UNIX}; strcpy(a.sun_path, name); return a; }
/* One a statement: the order of a call's arguments is up to the compiler */
#define P(is) printf("%d ", (int)(is))
#define A(a) (struct sockaddr *)&(a), sizeof(a)
static int port_of(int fd) { struct sockaddr_in a; socklen_t n = sizeof a; getsockname(fd, (void *)&a, &n); return ntohs(a.sin_port); }
static int ended(pid_t pid) { int status; waitpid(pid, &status, 0); return WIFSIGNALED(status) ? 128 + WTERMSIG(status) : WEXITSTATUS(status); }

/* A server in one process, clients in others: more than a pipe holds each way */
static int tcp(void) {
  enum { N = 200000 };
  struct sockaddr_in a = at(0);
  int s = socket(AF_INET, SOCK_STREAM, 0), on = 1;
  printf("%d ", setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on));
  P(bind(s, A(a)));
  P(listen(s, 5));
  a = at(port_of(s));
  printf("%d\n", ntohs(a.sin_port) > 1023);
  fflush(stdout);
  static char out[N], in[N];
  pid_t pids[3];
  for (int k = 0; k < 3; k++) if (!(pids[k] = fork())) {
    int c = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    close(s);
    if (connect(c, A(a))) _exit(1);
    setsockopt(c, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on);
    memset(out, 'a' + k, N);
    if (write(c, out, N) != N || shutdown(c, SHUT_WR)) _exit(2);
    ssize_t n, got = 0;
    while ((n = read(c, in + got, N - got)) > 0) got += n;
    for (int i = 0; i < got; i++) if (in[i] != 'A' + k) _exit(3);
    _exit(got == N ? 10 + k : 4);
  }
  for (int k = 0; k < 3; k++) {
    struct sockaddr_in from;
    socklen_t len = sizeof from;
    int c = accept(s, (void *)&from, &len);
    ssize_t n, got = 0;
    if (c < 0 || len != sizeof from || from.sin_family != AF_INET || from.sin_addr.s_addr != htonl(INADDR_LOOPBACK) || !from.sin_port) return 1;
    while ((n = recv(c, in + got, N - got, 0)) > 0) got += n;
    for (int i = 0; i < got; i++) in[i] -= 32;
    if (got != N || write(c, in, N) != N) return 2;
    close(c);
  }
  for (int k = 0; k < 3; k++) P(ended(pids[k]));
  return 0;
}

static int unix_(void) {
  char name[64], text[32], big[8];
  struct stat st;
  snprintf(name, sizeof name, "/tmp/sockets-test-%d", (int)getpid());
  struct sockaddr_un a = path(name), b;
  socklen_t len = sizeof b;
  int s = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0), c = socket(AF_UNIX, SOCK_STREAM, 0), t = socket(AF_UNIX, SOCK_STREAM, 0);
  printf("%d ", connect(c, A(a)) < 0 && errno == ENOENT);
  printf("%d ", bind(s, A(a)));
  printf("%d ", connect(c, A(a)) < 0 && errno == ECONNREFUSED);
  printf("%d ", bind(t, A(a)) < 0 && errno == EADDRINUSE);
  P(listen(s, 1));
  P(stat(name, &st));
  P(connect(c, A(a)));
  printf("%d ", connect(c, A(a)) < 0 && errno == EISCONN);
  getsockname(s, (void *)&b, &len);
  printf("%d %d ", !strcmp(b.sun_path, name), len == offsetof(struct sockaddr_un, sun_path) + strlen(name) + 1);
  len = sizeof b;
  int p = accept(s, (void *)&b, &len);
  printf("%d %d\n", (int)(len - offsetof(struct sockaddr_un, sun_path)), fcntl(s, F_GETFD) == FD_CLOEXEC && fcntl(p, F_GETFD) == 0);
  /* What is sent before the other side closes arrives, then the end, then EPIPE */
  struct iovec v[2] = {{"hello ", 6}, {"there", 5}};
  struct msghdr m = {.msg_iov = v, .msg_iovlen = 2};
  printf("%zd ", sendmsg(c, &m, 0));
  P(recv(p, text, 5, MSG_PEEK));
  P(recv(p, text, sizeof text, 0));
  printf("%.11s ", text);
  P(recv(p, text, 1, MSG_DONTWAIT) < 0 && errno == EAGAIN);
  send(c, "xyz", 3, 0);
  close(c);
  struct pollfd f = {p, POLLIN | POLLOUT, 0};
  P(poll(&f, 1, 0));
  P(f.revents & POLLIN);
  P(read(p, big, sizeof big));
  P(read(p, big, sizeof big));
  printf("%d\n", send(p, "x", 1, MSG_NOSIGNAL) < 0 && errno == EPIPE);
  /* A path that is gone reaches nobody, and another socket can have it */
  unlink(name);
  c = socket(AF_UNIX, SOCK_STREAM, 0);
  printf("%d ", connect(c, A(a)) < 0 && errno == ENOENT);
  P(bind(t, A(a)));
  P(listen(t, 4));
  printf("%d ", connect(c, A(a)));
  close(t);
  /* An end, or ECONNRESET: nobody accepted it */
  P(read(c, big, 1) <= 0);
  unlink(name);
  int plain = open(name, O_CREAT | O_WRONLY, 0600);
  close(plain);
  int d = socket(AF_UNIX, SOCK_STREAM, 0);
  printf("%d ", connect(d, A(a)) < 0 && errno == ECONNREFUSED);
  unlink(name);
  /* An abstract name has no file */
  struct sockaddr_un hidden = {.sun_family = AF_UNIX};
  int n = offsetof(struct sockaddr_un, sun_path) + 1 + snprintf(hidden.sun_path + 1, 50, "hidden-%d", (int)getpid());
  int h = socket(AF_UNIX, SOCK_STREAM, 0);
  P(bind(h, (void *)&hidden, n));
  P(listen(h, 1));
  P(connect(d, (void *)&hidden, n));
  return 0;
}

static int pair(void) {
  int s[2], d[2], type;
  socklen_t len = sizeof type;
  char text[16];
  P(socketpair(AF_UNIX, SOCK_STREAM, 0, s));
  P(socketpair(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0, d));
  fflush(stdout);
  pid_t pid = fork();
  if (!pid) {
    close(s[0]);
    /* Waits for what the other process sends, and answers */
    ssize_t n = read(s[1], text, sizeof text);
    for (int i = 0; i < n; i++) text[i]++;
    write(s[1], text, n);
    /* This process has its own descriptor, and the other side sees an end as shutdown gives one */
    shutdown(s[1], SHUT_RDWR);
    for (;;) pause();
  }
  usleep(1000);
  write(s[0], "HAL", 3);
  ssize_t n = recv(s[0], text, 3, MSG_WAITALL);
  printf("%.*s ", (int)n, text);
  signal(SIGPIPE, SIG_IGN);
  P(read(s[0], text, 1));
  P(write(s[0], "x", 1) < 0 && errno == EPIPE);
  kill(pid, SIGKILL);
  printf("%d\n", ended(pid));
  /* A datagram is one, however much of it is asked for */
  write(d[0], "one", 3);
  write(d[0], "", 0);
  write(d[0], "three", 5);
  struct iovec v[2] = {{text, 1}, {text + 1, 1}};
  struct msghdr m = {.msg_iov = v, .msg_iovlen = 2};
  n = recvmsg(d[1], &m, 0);
  printf("%zd %.2s %d ", n, text, (m.msg_flags & MSG_TRUNC) != 0);
  printf("%zd ", read(d[1], text, sizeof text));
  n = read(d[1], text, sizeof text);
  printf("%.*s ", (int)n, text);
  printf("%d ", read(d[1], text, sizeof text) < 0 && errno == EAGAIN);
  getsockopt(d[0], SOL_SOCKET, SO_TYPE, &type, &len);
  printf("%d ", type == SOCK_DGRAM);
  printf("%d ", getsockopt(0, SOL_SOCKET, SO_TYPE, &type, &len) < 0 && errno == ENOTSOCK);
  printf("%d\n", (fcntl(d[0], F_GETFL) & O_NONBLOCK) != 0);
  return 0;
}

static void *answers(void *arg) {
  struct sockaddr_in from;
  socklen_t len = sizeof from;
  char text[32];
  int s = *(int *)arg;
  for (int i = 0; i < 2; i++) {
    ssize_t n = recvfrom(s, text, sizeof text, 0, (void *)&from, &len);
    sendto(s, text, n - 1, 0, (void *)&from, len);
  }
  return NULL;
}
static int udp(void) {
  int s = socket(AF_INET, SOCK_DGRAM, 0), c = socket(AF_INET, SOCK_DGRAM, 0), e = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in a = at(0), from;
  socklen_t len = sizeof from;
  char text[32];
  pthread_t t;
  bind(s, A(a));
  a = at(port_of(s));
  pthread_create(&t, NULL, answers, &s);
  /* Not connected, and then connected, with an answer from who was asked */
  printf("%zd ", sendto(c, "ping!", 5, 0, A(a)));
  ssize_t n = recvfrom(c, text, sizeof text, 0, (void *)&from, &len);
  printf("%.*s %d ", (int)n, text, from.sin_port == a.sin_port);
  printf("%d ", write(e, "x", 1) < 0 && errno == EDESTADDRREQ);
  connect(c, A(a));
  write(c, "again", 5);
  n = read(c, text, sizeof text);
  printf("%.*s\n", (int)n, text);
  pthread_join(t, NULL);
  return 0;
}

static volatile int rang;
static void rings(int sig) { rang = sig; }
static int waits(void) {
  struct sockaddr_in a = at(0);
  struct sigaction act = {.sa_handler = rings};
  int s = socket(AF_INET, SOCK_STREAM, 0), n = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
  sigaction(SIGALRM, &act, NULL);
  bind(s, A(a));
  listen(s, 3);
  a = at(port_of(s));
  /* A signal ends an accept, and time a poll */
  alarm(1);
  P(accept(s, NULL, NULL) < 0 && errno == EINTR);
  P(rang == SIGALRM);
  struct pollfd f = {s, POLLIN, 0};
  printf("%d ", poll(&f, 1, 20));
  /* One that does not wait: connected, or on its way */
  int rc = connect(n, A(a)), error;
  socklen_t len = sizeof error;
  f = (struct pollfd){n, POLLOUT, 0};
  P(rc == 0 || errno == EINPROGRESS);
  P(poll(&f, 1, 1000));
  getsockopt(n, SOL_SOCKET, SO_ERROR, &error, &len);
  printf("%d ", error);
  f = (struct pollfd){s, POLLIN, 0};
  printf("%d ", poll(&f, 1, 1000));
  int p = accept(s, NULL, NULL);
  char c;
  printf("%d ", read(n, &c, 1) < 0 && errno == EAGAIN);
  close(p);
  f = (struct pollfd){n, POLLIN, 0};
  P(poll(&f, 1, 1000));
  P(read(n, &c, 1));
  /* Nobody is there, and what is no socket or no such address */
  close(s);
  s = socket(AF_INET, SOCK_STREAM, 0);
  printf("%d ", connect(s, A(a)) < 0 && errno == ECONNREFUSED);
  printf("%d ", listen(0, 1) < 0 && errno == ENOTSOCK);
  printf("%d ", accept(s, NULL, NULL) < 0 && errno == EINVAL);
  printf("%d ", send(s, "x", 1, MSG_NOSIGNAL) < 0 && (errno == ENOTCONN || errno == EPIPE));
  a.sin_addr.s_addr = inet_addr("192.0.2.1");
  printf("%d ", bind(s, A(a)) < 0 && errno == EADDRNOTAVAIL);
  printf("%d ", socket(77, SOCK_STREAM, 0) < 0 && errno == EAFNOSUPPORT);
  printf("%d\n", bind(s, (struct sockaddr *)&(struct sockaddr_un){.sun_family = AF_UNIX}, 3) < 0);
  return 0;
}

/* SO_RCVTIMEO and SO_SNDTIMEO */
static long ms_since(struct timespec from) {
  struct timespec to;
  clock_gettime(CLOCK_MONOTONIC, &to);
  return (to.tv_sec - from.tv_sec) * 1000 + (to.tv_nsec - from.tv_nsec) / 1000000;
}
#define LATE(call) (clock_gettime(CLOCK_MONOTONIC, &from), (call) < 0 && errno == EAGAIN && ms_since(from) >= 29)
static void *later(void *arg) {
  usleep(10000);
  write(*(int *)arg, "abc", 3);
  return NULL;
}
static int limits(void) {
  static char big[1 << 20];
  struct sockaddr_in a = at(0);
  struct timeval t = {0, 30000}, is, none = {0, 0}, odd = {0, 1000000};
  struct timespec from;
  socklen_t len = sizeof is;
  char text[8];
  int s[2], l = socket(AF_INET, SOCK_STREAM, 0), c = socket(AF_INET, SOCK_STREAM, 0);
  pthread_t thread;
  socketpair(AF_UNIX, SOCK_STREAM, 0, s);
  P(setsockopt(s[0], SOL_SOCKET, SO_RCVTIMEO, &t, sizeof t));
  P(getsockopt(s[0], SOL_SOCKET, SO_RCVTIMEO, &is, &len));
  printf("%d %d ", (int)is.tv_sec, is.tv_usec >= 30000 && is.tv_usec < 40000);
  P(getsockopt(s[0], SOL_SOCKET, SO_SNDTIMEO, &is, &len) || is.tv_sec || is.tv_usec);
  printf("%d ", setsockopt(s[0], SOL_SOCKET, SO_RCVTIMEO, &odd, sizeof odd) < 0 && errno == EDOM);
  printf("%d\n", setsockopt(s[0], SOL_SOCKET, SO_RCVTIMEO, &t, 1) < 0 && errno == EINVAL);
  /* Nothing comes, by each call; and what comes in time does */
  struct iovec v[2] = {{text, 1}, {text + 1, 2}};
  struct msghdr m = {.msg_iov = v, .msg_iovlen = 2};
  P(LATE(read(s[0], text, 1)));
  P(LATE(readv(s[0], v, 2)));
  P(LATE(recv(s[0], text, 1, 0)));
  P(LATE(recvmsg(s[0], &m, 0)));
  pthread_create(&thread, NULL, later, &s[1]);
  ssize_t n = readv(s[0], v, 2);
  printf("%.*s ", (int)n, text);
  pthread_join(thread, NULL);
  /* All that came before the time was up */
  write(s[1], "de", 2);
  n = recv(s[0], text, 5, MSG_WAITALL);
  printf("%.*s\n", (int)n, text);
  /* Nobody reads: as much as there is room for, and then nothing */
  setsockopt(s[0], SOL_SOCKET, SO_SNDTIMEO, &t, sizeof t);
  n = write(s[0], big, sizeof big);
  printf("%d ", n > 0 && n < (ssize_t)sizeof big);
  P(LATE(write(s[0], big, sizeof big)));
  P(LATE(send(s[0], big, sizeof big, 0)));
  /* Nobody connects; one that is accepted waits as long as it is told to */
  bind(l, A(a));
  listen(l, 1);
  a = at(port_of(l));
  setsockopt(l, SOL_SOCKET, SO_RCVTIMEO, &t, sizeof t);
  P(LATE(accept(l, NULL, NULL)));
  P((fcntl(l, F_GETFL) & O_NONBLOCK) == 0);
  connect(c, A(a));
  int p = accept(l, NULL, NULL);
  P(p >= 0);
  setsockopt(p, SOL_SOCKET, SO_RCVTIMEO, &none, sizeof none);
  pthread_create(&thread, NULL, later, &c);
  P(read(p, text, sizeof text));
  pthread_join(thread, NULL);
  printf("\n");
  return 0;
}

static int names(void) {
  struct addrinfo want = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM}, *is;
  char host[NI_MAXHOST], service[NI_MAXSERV];
  printf("%d ", getaddrinfo("localhost", "80", &want, &is));
  struct sockaddr_in *in = (void *)is->ai_addr;
  printf("%s %d %d ", inet_ntoa(in->sin_addr), ntohs(in->sin_port), is->ai_next == NULL);
  P(getnameinfo(is->ai_addr, is->ai_addrlen, host, sizeof host, service, sizeof service, NI_NUMERICSERV));
  printf("%s %s ", host, service);
  freeaddrinfo(is);
  want.ai_flags = AI_PASSIVE;
  getaddrinfo(NULL, "0", &want, &is);
  printf("%s ", inet_ntoa(((struct sockaddr_in *)is->ai_addr)->sin_addr));
  freeaddrinfo(is);
  want.ai_flags = AI_NUMERICHOST;
  printf("%d ", getaddrinfo("example.com", "80", &want, &is) == EAI_NONAME);
  printf("%d ", ntohs(getservbyname("https", "tcp")->s_port));
  /* The machine is known by its own name */
  gethostname(host, sizeof host);
  want.ai_flags = 0;
  P(getaddrinfo(host, NULL, &want, &is));
  printf("%d\n", ntohl(((struct sockaddr_in *)is->ai_addr)->sin_addr.s_addr) >> 24);
  return 0;
}

/* What is told of a socket, and which datagrams reach it */
static int told(void) {
  char name[64], text[8];
  struct stat st;
  struct sockaddr_in a = at(0), nobody, own;
  socklen_t len = sizeof own;
  int s = socket(AF_INET, SOCK_STREAM, 0), on = 1, is = 0, u = socket(AF_UNIX, SOCK_STREAM, 0);
  socklen_t size = sizeof is;
  P(setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on) || getsockopt(s, SOL_SOCKET, SO_REUSEADDR, &is, &size));
  P(is != 0);
  P(setsockopt(s, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on) || getsockopt(s, IPPROTO_TCP, TCP_NODELAY, &is, &size));
  P(is != 0);
  P(getsockopt(s, SOL_SOCKET, SO_KEEPALIVE, &is, &size) || is);
  a.sin_addr.s_addr = htonl(INADDR_ANY);
  bind(s, A(a));
  listen(s, 1);
  getsockname(s, (void *)&own, &len);
  printf("%s ", inet_ntoa(own.sin_addr));
  int c = socket(AF_INET, SOCK_STREAM, 0);
  P(connect(c, A(own)));
  getpeername(c, (void *)&own, &len);
  printf("%s ", inet_ntoa(own.sin_addr));
  len = sizeof own;
  getsockname(accept(s, NULL, NULL), (void *)&own, &len);
  printf("%s\n", inet_ntoa(own.sin_addr));
  /* The path of a Unix socket is a socket, by any name and mode; what looks like its file is not */
  snprintf(name, sizeof name, "/tmp/sockets-told-%d", (int)getpid());
  struct sockaddr_un p = path(name);
  bind(u, A(p));
  chmod(name, 0600);
  P(stat(name, &st) || !S_ISSOCK(st.st_mode) || st.st_size || (st.st_mode & 0777) != 0600);
  unlink(name);
  char other[218] = "chronolog-sockets";
  int file = open(name, O_CREAT | O_RDWR, 0600);
  P(write(file, other, sizeof other) != sizeof other || stat(name, &st) || !S_ISREG(st.st_mode) || st.st_size != sizeof other);
  unlink(name);
  /* A datagram for nobody is lost. One that is connected takes them from there only */
  int x = socket(AF_INET, SOCK_DGRAM, 0), y = socket(AF_INET, SOCK_DGRAM, 0), z = socket(AF_INET, SOCK_DGRAM, 0);
  a = nobody = at(0);
  bind(x, A(a));
  bind(y, A(nobody));
  nobody = at(port_of(y));
  close(y);
  P(sendto(z, "lost", 4, 0, A(nobody)));
  P(connect(x, A(nobody)));
  y = socket(AF_INET, SOCK_DGRAM, 0);
  bind(y, A(nobody));
  a = at(port_of(x));
  sendto(z, "other", 5, 0, A(a));
  sendto(y, "peer", 4, 0, A(a));
  P(recv(x, text, sizeof text, 0));
  printf("%.4s %d\n", text, recv(x, text, sizeof text, MSG_DONTWAIT) < 0 && errno == EAGAIN);
  return 0;
}

/* The end of a child is a signal for its parent, which ends other waits than the one for it */
static int child(void) {
  struct sigaction act = {.sa_handler = rings};
  int fds[2], status = 0;
  pid_t pid;
  pipe(fds);
  if (!(pid = fork())) _exit(3);
  waitpid(pid, &status, 0);
  printf("%d %d ", WEXITSTATUS(status), rang);
  sigaction(SIGCHLD, &act, NULL);
  if (!(pid = fork())) { usleep(2000); _exit(4); }
  struct pollfd f = {fds[0], POLLIN, 0};
  P(poll(&f, 1, -1) < 0 && errno == EINTR);
  printf("%d ", rang == SIGCHLD);
  P(waitpid(pid, &status, WNOHANG) == pid);
  rang = 0;
  if (!(pid = fork())) { usleep(2000); _exit(5); }
  P(waitpid(pid, &status, 0) == pid);
  printf("%d %d ", WEXITSTATUS(status), rang == SIGCHLD);
  /* Blocked, it waits; and what a child does is not its parent's */
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGCHLD);
  sigprocmask(SIG_BLOCK, &set, NULL);
  rang = 0;
  if (!(pid = fork())) { if (!fork()) _exit(6); wait(NULL); _exit(7); }
  P(waitpid(pid, &status, 0) == pid);
  printf("%d ", rang);
  sigprocmask(SIG_UNBLOCK, &set, NULL);
  printf("%d %d\n", rang == SIGCHLD, WEXITSTATUS(status));
  return 0;
}

/* What poll and select tell of ends whose other side goes away */
static int sees(int fd, int events, int ms) {
  fd_set r, w;
  struct timeval t = {ms / 1000, ms % 1000 * 1000};
  struct pollfd p = {fd, events, 0};
  FD_ZERO(&r);
  FD_ZERO(&w);
  FD_SET(fd, events & POLLIN ? &r : &w);
  int polled = poll(&p, 1, ms), selected = select(fd + 1, &r, &w, NULL, &t);
  return polled * 1000 + !!(p.revents & events) * 100 + selected * 10 + !!FD_ISSET(fd, events & POLLIN ? &r : &w);
}
static int gone(void) {
  int fds[2], other[2];
  struct sockaddr_in a = at(0);
  signal(SIGPIPE, SIG_IGN);
  /* The end for writing is watched for the reader's end, as event loops do */
  pipe(fds);
  P(sees(fds[1], POLLIN, 1));
  P(sees(fds[1], POLLOUT, 1));
  if (!fork()) { close(fds[1]); usleep(3000); _exit(0); }
  close(fds[0]);
  P(sees(fds[1], POLLIN, 60000));
  P(sees(fds[1], POLLOUT, 1));
  wait(NULL);
  pipe(fds);
  P(sees(fds[0], POLLIN, 1));
  close(fds[1]);
  printf("%d\n", sees(fds[0], POLLIN, 1));
  socketpair(AF_UNIX, SOCK_STREAM, 0, other);
  close(other[1]);
  P(sees(other[0], POLLIN, 1));
  P(sees(other[0], POLLOUT, 1));
  P(write(other[0], "x", 1) < 0 && errno == EPIPE);
  /* Over TCP the first write is lost, and the next one knows */
  int s = socket(AF_INET, SOCK_STREAM, 0), c = socket(AF_INET, SOCK_STREAM, 0);
  bind(s, A(a));
  listen(s, 1);
  a = at(port_of(s));
  connect(c, A(a));
  close(accept(s, NULL, NULL));
  P(write(c, "x", 1));
  usleep(10000);
  P(write(c, "x", 1) < 0);
  fd_set bad;
  struct timeval now = {0, 0};
  close(s);
  FD_ZERO(&bad);
  FD_SET(s, &bad);
  printf("%d\n", select(s + 1, &bad, NULL, NULL, &now) < 0 && errno == EBADF);
  return 0;
}

/* Pass both a pipe fd and a regular file fd over AF_UNIX via SCM_RIGHTS. */
static int rights(void) {
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) < 0) return 1;
  pid_t c = fork();
  if (c == 0) {
    close(sv[0]);
    char tag = 0;
    struct iovec iov = { .iov_base = &tag, .iov_len = 1 };
    char cbuf[CMSG_SPACE(2 * sizeof(int))];
    struct msghdr msg = { .msg_iov = &iov, .msg_iovlen = 1, .msg_control = cbuf, .msg_controllen = sizeof cbuf };
    if (recvmsg(sv[1], &msg, 0) != 1 || tag != 'R') _exit(2);
    struct cmsghdr *cm = CMSG_FIRSTHDR(&msg);
    if (!cm || cm->cmsg_level != SOL_SOCKET || cm->cmsg_type != SCM_RIGHTS) _exit(3);
    int fds[2];
    memcpy(fds, CMSG_DATA(cm), sizeof fds);
    char b1[32] = {0}, b2[32] = {0};
    ssize_t n1 = read(fds[0], b1, sizeof b1 - 1);
    ssize_t n2 = read(fds[1], b2, sizeof b2 - 1);
    printf("%.*s:%.*s\n", (int)n1, b1, (int)n2, b2);
    close(fds[0]); close(fds[1]); close(sv[1]);
    _exit(0);
  }
  close(sv[1]);
  int p[2];
  if (pipe(p) < 0) return 4;
  (void)write(p[1], "pipe", 4);
  close(p[1]);
  int f = open("/tmp/rights.txt", O_CREAT | O_RDWR | O_TRUNC, 0644);
  if (f < 0) return 5;
  (void)write(f, "file", 4);
  lseek(f, 0, SEEK_SET);
  char tag = 'R';
  struct iovec iov = { .iov_base = &tag, .iov_len = 1 };
  char cbuf[CMSG_SPACE(2 * sizeof(int))];
  memset(cbuf, 0, sizeof cbuf);
  struct msghdr msg = { .msg_iov = &iov, .msg_iovlen = 1, .msg_control = cbuf, .msg_controllen = sizeof cbuf };
  struct cmsghdr *cm = CMSG_FIRSTHDR(&msg);
  cm->cmsg_level = SOL_SOCKET;
  cm->cmsg_type = SCM_RIGHTS;
  cm->cmsg_len = CMSG_LEN(2 * sizeof(int));
  int out[2] = { p[0], f };
  memcpy(CMSG_DATA(cm), out, sizeof out);
  if (sendmsg(sv[0], &msg, 0) != 1) return 6;
  close(p[0]); close(f); close(sv[0]);
  int st = 0;
  waitpid(c, &st, 0);
  return WIFEXITED(st) ? WEXITSTATUS(st) : 7;
}

/* Sends `text` with `count` descriptors, to `at` if a datagram names its receiver. */
static ssize_t sends(int s, const char *text, const int *fds, size_t count, const struct sockaddr_un *at) {
  union { char bytes[CMSG_SPACE(4 * sizeof(int))]; struct cmsghdr align; } data = {0};
  struct iovec v = {(void *)text, strlen(text)};
  struct msghdr m = {.msg_iov = &v, .msg_iovlen = 1, .msg_name = (void *)at, .msg_namelen = at ? sizeof *at : 0};
  if (count) {
    m.msg_control = data.bytes, m.msg_controllen = CMSG_SPACE(count * sizeof(int));
    struct cmsghdr *c = CMSG_FIRSTHDR(&m);
    c->cmsg_level = SOL_SOCKET, c->cmsg_type = SCM_RIGHTS, c->cmsg_len = CMSG_LEN(count * sizeof(int));
    memcpy(CMSG_DATA(c), fds, count * sizeof(int));
  }
  return sendmsg(s, &m, 0);
}
/* Receives up to `most` bytes in two pieces, and prints them, how many descriptors came of those there is `room` for, and the flags. */
static int gets_(int s, size_t most, size_t room, int flags, int fds[4], struct sockaddr_un *at) {
  union { char bytes[CMSG_SPACE(4 * sizeof(int))]; struct cmsghdr align; } data = {0};
  char text[16] = "";
  size_t half = most / 2;
  struct iovec v[2] = {{text, half}, {text + half, most - half}};
  struct msghdr m = {.msg_iov = v, .msg_iovlen = 2, .msg_control = room ? data.bytes : NULL, .msg_controllen = room ? CMSG_LEN(room * sizeof(int)) : 0,
    .msg_name = at, .msg_namelen = at ? sizeof *at : 0};
  ssize_t n = recvmsg(s, &m, flags);
  struct cmsghdr *c = CMSG_FIRSTHDR(&m);
  int count = c ? (c->cmsg_len - CMSG_LEN(0)) / sizeof(int) : 0;
  if (count) memcpy(fds, CMSG_DATA(c), count * sizeof(int));
  printf("%zd '%.*s' %d%s%s\n", n, n > 0 ? (int)n : 0, text, count, m.msg_flags & MSG_CTRUNC ? " cut" : "", m.msg_flags & MSG_TRUNC ? " short" : "");
  return count;
}
/* A descriptor comes with the bytes that it was sent with */
static int passing(void) {
  int s[2], d[2], p[2], got[4], bound = socket(AF_UNIX, SOCK_DGRAM, 0);
  char text[8];
  struct sockaddr_un at = {.sun_family = AF_UNIX, .sun_path = "/tmp/passing"}, from;
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, s) || socketpair(AF_UNIX, SOCK_DGRAM, 0, d) || pipe(p)) return 1;
  sends(s[0], "ab", NULL, 0, NULL), sends(s[0], "cd", p, 1, NULL), sends(s[0], "ef", (int[]){p[1], p[1], p[1]}, 3, NULL);
  gets_(s[1], 1, 4, 0, got, NULL);
  gets_(s[1], 8, 4, MSG_CMSG_CLOEXEC, got, NULL);
  int r = got[0];
  printf("%d ", fcntl(r, F_GETFD) == FD_CLOEXEC);
  gets_(s[1], 8, 2, MSG_WAITALL, got, NULL);
  printf("%d ", fcntl(got[0], F_GETFD) == 0);
  write(got[1], "pipe", 4);
  close(p[0]), close(p[1]), close(got[0]), close(got[1]);
  /* All its writers are gone, also the one that there was no room for */
  P(read(r, text, sizeof text));
  P(read(r, text, sizeof text));
  close(r);
  printf("%.4s\n", text);
  /* A datagram has its own, which one read past it closes */
  pipe(p);
  bind(bound, A(at));
  sends(d[0], "one", p, 2, NULL), sends(d[0], "two", NULL, 0, NULL), sends(d[0], "three", p + 1, 1, NULL);
  close(p[1]);
  gets_(d[1], 2, 4, 0, got, NULL);
  close(got[0]), close(got[1]);
  gets_(d[1], 8, 4, 0, got, NULL);
  P(recv(d[1], text, sizeof text, 0));
  printf("%zd\n", read(p[0], text, sizeof text));
  sends(d[0], "to", p, 1, &at);
  int c = socket(AF_UNIX, SOCK_DGRAM, 0);
  printf("%zd ", sends(c, "named", p, 1, &at));
  gets_(bound, 8, 4, 0, got, &from);
  int tcp_ = socket(AF_INET, SOCK_DGRAM, 0);
  printf("%d ", sends(s[0], "x", (int[]){999}, 1, NULL) < 0 && errno == EBADF);
  printf("%d ", sends(tcp_, "x", p, 1, NULL) < 0);
  printf("%d\n", recvmsg(s[1], &(struct msghdr){.msg_iov = &(struct iovec){text, 1}, .msg_iovlen = 1}, MSG_DONTWAIT) < 0 && errno == EAGAIN);
  return 0;
}

/* A local socket bound to no name has one of its own; the families have Linux's numbers; addresses as text and names. */
static int empty(void) {
  int u = socket(AF_UNIX, SOCK_STREAM, 0), s = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_un a = {.sun_family = AF_UNIX, .sun_path = ""};
  int dom_u = 0, dom_i = 0;
  socklen_t len = sizeof dom_u;
  struct sockaddr_un is[2] = {0};
  socklen_t ln[2] = {sizeof *is, sizeof *is};
  int other = socket(AF_UNIX, SOCK_STREAM, 0);
  printf("%d %d ", bind(u, (struct sockaddr *)&a, sizeof a.sun_family), bind(other, (struct sockaddr *)&a, sizeof a.sun_family));
  getsockname(u, (struct sockaddr *)is, ln);
  getsockname(other, (struct sockaddr *)(is + 1), ln + 1);
  printf("%d %d %d ", ln[0] > sizeof a.sun_family + 1, is->sun_path[0], ln[0] == ln[1] && !memcmp(is, is + 1, ln[0]));
  close(other);
  getsockopt(u, SOL_SOCKET, SO_DOMAIN, &dom_u, &len);
  getsockopt(s, SOL_SOCKET, SO_DOMAIN, &dom_i, &len);
  printf("%d %d %d ", AF_UNIX == 1 && dom_u == 1, AF_INET == 2 && dom_i == 2, AF_INET6 == 10);
  unsigned char v4[4], v6[16];
  char txt[INET6_ADDRSTRLEN];
  printf("%d %d ", inet_pton(AF_INET, "127.0.0.1", v4) == 1 && inet_ntop(AF_INET, v4, txt, sizeof txt) && !strcmp(txt, "127.0.0.1"),
    inet_pton(AF_INET6, "2001:db8::1", v6) == 1 && inet_ntop(AF_INET6, v6, txt, sizeof txt) && !strcmp(txt, "2001:db8::1"));
  printf("%d\n", inet_pton(AF_INET6, "::ffff:1.2.3.4", v6) == 1 && inet_ntop(AF_INET6, v6, txt, sizeof txt) && !strcmp(txt, "::ffff:1.2.3.4"));
  static const char *const wide[] = {"::1.2.3.4", "::1", "::", "::2", "::1:0", "1::", "0:0:1::", "fe80::1:0:0:1"};
  for (size_t i = 0; i < sizeof wide / sizeof *wide; i++) printf("%s ", inet_pton(AF_INET6, wide[i], v6) == 1 ? inet_ntop(AF_INET6, v6, txt, sizeof txt) : "?");
  static const struct { const char *name; int family, flags; } asked[] = {{"LocalHost", AF_INET, 0}, {"::1", AF_UNSPEC, 0}, {"::1", AF_INET6, AI_NUMERICHOST},
    {"127.0.0.1", AF_UNSPEC, AI_NUMERICHOST}, {"localhost", AF_INET, AI_NUMERICHOST}};
  for (size_t i = 0; i < sizeof asked / sizeof *asked; i++) {
    struct addrinfo hints = {.ai_family = asked[i].family, .ai_flags = asked[i].flags, .ai_socktype = SOCK_STREAM}, *to = NULL;
    int rc = getaddrinfo(asked[i].name, "80", &hints, &to);
    if (rc) { printf("%s ", rc == EAI_NONAME ? "noname" : "other"); continue; }
    const struct sockaddr_in6 *six = (const void *)to->ai_addr;
    const struct sockaddr_in *four = (const void *)to->ai_addr;
    printf("%d:%s:%d ", to->ai_family, to->ai_family == AF_INET6 ? inet_ntop(AF_INET6, &six->sin6_addr, txt, sizeof txt) : inet_ntop(AF_INET, &four->sin_addr, txt, sizeof txt), ntohs(to->ai_family == AF_INET6 ? six->sin6_port : four->sin_port));
    freeaddrinfo(to);
  }
  printf("\n");
  close(u);
  close(s);
  return 0;
}

int main(int argc, char **argv) {
  static const struct { const char *name; int (*run)(void); } cases[] = {
    {"tcp", tcp}, {"unix", unix_}, {"pair", pair}, {"udp", udp}, {"waits", waits}, {"limits", limits}, {"names", names}, {"told", told}, {"child", child}, {"gone", gone}, {"rights", rights}, {"passing", passing}, {"empty", empty}};
  for (size_t i = 0; argc > 1 && i < sizeof cases / sizeof *cases; i++) if (!strcmp(argv[1], cases[i].name)) return cases[i].run();
  return 64;
}

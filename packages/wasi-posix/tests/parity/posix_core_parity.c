/* SPDX-License-Identifier: MIT */
/* Real compiled C parity test: pipe, stat, readdir, socketpair, errno values. */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void) {
  /* 1. pipe roundtrip */
  int p[2];
  if (pipe(p) != 0) return 1;
  const char *msg = "chronolog-pipe-ok";
  write(p[1], msg, strlen(msg));
  char buf[64] = {0};
  ssize_t n = read(p[0], buf, sizeof(buf) - 1);
  printf("pipe=%zd:%s\n", n, buf);
  close(p[0]);
  close(p[1]);

  /* 2. unix socketpair roundtrip */
  int sv[2];
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) return 2;
  const char *smsg = "unix-sock-ok";
  send(sv[0], smsg, strlen(smsg), 0);
  memset(buf, 0, sizeof(buf));
  n = recv(sv[1], buf, sizeof(buf) - 1, 0);
  printf("sockpair=%zd:%s\n", n, buf);
  close(sv[0]);
  close(sv[1]);

  /* 3. file create + stat + O_EXCL EEXIST + unlink + ENOENT */
  const char *path = "/tmp/posix_core_parity.txt";
  unlink(path);
  int fd = open(path, O_CREAT | O_EXCL | O_RDWR, 0644);
  write(fd, "hello123", 8);
  close(fd);
  struct stat st;
  int rc = stat(path, &st);
  printf("stat_rc=%d size=%lld reg=%d\n", rc, (long long)st.st_size, S_ISREG(st.st_mode) ? 1 : 0);
  int dup = open(path, O_CREAT | O_EXCL | O_RDWR, 0644);
  printf("excl_eexist=%d\n", (dup < 0 && errno == EEXIST) ? 1 : 0);
  unlink(path);
  rc = stat(path, &st);
  printf("after_unlink_enoent=%d\n", (rc < 0 && errno == ENOENT) ? 1 : 0);
  return 0;
}

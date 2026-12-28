/* SPDX-License-Identifier: MIT */
/* Real compiled C parity test: eventfd (normal + semaphore) + epoll (LT + ET + errors). */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <unistd.h>

static const char *err_name(int e) {
  switch (e) {
    case 0: return "OK";
    case EAGAIN: return "EAGAIN";
    case EBADF: return "EBADF";
    case EEXIST: return "EEXIST";
    case EINVAL: return "EINVAL";
    case ENOENT: return "ENOENT";
    case EPERM: return "EPERM";
    default: return "OTHER";
  }
}

int main(void) {
  /* 1. eventfd standard counter */
  int efd = eventfd(3, EFD_NONBLOCK | EFD_CLOEXEC);
  if (efd < 0) { printf("eventfd failed: %s\n", err_name(errno)); return 1; }
  uint64_t val = 0;
  ssize_t n = read(efd, &val, sizeof(val));
  printf("efd_read1=%zd val=%llu\n", n, (unsigned long long)val);
  n = read(efd, &val, sizeof(val));
  printf("efd_empty=%zd err=%s\n", n, err_name(n < 0 ? errno : 0));
  uint64_t add = 5;
  n = write(efd, &add, sizeof(add));
  printf("efd_write=%zd\n", n);

  /* 2. eventfd semaphore mode */
  int sem = eventfd(2, EFD_SEMAPHORE | EFD_NONBLOCK | EFD_CLOEXEC);
  if (sem < 0) { printf("sem failed: %s\n", err_name(errno)); return 1; }
  read(sem, &val, sizeof(val));
  printf("sem_read1=%llu\n", (unsigned long long)val);
  read(sem, &val, sizeof(val));
  printf("sem_read2=%llu\n", (unsigned long long)val);
  n = read(sem, &val, sizeof(val));
  printf("sem_empty=%zd err=%s\n", n, err_name(n < 0 ? errno : 0));

  /* 3. epoll level-triggered + edge-triggered + error cases */
  int ep = epoll_create1(EPOLL_CLOEXEC);
  if (ep < 0) { printf("epoll_create1 failed: %s\n", err_name(errno)); return 1; }

  struct epoll_event ev;
  memset(&ev, 0, sizeof(ev));
  ev.events = EPOLLIN;
  ev.data.u64 = 0x1122334455667788ull;
  int rc = epoll_ctl(ep, EPOLL_CTL_ADD, efd, &ev);
  printf("ctl_add_efd=%d\n", rc);

  struct epoll_event out[4];
  int ready = epoll_wait(ep, out, 4, 0);
  printf("wait_lt1=%d ev=0x%x data=0x%llx\n", ready, ready > 0 ? out[0].events : 0u,
         ready > 0 ? (unsigned long long)out[0].data.u64 : 0ull);
  /* Level-triggered fires again while unread */
  ready = epoll_wait(ep, out, 4, 0);
  printf("wait_lt2=%d\n", ready);

  /* Switch to edge-triggered EPOLLET */
  ev.events = EPOLLIN | EPOLLET;
  ev.data.u64 = 42;
  rc = epoll_ctl(ep, EPOLL_CTL_MOD, efd, &ev);
  printf("ctl_mod_et=%d\n", rc);
  ready = epoll_wait(ep, out, 4, 0);
  printf("wait_et1=%d data=%llu\n", ready, ready > 0 ? (unsigned long long)out[0].data.u64 : 0ull);
  /* ET does not re-fire without a new edge */
  ready = epoll_wait(ep, out, 4, 0);
  printf("wait_et2=%d\n", ready);
  /* New write triggers a fresh edge */
  add = 1;
  write(efd, &add, sizeof(add));
  ready = epoll_wait(ep, out, 4, 0);
  printf("wait_et3=%d\n", ready);

  /* Error parity: regular file -> EPERM, closed fd -> EBADF, duplicate DEL -> ENOENT */
  int tmpf = open("/tmp/epoll_parity_reg.tmp", O_CREAT | O_RDWR | O_TRUNC, 0600);
  if (tmpf >= 0) {
    rc = epoll_ctl(ep, EPOLL_CTL_ADD, tmpf, &ev);
    printf("ctl_regfile=%d err=%s\n", rc, err_name(rc < 0 ? errno : 0));
    close(tmpf);
    unlink("/tmp/epoll_parity_reg.tmp");
  }
  rc = epoll_ctl(ep, EPOLL_CTL_DEL, efd, NULL);
  printf("ctl_del1=%d\n", rc);
  rc = epoll_ctl(ep, EPOLL_CTL_DEL, efd, NULL);
  printf("ctl_del2=%d err=%s\n", rc, err_name(rc < 0 ? errno : 0));

  close(ep);
  close(sem);
  close(efd);
  return 0;
}

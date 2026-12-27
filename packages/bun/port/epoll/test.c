/* Prints what each step observes. The output of the build for Chronolog's kernel is compared with that on Linux; the lines
   that start with "differs:" are the documented differences. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <unistd.h>

static const char *err(long r) {
    static char text[32];
    if (r >= 0) return "ok";
    switch (errno) {
    case EAGAIN: return "EAGAIN";
    case EINVAL: return "EINVAL";
    case EBADF: return "EBADF";
    case EEXIST: return "EEXIST";
    case ENOENT: return "ENOENT";
    case EPERM: return "EPERM";
    }
    snprintf(text, sizeof text, "errno %d", errno);
    return text;
}

static void wait_for(const char *what, int ep, int ms) {
    struct epoll_event ev[8];
    int n = epoll_wait(ep, ev, 8, ms);
    printf("%s: %d", what, n);
    if (n < 0) printf(" %s", err(n));
    /* in the order of the data, which the order of the events is not fixed to */
    for (int want = 0; want < 16; want++)
        for (int i = 0; i < n; i++)
            if (ev[i].data.u32 == (uint32_t)want) printf(" [%d %#x]", want, ev[i].events);
    printf("\n");
}

static int add(int ep, int op, int fd, uint32_t events, int tag) {
    struct epoll_event e = {.events = events};
    e.data.u32 = tag;
    return epoll_ctl(ep, op, fd, &e);
}

static void *later(void *p) {
    usleep(50000);
    uint64_t one = 1;
    if (write(*(int *)p, &one, 8) != 8) printf("thread write failed\n");
    return NULL;
}

struct addition { int ep, fd; };
static void *add_later(void *p) {
    struct addition *a = p;
    usleep(50000);
    add(a->ep, EPOLL_CTL_ADD, a->fd, EPOLLIN, 9);
    return NULL;
}

int main(void) {
    char buf[16];
    uint64_t v;
    int p[2], q[2], s[2];
    int ep = epoll_create1(EPOLL_CLOEXEC);
    printf("create: %s\n", err(ep));
    if (pipe(p)) return 1;
    fcntl(p[0], F_SETFL, O_NONBLOCK);

    printf("level\n");
    printf("add: %s\n", err(add(ep, EPOLL_CTL_ADD, p[0], EPOLLIN, 1)));
    printf("add again: %s\n", err(add(ep, EPOLL_CTL_ADD, p[0], EPOLLIN, 1)));
    wait_for("empty", ep, 0);
    wait_for("empty 20 ms", ep, 20);
    write(p[1], "ab", 2);
    wait_for("data", ep, 0);
    wait_for("data unread", ep, 0);
    read(p[0], buf, 16);
    wait_for("data read", ep, 0);

    printf("edge\n");
    printf("mod: %s\n", err(add(ep, EPOLL_CTL_MOD, p[0], EPOLLIN | EPOLLET, 1)));
    write(p[1], "ab", 2);
    wait_for("data", ep, 0);
    wait_for("data unread", ep, 0);
    wait_for("data unread 20 ms", ep, 20);
    read(p[0], buf, 16);
    printf("read to the end: %s\n", err(read(p[0], buf, 16)));
    wait_for("drained", ep, 0);
    write(p[1], "c", 1);
    wait_for("new data", ep, 0);
    read(p[0], buf, 16);
    write(p[1], "d", 1); /* between the read and the next wait */
    wait_for("data that came right after the read", ep, 0);
    wait_for("unread", ep, 0);
    write(p[1], "e", 1);
    printf("differs: ");
    wait_for("more data on top of unread", ep, 0);
    printf("mod: %s\n", err(add(ep, EPOLL_CTL_MOD, p[0], EPOLLIN | EPOLLET, 1)));
    wait_for("after mod", ep, 0);
    read(p[0], buf, 16);

    printf("oneshot\n");
    add(ep, EPOLL_CTL_MOD, p[0], EPOLLIN | EPOLLONESHOT, 2);
    write(p[1], "x", 1);
    wait_for("data", ep, 0);
    wait_for("still unread", ep, 0);
    write(p[1], "y", 1);
    wait_for("more data", ep, 20);
    printf("mod: %s\n", err(add(ep, EPOLL_CTL_MOD, p[0], EPOLLIN | EPOLLONESHOT, 2)));
    wait_for("rearmed", ep, 0);
    wait_for("once", ep, 0);
    read(p[0], buf, 16);

    printf("errors\n");
    printf("del: %s\n", err(epoll_ctl(ep, EPOLL_CTL_DEL, p[0], NULL)));
    printf("del again: %s\n", err(epoll_ctl(ep, EPOLL_CTL_DEL, p[0], NULL)));
    printf("mod absent: %s\n", err(add(ep, EPOLL_CTL_MOD, p[0], EPOLLIN, 1)));
    int file = open("epoll-test-file", O_RDWR | O_CREAT, 0600);
    printf("add a regular file: %s\n", err(add(ep, EPOLL_CTL_ADD, file, EPOLLIN, 3)));
    close(file);
    unlink("epoll-test-file");
    printf("add a closed descriptor: %s\n", err(add(ep, EPOLL_CTL_ADD, file, EPOLLIN, 3)));

    printf("closed descriptor\n");
    add(ep, EPOLL_CTL_ADD, p[0], EPOLLIN, 1);
    write(p[1], "ab", 2);
    wait_for("before close", ep, 0);
    close(p[0]);
    wait_for("after close", ep, 0);
    if (pipe(q)) return 1;
    printf("number reused: %d\n", q[0] == p[0]);
    write(q[1], "z", 1);
    wait_for("the new pipe is not registered", ep, 0);
    printf("add the new one: %s\n", err(add(ep, EPOLL_CTL_ADD, q[0], EPOLLIN, 4)));
    wait_for("registered", ep, 0);
    read(q[0], buf, 16);
    close(q[1]);
    wait_for("writer closed", ep, 0);
    close(q[0]);
    close(p[1]);

    printf("sockets\n");
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, s)) return 1;
    add(ep, EPOLL_CTL_ADD, s[0], EPOLLIN | EPOLLOUT, 5);
    wait_for("writable", ep, 0);
    send(s[1], "hi", 2, 0);
    wait_for("readable and writable", ep, 0);
    add(ep, EPOLL_CTL_MOD, s[0], EPOLLIN | EPOLLOUT | EPOLLET, 5);
    wait_for("edge both", ep, 0);
    wait_for("edge quiet", ep, 0);
    close(s[1]);
    add(ep, EPOLL_CTL_MOD, s[0], EPOLLIN, 5);
    wait_for("peer closed", ep, 0);
    close(s[0]);

    printf("eventfd\n");
    int fd = eventfd(3, EFD_NONBLOCK | EFD_CLOEXEC);
    printf("create: %s\n", err(fd));
    printf("read: %s", err(read(fd, &v, 8)));
    printf(" %llu\n", (unsigned long long)v);
    printf("read empty: %s\n", err(read(fd, &v, 8)));
    printf("short read: %s\n", err(read(fd, &v, 4)));
    v = 5;
    printf("short write: %s\n", err(write(fd, &v, 4)));
    v = UINT64_MAX;
    printf("write of all ones: %s\n", err(write(fd, &v, 8)));
    v = UINT64_MAX - 1;
    printf("write to the maximum: %s\n", err(write(fd, &v, 8)));
    v = 1;
    printf("write past it: %s\n", err(write(fd, &v, 8)));
    v = 0;
    printf("write 0 at it: %s\n", err(write(fd, &v, 8)));
    add(ep, EPOLL_CTL_ADD, fd, EPOLLIN | EPOLLOUT, 6);
    wait_for("full", ep, 0);
    read(fd, &v, 8);
    printf("value: %llu\n", (unsigned long long)v);
    wait_for("emptied", ep, 0);
    epoll_ctl(ep, EPOLL_CTL_DEL, fd, NULL);

    add(ep, EPOLL_CTL_ADD, fd, EPOLLIN | EPOLLET, 7);
    v = 1;
    write(fd, &v, 8);
    wait_for("edge: written", ep, 0);
    wait_for("edge: not read", ep, 0);
    write(fd, &v, 8);
    wait_for("edge: written again", ep, 0);
    pthread_t t;
    pthread_create(&t, NULL, later, &fd);
    wait_for("edge: written by a thread during the wait", ep, 2000);
    pthread_join(t, NULL);
    printf("count: %s", err(read(fd, &v, 8)));
    printf(" %llu\n", (unsigned long long)v);
    close(fd);
    wait_for("eventfd closed", ep, 0);

    int sem = eventfd(2, EFD_SEMAPHORE | EFD_NONBLOCK);
    for (int i = 0; i < 3; i++) {
        v = 0;
        long r = read(sem, &v, 8);
        printf("semaphore read: %s %llu\n", err(r), (unsigned long long)v);
    }

    int blocking = eventfd(0, 0);
    pthread_create(&t, NULL, later, &blocking);
    printf("blocking read: %s", err(read(blocking, &v, 8)));
    printf(" %llu\n", (unsigned long long)v);
    pthread_join(t, NULL);

    printf("change during a wait\n");
    if (pipe(p)) return 1;
    write(p[1], "q", 1);
    struct addition a = {ep, p[0]};
    pthread_create(&t, NULL, add_later, &a);
    wait_for("added by a thread", ep, 2000);
    pthread_join(t, NULL);

    printf("close the set: %s\n", err(close(ep)));
    printf("wait on it: %s\n", err(epoll_wait(ep, (struct epoll_event[1]){{0}}, 1, 0)));
    return 0;
}

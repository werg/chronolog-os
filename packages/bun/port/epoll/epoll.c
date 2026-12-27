/*
 * epoll and eventfd for Chronolog OS, whose kernel has poll() and neither of them. They are part of the program: link with
 *   -Wl,--wrap=close,--wrap=dup2,--wrap=read,--wrap=write,--wrap=readv,--wrap=writev,--wrap=recv,--wrap=recvfrom,
 *   --wrap=recvmsg,--wrap=send,--wrap=sendto,--wrap=sendmsg,--wrap=accept,--wrap=accept4
 *
 * Where they differ from Linux:
 * - A registration goes when its descriptor number is closed (or overwritten by dup2). Linux keeps it while a duplicate
 *   of the descriptor is open.
 * - EPOLLET is exact for an eventfd of this file. For anything else, an event that was reported is reported again only
 *   after the program has read or written the descriptor, the state was seen not ready, or EPOLL_CTL_MOD. So bytes that
 *   arrive while earlier ones are left unread raise no event, and after a read that leaves bytes there is one more event.
 * - EPOLLRDHUP is raised with EPOLLHUP only. EPOLLEXCLUSIVE has no effect.
 * - The sets and counters are memory of one process: a child does not have them, and an epoll descriptor cannot be
 *   duplicated or put into another epoll set.
 * - A signal mask given to epoll_pwait is applied around the wait, not atomically with it.
 */
#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <unistd.h>

int __real_close(int);
int __real_dup2(int, int);
ssize_t __real_read(int, void *, size_t);
ssize_t __real_write(int, const void *, size_t);
ssize_t __real_readv(int, const struct iovec *, int);
ssize_t __real_writev(int, const struct iovec *, int);
ssize_t __real_recv(int, void *, size_t, int);
ssize_t __real_recvfrom(int, void *, size_t, int, struct sockaddr *, socklen_t *);
ssize_t __real_recvmsg(int, struct msghdr *, int);
ssize_t __real_send(int, const void *, size_t, int);
ssize_t __real_sendto(int, const void *, size_t, int, const struct sockaddr *, socklen_t);
ssize_t __real_sendmsg(int, const struct msghdr *, int);
int __real_accept(int, struct sockaddr *, socklen_t *);
int __real_accept4(int, struct sockaddr *, socklen_t *, int);

#define READ_BITS (EPOLLIN | EPOLLRDNORM | EPOLLPRI | EPOLLRDHUP)
#define WRITE_BITS (EPOLLOUT | EPOLLWRNORM)

struct entry {
    int fd;
    uint32_t events;
    epoll_data_t data;
    uint32_t reported; /* EPOLLET: bits that wait for the program to act */
    uint64_t seen;     /* EPOLLET on an eventfd: the number of writes at the last report */
    int disabled;      /* EPOLLONESHOT after its event */
};

struct epoll {
    int fd;       /* what the program holds: the read end of the wake pipe */
    int wake;     /* its write end */
    struct entry *entries;
    size_t length, capacity, next;
    int waiters;
    struct epoll *link;
};

struct counter {
    int fd;    /* what the program holds: the read end of a pipe with one byte in it while the count is not 0 */
    int feed;  /* its write end */
    int semaphore;
    uint64_t count, writes;
    struct counter *link;
};

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t drained = PTHREAD_COND_INITIALIZER; /* an eventfd was read: a blocked write may fit */
static struct epoll *epolls;
static struct counter *counters;

static struct epoll *find_epoll(int fd) {
    struct epoll *e = epolls;
    while (e && e->fd != fd) e = e->link;
    return e;
}

static struct counter *find_counter(int fd) {
    struct counter *c = counters;
    while (c && c->fd != fd) c = c->link;
    return c;
}

static struct entry *find_entry(struct epoll *e, int fd) {
    for (size_t i = 0; i < e->length; i++)
        if (e->entries[i].fd == fd) return &e->entries[i];
    return NULL;
}

/* A wait in progress has to see the change. */
static void wake(struct epoll *e) {
    if (e->waiters) {
        char byte = 0;
        (void)__real_write(e->wake, &byte, 1); /* full is as good: it is already readable */
    }
}

static int hidden_pipe(int fds[2], int cloexec) {
    if (pipe(fds)) return -1;
    for (int i = 0; i < 2; i++) {
        fcntl(fds[i], F_SETFL, fcntl(fds[i], F_GETFL) | O_NONBLOCK);
        if (cloexec) fcntl(fds[i], F_SETFD, FD_CLOEXEC);
    }
    return 0;
}

int epoll_create1(int flags) {
    if (flags & ~EPOLL_CLOEXEC) return errno = EINVAL, -1;
    struct epoll *e = calloc(1, sizeof *e);
    int fds[2];
    if (!e) return errno = ENOMEM, -1;
    if (hidden_pipe(fds, flags & EPOLL_CLOEXEC)) return free(e), -1;
    e->fd = fds[0];
    e->wake = fds[1];
    pthread_mutex_lock(&lock);
    e->link = epolls;
    epolls = e;
    pthread_mutex_unlock(&lock);
    return e->fd;
}

int epoll_create(int size) {
    if (size <= 0) return errno = EINVAL, -1;
    return epoll_create1(0);
}

int epoll_ctl(int epfd, int op, int fd, struct epoll_event *event) {
    struct stat st;
    if (fstat(fd, &st)) return -1;
    pthread_mutex_lock(&lock);
    struct epoll *e = find_epoll(epfd);
    int error = 0;
    if (!e) {
        error = fcntl(epfd, F_GETFD) < 0 ? EBADF : EINVAL;
    } else if (S_ISREG(st.st_mode) || S_ISDIR(st.st_mode)) {
        error = EPERM;
    } else if (fd == epfd || find_epoll(fd)) {
        error = EINVAL;
    } else if (op != EPOLL_CTL_DEL && !event) {
        error = EFAULT;
    } else {
        struct entry *it = find_entry(e, fd);
        if (op == EPOLL_CTL_ADD) {
            if (it) error = EEXIST;
            else if (e->length == e->capacity) {
                size_t capacity = e->capacity ? 2 * e->capacity : 8;
                struct entry *grown = realloc(e->entries, capacity * sizeof *grown);
                if (!grown) error = ENOMEM;
                else e->entries = grown, e->capacity = capacity;
            }
            if (!error) e->entries[e->length++] = (struct entry){.fd = fd, .events = event->events, .data = event->data};
        } else if (op == EPOLL_CTL_MOD) {
            if (!it) error = ENOENT;
            else *it = (struct entry){.fd = fd, .events = event->events, .data = event->data};
        } else if (op == EPOLL_CTL_DEL) {
            if (!it) error = ENOENT;
            else *it = e->entries[--e->length];
        } else {
            error = EINVAL;
        }
        if (!error) wake(e);
    }
    pthread_mutex_unlock(&lock);
    return error ? (errno = error, -1) : 0;
}

static int64_t now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

int epoll_wait(int epfd, struct epoll_event *events, int maxevents, int timeout) {
    if (maxevents <= 0) return errno = EINVAL, -1;
    int64_t deadline = timeout < 0 ? 0 : now_ms() + timeout;
    struct pollfd small[16], *fds = small;
    size_t room = 16;
    int result;
    pthread_mutex_lock(&lock);
    for (;;) {
        struct epoll *e = find_epoll(epfd);
        if (!e) {
            errno = fcntl(epfd, F_GETFD) < 0 ? EBADF : EINVAL;
            result = -1;
            break;
        }
        if (e->length + 1 > room) {
            struct pollfd *grown = malloc((e->length + 9) * sizeof *grown);
            if (!grown) {
                errno = ENOMEM, result = -1;
                break;
            }
            if (fds != small) free(fds);
            fds = grown, room = e->length + 9;
        }
        fds[0] = (struct pollfd){.fd = e->fd, .events = POLLIN};
        size_t n = 1;
        int ready_already = 0;
        for (size_t i = 0; i < e->length; i++) {
            struct entry *it = &e->entries[i];
            if (it->disabled) continue;
            struct counter *c = find_counter(it->fd);
            short wanted = 0;
            if (c) {
                /* an eventfd is writable unless its count is at the maximum, and the count is here */
                if ((it->events & WRITE_BITS) && c->count < UINT64_MAX - 1 && !(it->reported & WRITE_BITS)) ready_already = 1;
                if ((it->events & READ_BITS) && !((it->events & EPOLLET) && it->seen == c->writes && (it->reported & READ_BITS)))
                    wanted = POLLIN;
            } else {
                if ((it->events & READ_BITS) && !(it->reported & READ_BITS)) wanted |= POLLIN;
                if ((it->events & WRITE_BITS) && !(it->reported & WRITE_BITS)) wanted |= POLLOUT;
                /* seen not ready again: armed again */
                if (it->reported) {
                    struct pollfd p = {.fd = it->fd, .events = POLLIN | POLLOUT};
                    if (poll(&p, 1, 0) >= 0) {
                        if (!(p.revents & POLLIN)) it->reported &= ~READ_BITS;
                        if (!(p.revents & POLLOUT)) it->reported &= ~WRITE_BITS;
                        if (it->events & READ_BITS && !(it->reported & READ_BITS)) wanted |= POLLIN;
                        if (it->events & WRITE_BITS && !(it->reported & WRITE_BITS)) wanted |= POLLOUT;
                    }
                    /* a hang-up or an error that was reported does not end the wait again */
                    if (!wanted && (it->reported & (EPOLLHUP | EPOLLERR))) continue;
                }
            }
            fds[n++] = (struct pollfd){.fd = it->fd, .events = wanted};
        }
        int left = -1;
        if (timeout >= 0) {
            int64_t ms = deadline - now_ms();
            left = ms > 0 ? (int)ms : 0;
        }
        e->waiters++;
        pthread_mutex_unlock(&lock);
        int r = poll(fds, n, ready_already ? 0 : left);
        int error = errno;
        pthread_mutex_lock(&lock);
        e = find_epoll(epfd);
        if (!e) {
            errno = EBADF, result = -1;
            break;
        }
        e->waiters--;
        if (r < 0) {
            errno = error, result = -1;
            break;
        }
        if (fds[0].revents & POLLIN) {
            char bytes[64];
            while (__real_read(e->fd, bytes, sizeof bytes) > 0) {}
        }
        int count = 0;
        /* from where the last wait stopped, so that no descriptor starves when there are more than maxevents */
        size_t length = e->length, start = length ? e->next % length : 0;
        for (size_t k = 0; k < length && count < maxevents; k++) {
            size_t i = (start + k) % length;
            struct entry *it = &e->entries[i];
            if (it->disabled) continue;
            short revents = 0;
            for (size_t j = 1; j < n; j++)
                if (fds[j].fd == it->fd) revents = fds[j].revents;
            struct counter *c = find_counter(it->fd);
            uint32_t ready = 0;
            if (revents & POLLNVAL) continue;
            if (revents & POLLIN) ready |= it->events & (EPOLLIN | EPOLLRDNORM);
            if (revents & POLLOUT) ready |= it->events & WRITE_BITS;
            if (revents & POLLERR) ready |= EPOLLERR;
            if (revents & POLLHUP) ready |= EPOLLHUP | (it->events & EPOLLRDHUP);
            if (c && (it->events & WRITE_BITS) && c->count < UINT64_MAX - 1 && !(it->reported & WRITE_BITS))
                ready |= it->events & WRITE_BITS;
            if (!ready) continue;
            /* a new write to an eventfd in edge mode reports the writable state with it, as Linux does */
            if (c && (it->events & EPOLLET) && (ready & READ_BITS) && c->count < UINT64_MAX - 1) ready |= it->events & WRITE_BITS;
            events[count].events = ready;
            events[count].data = it->data;
            count++;
            if (it->events & EPOLLET) {
                it->reported |= ready;
                if (c) it->seen = c->writes;
            }
            if (it->events & EPOLLONESHOT) it->disabled = 1;
            e->next = i + 1;
        }
        if (count || (timeout >= 0 && now_ms() >= deadline)) {
            result = count;
            break;
        }
    }
    pthread_mutex_unlock(&lock);
    if (fds != small) free(fds);
    return result;
}

int epoll_pwait(int epfd, struct epoll_event *events, int maxevents, int timeout, const sigset_t *mask) {
    sigset_t before;
    if (mask && (errno = pthread_sigmask(SIG_SETMASK, mask, &before))) return -1;
    int result = epoll_wait(epfd, events, maxevents, timeout);
    if (mask) {
        int error = errno;
        pthread_sigmask(SIG_SETMASK, &before, NULL);
        errno = error;
    }
    return result;
}

int eventfd(unsigned int initval, int flags) {
    if (flags & ~(EFD_SEMAPHORE | EFD_CLOEXEC | EFD_NONBLOCK)) return errno = EINVAL, -1;
    struct counter *c = calloc(1, sizeof *c);
    int fds[2];
    if (!c) return errno = ENOMEM, -1;
    if (hidden_pipe(fds, flags & EFD_CLOEXEC)) return free(c), -1;
    /* the program's end has the mode that it asked for */
    if (!(flags & EFD_NONBLOCK)) fcntl(fds[0], F_SETFL, fcntl(fds[0], F_GETFL) & ~O_NONBLOCK);
    c->fd = fds[0];
    c->feed = fds[1];
    c->semaphore = flags & EFD_SEMAPHORE;
    c->count = initval;
    c->writes = initval != 0;
    if (initval && __real_write(c->feed, "", 1) != 1) return __real_close(fds[0]), __real_close(fds[1]), free(c), -1;
    pthread_mutex_lock(&lock);
    c->link = counters;
    counters = c;
    pthread_mutex_unlock(&lock);
    return c->fd;
}

/* Both return with the lock released. */
static ssize_t counter_read(struct counter *c, void *buffer, size_t size) {
    int fd = c->fd;
    if (size < 8) return pthread_mutex_unlock(&lock), errno = EINVAL, -1;
    while (!c->count) {
        pthread_mutex_unlock(&lock);
        if (fcntl(fd, F_GETFL) & O_NONBLOCK) return errno = EAGAIN, -1;
        struct pollfd p = {.fd = fd, .events = POLLIN};
        if (poll(&p, 1, -1) < 0) return -1;
        pthread_mutex_lock(&lock);
        if (!(c = find_counter(fd))) return pthread_mutex_unlock(&lock), errno = EBADF, -1;
    }
    uint64_t value = c->semaphore ? 1 : c->count;
    c->count -= value;
    if (!c->count) {
        char byte;
        (void)__real_read(fd, &byte, 1);
    }
    pthread_cond_broadcast(&drained);
    for (struct epoll *e = epolls; e; e = e->link)
        if (find_entry(e, fd)) wake(e);
    pthread_mutex_unlock(&lock);
    memcpy(buffer, &value, 8);
    return 8;
}

static ssize_t counter_write(struct counter *c, const void *buffer, size_t size) {
    int fd = c->fd;
    uint64_t value;
    if (size < 8) return pthread_mutex_unlock(&lock), errno = EINVAL, -1;
    memcpy(&value, buffer, 8);
    if (value == UINT64_MAX) return pthread_mutex_unlock(&lock), errno = EINVAL, -1;
    while (value > UINT64_MAX - 1 - c->count) {
        if (fcntl(fd, F_GETFL) & O_NONBLOCK) return pthread_mutex_unlock(&lock), errno = EAGAIN, -1;
        pthread_cond_wait(&drained, &lock);
        if (!(c = find_counter(fd))) return pthread_mutex_unlock(&lock), errno = EBADF, -1;
    }
    if (!c->count && value) (void)__real_write(c->feed, "", 1);
    c->count += value;
    c->writes++;
    /* an edge: a wait that left this descriptor out, because it was reported, takes it in again */
    for (struct epoll *e = epolls; e; e = e->link)
        if (find_entry(e, fd)) wake(e);
    pthread_mutex_unlock(&lock);
    return 8;
}

int eventfd_read(int fd, eventfd_t *value) { return read(fd, value, 8) == 8 ? 0 : -1; }
int eventfd_write(int fd, eventfd_t value) { return write(fd, &value, 8) == 8 ? 0 : -1; }

/* The program acted on a descriptor: an edge that was reported there may be reported again. */
static void acted(int fd, uint32_t bits) {
    int error = errno;
    pthread_mutex_lock(&lock);
    for (struct epoll *e = epolls; e; e = e->link) {
        struct entry *it = find_entry(e, fd);
        if (it && (it->reported & bits)) {
            it->reported &= ~bits;
            wake(e);
        }
    }
    pthread_mutex_unlock(&lock);
    errno = error;
}

static void forget(int fd) {
    int hidden = -1;
    pthread_mutex_lock(&lock);
    for (struct epoll **at = &epolls; *at;) {
        struct epoll *e = *at;
        if (e->fd == fd) {
            *at = e->link;
            wake(e);
            hidden = e->wake;
            free(e->entries);
            free(e);
            continue;
        }
        struct entry *it = find_entry(e, fd);
        if (it) {
            *it = e->entries[--e->length];
            wake(e);
        }
        at = &e->link;
    }
    for (struct counter **at = &counters; *at; at = &(*at)->link)
        if ((*at)->fd == fd) {
            struct counter *c = *at;
            *at = c->link;
            hidden = c->feed;
            free(c);
            pthread_cond_broadcast(&drained);
            break;
        }
    pthread_mutex_unlock(&lock);
    if (hidden >= 0) __real_close(hidden);
}

int __wrap_close(int fd) {
    forget(fd);
    return __real_close(fd);
}

int __wrap_dup2(int from, int to) {
    if (from != to && fcntl(from, F_GETFD) >= 0) forget(to);
    return __real_dup2(from, to);
}

ssize_t __wrap_read(int fd, void *buffer, size_t size) {
    pthread_mutex_lock(&lock);
    struct counter *c = find_counter(fd);
    if (c) return counter_read(c, buffer, size);
    pthread_mutex_unlock(&lock);
    ssize_t r = __real_read(fd, buffer, size);
    acted(fd, READ_BITS);
    return r;
}

ssize_t __wrap_write(int fd, const void *buffer, size_t size) {
    pthread_mutex_lock(&lock);
    struct counter *c = find_counter(fd);
    if (c) return counter_write(c, buffer, size);
    pthread_mutex_unlock(&lock);
    ssize_t r = __real_write(fd, buffer, size);
    acted(fd, WRITE_BITS);
    return r;
}

#define ACT(type, name, bits, args, names) \
    type __wrap_##name args {              \
        type r = __real_##name names;      \
        acted(fd, bits);                   \
        return r;                          \
    }
ACT(ssize_t, readv, READ_BITS, (int fd, const struct iovec *v, int n), (fd, v, n))
ACT(ssize_t, writev, WRITE_BITS, (int fd, const struct iovec *v, int n), (fd, v, n))
ACT(ssize_t, recv, READ_BITS, (int fd, void *b, size_t n, int f), (fd, b, n, f))
ACT(ssize_t, recvfrom, READ_BITS, (int fd, void *b, size_t n, int f, struct sockaddr *a, socklen_t *l), (fd, b, n, f, a, l))
ACT(ssize_t, recvmsg, READ_BITS, (int fd, struct msghdr *m, int f), (fd, m, f))
ACT(ssize_t, send, WRITE_BITS, (int fd, const void *b, size_t n, int f), (fd, b, n, f))
ACT(ssize_t, sendto, WRITE_BITS, (int fd, const void *b, size_t n, int f, const struct sockaddr *a, socklen_t l), (fd, b, n, f, a, l))
ACT(ssize_t, sendmsg, WRITE_BITS, (int fd, const struct msghdr *m, int f), (fd, m, f))
ACT(int, accept, READ_BITS, (int fd, struct sockaddr *a, socklen_t *l), (fd, a, l))
ACT(int, accept4, READ_BITS, (int fd, struct sockaddr *a, socklen_t *l, int f), (fd, a, l, f))

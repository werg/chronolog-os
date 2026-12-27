// posix_spawn_bun, Bun's one call to start a process (jsc/bindings/bun-spawn.cpp, which is for Linux, macOS and FreeBSD),
// over the C library's posix_spawn, and over fork for a child with a terminal. Answers 0 or an errno, as Bun expects.
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <unistd.h>

// The request that Rust builds (bun_core::spawn_ffi), laid out as bun-spawn.cpp declares it
enum { ActionNone, ActionClose, ActionDup2, ActionOpen };
struct action {
    uint8_t type;
    const char *path;
    int fds[2];
    int flags;
    int mode;
};
struct request {
    const char *chdir;
    bool detached;
    bool new_process_group;
    struct { const struct action *ptr; size_t len; } actions;
    int pty_slave_fd;
    int linux_pdeathsig;
    uint32_t uid;
    uint32_t gid;
    bool set_uid;
    bool set_gid;
    int cgroup_fd;
};
struct pending_fork {
    const int *fds;
    size_t fd_count;
    _Atomic bool has_closed_fds;
};

static int actions_of(posix_spawn_file_actions_t *to, const struct request *request, const struct pending_fork *pending)
{
    int error = 0;
    // descriptors that no child may hold
    for (size_t i = 0; !error && pending && i < pending->fd_count; i++)
        error = posix_spawn_file_actions_addclose(to, pending->fds[i]);
    // the child goes to its directory before it opens anything
    if (!error && request->chdir) error = posix_spawn_file_actions_addchdir_np(to, request->chdir);
    for (size_t i = 0; !error && i < request->actions.len; i++) {
        const struct action *action = &request->actions.ptr[i];
        switch (action->type) {
        case ActionNone: break;
        case ActionClose: error = posix_spawn_file_actions_addclose(to, action->fds[0]); break;
        // dup2 of a descriptor onto itself keeps it in the child also when it is close-on-exec, which is what Bun means
        case ActionDup2: error = posix_spawn_file_actions_adddup2(to, action->fds[0], action->fds[1]); break;
        case ActionOpen:
            error = posix_spawn_file_actions_addopen(to, action->fds[0], action->path, action->flags, (mode_t)action->mode);
            break;
        default: error = EINVAL;
        }
    }
    return error;
}

// In the child of a fork: only what a signal handler may call
static void child_of_fork(const char *path, const struct request *request, const struct pending_fork *pending,
    char *const argv[], char *const envp[], const sigset_t *mask)
{
    for (size_t i = 0; pending && i < pending->fd_count; i++) close(pending->fds[i]);
    struct sigaction standard = { .sa_handler = SIG_DFL };
    for (int sig = 1; sig < NSIG; sig++)
        if (sig != SIGKILL && sig != SIGSTOP) sigaction(sig, &standard, NULL);
    sigprocmask(SIG_SETMASK, mask, NULL);
    // A session of its own, with this terminal: what posix_spawn cannot do (an open there is the parent's)
    if (setsid() < 0 || ioctl(request->pty_slave_fd, TIOCSCTTY, 0) < 0) return;
    if (request->chdir && chdir(request->chdir)) return;
    for (size_t i = 0; i < request->actions.len; i++) {
        const struct action *action = &request->actions.ptr[i];
        int from = action->fds[0], to = action->fds[1], opened;
        switch (action->type) {
        case ActionNone: break;
        case ActionClose: close(from); break;
        case ActionDup2:
            if (from == to ? fcntl(from, F_SETFD, 0) < 0 : dup2(from, to) < 0) return;
            break;
        case ActionOpen:
            if ((opened = open(action->path, action->flags, (mode_t)action->mode)) < 0) return;
            if (opened != from) {
                if (dup2(opened, from) < 0) return;
                close(opened);
            }
            break;
        default: errno = EINVAL; return;
        }
    }
    execve(path, argv, envp);
}

// The errno of the child's last step comes through a pipe that a successful exec closes
static int spawn_on_terminal(pid_t *pid, const char *path, const struct request *request, const struct pending_fork *pending,
    char *const argv[], char *const envp[])
{
    int report[2];
    if (pipe2(report, O_CLOEXEC)) return errno;
    // above what the actions name, which would replace it
    int above = 3;
    for (size_t i = 0; i < request->actions.len; i++) {
        const struct action *action = &request->actions.ptr[i];
        int target = action->type == ActionDup2 ? action->fds[1] : action->fds[0];
        if (target >= above) above = target + 1;
    }
    int moved = fcntl(report[1], F_DUPFD_CLOEXEC, above);
    if (moved < 0) {
        int error = errno;
        close(report[0]);
        close(report[1]);
        return error;
    }
    close(report[1]);
    report[1] = moved;

    sigset_t all, mask;
    sigfillset(&all);
    pthread_sigmask(SIG_SETMASK, &all, &mask); // no handler of ours runs in the child
    pid_t child = fork();
    if (!child) {
        close(report[0]);
        child_of_fork(path, request, pending, argv, envp, &mask);
        int error = errno ? errno : EIO;
        write(report[1], &error, sizeof error);
        _exit(127);
    }
    int error = child < 0 ? errno : 0;
    pthread_sigmask(SIG_SETMASK, &mask, NULL);
    close(report[1]);
    if (!error) {
        int failed = 0;
        ssize_t got;
        do got = read(report[0], &failed, sizeof failed);
        while (got < 0 && errno == EINTR);
        if (got == sizeof failed) {
            error = failed;
            while (waitpid(child, NULL, 0) < 0 && errno == EINTR) { }
        }
    }
    close(report[0]);
    if (!error) *pid = child;
    return error;
}

ssize_t posix_spawn_bun(int *pid, const char *path, const struct request *request, const struct pending_fork *pending,
    char *const argv[], char *const envp[])
{
    // What posix_spawn cannot do is refused, not left out
    if (request->linux_pdeathsig || request->cgroup_fd >= 0) return ENOTSUP;
    if (request->set_uid || request->set_gid) return EPERM;
    if (request->pty_slave_fd >= 0) return spawn_on_terminal(pid, path, request, pending, argv, envp);

    posix_spawn_file_actions_t actions;
    posix_spawnattr_t attributes;
    int error = posix_spawn_file_actions_init(&actions);
    if (error) return error;
    if ((error = posix_spawnattr_init(&attributes))) {
        posix_spawn_file_actions_destroy(&actions);
        return error;
    }
    // As bun-spawn.cpp: every signal is the default one in the child, and the mask is the caller's
    sigset_t all, mask;
    sigfillset(&all);
    short flags = POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK;
    if (request->detached) flags |= POSIX_SPAWN_SETSID;
    else if (request->new_process_group) flags |= POSIX_SPAWN_SETPGROUP; // group 0: its own
    error = pthread_sigmask(SIG_SETMASK, NULL, &mask);
    if (!error) error = posix_spawnattr_setsigdefault(&attributes, &all);
    if (!error) error = posix_spawnattr_setsigmask(&attributes, &mask);
    if (!error) error = posix_spawnattr_setflags(&attributes, flags);
    if (!error) error = actions_of(&actions, request, pending);
    if (!error) {
        pid_t child = 0;
        error = posix_spawn(&child, path, &actions, &attributes, argv, envp);
        if (!error) *pid = child;
    }
    posix_spawnattr_destroy(&attributes);
    posix_spawn_file_actions_destroy(&actions);
    return error;
}

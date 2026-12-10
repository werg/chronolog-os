/* SPDX-License-Identifier: MIT
 * Linux wasm32: private callback clone, failed exec, then replacement by the
 * same /init module. The only host service is the real Linux syscall export.
 */
__attribute__((import_module("linux"), import_name("syscall")))
extern long linux_syscall(long nr, long a, long b, long c, long d, long e, long f);

enum {
    SYS_FCNTL = 25, SYS_OPENAT = 56, SYS_CLOSE = 57, SYS_READ = 63,
    SYS_EXIT = 93, SYS_REBOOT = 142, SYS_GETPID = 172, SYS_GETPPID = 173,
    SYS_CLONE = 220, SYS_EXECVE = 221, SYS_WASM_GET_ARGS = 245, SYS_WAIT4 = 260,
};
enum {
    AT_FDCWD = -100, SIGCHLD = 17, F_DUPFD = 0, F_GETFD = 1, F_DUPFD_CLOEXEC = 1030,
    KEEP = 64, DROP = 65, ENOENT = 2, EBADF = 9, EINVAL = 22, STATUS = 42,
    WORK = 16384,
};
enum { PARENT, BEFORE, FAILED, AFTER, PID, CHILD_STATUS, DONE, WORDS };
static volatile unsigned long state[WORDS];
static volatile unsigned long cookie = 17;

__attribute__((export_name("probe_state_address")))
unsigned long probe_state_address(void) { return (unsigned long)state; }

static long call(long nr, long a, long b, long c) {
    return linux_syscall(nr, a, b, c, 0, 0, 0);
}

static void check(int ok) {
    if (!ok) __builtin_trap();
}

static void byte(long fd, unsigned char expected) {
    unsigned char value = 0xff;
    check(call(SYS_READ, fd, (long)&value, 1) == 1 && value == expected);
}

static int same(const char *a, const char *b) {
    while (*a && *a == *b) { ++a; ++b; }
    return *a == *b;
}

static char *decimal(long n, char buf[12]) {
    char *p = buf + 11;
    *p = 0;
    do { *--p = (char)('0' + n % 10); n /= 10; } while (n > 0);
    return p;
}

static void child(long arg) {
    long pid = call(SYS_GETPID, 0, 0, 0);
    check(arg == 42 && pid > 1 && state[PARENT] == 1 && cookie == 23);
    state[PID] = (unsigned long)pid;
    cookie = 99;
    byte(DROP, 'a');
    char digits[12];
    const char *argv[] = { "/init", decimal(pid, digits), 0 };
    const char *envp[] = { "CHRONOLOG=exec", 0 };
    check(call(SYS_EXECVE, (long)"/missing", (long)argv, (long)envp) == -ENOENT);
    check(cookie == 99 && call(SYS_FCNTL, DROP, F_GETFD, 0) == 1);
    state[FAILED] = 1;
    for (unsigned long i = 0; i < WORK; ++i) state[BEFORE]++;
    call(SYS_EXECVE, (long)"/init", (long)argv, (long)envp);
    __builtin_trap(); /* Successful exec cannot return to the old callback. */
}

static void replaced(long pid) {
    /* arch/wasm/kernel/binfmt_wasm.c: the relocated argument block is
     * delivered once through wasm_get_args, not a WASI host argv shim. */
    struct {
        int len, envc, argc;
        char **argv, **envp;
        char data[1024];
    } args;
    char digits[12];
    check(call(SYS_GETPPID, 0, 0, 0) == 1 && cookie == 17);
    for (int i = 0; i < WORDS; ++i) check(state[i] == 0);
    check(call(SYS_WASM_GET_ARGS, (long)&args, sizeof args, 0) == 0);
    check(args.argc == 2 && args.envc == 1 && !args.argv[2] && !args.envp[1]);
    check(same(args.argv[0], "/init") && same(args.argv[1], decimal(pid, digits)));
    check(same(args.envp[0], "CHRONOLOG=exec"));
    check(call(SYS_WASM_GET_ARGS, (long)&args, sizeof args, 0) == -EINVAL);
    check(call(SYS_FCNTL, DROP, F_GETFD, 0) == -EBADF);
    check(call(SYS_FCNTL, KEEP, F_GETFD, 0) == 0);
    byte(KEEP, 's');
    state[PID] = (unsigned long)pid;
    for (unsigned long i = 0; i < WORK; ++i) state[AFTER]++;
    call(SYS_EXIT, STATUS, 0, 0);
    __builtin_trap();
}

__attribute__((export_name("_start")))
void start(void) {
    long pid = call(SYS_GETPID, 0, 0, 0);
    if (pid > 1) replaced(pid);
    check(pid == 1 && cookie == 17);
    /* A single open file description spans clone and exec; the four reads
     * must consume exactly the Wasm magic, with no rewind or repeated read. */
    long fd = call(SYS_OPENAT, AT_FDCWD, (long)"/init", 0);
    check(fd >= 0 && fd < KEEP);
    check(call(SYS_FCNTL, fd, F_DUPFD, KEEP) == KEEP);
    check(call(SYS_FCNTL, fd, F_DUPFD_CLOEXEC, DROP) == DROP);
    check(call(SYS_CLOSE, fd, 0, 0) == 0);
    byte(KEEP, 0);
    state[PARENT] = 1;
    cookie = 23;
    long cloned = call(SYS_CLONE, (long)child, 42, SIGCHLD);
    int status = 0;
    check(cloned > 1 && call(SYS_WAIT4, cloned, (long)&status, 0) == cloned);
    check(status == STATUS << 8 && cookie == 23 && !state[FAILED] && !state[BEFORE] && !state[AFTER]);
    check(call(SYS_FCNTL, DROP, F_GETFD, 0) == 1);
    byte(DROP, 'm');
    state[PID] = (unsigned long)cloned;
    state[CHILD_STATUS] = (unsigned long)status;
    state[DONE] = 1;
    call(SYS_REBOOT, (long)0xfee1deadU, 672274793, 0x4321fedc);
    __builtin_trap();
}

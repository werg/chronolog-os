/* SPDX-License-Identifier: MIT
 * Real Linux signals on the static wasm32 ABI. No cooperative poll, sleep,
 * syscall or yield in either spin loop. All markers live in guest memory.
 */
__attribute__((import_module("linux"), import_name("syscall")))
extern long linux_syscall(long nr, long a, long b, long c, long d, long e, long f);

enum {
    SYS_SETITIMER = 103, SYS_KILL = 129, SYS_TGKILL = 131,
    SYS_SIGACTION = 134, SYS_SIGPROCMASK = 135, SYS_GETPID = 172,
    SYS_GETTID = 178, SYS_CLONE = 220, SYS_WAIT4 = 260,
};
enum { USR = 10, ALARM = 14, TERM = 15, CHLD = 17, HANDLER_ITERATIONS = 16384 };
enum {
    CHILD_STATUS, ARMED, SPINS, AT_ALARM, ALARMS, ALARM_MASK,
    USERS, USER_MASK, RESTORED_MASK, HANDLER_WORK, HANDLER_DONE,
    RETURNED, FINAL_MASK, AFTER, STATE_WORDS,
};
static volatile unsigned long state[STATE_WORDS];

__attribute__((export_name("probe_state_address")))
unsigned long probe_state_address(void) { return (unsigned long)state; }

static long id(long nr) {
    return linux_syscall(nr, 0, 0, 0, 0, 0, 0);
}

static unsigned long mask(void) {
    unsigned long words[2];
    if (linux_syscall(SYS_SIGPROCMASK, 0, 0, (long)words, sizeof words, 0, 0))
        __builtin_trap();
    return words[0];
}

static void nested(int sig) {
    if (sig != USR || state[ALARMS] != 1 || state[USERS] || id(SYS_GETPID) != 1)
        __builtin_trap();
    state[USERS]++;
    state[USER_MASK] = mask();
}

static void alarm(int sig) {
    if (sig != ALARM || state[ALARMS] || !state[ARMED] || !state[SPINS])
        __builtin_trap();
    state[AT_ALARM] = state[SPINS];
    state[ALARMS]++;
    state[ALARM_MASK] = mask();
    long pid = id(SYS_GETPID);
    long tid = id(SYS_GETTID);
    if (pid != 1 || tid != pid ||
        linux_syscall(SYS_TGKILL, pid, tid, USR, 0, 0, 0) || state[USERS] != 1)
        __builtin_trap();
    state[RESTORED_MASK] = mask();
    for (unsigned long i = 0; i < HANDLER_ITERATIONS; i++)
        state[HANDLER_WORK]++;
    state[HANDLER_DONE] = 1;
}

static void install(int sig, void (*handler)(int)) {
    /* Linux wasm32 rt_sigaction: sa_handler, flags, restorer, 64-bit mask. */
    unsigned long action[5] = { (unsigned long)handler, 0, 0, 0, 0 };
    if (linux_syscall(SYS_SIGACTION, sig, (long)action, 0, 8, 0, 0))
        __builtin_trap();
}

static void child(long arg) {
    if (arg != 42) __builtin_trap();
    /* Default SIGTERM action must retire the child, never resume this syscall. */
    linux_syscall(SYS_KILL, id(SYS_GETPID), TERM, 0, 0, 0, 0);
    __builtin_trap();
}

__attribute__((export_name("_start")))
void start(void) {
    long pid = linux_syscall(SYS_CLONE, (long)child, 42, CHLD, 0, 0, 0);
    int status = 0;
    if (pid <= 1 || linux_syscall(SYS_WAIT4, pid, (long)&status, 0, 0, 0, 0) != pid ||
        status != TERM)
        __builtin_trap();
    state[CHILD_STATUS] = (unsigned long)status;
    install(USR, nested);
    install(ALARM, alarm);
    /* One-shot ITIMER_REAL, evaluated by the real Linux hrtimer interrupt. */
    long timer[4] = { 0, 0, 0, 12000 };
    if (linux_syscall(SYS_SETITIMER, 0, (long)timer, 0, 0, 0, 0))
        __builtin_trap();
    state[ARMED] = 1;
    while (!state[HANDLER_DONE]) state[SPINS]++;
    state[RETURNED] = 1;
    state[FINAL_MASK] = mask();
    for (;;) state[AFTER]++;
}

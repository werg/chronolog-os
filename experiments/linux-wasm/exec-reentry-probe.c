/* SPDX-License-Identifier: MIT
 * The private child is interrupted by a Linux timer. A nested signal handler
 * execs a different, fixed native Wasm application. No old continuation may
 * return after that successful Linux execve; the parent keeps doing CPU work.
 */
__attribute__((import_module("linux"), import_name("syscall")))
extern long linux_syscall(long nr, long a, long b, long c, long d, long e, long f);
enum { SYS_SETITIMER = 103, SYS_KILL = 129, SYS_RT_SIGACTION = 134,
       SYS_GETPID = 172, SYS_CLONE = 220, SYS_EXECVE = 221 };
enum { PARENT_READY, PARENT_SPINS, CLONE_PID, OLD_READY, OLD_SPINS,
       ALARM_ENTER, USR_ENTER, USR_WORK, OLD_RESUMED, STATE_WORDS };
static volatile unsigned long state[STATE_WORDS];
struct signal_action { void (*handler)(int); unsigned long flags; void (*restorer)(void); unsigned long mask[2]; };
struct interval_timer { long interval_seconds, interval_micros, seconds, micros; };

__attribute__((export_name("probe_state_address")))
unsigned long probe_state_address(void) { return (unsigned long)state; }

static void nested_handler(int signal) {
    if (signal != 10 || state[USR_ENTER] != 0 || state[ALARM_ENTER] != 1) __builtin_trap();
    state[USR_ENTER] = 1;
    for (unsigned long i = 0; i < 16384; ++i) state[USR_WORK]++;
    const char *args[] = { "/replacement", 0 };
    const char *environment[] = { 0 };
    linux_syscall(SYS_EXECVE, (long)args[0], (long)args, (long)environment, 0, 0, 0);
    state[OLD_RESUMED] = 1;
    __builtin_trap();
}
static void alarm_handler(int signal) {
    if (signal != 14 || state[ALARM_ENTER] != 0) __builtin_trap();
    state[ALARM_ENTER] = 1;
    long pid = linux_syscall(SYS_GETPID, 0, 0, 0, 0, 0, 0);
    if (pid <= 1) __builtin_trap();
    linux_syscall(SYS_KILL, pid, 10, 0, 0, 0, 0);
    state[OLD_RESUMED] = 2;
    __builtin_trap();
}
static void child(long arg) {
    if (arg != 42) __builtin_trap();
    struct signal_action alarm = { alarm_handler, 0, 0, { 0, 0 } };
    struct signal_action nested = { nested_handler, 0, 0, { 0, 0 } };
    struct interval_timer timer = { 0, 0, 0, 25000 };
    if (linux_syscall(SYS_RT_SIGACTION, 14, (long)&alarm, 0, 8, 0, 0) != 0 ||
        linux_syscall(SYS_RT_SIGACTION, 10, (long)&nested, 0, 8, 0, 0) != 0 ||
        linux_syscall(SYS_SETITIMER, 0, (long)&timer, 0, 0, 0, 0) != 0)
        __builtin_trap();
    state[OLD_READY] = 1;
    for (;;) state[OLD_SPINS]++;
}
__attribute__((export_name("_start")))
void start(void) {
    long pid = linux_syscall(SYS_CLONE, (long)child, 42, 17, 0, 0, 0);
    if (pid <= 1) __builtin_trap();
    state[CLONE_PID] = (unsigned long)pid;
    state[PARENT_READY] = 1;
    for (;;) state[PARENT_SPINS]++;
}

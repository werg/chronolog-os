/* SPDX-License-Identifier: MIT
 * A real Linux timer interrupts call-free main code. Its SIGALRM handler
 * enters Linux again, delivers a nested SIGUSR1 handler, and both handlers
 * perform enough ordinary CPU work to be interrupted themselves. The return
 * values distinguish each nested syscall from the interrupted outer one.
 */
__attribute__((import_module("linux"), import_name("syscall")))
extern long linux_syscall(long nr, long a, long b, long c, long d, long e, long f);

enum { SYS_SETITIMER = 103, SYS_KILL = 129, SYS_RT_SIGACTION = 134, SYS_GETPID = 172 };
enum { MAIN_READY, MAIN_SPINS, ALARM_ENTER, ALARM_PID, ALARM_AFTER_NESTED,
       ALARM_WORK, ALARM_DONE, USR_ENTER, USR_WORK, USR_PID, USR_DONE, STATE_WORDS };
static volatile unsigned long state[STATE_WORDS];

struct signal_action {
    void (*handler)(int);
    unsigned long flags;
    void (*restorer)(void);
    unsigned long mask[2];
};
struct interval_timer { long interval_seconds, interval_micros, seconds, micros; };

__attribute__((export_name("probe_state_address")))
unsigned long probe_state_address(void) { return (unsigned long)state; }

static void nested_handler(int signal) {
    if (signal != 10 || state[USR_ENTER] != 0 || state[ALARM_ENTER] != 1)
        __builtin_trap();
    state[USR_ENTER] = 1;
    for (unsigned long i = 0; i < 32768; ++i) state[USR_WORK]++;
    long pid = linux_syscall(SYS_GETPID, 0, 0, 0, 0, 0, 0);
    if (pid != 1) __builtin_trap();
    state[USR_PID] = (unsigned long)pid;
    state[USR_DONE] = 1;
}

static void alarm_handler(int signal) {
    if (signal != 14 || state[ALARM_ENTER] != 0) __builtin_trap();
    state[ALARM_ENTER] = 1;
    long pid = linux_syscall(SYS_GETPID, 0, 0, 0, 0, 0, 0);
    if (pid != 1) __builtin_trap();
    state[ALARM_PID] = (unsigned long)pid;
    long result = linux_syscall(SYS_KILL, pid, 10, 0, 0, 0, 0);
    if (result != 0 || state[USR_DONE] != 1) __builtin_trap();
    state[ALARM_AFTER_NESTED] = 1;
    for (unsigned long i = 0; i < 16384; ++i) state[ALARM_WORK]++;
    if (linux_syscall(SYS_GETPID, 0, 0, 0, 0, 0, 0) != pid) __builtin_trap();
    state[ALARM_DONE] = 1;
}

__attribute__((export_name("_start")))
void start(void) {
    struct signal_action alarm = { alarm_handler, 0, 0, { 0, 0 } };
    struct signal_action nested = { nested_handler, 0, 0, { 0, 0 } };
    struct interval_timer timer = { 0, 0, 0, 25000 };
    if (linux_syscall(SYS_RT_SIGACTION, 14, (long)&alarm, 0, 8, 0, 0) != 0 ||
        linux_syscall(SYS_RT_SIGACTION, 10, (long)&nested, 0, 8, 0, 0) != 0 ||
        linux_syscall(SYS_SETITIMER, 0, (long)&timer, 0, 0, 0, 0) != 0)
        __builtin_trap();
    state[MAIN_READY] = 1;
    for (;;) state[MAIN_SPINS]++;
}

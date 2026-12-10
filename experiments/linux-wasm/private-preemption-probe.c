/* SPDX-License-Identifier: MIT
 * Private-memory callback clone: the parent never reenters Linux after clone,
 * while its child performs several slices of CPU work and exits. Neither loop
 * contains a syscall, sleep, yield, imported polling function, or shared flag.
 * The host observes a finite prefix; the parent intentionally does not finish.
 */
__attribute__((import_module("linux"), import_name("syscall")))
extern long linux_syscall(long nr, long a, long b, long c, long d, long e, long f);

enum { SYS_EXIT = 93, SYS_CLONE = 220 };
enum { PARENT_READY, PARENT_SPINS, CHILD_STARTED, CHILD_WORK, CHILD_DONE, CLONE_PID, STATE_WORDS };
enum { CHILD_ITERATIONS = 65536 };
static volatile unsigned long state[STATE_WORDS];

__attribute__((export_name("probe_state_address")))
unsigned long probe_state_address(void) { return (unsigned long)state; }

static void child(long arg) {
    if (arg != 42) __builtin_trap();
    state[CHILD_STARTED] = 1;
    for (unsigned long i = 0; i < CHILD_ITERATIONS; ++i)
        state[CHILD_WORK]++;
    state[CHILD_DONE] = 1;
    linux_syscall(SYS_EXIT, 7, 0, 0, 0, 0, 0);
    __builtin_trap();
}

__attribute__((export_name("_start")))
void start(void) {
    /* SIGCHLD without CLONE_VM: Linux requests a coherent private copy before
     * the callback becomes runnable. Parent and child retain separate memories. */
    long pid = linux_syscall(SYS_CLONE, (long)child, 42, 17, 0, 0, 0);
    if (pid <= 1) __builtin_trap();
    state[CLONE_PID] = (unsigned long)pid;
    state[PARENT_READY] = 1;
    for (;;) state[PARENT_SPINS]++;
}

/* SPDX-License-Identifier: MIT
 * Two ordinary native-Linux Wasm contexts sharing memory. At least one waits
 * in a user loop with no syscall or explicit yield. Progress therefore needs
 * the instrumented runtime's logical user interrupt, not a blocking syscall.
 * There are no concurrent shadow-stack locals: this is a fixed CLONE_VM probe,
 * not a claim that arbitrary application pthread stacks are already supported.
 */
__attribute__((import_module("linux"), import_name("syscall")))
extern long linux_syscall(long nr, long a, long b, long c, long d, long e, long f);

enum { SYS_EXIT = 93, SYS_REBOOT = 142, SYS_CLONE = 220, SYS_WAIT4 = 260 };
enum { PARENT_READY, CHILD_READY, PARENT_DONE, PARENT_SPINS, CHILD_SPINS, RESULT, WAIT_STATUS, STATE_WORDS };
static unsigned long state[STATE_WORDS];

__attribute__((export_name("probe_state_address")))
unsigned long probe_state_address(void) { return (unsigned long)state; }

static unsigned long load(unsigned long index) {
    return __atomic_load_n(&state[index], __ATOMIC_SEQ_CST);
}
static void store(unsigned long index, unsigned long value) {
    __atomic_store_n(&state[index], value, __ATOMIC_SEQ_CST);
}

__attribute__((noreturn))
static void poweroff(unsigned long result) {
    store(RESULT, result);
    linux_syscall(SYS_REBOOT, (long)0xfee1deadU, 672274793, 0x4321fedc, 0, 0, 0);
    __builtin_trap();
}

static void child(long arg) {
    if (arg != 42) {
        linux_syscall(SYS_EXIT, 14, 0, 0, 0, 0, 0);
        __builtin_trap();
    }
    store(CHILD_READY, 1);
    while (!load(PARENT_READY) || !load(PARENT_DONE))
        __atomic_fetch_add(&state[CHILD_SPINS], 1, __ATOMIC_SEQ_CST);
    linux_syscall(SYS_EXIT, 7, 0, 0, 0, 0, 0);
    __builtin_trap();
}

__attribute__((export_name("_start")))
void start(void) {
    /* CLONE_VM | SIGCHLD. Each instance has its own continuation stack, while
     * these static protocol words and the original guest memory are shared. */
    long pid = linux_syscall(SYS_CLONE, (long)child, 42, 0x100 | 17, 0, 0, 0);
    if (pid <= 1) poweroff(11);
    store(PARENT_READY, 1);
    while (!load(CHILD_READY))
        __atomic_fetch_add(&state[PARENT_SPINS], 1, __ATOMIC_SEQ_CST);
    store(PARENT_DONE, 1);
    if (linux_syscall(SYS_WAIT4, pid, (long)&state[WAIT_STATUS], 0, 0, 0, 0) != pid)
        poweroff(12);
    if (state[WAIT_STATUS] != (7 << 8)) poweroff(13);
    if (!load(PARENT_SPINS) && !load(CHILD_SPINS)) poweroff(14);
    poweroff(1);
}

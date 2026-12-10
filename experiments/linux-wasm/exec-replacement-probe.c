/* SPDX-License-Identifier: MIT
 * A distinct executable, only reachable through the source-built Linux execve.
 * Its unique code marker and private memory distinguish it from the old image.
 */
__attribute__((import_module("linux"), import_name("syscall")))
extern long linux_syscall(long nr, long a, long b, long c, long d, long e, long f);
static volatile unsigned long state[4];
__attribute__((export_name("probe_state_address")))
unsigned long probe_state_address(void) { return (unsigned long)state; }
__attribute__((export_name("_start")))
void start(void) {
    for (unsigned long i = 0; i < 4; ++i) if (state[i] != 0) __builtin_trap();
    state[0] = 0x45584543;
    long pid = linux_syscall(172, 0, 0, 0, 0, 0, 0);
    if (pid <= 1) __builtin_trap();
    state[1] = (unsigned long)pid;
    for (unsigned long i = 0; i < 65536; ++i) state[2]++;
    state[3] = 1;
    linux_syscall(93, 7, 0, 0, 0, 0, 0);
    __builtin_trap();
}

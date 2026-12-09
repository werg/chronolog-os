/* SPDX-License-Identifier: MIT
 * A freestanding process for Tom's native Linux/Wasm ABI. No WASI shim,
 * instruction-set emulator, or substitute syscall implementation is linked.
 * See source-lock.json for the kernel/runtime this probe targets.
 */

__attribute__((import_module("linux"), import_name("syscall")))
extern long linux_syscall(long nr, long a, long b, long c, long d, long e, long f);

enum {
    SYS_OPENAT = 56, SYS_CLOSE = 57, SYS_READ = 63, SYS_WRITE = 64,
    SYS_EXIT = 93, SYS_REBOOT = 142, SYS_GETPID = 172,
    SYS_CLONE = 220, SYS_WAIT4 = 260,
};

static volatile long private_cookie = 17;

static long call(long nr, long a, long b, long c) {
    return linux_syscall(nr, a, b, c, 0, 0, 0);
}

static void print(const char *text) {
    unsigned long length = 0;
    while (text[length]) ++length;
    call(SYS_WRITE, 1, (long)text, (long)length);
}

__attribute__((noreturn))
static void poweroff(void) {
    call(SYS_REBOOT, (long)0xfee1deadU, 672274793, 0x4321fedc);
    __builtin_trap();
}

__attribute__((noreturn))
static void fail(const char *message) {
    print("CHRONOLOG_LINUX_WASM_FAIL: ");
    print(message);
    print("\n");
    poweroff();
}

static void child(long argument) {
    private_cookie = 99;
    if (argument != 42 || call(SYS_GETPID, 0, 0, 0) <= 1) {
        print("CHRONOLOG_LINUX_WASM_FAIL: child context\n");
        call(SYS_EXIT, 14, 0, 0);
        __builtin_trap();
    }
    print("CHRONOLOG_LINUX_WASM_CHILD\n");
    call(SYS_EXIT, 7, 0, 0);
    __builtin_trap();
}

__attribute__((export_name("_start")))
void start(void) {
    const char path[] = "/probe.txt";
    const char data[] = "native wasm -> real Linux VFS";
    char received[sizeof(data)] = {0};
    int status = 0;

    if (call(SYS_GETPID, 0, 0, 0) != 1) fail("init pid");
    if (call(0x7fffffff, 0, 0, 0) != -38) fail("ENOSYS");

    long fd = linux_syscall(SYS_OPENAT, -100, (long)path, 64 | 512 | 2, 0600, 0, 0);
    if (fd < 0) fail("openat create");
    if (call(SYS_WRITE, fd, (long)data, sizeof(data)) != (long)sizeof(data)) fail("file write");
    if (call(SYS_CLOSE, fd, 0, 0) != 0) fail("file close");
    fd = call(SYS_OPENAT, -100, (long)path, 0);
    if (fd < 0) fail("openat read");
    if (call(SYS_READ, fd, (long)received, sizeof(received)) != (long)sizeof(data)) fail("file read");
    for (unsigned long i = 0; i < sizeof(data); ++i)
        if (received[i] != data[i]) fail("file bytes");
    call(SYS_CLOSE, fd, 0, 0);
    print("CHRONOLOG_LINUX_WASM_VFS\n");

    /* This ABI starts the child at an explicit callback. It is not fork():
     * there is no duplicated live control stack and no second return here.
     * Omitting CLONE_VM requests a copy of the sole owner's linear memory.
     */
    long pid = linux_syscall(SYS_CLONE, (long)child, 42, 17, 0, 0, 0);
    if (pid <= 1) fail("callback clone");
    if (linux_syscall(SYS_WAIT4, pid, (long)&status, 0, 0, 0, 0) != pid) fail("wait4");
    if (status != (7 << 8)) fail("child exit status");
    if (private_cookie != 17) fail("process memory isolation");
    print("CHRONOLOG_LINUX_WASM_PRIVATE_MEMORY\n");
    print("CHRONOLOG_LINUX_WASM_PASS\n");
    poweroff();
}

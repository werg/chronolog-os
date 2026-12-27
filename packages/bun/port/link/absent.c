// What the link of Bun for Chronolog OS has no library for. Each either does what is true without the part, or says what
// is missing; absent.py makes the rest, which only fail.
#include <dlfcn.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>

_Noreturn void Bun__absent(const char *name)
{
    fprintf(stderr, "bun: %s is not part of Bun for Chronolog OS\n", name);
    abort();
}

// mimalloc's names over the C library's allocator
void *mi_malloc(size_t size) { return malloc(size); }
void *mi_calloc(size_t count, size_t size) { return calloc(count, size); }
void *mi_realloc(void *block, size_t size) { return realloc(block, size); }
void mi_free(void *block) { free(block); }
char *mi_strdup(const char *string) { return string ? strdup(string) : NULL; }
// nothing is held back to be given up
void mi_collect(_Bool force) { (void)force; }
void mi_on_thread_idle(void) { }
_Bool mi_on_thread_idle_start(void) { return 0; }
void mi_on_thread_idle_end(void) { }
// the memory of a program only grows: what it has is the most it had. Times and faults are not measured.
void mi_process_info(size_t *elapsed, size_t *user, size_t *system, size_t *rss, size_t *peak_rss, size_t *commit,
    size_t *peak_commit, size_t *faults)
{
    size_t memory = __builtin_wasm_memory_size(0) * (size_t)65536;
    size_t *zero[] = { elapsed, user, system, faults };
    size_t *sizes[] = { rss, peak_rss, commit, peak_commit };
    for (int i = 0; i < 4; i++) {
        if (zero[i]) *zero[i] = 0;
        if (sizes[i]) *sizes[i] = memory;
    }
}

// no shared libraries
void *dlopen(const char *path, int mode) { (void)path; (void)mode; return NULL; }
void *dlsym(void *library, const char *name) { (void)library; (void)name; return NULL; }
int dlclose(void *library) { (void)library; return -1; }
char *dlerror(void) { return "Chronolog OS loads no shared libraries"; }

// uSockets falls back to epoll_wait
ssize_t sys_epoll_pwait2(int epfd, void *events, int most, const struct timespec *timeout, const void *mask)
{
    (void)epfd; (void)events; (void)most; (void)timeout; (void)mask;
    return -ENOSYS;
}

// one message a call
int sendmmsg(int fd, struct mmsghdr *messages, unsigned count, unsigned flags)
{
    unsigned i;
    for (i = 0; i < count; i++) {
        ssize_t sent = sendmsg(fd, &messages[i].msg_hdr, (int)flags);
        if (sent < 0) break;
        messages[i].msg_len = (unsigned)sent;
    }
    return i || !count ? (int)i : -1;
}
// without MSG_WAITFORONE and a timeout: what is there now is taken, and the first one is waited for as the socket is
int recvmmsg(int fd, struct mmsghdr *messages, unsigned count, unsigned flags, struct timespec *timeout)
{
    (void)timeout;
    unsigned i;
    for (i = 0; i < count; i++) {
        ssize_t got = recvmsg(fd, &messages[i].msg_hdr, (int)flags | (i ? MSG_DONTWAIT : 0));
        if (got < 0) break;
        messages[i].msg_len = (unsigned)got;
    }
    return i || !count ? (int)i : -1;
}

// Bun starts processes with its own call into Linux; ours has posix_spawn, and nothing joins the two yet
ssize_t posix_spawn_bun(int *pid, const char *path, const void *request, const void *pending, char *const argv[], char *const envp[])
{
    (void)pid; (void)path; (void)request; (void)pending; (void)argv; (void)envp;
    return ENOSYS;
}

// no debugger to tell
void BunDebugger__willHotReload(void) { }

// The names of the built-in functions that compiled code calls: nothing is compiled, and the table is empty.
_Alignas(16) const unsigned char builtinTableTextNames[200000];

// Data that Bun's build puts in with assembly, or that lives in a file that is not built here
// no feature has been cut out of this program (trim/removable_features/state.rs)
_Alignas(8) const unsigned char Bun__removableFeatureState[536] = "BUNFEAT";
// a build id of zeros: the program holds no code compiled ahead of time (crash_handler/build_id.rs)
_Alignas(4) const unsigned int Bun__buildIdNote[8] = { 4, 16, 1, 0x006e7542 };
// no child of a spawnSync to forward signals to
_Atomic long long Bun__currentSyncPID;
// read only when code was compiled ahead of time, and by the V8 C++ API, which is not built
_Alignas(16) const unsigned char compiled_module_host[256] __asm__("_ZN3Bun18compiledModuleHostE");
_Alignas(16) const unsigned char v8_global_internals_info[256] __asm__("_ZN2v84shim15GlobalInternals6s_infoE");

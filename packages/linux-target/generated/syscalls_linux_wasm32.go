// SPDX-License-Identifier: MIT
// Code generated from packages/linux-target/syscalls.json; DO NOT EDIT.

//go:build linux && wasm32

package syscall

const (
	SYS_GETCWD = 17
	SYS_EVENTFD2 = 19
	SYS_EPOLL_CREATE1 = 20
	SYS_EPOLL_CTL = 21
	SYS_EPOLL_PWAIT = 22
	SYS_DUP = 23
	SYS_DUP3 = 24
	SYS_FCNTL = 25
	SYS_INOTIFY_INIT1 = 26
	SYS_INOTIFY_ADD_WATCH = 27
	SYS_INOTIFY_RM_WATCH = 28
	SYS_IOCTL = 29
	SYS_FLOCK = 32
	SYS_MKNODAT = 33
	SYS_MKDIRAT = 34
	SYS_UNLINKAT = 35
	SYS_SYMLINKAT = 36
	SYS_LINKAT = 37
	SYS_RENAMEAT = 38
	SYS_UMOUNT2 = 39
	SYS_MOUNT = 40
	SYS_PIVOT_ROOT = 41
	SYS_FTRUNCATE = 46
	SYS_FACCESSAT = 48
	SYS_CHDIR = 49
	SYS_FCHDIR = 50
	SYS_CHROOT = 51
	SYS_FCHMOD = 52
	SYS_FCHMODAT = 53
	SYS_FCHOWNAT = 54
	SYS_FCHOWN = 55
	SYS_OPENAT = 56
	SYS_CLOSE = 57
	SYS_PIPE2 = 59
	SYS_GETDENTS64 = 61
	SYS_LSEEK = 62
	SYS_READ = 63
	SYS_WRITE = 64
	SYS_READV = 65
	SYS_WRITEV = 66
	SYS_PREAD64 = 67
	SYS_PWRITE64 = 68
	SYS_SENDFILE = 71
	SYS_PSELECT6 = 72
	SYS_PPOLL = 73
	SYS_SIGNALFD4 = 74
	SYS_SPLICE = 76
	SYS_READLINKAT = 78
	SYS_FSTATAT = 79
	SYS_FSTAT = 80
	SYS_FSYNC = 82
	SYS_FDATASYNC = 83
	SYS_TIMERFD_CREATE = 85
	SYS_TIMERFD_SETTIME = 86
	SYS_TIMERFD_GETTIME = 87
	SYS_UTIMENSAT = 88
	SYS_CAPGET = 90
	SYS_CAPSET = 91
	SYS_EXIT = 93
	SYS_EXIT_GROUP = 94
	SYS_WAITID = 95
	SYS_SET_TID_ADDRESS = 96
	SYS_UNSHARE = 97
	SYS_FUTEX = 98
	SYS_NANOSLEEP = 101
	SYS_CLOCK_GETTIME = 113
	SYS_CLOCK_GETRES = 114
	SYS_CLOCK_NANOSLEEP = 115
	SYS_PTRACE = 117
	SYS_KILL = 129
	SYS_TKILL = 130
	SYS_TGKILL = 131
	SYS_SIGALTSTACK = 132
	SYS_RT_SIGSUSPEND = 133
	SYS_RT_SIGACTION = 134
	SYS_RT_SIGPROCMASK = 135
	SYS_RT_SIGPENDING = 136
	SYS_RT_SIGTIMEDWAIT = 137
	SYS_SETPGID = 154
	SYS_GETPGID = 155
	SYS_GETSID = 156
	SYS_SETSID = 157
	SYS_UNAME = 160
	SYS_SETHOSTNAME = 161
	SYS_GETRUSAGE = 165
	SYS_UMASK = 166
	SYS_PRCTL = 167
	SYS_GETPID = 172
	SYS_GETPPID = 173
	SYS_GETUID = 174
	SYS_GETEUID = 175
	SYS_GETGID = 176
	SYS_GETEGID = 177
	SYS_GETTID = 178
	SYS_SOCKET = 198
	SYS_SOCKETPAIR = 199
	SYS_BIND = 200
	SYS_LISTEN = 201
	SYS_ACCEPT = 202
	SYS_CONNECT = 203
	SYS_GETSOCKNAME = 204
	SYS_GETPEERNAME = 205
	SYS_SENDTO = 206
	SYS_RECVFROM = 207
	SYS_SETSOCKOPT = 208
	SYS_GETSOCKOPT = 209
	SYS_SHUTDOWN = 210
	SYS_SENDMSG = 211
	SYS_RECVMSG = 212
	SYS_BRK = 214
	SYS_MUNMAP = 215
	SYS_MREMAP = 216
	SYS_CLONE = 220
	SYS_EXECVE = 221
	SYS_MMAP = 222
	SYS_MPROTECT = 226
	SYS_MSYNC = 227
	SYS_MADVISE = 233
	SYS_PERF_EVENT_OPEN = 241
	SYS_ACCEPT4 = 242
	SYS_WAIT4 = 260
	SYS_PRLIMIT64 = 261
	SYS_SETNS = 268
	SYS_RENAMEAT2 = 276
	SYS_SECCOMP = 277
	SYS_GETRANDOM = 278
	SYS_MEMFD_CREATE = 279
	SYS_BPF = 280
	SYS_USERFAULTFD = 282
	SYS_COPY_FILE_RANGE = 285
	SYS_STATX = 291
	SYS_PIDFD_SEND_SIGNAL = 424
	SYS_IO_URING_SETUP = 425
	SYS_PIDFD_OPEN = 434
	SYS_CLONE3 = 435
	SYS_CLOSE_RANGE = 436
	SYS_OPENAT2 = 437
)

type SyscallStatus uint8

const (
	SyscallImplemented SyscallStatus = iota
	SyscallEnosys
	SyscallRefused
)

type SyscallDesc struct {
	Nr     int
	Name   string
	Status SyscallStatus
	Errno  int
}

var LinuxSyscallTable = map[int]SyscallDesc{
	SYS_GETCWD: {Nr: 17, Name: "getcwd", Status: SyscallEnosys, Errno: 38},
	SYS_EVENTFD2: {Nr: 19, Name: "eventfd2", Status: SyscallEnosys, Errno: 38},
	SYS_EPOLL_CREATE1: {Nr: 20, Name: "epoll_create1", Status: SyscallEnosys, Errno: 38},
	SYS_EPOLL_CTL: {Nr: 21, Name: "epoll_ctl", Status: SyscallEnosys, Errno: 38},
	SYS_EPOLL_PWAIT: {Nr: 22, Name: "epoll_pwait", Status: SyscallEnosys, Errno: 38},
	SYS_DUP: {Nr: 23, Name: "dup", Status: SyscallEnosys, Errno: 38},
	SYS_DUP3: {Nr: 24, Name: "dup3", Status: SyscallEnosys, Errno: 38},
	SYS_FCNTL: {Nr: 25, Name: "fcntl", Status: SyscallEnosys, Errno: 38},
	SYS_INOTIFY_INIT1: {Nr: 26, Name: "inotify_init1", Status: SyscallEnosys, Errno: 38},
	SYS_INOTIFY_ADD_WATCH: {Nr: 27, Name: "inotify_add_watch", Status: SyscallEnosys, Errno: 38},
	SYS_INOTIFY_RM_WATCH: {Nr: 28, Name: "inotify_rm_watch", Status: SyscallEnosys, Errno: 38},
	SYS_IOCTL: {Nr: 29, Name: "ioctl", Status: SyscallEnosys, Errno: 38},
	SYS_FLOCK: {Nr: 32, Name: "flock", Status: SyscallEnosys, Errno: 38},
	SYS_MKNODAT: {Nr: 33, Name: "mknodat", Status: SyscallEnosys, Errno: 38},
	SYS_MKDIRAT: {Nr: 34, Name: "mkdirat", Status: SyscallEnosys, Errno: 38},
	SYS_UNLINKAT: {Nr: 35, Name: "unlinkat", Status: SyscallEnosys, Errno: 38},
	SYS_SYMLINKAT: {Nr: 36, Name: "symlinkat", Status: SyscallEnosys, Errno: 38},
	SYS_LINKAT: {Nr: 37, Name: "linkat", Status: SyscallEnosys, Errno: 38},
	SYS_RENAMEAT: {Nr: 38, Name: "renameat", Status: SyscallEnosys, Errno: 38},
	SYS_UMOUNT2: {Nr: 39, Name: "umount2", Status: SyscallEnosys, Errno: 38},
	SYS_MOUNT: {Nr: 40, Name: "mount", Status: SyscallEnosys, Errno: 38},
	SYS_PIVOT_ROOT: {Nr: 41, Name: "pivot_root", Status: SyscallEnosys, Errno: 38},
	SYS_FTRUNCATE: {Nr: 46, Name: "ftruncate", Status: SyscallEnosys, Errno: 38},
	SYS_FACCESSAT: {Nr: 48, Name: "faccessat", Status: SyscallEnosys, Errno: 38},
	SYS_CHDIR: {Nr: 49, Name: "chdir", Status: SyscallEnosys, Errno: 38},
	SYS_FCHDIR: {Nr: 50, Name: "fchdir", Status: SyscallEnosys, Errno: 38},
	SYS_CHROOT: {Nr: 51, Name: "chroot", Status: SyscallEnosys, Errno: 38},
	SYS_FCHMOD: {Nr: 52, Name: "fchmod", Status: SyscallEnosys, Errno: 38},
	SYS_FCHMODAT: {Nr: 53, Name: "fchmodat", Status: SyscallEnosys, Errno: 38},
	SYS_FCHOWNAT: {Nr: 54, Name: "fchownat", Status: SyscallEnosys, Errno: 38},
	SYS_FCHOWN: {Nr: 55, Name: "fchown", Status: SyscallEnosys, Errno: 38},
	SYS_OPENAT: {Nr: 56, Name: "openat", Status: SyscallEnosys, Errno: 38},
	SYS_CLOSE: {Nr: 57, Name: "close", Status: SyscallEnosys, Errno: 38},
	SYS_PIPE2: {Nr: 59, Name: "pipe2", Status: SyscallEnosys, Errno: 38},
	SYS_GETDENTS64: {Nr: 61, Name: "getdents64", Status: SyscallEnosys, Errno: 38},
	SYS_LSEEK: {Nr: 62, Name: "lseek", Status: SyscallEnosys, Errno: 38},
	SYS_READ: {Nr: 63, Name: "read", Status: SyscallEnosys, Errno: 38},
	SYS_WRITE: {Nr: 64, Name: "write", Status: SyscallEnosys, Errno: 38},
	SYS_READV: {Nr: 65, Name: "readv", Status: SyscallEnosys, Errno: 38},
	SYS_WRITEV: {Nr: 66, Name: "writev", Status: SyscallEnosys, Errno: 38},
	SYS_PREAD64: {Nr: 67, Name: "pread64", Status: SyscallEnosys, Errno: 38},
	SYS_PWRITE64: {Nr: 68, Name: "pwrite64", Status: SyscallEnosys, Errno: 38},
	SYS_SENDFILE: {Nr: 71, Name: "sendfile", Status: SyscallEnosys, Errno: 38},
	SYS_PSELECT6: {Nr: 72, Name: "pselect6", Status: SyscallEnosys, Errno: 38},
	SYS_PPOLL: {Nr: 73, Name: "ppoll", Status: SyscallEnosys, Errno: 38},
	SYS_SIGNALFD4: {Nr: 74, Name: "signalfd4", Status: SyscallEnosys, Errno: 38},
	SYS_SPLICE: {Nr: 76, Name: "splice", Status: SyscallEnosys, Errno: 38},
	SYS_READLINKAT: {Nr: 78, Name: "readlinkat", Status: SyscallEnosys, Errno: 38},
	SYS_FSTATAT: {Nr: 79, Name: "fstatat", Status: SyscallEnosys, Errno: 38},
	SYS_FSTAT: {Nr: 80, Name: "fstat", Status: SyscallEnosys, Errno: 38},
	SYS_FSYNC: {Nr: 82, Name: "fsync", Status: SyscallEnosys, Errno: 38},
	SYS_FDATASYNC: {Nr: 83, Name: "fdatasync", Status: SyscallEnosys, Errno: 38},
	SYS_TIMERFD_CREATE: {Nr: 85, Name: "timerfd_create", Status: SyscallEnosys, Errno: 38},
	SYS_TIMERFD_SETTIME: {Nr: 86, Name: "timerfd_settime", Status: SyscallEnosys, Errno: 38},
	SYS_TIMERFD_GETTIME: {Nr: 87, Name: "timerfd_gettime", Status: SyscallEnosys, Errno: 38},
	SYS_UTIMENSAT: {Nr: 88, Name: "utimensat", Status: SyscallEnosys, Errno: 38},
	SYS_CAPGET: {Nr: 90, Name: "capget", Status: SyscallEnosys, Errno: 38},
	SYS_CAPSET: {Nr: 91, Name: "capset", Status: SyscallEnosys, Errno: 38},
	SYS_EXIT: {Nr: 93, Name: "exit", Status: SyscallEnosys, Errno: 38},
	SYS_EXIT_GROUP: {Nr: 94, Name: "exit_group", Status: SyscallEnosys, Errno: 38},
	SYS_WAITID: {Nr: 95, Name: "waitid", Status: SyscallEnosys, Errno: 38},
	SYS_SET_TID_ADDRESS: {Nr: 96, Name: "set_tid_address", Status: SyscallEnosys, Errno: 38},
	SYS_UNSHARE: {Nr: 97, Name: "unshare", Status: SyscallEnosys, Errno: 38},
	SYS_FUTEX: {Nr: 98, Name: "futex", Status: SyscallEnosys, Errno: 38},
	SYS_NANOSLEEP: {Nr: 101, Name: "nanosleep", Status: SyscallEnosys, Errno: 38},
	SYS_CLOCK_GETTIME: {Nr: 113, Name: "clock_gettime", Status: SyscallEnosys, Errno: 38},
	SYS_CLOCK_GETRES: {Nr: 114, Name: "clock_getres", Status: SyscallEnosys, Errno: 38},
	SYS_CLOCK_NANOSLEEP: {Nr: 115, Name: "clock_nanosleep", Status: SyscallEnosys, Errno: 38},
	SYS_PTRACE: {Nr: 117, Name: "ptrace", Status: SyscallRefused, Errno: 1},
	SYS_KILL: {Nr: 129, Name: "kill", Status: SyscallEnosys, Errno: 38},
	SYS_TKILL: {Nr: 130, Name: "tkill", Status: SyscallEnosys, Errno: 38},
	SYS_TGKILL: {Nr: 131, Name: "tgkill", Status: SyscallEnosys, Errno: 38},
	SYS_SIGALTSTACK: {Nr: 132, Name: "sigaltstack", Status: SyscallEnosys, Errno: 38},
	SYS_RT_SIGSUSPEND: {Nr: 133, Name: "rt_sigsuspend", Status: SyscallEnosys, Errno: 38},
	SYS_RT_SIGACTION: {Nr: 134, Name: "rt_sigaction", Status: SyscallEnosys, Errno: 38},
	SYS_RT_SIGPROCMASK: {Nr: 135, Name: "rt_sigprocmask", Status: SyscallEnosys, Errno: 38},
	SYS_RT_SIGPENDING: {Nr: 136, Name: "rt_sigpending", Status: SyscallEnosys, Errno: 38},
	SYS_RT_SIGTIMEDWAIT: {Nr: 137, Name: "rt_sigtimedwait", Status: SyscallEnosys, Errno: 38},
	SYS_SETPGID: {Nr: 154, Name: "setpgid", Status: SyscallEnosys, Errno: 38},
	SYS_GETPGID: {Nr: 155, Name: "getpgid", Status: SyscallEnosys, Errno: 38},
	SYS_GETSID: {Nr: 156, Name: "getsid", Status: SyscallEnosys, Errno: 38},
	SYS_SETSID: {Nr: 157, Name: "setsid", Status: SyscallEnosys, Errno: 38},
	SYS_UNAME: {Nr: 160, Name: "uname", Status: SyscallEnosys, Errno: 38},
	SYS_SETHOSTNAME: {Nr: 161, Name: "sethostname", Status: SyscallEnosys, Errno: 38},
	SYS_GETRUSAGE: {Nr: 165, Name: "getrusage", Status: SyscallEnosys, Errno: 38},
	SYS_UMASK: {Nr: 166, Name: "umask", Status: SyscallEnosys, Errno: 38},
	SYS_PRCTL: {Nr: 167, Name: "prctl", Status: SyscallEnosys, Errno: 38},
	SYS_GETPID: {Nr: 172, Name: "getpid", Status: SyscallEnosys, Errno: 38},
	SYS_GETPPID: {Nr: 173, Name: "getppid", Status: SyscallEnosys, Errno: 38},
	SYS_GETUID: {Nr: 174, Name: "getuid", Status: SyscallEnosys, Errno: 38},
	SYS_GETEUID: {Nr: 175, Name: "geteuid", Status: SyscallEnosys, Errno: 38},
	SYS_GETGID: {Nr: 176, Name: "getgid", Status: SyscallEnosys, Errno: 38},
	SYS_GETEGID: {Nr: 177, Name: "getegid", Status: SyscallEnosys, Errno: 38},
	SYS_GETTID: {Nr: 178, Name: "gettid", Status: SyscallEnosys, Errno: 38},
	SYS_SOCKET: {Nr: 198, Name: "socket", Status: SyscallEnosys, Errno: 38},
	SYS_SOCKETPAIR: {Nr: 199, Name: "socketpair", Status: SyscallEnosys, Errno: 38},
	SYS_BIND: {Nr: 200, Name: "bind", Status: SyscallEnosys, Errno: 38},
	SYS_LISTEN: {Nr: 201, Name: "listen", Status: SyscallEnosys, Errno: 38},
	SYS_ACCEPT: {Nr: 202, Name: "accept", Status: SyscallEnosys, Errno: 38},
	SYS_CONNECT: {Nr: 203, Name: "connect", Status: SyscallEnosys, Errno: 38},
	SYS_GETSOCKNAME: {Nr: 204, Name: "getsockname", Status: SyscallEnosys, Errno: 38},
	SYS_GETPEERNAME: {Nr: 205, Name: "getpeername", Status: SyscallEnosys, Errno: 38},
	SYS_SENDTO: {Nr: 206, Name: "sendto", Status: SyscallEnosys, Errno: 38},
	SYS_RECVFROM: {Nr: 207, Name: "recvfrom", Status: SyscallEnosys, Errno: 38},
	SYS_SETSOCKOPT: {Nr: 208, Name: "setsockopt", Status: SyscallEnosys, Errno: 38},
	SYS_GETSOCKOPT: {Nr: 209, Name: "getsockopt", Status: SyscallEnosys, Errno: 38},
	SYS_SHUTDOWN: {Nr: 210, Name: "shutdown", Status: SyscallEnosys, Errno: 38},
	SYS_SENDMSG: {Nr: 211, Name: "sendmsg", Status: SyscallEnosys, Errno: 38},
	SYS_RECVMSG: {Nr: 212, Name: "recvmsg", Status: SyscallEnosys, Errno: 38},
	SYS_BRK: {Nr: 214, Name: "brk", Status: SyscallEnosys, Errno: 38},
	SYS_MUNMAP: {Nr: 215, Name: "munmap", Status: SyscallEnosys, Errno: 38},
	SYS_MREMAP: {Nr: 216, Name: "mremap", Status: SyscallEnosys, Errno: 38},
	SYS_CLONE: {Nr: 220, Name: "clone", Status: SyscallEnosys, Errno: 38},
	SYS_EXECVE: {Nr: 221, Name: "execve", Status: SyscallEnosys, Errno: 38},
	SYS_MMAP: {Nr: 222, Name: "mmap", Status: SyscallEnosys, Errno: 38},
	SYS_MPROTECT: {Nr: 226, Name: "mprotect", Status: SyscallEnosys, Errno: 38},
	SYS_MSYNC: {Nr: 227, Name: "msync", Status: SyscallEnosys, Errno: 38},
	SYS_MADVISE: {Nr: 233, Name: "madvise", Status: SyscallEnosys, Errno: 38},
	SYS_PERF_EVENT_OPEN: {Nr: 241, Name: "perf_event_open", Status: SyscallEnosys, Errno: 38},
	SYS_ACCEPT4: {Nr: 242, Name: "accept4", Status: SyscallEnosys, Errno: 38},
	SYS_WAIT4: {Nr: 260, Name: "wait4", Status: SyscallEnosys, Errno: 38},
	SYS_PRLIMIT64: {Nr: 261, Name: "prlimit64", Status: SyscallEnosys, Errno: 38},
	SYS_SETNS: {Nr: 268, Name: "setns", Status: SyscallEnosys, Errno: 38},
	SYS_RENAMEAT2: {Nr: 276, Name: "renameat2", Status: SyscallEnosys, Errno: 38},
	SYS_SECCOMP: {Nr: 277, Name: "seccomp", Status: SyscallRefused, Errno: 1},
	SYS_GETRANDOM: {Nr: 278, Name: "getrandom", Status: SyscallEnosys, Errno: 38},
	SYS_MEMFD_CREATE: {Nr: 279, Name: "memfd_create", Status: SyscallEnosys, Errno: 38},
	SYS_BPF: {Nr: 280, Name: "bpf", Status: SyscallEnosys, Errno: 38},
	SYS_USERFAULTFD: {Nr: 282, Name: "userfaultfd", Status: SyscallEnosys, Errno: 38},
	SYS_COPY_FILE_RANGE: {Nr: 285, Name: "copy_file_range", Status: SyscallEnosys, Errno: 38},
	SYS_STATX: {Nr: 291, Name: "statx", Status: SyscallEnosys, Errno: 38},
	SYS_PIDFD_SEND_SIGNAL: {Nr: 424, Name: "pidfd_send_signal", Status: SyscallEnosys, Errno: 38},
	SYS_IO_URING_SETUP: {Nr: 425, Name: "io_uring_setup", Status: SyscallEnosys, Errno: 38},
	SYS_PIDFD_OPEN: {Nr: 434, Name: "pidfd_open", Status: SyscallEnosys, Errno: 38},
	SYS_CLONE3: {Nr: 435, Name: "clone3", Status: SyscallEnosys, Errno: 38},
	SYS_CLOSE_RANGE: {Nr: 436, Name: "close_range", Status: SyscallEnosys, Errno: 38},
	SYS_OPENAT2: {Nr: 437, Name: "openat2", Status: SyscallEnosys, Errno: 38},
}

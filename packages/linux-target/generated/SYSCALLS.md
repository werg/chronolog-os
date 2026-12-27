# Chronolog OS Linux Generic System Call Table

<!-- AUTO-GENERATED from packages/linux-target/syscalls.json — DO NOT EDIT BY HAND. -->

- **ABI:** `linux-generic` (Linux `asm-generic/unistd.h`)
- **Page size:** 65536 bytes (64 KiB); file map offset granularity: 4096 bytes (4 KiB)
- **Summary:** 137 total (0 implemented, 130 planned, 5 `ENOSYS` on purpose, 2 refused with explicit errno)

| Nr | Name | Status | Chronolog Symbol / Errno | Category | Arguments | Notes |
|---:|---|---|---|---|---|---|
| 17 | `getcwd` | planned | `__chronolog_sys_getcwd` | fs | `buf`, `size` | Returns canonical working directory path |
| 19 | `eventfd2` | planned | `__chronolog_sys_eventfd2` | event | `initval`, `flags` | EFD_NONBLOCK, EFD_CLOEXEC, EFD_SEMAPHORE |
| 20 | `epoll_create1` | planned | `__chronolog_sys_epoll_create1` | event | `flags` | EPOLL_CLOEXEC supported |
| 21 | `epoll_ctl` | planned | `__chronolog_sys_epoll_ctl` | event | `epfd`, `op`, `fd`, `event` | EPOLL_CTL_ADD, EPOLL_CTL_DEL, EPOLL_CTL_MOD |
| 22 | `epoll_pwait` | planned | `__chronolog_sys_epoll_pwait` | event | `epfd`, `events`, `maxevents`, `timeout`, `sigmask`, `sigsetsize` | Deterministic readiness polling with optional signal mask |
| 23 | `dup` | planned | `__chronolog_sys_dup` | io | `oldfd` | Duplicate descriptor to lowest available fd |
| 24 | `dup3` | planned | `__chronolog_sys_dup3` | io | `oldfd`, `newfd`, `flags` | Duplicate descriptor with O_CLOEXEC; EINVAL if oldfd == newfd |
| 25 | `fcntl` | planned | `__chronolog_sys_fcntl` | io | `fd`, `cmd`, `arg` | F_DUPFD, F_DUPFD_CLOEXEC, F_GETFD/SETFD, F_GETFL/SETFL, F_GETLK/SETLK/SETLKW |
| 26 | `inotify_init1` | planned | `__chronolog_sys_inotify_init1` | event | `flags` | IN_NONBLOCK, IN_CLOEXEC |
| 27 | `inotify_add_watch` | planned | `__chronolog_sys_inotify_add_watch` | event | `fd`, `pathname`, `mask` | Watches drive and job filesystem events |
| 28 | `inotify_rm_watch` | planned | `__chronolog_sys_inotify_rm_watch` | event | `fd`, `wd` | Removes inotify watch descriptor |
| 29 | `ioctl` | planned | `__chronolog_sys_ioctl` | io | `fd`, `request`, `arg` | Linux termios/PTY/FIONBIO/FIONREAD ioctl numbers |
| 32 | `flock` | planned | `__chronolog_sys_flock` | fs | `fd`, `operation` | Advisory whole-file lock within job |
| 33 | `mknodat` | planned | `__chronolog_sys_mknodat` | fs | `dirfd`, `pathname`, `mode`, `dev` | S_IFIFO creates FIFO; block/char device nodes return EPERM |
| 34 | `mkdirat` | planned | `__chronolog_sys_mkdirat` | fs | `dirfd`, `pathname`, `mode` | Create directory honoring process umask |
| 35 | `unlinkat` | planned | `__chronolog_sys_unlinkat` | fs | `dirfd`, `pathname`, `flags` | Unlink file or AT_REMOVEDIR directory |
| 36 | `symlinkat` | planned | `__chronolog_sys_symlinkat` | fs | `target`, `newdirfd`, `linkpath` | Create symbolic link |
| 37 | `linkat` | planned | `__chronolog_sys_linkat` | fs | `olddirfd`, `oldpath`, `newdirfd`, `newpath`, `flags` | Create hard link |
| 38 | `renameat` | planned | `__chronolog_sys_renameat` | fs | `olddirfd`, `oldpath`, `newdirfd`, `newpath` | Rename path relative to directory descriptors |
| 39 | `umount2` | planned | `__chronolog_sys_umount2` | container | `target`, `flags` | For containers (LINUX_TARGET.md, part 3) |
| 40 | `mount` | planned | `__chronolog_sys_mount` | container | `source`, `target`, `fstype`, `flags`, `data` | For containers (LINUX_TARGET.md, part 3) |
| 41 | `pivot_root` | planned | `__chronolog_sys_pivot_root` | container | `new_root`, `put_old` | For containers (LINUX_TARGET.md, part 3) |
| 46 | `ftruncate` | planned | `__chronolog_sys_ftruncate` | fs | `fd`, `length` | 64-bit file length truncation |
| 48 | `faccessat` | planned | `__chronolog_sys_faccessat` | fs | `dirfd`, `pathname`, `mode` | Check path permissions |
| 49 | `chdir` | planned | `__chronolog_sys_chdir` | fs | `path` | Change current working directory |
| 50 | `fchdir` | planned | `__chronolog_sys_fchdir` | fs | `fd` | Change current working directory by fd |
| 51 | `chroot` | planned | `__chronolog_sys_chroot` | container | `path` | For containers (LINUX_TARGET.md, part 3) |
| 52 | `fchmod` | planned | `__chronolog_sys_fchmod` | fs | `fd`, `mode` | 9 permission bits; suid/sgid/sticky return ENOSYS |
| 53 | `fchmodat` | planned | `__chronolog_sys_fchmodat` | fs | `dirfd`, `pathname`, `mode`, `flags` | Change mode relative to dirfd |
| 54 | `fchownat` | planned | `__chronolog_sys_fchownat` | fs | `dirfd`, `pathname`, `owner`, `group`, `flags` | Succeeds for active user uid/gid; EPERM for other owners |
| 55 | `fchown` | planned | `__chronolog_sys_fchown` | fs | `fd`, `owner`, `group` | Succeeds for active user uid/gid; EPERM for other owners |
| 56 | `openat` | planned | `__chronolog_sys_openat` | fs | `dirfd`, `pathname`, `flags`, `mode` | Generic Linux O_* flags translated at kernel boundary |
| 57 | `close` | planned | `__chronolog_sys_close` | io | `fd` | Close file descriptor |
| 59 | `pipe2` | planned | `__chronolog_sys_pipe2` | io | `pipefd`, `flags` | 64 KiB pipe buffer; O_CLOEXEC and O_NONBLOCK |
| 61 | `getdents64` | planned | `__chronolog_sys_getdents64` | fs | `fd`, `dirp`, `count` | Emits Linux struct linux_dirent64 with DT_DIR=4, DT_REG=8 |
| 62 | `lseek` | planned | `__chronolog_sys_lseek` | io | `fd`, `offset`, `whence` | 64-bit offset reposition |
| 63 | `read` | planned | `__chronolog_sys_read` | io | `fd`, `buf`, `count` | Read from descriptor |
| 64 | `write` | planned | `__chronolog_sys_write` | io | `fd`, `buf`, `count` | Write to descriptor; raises SIGPIPE/EPIPE on broken pipe |
| 65 | `readv` | planned | `__chronolog_sys_readv` | io | `fd`, `iov`, `iovcnt` | Vectored read; wasm64 border marshals struct iovec |
| 66 | `writev` | planned | `__chronolog_sys_writev` | io | `fd`, `iov`, `iovcnt` | Vectored write; wasm64 border marshals struct iovec |
| 67 | `pread64` | planned | `__chronolog_sys_pread64` | io | `fd`, `buf`, `count`, `offset` | Positional read at 64-bit offset |
| 68 | `pwrite64` | planned | `__chronolog_sys_pwrite64` | io | `fd`, `buf`, `count`, `offset` | Positional write at 64-bit offset |
| 71 | `sendfile` | planned | `__chronolog_sys_sendfile` | io | `out_fd`, `in_fd`, `offset`, `count` | Zero-extra-user-copy transfer between fds |
| 72 | `pselect6` | planned | `__chronolog_sys_pselect6` | event | `nfds`, `readfds`, `writefds`, `exceptfds`, `timeout`, `sigmask` | Synchronous I/O multiplexing with signal mask |
| 73 | `ppoll` | planned | `__chronolog_sys_ppoll` | event | `fds`, `nfds`, `tmo_p`, `sigmask`, `sigsetsize` | Uses Linux POLLIN=1, POLLOUT=4, POLLERR=8, POLLHUP=16 |
| 74 | `signalfd4` | planned | `__chronolog_sys_signalfd4` | event | `ufd`, `user_mask`, `sizemask`, `flags` | Delivers blocked signals via readable fd (SFD_NONBLOCK, SFD_CLOEXEC) |
| 76 | `splice` | planned | `__chronolog_sys_splice` | io | `fd_in`, `off_in`, `fd_out`, `off_out`, `len`, `flags` | Pipe-to-fd or fd-to-pipe byte transfer |
| 78 | `readlinkat` | planned | `__chronolog_sys_readlinkat` | fs | `dirfd`, `pathname`, `buf`, `bufsiz` | Supports /proc/self/exe, /proc/self/cwd, /proc/self/fd/<n>, /dev/fd/<n> |
| 79 | `fstatat` | planned | `__chronolog_sys_fstatat` | fs | `dirfd`, `pathname`, `statbuf`, `flags` | Populates Linux generic 64-bit-time struct stat |
| 80 | `fstat` | planned | `__chronolog_sys_fstat` | fs | `fd`, `statbuf` | Populates Linux generic struct stat (pipes as S_IFIFO, devices with st_rdev) |
| 82 | `fsync` | planned | `__chronolog_sys_fsync` | fs | `fd` | Flush file state |
| 83 | `fdatasync` | planned | `__chronolog_sys_fdatasync` | fs | `fd` | Flush file data |
| 85 | `timerfd_create` | planned | `__chronolog_sys_timerfd_create` | event | `clockid`, `flags` | CLOCK_MONOTONIC, CLOCK_REALTIME, TFD_NONBLOCK, TFD_CLOEXEC |
| 86 | `timerfd_settime` | planned | `__chronolog_sys_timerfd_settime` | event | `ufd`, `flags`, `utmr`, `otmr` | Arm or disarm deterministic timerfd |
| 87 | `timerfd_gettime` | planned | `__chronolog_sys_timerfd_gettime` | event | `ufd`, `otmr` | Query remaining time on timerfd |
| 88 | `utimensat` | planned | `__chronolog_sys_utimensat` | fs | `dirfd`, `pathname`, `times`, `flags` | 64-bit nanosecond file timestamps |
| 90 | `capget` | planned | `__chronolog_sys_capget` | container | `header`, `data` | For containers (LINUX_TARGET.md, part 3) |
| 91 | `capset` | planned | `__chronolog_sys_capset` | container | `header`, `data` | For containers (LINUX_TARGET.md, part 3) |
| 93 | `exit` | planned | `__chronolog_sys_exit` | process | `error_code` | Terminate calling thread |
| 94 | `exit_group` | planned | `__chronolog_sys_exit_group` | process | `error_code` | Terminate all threads in process |
| 95 | `waitid` | planned | `__chronolog_sys_waitid` | process | `which`, `upid`, `infop`, `options`, `ru` | P_PID, P_PGID, P_ALL, P_PIDFD with WEXITED/WNOHANG/WNOWAIT |
| 96 | `set_tid_address` | planned | `__chronolog_sys_set_tid_address` | process | `tidptr` | Sets clear_child_tid pointer and returns caller TID |
| 97 | `unshare` | planned | `__chronolog_sys_unshare` | container | `flags` | For containers (LINUX_TARGET.md, part 3) |
| 98 | `futex` | planned | `__chronolog_sys_futex` | sync | `uaddr`, `futex_op`, `val`, `timeout`, `uaddr2`, `val3` | FUTEX_WAIT, FUTEX_WAKE, FUTEX_WAIT_BITSET, FUTEX_WAKE_BITSET, FUTEX_PRIVATE_FLAG |
| 101 | `nanosleep` | planned | `__chronolog_sys_nanosleep` | time | `req`, `rem` | Deterministic kernel sleep |
| 113 | `clock_gettime` | planned | `__chronolog_sys_clock_gettime` | time | `clockid`, `tp` | CLOCK_REALTIME, CLOCK_MONOTONIC, CLOCK_PROCESS_CPUTIME_ID, CLOCK_THREAD_CPUTIME_ID |
| 114 | `clock_getres` | planned | `__chronolog_sys_clock_getres` | time | `clockid`, `res` | Clock resolution query |
| 115 | `clock_nanosleep` | planned | `__chronolog_sys_clock_nanosleep` | time | `clockid`, `flags`, `req`, `rem` | Supports TIMER_ABSTIME |
| 117 | `ptrace` | refused | `EPERM` | security | `request`, `pid`, `addr`, `data` | Refused with EPERM (Part 3): Cross-process memory/register tracing is refused by Chronolog OS sandbox security policy |
| 129 | `kill` | planned | `__chronolog_sys_kill` | signal | `pid`, `sig` | Send signal to process or process group within job |
| 130 | `tkill` | planned | `__chronolog_sys_tkill` | signal | `tid`, `sig` | Send signal to thread |
| 131 | `tgkill` | planned | `__chronolog_sys_tgkill` | signal | `tgid`, `tid`, `sig` | Send signal to thread in thread group |
| 132 | `sigaltstack` | planned | `__chronolog_sys_sigaltstack` | signal | `ss`, `old_ss` | Alternate signal stack query/configure |
| 133 | `rt_sigsuspend` | planned | `__chronolog_sys_rt_sigsuspend` | signal | `mask`, `sigsetsize` | Wait for unblocked signal |
| 134 | `rt_sigaction` | planned | `__chronolog_sys_rt_sigaction` | signal | `sig`, `act`, `oact`, `sigsetsize` | Install/query Linux signal handler |
| 135 | `rt_sigprocmask` | planned | `__chronolog_sys_rt_sigprocmask` | signal | `how`, `set`, `oldset`, `sigsetsize` | Per-thread signal mask |
| 136 | `rt_sigpending` | planned | `__chronolog_sys_rt_sigpending` | signal | `set`, `sigsetsize` | Query pending signals |
| 137 | `rt_sigtimedwait` | planned | `__chronolog_sys_rt_sigtimedwait` | signal | `uthese`, `uinfo`, `uts`, `sigsetsize` | Synchronously wait for queued signal with timeout |
| 154 | `setpgid` | planned | `__chronolog_sys_setpgid` | process | `pid`, `pgid` | Set process group ID |
| 155 | `getpgid` | planned | `__chronolog_sys_getpgid` | process | `pid` | Get process group ID |
| 156 | `getsid` | planned | `__chronolog_sys_getsid` | process | `pid` | Get session ID |
| 157 | `setsid` | planned | `__chronolog_sys_setsid` | process | — | Create new session and process group |
| 160 | `uname` | planned | `__chronolog_sys_uname` | process | `buf` | Returns sysname=Linux, machine=wasm32 (or wasm64) |
| 161 | `sethostname` | planned | `__chronolog_sys_sethostname` | container | `name`, `len` | For containers (LINUX_TARGET.md, part 3) |
| 165 | `getrusage` | planned | `__chronolog_sys_getrusage` | time | `who`, `usage` | Deterministic CPU work times from CLOCK_PROCESS_CPUTIME_ID |
| 166 | `umask` | planned | `__chronolog_sys_umask` | fs | `mask` | Default 022, inherited across exec/fork |
| 167 | `prctl` | planned | `__chronolog_sys_prctl` | process | `option`, `arg2`, `arg3`, `arg4`, `arg5` | PR_SET_NAME, PR_GET_NAME (thread names), PR_SET_PDEATHSIG; PR_SET_SECCOMP refused with EPERM |
| 172 | `getpid` | planned | `__chronolog_sys_getpid` | process | — | Returns process ID |
| 173 | `getppid` | planned | `__chronolog_sys_getppid` | process | — | Returns parent process ID |
| 174 | `getuid` | planned | `__chronolog_sys_getuid` | process | — | Returns active user ID |
| 175 | `geteuid` | planned | `__chronolog_sys_geteuid` | process | — | Returns effective user ID |
| 176 | `getgid` | planned | `__chronolog_sys_getgid` | process | — | Returns active group ID |
| 177 | `getegid` | planned | `__chronolog_sys_getegid` | process | — | Returns effective group ID |
| 178 | `gettid` | planned | `__chronolog_sys_gettid` | process | — | Returns thread ID |
| 198 | `socket` | planned | `__chronolog_sys_socket` | net | `domain`, `type`, `protocol` | AF_UNIX and AF_INET loopback; SOCK_NONBLOCK and SOCK_CLOEXEC |
| 199 | `socketpair` | planned | `__chronolog_sys_socketpair` | net | `domain`, `type`, `protocol`, `sv` | Connected AF_UNIX socket pair |
| 200 | `bind` | planned | `__chronolog_sys_bind` | net | `sockfd`, `addr`, `addrlen` | Bind Unix path or 127.0.0.1 loopback address |
| 201 | `listen` | planned | `__chronolog_sys_listen` | net | `sockfd`, `backlog` | Mark stream socket as passive |
| 202 | `accept` | planned | `__chronolog_sys_accept` | net | `sockfd`, `addr`, `addrlen` | Accept connection |
| 203 | `connect` | planned | `__chronolog_sys_connect` | net | `sockfd`, `addr`, `addrlen` | Connect socket |
| 204 | `getsockname` | planned | `__chronolog_sys_getsockname` | net | `sockfd`, `addr`, `addrlen` | Get bound socket address |
| 205 | `getpeername` | planned | `__chronolog_sys_getpeername` | net | `sockfd`, `addr`, `addrlen` | Get connected peer address |
| 206 | `sendto` | planned | `__chronolog_sys_sendto` | net | `sockfd`, `buf`, `len`, `flags`, `dest_addr`, `addrlen` | Send socket bytes |
| 207 | `recvfrom` | planned | `__chronolog_sys_recvfrom` | net | `sockfd`, `buf`, `len`, `flags`, `src_addr`, `addrlen` | Receive socket bytes |
| 208 | `setsockopt` | planned | `__chronolog_sys_setsockopt` | net | `sockfd`, `level`, `optname`, `optval`, `optlen` | Configure socket option |
| 209 | `getsockopt` | planned | `__chronolog_sys_getsockopt` | net | `sockfd`, `level`, `optname`, `optval`, `optlen` | Query socket option |
| 210 | `shutdown` | planned | `__chronolog_sys_shutdown` | net | `sockfd`, `how` | SHUT_RD, SHUT_WR, SHUT_RDWR |
| 211 | `sendmsg` | planned | `__chronolog_sys_sendmsg` | net | `sockfd`, `msg`, `flags` | Supports SCM_RIGHTS; wasm64 border marshals struct msghdr and iovecs |
| 212 | `recvmsg` | planned | `__chronolog_sys_recvmsg` | net | `sockfd`, `msg`, `flags` | Supports SCM_RIGHTS; wasm64 border marshals struct msghdr and iovecs |
| 214 | `brk` | planned | `__chronolog_sys_brk` | memory | `addr` | Linear memory heap break |
| 215 | `munmap` | planned | `__chronolog_sys_munmap` | memory | `addr`, `length` | Unmap memory region |
| 216 | `mremap` | planned | `__chronolog_sys_mremap` | memory | `old_address`, `old_size`, `new_size`, `flags`, `new_address` | Resize or relocate mapping (MREMAP_MAYMOVE, MREMAP_FIXED) |
| 220 | `clone` | planned | `__chronolog_sys_clone` | process | `flags`, `stack`, `parent_tid`, `tls`, `child_tid` | Process fork / thread creation |
| 221 | `execve` | planned | `__chronolog_sys_execve` | process | `pathname`, `argv`, `envp` | Replace process image; refuses non-Wasm foreign ELF binaries with ENOEXEC |
| 222 | `mmap` | planned | `__chronolog_sys_mmap` | memory | `addr`, `length`, `prot`, `flags`, `fd`, `offset` | 64 KiB pages, 4 KiB file offsets, MAP_FIXED supported; W+X (PROT_WRITE|PROT_EXEC) refused with EACCES/ENOTSUP |
| 226 | `mprotect` | planned | `__chronolog_sys_mprotect` | memory | `addr`, `len`, `prot` | Refuses PROT_WRITE|PROT_EXEC (W^X enforcement) |
| 227 | `msync` | planned | `__chronolog_sys_msync` | memory | `addr`, `length`, `flags` | Synchronize shared file mapping |
| 233 | `madvise` | planned | `__chronolog_sys_madvise` | memory | `addr`, `length`, `advice` | MADV_DONTNEED zeroes anonymous pages immediately so Linux allocators behave identically |
| 241 | `perf_event_open` | enosys | `ENOSYS` | security | `attr`, `pid`, `cpu`, `group_fd`, `flags` | ENOSYS on purpose (Part 3): Hardware performance counters are unavailable in deterministic WebAssembly execution |
| 242 | `accept4` | planned | `__chronolog_sys_accept4` | net | `sockfd`, `addr`, `addrlen`, `flags` | Accept with SOCK_NONBLOCK and SOCK_CLOEXEC |
| 260 | `wait4` | planned | `__chronolog_sys_wait4` | process | `pid`, `wstatus`, `options`, `rusage` | Wait for child process and optionally collect rusage |
| 261 | `prlimit64` | planned | `__chronolog_sys_prlimit64` | process | `pid`, `resource`, `new_limit`, `old_limit` | Get/set 64-bit resource limits |
| 268 | `setns` | planned | `__chronolog_sys_setns` | container | `fd`, `nstype` | For containers (LINUX_TARGET.md, part 3) |
| 276 | `renameat2` | planned | `__chronolog_sys_renameat2` | fs | `olddirfd`, `oldpath`, `newdirfd`, `newpath`, `flags` | Supports RENAME_NOREPLACE and RENAME_EXCHANGE |
| 277 | `seccomp` | refused | `EPERM` | security | `operation`, `flags`, `args` | Refused with EPERM (Part 3): BPF seccomp filters are refused; Chronolog OS enforces WebAssembly capability isolation at admission |
| 278 | `getrandom` | planned | `__chronolog_sys_getrandom` | io | `buf`, `buflen`, `flags` | Deterministic kernel-seeded randomness across replicas |
| 279 | `memfd_create` | planned | `__chronolog_sys_memfd_create` | memory | `name`, `flags` | Anonymous memory-backed file descriptor (MFD_CLOEXEC) |
| 280 | `bpf` | enosys | `ENOSYS` | security | `cmd`, `attr`, `size` | ENOSYS on purpose (Part 3): Kernel eBPF bytecode loading is not implemented in Chronolog OS |
| 282 | `userfaultfd` | enosys | `ENOSYS` | memory | `flags` | ENOSYS on purpose (Part 3): User-space page-fault handling is unavailable in WebAssembly linear memory |
| 285 | `copy_file_range` | planned | `__chronolog_sys_copy_file_range` | io | `fd_in`, `off_in`, `fd_out`, `off_out`, `len`, `flags` | In-kernel range copy between two regular files |
| 291 | `statx` | planned | `__chronolog_sys_statx` | fs | `dirfd`, `pathname`, `flags`, `mask`, `statxbuf` | Extended file metadata query with 64-bit timestamps |
| 424 | `pidfd_send_signal` | planned | `__chronolog_sys_pidfd_send_signal` | process | `pidfd`, `sig`, `info`, `flags` | Race-free signal delivery via pidfd |
| 425 | `io_uring_setup` | enosys | `ENOSYS` | event | `entries`, `params` | ENOSYS on purpose (Part 3): io_uring is intentionally unimplemented; programs fall back to epoll/poll |
| 434 | `pidfd_open` | planned | `__chronolog_sys_pidfd_open` | process | `pid`, `flags` | Pollable process descriptor (PIDFD_NONBLOCK) |
| 435 | `clone3` | enosys | `ENOSYS` | process | `cl_args`, `size` | ENOSYS on purpose (Part 3): clone3 is intentionally unimplemented; programs fall back to clone/fork/posix_spawn |
| 436 | `close_range` | planned | `__chronolog_sys_close_range` | io | `first`, `last`, `flags` | Bulk close or CLOSE_RANGE_CLOEXEC over [first, last] |
| 437 | `openat2` | planned | `__chronolog_sys_openat2` | fs | `dirfd`, `pathname`, `how`, `size` | Extended openat with RESOLVE_BENEATH / RESOLVE_IN_ROOT / RESOLVE_NO_SYMLINKS |

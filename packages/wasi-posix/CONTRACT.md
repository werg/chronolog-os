# libchronolog-posix contract

`libchronolog-posix` gives C programs built for `wasm32-wasip1` the Unix process and terminal
interfaces that Chronolog's `wasi-proc-v3` runtime implements in its `wasi_ext` imports. It is a
static library plus headers layered over wasi-libc. It adds no emulation of its own: every pipe,
child, terminal mode and signal is runtime state, checkpointed with the process.

## Building and linking

```sh
nix build .#wasi-posix          # $out/include, $out/lib/libchronolog-posix.a
nix build .#wasi-posix-ncurses  # ncurses 6.6 with compiled-in terminfo, linked against it
```

Compile with the headers ahead of wasi-libc's and link the library before the libc:

```sh
wasm32-unknown-wasip1-cc -isystem $POSIX/include ... -L$POSIX/lib -lchronolog-posix
```

- The headers replace wasi-libc's placeholders: `termios.h`, `sys/wait.h`, `spawn.h`, `paths.h`,
  and a `sigset_t` with a bit per signal (`__typedef_sigset_t.h`, musl's layout). `signal.h`,
  `unistd.h`, `stdio.h`, `stdlib.h`, `fcntl.h` `sys/stat.h` and `sys/ioctl.h` add declarations and include
  wasi-libc's header with `#include_next`. Including `signal.h` defines `_WASI_EMULATED_SIGNAL`.
- The library replaces wasi-libc's `fcntl` (adds `F_DUPFD`, close-on-exec), `fstat` (pipes), and `open`,
  `openat` and `creat` (creation modes, `O_CLOEXEC`), and what all of its opens come down to, so that a
  program that closed descriptor 3 or has a file there still opens files (`openat.c`). The runtime keeps the process's
  directory, so `getcwd` has no links and `..` in it and follows a directory that is renamed. It also calls a `main` with `envp`, for which
  wasi-libc traps.
- New declarations: `pwd.h`, `grp.h`, `netdb.h`, `net/if.h`, `sys/socket.h`, `syslog.h`, `sys/resource.h`,
  `sched.h`, `ftw.h`, `utmpx.h`, `wordexp.h`, `libintl.h`, `mntent.h`, `err.h`'s functions and others. A
  function here does what this system can do or fails with an errno ("What is missing").
- `fchdir` goes to the directory that a descriptor has open, whatever its name is now.
- `readlink` of `/proc/self/fd/<n>` and `/dev/fd/<n>` answers the path of what descriptor `n` has open, where the program
  links `__chronolog_fd_path` in (a reference to it is enough) and the kernel has no such link.
  `ENOENT` for a descriptor that is closed, a pipe or socket, a file removed or renamed since, and one inherited through
  `exec` or `posix_spawn`: the noted paths are the process's memory, which only `fork` passes on.
- `malloc` keeps blocks of up to 512 bytes by their size, and the others are dlmalloc's. A program with a `malloc` of its own keeps it.
- `struct rusage` is whole; `getrusage`, `wait3` and `wait4` set what is not measured to 0. `getrusage` needs
  `-lwasi-emulated-process-clocks`, as wasi-libc's does.
- `libchronolog-posix-base.a` is the library without the `--wrap` targets. A program that links an archive whole takes this one, as Python's interpreter does.
- The library defines `signal`, `raise`, `getpid` and `ioctl`, so do not link
  `-lwasi-emulated-getpid`. `-lwasi-emulated-signal` is only needed for `psignal`/`strsignal`.
- The library interposes wasi-libc's Preview 1 imports for `fd_read`, `fd_write`, `fd_close`, `fd_renumber` and
  `poll_oneoff` by defining `__imported_wasi_snapshot_preview1_*`. Link it as an archive so the
  linker takes these definitions; a program that defines them itself must not use this library.
- Wasm exception handling (`-mllvm -wasm-enable-sjlj` for `setjmp`/`longjmp`, and C++ exceptions)
  is lowered to plain Wasm by the runtime for main programs, dynamically loaded side modules, and
  resumable proc-tree jobs alike.
- `wasi-ports` and the auto-porter add the two flags through the cross compiler's
  `extra-libs`/include hook; nothing else is needed per package.

## Admission profile

A module that uses the library imports these functions, and no program may import others
(`POSIX_IMPORTS`, checked by `scripts/validate-wasi-abi.ts`):

| Import | Pulled in by |
| --- | --- |
| `wasi_ext.pipe`, `wasi_ext.dup2` | `pipe`, `pipe2`, `dup`, `dup2`, `dup3`, `fcntl(F_DUPFD)` |
| `wasi_ext.posix_spawn`, `wasi_ext.waitpid` | `posix_spawn*`, `wait*`, `popen`, `system` |
| `wasi_ext.proc_exec` | `exec*` |
| `wasi_ext.fork` | `fork`, `vfork` |
| `wasi_ext.fd_stat`, `wasi_ext.path_stat` | `fstat`, `stat`, `lstat`, `fstatat`, `access`, `faccessat` |
| `wasi_ext.path_chmod`, `wasi_ext.fd_chmod` | `chmod`, `fchmod`, `fchmodat` |
| `wasi_ext.fd_lock` | `flock`, `lockf`, `fcntl` |
| `wasi_ext.proc_ids` | `getpid`, `getppid`, `kill` |
| `wasi_ext.sig_next` | the read and poll hooks (signal delivery), so nearly every program |
| `wasi_ext.proc_kill`, `wasi_ext.sig_catch` | the same, `kill`, `raise`, `sigaction`, `sigprocmask` |
| `wasi_ext.tty_get`, `wasi_ext.tty_set` | `tcgetattr`, `tcsetattr`, `ioctl`, `ttyname` |
| `wasi_ext.map_shared`, `wasi_ext.map_move`, `wasi_ext.munmap`, `wasi_ext.mprotect`, `wasi_ext.msync` | `mmap` (`MAP_SHARED`), `mremap`, `munmap`, `mprotect`, `msync`, `shm_open`, `memfd_create` |
| `wasi_ext.futex_wait`, `wasi_ext.futex_wake`, `wasi_ext.thread_exit`, `wasi_ext.thread_interrupt` | `pthread_*`, mutexes, condition variables, semaphores (`wasm32-wasip1-threads`) |
| `wasi_ext.sock_open`, `wasi_ext.sock_pair`, `wasi_ext.sock_bind`, `wasi_ext.sock_connect`, `wasi_ext.sock_listen`, `wasi_ext.sock_accept`, `wasi_ext.sock_shutdown`, `wasi_ext.sock_name`, `wasi_ext.sock_send`, `wasi_ext.sock_recv`, `wasi_ext.sock_send_fds`, `wasi_ext.sock_recv_fds` | `socket`, `socketpair`, `bind`, `connect`, `listen`, `accept`, `shutdown`, `getsockname`, `getpeername`, `send*`, `recv*`, `sendmsg`/`recvmsg` (`SCM_RIGHTS`) |

The linker keeps only the objects a program uses, so a program grants only what it imports.
Preview 1 `poll_oneoff` and `clock_time_get` come with the read hook. Programs compiled for
`wasm32-wasip1-threads` have their thread primitives lowered by the runtime (`loweredProgram`) before
admission.

## Runtime requirements

- `wasi-proc-v3` from Chronolog with `chronolog-tty/v1` (`tty_get`, `tty_set`, `sig_next`,
  `proc_ids`, spawn actions 3 and 4, growable pipes, `poll_oneoff`). See Chronolog's
  `docs/WASI_PROCESSES.md`.
- Commands are packages: a spawned program is `/pkg/<name>`. `/bin/x`, `/usr/bin/x`,
  `/usr/local/bin/x`, `/sbin/x` and `/usr/sbin/x` map to `/pkg/x`; a bare name (`posix_spawnp`,
  `execvp`) is looked up in `/pkg` whatever `PATH` says. Any other path names a Wasm program file,
  such as `./hello` after `cc hello.c -o hello`: a relative one starts from the child's directory
  (after its `addchdir` actions), a missing file is `ENOENT` and a file that is not Wasm `ENOEXEC`.
- `system` and `popen` run `/pkg/sh -c` (`_PATH_BSHELL`): install the `chronolog-shell` package
  as `sh`. Without it, `system` returns status 127 and `popen` streams read nothing and close with 127.
- The terminal of a job is that of a proc-tree process spawned with `tty`. A batch run has none (`isatty` is 0, and
  terminal calls answer `ENOTTY`), but its programs can open pseudo-terminals as any other.

## Processes

The processes of a one-shot run, and those of a long-running program, take turns in a fixed order
(Chronolog's docs/WASI_PROCESSES.md, "Who runs"): a child runs beside its parent, and each waits for the
other at pipes and in `waitpid`. It runs on the parent's remaining fuel, with a copy of the parent's
descriptor table, and the following is exact:

- `waitpid` waits for the child. With `WNOHANG` it answers 0 while the child lives. Stop or
  continue reports never occur. `waitpid(-1)`/`wait` take the child that ended first; a PID that is
  not an unreaped child is `ECHILD`. A process holds at most 128 unreaped children (4096 under
  `posix-processes-v1`): past that
  `posix_spawn` (and `popen`, `system`) fails with `EAGAIN` before the child runs, so no child is
  ever dropped from `wait`.
- A pipe holds 64 KiB, as on Linux, and its ends wait unless `O_NONBLOCK` is set. In a one-shot run a
  wait that nothing can end is `EDEADLK`; a long-running program goes on waiting, as a signal can still come.
- `fstat` reports pipe ends as `S_IFIFO`; Preview 1 itself has no FIFO type.
- `mkfifo`, and `mknod` with `S_IFIFO`, make a FIFO. `open` waits for the other side unless it gets `O_NONBLOCK`, and a signal
  ends that wait as any other. It joins the processes of one job: another run finds the name, and nobody at the other side.
  Other kinds of nodes are `EPERM`, as for any user who is not the administrator.
- `inotify_init1`, `inotify_add_watch` and `inotify_rm_watch` (`<sys/inotify.h>`) watch files and directories as on Linux: what the programs of a job do, and in a
  long-running job also what others change on the drive. `IN_EXCL_UNLINK` changes nothing. The runtime's side: `watch_open`, `watch_add`, `watch_remove`.
- `popen` starts the command when called.
- `exec*` puts the new program in the process's place: its PID, parent, children and descriptors stay (but for the
  close-on-exec ones), its memory goes, with stdio buffers and `atexit` handlers as exec has it. A failed exec returns -1.
  The new program doesn't know the children that the old one didn't wait for: `wait` answers it `ECHILD`.
- `posix_spawn_file_actions_addopen` opens the file in the parent, in a slot above every
  descriptor the actions name, and moves it into the child's slot, so the actions apply in their
  order; `addchdir_np` sets the child's starting directory, which must exist and be a directory
  when the spawn runs (else `ENOENT` or `ENOTDIR`, as the child's chdir would fail). Close-on-exec descriptors
  (`FD_CLOEXEC`, `F_DUPFD_CLOEXEC`, `pipe2` and `dup3` with `O_CLOEXEC`) are closed in the child by the runtime, which keeps the flag.
  `O_CLOEXEC` is a flag of its own here (wasi-libc's is 0), and `open` honors it. A close action for a
  descriptor the child does not have (never open, or closed by an earlier action) succeeds, as in
  glibc and musl. Spawn attributes that need
  schedulers are `ENOTSUP`. `POSIX_SPAWN_SETPGROUP` and `POSIX_SPAWN_SETSID` work.
- `setpgid`, `setsid`, `getpgid`, `getsid`, `tcsetpgrp` and `tcgetpgrp` are Linux's. Children are born into their parent's group,
  whose signals reach them too: `kill(0)`, `kill(-group)`, and at a terminal Ctrl-C, which goes to the group there.
  A process in the background that reads the terminal stops (SIGTTIN), and one that sets it does (SIGTTOU), unless it
  ignores or blocks the signal. `waitpid` knows groups, `WUNTRACED` and `WCONTINUED`.
- `fork` copies the process and its calling thread; the child goes on first. `vfork` is `fork`. A one-shot run needs a descriptor with
  `processes: 'posix-processes-v1'` for them, and answers `ENOSYS` without it.
- A file that starts with `#!` runs its interpreter with the line's one argument, the script's path
  and the script's arguments: the runtime does it. It must be executable (`EACCES`). Another file that is not Wasm is `ENOEXEC`,
  and `execvp` and `posix_spawnp` give that one to the shell.
- A child's arguments, and its environment, may take 2 MiB each. Other runs than the above refuse
  more than 64 KiB (`EINVAL`).

## Signals

Handlers live in the process's memory. The runtime keeps which signals it catches and ignores, what each thread blocks and what waits.
A started program has the caller's blocked and ignored signals, and none of its handlers. A run without
`processes: 'posix-processes-v1'` has no masks, and nothing to inherit.

- Signals reach a process from its terminal (`ISIG`: `^C` SIGINT, `^\` SIGQUIT, `^Z` SIGTSTP) and
  from proc-tree `signal` and `resize` (SIGWINCH). The library takes them with `sig_next` when the
  process would wait, in a terminal read or a poll, and runs handlers before the call continues. A
  handler installed without `SA_RESTART` makes the interrupted call fail with `EINTR`; `signal()`
  installs handlers with `SA_RESTART`, as glibc does. A process that computes without waiting sees
  its signals at its next wait: the runtime cannot interrupt a quantum.
- `raise`, and `kill` of the process's own PID (or 0, -1, its group), deliver at once.
- `kill` of another process of the job works at the call: one that neither handles, ignores nor blocks the signal ends there, even
  while it computes. One with a handler runs it at its next wait. Other PIDs are `ESRCH`. `kill(-1)` reaches
  all but the caller and the job's first process.
- A handler runs as soon as the process waits, or at once where it waits already: in `read`, `write`, `waitpid`, a poll or a sleep.
  The call then goes on (`SA_RESTART`) or fails with `EINTR`.
- Default actions: SIGCHLD, SIGURG, SIGWINCH and SIGCONT are ignored; SIGSTOP, SIGTSTP, SIGTTIN and SIGTTOU stop the
  process until SIGCONT (the runtime does both, also while the process computes); every other signal ends the process,
  and the parent's `waitpid` reads it (`WIFSIGNALED`; a shell prints 128 + signal). SIGKILL and SIGSTOP cannot be caught. `abort` raises SIGABRT, runs a
  handler, and ends the process (134 in a shell) also if the handler returns.
- SIGPIPE: a write to a pipe whose readers are gone raises SIGPIPE, then fails with `EPIPE` if
  the process survives. The default action ends the process (141 in a shell).
- `sigaction` honors `sa_mask`, `SA_NODEFER`, `SA_RESETHAND`, `SA_RESTART` and `SA_SIGINFO`
  (`si_signo` and `si_code` are set). `sigprocmask`, `pthread_sigmask`, `sigpending` and
  `siginterrupt` work as on Linux, the masks for each thread. `sigsuspend`, `sigpause` and `pause` return once a
  handler has run, and `sigwait` takes a signal without its handler; with no signal pending and no terminal to send one they fail with `EDEADLK` instead of
  waiting for ever. There are no real-time signal queues.
- `alarm`, `ualarm`, `setitimer` (`ITIMER_REAL`, `ITIMER_VIRTUAL`, `ITIMER_PROF`) and POSIX per-process timers (`timer_create`, `timer_settime`, `timer_gettime`, `timer_delete`, `timer_getoverrun`) run on the library's detached timer thread (and check CPU timers synchronously on timer/signal queries). `ITIMER_REAL` uses `CLOCK_MONOTONIC`; `ITIMER_VIRTUAL` and `ITIMER_PROF` use `CLOCK_PROCESS_CPUTIME_ID`. `sigwaitinfo` and `sigtimedwait` wait for signals with optional nanosecond timeouts. `fork`'s child has no timers.
- `CLOCK_PROCESS_CPUTIME_ID`, `CLOCK_THREAD_CPUTIME_ID`, `clock_getcpuclockid`, and `pthread_getcpuclockid` report deterministic CPU work time (excluding sleeps); `getrusage(RUSAGE_SELF)` uses `CLOCK_PROCESS_CPUTIME_ID`.
- `sigsetjmp`/`siglongjmp` keep the mask in the `jmp_buf` when `savemask` is nonzero, and a
  handler left by `siglongjmp` counts as ended (host signals keep arriving however often a
  handler jumps back to a prompt). A handler left by a plain `longjmp` counts as ended once
  the program delivers a signal again from a frame at or above the one that ran it; `longjmp`
  leaves the signal blocked, as on Linux. They use wasi-libc's `setjmp`, so callers compile with
  `-mllvm -wasm-enable-sjlj`, as for `setjmp`.

## Terminal

The terminal and its mode belong to the runtime; `tcsetattr` changes how the runtime processes
input and output from then on.

- `tcgetattr`/`tcsetattr` (`TCSANOW`, `TCSADRAIN`, `TCSAFLUSH`), `cfmakeraw`, `cfget*`/`cfset*`,
  `tcflush`, `tcdrain`, and `ioctl` `TCGETS`/`TCSETS*` use Linux `struct termios` numbering.
- Canonical mode delivers complete lines after `VERASE`, `VWERASE`, `VKILL` and `VEOF` editing;
  `VEOF` on an empty line is end of file. Echo, `ECHOCTL`, `ECHOE`/`ECHOK`/`ECHOKE`, `ICRNL`,
  `INLCR`, `IGNCR`, `ISTRIP`, `OPOST`/`ONLCR`/`OCRNL` and `ISIG` behave as on Linux. Raw mode
  delivers each byte; `VMIN` 0 makes reads return at once. `VTIME`, `VLNEXT`, `VREPRINT`, flow
  control and baud rates have no effect.
- A read with nothing to deliver suspends the process until input arrives, unless `O_NONBLOCK`
  is set. `poll`/`select` on the terminal wait the same way, until input or the timeout.
- `ioctl(TIOCGWINSZ)` returns the terminal's current size, which changes on proc-tree `resize`
  (with SIGWINCH). `TIOCSWINSZ` of the job's terminal succeeds only with the current size (`EPERM` otherwise), since
  its window has it; that of a pseudo-terminal sets it from either side. `COLUMNS` and `LINES` are not set.
- `isatty` is true for the terminal's descriptors; `ttyname` and `ctermid` return `/dev/tty`,
  which `open` gives as another descriptor of the terminal.
- Pseudo-terminals: `posix_openpt` (`/dev/ptmx`), `grantpt`, `unlockpt`, `ptsname`, `openpty`, `forkpty`, `login_tty`,
  `TIOCSCTTY` and `TIOCNOTTY`. The leader of a session without a terminal gets the one it opens by its name
  (`/dev/pts/<n>`), except with `O_NOCTTY`. `tests/pty-test.c` prints here what it prints on Linux.
- What differs: `SA_NOCLDSTOP` has no effect, and a process that takes SIGTTIN with a handler gets `EIO` from the read.
- ncurses: `wasi-posix-ncurses` compiles in `xterm-256color`, `xterm`, `vt100`, `linux` and
  `dumb` (`--with-fallbacks`, no terminfo database); proc-tree sets `TERM=xterm-256color`.

## Identity and directories

`getpid` and `getppid` are the runtime's PIDs (the first process is 1, its children 2 and up).
`getpgrp`/`getpgid` equal the PID. `getlogin` returns `LOGNAME` or `USER` (the OS sets `USER` to
the account running the command), else fails with `ENXIO`. `tmpnam` names a file in `P_tmpdir`
(`/tmp`) from the PID and a counter in base 36, skipping names that exist; a name always fits
wasi-libc's `L_tmpnam` (20). A run begins in `/`, and its first program goes to the directory that `PWD`
names, before `main`. A started program begins in the directory of the one that starts it. After that `PWD` is a variable like any
other: shells set it, and `getcwd` does not read it.

## Accounts and network

There is one account, an ordinary user: user ID `UID` from the environment (1001 without it), group
1000. It owns every file (`stat`), and is named by `LOGNAME` or `USER` with the home directory `HOME`.
`getpwnam`, `getpwuid`, `getgrnam` and `getgrgid` find it and nobody else; with neither variable set
they find nobody. `chown` to that account succeeds and to another is `EPERM`, as are `setuid` and the
rest.

There is no network. `getaddrinfo` and `gethostbyname` know `localhost`, the machine's own name and numbers; for another name they fail as on Linux
without a network, with `EAI_AGAIN` and `TRY_AGAIN`. `getservbyname` knows a few common services.

## Sockets

`socket` and the calls on it reach the processes of the same job: Unix sockets, and TCP and UDP on `127.0.0.1` (`INADDR_ANY` means
that too). `AF_INET6` is `EAFNOSUPPORT`, another address `ENETUNREACH`, or `EADDRNOTAVAIL` for `bind`.

- A stream is connected at once, before it is accepted. A blocking `connect` waits where as many wait as `listen` allows.
- `bind` to a path makes a file there, as on Linux, and `connect` finds the socket by what is in it: a path that was removed or
  renamed behaves accordingly. `stat` calls it a socket; a tool of the OS that is not built with this library calls it a file. Names that begin with a zero byte have no file.
- A UDP datagram arrives, in order, or `sendto` waits for room. One for a port that nobody has is lost; a connected socket hears of it at
  once, as `ECONNREFUSED`.
- Over TCP the first write after the other side closed succeeds and is lost, and the next is `EPIPE`; elsewhere already the first is.
- `poll` and `select` report an end whose other side is gone as Linux does, also the writing end of a pipe that is only watched for
  reading (`POLLERR`), which is how event loops notice that a child ended.
- `MSG_PEEK`, `MSG_DONTWAIT`, `MSG_WAITALL` and `MSG_NOSIGNAL` work. `SO_ERROR` and `SO_TYPE` say how it is. The options that only tune a network
  are accepted, and those that are on or off read back. `SO_RCVTIMEO` and `SO_SNDTIMEO` hold for every call that waits, `read` and `write` too; `connect` and `accept` included.
- `sendmsg` and `recvmsg` pass up to 253 open descriptors (`SOL_SOCKET`/`SCM_RIGHTS`, both files and pipe/socket descriptors) over connected `AF_UNIX` sockets; `SCM_CREDENTIALS` is `EOPNOTSUPP`. There are no `SOCK_SEQPACKET` and no raw sockets.

## File locks

`flock`, `lockf` and `fcntl`'s `F_SETLK`, `F_SETLKW` and `F_GETLK` work between the processes of one job, not between runs.
The runtime locks whole files. Record locks keep their ranges within the process, which holds the whole file while it has one: two
processes that lock different parts of a file exclude each other. `F_GETLK` tells that another process holds the file, with a PID of -1.

## Memory maps

`mmap`, `munmap`, `msync`, `mremap`, `mprotect` and `madvise` work on memory and on files (`src/mman.c`), for as much as the
program's memory has room for. A private map of a file is a copy of its bytes, made by `mmap`. A `MAP_SHARED` map is the runtime's
(`wasi_ext.map_shared`): all processes of the job that map the file, or that were forked from one with a shared map without a file, see
what another wrote when their next turn begins, and so do `read` and `write` of the file. So atomic instructions, mutexes and condition
variables (`PTHREAD_PROCESS_SHARED`, or not) work between processes in such memory.

- `shm_open` names shared memory, whose files are in `/tmp` and end with the job. `memfd_create` gives a file without a name, which cannot
  be sealed.
- A process that wrote to a map whose file has no more room ends with `SIGBUS`.
- Pages are 64 KiB (`getpagesize`), and offsets are multiples of 4 KiB. The bytes past the file's end are zeros and are not written.
- `MAP_FIXED` is `ENOTSUP`, and so is `PROT_EXEC`, except for a file that is only read. All memory can be read and written, whatever `mprotect` was asked for: what is written to a
  shared map without `PROT_WRITE` stays in the process. A map of a file that is open to read does not become writable (`EACCES`).
- A process that maps one part of a file again gets the address it has, and gives it back as often. A second map that shows more of the file, or
  that may write where the first may not, has memory of its own, and the two agree after the next turn. `mremap` gives a map that is held
  several times no other length (`ENOMEM`).
- A run with shared maps cannot be proven.

`-lwasi-emulated-mman` is not needed.

## What is missing

These compile, link and fail, so a program can report it: device nodes (`mknod`),
`sigaltstack`, `wordexp`, and `statfs` and `fstatfs`, as a drive has no size.

## Threads

A program built for `wasm32-wasip1-threads`, as `cc` in the OS builds every one, has POSIX threads, C11's and C++'s
(docs/THREADS.md in Chronolog). They take turns and do not run at once; the order belongs to
the result. For `wasm32-wasip1` `pthread_create` fails with `ENOTSUP`.

- **Signals.** Each thread has its mask, and a new one has that of the thread that starts it. A signal for the process (`kill`) goes to a thread that does
  not block it or waits for it in `sigwait`; `pthread_kill` and `raise` are for one thread. A handler runs as that thread waits.
- **`pthread_cancel`** ends a thread at its next cancellation point: a wait for a file, a child, a time, a condition, a semaphore or a thread, and
  `pthread_testcancel`. One in such a wait is got out of it. `PTHREAD_CANCEL_ASYNCHRONOUS` ends it there too, not in the middle of a computation.
- **`pthread_exit`** works in the first thread too, and the program ends with status 0 when the last thread has. The functions of
  `pthread_cleanup_push` and of keys run; destructors of C++ objects in the calls that are left do not.
- **`fork`** copies the thread that calls. `pthread_atfork` works.
- What the library keeps for the whole program (maps, record locks, `popen`'s streams) has one lock, which `fork` takes too. `dup` and `F_DUPFD` never
  replace a file that another thread has just opened: the runtime takes the number only if it is free (`dup2`'s flag 2), so a runtime without that flag
  answers them `EINVAL`.
- A thread has 2 MiB of stack unless its attributes say otherwise. Scheduling policies other than `SCHED_OTHER` are `ENOTSUP`. Robust mutexes and priority
  ceilings are not there.
- **Semaphores** work between threads, in shared memory between processes too, and by name (`sem_open`). A program for
  `wasm32-wasip1` has those without a name for itself (`sem_init` with `pshared` is `ENOSYS`): `sem_wait` at 0 waits for a signal
  whose handler posts, and says `EDEADLK` where none can come.
- A function is called by its own type. `(void (*)(void *))pthread_mutex_unlock` as a cleanup function works; another function
  cast to a type that differs in its parameters or result ends the program.

## Loaded libraries

`cc -shared` in the OS makes a library, and a program that calls `dlopen` loads it (Chronolog's docs/WASI_DYNAMIC_LINKING.md). `cc` links such a program
with all of libc, and `c++` with all of libc++, because a library brings none of its own and takes them from the program; a program that
does not call `dlopen` has only what it uses. Each thread has its own `thread_local` variables of a library, also a thread that
was there before the library, and C++ destructors of them run as the thread ends.

## File permissions

Both stat imports write a 64-byte Preview 1 filestat followed by a little-endian
32-bit permission word. The C library combines it with the file type. A read-only
descriptor on a writable file reports the same mode as the path. Immutable mounts
clear write bits. When a node has no stored mode, regular files default to 0644,
directories to 0755, symbolic links to 0777 and devices to 0666.

`chmod` and its variants set the nine permission bits (`wasi_ext.path_chmod`, `fd_chmod`: runs with
`processes: 'posix-processes-v1'`). In a run without modes they succeed only for the mode a file already
has. The set-user-ID, set-group-ID and sticky bits are `ENOSYS`. `open` gives a file it creates the mode
asked for less the `umask` in a program that also uses `chmod` or `fchmod`, and 0644 in
any other, which therefore needs no runtime with modes; `-Wl,-u,fchmod` links it in. `mkdir` takes its mode in
the same way, and makes 0755 without it. `fopen` makes a file with what the mask leaves of 0666. A program begins with the mask of the one that starts
it, which the runtime keeps; a run begins with 022, and one without `processes: 'posix-processes-v1'` keeps that.

The guest has one simulated identity. Access queries check the requested bits
across the permission classes. They do not grant rights or change ownership.
Actual operations remain subject to the process's allowed paths, mount policy
and shared drive authorization. A permitted access query cannot guarantee a
later save. A concurrent change can still invalidate a pending operation.

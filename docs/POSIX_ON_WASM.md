# POSIX programs on Chronolog OS

A C program from nixpkgs that uses Unix processes and terminal control runs on Chronolog OS as an
ordinary `wasm32-wasip1` command. There is one stack, from the program down:

1. **wasi-libc** supplies files, stdio, clocks and the rest of Preview 1.
2. **libchronolog-posix** ([`packages/wasi-posix`](../packages/wasi-posix/CONTRACT.md)) adds what
   wasi-libc leaves out: `pipe`, `dup*`, `posix_spawn`, `fork`, `waitpid`, `popen`, `system`, `exec*`,
   signals, `kill`, `flock`/`fcntl` locks, `fchdir`, `mmap`/`MAP_SHARED`, threads (`wasm32-wasip1-threads`),
   local sockets (`AF_UNIX` and loopback TCP/UDP), `getpid`, termios, `ioctl` terminal requests and
   `isatty`/`ttyname`. It keeps no process or terminal state of its own beyond signal dispositions;
   it binds each call to the runtime.
3. **`wasi_ext`** in Chronolog's `wasi-proc-v3` runtime owns the state: the descriptor table with
   pipes and local sockets, shared memory maps, threads, the child table and exit statuses, the
   terminal mode and line discipline, and pending signals. All of it is part of the process
   checkpoint, so a suspended process resumes with its pipes, children and terminal mode intact.
   The ABI is in Chronolog's `docs/WASI_PROCESSES.md`.

Nothing on this path runs in a JavaScript host adapter or outside the derivation: a batch command
is a deterministic `wasi-proc-v3` derivation, and an interactive program is a `chronolog/proc-tree`
process whose quanta every replica can re-execute.

## Building a program

```sh
nix build .#wasi-posix          # libchronolog-posix
nix build .#wasi-posix-ncurses  # ncurses with compiled-in xterm-256color
```

Compile with `-isystem <wasi-posix>/include` and link `-L<wasi-posix>/lib -lchronolog-posix`. The
WASI auto-porter adds both through the cross compiler's include and extra-libs hook. The package's
ABI grant must list the `wasi_ext` functions the binary imports (see the contract's admission
table); `scripts/validate-wasi-abi.mjs` refuses any other.

## Processes

Children are packages: `posix_spawn("/pkg/sort", ...)`, and `/bin/sort` or a bare `sort` map to the
same package. In a command (a one-shot run) and in a long-running program alike, a child runs beside its parent, on the parent's fuel and
with a copy of its descriptors. The processes take turns in a fixed order, a pipe holds 64 KiB, and
its ends wait as on Linux, so `yes | head -1` and a long pipeline need no room for the whole output.
`popen` starts `/pkg/sh -c cmd` at once. A long-running program and all it starts are one row of the
process table, whose `processes` lists them. `exec*` runs the new program and exits with its status.

`fork` works in both, in a command by the `processes: 'posix-processes-v1'` that an OS's descriptor has. The child is a copy of its parent and its calling thread — including dynamically linked programs that load side modules, such as `python3` (`os.fork()` is verified in `tests/python-processes.test.mjs`). In a command `/bin` lists the OS's commands,
files have modes and times, `/tmp`, `/nix` and the drive take symbolic links, `fchdir` resolves open directory descriptors, `mmap`/`MAP_SHARED` shares memory across processes of a job, local sockets connect processes of the same job, and `/dev/fd/<n>` opens
a descriptor again. That is what `configure` scripts and `make` rely on; [`pkg
build`](NIX_DERIVATION_ARCHITECTURE.md#building-a-package) builds on it. Named pipes are not provided. See Chronolog's docs/WASI_PROCESSES.md, "Processes
as POSIX programs expect".

## Terminals

A proc-tree process spawned with `tty` has a terminal. Its mode belongs to the runtime: in cooked
mode the runtime edits lines and echoes; after `tcsetattr` with `cfmakeraw` each key reaches the
program as it arrives. `TIOCGWINSZ` reports the size, which `resize` changes, delivering SIGWINCH.
`^C` in a mode with `ISIG` delivers SIGINT. A read with nothing to deliver suspends the process until
the next stdin delivery; that suspension is an ordinary checkpoint. Batch commands have no terminal.

## Signals

Signals come from the terminal, from proc-tree `signal`/`resize` and from other processes of the job (`kill`). A program
sees them when it waits, as in a read, a poll or `waitpid`, where the library runs its handlers. `raise` and `kill` of
itself deliver at once. Default actions end the process with status 128 + signal, except the
ignored ones (SIGCHLD, SIGWINCH, SIGURG, SIGCONT) and the stop signals, as there is no job control.

## Ported packages

These nixpkgs packages build for `wasm32-wasip1` with the WASI auto-porter linked against
libchronolog-posix. `node scripts/real-uses.mjs <converted output>...` runs each one
with real input in an OS and checks its exact output.

| Package | Check | Build changes |
| --- | --- | --- |
| gawk | `print \| "sort"`, `"cmd" \| getline`, `system()` | `--disable-extensions`; the popen path wasm shares with platforms without fork |
| ed | edit script, `w`, `!` shell escape | none |
| xz | `xz -c \| xz -d` in a shell pipeline | `--disable-threads`, which keeps the `sigprocmask` wrapper in `mythread.h` |
| diffutils | `diff` output and status 1 | none |
| sqlite | SQL, `.system` and `.shell` status | none |
| file | magic for a script and a gzip header | `magic.mgc` mounted at `/pkg/file/lib` |
| less | copies its input when stdout is not a terminal | no pcre2 (`--with-regex=posix`) |
| lua 5.4 | `os.execute`, `io.popen` | `PLAT=posix`, no readline |
| bc | arbitrary precision, `-l` math library | no readline, no flex (the tarball ships the scanner) |
| perl 5 | hashes, file loops, `POSIX`, backticks, `open '|-'`, `system`, exit status of `die` | `posix-overrides.nix`: no threads, loader, crypt or `Socket`; the library is in `share/perl5` |
| cmake | configures, builds, installs and tests a project; `execute_process`, `-E tar` | `patches/cmake-wasi.patch`: a WASI part for its libuv, programs started without `fork` |
| ninja | rebuilds only what changed | none |
| nano | proc-tree terminal: type, `^O` save, `^X` exit | none |
| ncurses | `curses-demo` in the library's test suite | `.#wasi-posix-ncurses` |

These packages are built for `wasm32-wasip1`, where `pthread_create` fails, so a package that defaults to a threaded path must turn it off. xz's
threaded encoder, for example, reports the failure as "Out of memory". What `cc` in the OS builds, and its Python, are for
`wasm32-wasip1-threads` and [have threads](../packages/wasi-posix/CONTRACT.md#threads).

### Perl

Every extension is linked into the one program, so a module with C code that did not come with perl cannot be loaded. There are no threads and no sockets: `Socket`, and what needs it (`IO::Socket`), does not load. `system`, backticks and piped `open` are Perl's own `fork` and `exec`, so they need a run where [`fork` works](#processes). A command with no shell character in it, and the list form of `system`, Perl starts itself, and that finds programs only: a command the OS has inside its shell, such as `tr`, is then not found (backticks and `system` of one string fall back to the shell, piped `open` does not). There is a `DynaLoader` that loads nothing, for programs such as `makeinfo` that `use` it and have their own code in place of C.

## What is not provided

Timers other than `alarm` and `setitimer`'s real-time one, sessions and job control, and a network:
[sockets](../packages/wasi-posix/CONTRACT.md#sockets) reach the processes of the same job. Programs that need a Linux kernel run in a
Linux machine (see [VM](../packages/vm)), not through this stack.

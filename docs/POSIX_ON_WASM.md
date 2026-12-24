# POSIX programs on Chronolog OS

A C program from nixpkgs that uses Unix processes and terminal control runs on Chronolog OS as an
ordinary `wasm32-wasip1` command. There is one stack, from the program down:

1. **wasi-libc** supplies files, stdio, clocks and the rest of Preview 1.
2. **libchronolog-posix** ([`packages/wasi-posix`](../packages/wasi-posix/CONTRACT.md)) adds what
   wasi-libc leaves out: `pipe`, `dup*`, `posix_spawn`, `waitpid`, `popen`, `system`, `exec*`,
   signals, `getpid`, termios, `ioctl` terminal requests and `isatty`/`ttyname`. It keeps no
   process or terminal state of its own beyond signal dispositions; it binds each call to the
   runtime.
3. **`wasi_ext`** in Chronolog's `wasi-proc-v3` runtime owns the state: the descriptor table with
   pipes and local sockets, the child table and exit statuses, the terminal mode and line
   discipline, and pending signals. All of it is part of the process checkpoint, so a suspended
   process resumes with its pipes, children and terminal mode intact. The ABI is in Chronolog's
   `docs/WASI_PROCESSES.md`.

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
same package. A child runs to completion inside `posix_spawn`, on the parent's fuel and with a copy
of its descriptors, so `waitpid` returns at once and a pipe holds the child's whole output: up to
64 MiB in an OS, whose runs have `processes: 'posix-processes-v1'`, and 4 MiB in a run without it. `popen(cmd, "r")` runs `/pkg/sh -c cmd` immediately; `popen(cmd, "w")` runs it at `pclose`
with the written data as input. `exec*` runs the new program and exits with its status.

`fork` works in a command (a one-shot run) of an OS, whose descriptor has `processes:
'posix-processes-v1'`. The child is a copy of its parent that runs until it ends or waits for bytes
its parent has yet to write. A program that calls it has to be built with its call stack in memory
(`compileWasmFork`). The commands of the image and those `pkg build` installs are; in what `cc` alone
makes, `fork` fails with `ENOSYS`. `/bin` then lists the OS's commands,
files have modes and times, `/tmp`, `/nix` and the drive take symbolic links, and `/dev/fd/<n>` opens
a descriptor again. That is what `configure` scripts and `make` rely on; [`pkg
build`](NIX_DERIVATION_ARCHITECTURE.md#building-a-package) builds on it. In a resident process `fork`
fails with `ENOSYS`. Named pipes are not provided. See Chronolog's docs/WASI_PROCESSES.md, "Processes
as POSIX programs expect".

## Terminals

A proc-tree process spawned with `tty` has a terminal. Its mode belongs to the runtime: in cooked
mode the runtime edits lines and echoes; after `tcsetattr` with `cfmakeraw` each key reaches the
program as it arrives. `TIOCGWINSZ` reports the size, which `resize` changes, delivering SIGWINCH.
`^C` in a mode with `ISIG` delivers SIGINT. A read with nothing to deliver suspends the process until
the next stdin delivery; that suspension is an ordinary checkpoint. Batch commands have no terminal.

## Signals

Signals come from the terminal and from proc-tree `signal`/`resize`. A program sees them when it
waits in a terminal read or a poll, where the library runs its handlers. `raise` and `kill` of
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
| nano | proc-tree terminal: type, `^O` save, `^X` exit | none |
| ncurses | `curses-demo` in the library's test suite | `.#wasi-posix-ncurses` |

Threads are not supported, so a package that defaults to a threaded path must turn it off. xz's
threaded encoder, for example, reports the failed `pthread_create` as "Out of memory".

## What is not provided

Threads, `fork` in a resident process, `dlopen`, file-backed `mmap` (wasi-libc's `-lwasi-emulated-mman` covers
anonymous maps; the runtime's `wasi_ext.mmap` has no libc binding yet), timers and
`alarm`, sessions and job control, and host sockets. Programs that need a Linux kernel run in a
Linux machine (see [VM](../packages/vm)), not through this stack.

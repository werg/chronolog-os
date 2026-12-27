# `cposix/v1`: Chronolog-Native POSIX Semantics

Traditional POSIX assumes a mutable local machine with ambient clocks, entropy, per-file access times, `fork()` address-space duplication, and raw TCP sockets. Those assumptions fight deterministic replicated reducers.

`wasi-proc-v3` and `chronolog-shell.wasm` implement **`cposix/v1`** — a deliberately Chronolog-native POSIX subset that keeps shell & developer ergonomics while eliminating non-determinism and state bloat:

| Traditional POSIX | `cposix/v1` Semantics | Why |
|---|---|---|
| `CLOCK_REALTIME` = wall clock | Fact's `authorTimestampMs` | Identical across every replica and replay |
| `CLOCK_MONOTONIC` = host ticks | Deterministic `FuelMeter.used` | Reproducible profiling and timeouts |
| `getrandom()` / `/dev/urandom` | SHA-256 stream seeded from `intentId` | Deterministic UUIDs, hashes, and tests |
| `atime` updates on read | `noatime` (`atime == mtime`) | Reads stay read-only and pure |
| Mutable `/usr`, `/bin`, `/lib` | Immutable CAS `/pkg/<name>` mounts | Zero bytes copied into checkpoints; 1-fact hot install |
| Persistent `/mnt` copy-in/copy-out | Demand-paged `/mnt` over Prolly + 4 KiB `MerklePageFile` | O(touched pages) reads & fine-grained read-set claims |
| `fork()`, `exec()`, pipes | The same calls for programs built with libchronolog-posix, in a run with processes (`posix-processes-v1`) | A fork copies the memory; `posix_spawn` starts a program without one. The processes take turns in an order that belongs to the result |
| 9P/vsock JSON control files | Direct `chronolog_proc` Wasm host imports | Zero kernel/9P/CLI marshaling overhead |
| `chmod()` | `wasi_ext.path_chmod` and `fd_chmod`, for every program and for the shell | WASI has no call for it. The mode of a file that the run did not write is staged alone, without its content. Bits above 0777 are refused |
| `.git/objects` loose zlib files | Direct CAS `chronolog-source-tree/v2` via `cas_put` / `source_push` | 18× faster Git commit/push/clone, zero inode churn |
| Sockets | Unix, TCP and UDP sockets between the processes of one job; an address outside it cannot be reached | Network I/O lives in Chronolog outbox/effects, never inside reducers |
| `sleep(n)` | The run's own clock moves on (one-shot), or the job yields until `nextDeadlineMs` (`proc/<id>`) | Never stalls synchronous folds |
| `mmap(MAP_SHARED)`, `shm_open` | `wasi_ext.map_shared`: what a process wrote reaches the others when their next turn begins | Wasm memories cannot overlap ([the contract](../packages/wasi-posix/CONTRACT.md#memory-maps)) |

## The shell

`sh` is `chronolog-shell.wasm`. It runs POSIX shell scripts and the parts of bash that scripts commonly use: arrays, `[[ … ]]`, `$(( … ))`, `local`, here-strings, `set -euo pipefail`, `trap … EXIT`. `tests/fixtures/agent-scripts` holds scripts whose output on GNU bash it must repeat.

- A script needs its executable bit to be started by its path (`chmod +x`); `sh script` does not.
- Anything may run beside the shell: `program … &`, a list, a loop, a function or `( … ) &`, and `xargs -P n`. Each is a process of its own with its number in `$!`; up to 32 run at a time and compute at the same time where the session has workers. What they write comes as it is written. `jobs`, `ps`, `kill`, `wait -n`, `fg` and `bg` know them all.
- At a terminal, `sh` and `bash` started without a script, or with `-i`, are interactive as Bash is: startup files, `PS1` with its escapes, `PROMPT_COMMAND`, history, a line editor with completion and bracketed paste, and job control. Each pipeline is then a process group with the terminal (`set -m` does the job part in a script): `^Z` stops it, and `jobs`, `fg`, `bg`, `kill %1`, `wait` and `disown` take it from there. A program has the terminal itself as descriptors 0, 1 and 2. What the shell does itself in its own process, such as a loop of builtins, `^C` ends but `^Z` does not stop, as in Bash. A run with stops or a terminal cannot be proved.
- The shell's own filters take a pipe, a terminal or a socket as it comes, and write what they made of it before they wait for more (they do not hold it back in blocks as GNU's do): `node server.js | head -2` ends, `npm test 2>&1 | tee log` shows each line, `tail -f` follows a file. `sort`, `tac` and `tail -n` need all of their input. A pipeline whose stages may go on without end has a process for each; a writer whose reader is gone ends by SIGPIPE.
- `trap` takes every signal, from other processes too: its commands run after the command that is running, and a signal ends a `wait` with 128 + its number. A subshell starts without its shell's traps. `read` runs them once its line has come.
- What bash adds is there too: `declare -A`, `shopt -s extglob`, `$LINENO`, `$RANDOM`, `$SECONDS`, `time`, `trap … ERR`, `<(…)` and `>(…)`, `|&`, `<>`, `select`, `export -f`. `mkfifo` makes named pipes, which join the programs of one job. `set -C` keeps files from being overwritten, `>|` does it all the same. There is no `coproc`, `shopt -s failglob` or `enable -n`.
- Time is what the run did and slept, not what the computer took, so `time` and `$SECONDS` are the same wherever it is run again.
- The commands beside it (`cat`, `sort`, `date`, `tar`, `awk` and so on) answer as GNU's do. What one of them does not support it refuses, and the installed program of that name runs instead: `gawk` for `print | cmd`, `diffutils` for `diff -y`, `grep` for a pattern that refers back.
- `uname` says `Linux` and `wasm32`: scripts ask it which commands and files they may count on.
- `ls -l`, `ls -F`, `stat -c %a`, `test -r|-w|-x`, `chmod`, `cp` of a program or script and packing with `tar` ask the runtime for a file's mode (`path_stat`, `path_chmod`). Runs that do so can be proved from Chronolog 0.7.0 on.

Many commands (`diff`, `sort`, `sed`, `awk`, `tar`, `jq`, …) are built into the shell, because that is faster than starting a program.

- A builtin answers when it supports every option it is given, and then its output is that of the real tool. Otherwise the installed program of that name runs. Without one, the message names the option and, where the catalogue has the tool, the package: `pkg add diffutils`.
- A path means the program: `/pkg/diff` always, `/bin/diff` where a package has it.
- Programs start the shell's commands by name too: the image has each as `/pkg/<name>` (`SHELL_COMMANDS`), the shell's package once more, so `subprocess.run(['ls'])` in Python works. A package with a program of the name comes before it. Such a command reads its standard input only when it uses it; the rest stays for the program that started it.
- For `file`, `stat` without `-c`, `cp -p`, `cp -a` and `touch` with a time, the program is first: the builtin only comes close.
- `bash`, `dash` and `sh` are the installed package of that name, by name, by path and in a `#!` line, and this shell without one. The terminal's own command line is always read by this shell.
- `git`, `chronolog`, `pkg` and `sudo` are always the shell's own.

### A shell in a page's terminal

Whoever starts an interactive shell gives it a terminal and this much:

| What | Value | Who sets it |
| --- | --- | --- |
| Start | `argv: ['bash']`, or `['sh']`. With a terminal on 0 and 2 and no script it is interactive; `-i` is not needed. `-l` for a login shell. | the page |
| Terminal | A proc-tree process with `tty: { cols, rows }`, not `raw`: the shell sets the mode itself. Keys, Ctrl-C and Ctrl-Z among them, go in as `stdin`; a new size as `resize`. | the page |
| `TERM`, `COLORTERM` | `xterm-256color`, `truecolor`. `TERM=dumb` turns line editing off. | the runtime, where the environment has none |
| `LANG` | `C.UTF-8`. Without it, programs may take text for ASCII. | the page |
| `HOME`, `USER`, `UID`, `PWD`, `PATH` | The account's. | the OS |

`bash` reads `~/.bashrc`, and `sh` the file that `$ENV` names; a login shell reads `/etc/profile` and then `~/.bash_profile` or `~/.profile` instead. History is kept in `~/.bash_history` or `~/.sh_history`. Leave `PS1` to the user (`\w $ ` is the default), and do not set `CHRONOLOG_TERMINAL`, which is for one-shot runs.

The OS's `exec` starts a program's job build. An image made with this shell has one for `sh`, which `bash` uses too (`scripts/build-job-programs.ts`); for an older image a host gives one as `jobs.sh` or `jobs.bash`.

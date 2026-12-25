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
| `fork()` + `exec()` + pipe FDs | `chronolog_proc.spawn({ package \| program, args, env, cwd, stdin })` | Process trees compose in memory without copying address spaces |
| 9P/vsock JSON control files | Direct `chronolog_proc` Wasm host imports | Zero kernel/9P/CLI marshaling overhead |
| `chmod()` | `chmod` in the shell stages the mode, and the OS topic applies it to the drive after the run's files | WASI has no call for it; `test -x`, `ls -l` and `./script.sh` follow the mode in the same run and in later ones |
| `.git/objects` loose zlib files | Direct CAS `chronolog-source-tree/v2` via `cas_put` / `source_push` | 18× faster Git commit/push/clone, zero inode churn |
| `sock_*` / ambient network | `ENOSYS` | Network I/O lives in Chronolog outbox/effects, never inside reducers |
| `sleep(n)` | Logical no-op (single-shot) or `nextDeadlineMs` yield (resumable `proc/<id>`) | Never stalls synchronous folds |

## The shell

`sh` is `chronolog-shell.wasm`. It runs POSIX shell scripts and the parts of bash that scripts commonly use: arrays, `[[ … ]]`, `$(( … ))`, `local`, here-strings, `set -euo pipefail`, `trap … EXIT`. `tests/fixtures/agent-scripts` holds scripts whose output on GNU bash it must repeat.

- A script needs its executable bit to be started by its path (`chmod +x`); `sh script` does not.
- `program … &` starts the program and goes on, and so does `sh script &`; `xargs -P n` starts up to n. Up to 8 run at a time, and they compute at the same time where the session has workers. What one writes to the terminal or into a pipe comes when the shell waits for it: at `wait`, at `sleep`, or at the shell's end. `jobs`, `ps` and `kill -0` tell whether it still runs; another signal finds it at its end. Any other command or list with `&` runs to its end at once, and `wait` reports its status.
- What bash adds is there too: `declare -A`, `shopt -s extglob`, `$LINENO`, `$RANDOM`, `$SECONDS`, `time`, `trap … ERR`, `<(…)` and `>(…)`, `|&`, `<>`, `select`, `export -f`. There are no named pipes, `coproc`, `shopt -s failglob` or `enable -n`.
- Time is what the run did and slept, not what the computer took, so `time` and `$SECONDS` are the same wherever it is run again.
- The commands beside it (`cat`, `sort`, `date`, `tar`, `awk` and so on) answer as GNU's do. What one of them does not support it refuses, and the installed program of that name runs instead: `gawk` for `print | cmd`, `diffutils` for `diff -r`, `grep` for a pattern that refers back.
- `uname` says `Linux` and `wasm32`: scripts ask it which commands and files they may count on.
- `ls -l`, `ls -F`, `stat -c %a`, `test -r|-w|-x`, `chmod`, `cp` of a program or script and packing with `tar` ask the runtime for a file's mode through a small helper program. A run that does so cannot be proved until the proof host answers `path_stat`.

Many commands (`diff`, `sort`, `sed`, `awk`, `tar`, `jq`, …) are built into the shell, because that is faster than starting a program.

- A builtin answers when it supports every option it is given, and then its output is that of the real tool. Otherwise the installed program of that name runs. Without one, the message names the option and, where the catalogue has the tool, the package: `pkg add diffutils`.
- A path means the program: `/pkg/diff` always, `/bin/diff` where a package has it.
- Programs start the shell's commands by name too: the image has each as `/pkg/<name>` (`SHELL_COMMANDS`), the shell's package once more, so `subprocess.run(['ls'])` in Python works. A package with a program of the name comes before it. Such a command reads its standard input only when it uses it; the rest stays for the program that started it.
- For `file`, `stat` without `-c`, `cp -p`, `cp -a` and `touch` with a time, the program is first: the builtin only comes close.
- `bash`, `dash` and `sh` are the installed package of that name, by name, by path and in a `#!` line, and this shell without one. The terminal's own command line is always read by this shell.
- `git`, `chronolog`, `pkg` and `sudo` are always the shell's own.

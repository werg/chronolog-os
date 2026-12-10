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
| `.git/objects` loose zlib files | Direct CAS `chronolog-source-tree/v1` via `cas_put` / `source_push` | 18× faster Git commit/push/clone, zero inode churn |
| `sock_*` / ambient network | `ENOSYS` | Network I/O lives in Chronolog outbox/effects, never inside reducers |
| `sleep(n)` | Logical no-op (single-shot) or `nextDeadlineMs` yield (resumable `proc/<id>`) | Never stalls synchronous folds |

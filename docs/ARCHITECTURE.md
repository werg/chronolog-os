# Architecture & Protocol Reference (`chronolog-os`)

This document describes the internal architecture of **Linux-on-Chronolog** (`chronolog-os`), including the deterministic RV64GC/Sv39 hardware platform, VirtIO-MMIO v2 devices, `CRVSNP05` + `MerklePageFile` snapshots, the Plan 9 `/chronolog` control plane, the `AF_VSOCK` guest daemon protocol, the pure-Node OpenSSH/SFTP host bridge, and benchmark methodology.

---

## 1. Design Principles

1. **Zero forks of Chronolog core:** `chronolog-os` consumes only published `@chronolog/*` packages (`@chronolog/peer-session`, `@chronolog/kernel`, `@chronolog/records`, `@chronolog/authority`, `@chronolog/derivations`, `@chronolog/protocol`, `@chronolog/crypto`, `@chronolog/datalog`, `@chronolog/materializer`).
2. **Bit-for-bit determinism across native and WASM:** The exact same Rust crate (`packages/riscv-core`) compiles to:
   - A fast **Native Pipe-Jet** daemon (`45.7–54 MIPS`) for local CLI / server / CI execution.
   - A **Canonical `183 KiB` `wasm32-wasip1` binary** (`chronolog-riscv-wasi.wasm`, `19.65 MIPS`) for browser Web Workers, Cloudflare Workers, and independent dispute verification.
   Both produce **identical `ramDigest` and `ramRoot`** for any given input sequence.
3. **Zero ambient non-determinism:** No host wall-clock leaks into `mtime`, no host CSPRNG leaks into `virtio-rng`, no async race conditions in VirtIO ring draining. Time advances strictly from executed cycles or explicit `advanceMtime` ticks; entropy comes from a deterministic SplitMix64 stream seeded by `vmgenid` (which rotates deterministically on every `fork()`).
4. **No secrets inside guest RAM:** Long-lived signing keys, SSH agent keys, and API tokens stay strictly on the host side of the `9P` / `AF_VSOCK` / `HostEgressProxy` boundary so rewindable VM snapshots remain safe to store and replicate.

---

## 2. Deterministic RV64GC + Sv39 Hardware Platform

`packages/riscv-core` implements a complete single-hart **RV64GC** (RV64IMAFDC + Zicsr + Zifencei) machine with full **M / S / U privilege modes**, **Sv39 3-level paged virtual memory** (with ASID-tagged software TLB), IEEE-754 double/single floating point (`src/fp.rs`), PMP CSRs, and a generated Flattened Device Tree (`src/fdt.rs`).

### Physical Address & Interrupt Map

| Base Address | Device | VirtIO Device ID | PLIC IRQ | Purpose |
| :--- | :--- | :---: | :---: | :--- |
| `0x0010_0000` | SiFive Test Finisher | — | — | Clean guest poweroff / exit code signaling |
| `0x0200_0000` | CLINT | — | Timer / MSIP | `msip`, deterministic `mtime`, `mtimecmp`, `WFI` wakeup |
| `0x0c00_0000` | PLIC | — | — | Deterministic priority/enable/claim/complete controller |
| `0x1000_0000` | NS16550A UART | — | `10` | Boot console TX/RX FIFO |
| `0x1000_1000` | VirtIO-MMIO `9p` | `9` | `1` | `9P2000.L` host filesystem (`mount -t 9p chronolog /mnt`) |
| `0x1000_2000` | VirtIO-MMIO `rng` | `4` | `2` | Deterministic `vmgenid`-seeded SplitMix64 entropy |
| `0x1000_3000` | VirtIO-MMIO `gpu` | `16` | `3` | 2D BGRA scanout framebuffer for browser WebGPU / 2D canvas |
| `0x1000_4000` | `vmgenid` + RNG MMIO | — | `12` | 16-byte fork generation ID rotated on `fork()` |
| `0x1000_5000` | Legacy 9P Mailbox | — | `11` | Direct deterministic request/response mailbox |
| `0x1000_6000` | VirtIO-MMIO `console` | `3` | `4` | `hvc0` high-speed console + `SIGWINCH` resize events |
| `0x1000_7000` | VirtIO-MMIO `vsock` | `19` | `5` | `AF_VSOCK` multiplexed streams (Guest CID `3` &harr; Host CID `2`) |
| `0x8000_0000` | Main RAM | — | — | 64 KiB paged memory (`PagedMemory` + `MerklePageFile`) |

### Verification Status

- **Official `riscv-tests`:** `222 / 222` passing (`111 / 111` physical `rv64*-p-*` + `111 / 111` Sv39 virtual-memory `rv64*-v-*`).
- **Real upstream kernel:** Unmodified Linux **6.6.75** (`riscv64`) booting a 43-package upstream **Alpine 3.21** rootfs (`python3` 3.12, `git` 2.47, `sqlite3` 3.48, `bash`, `jq`, `curl`).

---

## 3. Incremental Memory Paging (`MerklePageFile`) & `CRVSNP05` Snapshots

RAM is partitioned into **64 KiB pages** (`PagedMemory` in `packages/riscv-core/src/memory.rs`) with per-page dirty bitmaps and cached per-page digests:

- **O(dirty) `ram_digest()`:** Recomputes hashes only for pages modified since the last step, avoiding full-RAM scans on every quantum.
- **Content-addressed CAS paging:** Unmodified pages share identical hashes across checkpoints, forks, and peers. Only dirty 64 KiB pages are written to Chronolog's `MerklePageFile` CAS on checkpoint/hibernation.
- **Browser demand-faulting (`chronolog_pages`):** In `packages/web-desktop/src/wasm-worker.mjs`, the `wasm32-wasip1` binary imports `chronolog_pages` (`read_page` / `write_page`) backed by an IndexedDB cache and on-demand CAS fetcher — allowing a fresh browser Worker to resume a checkpoint while hydrating only the exact RAM pages touched (`3` pages faulted in our Chromium E2E test), with **`crossOriginIsolated: false`** (no COOP/COEP headers, no `SharedArrayBuffer`).

### `CRVSNP05` Snapshot Format (`1,424 bytes` typical)

`packages/riscv-core/src/snapshot.rs` serializes complete machine state into a compact binary envelope:

1. **CPU registers & CSRs:** `x0–x31`, `f0–f31`, `pc`, privilege mode, `satp`, `sstatus`/`mstatus`, `sie`/`mie`, `sip`/`mip`, `stvec`/`mtvec`, `sepc`/`mepc`, `scause`/`mcause`, `stval`/`mtval`, `pmpcfg`/`pmpaddr`, `mcycle`, `minstret`, reservation set (`lr`/`sc`).
2. **Interrupt & timer devices:** Full `Clint` (`msip`, `mtime`, `mtimecmp`), full `Plic` (`priorities`, `pending`, `enable_m/s`, `threshold_m/s`, `claimed`), `Ns16550Uart` FIFOs, and `VmGenIdAndRng` state.
3. **VirtIO-MMIO v2 state:** Queue descriptors/indices and in-flight requests for `9p`, `rng`, `gpu` (2D resource metadata + scanout), `console`, and `vsock`.
4. **Host 9P bridge state:** `Virtio9pVfsBridge` serializes active `#fids` (including open-unlinked inode bindings) and `#readSet` alongside the snapshot so restoring on a fresh host process preserves open `/mnt/...` file descriptors seamlessly.

---

## 4. VirtIO-9P Bridge & Plan 9 `/chronolog` Control Tree

`packages/virtio-9p/src/bridge.mjs` implements **`9P2000.L`** directly over Chronolog's Prolly VFS (`chronolog/vfs`) plus read-only `MicroNixLayerRegistry` OCI/Nix overlays:

- **Batched Write Overlay (`batchWrites: true`):** Coalesces chatty guest writes (`git commit`, `tar`, `sqlite3`, `npm`) in memory and flushes them as a single atomic Chronolog VFS transaction on `fsync`, quantum boundary, checkpoint, or `exec` completion (e.g., an entire Alpine `python3` + `sqlite3` + `jq` + `git commit` session commits in **`1` batched flush**).
- **Full POSIX semantics:** Supports `Trenameat`, `Tsymlink`, `Tlink` (hard links), `Tunlinkat` with open-unlinked inode retention, `Tsetattr`, `Tfsync`, and negative ancestor lookup caching.
- **Synthetic `/chronolog` Control Tree:** Intercepted cleanly inside the 9P bridge without custom Linux kernel modules:
  - `/chronolog/utc` — explicit external UTC wall clock
  - `/chronolog/intent` — current `{ logId, intentId, stateRoot }`
  - `/chronolog/secrets/sign` — host-mediated ML-DSA-65 signing
  - `/chronolog/effects/submit` — records an effect intention on the `fx` topic and releases it as a member holding the effects capability, through the sealed `effects` program (`bindGuestEffects`, destinations fixed at bind)
  - `/chronolog/proc/spawn` — child topic/process spawn bridge
  - `/chronolog/log/query` — read-only query of any topic in the machine's log (flushes staged writes first)
  - `/chronolog/db/query`, `/chronolog/db/exec`, `/chronolog/db/sql` — the log's `db` SQL topic (`chronolog/sql`): one read-only statement; an atomic transaction with optional pre/postconditions, simulated first so a failing write never becomes an operation; or either by statement kind, with `format` answering a status line plus rendered rows for the guest's `chronolog sql` (a static musl binary from `packages/linux-image/chronolog-cli`, ~90 ms a read)
- **Control-file RPC framing:** per fid, a request is the bytes written from offset 0 (the kernel splits large writes at `msize`); it runs at the fid's next `Tread` (or at `Tclunk` if never read), and the answer is served relative to the offset of that first read, so both `seek(0)`-style clients and shell `exec 3<>file` clients work. Pending requests and answers are part of `exportState()`.

---

## 5. `AF_VSOCK` Transport & `chronolog-execd` Protocol

The VirtIO-Vsock device (`0x1000_7000`, IRQ `5`) pairs with `VsockHostMux` (`packages/sandbox/src/vsock-mux.mjs`) on the host (CID `2`) and `chronolog-execd` (`packages/linux-image/src/chronolog-execd.py`) inside Alpine (CID `3`):

- **Port `2000` (Host &rarr; Guest `chronolog-execd`):** Line-delimited JSON header followed by binary stream framing:
  - `exec` — runs `argv` with `cwd`/`env`, returns structured `{ exitCode, stdout, stderr }`.
  - `pty` — allocates a real Linux PTY with `TIOCSWINSZ` resize frames (`SIGWINCH`), live binary stdin/stdout, and `SSH_AUTH_SOCK=/run/chronolog-ssh-agent.sock`.
  - `tcp-connect` — connects to guest `127.0.0.1:<port>` and splices raw TCP bytes (backs `exposePort` and `ssh -L`).
  - `stdio-bridge` — spawns a guest MCP/LSP server and splices raw `stdin`/`stdout`.
- **Port `2022` (Guest &rarr; Host `FilteredSshAgentProxy`):** Relays `/run/chronolog-ssh-agent.sock` OpenSSH agent wire packets to the host for policy-filtered signing.

---

## 6. Pure-Node OpenSSHv2 & Zero-VM SFTP Bridge

`packages/sandbox/src/ssh-server.mjs` implements the SSHv2 transport, userauth, and connection protocols directly in Node.js (zero native C++ addons):

- **Algorithms:** `curve25519-sha256` key exchange, `ssh-ed25519` host & user keys, `aes256-gcm@openssh.com` authenticated encryption.
- **Session channels:** `exec` and `shell`+`pty-req`+`window-change` dispatch directly to `TendrilMachine` (`AF_VSOCK` `chronolog-execd`), auto-waking hibernated VMs transparently.
- **`direct-tcpip` (`ssh -L`):** Opens a `tcp-connect` stream over `AF_VSOCK` to guest `127.0.0.1:<port>`.
- **Zero-VM SFTP v3 (`subsystem: sftp`):** Terminates directly against Chronolog's Prolly VFS (`app.readView()` / `app.submit()`) on the host — allowing instant `sftp` reads/writes even when Linux is hibernated at 0% CPU.
- **Verified interoperability:** Tested end-to-end against stock `OpenSSH_10.2p1` (`ssh`, `ssh -o ProxyCommand`, `ssh -L`, and `sftp`).

---

## 7. Browser Desktop & 257-Byte P2P Lockstep Protocol

`packages/web-desktop/` runs the same `chronolog-riscv-wasi.wasm` binary inside a standard browser Web Worker (`wasm-worker.mjs`):

- **Step Frame Framing (`lockstep-session.mjs`):** Compact 61-byte request header (`profile`, `usePages`, `maxCycles`, `ramSize`, `vmgenid`, `rngSeed`, `advanceMtime`, `snapshot`, `program`, `uartInput`) returning a 49-byte status header + `uartOut` + incremental `CRVSNP05` snapshot + 64-hex `ramRoot`.
- **Lockstep Ephemeral Sharing:** Peers exchange a `MachineCheckpoint` root on join, then replicate tiny signed input events (`stdin`, `resize`, `tick`, `takeover`) over Chronolog's ephemeral channel. Each peer steps the deterministic WASM VM locally and verifies matching `ramDigest` and `ramRoot`.
- **Security & Handoff:** `takeOver()` is gated by `$admission` policy; `forkToPrivate()` clones the local worker state into an isolated `ephemeral-local` session with zero network round-trips.

### Shared Machines as Reducers (`chronolog:derive`, `packages/vm/src/machine-host`)

A shared machine is a durable reducer every follower folds. The `vm/<name>` topic holds the machine's image and any sessions, each a checkpoint (a `chronolog-machine/v1` state: device snapshot and RAM page roots, 9P fids/orphans/locks, the next vsock port), and sleeps as that state. It wakes only for a command. Its `run` asks `chronolog:derive` for the command's output: the binding's descriptor (`chronolog-machine-descriptor/v1`: the canonical emulator reactor, the device-host package, RAM and fuel ceilings) run on `(machine, command, time, author, opId)` against the drive as the fold finds it. The same fact's `vfs` part (`applyFrom`) applies the drive writes the command made; machine and drive share a domain, so the fact is atomic.

- **The device host** (`machine-host/`) is synchronous sandbox code: the 9P server over a `Drive`, the `chronolog-execd` conversation, and the pump. Idle time skips to the guest's next timer; the run ends at the first quiet moment after the answer. A command past its cycle budget is rejected and changes nothing.
- **Operation and attestation in one fact.** `authorCommand({ attest: true })` folds the write once before signing, runs its derivations, and signs an execution claim for each (the output's CAS root) into the fact itself. Claims are evidence, so the operation's identity does not change.
- **Trust or recompute.** A replica with `trust` takes an output that enough trusted signers claimed, provided the descriptor's `valid` query accepts it for the drive as the replica has it. Otherwise, and always under `execute`, it runs the command. An honest claim gives the output execution would, so replicas with different policies agree. The guest is charged the same either way.
- **Policies.** `execute` runs every command. `trust` takes eligible claims and runs the rest, including any where two trusted outputs disagree, which it runs rather than choosing. `claims-only` is for a replica that cannot run machines: without a valid eligible claim it waits, reporting `DERIVATION_AWAITING_ATTESTATION` (or `DERIVATION_DISPUTED`) in `interruptedFolds`, and retries as claims arrive. A device fault (missing content, a failed run) never becomes a rejection: the fold stops before the fact and tries again.
- **One domain, so waits are shared.** A command's drive writes must be known before anything after it reads the drive, so the machine lives in the drive's domain. For a `claims-only` reader, a command waiting for attestation also holds back the drive writes ordered after it.
- **Nothing leaves on an unrun claim.** A final read (`queryFinal`, which effect release uses) first runs every answer the replica took from claims. If running one contradicts its claim, the replica refolds the domain with the result it computed and records the contradiction in `derivationEvidence`. A `claims-only` replica answers `pending: unverified-claims`.
- **One machine, many users.** A command runs as its signer's Linux user. The signer's principal is its account (`tx.account`: every device of a member's account, or a signed-in guest's), else its key (`signerPrincipal`), so no one can act as another and one person is one user on every device. The topic keeps the users (`accounts`: principal → `{ user, uid }`, uids from 1001 in log order): `account { name }` takes a name without running anything, and a first `run` takes one from `command.name` unless the binding says users are claimed (`accounts: 'claimed'`). A run's inputs name only its own user, and its context holds them all: its machine's `/etc/passwd` holds that user (`USERS_SCRIPT`), and every other lookup goes through `chronolog nscd` (musl's nscd protocol) to the share's `/chronolog/users/{name,uid}/<key>`, which records each lookup in the run's reads (as does a home's owner), so a new user leaves every claim that never looked it up valid. Caches default to `/tmp/.cache-<user>` (`cacheEnv`), never the drive. Homes are `/home/<user>` on the drive (the guest bind-mounts `/mnt/home`), so they outlive the run and are the same in every session. The 9P server reports each home as its user's under the stored modes, so Linux itself refuses a write into someone else's home. Everything else on the drive stays open to every user. `config.owners` (`[{ account } | { key }]`) limits who may write the topic at all (`vm:not_owner`). The image is the binding's initial state (`vmTopicState`); there is no `init` command. The last 32 results are a shared transcript: who ran what (`principal`, `user`, `command` without stdin or env), when, and what it printed.
- **The log from inside a command.** The descriptor `queriesLog`s: Chronolog runs the host against the vm reducer's view of the log, so the share's control files (`/chronolog/log/query`, `/chronolog/db/{query,sql,exec}`, `machine-host/log-port.mjs`) answer `chronolog query` and `chronolog sql` reads with `ctx.query`, and record each question with a digest of its answer; the host's `valid` asks them again, and a replica uses an answer (its own or an attested one) only in a view where they answer the same. Writes are staged for the SQL topics the command declares (`run { writes: ['db', 'db/<name>'] }`), kept as the topic's `staged` for the fact, and applied by its `applyFrom` part on each topic (`chronolog/sql` `applyFrom`), so a command and every write it made are one atomic fact. Anything a live machine has besides is refused (`chronolog:not_in_a_run`).
- **Services** (`packages/vm/src/services.mjs`). A live machine's port is offered by name (`chronolog serve NAME PORT`, `offerService`): the `services` topic lists it with its device, and connections to it travel as the log's live signals between the two devices (numbered chunks, a gap a reset, a 16-chunk window acknowledged by the receiver), never stored. `connectService` opens a loopback port on any member's device; a guest's `chronolog connect` reaches its host over vsock port 2023. A device that offers a service dials it directly.
- **The log keeps the invocation, not the conditions it happened to meet.** By default a command runs on the image, a booted machine, not on what earlier commands left in memory. Everything lasting lives on the drive, where a command depends only on what it read. Two commands that read different things never conflict, and a stale read means the command is run again, never that it fails. A command that continues a computation names a `session`: it runs on that session's machine and leaves the machine after it there, so only commands in the same session depend on each other's memory. An author who needs a stricter precondition states it: `requires.step` for a session's position, or a `vfs` `checkReadSet` part in the same fact for the drive. `promote` makes a session's machine the image, for example after installing packages, and `image` replaces it. Both are deliberate changes that every later command runs on.
- **What a claim depends on.** The claim key covers the machine it runs on (the image, or the session's checkpoint), the command and its time, not the drive. The output carries its read set: a digest of what the guest could observe of each entry it looked at (kind, inode, version, mode, size, content root, link target, mtime seconds; null for a missing path) and of each listing it read. Reads of its own writes are excluded; a move, delete or chmod records the subtree it depends on. A concurrent write the command did not observe leaves the claim valid. One it did observe, or another command in the same session ordered first (a different checkpoint, so a different derivation), makes every replica run it against the state as ordered.

---

## 8. Benchmark & Verification Methodology

Reproduce all numbers directly from the repository root:

```bash
# 1. Native Jet vs Canonical WASM MIPS & bit-exact parity
npm run bench

# 2. Rust unit tests (MMU, VirtIO, CRVSNP05 snapshot roundtrip)
npm run test:riscv

# 3. Full E2E test suite (17 suites: Linux 6.6, Alpine 3.21, OpenSSH 10.2,
#    Zero-VM SFTP, OCI whiteouts, local IDE mount, Playwright Chromium lockstep)
npm test
```

Key verified measurements (Linux x86_64):
- **ISA/MMU:** `222/222` official `riscv-tests` (`111` `-p-` + `111` Sv39 `-v-`).
- **Throughput:** `45.7–54 MIPS` Native Pipe-Jet vs `19.65 MIPS` Canonical WASM (`183 KiB`), `ramDigestMatch: true`.
- **Boot & Resume:** BusyBox Linux 6.6.75 cold boot `1.61–1.89 s`; Alpine 3.21 (43 pkgs) cold boot `4.25 s`; Golden CAS snapshot wake `615 ms`; live `fork()` `895 ms`; `CRVSNP05` device snapshot `1,424 B`.
- **Multiplayer Lockstep:** `257 B` total wire traffic across 2 live headless Chromium instances (`crossOriginIsolated: false`), bit-identical `ramRoot` and ANSI output.

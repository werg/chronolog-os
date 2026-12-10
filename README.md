<p align="center">
  <img src="docs/images/hero-banner.jpg" alt="Linux-on-Chronolog — Deterministic RV64GC Linux over a Merkle-DAG CRDT Substrate" width="100%" />
</p>

<h1 align="center">Linux-on-Chronolog (<code>chronolog-os</code>)</h1>

<p align="center">
  <strong>Real, unmodified upstream Linux 6.6 + Alpine 3.21 (<code>riscv64</code>) running deterministically on <a href="https://github.com/werg/chronolog">Chronolog</a>.</strong><br/>
  Sub-second live machine forking &amp; time-travel &bull; Standard OpenSSH / SFTP / <code>ssh -L</code> &bull; Zero-Docker OCI images &bull; 257-byte P2P lockstep window sharing &bull; Zero-secret security boundary.
</p>

<p align="center">
  <a href="docs/GUIDE.md"><strong>Hands-On Cookbook &amp; Workflows &rarr;</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="docs/ARCHITECTURE.md"><strong>Architecture &amp; Protocol Reference &rarr;</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="#measured-benchmarks"><strong>Benchmarks</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="#quickstart"><strong>Quickstart</strong></a>
</p>

---

Containers give you isolated processes. Virtual machines give you a kernel. **Linux-on-Chronolog gives you a deterministic, content-addressed, cryptographically verifiable Linux computer** whose entire state — RAM pages, CPU registers, open file descriptors, and POSIX filesystem — lives inside a peer-to-peer Merkle-DAG CRDT (`@chronolog/*`).

Because execution is **bit-for-bit reproducible** between a fast native runner (`~50 MIPS`) and a canonical `183 KiB` WebAssembly binary (`chronolog-riscv-wasi.wasm`) that runs inside any browser tab without COOP/COEP or `SharedArrayBuffer`, you get capabilities ordinary containers and VMs simply cannot do:

- **Git for Running Machines:** `fork()` a live Linux VM — memory, open sockets, shell state, and files — in **`895 ms`**, run speculative experiments in parallel, `rewind()` back to before a broken migration, or `hibernate()` to **0% CPU / 0 B RAM** and auto-wake on the next SSH or HTTP request in **`615 ms`**.
- **Standard Linux Developer UX:** Connect with stock **`ssh`**, **`sftp`**, and **`ssh -L`** (no custom client required, no root `sshd` inside the guest), expose preview ports over `AF_VSOCK`, pull **`linux/riscv64` OCI images** without a Docker daemon, load **`devcontainer.json`**, and edit the VM's files directly in your local IDE at native host speed.
- **257-Byte Multiplayer Live Handoff:** Share a live terminal or graphical desktop between a human and an AI agent (or two browsers) by streaming tiny signed input events into lockstep deterministic compute instead of 10 MB/s H.264 video — click **Take Over** (guarded by `$admission`) or **Fork to Private** at any moment.
- **Zero-Secret Host Boundary:** Private signing keys, SSH agent keys, and API tokens **never enter guest RAM** (so they can never leak into rewindable snapshots). Guests sign via `/chronolog/secrets/sign`, push Git repos through a policy-filtered `SSH_AUTH_SOCK` over `AF_VSOCK`, and call APIs through a wire-injecting `HostEgressProxy`.

> Built **purely as an external consumer** of `@chronolog/*` (`@chronolog/peer-session`, `@chronolog/kernel`, `@chronolog/records`, `@chronolog/authority`, `@chronolog/derivations`). Zero custom forks of Chronolog core.

---

## Live Browser Desktop (Real Headless Chromium Capture)

The full Alpine Linux + Prolly VFS + WebGPU/Scanout + Lockstep Multiplayer workspace runs directly in a browser Web Worker (`crossOriginIsolated: false` — no COOP/COEP headers required), demand-faulting 64 KiB Merkle RAM pages on the fly from IndexedDB CAS:

<p align="center">
  <img src="docs/images/web-desktop-live.png" alt="Tendriller Linux-on-Chronolog Browser Desktop running in Chromium" width="100%" />
</p>

---

## What You Can Do With It

### 1. Git for Running Machines — Instant Live Fork, Rewind & Scale-to-Zero

<p align="center">
  <img src="docs/images/git-for-machines.jpg" alt="Instant live VM fork, parallel agent branches, time-travel rewind, and scale-to-zero hibernation" width="100%" />
</p>

An AI coding agent (or a developer debugging a nasty failure) can snapshot a warm Linux environment once, **fork it into parallel sandboxes in `<1 s`** with automatically rotated `vmgenid` (so TLS nonces and kernel RNG diverge cleanly), test competing fixes concurrently, keep the winner, and rewind any broken branch back to its exact `CRVSNP05` memory + VFS checkpoint:

```bash
# Start a warm sandbox (boots Alpine 3.21 + python3, git, sqlite3, bash, jq, curl)
tendril sandbox start dev --image alpine:3.21 --port 8080:8080 --idle-hibernate 300000

# Save a 1.4 KiB incremental CAS checkpoint before a risky refactor
tendril sandbox checkpoint dev --label pre-migration

# Fork the LIVE running VM (RAM + open FDs + VFS) into a speculative branch
tendril sandbox fork dev fix-attempt-a

# Try the migration in the fork; if it breaks, time-travel both RAM and disk back
tendril sandbox rewind dev <checkpointRoot>

# Put it to sleep (0% CPU, 0 RAM) — wakes automatically in ~615 ms on next SSH/HTTP/exec
tendril sandbox hibernate dev
```

For AI coding agents using MCP (`tendril mcp`), the exact same lifecycle is exposed out of the box as 6 native tools:
`sandbox_list` &bull; `sandbox_exec` &bull; `sandbox_fork` &bull; `sandbox_rewind` &bull; `sandbox_ports` &bull; `sandbox_lifecycle`.

---

### 2. Smooth Stock `ssh`, `sftp`, `ssh -L` & `ProxyCommand`

No bespoke shell client required. `TendrilSshServer` implements a pure-Node, zero-native-dependency OpenSSH-compatible SSHv2 server (`curve25519-sha256`, `ssh-ed25519`, `aes256-gcm@openssh.com`) at the host boundary, bridging directly into the guest over `AF_VSOCK` (`chronolog-execd` PTY with real `TIOCSWINSZ`/`SIGWINCH`):

```bash
# Add once to ~/.ssh/config so any *.tendril host just works:
tendril sandbox ssh-config >> ~/.ssh/config

# Open an interactive bash shell, run a one-liner, or forward a dev server port:
ssh dev.tendril
ssh -L 3000:127.0.0.1:8080 dev.tendril

# Zero-VM SFTP: browse/upload/download files straight onto Prolly VFS
# Works EVEN WHILE LINUX IS HIBERNATED (0% CPU, zero boot wait!)
sftp dev.tendril
```

---

### 3. Zero-VM Fast Paths (Local IDE Mount, Git & Zero-Docker OCI)

Because `/mnt` inside Linux is mounted over standard VirtIO-9P (`9P2000.L`) directly onto Chronolog's content-addressed Prolly VFS (`chronolog/vfs`), **host tools don't have to wait for Linux**:

- **Local IDE Mount (`mountVfsDirectory`):** Mirror `/mnt` to a local host folder so VS Code, `rg`, and `git` run natively on the host while Linux sees every change coherently over 9P the instant it runs.
- **Chronolog-as-Git-Tree (`exportVfsGitSnapshot`):** Materialize exact Git tree SHA-1 objects directly from the Prolly VFS with zero VM boot.
- **Zero-Docker OCI Images (`pullOciImage` / `loadDevContainerConfig`):** Pull standard `linux/riscv64` multi-layer images directly from GHCR or Docker Hub into the content-addressed `MicroNixLayerRegistry` (handling OCI `.wh.*` and `.wh..wh..opq` whiteouts, cross-tendril deduplication, and `.devcontainer/devcontainer.json`).
- **A replicated SQL database in every machine (`chronolog sql`, `import chronolog`):** each sandbox log has a `db` topic, SQLite whose every transaction is a signed Chronolog operation. Query and write it from the guest shell or Python (atomic transactions with guards, failing writes refused before they reach the log), and from the host; it forks and rewinds with the machine. See [the guide](docs/GUIDE.md#10-a-replicated-sql-database-inside-linux-chronolog-sql).
- **MCP & LSP over `AF_VSOCK` (`openStdioBridge`):** Expose `pyright`, `tsserver`, `rust-analyzer`, or guest MCP servers straight out of the VM to host editors.

---

### 4. Multiplayer Live Handoff — 257 Bytes Instead of Video Streaming

<p align="center">
  <img src="docs/images/lockstep-vs-video.svg" alt="Traditional 5-15 MB/s video streaming vs 257-byte Chronolog lockstep compute" width="100%" />
</p>

In `LockstepWindowSession`, peers don't ship rendered pixels. They replicate signed input actions (`key`, `stdin`, `resize`, `takeover`) over Chronolog's ephemeral signal lane and step the same deterministic RV64GC WASM kernel locally:

- **257 bytes total wire traffic** measured across two live headless Chromium instances executing the same terminal session, converging to **bit-identical ANSI output, `ramDigest`, and `ramRoot`**.
- **Human &harr; Agent Live Handoff:** Watch an agent debug a service in real time, click **`takeOver()`** (verified by `$admission` authority rules) to drive the shell yourself, or click **`forkToPrivate()`** to split off your own local ephemeral-private branch without disturbing anyone else.

---

### 5. Zero-Secret Security Architecture

Rewindable VM snapshots are a superpower — unless your private keys live in guest RAM. Linux-on-Chronolog keeps **all long-lived credentials strictly outside the VM**:

| Capability | Guest Interface | Host Enforcement |
| :--- | :--- | :--- |
| **Chronolog signing & identity** | `/chronolog/secrets/sign` (Plan 9 control file) | Signs with host ML-DSA-65 key under `$admission` policy; private key never touches VM memory |
| **Git push & upstream SSH** | `SSH_AUTH_SOCK` over `AF_VSOCK` (CID 2:2022) | `FilteredSshAgentProxy` validates allowlisted key fingerprints & per-target policies before signing |
| **API keys & HTTP egress** | `HostEgressProxy` (`chronolog-secret://<name>`) | Domain allowlist + wire-level secret header injection at the host proxy |
| **Child topics & external effects** | `/chronolog/proc/spawn`, `/chronolog/effects/submit`, `/chronolog/log/query` | Audited Chronolog operations via `app.effects()` & `app.live()` |

---

## Architecture Overview

### Direct Wasm migration

The OS runs as pinned Chronolog reducers. Shared Linux machines use `vm/<name>`;
bounded applications compiled directly to Wasm use `wasm/<name>`. Their signed
commands are folded against the ordered VFS state, computed through the existing
`chronolog:derive` pipeline, and applied atomically with selected drive outputs.
An earlier edit to an input causes recomputation; an unrelated edit can reuse the
same execution claim.

The [experimental Linux reducer](docs/WASM_LINUX_REDUCER.md) runs a source-built
Wasm kernel and native C userspace inside that same fold. One signed command
can advance multiple deterministic steps. Each checkpoint can be restored on a
fresh executor. This profile covers a pinned workload; the existing RISC-V
and ARM guests still provide general Linux compatibility.

The [signed reentry test](docs/WASM_NATIVE_REENTRY_REDUCER.md) starts at two
difficult cuts, inside nested signal handlers and between installing a new
executable and unwinding the old image. It compares a signed prefix with
retained execution and a fresh log reader. The local shared-memory test
follows two replacements and a nested exit through the last owner's exit. Run
`npm run test:native-checkpoints` for the small local fixture. The Linux
workflow builds both kernels from source.

```sh
npm ci --ignore-scripts
npm run check:wasm-apps
npm run test:wasm-commands
npm run demo:wasm-command -- --mode upper --text 'hello reducer Wasm'
```

The demo builds a real log, folds the checked-in C application as a command,
applies its VFS output in the same fact, closes the author, and reproduces the
state on a fresh executing peer.
It needs no Linux image, Rust compiler, native emulator, or downloaded SDK.

Read the [native reducer architecture and API](docs/NATIVE_REDUCERS.md),
[implementation plan and checklist](docs/WASM_PLAN.md),
[logical execution and continuation design](docs/WASM_SCHEDULER.md),
[job API](packages/wasm-jobs/README.md), and
[reproducible C build](packages/wasm-apps/README.md).

<p align="center">
  <img src="docs/images/architecture.svg" alt="Linux-on-Chronolog full stack architecture diagram" width="100%" />
</p>

Read the complete hardware memory map, `CRVSNP05` + `MerklePageFile` format, `AF_VSOCK` `chronolog-execd` protocol, and Plan 9 `/chronolog` specification in **[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)**.

---

## Measured Benchmarks

All numbers below are directly measured on Linux x86_64 against the current codebase (`pnpm test` / `npm test` / `npm run bench`):

| Metric | Measured Result | Notes |
| :--- | :---: | :--- |
| **RISC-V ISA & MMU Compliance** | **222 / 222** | 111/111 physical `rv64*-p-*` + 111/111 Sv39 virtual-memory `rv64*-v-*` (`riscv-tests`) |
| **Native Jet Throughput** | **45.7 – 54 MIPS** | ~8&times; speedup over initial baseline; 0% host CPU while guest sits in `WFI` |
| **Canonical WASM Throughput** | **19.65 MIPS** | `183 KiB` `chronolog-riscv-wasi.wasm`, bit-identical `ramDigestMatch: true` |
| **BusyBox Linux 6.6.75 Cold Boot** | **1.61 – 1.89 s** | Full Sv39 MMU kernel boot to interactive shell (down from `~13.1 s`) |
| **Full Alpine 3.21 Cold Boot** | **4.25 s** | 43 upstream `riscv64` packages (`python3` 3.12, `git` 2.47, `sqlite3` 3.48, `bash`, `jq`, `curl`) |
| **Warm Golden CAS Snapshot Wake** | **615 ms** | Scale-to-zero hibernation resume from `CRVSNP05` + `MerklePageFile` CAS |
| **Live Machine `fork()`** | **895 ms** | Clones live RAM + open FDs + VFS with rotated `vmgenid` |
| **Incremental Device Snapshot (`CRVSNP05`)** | **1,424 bytes** | Down **864&times;** from `1.23 MiB` via 64 KiB O(dirty) `MerklePageFile` paging |
| **Browser Lockstep Multiplayer Sync** | **257 bytes total** | Verified in 2 live headless Chromium pages (`crossOriginIsolated: false`) |
| **End-to-End Test Suites** | **45 / 45 passing** | 3 Rust + 17 `chronolog-os` E2E (incl. Playwright Chromium & OpenSSH 10.2) + 25 Tendriller CLI/MCP |

---

## Quickstart

### Prerequisites

- **Node.js 22+** (uses built-in `node:sqlite`, zero native C/C++ builds)
- **Rust toolchain** via rustup with the `wasm32-wasip1` target (only needed to rebuild `packages/riscv-core`;
  `packages/riscv-core/rust-toolchain.toml` pins it, and the npm scripts prefer `~/.cargo/bin` over a distro `cargo` without wasm std)
- Prebuilt Linux 6.6.75 kernels + Alpine 3.21 initramfs in `artifacts/linux/` for `riscv64` and/or `aarch64`
  (reproducible build scripts live in `packages/linux-image/`, see [Guest architectures](#guest-architectures))

Chronolog itself is not a sibling checkout: the nine `@chronolog/*` packages are vendored as provenance-stamped
tarballs in `vendor/chronolog/` (`PIN.json` records the werg/chronolog commit and sha256 of each), so `npm ci`
works in Docker, CI and on deploy hosts with no registry credentials. `npm run chronolog:check` is the deploy gate
(one clean source commit, hashes match, lockfile resolves inside the repo). To move the pin:
`npm run chronolog:pin -- --from-local ../chronolog --rev <commit>` (builds from a clean worktree of that commit)
or `npm run chronolog:pin -- --from-npm <version>`.

### 1. Build & Verify Everything

```bash
# Build native riscv-core jet + 183 KiB canonical wasm32-wasip1 binary
npm run build:riscv

# Run Rust unit tests (snapshot roundtrip, MMU, devices)
npm run test:riscv

# Run the full E2E suite (Linux 6.6, Alpine 3.21, OpenSSH/SFTP, OCI, Playwright Chromium)
npm test

# Run Native Jet vs Canonical WASM parity benchmark
npm run bench
```

#### Chaos testing the replicated VM state

`npm run test:chaos` runs three seeded chaos suites over the state peers replicate (they also run
in `npm test`). Each suite targets one layer:

| Suite | Faults | Checked after healing |
|---|---|---|
| `vfs-crdt-chaos` | 3 writers; per-peer links that reorder, drop requests, lose responses *after* the service applied them, duplicate requests and partition; offline periods; kill -9 crash/restart from the device store | identical trees + late-joiner replay; each private dir equals its writer's model; conflict-fork never loses content nobody read; `strict-cas` ledger exactly-once and agreeing with every final outcome |
| `checkpoint-transfer-chaos` | checkpoint closures over a link that drops, duplicates, reorders, bit-flips and cross-wires nodes; bit-rot in the receiver's store | partial closures refuse to restore; complete ones restore bit-identically (RAM digest + device state); incremental checkpoints ship only the delta |
| `vm-crdt-chaos` | a booted Linux guest edits `/mnt` (9P) while 2 remote peers write, crash and partition; checkpoints and rewinds under traffic | the guest sees exactly the converged tree, byte for byte; guest reads of remote files only ever return written values; rewinds restore RAM and keep the log; a live fork sees the same `/mnt` |

```bash
CHAOS_SEEDS=1,2,3 CHAOS_STEPS=200 node --test tests/vfs-crdt-chaos.test.mjs   # soak (a failing seed replays)
CHAOS_ARCH=riscv64 CHAOS_SEEDS=4 CHAOS_STEPS=60 node --test tests/vm-crdt-chaos.test.mjs
CHAOS_DISABLE=crash,net node --test tests/vfs-crdt-chaos.test.mjs              # isolate a fault class
```

The shared harness is in `tests/chaos/harness.mjs`: `ChaosNet`, `ChaosPeer` with a fenced store for
crashes, canonical `vfsSnapshot` and `healAndConverge`.

### Guest architectures

Two deterministic guest ISAs share one machine model (NS16550A UART, VirtIO-MMIO 9p/rng/gpu/console/vsock,
vmgenid, 64 KiB `MerklePageFile` RAM pages, instruction-count timebase at 10 MHz) and run bit-identically
as native Jet and canonical `wasm32-wasip1`:

| `arch` | Core | Interrupts / timer | Firmware | Snapshot |
|---|---|---|---|---|
| `riscv64` (default) | RV64GC, Sv39, M/S/U | CLINT + PLIC | OpenSBI `fw_jump.bin` | `CRVSNP05` |
| `aarch64` / `arm64` | ARMv8.0-A + FP/AdvSIMD + LSE + CRC32, VMSAv8-64 4K, EL0/EL1 | GICv2 + generic timer | none (boots at EL1, PSCI 1.0 over HVC) | `CA64SNP1` |

```bash
npm run build:builder-image                           # once: cross toolchains + qemu-user (Docker)
npm run build:linux:arm64 && npm run build:alpine:arm64   # artifacts/linux/Image-arm64 + alpine-aarch64-initramfs.cpio
npm run test:arm64                                    # bare-metal A64 unit tests + WASM/native parity + sandbox E2E

# Headless boot straight from the native binary (UART on stdout, MIPS stats on stderr):
npm run -s boot:arm64 -- --until CHRONOLOG_ALPINE_READY --input 'uname -m; python3 -V; echo DONE\n' --exit-on DONE
npm run -s boot:riscv64 -- --until CHRONOLOG_ALPINE_READY --quiet
CHRONOLOG_ARM64_TRACE=1 npm run -s boot:arm64 ...    # log UNDEF encodings / unhandled system registers

# Lock-step differential test against qemu-aarch64 (neoverse-n1), one instruction at a time, MMU off + on:
npm run difftest:arm64 -- --seed 7 --count 40 --len 400 [--only int,mem,branch,fp,simd] [--keep DIR] [-v]
```

The A64 core executes through a decoded-instruction cache: same-page runs go straight from the host
code page with no per-instruction TLB, interrupt or fetch checks. FP is exact integer soft-float
with the ARM `FPRoundBase` rules (every FPCR rounding mode, FZ, DN, tininess before rounding). It
takes host-FPU fast paths only where their flags are provably exact. The difftest generates random
int/mem/branch/FP/SIMD programs with random FPCR modes. It replays them against qemu one
instruction at a time and groups any divergence by mnemonic.

```js
const vm = new TendrilMachine({ id: 'arm-box', app, arch: 'arm64' }) // same API: exec, PTY, fork, hibernate, ...
const vm2 = new TendrilMachine({ id: 'ci', app, timeWarp: true })     // skip idle guest time while awaited (`sleep 5` is instant)
```

Benchmark any change with `node tests/sandbox-bench.mjs [riscv64|arm64] [--no-golden] [--warp]`.

### 2. Drive a Live Linux Sandbox from JavaScript

```js
import {
  TendrilMachine,
  TendrilSshServer,
  mountVfsDirectory,
  exportVfsGitSnapshot,
} from './packages/sandbox/src/index.mjs'

// Boot or instantly resume a warm Alpine 3.21 riscv64 machine
const vm = new TendrilMachine({ id: 'agent-box', app })
await vm.boot() // ~615 ms when resuming from Golden CAS checkpoint

// 1. Run structured commands over AF_VSOCK (no shell-escaping hacks)
const res = await vm.exec('python3 -c "import sqlite3; print(sqlite3.sqlite_version)"')
console.log(res.stdout) // "3.48.0\n"

// 2. Expose a guest HTTP service on host 127.0.0.1:8080
const port = await vm.exposePort({ guestPort: 8000, hostPort: 8080 })

// 3. Fork the LIVE VM (RAM + open files + VFS) into an isolated speculative branch
const branch = await vm.fork({ id: 'agent-box-try-fix', app: branchApp })

// 4. Attach stock OpenSSH + Zero-VM SFTP at the host boundary
const ssh = new TendrilSshServer({ machine: vm, authorizedKeys: [myPubKey] })
await ssh.listen({ port: 2222 })

// 5. Put the VM to sleep (0% CPU, 0 RAM) — auto-wakes on next exec/SSH/HTTP request
await vm.hibernate()
```

### 3. Drive from the Tendriller CLI or AI Coding Agents

When paired with [Tendriller](https://tendriller.dev), every sandbox workflow is available via `tendril sandbox ...` and MCP:

```bash
tendril sandbox start dev --port 8080:8080
tendril sandbox exec dev "git status && python3 --version"
tendril sandbox ssh dev
tendril sandbox fork dev experiment-1
tendril sandbox rewind dev <checkpointRoot>
tendril sandbox image pull alpine:3.21 --arch riscv64
```

See **[`docs/GUIDE.md`](docs/GUIDE.md)** for full recipes covering `~/.ssh/config` `ProxyCommand`, `devcontainer.json`, filtered `SSH_AUTH_SOCK`, `HostEgressProxy`, local IDE mounting, and Multiplayer Live Handoff.

---

## Repository Layout

| Package | What It Does |
| :--- | :--- |
| [`packages/riscv-core`](packages/riscv-core) | Deterministic RV64GC + Sv39 MMU CPU, CLINT, PLIC, UART, `vmgenid`, VirtIO-MMIO v2 (`9p`, `rng`, `gpu`, `console`, `vsock`), `CRVSNP05` snapshots, O(dirty) `MerklePageFile` digesting; compiles to both native pipe-Jet (`~50 MIPS`) and `183 KiB` canonical `wasm32-wasip1`. |
| [`packages/virtio-9p`](packages/virtio-9p) | `9P2000.L` host bridge mapping Linux `/mnt` onto Chronolog's Prolly VFS (`chronolog/vfs`) with batched write flushing, POSIX links/renames/open-unlinked retention, Plan 9 `/chronolog` control files, and `MicroNixLayerRegistry` read-only overlays. |
| [`packages/sandbox`](packages/sandbox) | High-level developer & agent runtime: `TendrilMachine` (`exec`, PTY, `exposePort`, `openStdioBridge`, `fork`, `rewind`, `hibernate`/`wake`), `VsockHostMux`, pure-Node `TendrilSshServer` + Zero-VM SFTP + `ProxyCommand`, `FilteredSshAgentProxy`, `HostEgressProxy`, `mountVfsDirectory`, `exportVfsGitSnapshot`, and Zero-Docker OCI + `devcontainer.json` loader. |
| [`packages/web-desktop`](packages/web-desktop) | Browser Web Worker with IndexedDB `chronolog_pages` demand-faulting (`crossOriginIsolated: false`), ANSI terminal, WebGPU/2D VirtIO-GPU surface, 257-byte P2P `LockstepWindowSession` (`takeOver` + `forkToPrivate`), and Tendriller Page Bundle (`chronologOsPage`). |
| [`packages/linux-image`](packages/linux-image) | Reproducible Linux 6.6.75 (`riscv64` + `arm64`) + 43-package Alpine 3.21 (`riscv64` / `aarch64`) rootfs build scripts, `chronolog-execd` (`AF_VSOCK` guest daemon), and minimal ELF loader. |
| [`packages/os-runtime`](packages/os-runtime) | Pure deterministic `vmgenid` fork derivation, capability policy helpers, and canonical byte utilities. |

---

## Documentation

- **[`docs/GUIDE.md`](docs/GUIDE.md)** — Hands-on cookbook: OpenSSH & `ProxyCommand`, Zero-VM SFTP & local IDE mount, port forwarding, coding-agent speculative branching (`sandbox_fork` / `sandbox_rewind`), Zero-Docker OCI & `devcontainer.json`, zero-secret workflows, scale-to-zero hibernation, and multiplayer live handoff.
- **[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)** — Deep technical reference: RV64GC/Sv39 hardware & VirtIO-MMIO v2 address/IRQ map, `CRVSNP05` + 64 KiB `MerklePageFile` + IndexedDB `chronolog_pages`, Plan 9 `/chronolog` control tree, `AF_VSOCK` `chronolog-execd` wire protocol, pure-Node OpenSSH/SFTP implementation, and benchmark methodology.

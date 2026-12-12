<p align="center">
  <img src="docs/images/chronolog-os.webp" alt="Chronolog OS — a smiling computer with rewind buttons and a branching cable" width="490" />
</p>

<h1 align="center">Chronolog OS</h1>

<p align="center">
  <strong>Share a computer, rewind its history, and fork it at a checkpoint.</strong><br/>
  Linux-on-<a href="https://github.com/werg/chronolog">Chronolog</a> runs a shared machine on a replicated log.<br/>
  Unmodified Linux 6.6 + Alpine 3.21 (<code>riscv64</code>, <code>aarch64</code>) on a deterministic emulator, run only as reducers.
</p>

<p align="center">
  <a href="https://chronolog-os-demo-f4fg.tendriller.site/"><strong>Open the shared Desktop ↗</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="docs/GUIDE.md"><strong>Guide &rarr;</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="docs/ARCHITECTURE.md"><strong>Architecture &rarr;</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="docs/images/chronolog-icon.png">Project icon</a>
</p>

---

A shared machine is a `vm/<name>` topic on a log. Its state (an image, plus any sessions) is a
checkpoint: device snapshot, RAM page roots and 9P device state, all content-addressed. **Linux
runs in exactly one way: inside a derivation that a log fact asks for.** There is no daemon, no
long-running VM, no SSH, and no other runner.

- **`boot`** (an administrator's) boots a kernel and initramfs in a derivation and makes the
  result the machine's image.
- **`run`** is one command as its signer's Linux user. The fact holds the command. Its derivation
  restores the image (or the named `session`) and runs the command against the drive (`vfs`,
  mounted at `/mnt`) as the fold finds it. The same fact applies the drive writes and declared SQL
  writes the command made, all or none.
- The submitter's device runs the command and attests the output in the fact. Every other replica
  takes the attestation while what the command read is unchanged, or runs it itself. A stale read
  costs a recomputation and never fails the command.

So the log holds the invocation, and everyone who folds it gets the same machine: one computer
with many users. Each member is one Linux user (`/home/<user>` on the drive), in log order.

```js
import { createMachine, runOnMachine } from './packages/vm/src/machines.mjs'

await createMachine(app, { name: 'commons', claimedAccounts: true })      // boots Linux in a derivation (~10 s)
const r = await runOnMachine(app, { name: 'commons', cmd: 'uname -a; ls /mnt' })  // ~1-2 s
r.result // { exitCode, stdout, stderr, user }
```

## Verification

Use Node 24 and run `npm ci --ignore-scripts` followed by `npm test`. The
[verification guide](docs/VERIFICATION.md) maps changes to the additional
engine, Linux, cross-repository and reproducible build checks.

## Wasm sandbox

For a shell, package installs and a log drive without building Linux, see the
[Wasm sandbox guide](docs/AGENTIC_SANDBOX_GUIDE.md). Run `npm ci --ignore-scripts`
and `npm run test:sandbox` to exercise the checked-in commands.

## Linux quickstart

```bash
npm install
npm run build:builder-image        # once: cross toolchains (Docker)
npm run build:linux:riscv64        # artifacts/linux/{fw_jump.bin,Image}
npm run build:alpine:riscv64       # artifacts/linux/alpine-riscv64-initramfs.cpio
npm run build:riscv                # the emulator reactor (wasm32)
node --test tests/vm-derive.test.mjs tests/machine-host-sandbox.test.mjs
```

`aarch64`: `npm run build:linux:arm64 && npm run build:alpine:arm64`, then `linuxBootBundle({ arch: 'arm64' })`.
`npm run test:arm64` runs the A64 core's unit tests; `npm run difftest:arm64` compares it to qemu
one instruction at a time.

## Repository layout

| Package | What it does |
| :--- | :--- |
| [`packages/wasm-os`](packages/wasm-os) | Svelte Chronolog-native Wasm OS (`os/<name>` on `wasi-proc-v3`): Rust shell + coreutils + `chronolog` CLI + CAS-native `git`, zero boot, hot `/pkg/<name>` install, and `chronolog-tool/v1`. |
| [`packages/riscv-core`](packages/riscv-core) | The deterministic RV64GC and ARMv8-A cores and devices, compiled to the canonical emulator reactor (`reactor/`, wasm32) plus optional native Cranelift N-API jet (`jet/`). `ts/boot.mjs` packs a kernel, initramfs and boot arguments into a boot bundle; `ts/reactor.mjs` loads the reactor in Node. |
| [`packages/vm`](packages/vm) | Compatibility shared Linux machines: the `vm/<name>` topic reducer (`machine-host/vm-topic.mjs`), the device host that runs inside the derivation (9P server over the drive, `chronolog-execd` conversation, control files answered from the log), the host API (`machines.mjs`) and the host helpers for the log's SQL topics (`db.mjs`). |
| [`packages/linux-image`](packages/linux-image) | Reproducible Linux 6.6.75 and Alpine 3.21 rootfs builds, `chronolog-execd`, and the guest `chronolog` command (`sql`, `query`, `utc`, `nscd`). |

## Documentation

- [Nix-style content-addressed dev environment & attested Wasm builds](docs/NIX_DERIVATION_ARCHITECTURE.md) covers `npm`/`pip`/`cargo` FOD vendoring, in-sandbox C (`/pkg/wcc`) & WAT (`/pkg/wasm-tools`) compilation, opt-in native Rust and encrypted web publishers, and dynamic Room App publication.
- [Replay and fork GUI interactions in Chronolog Desktop](docs/DESKTOP_APPS.md) with the built-in Fifteen demo, Qt Robot Arm, OpenSCAD, NetHack, Portable Puzzles, Piskel and Freedoom.
- [Install Wasm apps and delegate execution to a peer](docs/EXECUTION_PROVIDERS.md) with a standalone Mandelbrot explorer.
- [How shared interactions work](docs/SHARED_INTERACTIONS.md) covers provisional input, checkpoints, replay and direct peer sessions.

- **[`docs/PROCESS_REDUCERS.md`](docs/PROCESS_REDUCERS.md)**: svelte Wasm OS (`os/<name>`), resumable Merkle-paged continuations (`proc/<id>`), O(1) CoW fork, unified `chronolog-tool/v1`, and RV64 compatibility VM (`vm/<name>`).
- **[`docs/CPOSIX.md`](docs/CPOSIX.md)**: `cposix/v1` deterministic Chronolog-native POSIX semantics.
- **[`docs/JETS.md`](docs/JETS.md)**: `JetRegistry`, `chronolog-jet-manifest/v1`, differential quarantine, and native jets (Cranelift RV64GC, crypto, zlib, VFS, SQLite).
- **[`docs/GUIDE.md`](docs/GUIDE.md)**: shared machines, users and homes, sessions, and the log from inside a command (`chronolog sql`, `chronolog query`).
- **[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)**: the machine platform, checkpoints, and how a command becomes one attested fact.

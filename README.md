<p align="center">
  <img src="docs/images/chronolog-os.webp" alt="Chronolog OS — a smiling computer with rewind buttons and a branching cable" width="490" />
</p>

<h1 align="center">Chronolog OS</h1>

<p align="center">
  <strong>A UNIX computer you can share, rewind and fork.</strong><br/>
  Run a process in one browser. Pick it up in another. Keep both futures.
</p>

<p align="center">
  <a href="docs/DESKTOP_APPS.md"><strong>Use the Desktop</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="docs/TERMINAL.md"><strong>Open a terminal</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="docs/AGENTIC_SANDBOX_GUIDE.md"><strong>Configure a sandbox</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="docs/GUIDE.md"><strong>Guide &rarr;</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="docs/ARCHITECTURE.md"><strong>Architecture &rarr;</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="docs/images/chronolog-icon.png">Project icon</a>
</p>

---

Imagine a program waiting for its next line of input. You want to try one answer. A friend wants to try another. **Fork the waiting process.** Both copies start with the same memory and call stack, right down to the read that was waiting for you. Each copy can take a different input. Neither of you needs to reconstruct the session from a transcript.

Chronolog OS brings that idea to a shared desktop. Its shell and interactive processes run as WebAssembly (Wasm) in a browser or Node. A separate emulator runs unmodified Linux when you need the full kernel. Both use [Chronolog](https://github.com/werg/chronolog) to give computation a history.

On the shared Desktop you can:

- **Play a multiplayer Doom clone (Freedoom): real-time co-op, peer to peer.** Up to 4 players, no server: every browser runs the game. Rewind the match, verify it, or take over from any sealed moment.
- Fork a running program while it waits for input, and keep both futures.
- Play chess against Stockfish and re-run any engine move in your own browser to check it, or draw on a Game of Life board together.

## Try a Desktop

Open the live **[Chronolog OS Demo](https://chronolog-os-tnak.tendriller.site/)** (no account needed). To create your own Desktop page from a registered Tendriller workspace, follow the [Desktop setup guide](https://github.com/werg/tendriller/blob/main/docs/WASM_OS_INTEGRATION.md).

1. Open **[the replay walkthrough](https://chronolog-os-tnak.tendriller.site/?demo=replay#fifteen=9.13.11)** (or append `?demo=replay#fifteen=9.13.11` to any Desktop root URL). Look at the end of the URL. **`9.13.11` is the game so far.** Your browser runs the three moves against the bundled starting board.
2. If the timeline is hidden, open **History**. Select **Slide 9 left**, then **Fork** in the window's title bar. Try a different move. Choose **Latest** in the original window to compare the two boards.
3. Return to the **[Desktop root](https://chronolog-os-tnak.tendriller.site/)**. Sign in and invite another member through the page’s sharing controls. Open a shared app together, or start **Freedoom**, take a seat and choose **Invite friends** to play co-op in real time. The **Private Sandbox** gives you a place to experiment without changing the room.

The puzzle gives you a small, inspectable example of a larger question. **What information would another computer need to continue from here?**

## How a UNIX process becomes a CRDT

A conflict-free replicated data type (CRDT) lets replicas converge after receiving updates in different orders. A UNIX process poses a puzzle for that model. Typing `cd src` and then `pwd` gives a different answer if you swap the commands.

Chronolog puts the merge at the level of **signed facts**. Each operation has an identity. Replicas can exchange missing facts and recognize a duplicate. A program pinned to the log specifies how to order and interpret them. In Chronolog’s default chronological order, a late fact can change an earlier step. A replica restores a prior state and replays the affected work. Logs can also select other ordering rules.

**The whole process is the CRDT.** Its replicated representation consists of the accepted history and the rules that fold it, including refusals. The shell, editor or game inside that fold can be completely sequential. A saved heap speeds up resuming the fold. Combining two heaps would lose the order that gave the bytes their meaning.

The [operation program](docs/SHARED_INTERACTIONS.md#the-operation-program) follows a change from the first preview to a settled receipt. It describes what survives disconnection, what two authors can merge and what a new replica can check.

| What happens | What the replicas agree on |
| --- | --- |
| Two people submit different commands | The selected order determines which state each command sees. |
| Two workers resume the same waiting process | A resume names the branch, process incarnation, checkpoint and step. Once one consumes that step, the other cannot commit a second result against it. |
| You deliberately fork before answering | Both branches initially reference the same saved pages. Each branch can advance independently, allocating new pages as it writes. |
| Someone edits a file while a command is running | A recorded read tells the runtime whether the old computation still applies. An unrelated edit can leave it reusable. A changed dependency can require recomputation. |

**Convergence includes agreeing on a refusal.** A fork is how you keep two incompatible outcomes on purpose. See [process reducers](docs/PROCESS_REDUCERS.md) and [the rules for shared interactions](docs/SHARED_INTERACTIONS.md).

## What counts as a meaningful operation?

In Fifteen, a pointer gesture becomes `["slide",9]`. That is **11 bytes** of JSON. A second game instance can try the move and compare the resulting board. The displayed save in this example was about 12.5 KiB. The 11 bytes describe the move alone. Shared play also carries checkpoint data and metadata.

Different applications need different evidence. A drawing tool can preview a stroke immediately and commit its geometry when you lift the pen. A terminal may need the exact input bytes, working directory and suspended program. Two identical prompts can conceal different futures.

- **Previews** give other people immediate feedback. They can expire or be replaced without committing a write.
- **Operations** describe what someone meant to do and which state they saw.
- **Checkpoints** let a new participant resume without replaying the entire history.
- **Receipts** record what was accepted, refused or consumed. Replaying a historical answer must never send a second external request.

Fifteen checks each saved move on two disposable copies. One replays the move from the previous board. The other opens the saved board. Both then try Undo, Redo and an illegal tile, and their observations must match after each step. A deterministic process can be checked more deeply, including memory, output, reads, writes and metered work. [Desktop apps](docs/DESKTOP_APPS.md) describes the guarantee for each app.

**Can two actions trade places?** Install [Mandelbrot Explorer](examples/portable/mandelbrot.json) under **Workspace apps**. Zoom, reset, then choose **Compare orders**. The browser forks the same checkpoint twice and runs both orders. Two zooms agree. A zoom and reset disagree. The package also ships a [commutation profile](docs/PORTABLE_APPS.md#commutation-profiles) measured when it was built, so a delayed zoom crosses other zooms without a live comparison. No fractal-specific merge rule is involved.

When two people act at once, **Settings → When my edits conflict** decides what your browser does with the input that lost the race. **Ask me to review** moves it across the intervening edits only if it commutes at every checkpoint, and otherwise holds it for you to fork or discard. **Apply them in order**, the demo's default, applies it once on the latest state even when order matters. [How each choice works, and how to wrap an ordinary offline form](docs/GENERIC_INTERACTIONS.md).

**Undo is a test of the past.** Rotate two different tiles in the Net puzzle. Either order can leave the same board, yet Undo can reveal which tile moved last. That is why comparisons run follow-up actions after the pair. [What a replay on a disposable copy checks](docs/GENERIC_INTERACTIONS.md#replaying-a-process-on-a-disposable-copy).

## From source code to a process you can rewind

**Compile.** The Rust shell targets `wasm32-wasip1`. Its WASI host supplies files, clocks and input through a [defined UNIX interface](docs/CPOSIX.md). A command sees the shared drive at `/mnt` and immutable programs at `/pkg`. The time and randomness available to a replay come from the operation’s context.

**Suspend.** For interactive programs, Chronolog's resumable compiler (`compileWasmContinuation`) uses Binaryen’s Asyncify transformation to capture the call stack. A process runs in bounded steps. At a yield, the runtime saves its continuation and references linear memory as a tree of 4 KiB pages. Unchanged pages keep their hashes. This is what makes a fork cheap even when the process has a large heap.

**Resume.** A participant supplies the next input. The reducer checks the saved predecessor, runs the next step and stages its effects. One accepted operation can advance the process, update files and apply declared SQL changes together. An external service call goes through a separate request and recorded result so replay can use the answer already obtained.

## Build a command, then share it

There are two places a build can happen. They share a useful distinction. **The recipe identifies what you asked for. The output hash identifies what you got.**

### With Nix on a development machine

The [flake](flake.nix) and [lock file](flake.lock) pin Nixpkgs and the Rust overlay. The WASI port builder takes a pinned source, cross-compiles it, optimizes the module and checks its imports. Try the CommonMark reference implementation on Linux with Node 24 and Nix flakes enabled.

```sh
nix build .#wasi.cmark
node scripts/validate-wasi-abi.mjs --verify "$(readlink -f result)"
cat result/drv.json result/pkg.json
```

Ask a second builder to run the same pinned recipe. Compare `drvHash` and `outputSha256` in both copies of `drv.json`. The manifest also tells you what the program needs from its host. The [port catalog and trust policies](docs/NIX_DERIVATION_ARCHITECTURE.md) explain how to add a command and decide whose builds to accept.

### Inside the shared computer

The Desktop's window manager can also accept a build made inside the room. WAT needs `/pkg/wasm-tools` and C also needs `/pkg/wcc`. With them installed, the kit's `compileAppInSandbox` turns C or WebAssembly text into a portable app as one Chronolog derivation, and `publishCompiledRoomApp` installs it. The build records source, compiler and validator references, output digest and usage. Someone else can inspect the receipt, install the package or reproduce the work. Execution permission is a separate decision. The Desktop has no build window; call these helpers from code.

A trusted room can accept a signed result and save every other laptop the cost of recompiling. A stricter replica can execute the derivation itself. A signature identifies the author of a claim. Independent execution checks the computation.

## Where the computer lives

| Layer | Responsibility |
| --- | --- |
| [Chronolog](https://github.com/werg/chronolog) | Replicates signed facts and content-addressed data. Pinned programs interpret changes across files, SQLite, source trees and processes. Membership and evidence policies govern who can act and which results a replica accepts. |
| **Chronolog OS** | Supplies the shell, process scheduler, continuations, filesystem interface, compiler tools and Linux emulator. |
| [Tendriller](https://tendriller.dev/) | Publishes the Desktop as a shareable web page, connects participants to its log and supplies sign-in, discovery, synchronization, windows and chat. Browsers run the apps and render their own views. |

You can close the tab that ran a step. A later participant with access to the retained history and data can resume from a checkpoint. Nothing runs while everybody is away: the next participant to act resumes the computation.

## Linux compatibility and a thank-you

Credit to the [Unkernel project](https://github.com/pithings/unkernel) for showing how far a real Linux kernel compiled to WebAssembly can take a browser computer. Unkernel takes on the challenge of running Linux and its software efficiently inside Wasm. Chronolog OS asks a complementary question. **How can two people share the history of a running program and disagree about what happens next?**

The implementations take different routes. The Desktop’s usual path runs WASI commands directly. For Linux compatibility, Chronolog OS emulates a RISC-V 64 or ARM64 machine running Linux 6.6 and Alpine 3.21. Its `vm/<name>` checkpoint covers the devices, memory pages and 9P drive state. An administrator boots the image once. A signed command restores the image or a named session, runs as its signer’s Linux user and commits the resulting drive and declared SQL writes together.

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
and `npm run test:portable` to exercise the checked-in commands.

## Packages from nixpkgs

The [curated base](docs/NIX_DERIVATION_ARCHITECTURE.md#packages-from-nixpkgs)
has a 32 MiB budget. Available commands depend on the execution profile.
The full `@chronolog/wasm-os-nixpkgs` distribution also carries the image's
CPython and job programs. For example, `scripts/build-job-programs.mjs`
builds resumable terminal programs for nano, sqlite3 and bc. Check the
[shipping packages](packages/wasm-os/README.md) and the [environment lock](docs/AGENTIC_SANDBOX_GUIDE.md)
when choosing tools. Installing a wheel on the drive, updating a compiler
package and rebinding the OS image change different parts of the environment.

The converter in [`packages/nix-autoport`](packages/nix-autoport) checks
whether an attribute can become a WASI command or a static RISC-V machine command, builds it
unmodified with one overlay, validates and smoke-runs the result, and publishes it to a signed
registry log that pages install from. In a sample of 10 packages, 6 build, validate and run as plain WASI;
linked against libchronolog-posix (target `wasi-posix`), all 11 of a sample of 11 programs
that use processes, pipes or terminals do.
See [packages from nixpkgs](docs/NIX_DERIVATION_ARCHITECTURE.md#packages-from-nixpkgs).

```sh
node scripts/nix-autoport.mjs check gawk          # verdict and reasons, eval only
node scripts/nix-autoport.mjs convert figlet      # build, validate, smoke-run, package
```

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
| [`packages/wasm-os`](packages/wasm-os) | Chronolog-native Wasm OS (`os/<name>` on `wasi-proc-v3`): Rust shell + coreutils + `chronolog` CLI + CAS-native `git`, zero boot, hot `/pkg/<name>` install, and `chronolog-tool/v1`. |
| [`packages/riscv-core`](packages/riscv-core) | The deterministic RV64GC and ARMv8-A cores and devices, compiled to the canonical emulator reactor (`reactor/`, wasm32) plus optional native Cranelift N-API jet (`jet/`). `ts/boot.mjs` packs a kernel, initramfs and boot arguments into a boot bundle; `ts/reactor.mjs` loads the reactor in Node. |
| [`packages/vm`](packages/vm) | Compatibility shared Linux machines: the `vm/<name>` topic reducer (`machine-host/vm-topic.mjs`), the device host that runs inside the derivation (9P server over the drive, `chronolog-execd` conversation, control files answered from the log), the host API (`machines.mjs`) and the host helpers for the log's SQL topics (`db.mjs`). |
| [`packages/linux-image`](packages/linux-image) | Reproducible Linux 6.6.75 and Alpine 3.21 rootfs builds, `chronolog-execd`, and the guest `chronolog` command (`sql`, `query`, `utc`, `nscd`). |

## Documentation

- [Nix-style content-addressed dev environment & attested Wasm builds](docs/NIX_DERIVATION_ARCHITECTURE.md) covers automatic nixpkgs conversion (check, convert, validate, publish, install), `npm`/`pip`/`cargo` FOD vendoring, in-sandbox C (`/pkg/wcc`) & WAT (`/pkg/wasm-tools`) compilation, encrypted web publishers, and publishing a compiled app to a room.
- [Replay and fork GUI interactions in Chronolog Desktop](docs/DESKTOP_APPS.md) with Fifteen, the puzzle collection, NetHack and Freedoom multiplayer co-op.
- [Install portable Wasm apps](docs/PORTABLE_APPS.md) with a standalone Mandelbrot explorer.
- [How shared interactions work](docs/SHARED_INTERACTIONS.md) covers provisional input, checkpoints, replay and live signals for shared windows.
- [Python wheels](docs/PYTHON_WHEELS.md): numpy, pandas, scipy and matplotlib as wheels for the OS's one CPython, the offline wheelhouse, shared OpenBLAS, and how extensions load.

- **[`docs/PROCESS_REDUCERS.md`](docs/PROCESS_REDUCERS.md)**: Wasm OS (`os/<name>`), resumable Merkle-paged continuations (`proc/<id>`), O(1) CoW fork, unified `chronolog-tool/v1`, and RV64 compatibility VM (`vm/<name>`).
- **[`docs/CPOSIX.md`](docs/CPOSIX.md)**: `cposix/v1` deterministic Chronolog-native POSIX semantics.
- **[`docs/ZK_PROCESSES.md`](docs/ZK_PROCESSES.md)**: zero-knowledge process proofs: `chronolog zk prove` on the owner's host (reference or jet), `zk verify` anywhere.
- **[`docs/JETS.md`](docs/JETS.md)**: `JetRegistry`, `chronolog-jet-manifest/v1`, differential quarantine, and native jets (Cranelift RV64GC, crypto, zlib, VFS, SQLite).
- **[`docs/GUIDE.md`](docs/GUIDE.md)**: shared machines, users and homes, sessions, and the log from inside a command (`chronolog sql`, `chronolog query`).
- **[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)**: the machine platform, checkpoints, and how a command becomes one attested fact.

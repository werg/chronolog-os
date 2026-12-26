<p align="center">
  <img src="docs/images/chronolog-os.webp" alt="Chronolog OS — a smiling computer with rewind buttons and a branching cable" width="490" />
</p>

<h1 align="center">Chronolog OS</h1>

<p align="center">
  <strong>A peer-to-peer UNIX sandbox for agents and the apps you build. Rewind it, fork it, share it.</strong>
</p>

<p align="center">
  <a href="https://chronolog-os.tendriller.site/"><strong>Try the demo desktop</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="docs/AGENTIC_SANDBOX_GUIDE.md">Sandbox guide</a>
  &nbsp;&bull;&nbsp;
  <a href="docs/DESKTOP_APPS.md">Desktop apps</a>
  &nbsp;&bull;&nbsp;
  <a href="docs/GUIDE.md">Guide</a>
  &nbsp;&bull;&nbsp;
  <a href="docs/ARCHITECTURE.md">Architecture</a>
  &nbsp;&bull;&nbsp;
  <a href="https://tendriller.dev/">Build with Tendriller</a>
</p>

---

Chronolog OS gives an agent, or an app you build, its own UNIX-like computer: a shell, files, processes, Python, SQLite, Git and a C compiler. It runs on WebAssembly in a browser or in Node, so there is no cloud VM to rent or keep alive.

Every program runs as a **process reducer**: a deterministic function that takes the current state and the next input from a shared [Chronolog](https://github.com/werg/chronolog) log and returns the next state. The log is the computer's history, and it replicates peer to peer like any other shared data structure. So you and your agents can:

- **Rewind** any window to an earlier moment.
- **Fork** a running program, even while it waits for input, and keep both futures. An agent can try something in the copy and leave the original alone.
- **Share** a live computer peer to peer between browsers and coding agents. Each browser runs the programs itself; no server runs them for you.
- **Check** the history. Another browser can replay a recorded step and compare the result.

## Use it

```js
import { openSandbox } from '@chronolog/wasm-os'

const box = await openSandbox(app, { name: 'dev' })
await box.run('python3 -c "print(2**100)" > /mnt/out.txt')
const trial = await box.fork({ label: 'experiment' }) // CoW branch sharing 4 KiB pages
```

- **Put the sandbox in your app.** Install [`@chronolog/wasm-os`](packages/wasm-os/README.md) and follow the [sandbox guide](docs/AGENTIC_SANDBOX_GUIDE.md) to create a computer on a Chronolog log and run commands in it.
- **Have an agent build a shared page.** Every [Tendriller](https://tendriller.dev/) page comes with a Chronolog OS sandbox. Start with [Build your first Tendriller application](https://github.com/werg/tendriller/blob/main/docs/BUILD_AN_APP.md).
- **Connect an agent to a running computer.** See [Use a Desktop from your terminal](docs/TERMINAL.md).

## Try a Desktop

The Desktop is a demo of the sandbox. It adds windows, games and a notebook so that people can see for themselves what the system underneath can do. Everything in it runs on the same shell, files and processes an agent would use.

Open the **[demo desktop](https://chronolog-os.tendriller.site/)**. No account is needed: anyone with the link can use it. There you can:

- Play **Freedoom**, a Doom clone, in real-time co-op with up to 4 players. Every browser runs the game. Verify the match, rewind it, or take over from an earlier moment.
- Use a shared **terminal** (shell, `nano`, Python) and a **notebook** whose kernel is a CPython process.
- Play **chess** against Stockfish and re-run any engine move in your own browser to check it.
- Draw together in **Excalidraw** or on a **Game of Life** board.

**Rewind and fork in one minute:**

1. Open **[the replay link](https://chronolog-os.tendriller.site/?demo=replay#/fifteen=9.13.11)**. The end of the URL, `9.13.11`, is a game of Fifteen so far: three slides. Your browser replays them on the bundled starting board.
2. Open **History**, select **Slide 9 left**, then choose **Fork** in the window's title bar. Make a different move in the copy. Choose **Latest** in the original window to compare the two boards.
3. Go back to the **[Desktop](https://chronolog-os.tendriller.site/)** and invite someone: **Share** in a shared window's title bar, or **Invite people** under the **Shared VM** chip at the top, gives a link and a QR code. Or open **Freedoom** and choose **Invite friends**.

To make your own Desktop page, follow Tendriller's [Desktop setup guide](https://github.com/werg/tendriller/blob/main/docs/WASM_OS_INTEGRATION.md). To use a Desktop from a terminal or connect an agent, see [Use a Desktop from your terminal](docs/TERMINAL.md) and [Configure a sandbox](docs/AGENTIC_SANDBOX_GUIDE.md). [Desktop apps](docs/DESKTOP_APPS.md) describes every app and what each one guarantees.

## How it works

**Programs.** The shell is written in Rust and compiled to `wasm32-wasip1`. Programs get files, clocks and input through a [deterministic POSIX interface](docs/CPOSIX.md). A command sees the shared drive at `/mnt` and installed programs at `/pkg`. Time and randomness come from the operation being replayed, so a replay sees the same values.

**Suspend, fork, resume.** Interactive programs are compiled so that they can stop anywhere and their call stack can be saved. A process runs in bounded steps. At each pause the runtime saves the stack and stores memory as a tree of 4 KiB content-addressed pages. A fork shares every unchanged page, which keeps forking cheap even for a large process. Whoever supplies the next input resumes the process in their own browser. You can close the tab: nothing runs while everyone is away, and the next participant continues from the last checkpoint.

**One step, one result.** An accepted step can advance a process, write files and apply SQL changes together. A call to an outside service goes through a recorded request and response, so a replay reuses the answer and never sends the request twice.

**How a sequential process becomes shareable.** Replicas of a CRDT (conflict-free replicated data type) converge even when they receive updates in different orders. A shell doesn't work that way: `cd src` then `pwd` differs from the reverse. Chronolog merges at the level of signed operations instead. Each operation has an identity, and a program pinned to the log decides how to order and apply them. The replicated object is the accepted history plus the rules that fold it, so the program inside can stay entirely sequential.

| What happens | What the replicas agree on |
| --- | --- |
| Two people submit different commands | The log's order decides which state each command sees. |
| Two workers resume the same waiting process | A resume names the branch, checkpoint and step. Once one commits that step, the other cannot commit a second result. |
| You fork before answering | Both branches start from the same saved pages and then advance independently. |
| Someone edits a file while a command runs | The command's recorded reads show whether its result still holds. An unrelated edit leaves it valid; a changed dependency means re-running it. |

Agreeing on a refusal is part of converging. A fork is how you keep two incompatible outcomes on purpose. Read more in [process reducers](docs/PROCESS_REDUCERS.md), [shared interactions](docs/SHARED_INTERACTIONS.md) (including [the operation program](docs/SHARED_INTERACTIONS.md#the-operation-program)) and [collaboration without an app-specific adapter](docs/GENERIC_INTERACTIONS.md).

**Checking the history.** Apps record different evidence: previews that give others instant feedback, operations that say what someone meant to do, checkpoints that let a newcomer resume without replaying everything, and receipts for what was accepted or refused. In Fifteen, a slide is the 11-byte operation `["slide",9]`; a second copy replays it and must reach the same board. [Mandelbrot Explorer](examples/portable/mandelbrot.json) can run two actions in both orders on [disposable copies](docs/GENERIC_INTERACTIONS.md#replaying-a-process-on-a-disposable-copy) to see whether they commute, and ships a [commutation profile](docs/PORTABLE_APPS.md#commutation-profiles) measured at build time. [Zero-knowledge process proofs](docs/ZK_PROCESSES.md) let someone check a command's output without re-running it, within [known limits](docs/ZK_PROCESSES.md#what-verified-means).

### The layers

| Layer | Responsibility |
| --- | --- |
| [Chronolog](https://github.com/werg/chronolog) | Replicates signed operations and content-addressed data. Programs pinned to a log interpret changes to files, SQLite, source trees and processes. Membership and evidence policies decide who can act and which results a replica accepts. |
| **Chronolog OS** (this repo) | The shell, process scheduler, continuations, filesystem interface, compiler tools and Linux emulator. |
| [Tendriller](https://tendriller.dev/) | Publishes a Desktop as a shareable web page and connects its participants: sign-in, discovery, sync, windows and chat. Browsers run the apps and render their own views. |

### Linux when you need it

Most commands run directly as WASI programs. For full Linux compatibility, Chronolog OS emulates a RISC-V 64 or ARM64 machine running Linux 6.6 and Alpine 3.21, still inside a reducer. A `vm/<name>` checkpoint covers the devices, memory pages and 9P drive state. An administrator boots the image once. Each signed command restores the image or a named session, runs as its signer's Linux user, and commits the resulting drive and SQL writes together.

```js
import { createMachine, runOnMachine } from './packages/vm/src/machines.mjs'

await createMachine(app, { name: 'commons', claimedAccounts: true })      // boots Linux in a derivation (~10 s)
const r = await runOnMachine(app, { name: 'commons', cmd: 'uname -a; ls /mnt' })  // ~1-2 s
r.result // { exitCode, stdout, stderr, user }
```

Thanks to the [Unkernel project](https://github.com/pithings/unkernel), which showed how far a real Linux kernel compiled to WebAssembly can take a browser computer. Unkernel focuses on running Linux efficiently inside Wasm. Chronolog OS asks a complementary question: how can two people share the history of a running program and disagree about what happens next?

## Build on each layer

- **Pages and apps:** [Tendriller](https://tendriller.dev/) ([source](https://github.com/werg/tendriller)) turns a Chronolog log into a shareable web page with a sandbox in it.
- **The runtime:** [Chronolog](https://github.com/werg/chronolog) ([docs](https://www.gabrielpickard.com/chronolog/)) provides the log, reducers and derivations that Chronolog OS runs on.
- **Portable Wasm apps:** [install an app into a running Desktop](docs/PORTABLE_APPS.md).
- **Commands and packages:** [content-addressed builds](docs/NIX_DERIVATION_ARCHITECTURE.md) cover the Nix port catalog, nixpkgs conversion, and compiling C (`/pkg/wcc`) or WebAssembly text (`/pkg/wasm-tools`) inside a Desktop and installing the result as an app.

## Develop

You need Node 24, npm and Git. WASI builds need Nix with flakes; Linux images need Docker; the emulator and Rust packages need a Rust toolchain.

```sh
npm ci --ignore-scripts
node scripts/fetch-os-image.mjs   # the OS image's files, about 110 MB, kept in ~/.cache
npm test                          # same as npm run verify
npm run test:rust                 # for Rust changes
```

`npm test` type-checks every JavaScript file (`npm run typecheck`), fetches the OS image, checks the Chronolog packages, then runs the models, portable tests and VFS chaos suite. The test runner treats a skipped test as a failure. For a focused rerun, use `node scripts/test-strict.mjs <test file>` or `--group <name>`.

Before you change behavior, read [AGENTS.md](AGENTS.md) and the [verification guide](docs/VERIFICATION.md). They list what must stay identical across execution paths and which checks each kind of change needs.

**Chronolog pin.** The `@chronolog/*` packages come from npm at the exact version in `package.json`; `package-lock.json` has their digests. `npm run chronolog:check` validates them. `npm run chronolog:pin -- --from-local ../chronolog` installs the packages of a local commit to try the OS on it (`npm ci` goes back), and `npm run verify:upstream` runs the tests on a different revision. Neither changes the pin.

### Wasm sandbox

For a shell, package installs and a log drive without building Linux, see the [Wasm sandbox guide](docs/AGENTIC_SANDBOX_GUIDE.md). `npm run test:portable` exercises the checked-in commands. The [`@chronolog/wasm-os` README](packages/wasm-os/README.md) lists the shipping packages.

### Build a WASI command with Nix

The [flake](flake.nix) and [lock file](flake.lock) pin Nixpkgs and the Rust overlay. A port builder takes a pinned source, cross-compiles it, optimizes the module and checks its imports. For example, the CommonMark reference implementation:

```sh
nix build .#wasi.cmark
node scripts/validate-wasi-abi.mjs --verify "$(readlink -f result)"
cat result/drv.json result/pkg.json
```

The recipe hash (`drvHash`) identifies what you asked for; the output hash (`outputSha256`) identifies what you got. Run the same recipe on a second machine and compare both values in `drv.json`. `pkg.json` says what the program needs from its host.

### Convert packages from nixpkgs

[`packages/nix-autoport`](packages/nix-autoport) checks whether a nixpkgs attribute can become a WASI command or a static RISC-V machine command. It builds the package unmodified, validates it, smoke-runs it and publishes it to a signed registry log that pages install from. Programs that use processes, pipes or terminals link against `libchronolog-posix` ([POSIX programs on Chronolog OS](docs/POSIX_ON_WASM.md)).

```sh
node scripts/nix-autoport.mjs check gawk          # verdict and reasons, eval only
node scripts/nix-autoport.mjs convert figlet      # build, validate, smoke-run, package
```

The [curated base image](docs/NIX_DERIVATION_ARCHITECTURE.md#packages-from-nixpkgs) lists its packages and measured coverage. The full `@chronolog/wasm-os-nixpkgs` package also carries the image's CPython, its C toolchain and the job builds of terminal programs such as `nano`, `sqlite3` and `bc` (`scripts/build-job-programs.mjs`). See [Python wheels](docs/PYTHON_WHEELS.md) for numpy, pandas, scipy and matplotlib.

### Build the Linux machine

```bash
npm ci --ignore-scripts
npm run build:builder-image        # once: cross toolchains (Docker)
npm run build:linux:riscv64        # artifacts/linux/{fw_jump.bin,Image}
npm run build:alpine:riscv64       # artifacts/linux/alpine-riscv64-initramfs.cpio
npm run build:riscv                # the emulator reactor (wasm32)
node scripts/test-strict.mjs tests/vm-derive.test.mjs tests/machine-host-sandbox.test.mjs
```

For ARM64, run `npm run build:linux:arm64 && npm run build:alpine:arm64`, then boot with `linuxBootBundle({ arch: 'arm64' })`. `npm run test:arm64` runs the A64 core's unit tests, and `npm run difftest:arm64` compares it with QEMU one instruction at a time.

## Repository layout

| Package | What it does |
| :--- | :--- |
| [`packages/wasm-os`](packages/wasm-os) | `@chronolog/wasm-os`: the Wasm OS reducer (`os/<name>` on `wasi-proc-v3`), the Rust shell and coreutils, the `chronolog` CLI, a content-addressed `git`, `/pkg/<name>` installs and browser and Node host APIs. |
| [`packages/wasm-os-tools`](packages/wasm-os-tools), [`packages/wasm-os-apps`](packages/wasm-os-apps) | Optional prebuilt WASI tools and resumable apps. |
| [`packages/nix-autoport`](packages/nix-autoport) | `@chronolog/wasm-os-nixpkgs`: commands converted from nixpkgs, CPython, the C/C++ toolchain and terminal-program builds. |
| [`packages/wasi-posix`](packages/wasi-posix) | `libchronolog-posix`, for programs that use processes, pipes or terminals. |
| [`packages/riscv-core`](packages/riscv-core) | Deterministic RV64GC and ARMv8-A cores and devices, compiled to the emulator reactor (`reactor/`, wasm32), plus an optional native Cranelift jet (`jet/`). |
| [`packages/vm`](packages/vm) | Shared Linux machines: the `vm/<name>` reducer, the device host (9P drive, `chronolog-execd`), the host API (`machines.mjs`) and SQL helpers (`db.mjs`). |
| [`packages/linux-image`](packages/linux-image) | Reproducible Linux 6.6.75 and Alpine 3.21 builds, `chronolog-execd`, and the guest `chronolog` command (`sql`, `query`, `utc`, `nscd`). |

## Documentation

**Using a Desktop**
- [Desktop apps](docs/DESKTOP_APPS.md): every app, sharing, history and what each window can restore.
- [Use a Desktop from your terminal](docs/TERMINAL.md).
- [Guide](docs/GUIDE.md): shared machines, users and homes, sessions, and the log from inside a command (`chronolog sql`, `chronolog query`).
- [Install portable Wasm apps](docs/PORTABLE_APPS.md) and [collaborate without an app-specific adapter](docs/GENERIC_INTERACTIONS.md).

**How it works**
- [Architecture](docs/ARCHITECTURE.md): the machine platform, checkpoints, and how a command becomes one attested fact.
- [Process reducers](docs/PROCESS_REDUCERS.md): the Wasm OS, resumable continuations, copy-on-write fork, `chronolog-tool/v1` and the Linux machine.
- [Shared interactions](docs/SHARED_INTERACTIONS.md): previews, checkpoints, replay and live signals.
- [`cposix/v1`](docs/CPOSIX.md): deterministic POSIX semantics.
- [Zero-knowledge process proofs](docs/ZK_PROCESSES.md) and [jets](docs/JETS.md) (optional native accelerators checked against the Wasm original).

**Building and packaging**
- [Content-addressed builds](docs/NIX_DERIVATION_ARCHITECTURE.md), [POSIX programs](docs/POSIX_ON_WASM.md) and [Python wheels](docs/PYTHON_WHEELS.md).
- [Wasm sandbox guide](docs/AGENTIC_SANDBOX_GUIDE.md), [verification guide](docs/VERIFICATION.md) and [performance harness](docs/PERFORMANCE.md).

Project icon: [`docs/images/chronolog-icon.png`](docs/images/chronolog-icon.png).

## License

Chronolog OS's own code is available under the [MIT license](LICENSE). Bundled third-party programs, ports and images keep their own licenses; packaged commands carry their notices in `THIRD_PARTY_NOTICES.txt`.

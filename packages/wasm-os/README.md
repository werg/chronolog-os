# `@chronolog/wasm-os`

Standalone Chronolog-native Wasm OS reducer (`os/<name>` on `wasi-proc-v3`). Turns any Chronolog log into a deterministic, O(1)-forkable, zero-boot computer that runs identically in browsers, Cloudflare Workers, Node.js, and servers — with **zero Linux kernel, zero VM boot, and nothing ever running outside a Chronolog reducer**.

## Install

| Package | Contents |
|---|---|
| `@chronolog/wasm-os` | Reducers, Node/browser host APIs, `chronolog` CLI, and `chronolog-shell.wasm` (about 3 MiB) |
| `@chronolog/wasm-os-tools` | Optional `/pkg` starter tools (below) |
| `@chronolog/wasm-os-apps` | Optional compiled continuation app: pi (coding agent) |
| `@chronolog/wasm-os-nixpkgs` | The preinstalled `/pkg` commands converted from nixpkgs, the image's Python (`/pkg/python3`, also `python` and `py`, the IPython libraries and pip at `/pkg/<name>/lib`, and the wheelhouse at `/pkg/wheels`), and the job builds of its terminal programs. `createOs` needs it unless you pass `packages` or an image root (below) |

### One image root, shared

An OS names its image by one root: `osImageRoot(cas)` stores the image and returns its `ref`,
one `chronolog-os-image-root/v1` node. The node links the image's packages as one Chronolog image
node (`putWasiImage`), the shell, the OS descriptor with the default limits and the job builds.
The OS descriptor and every job descriptor name the image (`image`) instead of pinning each
package, so a descriptor is one small node and a run fetches only the packages it reads.

A bound OS names its root in `config.osImage`. A host that holds the root whole for all its pages
(Tendriller keeps one copy per host) is sent none of it when a page binds an OS. A device without
the `@chronolog/wasm-os-nixpkgs` package creates an OS from the root alone:

```js
await createOs(app, { name: 'dev', image: 'cas:sha256-…' }) // the root's ref
```

It reads the root node from the log's host or a peer (the node alone, checked by hash) and stores
nothing of the image. `upgradeOs(app, { name, image })` moves a bound OS to another root.

### 0.25.2

- Added optional `tmpRoot` / `persistTmp` plumbing to foreground job launches (`os/<name>` `exec`, `launchUpdates`, `execOnOs`, `proc-tree-topic`, `ProcRecord`) so `/tmp` persists seamlessly across one-shot commands and foreground jobs on Chronolog 0.22.2.
- Added `@chronolog/wasm-os/terminal-protocols` (OSC 7501 program status and OSC 7577 resume hints) and `@chronolog/wasm-os/terminal-capture` (stream scanning, clean text capture, and wait predicates).
- Rebuilt `chronolog-shell.wasm` and starter tools (`@chronolog/wasm-os-tools` 0.17.1) with renamed-cwd tracking, `/dev/fd/<n>` redirections, inherited fds >= 4, and Electron `exnref` compatibility.

### 0.25.1

- Added optional `tmpRoot` / `persistTmp` plumbing to `os/<name>` `run` and `runOnOs` so one-shot local terminal commands can persist `/tmp` across lines and reloads (with Chronolog 0.21.6).
- Added `prefetchOsNode` (`@chronolog/wasm-os/browser` and `@chronolog/wasm-os`) to idle-prefetch `bin/node.wasm`, `tool.continuation`, and hot `libRoot` startup files after desktop boot.
- Unified `"private terminal"` copy to `"local terminal"` in `friendly-errors.ts` and cleaned stale `sqlite3.wasm` doc mentions.

### From 0.24.1 to 0.25.0

0.25.0 goes with `@chronolog/wasm-os-tools` 0.17.0, `@chronolog/wasm-os-apps` 0.10.0 and `@chronolog/wasm-os-nixpkgs` 0.11.0, on
Chronolog 0.21.1 (image `os-image-6e06f8188568`).

- **Breaking:** Chronolog 0.21.1 speaks protocol 10 and removes the legacy `await_http` host import. All guest HTTP (`chronolog.py` / `pip`, `chronolog-tools`, `curl`, `pkg-build`) now goes through `/dev/http` exclusively, with no loss of concurrency, headers, streaming, or response size limits. `zk.wasm` and `chronolog-tools.continuation.wasm` in `@chronolog/wasm-os-tools` are rebuilt for 0.21.1.
- Fixed `createOutside` `idle()` so denied HTTP exchanges always stir and deliver cleanly before `idle()` returns, and updated `waitingForHttp`, `typed-input`, and `kernel-runs` to recognize `/dev/http` `exchanges`.

### 0.24.1

- Fixed `commandNames()` in `effect-jobs.ts` so arithmetic expansions containing command substitutions (`$(( $(mytool) + 1 ))`) still surface the substituted command name.

### From 0.23.0 to 0.24.0

0.24.0 goes with `@chronolog/wasm-os-tools` 0.16.0, `@chronolog/wasm-os-apps` 0.10.0 and `@chronolog/wasm-os-nixpkgs` 0.10.0, on
Chronolog 0.19.0 (image `os-image-25aea1e862c9`).

- Removed custom `jq.wasm`, `sqlite3.wasm`, and the legacy built-in small `npm` subcommand from `chronolog-tools.wasm`; stock nixpkgs `jq` (1.8.2), `sqlite3` (3.54.0), and real Node `npm` in `@chronolog/wasm-os-nixpkgs` are the single source of truth.
- Removed legacy single-slot compat shims (`image-cache.ts`, `kernel-runs.ts`, `proc-tree.ts`, `desktop-wm.ts`, `notebook-kernel.ts`).
- Fixed `wholeRequest` in `run-write.ts` to read asked `/dev/http` request blobs via `app.content.get` when `app.cas` is absent (attached sessions via `connectLogApplication`).
- Hardened `notebook-kernel` tail frame parsing (`lastKernelFrame`), browser-safe subpath boundaries, and sandbox/network boundary checks.

### From 0.22.0 to 0.23.0

0.23.0 goes with `@chronolog/wasm-os-tools` 0.15.0, `@chronolog/wasm-os-apps` 0.10.0 and `@chronolog/wasm-os-nixpkgs` 0.10.0, on
Chronolog 0.19.0 (image `os-image-25aea1e862c9`).

- One-shot commands (`runOnOs` with `outside`, `os/<name>` `run` with `answers`) can ask the outside through `/dev/http`: a run stops at the first unanswered request and resumes once made again with that answer.
- `createOutside`, `serveNetwork` and `runOnline` accept `services`, origins that the device answers itself without going over the network.
- `chronolog-shell.wasm` keeps `/dev/http` open across reads and writes on the same descriptor.

### From 0.21.3 to 0.22.0

0.22.0 goes with `@chronolog/wasm-os-tools` 0.15.0, `@chronolog/wasm-os-apps` 0.10.0 and `@chronolog/wasm-os-nixpkgs` 0.10.0, on
Chronolog 0.19.0.

- **Breaking:** Chronolog 0.19.0 speaks protocol 9 and opens no log made with 0.17 or earlier. `zk.wasm` in `@chronolog/wasm-os-tools` is rebuilt for it.
- In a shared terminal, `createOutside` checks each exchange's `account` and `device`, so a starter's device never sends or unlocks keys for a guest's request and still answers its own. `serveNetwork` defaults `owner` to `deviceAccount(app)`.
- Cold starts list files whose size alone is asked during boot, cutting first-run fetches with Chronolog 0.19.0.

### 0.21.3

- A page that imports the job and process-reading modules no longer loads the session library with them. A Desktop
  shows its shell sooner.
- Text typed into a raw terminal after the window was resized was refused every time (`proc:input_moved`). It lands.
- A program started on a terminal has `TERM` (`xterm-256color`), so `clear`, `tput` and curses programs draw.

### 0.21.2

- A checked answer to a program (`processInput`'s `steps`: an editor's save or discard) was refused since typed input
  goes as drafts. It names what it was chosen on again.
- The shell has `git worktree` (add, list, remove, prune) and `git fsck`, and `stat` gives a symbolic link its size.

### 0.21.1

A device that lacks a library brings the files its programs read at start first. That list was behind the image (70% of
those files, and none of Node's or npm's); it covers all of them again, so a first `node`, `npm` or `python3` waits for less.

### From 0.20.0 to 0.21.0

0.21.0 goes with `@chronolog/wasm-os-tools` 0.14.0, `@chronolog/wasm-os-apps` 0.10.0 and `@chronolog/wasm-os-nixpkgs` 0.10.0, on
Chronolog 0.15.1.

- **Breaking:** Chronolog 0.15 has a job's step send only its signer's writes, so a job that writes for someone else waits.
- A device now steps a job that waits for its account: pass `account` to `processLiveStatus` and `createProcessCoprocessor`.
- HTTP egress no longer needs a redirect for `canonicalJson`.

### From 0.19.0 to 0.20.0

0.20.0 goes with `@chronolog/wasm-os-tools` 0.14.0, `@chronolog/wasm-os-apps` 0.10.0 and `@chronolog/wasm-os-nixpkgs` 0.10.0, on
Chronolog 0.14.0.

- **Breaking:** Chronolog 0.14.0 signs a host request by its hash: move a host and its clients together.
- Converting a large program into the form that can be paused takes time in proportion to its functions, not to their square.
  A start of Claude Code no longer freezes for over half a minute on it.
- `preinstalledJobs` takes the jobs of the prepared image where there is one.
- A run of a C program that uses only its arguments, environment and standard streams can be proved
  ([what can be proved](../../docs/ZK_PROCESSES.md#what-can-be-proved)). `zk check` and `zk prove` take `--prover`, the machine's
  native prover, for runs with files and processes.

### From 0.18.0 to 0.19.0

0.19.0 goes with `@chronolog/wasm-os-tools` 0.14.0, `@chronolog/wasm-os-apps` 0.10.0 and `@chronolog/wasm-os-nixpkgs` 0.10.0, on
Chronolog 0.13.2.

- Bun is in the image, as `bun` and `bunx` in a terminal. A Linux executable built with Bun, such as Claude Code, is run by it
  ([Linux target](../../docs/LINUX_TARGET.md)).
- A process's directory, umask and signal masks are the kernel's, and what a script starts gets them.
- A program is started ahead by its own launch, and every start of one shares an answer.
- What somebody types into a process is a draft of the log until it ends.
- Proofs of runs are Chronolog's own (`wasm-native`). Proofs by RISC Zero and SP1 are refused: prove again what was proved.
  `chronolog zk prove` needs no prover to be installed, and takes only programs that use their arguments, standard input
  and outputs ([what can be proved](../../docs/ZK_PROCESSES.md#what-can-be-proved)): no shell command of an OS yet.
  Gone: `zk prove-sp1`, `zk health`, `--jet`, `--prover`, `--work`, `--po2`, `--sp1`, `--jet-image` (`--trust`), proofs of
  several runs, of long runs' steps and of compilations, and `zk image` and `zk verify --vk` in the OS.
- One setting says which sites programs may use without a question: `setNetwork(app, 'any')`, `policy.network` in an environment
  manifest, or `chronolog os network any`. `sandbox.exec` runs `npm install` and the like online by it, or by its own `network`
  option ([guide](../../docs/AGENTIC_SANDBOX_GUIDE.md#give-a-sandbox-network-access)).
- `serveNetwork(app, { ask })` stands for `createOutside` and `createEgressGateway` over all process trees of an OS.
- `readInteractiveAppProgram` and `INTERACTIVE_APPS` are exported by `./procs` alone; `./proc-tree` now runs in a browser too.
- The `environment` query also says where the OS keeps its processes (`processes`).

### From 0.17.0 to 0.18.0

0.18.0 goes with `@chronolog/wasm-os-tools` 0.13.1, `@chronolog/wasm-os-apps` 0.10.0 and `@chronolog/wasm-os-nixpkgs` 0.9.0, on
Chronolog 0.9.0.

- `node`, `npm` and `npx` of the image are Node.js 24 itself with npm 11 ([Node.js](../../docs/NODEJS.md)): native addons, worker threads,
  child processes that stream, `fs.watch` that hears of other people's changes. **A page must serve what they ask of the
  network**: `createOutside` (`@chronolog/wasm-os/outside`), beside `createEgressGateway` for the other programs, and
  `createDriveWatch` for `fs.watch`. Without them `npm install` waits for good.
- The programs of the image that a terminal job runs read only the pages of their memory that they touch, so a job of a large
  program moves less of its state at every step.
- `sha256sum FILE` and the other sums leave the input of the script around them alone. They read all of it, so a `cat > FILE` after
  one wrote an empty file.
- `ps`, `kill`, `pgrep` and `pkill` know every process of the OS, also a game in another window. `listProcesses`
  (`@chronolog/wasm-os/jobs`) gives a page the same list, and `openLiveSession` takes `onEnd`. `chronolog proc ps` and `signal` without
  `--topic` are about the whole OS, no longer about `procs`.
- `test -t` says whether a descriptor is a terminal.
- `npm --version` and `npx --version` are commands that only read.
- `lockEnv` takes `image:node` for `node`, `npm` and `npx`, and the preset `coding` has them. An environment of its own that names the
  small `node` of `@chronolog/wasm-os-tools` hides the image's.
- A host that kept a prepared image makes a new one when any index of the image changes. It looked at some of them only.
- `@chronolog/wasm-os/jets` is gone, with `createDefaultJetRegistry`, `ensureDefaultJets` and `jetStatus`: no
  native engine is left. Programs run on the engine of the browser or of Node.
- Nothing converts to or installs a static RISC-V program any more (`linux-rv64-static`): no OS could run one.
  `installMachineCommand`, `runMachineCommand`, `readTreePackage`, `backendForRuntime`, `RUNTIME_BACKENDS`,
  `PACKAGE_RUNTIMES` and `MACHINE_PACKAGE_ROOT` are gone. `publishRegistryPackage` takes no `runtime`, and
  `installFromRegistry` answers without `backend`. A release for another system is refused as `RUNTIME_UNSUPPORTED`.
- `@chronolog/wasm-os` has all that `@chronolog/wasm-os/browser` has. Before, some names were only in the latter.
- Gone, as nothing used them: `osResult` (query `os/<name>` for `result`), `renderRows`, `isReadStatement`,
  `ROW_FORMATS`, `hasOwnMessage`, `PACKAGE_REGISTRY_FORMAT`, `ZK_VERIFIER_SHA256`.
- Chronolog alone decides when a write goes out, where it runs and who claims it. So `attest`, `from`, `domain` and
  `pendingAccounts` are gone everywhere: leave them out.
- `runOnOs` and `sandbox.exec` take `preview: true` for what was `ephemeral: 'always'`, and the other two modes are gone. They answer
  `stored` in place of `ephemeral` and `modified`: false for a command that changed nothing and so went to nobody.
- `runOnOs` takes `also`: commands of other topics that go in the same write as the run.
- Every write goes through `write(app, submission)` (`@chronolog/wasm-os/operation`), on the log and on a branch, and says what it came
  to. It takes the place of `writeAndWatch`, `whenFolded`, `afterTrial`, `isOsRunModifying`, `likelyReadOnlyShellCommand`
  and `@chronolog/wasm-os/read-only-commands`.
- A write is on its way to the others when it answers here, and not there yet. Where another device is to read it at once, call `app.sync()`.

### From 0.16.1 to 0.17.0

0.17.0 needs Chronolog 0.9.0 or a later 0.x, and goes with `@chronolog/wasm-os-tools` 0.13.0, `@chronolog/wasm-os-apps` 0.10.0 and
`@chronolog/wasm-os-nixpkgs` 0.8.0. Take all of them together, and make pages and their OS anew.

- Each process tree is a topic of its own with its own reducer, and whoever may use the OS starts one without an admin.
- A process can run live: it answers at once on the devices of those who use it, unsigned, and the log gets what they did in stretches,
  which every device can run again. Freedoom and Life are such programs of the OS now, with 35 steps a second; the separate runner is gone.
- A command goes out before it runs. Who waits for its result gets it when it is there.
- The shell has job control and an interactive mode, and programs have pseudo-terminals, named pipes and file watches.
- Members install shared commands from the terminal without a vote, for names that nobody has taken. An OS bound with `installs: 'administrators'` asks as before.
- Proofs of runs name a run statement (`chronolog-wasi-process-proof/v3`). Earlier proofs are refused: prove again what was proved.
  `chronolog zk verify` and `zk check` print the run as its certificate shows it, and `--place` says what a proof is for.
- `attestBuild` and `rebuildAndAttest` take no signing identity: a builder says what they rebuilt with a command of their own, and
  needs to be a writer of the registry. `attestationMessage`, `buildAttestationPayload` and `ATTESTATION_FORMAT` are gone.

### From 0.16.0 to 0.16.1

0.16.1 goes with `@chronolog/wasm-os-nixpkgs` 0.7.1. Take both together.

- Only Python functions and loops that calculate are compiled by themselves. In 0.16.0 others were too, once hot, and log lines,
  warnings and stack traces then named their caller. Scripts that work on objects are as fast as with `CHRONOLOG_JIT=0` again.
- `createOs` takes the preinstalled packages together with more of your own. 0.16.0 refused more than 255.
- `nix shell nixpkgs#gnused` and other packages that the image has run at once again: the catalogue holds the image's builds.

### From 0.15.0 to 0.16.0

0.16.0 needs Chronolog 0.7.0 or a later 0.x, and goes with `@chronolog/wasm-os-tools` 0.12.0, `@chronolog/wasm-os-apps` 0.9.0 and
`@chronolog/wasm-os-nixpkgs` 0.7.0. Take all of them together.

- The package holds compiled JavaScript with its types in `dist/`. `src/*.mjs` and `types/` are gone; the names to import are the same.
- Compiled builds and checkpoints of Chronolog 0.6 don't fit, and a device makes or fetches them again.
- Loops and functions that calculate are compiled while they run, in Python and in JavaScript, with the interpreter's results.
  `CHRONOLOG_JIT=0` turns it off, and so does `node --no-jit`. They use other amounts of fuel than before.
- The image has Rust 1.90 (`rustc`, `cargo`), with the standard library, tests and procedural macros.
- `pkg build` installs libraries where `cc`, pkg-config and CMake find them, and takes sources that a trusted key signed from
  nixpkgs' cache. `--from-source` builds everything.
- Programs pass descriptors over Unix sockets, sockets have timeouts, `setrlimit` holds, and a started program inherits the
  signal mask and what is ignored.
- `exec*p` and `posix_spawnp` look for programs along `PATH`.
- The shell is almost a fifth smaller.

### From 0.14.0 to 0.15.0

0.15.0 needs Chronolog 0.6.0, and goes with `@chronolog/wasm-os-tools` 0.11.0, `@chronolog/wasm-os-apps` 0.8.0 and
`@chronolog/wasm-os-nixpkgs` 0.6.0. Take all of them together: programs of an earlier set are refused as
`proc:wasi:module_rejected`.

- Compiled builds and checkpoints of Chronolog 0.4 don't fit. Fuel is counted by new rules, so limits and expected counts
  may need new numbers, and a proof made before is refused: prove again what was proved.
- Python extension modules are named `cpython-313-wasm32-wasi-threads`. Build your own again.
- The image is larger, about 265 MB packed. A device that holds all of it needs a store of more than 256 MB, the
  default of `NativeBytesStore.open`: give it `quotaBytes`.
- A device converts a program that can be stopped before its first start, for the shell a second or two. A host that calls
  `storeOsImageBuilds(cas)` serves the image's finished builds, and its devices take those.
- A descriptor of your own needs `processes: 'posix-processes-v1'` for file modes, `fork` and signals. `createOs` sets it.
- `POSIX_WASI_EXT_IMPORTS` is gone: whether a program can be installed is the runtime's own answer.
- Programs have threads, sockets between the processes of a job, and shared memory. Python has `threading`,
  `multiprocessing` and asyncio's own event loop.
- `cc` takes several files and makes shared libraries. `pkg build` has CMake, Ninja and Meson, and `pkg build zlib`
  installs the headers and archives as `zlib-dev`, where `cc`, pkg-config and CMake find them.

### From 0.13.4 to 0.14.0

0.14.0 needs Chronolog 0.4.0. Make pages, their logs and their OS anew: 0.4.0 reads no earlier log or
device, and the prompt is a job of its image.

- People and devices are named by their key's id (`identity.id`, 64 hex), not by the key: authors,
  members, `createdBy`, a release's `publisher`, `trustedSigners` and `owners: [{ key }]`.
  `verifyRelease` takes ids or whole keys and returns builders' keys, as attestations name them.
- `osSettlement(info)` reads `info.voterId`, and `OS_SETTLEMENT_WINDOW_MS` is gone: there is no
  two-minute window any more, a write is final after about a second.
- Programs in `@chronolog/wasm-apps` are `wasi-proc-v3`: run them with `executeWasiProcV3`.
- A moment's history lists no withdrawn write.
- One binding for every process tree is named `proc-tree/*` (`bindTopic({ topic: 'proc-tree/*' })`), not `proc-tree`.
- What a run, a machine or a process writes to other topics goes out with its answer, in the same write.
  Its state keeps nothing of it: `driveOutput`, `staged` and `deltaOp` are gone (a process has `deltaFact`).
  A trial shows it as `applies: [{ topic, commands }]` in the outcomes of `simulate` and of a branch's `submit`.
  With `applyDrive: false` the drive's commands are in the result, as `unsaved`.
- A topic that takes such writes names who sends them: bind it with
  `config: { takesFrom: COMMAND_SENDERS }` (from `./jobs`), else the run is refused as
  `APPLY_NOT_TAKEN:<topic>`. `createOs`, `bindOsVfs` and the rest of this package do so for their topics.
  A program of your own gets them as `applyFrom { commands }`, and the sender is `tx.from.topic`.
- `exec` is followed by `start { pid, protectFile }` to the process tree in the same write, else
  it is refused as `os:exec_unstarted`. `execOnOs` does both, and
  `launchUpdates` (`./jobs`) gives the two updates to a page that sends more with them.
- `upgradeOsServices` updates the mail and sudo programs and keeps the page's rules. `setSudoRules(app, { minQuorum, voters })`
  changes those.
- `isOsRunModifying(state, outcome, before)` and `isMachineRunModifying` take the whole outcome.
- The session dates every write. `submitAuthorTime` is gone, and so is `authorTimeMs` in `runOnOs`,
  `runOnMachine`, `prepareProcessSubmission` and `planProcOperation`: a write with a date of its own is refused for good
  when it comes too late, any other is written again.
- There is one OS image, the whole one: `awk`, `bc`, `dc`, `diff`, `ed`, `less` and `lua` are in every OS.
  The option `exceptions` is gone from `createOs`, `upgradeOs`, `installOsHost`, `osImageRoot`,
  `osImageDigest`, `preinstalledPackages`, `installOsPackageFromVfs` and the rest: leave it out.
  Programs that throw and catch run without it. A host stores one image root in place of two.
- `node` (or `js`) alone in a terminal is a prompt like Node's: it keeps names between entries, reads on
  where an entry is not finished, waits for `await` and timers, stops at Ctrl-C and ends at Ctrl-D.
  `execOnOs(app, { argv: ['node'], … })` starts it.
- A script can ask the person at the terminal (`readline`, `process.stdin`, key by key with
  `setRawMode`). `classifyEffectCommand` answers `mode: 'oneshot', terminal: true` for `node script.js`:
  run its `argv` with `runOnOs(app, { argv, terminal: true, … })`. Once the script turns to its input
  that run is refused as `os:needs_terminal` and nothing of it applies; start the same `argv` with
  `execOnOs` then. Any other script stays the one fast run it was.
- As a job a script nests about 200 calls (50 callbacks or brackets in source) instead of thousands, and
  it is up to ten times slower.
  Only one program has the terminal: a script behind a pipe, `npm run` or another program cannot ask.
- `chronolog.sql` and `chronolog.query` in `node` use `/dev/chronolog`, so they work in both. A refused
  query throws an error whose message is its code alone.
- `process.exit(code)` keeps the low 8 bits of `code`, as in Node.
- `./configure && make` of a GNU source runs in the sandbox as it does on Linux: `cc`, `make` and the shell are
  there, `uname` says `Linux wasm32`, and `CONFIG_SITE` names answers for what configure cannot try out.
- The shell's own commands take the options build scripts use: `tar` (`-r`, `-T`, `-X`, `--exclude`, `--transform`,
  `--mtime`, `-tv`), `sort`, `uniq`, `tr`, `touch`, `cp`, `stat`, `dd`, `mktemp`, `sed`, `awk` and the checksums.
  `tar` ends with status 2 on an error, as GNU's does. docs/CPOSIX.md lists what differs.
- What a program prints to another, or to a file, is no longer cut at 4 MiB. Where an answer has to be
  smaller, the run is refused as `proc:output_too_large`.
- `sandbox.fs.write` takes files of any size: above 64 KiB the content goes by reference.
- One command reads, writes or removes thousands of files on the drive, and a folder can take the name of
  a file the same command removed.
- Process proofs are taken again, by the guest Chronolog 0.4.0 names; prove again what was proved
  before. The verifier is a part of Chronolog: `zkDeriveOptions`, `zkVerifierLoader` and the
  `./zk-verifier` export are gone, and nothing replaces them.

### From 0.13.3 to 0.13.4

0.13.4 needs Chronolog 0.3.13: a service that keeps a page's log in an object store no longer loses a
small piece of content that is written again just as the store's manifest fills up. The OS and its image
are the same.

### From 0.13.2 to 0.13.3

0.13.3 needs Chronolog 0.3.12: a new member gets the keys of every epoch at once, so it reads what was
written before it came even when the device that let it in closes right after. The OS and its image are
the same.

### From 0.13.1 to 0.13.2

0.13.2 needs Chronolog 0.3.11: a device that opens a page for the first time can write one round trip
sooner. The OS and its image are the same.

### From 0.13.0 to 0.13.1

0.13.1 needs Chronolog 0.3.10: a member always gets its keys, whoever let it in, and loading ahead that
is stopped leaves no error in the page. The OS and its image are the same.

### From 0.12.0 to 0.13.0

0.13.0 needs Chronolog 0.3.9. Make pages and their OS anew.

- `node` nests calls, JSON, source text and callbacks thousands deep, then throws a `RangeError` that a
  program can catch. It died at 500 nested calls before.
- A pipe of four commands takes a third less work in the shell.
- A web request (`curl`, `pip install`) of a person who is signed in and was admitted by their
  device's key is sent; nobody sent it before.
- The image's Python is built from the current sources.
- `compileReplProgram` is gone. SQLite's prompt in a terminal is the image's own job program.

### From 0.11.0 to 0.12.0

0.12.0 needs Chronolog 0.3.8. Make pages and their OS anew.

- `pkg build` makes a package from its Nix recipe inside the OS, each build in a process of its own.
- Commands have processes as POSIX programs expect them (`fork`, `exec`, pipes, signals), and a signal
  stops a command. `make` is GNU make 4.4.1. `grep`, `patch`, `zip` and `unzip` are programs of the
  image.
- `node` has the modules a build uses, streams, `WebAssembly` (2.0 without SIMD: build a
  module for it with `cc -mno-simd128`) and answers its everyday options. `npm` gives every package the version it asks for, side by side where two differ,
  and follows a lock file.
- Python has `sqlite3`, `asyncio`, `subprocess`, `threading` and `multiprocessing`.
- The shell has `pushd`, `alias`, `globstar`, `umask`, `printf %q`, `declare -A`, `readonly`, jobs and
  file descriptors 3 to 9 as bash has them. `git` reads options and answers as git does.
- A member's run may use 1,000 G of fuel, a visitor's 100 G.
- `rg` and `fd` follow symbolic links only with `-L`, search what a `!` rule takes back although it
  is hidden, and take the options agents write (`--vimgrep`, `-p`, `-M`, `--trim`, `--stats`, `-0`,
  `--sortr path`, `--no-ignore-vcs`, `fd -HI`, `-u`, `-a`). `rg --json` has `begin`, `end`,
  `summary` and `absolute_offset`.
- `ln` without `-s` says on standard error that it made a copy.
- The shell does less work for each command.
- Programs start the shell's commands by name, as `subprocess.run(['ls'])` does.

### wasm-os 0.10.1 and wasm-os-tools 0.7.1

`npm install` and `npx` work again. In `@chronolog/wasm-os-tools` 0.6.2 and 0.7.0 every `npm
install` failed with `chronolog:invalid_request` and fetched nothing, so `npx` had nothing to run:
`npm` sent an `Accept` header, which an OS HTTP request cannot carry. Version ranges with parts left
out or combined (`^2.1`, `~1`, `1.x`, `>=1 <3`, `1 - 2`, `a || b`) now find their version,
prereleases count as they do in npm, and `latest` wins when the range takes it. A range that leaves
`latest` out needs the package's listing. If that is larger than the 8 MiB an OS response holds
(`typescript@^5`, `next@^15`), the versions come from npm's download counts at
`https://api.npmjs.org`, which name every version fetched in the last week. That is a second address
for the owner to approve; it is in `HTTP_EGRESS_PRESETS.npm` and `dev-registries`. Without it `npm`
ends with `NPM_LISTING_TOO_LARGE`, and one version named in full (`typescript@5.9.3`) installs.
Update the package and create the OS image again. As before, the OS's `node` loads ES modules only,
so `npx` runs tools written as ES modules and not CommonJS ones.

### From 0.10.0 to 0.11.0

0.11.0 needs Chronolog 0.3.7. Make pages and their OS anew.

- What a program writes is saved by the topic that ran it, in the same write. An app no longer signs
  that part: a write that carries it as well is refused (`os:applies_itself`, `proc:applies_itself`,
  `vm:applies_itself`).
- A text of any length can be pasted into a program. `deliverToProc` sends a long `stdin` in several
  writes, each once the program has room, and `createTypedInput`
  (`@chronolog/wasm-os/typed-input`) does the same for a terminal. `signal` (an `AbortSignal`) stops
  it, and the error names the text that was not delivered (`unsent`).
- Process proofs are off until Chronolog pins a new proof guest: `zk verify` refuses every receipt.

### From 0.9.1 to 0.10.0

0.10.0 needs Chronolog 0.3.6.

- A step of a process that its program makes fail (`proc:wasi:…`: it crashed, its output is too
  large) is submitted once. The process tree driver, the coprocessor and the HTTP gateway report it
  and go on only when the process changes. Another refused step waits, from one second to five
  minutes, twice as long each time. `explainFailure` words the reason.
- A step whose output is too long keeps the end of it, with Chronolog 0.3.6: the process's record
  then has `stdoutBytes`, `stderrBytes`, `stdoutDeltaBytes` and `stdoutDeltaRef`. A notebook reads a
  long reply (a plot) from that blob, and the run ledger names it (`replyRef`) in place of a digest.
  Follow such a process with `followOutput`, and read a long step with `stepOutputReader`
  (`@chronolog/wasm-os/run-output`).
- `upgradeOs` also binds the process tree to this package's program. Running processes keep their
  state and go on under it with their next step. Until then an old tree shows the end of a long
  output only, and a notebook cell with a long reply answers `kernel:no_reply`.
- `rg` and `fd` choose files and answer as the real tools do: ignored and hidden files stay out of a
  search, a path that does not exist and an option they do not know are errors (exit status 2), and
  line numbers need `-n`. A search of a single file names it only with `-H`.
- `pkg add figlet` installs one of the converted nixpkgs packages, and `pkg add nix` a `nix` command
  that evaluates and runs packages inside the sandbox.

Install only the companions you need. `readStarterPackageBytes`,
`installStarterPackages` and `readInteractiveAppProgram`
resolve the corresponding companion automatically and explain which package to
install when a known artifact is missing. Companion exports expose the artifact
filename as a subpath, for example `@chronolog/wasm-os-tools/js.wasm`.

## Wasm runtimes and tools

- **`chronolog-shell.wasm`** (~3 MiB): POSIX/bash shell, 35+ coreutils (`awk`, `xargs`, `grep -E`, `patch`, `tar`/`gzip`/`zstd`), CAS-native `git`, and in-shell `chronolog` CLI. The remaining Wasm modules are in `@chronolog/wasm-os-tools`.
- **`js.wasm`** (1.6 MiB): QuickJS-NG v0.18.0 ES2023+ runtime with Node's everyday modules (`crates/chronolog-js/lib`), a compiler for hot functions ([below](#compiled-javascript)), and `chronolog.*` for the log. `js.continuation.wasm` (4.2 MiB) is the same as a job program, for a terminal.
- **`rg.wasm`** (626 KiB) & **`fd.wasm`** (537 KiB): Deterministic `.gitignore`-aware code search & file finder (`--json`, globs, context).
- **`tendril-build.wasm`** (2.1 MiB): Oxc-powered JS/TS/JSX/TSX transpiler, minifier, Tendriller on-sandbox page builder, reducer determinism linter, and AST symbol outliner.
- **`tree-sitter.wasm`** (4.2 MiB): Multi-language parser, outliner, and query engine (TS/JS, Python, Rust, Go, C, JSON).
- **`wasm-tools.wasm`** (1.1 MiB): Bytecode Alliance WAT/Wasm compiler & validator.
- **`wcc.wasm`** (341 KiB + `wcc.lib.zip` 142 KiB): Self-hosted XCC C compiler and bundled libc for small Wasm builds.
- **`rustc.wasm`**: `rustc` and `cargo` of Rust 1.90.0. It checks ownership and borrowing itself, has mrustc (in the image, `/pkg/mrustc`) translate the crate and `/pkg/cc` compile it, and links the real standard library and test harness of 1.90.0. `cargo` resolves features, workspaces and `crates.io` packages, and runs `build.rs` and tests.
- **`zk.wasm`** (200 KiB): checks proofs of runs in the OS (`zk verify`).
- **`chronolog-tools.wasm`** (continuation `chronolog-tools.continuation.wasm`) & **`pkg-build.wasm`** (315 KiB): External-effect CLI tools (`curl`, `wget`, `zip`, `unzip`, `git-https`) and Nix recipe builder (`pkg build`). As `ld.so`, `chronolog-tools` starts a Linux executable: with Bun what `bun build --compile` made, else the OS's build of the same name. (`jq` and `sqlite3` come from the nixpkgs OS image; `npm` and `npx` come from the image's Node.js.)
- **Python**: not a starter tool. The image ships CPython 3.13, built from source (`packages/nix-autoport/python`, [Python wheels](../../docs/PYTHON_WHEELS.md#the-interpreter)), at `/pkg/python3` (`python3`, `python`, `py`) with the IPython libraries, a compiler for hot functions ([below](#compiled-python)), and pip; its `chronolog` module reaches SQL, log queries and the owner's HTTP egress through `/dev/chronolog`.
- **pip**: the real pip (`pip`, `pip3`, `python -m pip`, `%pip` in IPython and notebooks) installs into the shared drive's user site, `/mnt/shared/.venv` (`PYTHONUSERBASE`), which every run, job and kernel imports from. It installs wheels only: first from the image's wheelhouse at `/pkg/wheels` (offline, wasm32-wasi builds tagged `cp313-cp313-wasi_0_0_0_wasm32`), then pure-Python wheels from PyPI, fetched through the owner's HTTP approval and replayed from the receipts (8 MiB per response). Binary wheels for other platforms and source-only projects are refused with a message naming what the image has. A fetch needs a job (the terminal's `pip`, a notebook cell); a one-shot `python -m pip` installs from the wheelhouse only.

### Compiled Python

A Python function that calculates with numbers and with sequences of numbers (`list`, `bytearray`, `bytes`, `array.array`, `memoryview`) is compiled to WebAssembly once it is hot: one that loops or calls itself with its second call, another one after 2,000. A loop over a `range` or a `while` loop that calculates is compiled in its 64th round, also at the top of a script. Loops then run 10 to 50 times faster. Compiling takes 20 to 80 ms per function. `chronolog_hot` finds these functions and `chronolog_kernels` compiles them, for the types they are called with.

A compiled function does what the interpreter does. It is the same object, uses globals and builtins as they are at the time, and gives the same exceptions. Where a call meets something it was not compiled for (another type, an integer over 64 bits, an index out of range), its stores are taken back and the interpreter runs that call from its start. A function to which this happens often, or that is traced or profiled, goes back to the interpreter for good.

- `CHRONOLOG_JIT=0` leaves everything to the interpreter. `chronolog_jit.stats()` says what was compiled and how many calls ran compiled.
- `@chronolog_jit.jit` compiles a function at once, by its annotations or `types={'n': 'int', 'data': 'list_float'}`. It also takes functions that work with other objects. Those only save the interpreter's own work, 10 to 30 percent, and have no frame of their own for `sys._getframe()` or a debugger, so they are not compiled unasked.
- NumPy and other extension modules are compiled code already. Python code around them that uses their objects stays in the interpreter.

### Compiled JavaScript

`node` compiles hot functions to WebAssembly too. When it does is counted and not timed, so every device compiles at the same call.

- A function that calculates with numbers and typed arrays gets fast code after about 4,000 rounds of its loops or calls of itself, or 16,000 other calls. Its loops then run 5 to 7 times faster. Where a call meets something else (another type, an index out of range), its stores are taken back and the interpreter runs that call from its start.
- A function that works with objects, strings and arrays gets general code after 16,000 rounds. It needs 2 to 8 times less fuel; its time changes little, from 12 percent more to 50 percent less.
- A long loop is compiled while it runs, also in a function that is called only once and at the top of a script.
- After a program has replaced built-in functions that the compiler uses, all stays in the interpreter.

`CHRONOLOG_JIT=0` or `node --no-jit` leaves everything to the interpreter. `chronolog.jit` (`node:jit`) has `stats()`, which says what was compiled, and `compile(fn, types)`, which compiles at once or throws. At a prompt only general code runs, because Ctrl-C can stop it. A process compiles up to 512 functions by itself, and Python likewise.

The host needs the matching `@chronolog/peer-session` runtime. In this
checkout, `npm ci --ignore-scripts` installs the exact version in the root `package.json`.
Programs that stop and go on are compiled by that runtime; no other compiler is needed.

For an existing log, [inspect and update the binding](../../docs/AGENTIC_SANDBOX_GUIDE.md#update-an-existing-image) before starting a new job. On a direct session, use `await app.caughtUp()` before treating an empty first read as an empty drive. Changes to the image, the environment lock and the page UI are separate operations.

## Quick Start

```js
import { createOs, runOnOs } from '@chronolog/wasm-os'
import { installStarterPackages } from '@chronolog/wasm-os/packages'

// A new log with the os domain and a bound vfs drive, on a device with bind authority.
await app.caughtUp()
await createOs(app, { name: 'dev', drive: 'vfs' })
await installStarterPackages(app, { name: 'dev', packages: ['js', 'jq', 'rg', 'fd'] })

// A command is submitted at once and its local fold is the result; the run's
// /mnt writes (chronolog/vfs) and staged topic writes apply in the same write.
// One that changed nothing is answered and not logged (`stored: false`).
const res = await runOnOs(app, {
  name: 'dev',
  cmd: 'printf "hello world\\n" > /mnt/hi.txt && rg world /mnt/hi.txt',
})
if (!res.result) throw new Error(res.code ?? 'OS result unavailable')
console.log(res.result.stdout)
```

Every OS operation (installs, commands, SQL writes, process steps, watches, HTTP
deliveries) acts on this device's fold at once, like any optimistic app; a write the log
later refuses is an ordinary rejection. Finality is an opt-in hook (`op.finalized()`,
`whenFinal`, `factStatus`, `queryFinal`) for a transaction that needs global agreement. The
package uses it only for registry `name@version` claims, which show as pending at once. Create
the log's OS domain with `settlement: osSettlement(host.info())` (exported here and from
`/browser`): a host with a voter key (a Tendriller page service) is the notary; without one
the owner and admin devices vote (`OWNER_SETTLEMENT`). A write that reaches the signers after
they closed its time is written again by its device. See
[order and finality](../../docs/ARCHITECTURE.md#order-and-finality).

## Signed mail, root by consensus and process commands

Declare `os/dev`, `vfs`, and any service topics you use in the same log domain.
`createOs` binds an unbound declared drive with native VFS policy: participants
can write their own `/home/<user>` and only administrators can write `/system`.
It does not replace a prebound drive. To compose the policy before binding, use
`osVfsPolicy(accountsTopic, { lockedPaths, maxFileBytes })` or
`bindOsVfs(app, { accountsTopic, drive, domain, policy: { lockedPaths, maxFileBytes } })`.

```js
import { bindOsServices, runOnOs } from '@chronolog/wasm-os'

await bindOsServices(app, { name: 'dev' }) // defaults: mail, sudo (pass `minQuorum` to raise every quorum; later: `setSudoRules`)
await runOnOs(app, { name: 'dev', cmd: 'chronolog mail send alice "Hello"', writes: ['mail'] })
const mail = await runOnOs(app, { name: 'dev', cmd: 'chronolog mail read alice' })
```

For browser/Workers setups, `bindOsServicesFromBytes` takes `accountsTopic`. The reducers
come with the package, so a browser and Node store the same program.
Set either service topic to `null` to omit it. The CLI accepts
`chronolog <mail|sudo|proc> --topic <name> …` for an alternate binding.

- **Mail:** `send {to, body}`, `read {ids}` and `mailbox {to}`. The reducer records the signed
  author key, account principal, username, UID, identity kind, and effective
  transaction time. Use a subsequent command to read committed mail; the
  runtime refuses a read of a topic after staging a write to it in that run.
  The topic is readable to log readers, not private mail. A mailbox keeps 2,048 messages
  and 2 MiB, and the topic 8,192 and 8 MiB. Past that the oldest that its recipient has read goes:
  they say so with `chronolog mail mark-read [id...]`. Unread mail never goes. Where it
  leaves no room, `send` is refused with `mail:mailbox_full` or `mail:store_full`.
- **Requests** (only where `requests` names a topic): programs ask a person to do something
  with their own key, such as a payment. `@chronolog/wasm-os/requests` has the page's side
  ([how](../../docs/VERIFIABLE_COMPUTING.md#how-a-program-asks-for-a-payment)).
- **Sudo (root by consensus):** there is no uid 0 and no administrator
  approval. `sudo <command...>` (the same as `chronolog sudo`) stages
  `request {argv, cwd, quorum}` and needs `writes: ['sudo']`. The page passes
  the number of people present as `CHRONOLOG_PRESENT`; the quorum is a majority,
  `floor(n/2)+1`, clamped to 1..64 and raised to the binding's `minQuorum`.
  The request ID is `<opId>:<updateIndex>:<index>`; the requester's ballot counts
  yes. `vote {id, approve}` (shell: `sudo --vote <id> yes|no`) takes one ballot
  per account principal while the request is `voting` and before
  `deadlineMs` (request time + 120 s). Yes votes reaching the quorum approve it;
  no votes reaching the quorum deny it. Queries: `get {id, nowMs?}` and
  `recent {limit?, nowMs?}` (at most 32). With `nowMs`, an open vote past its
  deadline, or an unused approval 120 s after it, reads as `expired`
  (`sudoView` in `@chronolog/wasm-os/accounts` does the same).
  Bind the OS topic with `createOs(app, { name, sudoTopic: 'sudo' })` to accept
  root runs. Once approved, the requester submits one fact:
  `[os/<name> run {command: {argv, cwd}}, sudo execute {id}]` (the run's drive
  and staged writes apply right after it), with `argv` and `cwd` exactly as voted. The OS
  topic checks the prior sudo state before running: approved, unused, signed by
  the requester, inside the window, same argv and cwd. The command then sees
  `USER=root`, `UID=0`, `HOME=/root`, `SUDO_USER` and `SUDO_UID`, so `whoami`
  and `id` show root, and its result's `user` is `root`. `execute` must be
  the fact's last update; it checks the same rules and the run's result again,
  then records `executed {opId, operationId, timeMs}`. A second execution is
  rejected, so is the whole fact. A root run may install and remove under any
  name in `/pkg`. `runApproved` (`@chronolog/wasm-os/root-run`) submits all this.
  Root does **not** bypass anything else: drive writes go through
  `chronolog/vfs` and staged topic writes apply as the signer, so `/system` and
  other users' homes stay administrator-only, and `applyEnv` stays
  administrator-only. The quorum comes from the requester's page; a reducer
  cannot count who is present. A requester alone, or one who reports a single
  person present, approves their own request unless `minQuorum` is higher.
- **Installs:** `/pkg/<name>` is one name for everybody in an OS. A member who may
  write installs under a name that neither a package nor one of the image's
  programs has, and only they or an administrator can change or remove it then.
  Guests never install. Bind the OS with `installs: 'administrators'` to leave
  all of it to administrators and approved votes. In a run, `pkg add`,
  `pkg remove`, `chronolog pkg install <name> <cas-ref> [description]` and
  `chronolog pkg remove <name>` follow the same rule: what its user may change
  changes when the command commits, and for the rest the command files a `sudo`
  request and says so. A run reads its OS's topic in `CHRONOLOG_OS_TOPIC`, and
  in `CHRONOLOG_NEEDS_VOTE` a JSON list of the installed names and jobs it needs a vote for
  (`"*"` is every name); what the image has under `/pkg` needs one too, and the OS
  knows those names from its image (`config.programs`). `UID=0` alone is root. No caller can set these.
  A run installs only packages that its write brings (`run.brings`, also the
  write's `content`), so the log takes no name for a package that nobody can get.
  One that lacks some changes nothing and answers a record with `brings` and
  `exitCode: null`. `runOnOs` and `runApproved` then write it again with them,
  under an operation id made from the first. Pass
  `provide: refs => provideNixPackages(app.cas, source, refs)` where the log's
  host doesn't hold the catalogue. An app that submits runs itself uses
  `submitRun`, or `lackingPackages`, `preparePackages` and `bringing`. Running a
  program of your own needs no installed name: start it in a process tree of its own.
- **A process tree of your own:** `bindProcTree(app, { rootPid, ... })` gives
  `proc-tree/<rootPid>` its reducer, in that topic's own branch (`setReducer`).
  Whoever may write can do it, with programs nobody else has allowed, and the
  tree is theirs: a second introduction is refused as `PROC_TREE_REFUSED:<topic>:<reason>`.
  A tree for all processes (`procs`, `proc-tree/*`) is still bound by the log's
  administrators.
- **Processes:** `bindProcTree` sets up the standard proc-tree component with an
  adapter for what a shell stages. Declare `writes: ['procs']` for shell `proc send`
  and `proc signal`. The component applies deliveries/signals as the original
  signer and enforces the process's permissions. `writers` requires a member
  writer; use `anyone` if the process should accept guest input. Stage the
  proc fact and let it fold before the driver steps it. Files on the drive never
  enqueue messages or send signals; a driver `watches` entry wakes a process
  when a watched topic or drive prefix changes.
- **Foreground jobs:** a terminal runs a terminal program (nano, sqlite3, bc)
  as a resumable process on its tty. `execOnOs(app, { name, argv, pid, tty:
  {cols, rows} })` submits `[os/<name> exec {command: {argv, cwd?, env?}, pid,
  tty, permissions?}, procs start {pid}]`. The OS topic picks the
  program's job build (an installed package's `job`, else the binding's
  `jobs`), the caller's account environment and the fuel budget, and sends the
  process tree the spawn, which `start` runs in the same write; without it the exec is refused
  (`os:exec_unstarted`). A program with no job build is refused
  (`os:not_a_terminal_program`); run it with `run`. Every input then is one
  `procs deliver {kind: 'stdin', step: true}` operation: the terminal's line
  discipline echoes and edits in cooked mode, passes bytes in raw mode, and
  turns ^C, ^\ and ^Z into signals. A program that exports its libc `raise`
  takes them where it waits: the read is interrupted (EINTR) after `raise` ran
  its handler, so ^C is KeyboardInterrupt in CPython. Each input gets the whole budget, so a
  runaway input is refused and the process keeps its last checkpoint. A long
  text (a paste) goes in pieces, since a process takes only so much at once:
  `deliverToProc` does it for a `stdin`, `createTypedInput`
  (`@chronolog/wasm-os/typed-input`) for a terminal, where later keys follow the
  text and Ctrl-C drops the rest. A
  `jobs` entry `{ descriptor, argv, env, maxFuel }` is a launcher: `argv` replaces
  the command name and `env` goes under the account's. A job descriptor pins
  the image's `/pkg` mounts; the spawn adds the packages installed since.
  `python`/`python3` run CPython's REPL or a script whose `input()` waits for
  the terminal, and `ipython` runs `python3 -m chronolog_ipython`, each with
  `PYTHON_FUEL` (256 billion, enough for a pip install of numpy and pandas) per input, as a notebook kernel's cell gets, where the image ships `/pkg/python3`. Bind `procs` with `jobDescriptors(config)` among its
  `derive.descriptors`; query `os/<name> {query: 'jobs'}` for the commands.

What a run or process writes to other topics (files for the drive, rows, pushes,
messages) goes to them with its answer (`applies`) and applies in the same write,
or the whole write is refused. So its signed write is the run alone. A topic takes
such commands only from the topics its binding names: bind your own database or
process tree with `config: { takesFrom: COMMAND_SENDERS }` (`jobs.ts`), or its
part is refused with `APPLY_NOT_TAKEN:<topic>`. `writes` is what a
run may write (by default the page's `db`, `sql`, `source`, `wm`, `mail`,
`sudo` and `requests` topics, or its policy's `writes`), never a guess from the command. Route new commands through these topics, not
files in `/var/mail`, `/var/spool/sudo`, or `/var/run/bus`. Those files are
ordinary VFS data. No preexisting log reducer or file is migrated in place.

## Subpath Exports

| Export | Purpose |
|---|---|
| `@chronolog/wasm-os` | Node host API (`createOs`, `upgradeOs`, `runOnOs`, `createSandbox`, `bindOsServices`, `osImageRoot`) |
| `@chronolog/wasm-os/browser` | Browser / Workers-safe helpers (zero `node:*` imports) |
| `@chronolog/wasm-os/settlement` | Zero-session leaf for OS topic names and settlement policies (`osTopic`, `OWNER_SETTLEMENT`, `osSettlement`) |
| `@chronolog/wasm-os/sandbox` | Browser-safe high-level Agentic P2P Coding Sandbox SDK (`openSandbox`, VFS helpers, speculative forks, `agentTools`) |
| `@chronolog/wasm-os/accounts` | Account principal helpers, `sudoView`, and fuel/limit constants (`MEMBER_MAX_FUEL`, etc.) |
| `@chronolog/wasm-os/packages` | Optional `/pkg/*` starter artifact resolution & `installStarterPackages` |
| `@chronolog/wasm-os/env` | Declarative `chronolog.env.json` manifests, lockfiles, nixpkgs/OCI/PyPI/npm importers |
| `@chronolog/wasm-os/oci` | `importOciImageToCas`: WebAssembly images from OCI registries |
| `@chronolog/wasm-os/converge` | Atomic `diffEnv` & `applyEnv` convergence |
| `@chronolog/wasm-os/registry` | Signed `chronolog/registry` FTS5 package channels |
| `@chronolog/wasm-os/preinstalled` | Browser-safe `imagePackages` and `pythonImagePackages`: the preinstalled nixpkgs commands and Python from served artifacts |
| `@chronolog/wasm-os/nix-catalogue` | Browser-safe: search the catalogue of converted nixpkgs packages and lock some for a log whose host holds it (`lockNixCatalogue`) |
| `@chronolog/wasm-os/nix-catalogue-node` | Load the catalogue, fetch single packages, or store it whole on a host (`storeNixCatalogue`) |
| `@chronolog/wasm-os/root-run` | Browser-safe: perform the root run a passed `sudo` vote allows (`runApproved`) |
| `@chronolog/wasm-os/pkg-build` | Browser-safe: build a package from its Nix recipe in the OS and install it (`buildPackage`), or serve the terminal's `pkg build` (`servePackageBuilds`) |
| `@chronolog/wasm-os/install-built` | Install digest-approved WASI commands from a public drive (`installOsPackageFromVfs`) |
| `@chronolog/wasm-os/build-claims` | Browser-safe `chronolog-build/cc/v1` compile claim helpers (`ccBuildSpec`) |
| `@chronolog/wasm-os/release-trust` | Browser-safe `verifyRelease`: trusted publishers and a quorum of builders who rebuilt it |
| `@chronolog/wasm-os/verify` | Browser-safe cohesive verification entrypoint re-exporting `build-claims`, `release-trust`, `provenance`, `timeline`, `fork`, `friendly-errors`, `preview`, and `operation` |
| `@chronolog/wasm-os/provenance` | Browser-safe file and run provenance queries (`runProvenance`, `pathProvenance`, `fileHistory`) |
| `@chronolog/wasm-os/fork` | O(1) `forkComputer` (VFS + SQL + Git + suspended `proc-tree`) |
| `@chronolog/wasm-os/timeline` | The machine's moments (`machineMoments`), the machine at one of them (`openPast`), restoring a file or folder from it (`restoreFromPast`) and the difference between two machines (`diffMachines`) |
| `@chronolog/wasm-os/procs` | Browser-safe cohesive process-tree entrypoint re-exporting `proc-tree`, `start-ahead`, `proc-coprocessor`, `slice-fuel`, `proc-interactions`, `jobs`, `effect-jobs`, `typed-input`, `continuation-file`, `run-output`, `stopped`, `step-refusals`, `http`, `interaction`, `control-surface`, and `persistent-surface` |
| `@chronolog/wasm-os/interactive-apps` | Node loader for optional precompiled interactive apps from `@chronolog/wasm-os-apps` (`INTERACTIVE_APPS`, `readInteractiveAppProgram`) |
| `@chronolog/wasm-os/live-session` | A page's side of a process that runs live: `openLiveSession` (`onEnd`: the process ended, by a signal say), seats (`takeSeat`, `leaveSeat`), `openLiveProcessIn`, `liveTree` |
| `@chronolog/wasm-os/live-lines` | The lines by which a game or a simulation is told its ticks and answers with pictures, events and digests: `liveLines` and what reads the answers |
| `@chronolog/wasm-os/live-process` | The worker's side: `serveLiveProcesses()` runs the process between two commands of the log, with nothing signed or stored |
| `@chronolog/wasm-os/process-input` | `openProcessInput`: what somebody types into or does to a process, as drafts of the log that the others see at once (browser safe) |
| `@chronolog/wasm-os/proc-tree` | Sleep-at-zero-cost resident daemons and process-tree driver (`createProcTreeDriver`). It sizes the steps of a job that runs on by this device's clock, at most about 4 s each ([`slice-fuel.ts`](src/slice-fuel.ts)) |
| `@chronolog/wasm-os/start-ahead` | `startAhead(app, launch)`: makes the start of a likely launch before it is asked for (browser safe) |
| `@chronolog/wasm-os/terminal-capture` | Browser-safe programmatic terminal screen/scrollback capture and structured wait conditions (`captureTerminal`, `waitForTerminal`) for agents interacting with `proc-tree` jobs |
| `@chronolog/wasm-os/terminal-protocols` | Browser-safe parser/scanner for Program Status Protocol (OSC 7501), Program Resume Protocol (OSC 7577), and Shell Integration prompt markers (OSC 133) |
| `@chronolog/wasm-os/proc-coprocessor` | Browser-safe cross-peer coprocessor & live process activity tracking (`createProcessCoprocessor`) |
| `@chronolog/wasm-os/proc-interactions` | Browser-safe process interaction protocol: input guards, checked multi-step `interact`, terminal policies, step-history slimming, and room permissions |
| `@chronolog/wasm-os/jobs` | Browser-safe foreground jobs: `foregroundArgv`, `execOnOs`, `imageJobs`, `putJobProgram`; and `listProcesses`, the processes of the whole OS |
| `@chronolog/wasm-os/effect-jobs` | Browser-safe external-effect job classification (`classifyEffectCommand`, `effectsForJob`, `TOOL_JOBS`) |
| `@chronolog/wasm-os/typed-input` | Browser-safe chunked terminal input / paste delivery (`createTypedInput`) |
| `@chronolog/wasm-os/continuation-file` | A job program as the packages ship it: `readContinuationFile(manifest, wasm)` for `<name>.continuation.{json,wasm}`, and the writer |
| `@chronolog/wasm-os/run-output` | Browser-safe streaming/truncated process output readers (`followOutput`, `stepOutputReader`, `readRunOutput`) |
| `@chronolog/wasm-os/stopped` | Browser-safe inspection and moderation for commands that stopped a fold (`stoppedCommands`, `takeBackCommand`) |
| `@chronolog/wasm-os/step-refusals` | Browser-safe backoff and retry classification for refused process steps (`stepRefusals`, `failsAlways`, `overBudget`), and what a step has to find (`stepFence`) |
| `@chronolog/wasm-os/slice-fuel` | Zero-session browser-safe adaptive process quantum sizing (`sliceFuel`, `MAX_SLICE_FUEL`, `MIN_SLICE_FUEL`) |
| `@chronolog/wasm-os/waits-for` | Zero-dep browser-safe predicate checking whether a live process waits for an account (`waitsForAccount`) |
| `@chronolog/wasm-os/notebook` | Browser-safe cohesive notebook entrypoint re-exporting `notebook-kernel` and `notebook-outputs` |
| `@chronolog/wasm-os/notebook-kernel` | Browser-safe shared CPython notebook kernel protocol and lifecycle helpers |
| `@chronolog/wasm-os/notebook-outputs` | Browser-safe notebook output files: plots stored on the shared drive by sha256 and read back when shown |
| `@chronolog/wasm-os/operation` | Portable `chronolog/operation/v1` planning and reconciliation (`operation`, `planOperations`, `invalidated`, `mergeFields`) |
| `@chronolog/wasm-os/interaction` | Local disposable-interpreter interaction experiments and commutation checks (`reconcileInteractions`, `compareSuccessors`) |
| `@chronolog/wasm-os/control-surface` | Browser-safe control-driven document surface adapter (`createControlSurface`) |
| `@chronolog/wasm-os/persistent-surface` | Browser-safe persistent surface observation, diffing, and reconciliation (`observePaths`, `observeRows`, `reconcileSurface`) |
| `@chronolog/wasm-os/http` | Portable owner-approved HTTPS egress with recorded receipts |
| `@chronolog/wasm-os/preview` | Verify staged branch outputs and construct a preview tree (`readPreviewTree`) |
| `@chronolog/wasm-os/friendly-errors` | Browser-safe plain words for every code the OS can surface (`explainFailure`), the time and memory limits, and real suggestions for a missing command or Python module |
| `@chronolog/wasm-os/requests` | What programs ask a person to do with their own key: `openRequests` and `answerRequest` |
| `@chronolog/wasm-os/run-work` | Browser-safe: a program with its input as a work that runs without a log (`workOf`), and running one (`runWork`) |
| `@chronolog/wasm-os/run-sandbox` | Node: runs somebody else's work in a process of its own, in bubblewrap where that works (`runSandbox`) |
| `@chronolog/wasm-os/executor` | Node: does the runs that a desk shows (`executor`) and checks those of others (`checker`, `evaluateRequests`) |
| `@chronolog/wasm-os/builders-desk` | Node: a log's `builders` topic as such a desk (`buildersDesk`), and serving over it (`serveRuns`) |
| `@chronolog/wasm-os/run-on` | Node: run a program here (`runHere`), or ask a named member to (`askRun`, `collectRun`, `forgetAsk`) ([how](../../docs/VERIFIABLE_COMPUTING.md#8-having-a-program-run-by-somebody-else)) |
| `@chronolog/wasm-os/every` | Node: have members run a program again and again while this device is away (`askEvery`, `collectEvery`, `endEvery`; [how](../../docs/STANDING_TASKS.md)) |
| `@chronolog/wasm-os/task-runner` | Node: runs the standing tasks in which this device has a seat (`tasksDesk`, `runTasks`, `slotsDone`) |
| `@chronolog/wasm-os/task-step` | Browser-safe: when a seat of a standing task runs a slot, says its beat and looks again, as plain functions |
| `@chronolog/wasm-os/run-private` | Node: have three named members run a program on input that none of them can read alone (`askPrivate`, `collectPrivate`, `forgetPrivate`; [how](../../docs/PRIVATE_RUNS.md)) |
| `@chronolog/wasm-os/split-seat` | Node: takes a seat in such runs (`serveSeats`, `leaveSeats`) |
| `@chronolog/wasm-os/groups-desk` | Node: a log's `groups` topic as both of them see it (`groupsDesk`, `phaseOf`, `worthAgain`) |
| `@chronolog/wasm-os/split-circuit` | Node: what a group computes, compiled from a program (`secretCompiler`) |
| `@chronolog/wasm-os/network` | Which sites programs may use, and the serving of it: `setNetwork(app, 'any')` for everybody, `networkOf`, `serveNetwork(app, { ask })` for what this device started |
| `@chronolog/wasm-os/run-online` | `runOnline(app, { cmd, access })`: one command with network access from start to end, as a job that this device steps and fetches for |
| `@chronolog/wasm-os/outside` | HTTP for programs that ask for it through `/dev/http`, as real Node does: `createOutside(app, { owner, approve, vault, ... })` makes the requests on this device and writes the answers onto the log as they come. In a shared terminal each request goes to a device of whoever typed the line. `services` names origins that the page answers itself, such as `https://tendril.internal`. With a `vault` the program holds placeholders for keys and tokens, without one the values |
| `@chronolog/wasm-os/vault` | Keys that programs use without having them: `keepSecret` gives a placeholder, and `outside` puts the key in its place for the sites it is for |
| `@chronolog/wasm-os/device-store` | `deviceStore(name)`: what stays on this device, such as the vault, in IndexedDB |
| `@chronolog/wasm-os/drive-watch` | `createDriveWatch(app, { mine })` wakes programs that watch the drive (`fs.watch`, inotify) when somebody changes what they watch |
| `@chronolog/wasm-os/run-record` | Records of runs: `recordsOf`, `exportRun` and `checkRun`, with which anybody can run one again without the log and compare |
| `@chronolog/wasm-os/terminal-protocols` | Browser-safe OSC 7501 program status and OSC 7577 resume hint parsers, formatters, and state trackers |
| `@chronolog/wasm-os/terminal-capture` | Browser-safe terminal output stream scanner, clean capture buffer, and wait predicates |
| `@chronolog/wasm-os/shapes` | Shared JSDoc/TypeScript type definitions only (no runtime exports) |
| `@chronolog/wasm-os/package.json` | Package manifest metadata |

See the [sandbox guide](../../docs/AGENTIC_SANDBOX_GUIDE.md) for CPython,
mediated HTTP and preview publication. The [specialty
toolchains](../specialty/README.md) are built separately.

## CLI

```bash
npx chronolog env search json
npx chronolog env add figlet pypi:rich                 # writes the manifest and the lock
npx chronolog env apply --session host.mjs --os dev
npx chronolog env init --preset web                    # or start from a preset
```

`figlet` is a nixpkgs package; most need no Nix, because they were converted
in advance. See [Set up the environment](../../docs/AGENTIC_SANDBOX_GUIDE.md#set-up-the-environment).

For a custom manifest, `env init --execution-policy wasm-only` writes
`executionBackend`. Without the flag the preset is unchanged. Signed Core
resolution requires an unmodified preset.

## License

MIT

# Architecture (`chronolog-os`)

`chronolog-os` turns any Chronolog log into a complete, deterministic, forkable computer — and
**nothing ever runs outside a Chronolog reducer**. It ships two tiers on one unified CAS & derivation
contract:

1. **Primary Tier — Svelte Chronolog-Native Wasm OS (`os/<name>` + `chronolog/proc-tree` on `wasi-proc-v3`):**
   - Zero boot, **~12–25 ms** warm local branch/ephemeral execution, instant cold join in browsers,
     Edge workers, laptops, and servers.
   - Ships `chronolog-shell.wasm` (3.8 MiB Rust shell + 35+ coreutils + CAS-native `git` + structured
     `result.cwd`) plus unified `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`) `/pkg/*` packages:
     QuickJS-NG `js.wasm` (1.6 MiB), `jaq` `jq.wasm` (997 KiB), Oxc `tendril-build.wasm` (2.1 MiB
     page builder + transpiler + reducer linter + `/pkg/ast`), SQLite `sqlite3.wasm` (1.4 MiB),
     and the image's CPython 3.13 (`/pkg/python3`, with IPython and PyPI pure-wheel CAS `libRoot` mounts).
   - Signed `chronolog/registry` package channels, declarative `chronolog.env.json` manifests, O(1)
     `forkComputer`, sleep-at-zero-cost `chronolog/proc-tree` daemons, cross-log `pure: true`
     build caching, and submit-first runs with simulated read-only commands (`ephemeral: 'auto'`).
   - See [Agentic Sandbox Guide](AGENTIC_SANDBOX_GUIDE.md).
2. **Compatibility Tier — Deterministic RV64GC / AArch64 Linux Machines (`vm/<name>`):**
   - Runs unmodified Linux 6.6 + Alpine 3.21 ELF binaries strictly inside Chronolog derivations
     (`chronolog:machine`, optionally accelerated by a Cranelift N-API jet) for workloads that
     genuinely require a Linux kernel ABI.

---

## 1. Design Principles

1. **Processes run only in reducers.** Neither `os/<name>` (`wasi-proc-v3`), `chronolog/proc-tree`,
   nor `vm/<name>` (`chronolog:machine`) ever spawns an external daemon or host PTY. A peer that runs
   a command attests it; every other replica adopts the attestation (with fine-grained read-set
   validation) or re-executes deterministically.
2. **Consumer of `@chronolog/*` only.** No forks of Chronolog core; the packages come from npm at an exact version.
3. **No ambient non-determinism.** Time advances from executed cycles and the fact's time; entropy comes from a deterministic stream seeded by `vmgenid`; the 9P server answers from the drive as the fold finds it.
4. **No secrets in the guest.** A command has no signing or network: its output depends only on the machine it runs on, the command, its time and what it read from the log.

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
| `0x1000_1000` | VirtIO-MMIO `9p` | `9` | `1` | `9P2000.L`: the drive at `/mnt` and the `/chronolog` control files, served by the device host |
| `0x1000_2000` | VirtIO-MMIO `rng` | `4` | `2` | Deterministic `vmgenid`-seeded SplitMix64 entropy |
| `0x1000_4000` | `vmgenid` + RNG MMIO | — | `12` | 16-byte fork generation ID rotated on `fork()` |
| `0x1000_7000` | VirtIO-MMIO `vsock` | `19` | `5` | `AF_VSOCK` to `chronolog-execd`: the device host hands it the command |
| `0x8000_0000` | Main RAM | — | — | Paged memory, a Merkle tree of pages in CAS |

### Verification Status

- The [pinned RISC-V suite](../scripts/verify-riscv-isa.mjs) compares pass results and cycle counts for 111 physical and 111 Sv39 virtual-memory programs across the native and WASI interpreters.
- **Real upstream kernel:** Unmodified Linux **6.6.75** (`riscv64`) booting a 43-package upstream **Alpine 3.21** rootfs (`python3` 3.12, `git` 2.47, `sqlite3` 3.48, `bash`, `jq`, `curl`).

---

## 3. Checkpoints

A machine's state (`chronolog-machine/v1`) is a device snapshot (CPU registers and CSRs, interrupt
controllers, UART, VirtIO queues), the root of its RAM page tree, and the device host's 9P state
(fids, open-unlinked files, locks). RAM pages are content-addressed, so unchanged pages are shared
between the image, sessions and replicas, and a run faults in only the pages it touches
(`tests/machine-host-sandbox.test.mjs` runs a command with every page fetched on demand and gets the
same output and usage).

---

## 4. Shared Machines as Reducers (`chronolog:derive`, `packages/vm/src/machine-host`)

A shared machine is a durable reducer every follower folds, and the only way Linux runs. The `vm/<name>` topic holds the machine's image and any sessions, each a checkpoint (a `chronolog-machine/v1` state: device snapshot and RAM page roots, 9P fids/orphans/locks, the next vsock port), and sleeps as that state. It wakes only for an operation: `boot` (an administrator's) boots a boot bundle (`riscv-core/ts/boot.mjs`: firmware, kernel, initramfs and boot arguments in one CAS page file) in a derivation until `chronolog-execd` answers and makes that checkpoint the image; `run` runs one command. Its `run` asks `chronolog:derive` for the command's output: the binding's descriptor (`chronolog-machine-descriptor/v1`: the canonical emulator reactor, the device-host package, RAM and fuel ceilings) run on `(machine, command, time, author, opId)` against the drive as the fold finds it. The run returns the topics it wrote as derived applies (Chronolog `docs/PARALLEL_FOLDS.md`), so the fold runs the drive's `applyFrom` right after it in the same part, as for an OS run; machine and drive share a domain, so the run and its writes are one atomic write the caller signs as one part. The topic keeps its newest results (`config.results`), and a run that changes nothing else keeps the state as it was, so such runs on one machine go on at once.

- **The device host** (`machine-host/`) is synchronous sandbox code: the 9P server over a `Drive`, the `chronolog-execd` conversation, and the pump. Idle time skips to the guest's next timer; the run ends at the first quiet moment after the answer. A command past its cycle budget is rejected and changes nothing.
- **Operation and attestation in one fact.** `authorCommand({ attest: true })` folds the write once before signing, runs its derivations, and signs an execution claim for each (the output's CAS root) into the fact itself. Claims are evidence, so the operation's identity does not change.
- **Trust or recompute.** A replica with `trust` takes an output that enough trusted signers claimed, provided the descriptor's `valid` query accepts it for the drive as the replica has it. Otherwise, and always under `execute`, it runs the command. An honest claim gives the output execution would, so replicas with different policies agree. The guest is charged the same either way.
- **Policies.** `execute` runs every command. `trust` takes eligible claims and runs the rest, including any where two trusted outputs disagree, which it runs rather than choosing. `claims-only` is for a replica that cannot run machines: without a valid eligible claim it waits, reporting `DERIVATION_AWAITING_ATTESTATION` (or `DERIVATION_DISPUTED`) in `interruptedFolds`, and retries as claims arrive. A device fault (missing content, a failed run) never becomes a rejection: the fold stops before the fact and tries again.
- **One domain, so waits are shared.** A command's drive writes must be known before anything after it reads the drive, so the machine lives in the drive's domain. For a `claims-only` reader, a command waiting for attestation also holds back the drive writes ordered after it.
- **Nothing leaves on an unrun claim.** A final read (`queryFinal`, which effect release uses) first runs every answer the replica took from claims. If running one contradicts its claim, the replica refolds the domain with the result it computed and records the contradiction in `derivationEvidence`. A `claims-only` replica answers `pending: unverified-claims`.
- **One machine, many users.** A command runs as its signer's Linux user. The signer's principal is its account (`tx.account`: every device of a member's account, or a signed-in guest's), else its key (`signerPrincipal`), so no one can act as another and one person is one user on every device. The topic keeps the users (`accounts`: principal → `{ user, uid }`, uids from 1001 in log order): `account { name }` takes a name without running anything, and a first `run` takes one from `command.name` unless the binding says users are claimed (`accounts: 'claimed'`). A run's inputs name only its own user, and its context holds them all: `chronolog-execd` installs that single user in `/etc/passwd` in-process (no extra setup round trip or shell forks), and every other lookup goes through `chronolog nscd` (musl's nscd protocol) to the share's `/chronolog/users/{name,uid}/<key>`, which records each lookup in the run's reads (as does a home's owner), so a new user leaves every claim that never looked it up valid. No command runs as root: `chronolog-execd` refuses an exec without a user (`EXEC_NO_ACCOUNT`). Passwd lines, its own and `chronolog nscd`'s, leave GECOS empty, so no user can read which account is behind another. Caches default to `/tmp/.cache-<user>` (`cacheEnv`), never the drive. Homes are `/home/<user>` on the drive (the guest bind-mounts `/mnt/home` once), so they outlive the run and are the same in every session. The 9P server reports each home as its user's under the stored modes, so Linux itself refuses a write into someone else's home. Everything else on the drive stays open to every user. `config.owners` (`[{ account } | { key }]`) limits who may write the topic at all (`vm:not_owner`). A topic starts with no image (`vmTopicState(null)`); `boot` makes it. The last 32 results are a shared transcript: who ran what (`principal`, `user`, `command` without stdin or env), when, and what it printed.
- **The log from inside a command.** The descriptor `queriesLog`s: Chronolog runs the host against the vm reducer's view of the log, so the share's control files (`/chronolog/log/query`, `/chronolog/db/{query,sql,exec}`, `/chronolog/source/{query,blob,put-blob,push}`, `machine-host/log-port.mjs`) answer `chronolog query`, `chronolog sql`, and `git-remote-chronolog` reads with `ctx.query` (and `chronolog:cas` for source trees/blobs), and record each question with a digest of its answer; the host's `valid` asks them again, and a replica uses an answer (its own or an attested one) only in a view where they answer the same. Writes are staged for the SQL or Git source topics the command declares (`run { writes: ['db', 'db/<name>', 'source', 'source/<name>'] }`), returned as derived `applies` for the fact, and applied via `applyFrom` on each topic it wrote (`chronolog/sql` or `chronolog/source` `applyFrom`), so a command and every write it made are one atomic write. There are no other control files: a command cannot sign, release effects, reach the network or other machines.
- **The log keeps the invocation, not the conditions it happened to meet.** By default a command runs on the image, a booted machine, not on what earlier commands left in memory. Everything lasting lives on the drive, where a command depends only on what it read. Two commands that read different things never conflict, and a stale read means the command is run again, never that it fails. A command that continues a computation names a `session`: it runs on that session's machine and leaves the machine after it there, so only commands in the same session depend on each other's memory. An author who needs a stricter precondition states it: `requires.step` for a session's position, or a `vfs` `checkReadSet` part in the same fact for the drive. `promote` makes a session's machine the image, for example after installing packages, and `image` replaces it. Both are deliberate changes that every later command runs on.
- **A booted image is made once per device.** After this device folds its own `boot`, `createMachine` remembers the image under its boot key (machine-host descriptor, emulator, bundle, RAM size, profile: everything the boot's machine depends on but the boot moment, which sets the guest clock). The next machine with the same key starts from it with an `image` command instead of booting again (about 6 s instead of 40 s under load, most of it publishing the image's pages). What is trusted is this device's own earlier boot: the index is written only after that fold, in the process or a private directory, and a record a peer published is never looked up. Each reuse checks that the record's key fields match and that the snapshot and RAM pages are in the store, else the machine boots (`findBootImage`, `tests/vm-boot-image.test.mjs`). Replicas fold `image` as an administrator's image, as they fold `promote`, and every command on it stays a derivation they check under their own policy.
- **What a claim depends on.** The claim key covers the machine it runs on (the image, or the session's checkpoint), the command and its time, not the drive. The output carries its read set: a digest of what the guest could observe of each entry it looked at (kind, inode, version, mode, size, content root, link target, mtime seconds; null for a missing path) and of each listing it read. Reads of its own writes are excluded; a move, delete or chmod records the subtree it depends on. A concurrent write the command did not observe leaves the claim valid. One it did observe, or another command in the same session ordered first (a different checkpoint, so a different derivation), makes every replica run it against the state as ordered.

---

## 5. Svelte Wasm OS (`os/<name>`), Process-Tree Reducers (`chronolog/proc-tree`), Auto-Ephemeral Reads & Shared-VM Fast Path

Alongside the RV64 Linux compatibility machine (`vm/<name>`), Chronolog ships two lighter, Chronolog-native compute reducers built directly on `wasi-proc-v3`:

1. **Svelte Wasm OS (`os/<name>`, `packages/wasm-os`):**
   - Runs `chronolog-shell.wasm` (POSIX/bash shell, coreutils, `awk`, `xargs`, `grep -E`, `patch`, `tar`/`gzip`/`zstd`, `chronolog pkg|env|proc|fetch` CLI, CAS-native `git`) plus hot-installable CAS `/pkg/<name>` Wasm tools (`/pkg/js` QuickJS-NG v0.18.0, `/pkg/jq` jaq, `/pkg/rg` & `/pkg/fd`, `/pkg/tendril-build` Oxc, `/pkg/tree-sitter`, `/pkg/sqlite3`, `/pkg/wasm-tools`, `/pkg/python3` CPython 3.13 (also `python` and `py`), and custom tools; a command with a slash, such as `./hello` after `cc hello.c -o hello`, runs the Wasm file at that path) over demand-paged `/mnt` (`chronolog/vfs`), the unified Chronolog POSIX/Plan 9 virtual mounts (`/src` → `chronolog/source`, `/db` → `chronolog/sql` including transaction-aware `sqlite3 /db/main.sqlite` and `/db/exec`, `/www` → `$publications`, `/proc` → `chronolog/proc-tree`, `/sys/topics/*` → bound topics), and direct `chronolog_proc` host imports. Zero boot, ~12 ms warm local branch execution.
   - Drive files of any size: a command's run records small files inline and stores larger ones as blobs it names (`writeFile { casRef }`, Chronolog `WASI_PROC_V3_INLINE_WRITE_BYTES`), so the drive keeps them by reference and every replica, executing or trusting, reads them back through the blob. Host-side readers go through `readDriveRange` (`drive-read.mjs`, public blobs up to 16 MiB). Each file is capped at the shell descriptor's memory limit (`FBIG`). A run's captured output stays within 64 KiB inline: a `stdout` or `stderr` larger than that is stored as a blob the result names (`stdoutRef`, `stderrRef`), which `runOnOs` reads back, so a 300 KB `cat` works; a captured `stdout`/`stderr` result stream past 4 MiB refuses the command (`os:wasi:output_too_large` / `proc:output_too_large`) and leaves the computer working (`tests/shell-large-files.test.mjs`), while output piped between processes or redirected to files is not capped at 4 MiB.
2. **One Reducer Per Process Tree (`chronolog/proc-tree`, `chronolog-proc-spec/v1`):**
   - Each bound `chronolog/proc-tree` topic (`procs` or `proc-tree/<name>`) holds the long-running programs of one place, a row for each: starting one (`spawn`) and O(1) CoW copies of one (`fork`) create PIDs inside the tree topic without needing an authority `bindTopic` per child.
   - Declarative `spawn` specifies `lifecycle: 'ephemeral' | 'resident'`, deterministic `halt` policy (`runToCompletion` or bounded `quantum` with `quantumFuel`, `maxFuel`, `fuelPolicy`, `onSuspend`), and per-process `permissions` (`compute`, `deliver`, `signal`, `fork`).
   - Deterministic `deliver` (`stdin` | `message`, with optional same-fact `step: true`) and `signal` (`SIGINT`, `SIGTERM`, `SIGUSR1`, `SIGHUP`, `SIGKILL`) drive incoming information and interrupts into 4 KiB Merkle-paged WASI continuations (`ramRoot` + `stackRoot`).

### Submit-First Runs and Read-Only Simulations (`ephemeral: 'auto'`)

`runOnOs` (and Tendriller's Commons UI & MCP `page_tool_run`) signs and submits a command at once: no dry run gates it. The submitting device's fold runs it once, and its result is the answer; commit reuses that run (the derivation table keeps an answer by its inputs and read set, so a fold over a drive changed only where the run did not read uses it again). The fact has one signed part, `os/<name> run`; the run returns the topics it wrote, and the fold applies each (`vfs` for drive writes, `db`, `source`, `wm`, ... for staged writes) right after it, in the same atomic write (derived applies, Chronolog `docs/PARALLEL_FOLDS.md`). `writes` is a capability (the domain's standard topics, or the OS policy's `writes`), not an inference from the command text.

With **`ephemeral: 'auto'`** (the default), a command `likelyReadOnlyShellCommand` classifies as read-only (`ls`, `cat`, `grep`, `git status`, no output redirection) runs as `app.simulate()` first:
- **Zero modifications** (`isOsRunModifying`: nothing sent to the drive or another topic, no new account, not a root run): returns `{ ephemeral: true, modified: false }` with zero log facts.
- **Modifying:** submitted `from` the simulation, so what it ran stands and runs again only if somebody changed what it read. The write is dated when it goes out; its programs keep the clock they saw (`RUN_CLOCK` in the bindings).

`ephemeral: 'always'` only simulates; `'never'` submits even a read-only command.

### Shared-Machine Fast Path (`attest: 'deferred'`)

When several people share one `os/<name>` or RV64 `vm/<name>`, inline attestation (`attest: true`) makes the submitter run the whole command before its intent reaches the log. A slow command then holds back everyone else's, and a concurrent write can leave its read set stale before it is even sent.

With **`attest: 'deferred'`** (the default of `runOnOs`, `runOnMachine` and `bootMachine`; pass `wait: false` to return as soon as the intent is queued):
1. **Intent first:** `LogApplicationSession.submit({ updates, attest: 'deferred' })` signs the command intent and queues it in the outbox without running it, and `sync()` sends it to the service at once. Nothing runs before the submit, except a read-only command's simulation under `ephemeral: 'auto'`; if that one wrote, its intent is the simulated request, dated when it goes out.
2. **One execution, in log order:** every replica folds commands in authored order (`(authorTime, factId)`), wherever they arrive. The submitter's own device runs its command when it folds the intent, as soon as the service has it back (not when it is final), with the local native jets when they are built (on by default in Node, see [JETS.md](JETS.md)). It publishes the execution claim as its own fact (`publishAttestations()`, which `sync()` calls; signed-in guests only for their own `factId`). No worker or agent runs commands for others: each browser runs and attests its own, and any replica whose policy executes runs them itself.
3. **Zero-Exec Convergence:** A trusting or `claims-only` replica takes the deferred claim and converges without running the command (`tests/os-hardening.test.mjs` counts one execution on the submitter and none on a `claims-only` reader). When offline, `attest: 'deferred'` transparently falls back to normal local folding.

`runOnOs`, `runOnMachine` and `bootMachine` use `attest: 'deferred'` by default, and not only for speed. A write's settlement signers close its author time soon after it, and that time is chosen before anything runs. With `attest: true` (or `false`) the command runs before the fact is signed and queued, so a long run (a Linux boot under load takes a minute) reaches the signers too late and is refused as `late`, after this device already showed it as accepted. A deferred intent is queued at once and runs afterwards; its execution claim is its own fact, authored when the run ends. Keep `attest: true` for commands far shorter than the window that must carry their claim inside one fact (offline, `'deferred'` runs inline anyway). Process quanta (`spawnProc`, `deliverToProc`, the HTTP gateway's resuming delivery) stay inline: each is bounded by its quantum fuel. A submit after a simulation names its request (`afterTrial`) but no date: the session dates it when it goes out, and writes it again by itself if it still came too late. `tests/slow-derivation.test.mjs` checks both with a run twice as long as the test window.


### Order and finality

No service orders an OS log. Every replica folds a domain in authored order (`(authorTime, factId)`), and every OS operation acts on this device's fold as soon as the write is folded: installs (`applyEnv`), shell and deferred commands, SQL writes, process steps, timers and watches, HTTP gateway deliveries, previews and env or lock reads. The OS behaves like any optimistic app. A write the log later refuses (one dated by its caller that reached the settlement signers after they closed that time is refused `late`; one dated by the device is written again) is an ordinary rejection: the next read or `op.inspect()` shows it, the UI reports it, and the author resubmits under a new author time. The HTTP gateway keeps the response in its journal under the request's intent, so a refused or moved delivery is sent again without a second fetch.

Finality is a separate feature that an app hooks into for the few transactions that need global agreement. The hooks are Chronolog's: `op.finalized()`, `app.whenFinal(domain)`, `session.factStatus(domain, factId)` and `session.queryFinal(...)`, which reads only the final prefix (effect release uses it). No OS operation calls them by default.

A registry release does not wait for it either. A release claims `name@version` for every replica and for installers outside the log, and another publisher may claim the same name concurrently. The registry folds every claim in log order, so the earlier claim wins the name on every replica alike, with no coordinator. `publishRegistryPackage` returns as soon as this device folds the claim: the release is `pending` and already resolves and installs here, and on peers once they sync. Its `settlement` (or `onSettled`) reports in the background how the log settled it: `confirmed`, or `taken` with the publisher whose earlier claim won, so the UI can offer a rename. Core locks and build attestations work the same way:

```js
const op = await app.submit({ domain: 'registry', operationId, updates: [publish], content: [pkgHash] })
const local = await op.materialized()            // this device's fold: usable now
if (local.outcome !== 'accepted') throw new Error('REGISTRY_PUBLISH_REFUSED:' + local.rejectionCode)
const settlement = op.finalized()                // reported later, never awaited before returning
  .then(done => done.outcome === 'accepted' ? 'confirmed' : 'taken')
```

Whose votes make a cut final is the domain's settlement policy. Create a log (or a domain) that hosts an OS with `settlement: osSettlement(host.info())` (`@chronolog/wasm-os` or `/browser`):

| Host | Policy | Meaning |
| --- | --- | --- |
| Votes (`info.voterId`, e.g. a Tendriller page service) | `notaryPolicy(voterId)` | The host's time notary is trusted for finality. It votes alone, only when the log changed, so a registry claim settles without the owner online |
| No voter (self-hosted, serverless) | `OWNER_SETTLEMENT`: owner and admin devices, majority | No service is trusted. A registry claim stays pending, and usable, while too few admin devices are online |

The log never depends on the notary: order is authored, every OS operation runs without finality, and a log created with `OWNER_SETTLEMENT` runs with no service at all. Signers vote half a second after the last write they heard of, and every ten seconds while writes keep coming, so a write is final after about a second. A time they have closed takes no more writes, which also bounds how far a sudo vote can be backdated.

The trial registry in `packages/core/release.mjs` and the OS scripts use `osSettlement` with their in-process service. Tests have that service vote 2.5 s after the last write (`tests/helpers.mjs`). `tests/optimistic-os.test.mjs` runs installs, deferred commands, SQL writes and process steps on a log whose only signer never votes, and the HTTP and driver tests do the same for gateway deliveries and watches; mutations that reintroduce a finality wait fail them. `tests/env-publish.test.mjs` checks that a registry claim returns pending and usable at once, settles under both policies, and that of two racing claims the earlier wins on every replica.

---

## 6. Verification

```bash
npm run test:riscv      # the cores' Rust unit tests
# For the 222 official ISA programs, install Git, GNU Make, the RISC-V Linux
# cross compiler and libc headers, then build both interpreter binaries.
rustup target add wasm32-wasip1
cargo build --manifest-path packages/riscv-core/Cargo.toml --locked --release --no-default-features
cargo build --manifest-path packages/riscv-core/Cargo.toml --locked --release --no-default-features --target wasm32-wasip1
node scripts/verify-riscv-isa.mjs
npm run test:arm64      # the A64 core; `npm run difftest:arm64` compares it to qemu instruction by instruction
# On Linux with binutils-aarch64-linux-gnu and qemu-user
npm run difftest:arm64 -- --host --seed 271828 --count 40 --len 400
npm run build:riscv
npm run build:riscv-jet
CHRONOLOG_JIT_STATS=1 node scripts/test-strict.mjs --group replay
# With the OpenSBI, Image and Alpine guest files from the README
node scripts/test-strict.mjs --group linux
npm test
```

Measured (Linux x86_64, riscv64 Alpine 3.21): `boot` in a derivation about 8–9.4 s; a warm command
on the image about 0.3–1.1 s (0.4 s sandboxed, 1.1 s full attested round trip); the same run with
every RAM page faulted in on demand about 1.1 s (with siblings); cold replica join taking an
attested boot and re-executing 3 unattested commands about 7.8 s.

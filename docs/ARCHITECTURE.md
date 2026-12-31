# Architecture (`chronolog-os`)

`chronolog-os` turns any Chronolog log into a complete, deterministic, forkable computer, and
**nothing ever runs outside a Chronolog reducer**: the shell of `os/<name>` and the programs of
`chronolog/proc-tree`, both on `wasi-proc-v3`.

- Zero boot, **~12–25 ms** warm execution on this device, instant cold join in browsers,
  Edge workers, laptops, and servers.
- Ships `chronolog-shell.wasm` (3.8 MiB Rust shell + 35+ coreutils + CAS-native `git` + structured
  `result.cwd`) plus unified `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`) `/pkg/*` packages:
  QuickJS-NG `js.wasm` (1.6 MiB), `jaq` `jq.wasm` (997 KiB), Oxc `tendril-build.wasm` (2.1 MiB
  page builder + transpiler + reducer linter + `/pkg/ast`), nixpkgs `sqlite3` (SQLite 3.54.0),
  and the image's CPython 3.13 (`/pkg/python3`, with IPython and PyPI pure-wheel CAS `libRoot` mounts).
- Signed `chronolog/registry` package channels, declarative `chronolog.env.json` manifests, O(1)
  `forkComputer`, sleep-at-zero-cost `chronolog/proc-tree` daemons, cross-log `pure: true`
  build caching, and commands that go out at once and leave no entry where they changed nothing.
- See [Agentic Sandbox Guide](AGENTIC_SANDBOX_GUIDE.md).

---

## 1. Design Principles

1. **Processes run only in reducers.** Neither `os/<name>` nor `chronolog/proc-tree` ever spawns an external daemon or host PTY. A peer that runs a command attests it; every other replica adopts the attestation (with fine-grained read-set checks) or runs it again and gets the same bytes.
2. **Consumer of `@chronolog/*` only.** No forks of Chronolog core; the packages come from npm at an exact version.
3. **No ambient non-determinism.** Time is the fact's; randomness comes from a deterministic stream; a program reads the drive as the fold finds it.
4. **No secrets in the guest.** A command has no signing or network: its output depends only on the image it runs on, the command, its time and what it read from the log.

---

## 2. Svelte Wasm OS (`os/<name>`), Process-Tree Reducers (`chronolog/proc-tree`), Auto-Ephemeral Reads & Shared-VM Fast Path

Two compute reducers are built directly on `wasi-proc-v3`:

1. **Svelte Wasm OS (`os/<name>`, `packages/wasm-os`):**
   - Runs `chronolog-shell.wasm` (POSIX/bash shell, coreutils, `awk`, `xargs`, `grep -E`, `patch`, `tar`/`gzip`/`zstd`, `chronolog pkg|env|proc|fetch` CLI, CAS-native `git`) plus hot-installable CAS `/pkg/<name>` Wasm tools (`/pkg/js` QuickJS-NG v0.18.0, `/pkg/jq` jaq, `/pkg/rg` & `/pkg/fd`, `/pkg/tendril-build` Oxc, `/pkg/tree-sitter`, `/pkg/sqlite3`, `/pkg/wasm-tools`, `/pkg/python3` CPython 3.13 (also `python` and `py`), and custom tools; a command with a slash, such as `./hello` after `cc hello.c -o hello`, runs the Wasm file at that path) over demand-paged `/mnt` (`chronolog/vfs`), the unified Chronolog POSIX/Plan 9 virtual mounts (`/src` → `chronolog/source`, `/db` → `chronolog/sql` including transaction-aware `sqlite3 /db/main.sqlite` and `/db/exec`, `/www` → `$publications`, `/proc` → `chronolog/proc-tree`, `/sys/topics/*` → bound topics), and direct `chronolog_proc` host imports. Zero boot, ~12 ms warm local branch execution.
   - Drive files of any size: a command's run records small files inline and stores larger ones as blobs it names (`writeFile { casRef }`, Chronolog `WASI_PROC_V3_INLINE_WRITE_BYTES`), so the drive keeps them by reference and every replica, executing or trusting, reads them back through the blob. Host-side readers go through `readDriveRange` (`drive-read.ts`, public blobs up to 16 MiB). Each file is capped at the shell descriptor's memory limit (`FBIG`). A run's captured output stays within 64 KiB inline: a `stdout` or `stderr` larger than that is stored as a blob the result names (`stdoutRef`, `stderrRef`), which `runOnOs` reads back, so a 300 KB `cat` works; a captured `stdout`/`stderr` result stream past 4 MiB refuses the command (`os:wasi:output_too_large` / `proc:output_too_large`) and leaves the computer working (`tests/shell-large-files.test.ts`), while output piped between processes or redirected to files is not capped at 4 MiB.
   - A command installs under `/pkg/<name>` for everybody, as its user: the reducer applies the installs and removals that a run stages by the rule of the direct command (`mayInstall`), and a passed `sudo` vote stands for any name. The write brings the packages it installs, so the log takes no name whose package nobody has (`run-write.ts`; [installing](../packages/wasm-os/README.md)).
2. **One Reducer Per Process Tree (`chronolog/proc-tree`, `chronolog-proc-spec/v1`):**
   - Each bound `chronolog/proc-tree` topic (`procs` or `proc-tree/<name>`) holds the long-running programs of one place, a row for each: starting one (`spawn`) and O(1) CoW copies of one (`fork`) create PIDs inside the tree topic without needing an authority `bindTopic` per child.
   - A process's own tree, `proc-tree/<pid>`, needs no administrator: whoever may write introduces it with the programs they bring (`setReducer`, an ordinary command in the tree's own topic), and it is theirs. An administrator's `proc-tree/*` binding covers the trees nobody introduced.
   - Declarative `spawn` specifies `lifecycle: 'ephemeral' | 'resident'`, deterministic `halt` policy (`runToCompletion` or bounded `quantum` with `quantumFuel`, `maxFuel`, `fuelPolicy`, `onSuspend`), and per-process `permissions` (`compute`, `deliver`, `signal`, `fork`).
   - Deterministic `deliver` (`stdin` | `message`, with optional same-fact `step: true`) and `signal` (`SIGINT`, `SIGTERM`, `SIGUSR1`, `SIGHUP`, `SIGKILL`) drive incoming information and interrupts into 4 KiB Merkle-paged WASI continuations (`ramRoot` + `stackRoot`).

### What the OS says of a command, and what Chronolog decides

The OS says which program runs, with which files, rights and limits, and that it perhaps changes nothing (`mayOnlyRead`). When it goes out, whether it runs before or after that, whether the run is made again, who claims it and who waits is Chronolog's alone: no option of the OS or of the desktop reaches it. Every write goes one way, `write` in `packages/wasm-os/src/operation.ts`, on the log and on a branch alike.

The entry has one signed part, `os/<name> run`; the run returns the topics it wrote, and the fold applies each (`vfs` for drive writes, `db`, `source`, `wm`, ... for staged writes) right after it, in the same atomic write (derived applies, Chronolog `docs/PARALLEL_FOLDS.md`). `writes` is a capability (the standard topics, or the OS policy's `writes`), not an inference from the command text.

- **A command may ask something of the outside** (`/dev/http`) where `runOnOs` has `outside`, a function that answers one request. The command is made again with each answer, and goes out once it asks nothing more, with the answers beside it: each request is done once, and every device runs the command on the same bytes. Without `outside` its programs are told that nobody is there.
- **A command that changed nothing** is answered and nobody is sent anything: `runOnOs` returns `stored: false`. The OS reducer says so by `keep`, by what the run did and never by its text.
- **Any other** is an entry of the log, and the run that began for the answer is the one that counts (`stored: true`).
- **`preview: true`** only says what a command would do. Nothing is written or installed.

### A command goes out before it runs

Several people share one `os/<name>`, so nobody's long command may hold back the others. `runOnOs` therefore submits a command at once, and it runs afterwards (`wait: false` returns the operation without its result):
1. **Sent first.** The write is signed, stored and sent to the peers and the service, and no device has to run anything for that. Its date is the time it went out, so a run may take as long as it needs and is never refused as `late`. Chronolog gives a command that perhaps only reads a short head start, so that one which changed nothing leaves no entry.
2. **One execution.** Every replica folds commands in authored order (`(authorTime, factId)`). The submitter's device runs its command when it folds the write, and Chronolog claims what it came to for those who can't run it, when somebody needs that. No worker or agent runs commands for others.
3. **The others take the claim.** A trusting replica waits a limited time for the result of a run that takes long, and a `claims-only` one until it comes. Neither runs the command (`tests/os-hardening.test.ts` counts one execution on the submitter and none on a `claims-only` reader). See Chronolog's `docs/DERIVATIONS.md`.

**To let a person stop a program**, start it as a process (`execOnOs`): a signal ends it at its next slice, the same for everybody. A `signal` given to `runOnOs` counts only until the command is out. After that others may be running it, and nothing takes it back.

An approval for root is measured by the same date: a root run that went out in time counts, however long it takes (`tests/sudo-consensus.test.ts`). `tests/slow-derivation.test.ts` has runs twice as long as the test window.

### Order and finality

No service orders an OS log. Every replica folds a domain in authored order (`(authorTime, factId)`), and every OS operation acts on this device's fold as soon as the write is folded: installs (`applyEnv`), shell commands, SQL writes, process steps, timers and watches, HTTP gateway deliveries, previews and env or lock reads. The OS behaves like any optimistic app. A write the log later refuses (one dated by its caller that reached the settlement signers after they closed that time is refused `late`; one dated by the device is written again) is an ordinary rejection: the next read or `op.inspect()` shows it, the UI reports it, and the author resubmits under a new author time. The HTTP gateway keeps the response in its journal under the request's intent, so a refused or moved delivery is sent again without a second fetch.

Finality is a separate feature that an app hooks into for the few transactions that need global agreement. The hooks are Chronolog's: `op.finalized()`, `app.whenFinal(domain)`, `session.factStatus(domain, factId)` and `session.queryFinal(...)`, which reads only the final prefix (effect release uses it). No OS operation calls them by default.

A registry release does not wait for it either. A release claims `name@version` for every replica and for installers outside the log, and another publisher may claim the same name concurrently. The registry folds every claim in log order, so the earlier claim wins the name on every replica alike, with no coordinator. `publishRegistryPackage` returns as soon as this device folds the claim: the release is `pending` and already resolves and installs here, and on peers once they sync. Its `settlement` (or `onSettled`) reports in the background how the log settled it: `confirmed`, or `taken` with the publisher whose earlier claim won, so the UI can offer a rename. Core locks and build attestations work the same way:

```js
const op = await app.submit({ operationId, updates: [publish], content: [pkgHash] })
const local = await op.materialized()            // this device's fold: usable now
if (local.outcome !== 'accepted') throw new Error('REGISTRY_PUBLISH_REFUSED:' + local.rejectionCode)
const settlement = op.finalized()                // reported later, never awaited before returning
  .then(done => done.outcome === 'accepted' ? 'confirmed' : 'taken')
```

Whose votes make a cut final is the log's settlement policy. Create a log that hosts an OS with `settlement: osSettlement(host.info())` (`@chronolog/wasm-os` or `/browser`):

| Host | Policy | Meaning |
| --- | --- | --- |
| Votes (`info.voterId`, e.g. a Tendriller page service) | `notaryPolicy(voterId)` | The host's time notary is trusted for finality. It votes alone, only when the log changed, so a registry claim settles without the owner online |
| No voter (self-hosted, serverless) | `OWNER_SETTLEMENT`: owner and admin devices, majority | No service is trusted. A registry claim stays pending, and usable, while too few admin devices are online |

The log never depends on the notary: order is authored, every OS operation runs without finality, and a log created with `OWNER_SETTLEMENT` runs with no service at all. Signers vote half a second after the last write they heard of, and every ten seconds while writes keep coming, so a write is final after about a second. A time they have closed takes no more writes, which also bounds how far a sudo vote can be backdated.

The trial registry in `packages/core/release.ts` and the OS scripts use `osSettlement` with their in-process service. Tests have that service vote 2.5 s after the last write (`tests/helpers.ts`). `tests/optimistic-os.test.ts` runs installs, deferred commands, SQL writes and process steps on a log whose only signer never votes, and the HTTP and driver tests do the same for gateway deliveries and watches; mutations that reintroduce a finality wait fail them. `tests/env-publish.test.ts` checks that a registry claim returns pending and usable at once, settles under both policies, and that of two racing claims the earlier wins on every replica.

## 3. Verification

See [VERIFICATION.md](VERIFICATION.md).

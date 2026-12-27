# Verifying Chronolog OS

For the same admitted inputs and clock, compare the result, state and RAM roots, read set, staged writes and charge. A resumed worker can commit only at the live predecessor. A cancelled command cannot release an effect. Retries may return the original receipt but cannot apply its effects again.

## Start in a clean checkout

Use Node 24, npm and Git. The tests need no Python, Nix or C compiler on the host: they run the image's CPython, and the `clang` group compiles with the image's Clang. `npm test` type-checks, validates the npm-pinned `@chronolog/*` packages, checks the Wasm app and distributable package, explores the models, and runs the portable tests and the VFS chaos suite.

```sh
npm ci --ignore-scripts
node scripts/fetch-os-image.ts
node scripts/fetch-clang-image.ts
npm test
```

The OS image's files are not in Git. `packages/nix-autoport/image-files.json` lists each one with its SHA-256 and names the archive that `fetch-os-image.ts` downloads, checks and keeps in `~/.cache/chronolog-os/os-image`, so another worktree on the same machine fetches nothing. A test that needs the image fails with `OS_IMAGE_NOT_FETCHED` and this command when the files are not there.

To change the image, build it (`scripts/nix-autoport.ts preinstall`, `scripts/build-python-image.ts`, `scripts/build-job-programs.ts --changed`), then, where an interpreter, a library or the compiler changed, `node scripts/note-start-files.ts` (it notes which files of a library a start reads, for the devices that lack it: advice alone, `--check` says how much of it still holds), and then `node scripts/pack-os-image.ts`. That first makes the builds that the image lacks: the coding tools', and those a Python job takes of the image's extension modules (numpy's, scipy's), which compile when a module, the Python job's limits or Chronolog's compiler changed (`--jobs` at a time). It writes the archive and `image-files.json`, and prints the command that publishes the archive. The publisher uploads it before the index is pushed. A file that `preinstalled.json`, `jobs.json`, `python.json` or `tool-builds.json` names and `image-files.json` lacks is an error in the fetch, in `npm test` and in `tests/os-image-fetch.test.ts`. A fetch never replaces files you built yourself unless you pass `--force`.

When the release includes a compiler index, the package check requires every file it names. The fetch checks the archive digest and each indexed file. To verify a local build independently, use `node scripts/build-clang-image.ts --from "$CLANG_TREE" --check` with the result of `nix build --no-link --print-out-paths .#autoport.clang.tree`.

`npm run verify` is the same command. For a focused rerun use `node scripts/test-strict.ts tests/native-replay.test.mjs` or pass `--group` and a group name. `portable` is every test file that [the runner](../scripts/test-strict.ts) does not list under a group needing its own environment, so a new test file needs no registration. The runner rejects failures, skips, todos and files without a passing test, so a group whose artifacts this machine lacks fails rather than passing on skips.

## Reusing WASI builds

A main push runs the WASI matrix once through the OS release plan. Changes to build inputs trigger verification. Publishing still requires a version change or an explicit publish dispatch. Pull requests run the comparison workflow directly.

Each Ubuntu runner has separate entries for the six command groups, Python image, wheelhouse and C extension. The [build helper](../.github/actions/wasi-output/output.sh) keys each entry by runner, helper and Nix derivation. The extension also includes its source, build script, compiler and Python headers. A missing entry rebuilds only that group. A wrong key or damaged output fails the check. Remove the affected Actions cache entry before retrying.

Every run compares the two command sets, exercises the Python image and checks the current source against the outputs. A cache hit reuses compilation only. For two fresh builds, run **Reproducible WASI commands** manually. This bypasses cache reads and writes. The first run after changing the helper also rebuilds both sets.

## Which checks cover a change?

| Area | Required evidence |
| --- | --- |
| Process scheduling and effects | Run `npm run test:models`. Check exact deadline equality, pending HTTP, inbox precedence and cancelled or stale completion. |
| Checkpoint format and metering | Run `npm run test:native-checkpoints` and the two source-built Linux workflows. Compare retained and cold successors, bytes, charges and historical cuts. Include a real guest in addition to the small resumable-job continuation fixture. |
| Signed transactions | Run the `portable` group. [Atomic rollback](../tests/atomic-rollback.test.ts) fails a late SQL constraint after a drive write and an earlier SQL insert. Both normal and deferred commands must leave the drive, database and command result unchanged on a new replica. |
| Replication | Run the `chaos` group. Verify the full tree on a late peer and compare settled operation IDs after restart. Include an ambiguous reply after commit and a competing rejected batch. |
| Rust guest commands and interpreters | Run `npm run test:rust` with the pinned toolchain. It runs the host tests of the CLI, shell, WAT, tools and CPU core. |
| RISC-V and ARM64 | Follow the [engine recipes](ARCHITECTURE.md#6-verification) and the [engine workflow](../.github/workflows/engines.yml). Compare the 222 pinned ISA cases and their cycles on native and WASI, then run `replay` and `linux`. Compare ARM64 registers and final memory against QEMU with both MMU settings. |
| Native WASI | Run `npm run build --prefix packages/wasi-jet`, then the `jet` group, `npm run difftest:jet -- --seed 1 --programs 1000 --scripts 200` and `node scripts/benchmark-wasi-jet.mjs --persistent-cache --output timings.json` on Linux and macOS. Confirm restart parity and that a one-bit charge disagreement is detected. |
| Python | Use the `python` and `core-python` groups below. Check precompiled stdlib, signed file writes and pinned library imports. |
| Build recipes, toolchains and packaged commands | Require the [independent WASI workflow](../.github/workflows/reproducible-wasi.yml). Both Ubuntu builds must supply the complete command set. The verifier checks every digest and runs the `specialty`, `portable` and `core-python` groups against the rebuilt artifacts. The [Python image workflow](../.github/workflows/python-image.yml) runs C extensions, the wheelhouse and pip builds. |
| Chronolog dependency or contract | Run `npm run chronolog:check` and [the compatibility check](#cross-repository-compatibility). Changes to the pin also trigger the source-built Linux and WASI workflows. |

The `GuardedInteraction` model represents one atomic fact with multiple guest
input boundaries. Carrying these steps in one reducer call leaves the model's
visible states unchanged. The real Nano test checks prompt mismatches, bounded
length, stale input and file changes. It compares
the complete exited process on trusting and executing replicas.

The files a program writes reach the drive inside the fact that ran it: the
process tree, the shell or the machine names the drive, and nobody signs that
part. `MachineFact` folds such a fact as one action that changes every topic or
none, so its state space is unchanged. `tests/process-writes.test.ts` checks the real
fold: each part's files arrive once, and a drive that refuses one leaves the
process where it was.

The packages a run installs are part of the same fact as its other writes: all of
it counts or none. A run that lacks a package's content changes nothing and leaves
its root approval unused, so for the models it is a step that did not happen, and
their state space is unchanged. `tests/sudo-consensus.test.ts` and
`tests/stable-codes.test.ts` check who may install, on the log and in the reducer.

The `ProcessTrees` model covers two root addresses, attempted redirection
and a child fork. `tests/os-hardening.test.ts` and `tests/os-upgrade.test.ts` check the root and
destination guards, cold reads, sibling isolation and descriptor selection after upgrade.
The model does not cover dynamic guest binding or encrypted signal delivery.
A process's own tree may be introduced by any writer (`setReducer`). That
happens before the tree has a process, and the model starts from trees that
exist, so its state space is unchanged. Who may introduce, and that nobody takes
a tree over, is Chronolog's rule (`introduce.test.ts` there);
`tests/os-hardening.test.ts` checks it through the OS.

The interactive Python template path composes existing spawn, fork and
permission transitions within one fact. It adds no scheduler action,
deadline or waiting state to the bounded model. The signed launch tests in
`tests/os-upgrade.test.ts` check the profile and protected process guards,
guest permissions and replica replay. The real interpreter test in
`tests/python-jobs.test.ts` compares the original and forked prompt,
checkpoint, RAM, input result and cumulative fuel.

### What is known about determinism

"The same" here means the same bytes. Proven means that a test compares all of them each time it runs; sampled means that some were compared, so that a difference can still be there.

| Statement | Standing |
| --- | --- |
| Every replica computes the same state from the same facts. | Proven for the runs in the tests, by replicas that execute beside ones that trust. In use a replica that trusts recomputes a sample (`auditSampleRate`), and says so when a result differs. |
| The native engine gives what the JavaScript engine gives: result, fuel, files and checkpoint. | Sampled: `npm run difftest:jet` compares random programs and shell scripts, about 18,000 each on x86-64 and ARM64 without a difference. The native engine is off unless it is asked for. Its RISC-V, `wasm-pure` and `wasi-proc-v2` parts are open. |
| `pkg build` makes the same package from the same recipe in every OS. | Proven for the two packages of [the test](../tests/pkg-build-repeat.test.ts), a C library with a program and one made with make, bison and re2c. A recipe that writes down the date without `SOURCE_DATE_EPOCH` makes another one each time. |
| The commands, the core Python and its libraries are the same from two builds. | Proven by the [independent WASI workflow](../.github/workflows/reproducible-wasi.yml), on two Ubuntu versions. Both build in Nix's sandbox and so in a directory of the same name: it doesn't show a program that names the directory it was built in. |
| The ported packages, Clang and the Python image are the same from two builds. | Compared once, on two machines in directories of different names, one without Nix's sandbox. No test repeats it. A package that names its own store path changes when its recipe does. |

### Python fixtures

Use an empty directory outside the checkout. The preparation script verifies the pinned archives before using them.

```sh
export CORE_PYTHON_DIR="$(mktemp -d)"
node packages/core/python.ts "$CORE_PYTHON_DIR"
export CHRONOLOG_WHEEL_CACHE="$CORE_PYTHON_DIR"
node scripts/test-strict.ts --group python
node scripts/test-strict.ts --group core-python
```

The dynamic job test loads a C extension from the drive. Build it with the interpreter's headers before running the group.

```sh
export PYTHON_DYNAMIC_IMAGE=$(nix build --no-link --print-out-paths .#autoport.python.image.dynamic)
export PYTHON_WHEELHOUSE=$(nix build --no-link --print-out-paths .#autoport.python.wheelhouse)
export PYEXT=$(nix build --no-link --print-out-paths .#autoport.python.sideToolchain)
export CPYTHON=$(nix build --no-link --print-out-paths .#autoport.python.cpython)
tests/fixtures/python-extension/build.sh
node scripts/test-strict.ts --group python-dynamic
```

### Reproducible failures

```sh
CHAOS_SEEDS=7,31,13,23,91 CHAOS_STEPS=100 npm run test:chaos
npm run difftest:arm64 -- --host --seed 271828 --count 40 --len 400
npm run difftest:jet -- --seed 42 --programs 1 --scripts 1
```

The chaos seed controls injected choices. Concurrent scheduling can change the exact interleaving. Save the trace with the seed and workload. The targeted lost-reply test fixes the order of partition, acceptance, restart and retry. For Linux source failures, collect the prepared compiler revision, checkpoint digest and first divergent step. A successful preparation acknowledgement still requires a fresh execution process to load and check the prepared bytes.

### Models

The [model guide](../verification/tla/README.md) records the finite bounds and assumptions. One model compares the actual scheduler against independently specified decisions. The others model the allowed protocol transitions. The checks cover bounded safety.

For a new invariant, add it to the model's configuration and check all actions are reachable ([the model runner](../scripts/verify-models.ts) takes every model in that directory). For a changed rule in the code, add a test that fails without the change.

### Cross-repository compatibility

Keep a local Chronolog clone and the pnpm version from its package manifest. Supply a commit available in that checkout, such as the pinned source commit.

```sh
npm run verify:upstream -- ../chronolog "$(node -p "require('./node_modules/@chronolog/peer-session/provenance.json').source")"
```

The comparison copies tracked OS files into a temporary directory, builds upstream packages in a clean clone, checks provenance and runs the models, portable tests and chaos. It leaves the shipping pin (`package.json`, `package-lock.json`) untouched. The [OS workflow](../.github/workflows/os-verification.yml) tests upstream main on Mondays, with the longer chaos campaign. Run it manually to compare against the pinned commit, or against another revision with `chronolog_ref`.

## Type check, reducers and temporary files

Every JavaScript file is type-checked before anything runs: `npm run typecheck` (the first step of `npm test`, and a required PR step) builds [tsconfig.json](../tsconfig.json) for the Node-side files, [tsconfig.browser.json](../tsconfig.browser.json) for the desktop apps' in-page sources (which see the DOM and no Node globals), and [tsconfig.strict.json](../tsconfig.strict.json) for package sources (`packages/*/src`, `packages/wasi-jet/*.mjs`, `packages/nix-autoport/*.mjs`, `packages/nix-eval/*.mjs`, and `packages/core`). It is incremental (`.cache/typecheck/`, which is not committed) and needs no built artifacts. The checker finds a misspelt member, a wrong import or arity, a write to a read-only property and a call that passes the wrong kind of argument. Give a module boundary a JSDoc type instead of silencing the error: `@ts-nocheck` and `@ts-ignore` are not used, and a `@ts-expect-error` states its reason in one line. `tsconfig.base.json` enables `strict: true` (including `strictNullChecks`) with `noImplicitAny: false` repo-wide, while `tsconfig.strict.json` enforces `noImplicitAny: true` across the package sources.

A page stores its programs as source text. After changing a reducer (the `*-topic.mjs` files, `accounts.ts` and `kernel-runs.ts` in `packages/wasm-os/src`, or `packages/vm/src/machine-host`), run `npm run build:reducers` and commit `reducers.generated.ts`: the same modules without comments, line for line, which Node and browsers both store. Types and comments there cost pages nothing. `npm run check:reducers` and the package check fail on a stale copy ([the generator](../scripts/build-reducers.ts)).

Tests, scripts, benches and fixtures make temporary directories only with `ownedTempDir(prefix)` ([scripts/owned-temp-dir.ts](../scripts/owned-temp-dir.ts)) or, in a test, `tempDir(t, prefix)` ([tests/temp-dir.ts](../tests/temp-dir.ts)). Each is named for its process (`<prefix><pid>-XXXXXX`) and removed however the process ends (exit, an uncaught error, SIGINT, SIGTERM, SIGHUP). The next owner of the prefix sweeps what a process killed outright left. `{ keep: true }` keeps a directory for inspection outside any run. `npm test` and the `test:*` and `bench:*` scripts run under [scripts/private-tmp.ts](../scripts/private-tmp.ts), which gives the run its own `TMPDIR` (`chronolog-os-run-<pid>-XXXXXX`). Whatever a killed test or tool leaves there goes with the run. Node's compile cache stays in the system's temporary directory (`OUTER_TMPDIR`), and build caches stay in the checkout.

Report failing seeds with the commit and the guest or compiler revision. Source-built Linux and reproducible packaging require their own evidence even after the default tests pass.

## Performance budgets for interactive operations

The normal suites enforce operation counts without depending on machine speed.
Keep the outcome assertions alongside each budget so dropping work cannot pass.

| Suite | Workload | Budget |
| --- | --- | --- |
| Chronolog `cas.test.ts` | Concurrent decoded and raw reads of one cold public node | One storage read |
| Chronolog `log-service-content-reads.test.ts` | Concurrent transfers of the same shared node | One backing read and independent reply buffers |
| Chronolog `idle-prefetch.test.ts` | Promote an active two-request fetch | Two requests for that key and no restart |
| OS `tests/notebook-kernel.test.ts` | Continue two quanta with returned checkpoints | One initial checkpoint read, with a basis check per step |
| Tendriller `session-companion.test.mjs` | Session dashboard | One query batch per changed session and zero on an unrelated edit |
| Tendriller `notes-template-pages.test.mjs` | Single-page notes list | One list query and zero on an unrelated edit |

These assertions cover work amplification. Use the separate performance runs
for elapsed time and tail latency. The client and upstream suites exercise
their own source revisions until the shipping runtime pin is updated.

## Developer sessions

`npm run dev-battery` runs the shell sessions of `tests/dev-battery/cases.ts` (shell language, text tools, git, Python, Node, C and make, SQL, jobs, a few hundred files) in Chronolog OS and in bash on the machine it runs on, and compares output and exit code. It prints time and wasm operations for each step. `--case git-daily` runs one session, `--show` prints both answers where they differ, `--json out.json` keeps all of it. The expected answer is always what Linux says; no list of known differences is kept, so it is a tool for finding work, not part of `npm test`.

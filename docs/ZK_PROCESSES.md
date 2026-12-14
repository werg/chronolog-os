# Zero-knowledge process proofs

A process proof shows that a command ran on Chronolog OS and produced its output, without
anyone re-running it. Chronolog's zk computation system (RISC Zero zkVM 3.1, `proofs/wasi` in
Chronolog, specified in its `docs/WASI_PROCESS_PROOFS.md`) proves one `wasi-proc-v3` run: this
module, these arguments, environment and stdin, the drive entries and topic answers it read,
this stdout, stderr and exit code, the drive writes it staged, this fuel.

```sh
# On the owner's machine (native prover):
chronolog zk prove --jet --stdin input.txt -- filter --count      # writes proof.json (a v2 bundle)
# Anywhere a WASI command runs (the OS shell, a reducer, a browser):
zk verify proof.json --jet-image <image id> --print
```

## Proving is owner-run

`chronolog zk prove` runs on the host, off-reducer, with Chronolog's native prover
(`chronolog-wasi-prover`, set `CHRONOLOG_WASI_PROVER`). Reducers and browsers never prove:
`zk prove` inside the OS exits 69 and tells the user to run `chronolog zk prove` on the host. A
missing prover is `ZK_PROVER_MISSING`, with the build command.

```
chronolog zk prove [--jet] [--stdin file] [--env K=V]... [--fuel N] [--memory N]
  [--out proof.json] [--work dir] [--prover path] [--po2 N] -- <module.wasm|starter-package> [args...]
```

The command is a starter package name (`filter`, `jq`, ...) or a `.wasm` path; `args[0]` is the
command name, as the shell passes it. `chronolog zk prove` first runs the command once with
Chronolog's runtime (`runWasiProcessForProof`) to record the statement and the guest witness,
then proves that witness at `nice -n 15` and refuses a receipt for any other statement. The
result is a `chronolog-wasi-process-proof/v2` bundle: the certificate (receipt and journal named
by blob reference, as page-observation evidence) with its blobs inline. It goes to `--out` and
into the local content store (`--store`, default `.chronolog/packages.sqlite`); the result
prints its `cas:` ref. Copy it into the drive like any file to keep it in the VFS. The host
command proves runs without a drive; Chronolog's prover also proves drive, pipe and child-process
runs from a witness recorded with a drive context.

`--jet` (the fast path) translates the module ahead of time to RV32IM (wasm2c and clang, a
pinned translator) and proves on a per-module image. Jets are cached per module and memory
limit under `--work`/`jets`. Without `--jet` the reference guest interprets the module; its
image is the same for every module, and it is the one that proves runs with child processes.

## Verifying stands in for re-running

`zk` is a starter package (`/pkg/zk`, `packages/wasm-os-tools/artifacts/zk.wasm`):

```
zk verify <proof.json|-> [--jet-image <hex>] [--print]
zk image
```

It checks the succinct receipt against the pinned reference image, or against a jet image the
user names after checking its build record (the certificate's own `image` is only a claim), and
that the disclosed output and read set hash to the proven digests. `--print` writes the proven
stdout and stderr, so a pipeline can consume a proven result instead of re-running the command.
The receipt check is `chronolog_proc.zk_verify`: the runtime runs Chronolog's pinned verifier
natively for a fixed charge (20 M fuel), so `zk verify` costs about 70 M of the default 500 M
budget. `--portable` interprets the verifier in the process instead (over 500 M).

On the host, `packages/wasm-os/src/zk.mjs` offers two equivalent checks:
- `verifyProcessProof(bundle, { trustedJetImage, expect })` loads the bundle's blobs (each must
  hash to its reference) and runs Chronolog's `verifyWasiProcessProof` with the pinned verifier
  (`@chronolog/peer-session/sequence-verifier.wasm`, read from the pinned Chronolog package
  when first needed; about 100 ms), binding the statement to
  an expected module and stdout;
- `verifyProcessProofInProcess(bundle, { trustedJetImage })` runs the pinned `zk.wasm` as a
  `wasi-proc-v3` process with the verifier behind `zk_verify`, on the default budget.

A replica that receives a command's result with a proof can accept it this way instead of
re-executing the command. Chronolog's `DerivationTable` adopts a proof as a derivation answer
(`proofs`, basis `proven`) after checking its read set against the replica's own drive.

The shell's `/pkg/zk verify` runs as a derivation inside the OS reducer. A replica answers it
when its session holds the pinned verifier: open the session with
`derive: { policy, ...zkDeriveOptions() }` (`zk.mjs`), which passes the verifier bytes as
Chronolog's `modules.derive.processProofs`. Every replica with the verifier folds the same
verdict; a replica without it stops its fold at that command with a host fault and never folds
a different one (`tests/zk-shell.test.mjs`). Install the command with
`installStarterPackages(app, { name, packages: ['zk'] })`. A bundle (about 300 KB) can reach
the drive any way a file can, for instance as one vfs `writeFile { casRef }` of its blob; shell
commands read files stored by reference like any other.

## What a proof covers

The `posix/v1` profile: arguments, environment, working directory, time, the deterministic
random stream, stdin, stdout, stderr; the `/mnt` drive entries, listings and files the run read
(bound by digest to the drive) and the drive commands it staged; `/tmp`, `/dev` and `/pkg`;
pipes, `posix_spawn`/`waitpid` and `chronolog_proc.spawn` children within the run; recorded
log, SQL and account reads and staged topic writes; the exit code or the rejection
(`fuel_exhausted`, `stack_exhausted`, `trapped`, `module_rejected`), and the fuel used, which
equals the fuel the runtime meters. CAS reads and writes, sockets, `poll_oneoff`, compression
calls, `zk_verify` itself, Asyncify quanta and the exceptions profile are refused by the prover
(`UNSUPPORTED_IMPORT`) rather than proved differently.

## Cost

From Chronolog's `docs/WASI_PROCESS_PROOFS.md#measurements` (16-thread machine, other jobs
running, `nice -n 15`):

| Run | Engine | Total cycles | Proving |
| --- | --- | ---: | ---: |
| `notes` (drive read and write, 1.4 KB module) | reference | 1,835,008 | 25 min 57 s |
| | jet | 524,288 | 6 min 59 s |
| `drive-cat` (121 KB Rust module) | jet | 1,572,864 | 21 min |
| | reference | 47,710,208 | not proved |
| `pipeline` (pipe and child) | reference | 3,735,552 | 23 min 10 s |

The jet needs about 48 times fewer user cycles than the reference on a real program. Verifying
is the same for both engines: a 300 KB bundle, about 100 ms natively, about 70 M fuel in a
process.

## Verification

`tests/zk-processes.test.mjs` verifies Chronolog's committed reference proof of a drive and
pipeline run and jet proof of a drive run, on the host and inside a process on the default
budget, refuses changed outputs, read sets, journals and receipts, refuses a jet proof without
a trusted image or with the wrong one, and checks the in-OS and host error paths.

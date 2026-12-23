# Zero-knowledge process proofs

> **Process proofs are off.** The pinned proof guest follows the rules of an earlier runtime, so
> Chronolog takes no process proof until a new guest is pinned. `chronolog zk verify` fails with
> `WASI_PROCESS_PROOFS_OFF`, and `zk verify` in the shell says `zk: receipt does not verify` of every
> receipt, on every replica. `zk verify --portable` still checks a receipt against the earlier guest.
> `chronolog zk prove` still makes proofs, but nothing takes them. The rest of this page describes
> the proofs themselves.

A process proof shows that Chronolog's pinned proof guest, a copy of the runtime, ran a command and
got this output, without anyone re-running it. The copy differs from the runtime in a few known
cases: see [What verified means](#what-verified-means). Chronolog's zk computation system (RISC Zero zkVM 3.1, `proofs/wasi` in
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

## Verifying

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
  (`@chronolog/peer-session/receipt-verifier.wasm`, read from the pinned Chronolog package
  when first needed; about 100 ms), binding the statement to
  an expected module and stdout;
- `verifyProcessProofInProcess(bundle, { trustedJetImage })` runs the pinned `zk.wasm` as a
  `wasi-proc-v3` process with the verifier behind `zk_verify`, on the default budget.

### What verified means

`zk verify`, `chronolog zk verify` and both functions above check the receipt: the pinned guest ran
this module on these inputs and got this result. They do not check that the runtime gets the same
one. It is known to differ here:

| The program | Runtime | Guest, with a valid receipt |
| --- | --- | --- |
| imports `wasi_ext.fd_stat` or `path_stat` | runs it | `module_rejected` |
| links dynamically (`env.dlopen`) | runs it | `module_rejected` |
| is over the compile budget | refuses it (`wasi:module_too_complex`) | an exit |
| queries the log and looks at its files (`/src`, `/db`, ...) | finds them | does not find them |
| lists `/dev` or looks at `/dev/chronolog` | finds the device | does not find it |
| writes one piece past the 4 MiB kept of a stream | refuses the run (`wasi:output_too_large`) | an exit |
| writes a file past the run's memory limit | refuses the write | makes it |
| exports no memory and calls an import that needs one | throws, records nothing | can be an exit |
| starts a 129th child after waiting for the others | a few more units of fuel | a few fewer |

So read a verified `module_rejected` or `trapped` as nothing about the runtime, and a verified exit
as the runtime's answer only for a program that does none of the above.

Replicas do not take process proofs instead of running a command. Chronolog's `DerivationTable` can
(`proofs`); it refuses the first four rows from 0.3.6 on, but cannot see the others in a proof, so no
session hands it proofs before a guest image without them is pinned. The current state is in
Chronolog's `docs/WASI_PROCESS_PROOFS.md`, "Adoption" and "Known false proofs".

The shell's `/pkg/zk verify` runs as a derivation inside the OS reducer. While process proofs are
off, every replica folds the same refusal, with the pinned verifier or without it
(`tests/zk-shell.test.mjs`). `derive: { policy, ...zkDeriveOptions() }` (`zk.mjs`) gives a session
the verifier as Chronolog's `modules.derive.processProofs`. Install the command with
`installStarterPackages(app, { name, packages: ['zk'] })`. A bundle (about 300 KB) can reach
the drive any way a file can, for instance as one vfs `writeFile { casRef }` of its blob; shell
commands read files stored by reference like any other.

## What a proof covers

The `posix/v1` profile: arguments, environment, working directory, time, the deterministic random
stream, stdin, stdout, stderr; the `/mnt` drive entries, listings and files the run read (bound by
digest to the drive) and the drive commands it staged; `/tmp`, `/dev` and `/pkg`; pipes,
`posix_spawn`/`waitpid` and `chronolog_proc.spawn` children within the run; recorded log, SQL and
account reads and staged topic writes; the exit code, `fuel_exhausted` or `stack_exhausted`; and the
fuel used. Output and fuel equal the runtime's except in the [known cases](#what-verified-means). A
receipt can also say `trapped` or `module_rejected`; those are not covered, because the runtime may
answer otherwise. CAS reads and writes, sockets, `poll_oneoff`, compression calls, `zk_verify`
itself, Asyncify quanta and dynamically linked programs (the image's `python3`) are refused by the
prover rather than proved differently.

A program that throws or catches (the image's `less`, `lua` and `gawk`) is proved as the plain Wasm
the runtime runs in its place, and the statement names that module: Chronolog's
`wasiProcessProofModule` makes it from the program again.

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

`tests/zk-processes.test.mjs` checks that Chronolog's committed proofs, sound ones on the reference
guest and on jets, are refused on the host and inside a process, that a changed output, read set or
journal and an untrusted jet image are refused for that reason, and the in-OS and host error paths.

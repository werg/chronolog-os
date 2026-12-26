# Zero-knowledge process proofs

> A proof is checked against the one guest the pinned Chronolog release names. A proof by an
> earlier guest is refused, so prove again after an update of Chronolog.

A process proof shows that Chronolog's pinned proof guest, a copy of the runtime, ran a command and
got this output, without anyone re-running it. The copy differs from the runtime in a few known
cases: see [What verified means](#what-verified-means). Chronolog's zk computation system (RISC Zero zkVM 3.1, `proofs/wasi` in
Chronolog, specified in its `docs/WASI_PROCESS_PROOFS.md`) proves one `wasi-proc-v3` run: this
module, these arguments, environment and stdin, the drive entries and topic answers it read,
this stdout, stderr and exit code, the drive writes it staged, this fuel.

`zk verify` also accepts proofs made on SP1 (Hypercube 6.10, the section "SP1 Hypercube" of the same
document), by the guest the pinned release names. The two kinds have the same bundle, certificate and
statement; an SP1 bundle is larger. `chronolog zk prove` makes the RISC Zero kind.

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
  (a part of its package, loaded when first needed; about 100 ms), binding the statement to
  an expected module and stdout;
- `verifyProcessProofInProcess(bundle, { trustedJetImage })` runs the pinned `zk.wasm` as a
  `wasi-proc-v3` process with the verifier behind `zk_verify`, on the default budget.

### What verified means

`zk verify`, `chronolog zk verify` and both functions above check the receipt: the pinned guest ran
this module on these inputs and got this result. They do not check that the runtime gets the same
one. It is known to differ here:

| The program | Runtime | Guest, with a valid receipt |
| --- | --- | --- |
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

The shell's `/pkg/zk verify` runs as a derivation inside the OS reducer. The verifier is a part of
Chronolog, so every device that executes such a run has it, with no option to set. Install the command with
`installStarterPackages(app, { name, packages: ['zk'] })`. A bundle (about 300 KB, of an SP1 proof about 1.1 MB) can reach
the drive any way a file can, for instance as one vfs `writeFile { casRef }` of its blob; shell
commands read files stored by reference like any other.

## What a proof covers

The `posix/v1` profile: arguments, environment, working directory, time, the deterministic random
stream, stdin, stdout, stderr; the `/mnt` drive entries, listings and files the run read (bound by
digest to the drive) and the drive commands it staged; `/tmp`, `/dev` and `/pkg`; pipes,
`AF_UNIX` and loopback `AF_INET` sockets (stream, datagram, and `SCM_RIGHTS` descriptor passing),
anonymous and file-backed `MAP_SHARED` memory with cross-process futexes, `fork`,
`posix_spawn`/`proc_exec`/`waitpid`, `chronolog_proc.spawn` children, `poll_oneoff`, and
`posix-processes-v1` signals (`proc_kill`/`sig_catch`/`sig_next`) and file modes (`chmod`/`stat`);
recorded log, SQL and account reads and staged topic writes; the exit code, `fuel_exhausted` or
`stack_exhausted`; and the fuel used. Sockets, shared memory, signals between processes and file modes
need Chronolog 0.7.0. Output and fuel equal the runtime's except in the
[known cases](#what-verified-means). A receipt can also say `trapped` or `module_rejected`; those
are not covered, because the runtime may answer otherwise. CAS reads and writes, compression calls,
`zk_verify` itself, steps of resident programs and dynamically linked programs (the image's `python3`)
are refused by the prover rather than proved differently.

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

`tests/zk-processes.test.mjs` checks that sound proofs — on the pinned reference guest (`base64`)
and on a jet (`notes.jet`) when its image is trusted — are accepted on the host, inside a process
(`zk verify`), and via `chronolog zk verify`, while proofs from an earlier guest (`pipeline`),
untrusted jet images, or a changed output, read set, journal, module, or stdout are refused, along
with the in-OS and host error paths.

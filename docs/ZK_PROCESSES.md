# Zero-knowledge process proofs

> A proof is checked against the one guest the pinned Chronolog release names. A proof by an
> earlier guest is refused, so prove again after an update of Chronolog.
>
> What these proofs are for, together with rerunning and the ledger, is in [VERIFIABLE_COMPUTING.md](VERIFIABLE_COMPUTING.md).

A process proof shows that Chronolog's pinned proof guest, a copy of the runtime, ran a command and
got this output, without anyone re-running it. What is proved is a **run statement**: 16 fields,
from the program and its input to what it wrote and the fuel it took, under one 32-byte name
(Chronolog's `docs/RUN_STATEMENT.md`). The receipt shows only that name. The bundle
(`chronolog-wasi-process-proof/v3`) has the run beside it, with the fields that its owner opens.
Two succinct zkVM backends prove the same statement:

- **RISC Zero zkVM 3.1** (`proofs/wasi` in Chronolog, specified in `docs/WASI_PROCESS_PROOFS.md`):
  owner-run native prover (`chronolog zk prove`) with reference interpreter and `--jet` AOT mode.
- **SP1 Hypercube v6.10.0 RV64IM**: warm prover worker (`chronolog zk prove-sp1`, `chronolog zk health`)
  supporting single runs, runs that take other SP1 proofs (nested `zk_verify`), Mode B AOT with proof-carrying compilation,
  recursive 1..64 N-to-1 batch aggregation, and multi-quantum 4 KiB Merkle-paged continuation chains.
  `chronolog zk verify` checks each of them.

`chronolog zk check` says in seconds whether a run can be proved at all: it runs the command once,
as proving does first, and prints the run as a proof would show it, or `WASI_PROCESS_NOT_PROVABLE` with the
reason.

```sh
# Can this run be proved? (--sp1: by an SP1 prover)
chronolog zk check --stdin input.txt -- filter --count

# RISC Zero proving (owner's machine, native prover):
chronolog zk prove --jet --stdin input.txt -- filter --count      # writes proof.json

# SP1 Hypercube proving via warm worker:
chronolog zk health --prover-url http://127.0.0.1:4100
chronolog zk prove-sp1 --prover-url http://127.0.0.1:4100 --stdin input.txt -- filter --count

# Check a proof: of one run, of several, of a long run's steps, or of a compilation
chronolog zk verify proof.json [--jet-image <image id>]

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
  [--place hex] [--salt hex --open field...] [--out proof.json] [--work dir] [--prover path] [--po2 N] -- <module.wasm|starter-package> [args...]

chronolog zk prove-sp1 [--prover-url url] [--token tok] [--stdin file]
  [--env K=V]... [--fuel N] [--memory N] [--place hex] [--out proof.json] -- <module.wasm|starter-package> [args...]

chronolog zk health [--prover-url url] [--token tok]
chronolog zk check [--sp1] [--stdin file] [--env K=V]... [--fuel N] [--memory N]
  -- <module.wasm|starter-package> [args...]
```

For SP1 Hypercube, `chronolog zk prove-sp1` connects to a warm `wasi-sp1-prover serve` worker
(`connectSp1Prover` in `packages/wasm-os/src/zk.ts`).

The command is a starter package name (`filter`, `jq`, ...) or a `.wasm` path; `args[0]` is the
command name, as the shell passes it. `chronolog zk prove` first runs the command once with
Chronolog's runtime (`runWasiProcessForProof`) to name the run and record the guest witness,
then proves that witness at `nice -n 15` and refuses a receipt for any other run. The
result is a `chronolog-wasi-process-proof/v3` bundle: the certificate with the receipt and the
shown run inline. It goes to `--out` and
into the local content store (`--store`, default `.chronolog/packages.sqlite`); the result
prints its `cas:` ref. Copy it into the drive like any file to keep it in the VFS. The host
command proves runs without a drive; Chronolog's prover also proves drive, pipe and child-process
runs from a witness recorded with a drive context.

`--jet` (the fast path) translates the module ahead of time to RV32IM (wasm2c and clang, a
pinned translator) and proves on a per-module image. Jets are cached per module and memory
limit under `--work`/`jets`. Without `--jet` the reference guest interprets the module; its
image is the same for every module, and it is the one that proves runs with child processes.

### What a proof shows, and what it is for

- **Open fields.** A bundle opens every field but `input`. Whoever has the input can compare it all
  the same (`expect: { input }`), and of a public run anybody can guess at a closed field.
- **Hidden runs.** `--salt` with 32 random bytes, new for each run, hides all but the fields named
  with `--open` (`program`, `args`, `input`, `environment`, `grants`, `limits`, `outcome`, `stdout`,
  `stderr`, `effects`, `reads`, `fuel`, `given`). Whoever has the salt can open the rest, so it stays
  with the owner. The prover's request in `--work` has it too. Only RISC Zero hides, and says so
  without a written proof (`hiding: 'upstream-claim'`); an SP1 proof of a salted run is refused. A
  jet's image names its program, so a hidden run on a jet has to open `program` and `limits`.
- **Place.** `--place` puts what the proof is for into the run. A checker names the same bytes
  (`chronolog zk verify --place`, `zk verify --place`), and a proof for anything else, or for
  nothing, is refused.

## Verifying

`zk` is a starter package (`/pkg/zk`, `packages/wasm-os-tools/artifacts/zk.wasm`):

```
zk verify <proof.json|-> [--jet-image <hex>] [--vk <hex>] [--place <hex>] [--print|--json]
zk image
```

It checks the succinct receipt against the pinned reference image, or against a jet image the
user names after checking its build record (the certificate's own `image` is only a claim), and
that the run shown beside it is the one the receipt names. It prints that name and each open
field; `--json` writes them as one line, and `--print` adds the proven stdout and stderr, so a
pipeline can consume a proven result instead of re-running the command.
The receipt check is `chronolog_proc.zk_verify`: the runtime runs Chronolog's pinned verifier
natively for a fixed charge (20 M fuel), so `zk verify` costs about 70 M of the default 500 M
budget. `--portable` interprets the verifier in the process instead (over 500 M).

On the host, `chronolog zk verify <bundle.json>` auto-detects the bundle format and verifies:
- `chronolog-wasi-process-proof/v3` (RISC Zero or SP1 single-run process proof, `--jet-image <hex>`),
- SP1 bundles of several runs, of a long run's steps, and of an ahead-of-time compilation.

Programmatically, `packages/wasm-os/src/zk.ts` offers:
- `verifyProcessProof(bundle, { trustedJetImage, expect, place })` loads the bundle's blobs (each must
  hash to its reference) and runs Chronolog's `verifyWasiProcessProof` with the pinned verifier
  (a part of its package, loaded when first needed; about 100 ms). `expect` has fields the run must
  have, as bytes: Chronolog's `wasiProcessQuestion` makes those of a command. What members of a log
  said of SP1 builds counts by `vkWords`, `trustedVkSigners` and `vkThreshold`;
- `verifyProcessBatchBundle`, `verifyProcessChainBundle`, and `verifyCompileProofBundle` verify SP1
  recursive batch, multi-quantum chain, and proof-carrying AOT compile proofs. A batch is checked by
  the pinned `zk` command, and a proof in it by a translated program counts only if its key is trusted;
- `verifyProcessProofInProcess(bundle, { trustedJetImage })` runs the pinned `zk.wasm` as a
  `wasi-proc-v3` process with the verifier behind `zk_verify`, on the default budget.

### What verified means

`zk verify`, `chronolog zk verify` and both functions above check the receipt: the pinned guest ran
this module on these inputs and got this result. Nothing in a receipt says that the runtime gets the
same one: that rests on the guest being the same runtime, which Chronolog compares over many
programs. Runs that the guest is known to do otherwise, it refuses to prove; Chronolog's
`docs/WASI_PROCESS_PROOFS.md`, "What is not covered", lists them. Two different answers are a bug to
report.

**A proof that took another proof** says in `given` which one, by its image and journal. It shows that
there is such a proof, not that the program was handed it.

**Instead of running.** `checkRunProof` and Chronolog's `DerivationTable` take a proof in place of a run only
if it is public, for no place in particular, opens its output and read set, took no other proof, and
names exactly the program, inputs and limits of that run. What the run read is then compared with the device's own drive. Such a proof is adopted under every
derive policy, since it asks nobody's word (`basis: 'proven'`).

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
need Chronolog 0.7.0. Output and fuel equal the runtime's; what is left out are the
[cases the guest refuses](#what-verified-means). CAS reads and writes, raw compression calls and
the check of a proof that does not hold are refused by both provers; `zk_verify` of a proof that
holds is proved, of a RISC Zero proof by RISC Zero and of an SP1 proof by SP1 (`chronolog zk check
--sp1`). Programs that load libraries with `dlopen` are proved by the reference guests, with the
exceptions in Chronolog's list.
Steps of resident programs are proved as SP1 chains, not as runs.

A program that throws or catches (the image's `less`, `lua` and `gawk`) is proved as the plain Wasm
the runtime runs in its place, and the run names that module: Chronolog's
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

`node scripts/zk-fixtures.ts` writes the prover's inputs of the two SP1 fixtures and makes their bundles
from what it answered; `npm run chronolog:check` says when a new guest needs that.

- `tests/zk-processes.test.ts` checks that sound proofs — on the pinned reference guest (`base64`)
  and on a jet (`notes.jet`) when its image is trusted — are accepted on the host, inside a process
  (`zk verify`), and via `chronolog zk verify`, while a certificate of an earlier format (`pipeline`),
  an untrusted jet image, a changed run, and another program, input, stdout or place than expected are refused, along
  with the in-OS and host error paths.
- `tests/zk-sp1-full.test.ts` covers SP1 Hypercube single/batch/chain/compile proofs, runs that take
  a proof, whose word on a translated program counts, and hidden runs.

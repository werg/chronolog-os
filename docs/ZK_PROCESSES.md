# Zero-knowledge process proofs

A process proof shows that a command ran on Chronolog OS and produced its output, without
anyone re-running it. Chronolog's zk computation system (RISC Zero zkVM 3.1, `proofs/wasi` in
Chronolog, specified in its `docs/WASI_PROCESS_PROOFS.md`) proves one `wasi-proc-v3` run: this
module, these arguments, environment and stdin, this stdout, stderr and exit code, this fuel.

```sh
# On the owner's machine (native prover):
chronolog zk prove --jet --stdin input.txt -- filter --count      # writes proof.json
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
command name, as the shell passes it. The certificate goes to `--out` and into the local
content store (`--store`, default `.chronolog/packages.sqlite`); the result prints its `cas:` ref.
Copy it into the drive like any file to keep it in the VFS.

`--jet` (the fast path) translates the module ahead of time to RV32IM (wasm2c and clang, a
pinned translator) and proves on a per-module image. Jets are cached per module and memory
limit under `--work`/`jets`. Without `--jet` the reference guest interprets the module; its
image is the same for every module.

## Verifying stands in for re-running

`zk` is a starter package (`/pkg/zk`, `packages/wasm-os-tools/artifacts/zk.wasm`):

```
zk verify <proof.json|-> [--jet-image <hex>] [--print]
zk image
```

It checks the succinct receipt against the pinned reference image, or against a jet image the
user names after checking its build record (the certificate's own `image` is only a claim), and
that the disclosed output hashes to the proven `outputs` digest. `--print` writes the proven
stdout and stderr, so a pipeline can consume a proven result instead of re-running the command.

On the host, `verifyProcessProof(certificate, { trustedJetImage, expect })` from
`packages/wasm-os/src/zk.mjs` runs the same `zk.wasm` in the metered sandbox and binds the
statement to an expected module and stdout. A replica that receives a command's result with a
proof can accept it this way instead of re-executing the command.

## What a proof covers

The `stdio/v1` profile: arguments, environment, working directory, time, the deterministic
random stream, stdin, stdout, stderr, the exit code or the rejection (`fuel_exhausted`,
`stack_exhausted`, `trapped`, `module_rejected`), and the fuel used, which equals the fuel the
runtime meters. Commands that read or write the drive, use CAS, SQL, topics, sockets, `spawn`,
or the exceptions profile are refused by the prover (`UNSUPPORTED_IMPORT`) rather than proved
differently. The shell itself spawns, so prove a package command directly, not a shell line.

## Cost

Proving `filter --count` (Chronolog `docs/WASI_PROCESS_PROOFS.md#measurements` has the full
table): the reference guest needs 6.68 M cycles and took 50 min on a loaded 16-thread machine;
the jet needs 89 k cycles and took 2 min 11 s. On 49 KB inputs the jet needs 16–26x fewer
cycles than the reference.

Verifying is the same for both engines: about 522 M metered Wasm instructions (0.3–0.7 s on the
measuring host) and a 300 KB certificate. That is more than the default per-operation fuel of
an `os/<name>` topic (500 M), so give an OS that verifies proofs in the shell a larger budget
(`createOs(app, { maxFuel: 1_000_000_000 })`). `verifyProcessProof` allows 2 G.

## Verification

`tests/zk-processes.test.mjs` verifies committed reference and jet proofs of
`filter --count` in the sandbox, refuses a forged output, journal or receipt, refuses a jet
proof without a trusted image or with the wrong one, and checks the in-OS and host error paths.

# Proofs of command runs

> Chronolog has one proof system for runs, its own (`wasm-native`). **It has had no outside review yet.** Whoever takes a
> proof trusts Chronolog's construction and code.
>
> What these proofs are for, together with rerunning and the ledger, is in [VERIFIABLE_COMPUTING.md](VERIFIABLE_COMPUTING.md).

A process proof shows that a command ran and got this output, without anyone running it again. What is proved is a **run
statement**: 16 fields, from the program and its input to what it wrote and the fuel it took, under one 32-byte name
(Chronolog's `docs/RUN_STATEMENT.md`). The proof shows only that name. The bundle (`chronolog-wasi-process-proof/v3`) has
the run beside it, with the fields that its owner opens.

## What can be proved

The prover that comes with Chronolog takes a program that uses **its arguments, environment, standard input, standard
output, standard error and `proc_exit`**, with the calls by which a C program finds its directory and its own process.
Any other call, such as for the time, random numbers or files outside its packages, is refused with
`WASM_NATIVE_NO_PROOF` and the call it made. So programs that use files, the OS shell's commands among them, mostly
have no proof yet.

`chronolog zk check` says in seconds whether a run can be proved: it runs the command, without making the proof, and
prints the run as a proof would show it. A run too long for the prover's memory (`WASM_NATIVE_TOO_LARGE`) shows only
when it is proved.

```sh
chronolog zk check --stdin input.txt -- jq .name
chronolog zk prove --stdin input.txt -- jq .name       # writes proof.json
chronolog zk verify proof.json
# Anywhere a WASI command runs (the OS shell, a reducer, a browser):
zk verify proof.json --print
```

## Proving

```
chronolog zk check [--stdin file] [--env K=V]... [--fuel N] [--memory N] -- <module.wasm|starter-package> [args...]
chronolog zk prove [--stdin file] [--env K=V]... [--fuel N] [--memory N]
  [--place hex] [--salt hex --open field...] [--out proof.json] -- <module.wasm|starter-package> [args...]
  (both take --run run.json, from "chronolog run export", in place of a program)
```

The command is a starter package name or a `.wasm` path; `args[0]` is the command name, as the shell passes it. Proving
runs on the host, inside Node, with nothing to install: seconds for a small program, up to a minute and 3 GB of memory
for a larger one. The `zk` command in the OS only verifies.

The bundle goes to `--out` and into the local content store (`--store`, default `.chronolog/packages.sqlite`); the result
prints its `cas:` ref. Copy it into the drive like any file to keep it in the VFS.

### What a proof shows, and what it is for

- **Open fields.** A bundle opens every field but `input`. Whoever has the input can compare it all the same
  (`expect: { input }`), and of a public run anybody can guess at a closed field.
- **Hidden runs.** `--salt` with 32 random bytes, new for each run, hides all but the fields named with `--open`
  (`program`, `args`, `input`, `environment`, `grants`, `limits`, `outcome`, `stdout`, `stderr`, `effects`, `reads`,
  `fuel`, `given`). `program` has to be among them. Whoever has the salt can open the rest, so it stays with the owner.
  How well this hides is in Chronolog's `docs/WASI_PROCESS_PROOFS.md`, "Hidden runs".
- **Place.** `--place` puts what the proof is for into the run. A checker names the same bytes
  (`chronolog zk verify --place`, `zk verify --place`), and a proof for anything else, or for nothing, is refused.

## Verifying

`zk` is a starter package (`/pkg/zk`, `packages/wasm-os-tools/artifacts/zk.wasm`, Chronolog's own build):

```
zk verify <proof.json|-> [--place <hex>] [--trust <hex>] [--print|--json]
```

It checks every blob against its reference, the open fields against the run's name, and the proof with the runtime's
pinned checker (`chronolog_proc.zk_verify_module`, a fixed charge of 20 M fuel and the bytes), about 200 M of the default
500 M budget for a small run. It prints the name and each open field; `--json` writes them as one line, and `--print`
adds the proven stdout and stderr, so a pipeline can take a proven result instead of running the command.
`--trust` names a hidden program that you have checked yourself. No certificate made here hides its program.

Programmatically, `packages/wasm-os/src/zk.ts` offers:
- `checkProvable(spec)` and `proveProcess(spec)`. The prover that runs on the calling thread takes a program that uses
  its arguments, standard input and the two outputs. A run that uses files, packages or other processes, such as a
  recorded command of an OS (`spec.run`), needs the machine's prover: `spec.prover`, `--prover` or
  `CHRONOLOG_WASM_NATIVE_PROVER` is the path of `chronolog-wasm-native-prover`, which `cargo build --release` makes in
  Chronolog's `proofs/wasm-native/native`;
- `imageModuleRoots()`: the list by which a device knows the image's programs over 1,000,000 bytes (shell, Node.js,
  CPython). `verifyProcessProof` and `checkRunProof` use it unless `moduleRoots` is given; a session that checks proofs
  takes it as `derive.processProofs.moduleRoots`;
- `verifyProcessProof(bundle, { expect, place, hiddenPrograms, moduleRoots })`, which runs Chronolog's
  `verifyWasiProcessProof`. `expect` has fields the run must have, as bytes: Chronolog's `wasiProcessQuestion` makes those
  of a command;
- `verifyProcessProofInProcess(bundle, { trust })`, which runs the pinned `zk.wasm` as a `wasi-proc-v3` process;
- `checkRunProof(runRecord, bundle)`.

### What verified means

The proof shows that this module, run by the rules of Chronolog's reference, on these inputs got this result. That the
runtime gets the same rests on the two being alike, which Chronolog compares over many programs. Two different answers
are a bug to report.

**Instead of running.** `checkRunProof` and Chronolog's `DerivationTable` take a proof in place of a run only if it is
public, for no place in particular, opens its output and read set, took no other proof, and names exactly the program,
inputs and limits of that run. Such a proof is adopted under every derive policy, since it asks nobody's word
(`basis: 'proven'`).

The shell's `/pkg/zk verify` runs as a derivation inside the OS reducer. The checker is a part of Chronolog, so every
device that executes such a run has it, with no option to set. Install the command with
`installStarterPackages(app, { name, packages: ['zk'] })`. A bundle (about 1.4 MB for a small run) can reach the drive
any way a file can, for instance as one vfs `writeFile { casRef }` of its blob.

## Verification

- `tests/zk-processes.test.ts` makes proofs and checks them on the host, inside a process (`zk verify`) and with
  `chronolog zk verify`; the refusals; hidden runs; and what `zk check` says.
- `tests/zk-shell.test.ts` checks `zk verify` in the OS shell, alike on two replicas.
- `tests/run-record.test.ts` checks that a proof confirms the record of its run without running it, and no other record.
- `node scripts/provable-commands.ts` says how many ordinary commands have a run that Wasm-native proofs can show, and why the others
  have none. It is run by hand, beside a Chronolog checkout.

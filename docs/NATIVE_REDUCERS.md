# The OS runs inside Chronolog

The shared OS is an ordinary pinned reducer. A signed command supplies the
invocation; Chronolog folds it against the state at its ordered position. The
reducer asks the existing `chronolog:derive` service for computation, and the same
fact applies the selected filesystem writes. There is one derivation, attestation,
replay, checkpoint and effect-authority pipeline.

The shared emulated Linux machine already follows this model in
[`vm/<name>`](../packages/vm/src/machine-host/vm-topic.mjs). Bounded applications
compiled directly to Wasm now use it through
[`wasm/<name>`](../packages/wasm-jobs/src/command-topic.mjs). The direct Linux
kernel remains in the explicitly qualified native continuation experiments.
WASI command support does not establish a general native Linux process ABI.

## Explicit process-profile upgrade

New commands and captured jobs use `wasi-proc-v2`. The hardened runtime checks
guest memory ranges, losslessly records the environment and bounds the complete
output metadata envelope. Some invalid memory accesses previously succeeded by
silently truncating a read or write, so this is a new execution identity rather
than a silent change to `wasi-proc-v1`.

The descriptor, standard derivation and result **format** versions are unchanged;
their execution profile/runtime tag is v2. The filter's source, Wasm bytes,
compiler and flags are unchanged and have been rebuilt byte for byte. Valid
program output and fuel accounting remain compatible, but descriptor, derivation
and claim identities necessarily change with the profile.

The new runner refuses v1. Retained v1 facts and receipts remain original history
and require their separately pinned legacy runtime for independent replay. They
are never relabeled, re-signed or reauthored automatically. Install a new v2
descriptor and update an application binding through its normal authorized
upgrade/checkpoint policy. Do not mix v1 and v2 hosts under the same execution
identity or reuse an old operation ID for a different invocation.

## What a command means

The log retains a command's arguments, environment, input paths and selected
output paths. It does not retain an instruction to adopt whatever memory or
filesystem happened to be present on the author's machine.

During the fold, the Wasm reducer reads each named source file through the pinned
VFS, stores its exact bytes as content, and asks for a `wasi-proc-v2` derivation.
The descriptor pins the program and its memory and fuel ceilings. Its inputs pin
the complete file image, stdin, argv, environment, intent identity and logical
time. There are no ambient files, host credentials or network calls.

Executing the same pinned program reuses the standard runner's bounded compiled
module cache while creating a fresh instance for each invocation. Loading a WASI
descriptor does not preload the Linux emulator or machine images. OS sessions
also share the upstream lazy builtin registry: a VFS-only session does not need
SQLite loaded, and sessions that use SQL share one driver load.

A concurrent edit ordered before the command has the usual reducer meaning:

| Change before the command | Result |
| --- | --- |
| A consumed file changes | Its captured bytes change, so the derivation is computed for the new inputs. |
| An unrelated file changes | The process invocation is unchanged; its existing answer can be reused. |
| An output path becomes invalid, such as a file replacing its parent directory | The VFS part refuses the transaction; neither the command result nor partial outputs become state. |
| The program exits nonzero | The exit code and streams are ordinary output. Explicitly selected files can still be published. |
| The program traps or exhausts its hard fuel limit | The command is rejected without adopting a successor or changing the drive. |
| Required content or an executing host is unavailable | The fold waits or interrupts. Host failures do not become portable process results. |

The `vfs.applyFrom` part checks the command's operation identity before applying
its staged writes. All the parts share one domain and one signed fact, preserving
atomicity and the signer's ordinary VFS permissions.

## Run a direct-Wasm command

The following assumes an existing public OS domain with its `vfs` topic bound.

~~~js
import { readFile } from 'node:fs/promises'
import {
  bindWasmCommand,
  runWasmCommand,
} from '../packages/wasm-jobs/src/commands.mjs'

await bindWasmCommand(app, {
  name: 'filter',
  wasmBytes: new Uint8Array(await readFile('chronolog-filter.wasm')),
})

const { operationId, result, code } = await runWasmCommand(app, {
  name: 'filter',
  args: ['chronolog-filter', '--upper'],
  stdinPath: '/work/input.txt',
  inputPaths: { 'config/settings.txt': '/work/settings.txt' },
  outputs: {
    stdout: '/work/output.txt',
    stderr: '/work/errors.txt',
    files: { 'config/settings.txt': '/work/settings-copy.txt' },
  },
})
~~~

`stdin` can instead supply text or bytes. Supplying both `stdin` and `stdinPath`
is rejected. Guest paths must be relative and normalized, and fit the CAS tree
limit of 512 UTF-16 code units. Drive paths must be absolute. Both allow at most
1,024 UTF-8 bytes per path (including the leading slash on the drive) and 255
bytes per component. Overlapping publication destinations are refused.

The `drive` option defaults to `vfs` for both installation and invocation. If a
command is bound to another drive, pass that same `drive` to `runWasmCommand`.
The requested drive is part of the signed command. The reducer compares it with
its binding during the fold and returns `wasm:drive_mismatch` before capturing
inputs, computing a result or publishing files when they differ.

`bindWasmCommand` installs immutable executable content and a pinned descriptor, then
binds the program to `wasm/filter`. Binding remains subject to the log's
administrative policy. Subsequent commands require writer authority. A returned
`result` includes the exit code, output content references, usage, the ordinary
WASI `derivationRef` and its `resultRef`. These references use the existing
Chronolog formats and can be replayed independently with
`createWasiProcessRunner`.

`runWasmCommand` uses the application's durable submission API and waits for the
exact signed fact to finalize. Its final query verifies claimed computation before
returning a result. The response includes the signed `factId` and the computation's
`intentId`; these are distinct when the fact also carries execution evidence. A
refused VFS part returns its actual settled rejection code, even when execution
succeeded provisionally. If the final view is unavailable or its claims cannot
be independently verified here, the helper returns `wasm:pending` with its reason.

A cold author fetches missing program content through the log during attestation
preflight. If that content remains unavailable, submission throws before storing
a command; retry the same operation ID once the content becomes available.

Pass a stable `operationId` to retry a request on the same device/store. The
application uses first-write-wins semantics: concurrent calls, later retries and
reopened sessions reuse the original signed write. Changed arguments do not
replace it or create another command; use a new operation ID for new work. Pure
computation can still run again during independent verification or replay. Keep the
original public domain on retries. Result lookup uses the exact fact identity,
so another author using the same operation ID cannot supply this call's result.
An operation ID already assigned to an accepted non-Wasm command returns
`wasm:operation_mismatch`.
An optional `signal` stops waiting without cancelling an already authored fact.

The reducer retains the most recent 32 command results. If acceptance is still
known but the result has aged out, a retry returns `wasm:result_unavailable`.
It does not author another command. The filesystem retains the selected published
bytes independently of that result window.

A checkpoint rebase can discard individual outcomes while retaining signed facts.
For a known settled ID, the SDK recovers the original topic from that exact signed
fact, even if the caller changed the program name. It checks the final result's
fact ID, intent ID and author against the signed write. If the fact or matching
result is unavailable, the retry returns `wasm:operation_unknown`: an evicted
success and an earlier rejection can no longer be distinguished.

Defaults are 10,000,000 process fuel units, 16 MiB guest memory, a 1 MiB aggregate
input payload, a 1 MiB selected publication payload, and 32 mounted files.
Selecting named file outputs also limits the complete final files tree to the
configured file count. Stream-only publication does not open that tree.
The standard runner still accounts for host I/O and validates the complete result
closure, including the fixed CAS node size bound, before publishing it. A large
unselected files tree cannot turn a deterministic output-limit failure into an
indefinitely interrupted command.
Installation can lower these limits or increase them within the implementation's
explicit ceilings. These are execution limits, not promises that every input of
that size fits the selected fuel allowance.

Run the complete example without a Linux image or compiler:

~~~sh
npm ci --ignore-scripts
npm run check:wasm-apps
npm run test:wasm-commands
npm run demo:wasm-command -- --mode upper --text 'hello reducer Wasm'
~~~

The example runs the existing C application in the fold, atomically writes its
stdout/stderr to the VFS, closes the author, then opens a fresh store and compares
the folded command state.

## Trust and correctness

An executing replica computes the result. A replica using the log session's
`trust` or `claims-only` policy can use a qualifying signed execution claim.
Claims include the actual `wasi-proc-v2` runtime identity; a claim for a different
execution profile cannot satisfy the request.

This reuses Chronolog's existing dispute, equivocation and independent
verification behavior. A signature authenticates the claimant. It does not
establish that the claimed computation is correct. The existing independent
execution barrier still applies before a replica releases effects or publishes
a checkpoint based on claimed computation.

Private-domain command derivations remain refused until the upstream pipeline
can seal their outputs. This command API requires a public drive domain, and
refuses source files carrying a private label.

The portable reducer content helper reads and writes the existing
`chronolog-blob/v1` and `chronolog-tree/v1` formats. It bounds byte counts, files,
metadata, depth and canonical topology. Its differential tests compare both
directions with `@chronolog/records`, including multi-level blobs. This helper is
for process input and output content, not admission of arbitrary native Linux
continuation stacks.

## How direct Linux fits

The [experimental Linux step reducer](../experiments/linux-wasm/README.md#verify-a-signed-linux-prefix)
uses `wasm-continuation-v1` for a source-built, interruptible kernel and C userspace. Its public
descriptor and its local executor registration must match exactly. A single
signed operation can advance several steps. The state root is a result of the
fold, never an arbitrary replacement supplied by the caller.

Its acceptance boundary remains stricter than the bounded command profile:

1. Define canonical finite execution frontiers and input/time cuts independently
   of a host's checkpoint chunks.
2. Extend the separate context-tracking, nested signal and image replacement
   probes to cover exec and exit from inside a handler.
3. Validate received program/state inventories before allocation or execution,
   while preserving the original predecessor on failure.
4. Publish changed state pages and retain executors as optional caches with
   identical cold results.
5. Expand Linux process and userspace support only on that qualified foundation.

The [implementation roadmap](WASM_PLAN.md) owns the difficulty order and remaining
acceptance gates. The [native quantum contract](WASM_NATIVE_QUANTA.md) records
what the current Linux experiments establish.

# Bounded Wasm jobs over the Chronolog VFS

The current execution profile is `wasi-proc-v2`. The corrected runner refuses
legacy `wasi-proc-v1` jobs and receipts; their original bytes remain tied to the
old pinned runtime. See the [explicit upgrade contract](../../docs/NATIVE_REDUCERS.md#explicit-process-profile-upgrade).
The existing job, descriptor and result format versions are unchanged.

## Commands inside the reducer

The shared OS command path now runs through the `wasm/<name>` reducer. Use
[`commands.mjs`](src/commands.mjs) to install a pinned Wasm program and submit its
invocation together with its VFS output in one fact:

~~~js
import { bindWasmCommand, runWasmCommand } from './packages/wasm-jobs/src/commands.mjs'

await bindWasmCommand(app, { name: 'filter', wasmBytes })
const outcome = await runWasmCommand(app, {
  name: 'filter',
  args: ['chronolog-filter', '--upper'],
  stdinPath: '/work/input.txt',
  outputs: { stdout: '/work/output.txt' },
})
~~~

The fold captures the files at the command's ordered position and calls upstream
`chronolog:derive` with a pinned `wasi-proc-v2` descriptor. Reordered input edits
are recomputed. Selected outputs and the command result settle atomically,
using the signer's ordinary VFS permissions. Nonzero exits remain inspectable;
traps or hard fuel exhaustion reject the command without replacing any file.

Run `npm run test:wasm-commands` and `npm run demo:wasm-command`. See the
[complete reducer API and trust model](../../docs/NATIVE_REDUCERS.md) for limits,
file mounts, output selection, claims and cold replay.

## Explicit immutable jobs

The capture/execute/verify/adopt API below remains available for deliberately
detached immutable jobs. The shared OS no longer requires that external
orchestration for each command.

This package runs applications compiled directly to Wasm alongside the existing
Linux guests. It captures immutable inputs, computes a result, independently
replays it, and publishes selected artifacts in one guarded log operation.
It does not instantiate the ARM or RISC-V emulator.

Execution uses Chronolog's standard `wasi-proc-v2` derivation runner through
`evaluateDerivation`. This package supplies the filesystem capture and adoption
policy around that shared execution path.

The current profile is for bounded ordinary-file and stream commands. It does not
provide Linux processes, sockets, threads, arbitrary live-stack snapshots or an
autonomous daemon scheduler. The [OS plan](../../docs/WASM_PLAN.md) and
[continuation design](../../docs/WASM_SCHEDULER.md) track those capabilities.

## Run the real C example

From the monorepo root:

```sh
npm ci --ignore-scripts
npm run check:wasm-apps
npm run test:wasm-jobs
npm run demo:wasm-job -- --mode upper --text 'hello direct Wasm'
npm run demo:wasm-job -- --mode count --input-file README.md
```

The demo creates a log, captures a VFS file, executes `chronolog-filter.wasm`,
adopts the result, closes the executing session and reexecutes from a fresh peer.
Standard output contains the command output. Standard error shows the result
reference and verification information. The demo uses an in-memory host; use an
existing persistent `LogApplicationSession` for durable application data.

## API

```js
import {
  captureWasmJob, executeWasmJob, verifyWasmJob, adoptWasmJob,
  releaseWasmJobEffect,
} from './packages/wasm-jobs/src/index.mjs'

const captured = await captureWasmJob({
  app,
  wasmBytes,
  programHash: manifest.module.sha256,
  packageManifest: manifest,
  args: [manifest.name, '--upper'], // Full argv, including argv[0].
  env: { LANG: 'C' },
  intentId: 'request-42',
  authorTimestampMs: 1_700_000_000_000,
  stdinPath: '/work/input.txt',
  inputPaths: { 'config/settings.json': '/config/settings.json' },
  outputs: {
    stdout: '/work/output.txt',
    stderr: '/work/diagnostics.txt',
    files: { 'config/settings.json': '/work/config-copy.json' },
  },
  receiptPath: '/jobs/request-42.json',
})

let executed
try {
  executed = await executeWasmJob({ cas: app.cas, invocationRef: captured.invocationRef })
  const verified = await verifyWasmJob({ app, receiptRef: executed.receiptRef })
  const publication = await adoptWasmJob({ app, receiptRef: executed.receiptRef })

  // Optional: release the accepted receipt under HOST policy (effects bound with this destination).
  // This produces a release, not a network request from inside the computation.
  const release = await releaseWasmJobEffect({
    app, publication,
    destination: 'webhook://build-complete',
    allowedDestinations: ['webhook://build-complete'],
  })
  if (release.kind === 'released') {
    // `sink` supplies the destination's durable idempotency/reconciliation contract.
    const supervisor = app.createEffectSupervisor({ sink })
    await supervisor.execute({ release: release.release })
  }
} finally {
  // Idempotently drop local staging holds after adoption, failure, or cancellation.
  await executed?.release()
  await captured.release()
}
```

The application must already bind the standard `chronolog/vfs` program to `vfs`
(or supply `vfsTopic`). Version 1 accepts public topics and public file labels.
It rejects labeled private VFS content. Caller-supplied stdin, arguments,
environment and package metadata are public job data in this version. Callers
must be authorized VFS writers to adopt results; computation itself grants no
write authority.

### Capture

`captureWasmJob` copies caller-owned bytes and configuration before asynchronous
work, verifies the raw module SHA-256, checks package metadata and imports, and
reads all source and destination assumptions from one captured view. `stdin`
may supply a byte array instead of `stdinPath`; supplying both is an error.
Mounted filenames are normalized relative POSIX paths. VFS paths are absolute.

The invocation records logical time and intent identity because the runner uses
them for clock and deterministic random bytes. It binds the pinned Chronolog
source revision as well as profile, code, arguments, environment, input graph,
limits and output mapping. Changing any of these changes the invocation identity.
An invocation captured for one log cannot be adopted into another log.

The returned `invocationRef` is a Chronolog CAS reference. Its hash includes the
node's explicit links and encoding; it is **not** the raw SHA-256 in the package
manifest. Inputs, modules and outputs are retained through explicit links and
standard blob DAGs, including chunked values larger than 64 KiB.

### Execute and verify

`executeWasmJob({cas, invocationRef})` evaluates the recorded inputs and returns a
receipt plus `receiptRef`. It never writes application state or dispatches an
effect. Nonzero process exit is a completed result that can be inspected. A trap,
invalid import or hard fuel failure has no successful receipt.

The receipt contains `derivationRef`, a standard `chronolog-drv/v2` record, and
`outputRef`, its `chronolog-wasi-process-result/v1` outcome. The descriptor names
the program blob, stdin blob, flat file tree, exact argv/environment, logical
time, intent identity, and fuel/memory limits. Its page-root list is empty for
this OS profile. `receipt.result` is a convenient projection of the standard
outcome's streams, files, exit code, and usage. Other consumers can evaluate the
same descriptor with `createWasiProcessRunner` and `evaluateDerivation`, without
the OS wrapper. The wrapper supplies no alternate executor, native jet, or
private memoization rule.

`verifyWasmJob({app, receiptRef})` hydrates the advertised public graph from the
session's content source, validates its structure and independently repeats the
computation. `verifyWasmJob({cas, receiptRef})` works offline when the complete
graph is already present. The result is `{receipt, invocation}`. A result invented
by an attacker and rehashed consistently still fails execution verification.
Verification reconstructs the expected descriptor from the captured invocation
before evaluating it. The derivation reference, standard output reference, and
complete projected OS receipt must all match; even another valid computation
that happens to return identical output cannot replace the invocation. Blob
inputs use canonical bounded reads, and claimed output metadata is not trusted
before recomputation.

Session hydration uses one bounded traversal for the entire advertised closure,
including already cached nodes: at most 512 nodes, 1,024 graph edges and 16 MiB
of encoded CAS data. These transfer limits are separate from Wasm execution
fuel and memory. A receipt with unrelated or oversized graph dependencies fails
before it can expand into an unbounded download. Input and destination guard
page roots are equality tokens; they do not link old VFS page images into the
job graph. The captured source bytes supply the actual computation dependencies.

Verification is an OS consumer check, not a new VFS consensus rule. The VFS reducer
does not execute the program while replaying a write. Another authorized writer
can write arbitrary VFS content, so consumers should verify job receipts before
treating them as computational evidence. Host policy chooses which jobs may be
adopted or released; neither the Wasm program nor its manifest grants that policy.

### Adopt

`adoptWasmJob({app, receiptRef})` independently verifies before signing a write.
It publishes the receipt's full content graph and atomically writes the selected
artifacts and JSON receipt. The receipt VFS entry also carries an explicit CAS
reference so a later peer can reconstruct the computation.
An operation-scoped hold keeps the verified receipt closure alive through
artifact reads, content publication and settlement, including on a cold peer.

Every relevant input, destination, receipt slot and ancestor path is guarded.
Concurrent edits reject with `WASM_JOB_REJECTED:<code>` and no partial outputs.
The full guard is applied to the first update only. In-place input replacement
can therefore succeed without later writes in the same transaction conflicting
with the job's own earlier write.

Receipt slots are write-once for a captured request. Use a new path and explicit
request identity for a new job. Exact retries refer to the accepted publication;
they do not reapply output writes over later edits. No stale job is automatically
reauthored against a newer input cut. Nonzero exit is refused by the current
publication policy.

### Effects

`releaseWasmJobEffect` requires an adopted, independently verified receipt and an
explicit host allowlist. It records the receipt write, and the settled fact that adopted it, as an
intention on the log's `fx` topic, requests its release, and returns the release once it is in the
log's final prefix (Chronolog's sealed `effects` program). The log must have effects bound with that
destination (`bindGuestEffects(app, { destinations })` from `packages/os-runtime/src/effects.mjs`),
and the caller must hold the release capability. One receipt and destination is one effect, however
often it is adopted or released. It does not dispatch. Use the existing
durable effect supervisor and a cooperating sink for delivery and retry behavior.
The closure remains held through verification and construction of the release;
the temporary hold ends when that operation completes.

Execution and verification do not dispatch application effects. Session-based
verification may fetch public CAS content; the CAS-only form verifies offline.
External delivery receipts must survive application rewind. Do not copy host secrets into invocation
environment variables or guest memory to implement authenticated network access.

## Limits and failure behavior

Defaults are 10,000,000 fuel units, 16 MiB Wasm memory, 1 MiB total input and 1 MiB
total returned files/streams. Limit values, argument/environment sizes, path
counts and metadata size are validated. The supported maximums are intentionally
small enough for bounded job publication; this is not a streaming filesystem API.

`maxOutputBytes` bounds the sum of returned stdout, stderr and ordinary-file
bytes, including input files retained in the returned image. Receipt/derivation
metadata and CAS encoding overhead are separate from that byte count.
Deterministic host fuel charges bound execution-time output allocation; this
final-image limit is not a
per-write callback or a promise of peak host memory equal to that number. The
underlying log's signed-operation limits also apply to inline VFS output writes.
Larger files should use a future chunked/CAS-aware VFS adoption path rather than
raising limits without measuring payload and materialization costs.

Only implemented stream and ordinary-file imports are allowed. Directory creation
success stubs and unsupported polling are refused; they must not masquerade as
working POSIX features. `chronolog_pages` is reserved for an explicitly described
future process profile in the OS wrapper. The underlying upstream derivation
adapter supports it without making it part of this package's v1 contract.

Staged captures/results hold their graphs against local garbage collection until
released or adopted. Always call returned `release()` handles in a `finally`
block. Their lifetime is storage ownership, not process execution authority. A
crash can leave an unfinished durable publication hold; recovering/cancelling
such abandoned work belongs to the planned persistent supervisor. This initial
library does not sweep unknown publication owners automatically.

## Tests and architecture

The integration suite uses actual logs, VFS reducers, CAS stores and the compiled
C module. It covers cold-peer replay, stale sources, destination and parent races,
atomic writes, in-place changes, idempotent retries, forged results, failure
containment and accepted effect release/delivery. Contract tests also cover input
identity, caller-buffer mutation and explicit capability/limit rejection.

The execution and verification layer uses the upstream standard
`wasi-proc-v2` derivation runner. The OS wrapper owns captured filesystem cuts,
package/output policy and atomic publication. Long-lived process state belongs in
versioned continuations and finite-prefix derivations, with a supervisor for
liveness; it must not be hidden in a live-view callback.

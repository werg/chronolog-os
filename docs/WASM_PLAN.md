# Direct Wasm Linux and userspace on Chronolog

## Decision and scope

Keep the OS in this monorepo. Build an incremental path from the existing RISC-V
and ARM Linux machines to a system whose kernel **and** application code execute
as WebAssembly, without an ARM/RISC-V interpreter in that path. Keep reusable
execution, derivation, view and effect primitives in upstream
[`werg/chronolog`](https://github.com/werg/chronolog).

The first implementation is a complete, bounded command transaction: capture a
filesystem view, execute a real C program compiled to Wasm, independently verify
the computation, then atomically adopt selected outputs. This is useful before a
direct Wasm kernel is ready. It is not a claim that the existing Linux image, a
shell, arbitrary daemons, or the whole Alpine distribution have been ported.

The intended endpoint preserves the Linux application interface where practical.
It also uses Chronolog's native model for deterministic computation, immutable
inputs, derived state and external effects. Browser workers, a Node service, and
native hosts should execute the same pinned semantics. A faster native
implementation is an optimization only after equivalence has been demonstrated.

### Architectural decisions from review

1. A process advances in **logical work units per process**, not wall-clock ticks.
2. One quantum is a bounded pure derivation. A continuation is a content-addressed
   output. There is no requirement to append an artificial "continue" fact for
   every internal quantum.
3. Views expose finite computation prefixes and runnable work. A view call must
   finish; an unbounded service is a chain of finite steps, driven by a replaceable
   supervisor even when no new facts arrive.
4. Facts record authorized requests, external observations, input/schedule choices
   not determined by the model, shared-state adoption and effect release. A signed
   attestation establishes provenance, not correctness of its claimed output.
5. Optional resumable fuel extensions are in scope. A successful quantum yield is
   separate from hard resource exhaustion and must carry a real continuation.
6. Upstream interfaces may be refactored. Avoid an OS-specific parallel derivation
   engine, competing effect journal, or a permanent compatibility wrapper around
   an unsuitable core interface.

The detailed continuation and liveness design is in
[WASM_SCHEDULER.md](WASM_SCHEDULER.md). This document owns the migration roadmap;
the scheduler document expands the engine contract and its acceptance gates.

The target separation is:

```mermaid
flowchart TD
  I["Accepted input cut"] --> D["Bounded derivation"]
  C["Verified predecessor"] --> D
  D --> N["Continuation and intentions"]
  N -->|"Verified next step"| D
  N --> V["Finite-prefix view"]
  N --> A["Guarded adoption"]
  A --> R["Settled effect release"]
  R --> H["Durable delivery"]
```

The first implementation evaluates a complete bounded command in place of a
resumable quantum. The continuation loop is a later execution profile; the
adoption and release boundary already applies to command results.

## What the repository currently provides

The current [machine wrapper](../packages/riscv-core/ts/index.mjs) runs a Rust CPU
implementation compiled to Wasm and optionally dispatches a native jet. The Rust
[machine](../packages/riscv-core/src/machine.rs) implements RISC-V and ARM profiles.
Its explicit machine state is the reason registers, devices and memory can be
snapshotted today. Replacing it with directly compiled code removes instruction
emulation but also removes that convenient explicit execution state.

The [Alpine rootfs builder](../packages/linux-image/build-alpine-rootfs.sh) installs
existing `riscv64` or `aarch64` APKs. Its explicit roots are `alpine-baselayout`,
`busybox`, `musl`, `bash`, `python3`, `git`, `sqlite`, `jq`, `curl` and
`ca-certificates-bundle`. This is a package installation lane, not a source rebuild
of every package and dependency for a new architecture.

The [9P bridge](../packages/virtio-9p/src/bridge.mjs) already connects a Linux guest
to the shared VFS. [SSH](../packages/sandbox/src/ssh-server.mjs) is implemented at
the host boundary, while the [guest exec daemon](../packages/linux-image/src/chronolog-execd.py)
uses ordinary Linux subprocesses, threads, PTYs, signals and sockets. The daemon
cannot simply be compiled to the bounded WASI command profile implemented here.

The [browser worker](../packages/web-desktop/src/wasm-worker.mjs) can retry a whole
bounded machine step after hydrating missing CAS data. It does not serialize an
arbitrary native Wasm call stack. The [RAM implementation](../packages/riscv-core/src/memory.rs)
tracks dirty pages through explicit Rust memory access; direct Wasm loads/stores
would bypass those helpers unless transformed or handled by a different engine.

## Why Chronolog changes the problem

### Computation and effects already have different lifetimes

The computation of a candidate filesystem or process state can be speculative,
replayed, discarded or recomputed by another peer. Its irreversible effects cannot
be undone by rewinding that state. Therefore the effect request, accepted release,
delivery attempts and durable sink receipt must retain their existing logical
identities outside rewindable application execution.

Use upstream `app.effects().release()` and `app.createEffectSupervisor()`. A job
does not perform a network request from inside a replayable callback. It produces
an intention; a settled authorized operation releases it; the delivery supervisor
handles retries and durable receipts. Delivery semantics still depend on the
sink's idempotency/reconciliation contract. The log does not make an arbitrary
external endpoint exactly-once.

This avoids rebuilding a second networking/effect scheduler for the OS. Files,
responses, stream chunks and readiness observations can be recorded once and
consumed deterministically later. Host credentials remain outside snapshot memory.
See upstream [effects](https://github.com/werg/chronolog/blob/eae67d8f1e5affec470e815024e8cfc366f35928/packages/peer-session/src/effect-delivery.ts)
and [derivation verification](https://github.com/werg/chronolog/blob/eae67d8f1e5affec470e815024e8cfc366f35928/docs/DERIVATIONS.md).

### A bounded job needs input replay, not live-stack serialization

Many useful tools transform a finite set of files or bytes and exit. Give them
immutable input blobs, an exact argv/environment, logical time, entropy identity,
resource limits and pinned code. Re-running that command is sufficient to verify
its output. We do not have to solve `fork()`, preemptive threads, or serializing a
program counter before offering this path.

The implementation exploits this directly. A newly captured job does not edit
the VFS. Execution produces a retained computation graph. Adoption checks the
original input and destination versions, then writes all selected outputs and a
receipt in one transaction. A concurrent edit rejects the publication as stale;
it is neither silently overwritten nor evidence that the worker lied.

### Derived progress does not need invented user actions

Define the pure step as a function of code/profile, an independently verified
predecessor, exact admitted inputs and a quantum allowance. If its result remains
runnable, the next derivation follows from that output. A supervisor can extend
the chain without a client submitting "continue" repeatedly. Attestations can
advertise outputs; peers independently verify before using them.

Queries request a finite frontier, such as process P at quantum 120. A reactive
view can display progress anchored to a revision, but an invalidation subscription
alone does not keep a CPU-bound process running when the log is unchanged. The
supervisor must discover and drive that work after startup or handoff. If all
executors stop, liveness stops; persisted obligations permit recovery when one
returns.

### What the log does not solve automatically

The log does not expose a Wasm engine's hidden stack, implement Linux virtual
memory, rebuild foreign shared libraries, choose deterministic thread interleavings,
or preserve a live TCP connection after an arbitrary rewind. A content hash does
not prove execution; a conditional step proof does not prove that its supplied
predecessor is legitimate. A mutable host handle is not portable process state.
These are explicit contracts and engineering work, not consequences of logging.

## Implementation in this change

### Direct command package

[`packages/wasm-apps`](../packages/wasm-apps/README.md) contains a normal C program
linked with wasi-libc using a pinned WASI SDK. Its case conversion and byte/word/line
counting modes exercise argv, standard streams, exit status, buffering and fuel.
The checked-in Wasm has source, toolchain, build recipe and byte-hash provenance.
The build check runs without a compiler; the optional rebuild compares exact bytes.

This proves a repeatable application build lane. It does not serve as a substitute
for rebuilding a real package dependency graph. Each subsequent package needs an
explicit ABI and feature audit.

### Captured job and publication API

[`packages/wasm-jobs`](../packages/wasm-jobs/README.md) owns OS policy and filesystem
integration. Its invocation binds the program and package identity, ordered argv,
environment, stdin, mounted file paths/content, logical timestamp, entropy intent,
execution limits, source read set, destination mapping and receipt location.

The first version deliberately supports public VFS topics. It rejects private
labels rather than promoting confidential input hashes to public CAS. Encrypted
job graphs require a separate scoped-input and salted-derivation implementation.

Execution uses the standard `wasi-proc-v1` derivation adapter and its canonical
sovereign bytecode-metered runner. Receipts link both the standard derivation and
its structured result; the OS verifies those identities against the captured
invocation. There is no
ambient filesystem, host environment, unverified native jet, caller-supplied
precompiled module or guest-controlled external destination. The import allowlist
reports unsupported calls before execution. This ordinary-file profile is not a
complete POSIX daemon runtime; blocking poll, sockets, processes, thread creation
and directory stubs are not advertised as supported semantics.

Verification reexecutes the pinned computation. Adoption is explicit and refuses
nonzero exits by default. A trap or exhausted budget cannot produce a successful
receipt or publish partial output. A complete CAS link graph retains executable,
inputs and results. The receipt is adopted with an explicit CAS reference, and a
fresh peer must be able to replay it without the original worker's memory.

Receipt hydration uses one bounded upstream content fetch for the complete graph,
including cached nodes with missing descendants: at most one root, 512 nodes,
16 MiB of encoded CAS data and 1,024 explicit edges. Guard-only page roots are
comparison tokens, not hydrated input dependencies. An outer publication hold
protects the receipt across verification, adoption and effect release, so a cold
worker's correctness does not depend on the originating worker's staging holds.

Publication uses one VFS topic/domain and places the complete read guard on the
first update only. Guards include output/receipt absence or versions and relevant
ancestors. Repeating the guard after an earlier update would incorrectly reject
read-and-overwrite jobs. Stable operation identity and the adopted receipt slot
prevent an exact retry from overwriting a later user edit.

The wrapper verifies computation before signing adoption. The standard VFS reducer
enforces authorization, guards and atomic writes; it does not intrinsically verify
Wasm receipts. Another authorized VFS writer can bypass this wrapper. Consumers
and effect adapters must independently verify a receipt before treating it as
computation evidence. A future pinned process reducer/verifier can enforce this
at the log binding itself.

### Upstream integration

[Upstream PR #32](https://github.com/werg/chronolog/pull/32) implements the process runner as a standard derivation
profile, with a profile-scoped runner registry shared by direct evaluation and
application sessions. A legacy `wasi-cas-v1` wildcard cannot handle another
profile. The adapter binds invocation-affecting inputs, returns a structured CAS
result, and uses the existing verification and memoization contracts.

That work also validates executable identity before jet selection/canonical
fallback, including caller-buffer mutation across asynchronous dispatch, and
preserves ordinary filenames in the runner's returned map. These are reusable
core changes. The OS consumes them through the repository's existing
vendored-package pin mechanism; landing and pin status are tracked in M1 below.

Views expose verified finite computation prefixes and presentation. Autonomous
execution belongs to a separate supervisor; neither a live-view callback nor a
signed claim becomes a new source of authority. The linked upstream PR documents
the changed contracts and tests their profile isolation and replay behavior.

## The direct Linux target

### Candidate ports and selection gate

Existing work makes direct kernel-plus-userspace compilation plausible.
[`joelseverin/linux-wasm`](https://github.com/joelseverin/linux-wasm) contains Linux
Wasm architecture patches, a patched compiler/linker, musl and BusyBox builds, and
NOMMU runtime glue. Its authors explicitly describe limitations in libc,
userspace and suspension. [`tombl/linux`](https://github.com/tombl/linux) is another
reference to evaluate. Their browser execution models are not automatically
Chronolog-compatible continuation or determinism contracts.

Evaluate a pinned revision of each candidate with a reproducible build and a
small conformance suite. Select on Linux ABI coverage, portable continuation
access, host import surface, kernel/user memory model, dirty tracking and the
cost of removing worker scheduling nondeterminism. A convincing browser boot is
useful evidence, not the acceptance test for replayable distributed execution.

[Unkernel](https://github.com/pithings/unkernel#how-it-works) compiles its Linux
kernel to Wasm while running unmodified AArch64 userspace through `kwemu` (with
interpretation and a Wasm JIT). That is useful compatibility work, but does not
itself provide a distribution rebuilt as direct Wasm applications. Its use of
JSPI for task switching also does not establish a portable Chronolog continuation
format. Audit a specific revision before importing a proposed mixed-process bridge.

### Pin one ABI before rebuilding packages

The first useful WASI command ABI and a future Linux/Wasm ABI are distinct targets.
Choose pointer width, `long`/`off_t`/time layouts, alignment, endianness assumptions,
TLS, atomics, function pointers, errno, syscall argument marshalling, signal frames,
dynamic-linking conventions and executable metadata explicitly. A filename ending
in `.wasm` does not identify a compatible ABI.

Build the kernel arch port, libc and loader together. Start with a static build and
a small supported syscall subset. Define how a process invokes kernel operations
and how both sides yield with portable state. Separate kernel and process Wasm
instances offer useful isolation, but require validated memory translation and
copying. A shared linear-memory NOMMU design may ease compatibility while making
isolation and deterministic scheduling harder. Decide from measured prototypes,
not by assuming the current browser-worker model is suitable.

### Continuation and optional fuel work

An arbitrary Wasm application cannot be checkpointed by copying linear memory
alone: execution also depends on live frames, locals, operand state, globals,
tables, TLS and runtime/kernel metadata. JSPI's suspension of a call for an
asynchronous host result is not a portable serialized continuation format.
See the [JSPI proposal](https://github.com/WebAssembly/js-promise-integration/blob/main/proposals/js-promise-integration/Overview.md).

Use explicit state-machine service entry points first. For ordinary C control
flow, prototype compiler/bytecode transformations or an execution engine that
exports a canonical continuation. The requirement is resumability inside a tight
loop as well as at an I/O call. Compiler support for Asyncify or stack transforms
is a candidate mechanism; correctness, overhead and full call-graph coverage must
be demonstrated under the pinned profile.

Keep hard fuel exhaustion atomic. Add a separate quantum allowance with successful
`yielded`, `waiting` and `exited` results. A yield commits a complete next state,
not a partially executed syscall. Specify safe-point overshoot, host-call charging,
stack bounds and cost-model version. Test split/restored pure execution against
uninterrupted execution for a fixed input sequence. If changing quantum sizes
changes scheduling or input-observation boundaries, specify and test those
semantics explicitly rather than assuming equivalent behavior. See the scheduler
document for the full proposed contract.

### Paging and snapshots

First establish correct complete-state snapshots, even if they scan memory. Then
add dirty-store instrumentation or engine support to generate changed-page roots.
Merely reusing `MerklePageFile` does not intercept ordinary Wasm loads/stores.
Demand faults must occur at replayable boundaries: retry a bounded pure quantum
with buffered writes/effect intentions, or resume a proven continuation. Never
deliver external effects before discovering that the quantum must be rerun.

Define incremental snapshot compatibility separately from Linux ABI compatibility.
A direct Wasm kernel is a new canonical machine profile, not a jet that can claim
equivalence to the RISC-V interpreter's snapshots. Fork activation must separate
entropy, effect generations and outstanding host bindings. Restoring memory does
not clone an external socket or rewind an already delivered request.

## Incremental migration and compatibility

### Stage the integration at process boundaries

Keep the current ISA Linux guest available for packages that have not been ported.
Run direct Wasm commands beside it, using explicit versioned job APIs over the
same VFS and logged effect boundary. This permits useful adoption package by
package without waiting for a source rebuild of the entire distribution.

Do not silently substitute a bounded command where a caller expects arbitrary
Linux process behavior. Initially use an explicit launcher. Later add shell/exec
dispatch with declared argv, environment, cwd, exit-status and stream semantics.
The launcher must specify whether input is a snapshot or a live pipe.

Transparent mixed processes are a separate milestone. `binfmt_misc` can recognize
an executable and choose an interpreter, but cannot itself implement ABI
translation, shared descriptors, signals, process identity, dynamic libraries or
shared memory. See the [Linux binfmt documentation](https://docs.kernel.org/admin-guide/binfmt-misc.html).

Two viable long-term arrangements are a compatibility VM/service connected by
explicit IPC, or native-ISA user-mode emulation inside the new kernel process model.
The latter avoids running two kernels but requires a substantial syscall, pointer,
signal and structure-layout bridge. Choose only after the direct kernel process
model is fixed. Keep execution profiles visible in package metadata and snapshots.

### Rebuild order and package audit

The monorepo should hold source locks, recipes, patch queues, sysroots, ABI tests
and integration fixtures. Large source archives and generated images belong in
verified build caches/CAS, with hashes and licenses tracked. Do not copy entire
upstream source histories into the repository merely to call it a monorepo.

| Package class | Required work | Acceptance evidence |
| --- | --- | --- |
| Pure C/C++ libraries and stream tools | Cross toolchain, libc subset, replace assembly/intrinsics, deterministic locale/time inputs | Real source build and output differential tests |
| Filesystem tools, SQLite, jq | Correct path/stat/seek/locking semantics, directory behavior, dependency closure | Real file workloads, transactions, error paths and restart checks |
| Shell and BusyBox | exec/spawn/wait, pipes, signals, jobs, terminal behavior, builtins | Pipelines, script execution, cancellation, exit and PTY tests |
| Git/curl/network clients | Dependencies, subprocess helpers, TLS/entropy, streaming network adapter | Recorded network responses, replay without a live endpoint, retry/dedup tests |
| Python and extension modules | Runtime port, C API build target, imports, process/thread feature matrix | Interpreter plus selected real modules; separate unsupported features |
| Daemons and language servers | Persistent continuation, poll/readiness, sockets, supervised restart | Long runs, disconnected executor recovery and output equivalence |
| JITs and architecture-specific code | Wasm backend or interpreter fallback, generated-code policy, callback ABI | Representative application performance and correctness |
| Kernel-facing administration | Device, namespace, ioctl, cgroup and privilege policy | Explicit supported operations; no success stubs for missing semantics |

Cross-build every native dependency. ARM/RISC-V shared objects cannot be linked
into a Wasm executable. Distinguish build-host generators from target tools;
configure tests that execute generated programs need a target runner or recorded
cross answers. Pin source archives, checksums, patch order, compiler, sysroot,
feature flags and generated metadata. Run tests on the actual target profile.

Bootstrap libc/compiler runtime before shells and build utilities, then rebuild
the chosen dependency closure. Keep unsupported packages visible in a machine
readable matrix instead of presenting a successful package manager invocation as
proof of compatibility. A distribution image requires the package manager,
repository architecture metadata, dependency resolution, installation scripts and
service startup conventions to work as well as the binaries.

## Work tracking and completion gates

### Execution order: hardest and least defined first

The active queue below is ordered by architectural uncertainty and difficulty,
not by the easiest way to accumulate completed items. Work on a lower item starts
when its prerequisites are resolved, or when it is a discriminating experiment
needed to resolve a higher item. The two leading runtime/ABI experiments may run
in parallel. Routine package ports, convenience APIs and UI work wait behind the
unresolved architecture gates.

A decision is complete only when a pinned, reproducible experiment and its
acceptance tests support it. Writing a preferred design, booting a demo, or showing
one successful checkpoint does not close the corresponding implementation gate.
Failed experiments remain useful evidence, with the unsupported assumptions
recorded explicitly. Checked items below describe observed implemented behavior.

| Priority | Work | Difficulty | Main uncertainty | Completion evidence |
| --- | --- | --- | --- | --- |
| P1 | Portable suspension and the Fuel/continuation contract | Very high | Hidden Wasm execution state and deterministic resumption inside ordinary code | Automatic yields in tight loops and nested calls, restored on fresh instances with complete state and correct host effects |
| P2 | Direct Linux kernel/userspace architecture and ABI | Very high | Which real kernel/libc/loader/runtime combination fits P1 and Chronolog's effect boundary | Pinned source builds, executed ABI probes, a selected memory/syscall model, and a reproducible direct-Wasm kernel plus real userspace boot |
| P3 | Shared observations, process concurrency and irreversible effects | Very high | Exactly which choices must be admitted, and how forks/cancellation invalidate work | Executable protocol/model tests covering stale input cuts, competing adopters, late facts, fork generations and delivery recovery |
| P4 | Memory snapshots, dirty tracking and demand faults | High | Capturing direct Wasm stores and retrying/resuming without duplicated effects | Complete-state restore first, then changed-page equivalence and deterministic fault recovery with measured costs |
| P5 | Verified continuation chains, finite-prefix views and autonomous supervision | High | Safe ancestry reuse, durable work discovery and fairness without artificial tick facts | Cold restart, bounded prefix evaluation, no-client progress, wait/wake and duplicate-executor tests over the selected P1/P2 contracts |
| P6 | Mixed-process compatibility for unported applications | High | Descriptor, process, signal, pointer and IPC semantics across ABIs | A chosen bridge with real mixed pipelines, cancellation, exit and restart conformance |
| P7 | Distribution dependency closure and substantial package ports | High, broad | Target feature coverage after the ABI is fixed | Source-built dependencies, package manager/install scripts, selected daemons and reproducible image conformance |
| P8 | Remaining application policy, optimizations and release gates | Bounded after the earlier decisions | Workload-dependent priorities and deployment scope | Confidential-input tests, representative benchmarks, feature matrix and clean release reproduction |

### P1 — portable suspension and continuation/Fuel contract — active

- [ ] Select and pin the transformation/runtime approach using executable evidence.
- [ ] Yield automatically inside a CPU-bound loop with no application yield calls,
  nested calls, recursion and supported indirect calls.
- [ ] Serialize all executable state: live frames/locals/operand state, memory and
  size, mutable globals, tables, segment/drop state, runtime metadata and host state.
- [ ] Reject unsupported Wasm features before execution; do not silently omit state.
- [ ] Restore in a fresh instance/host without retaining a Promise, JavaScript
  closure, original Wasm instance or native handle.
- [ ] Separate soft quantum yielding from hard fuel/stack/memory failure; pin safe
  points, overshoot, transform overhead and host-call accounting.
- [ ] Demonstrate split/restored equivalence across quantum sizes for fixed input
  observations, including yields around I/O and entropy without duplicated work.
- [ ] Prove failure atomicity with adversarial and generated implementation tests.

### P2 — direct Linux kernel and process ABI — active

- [ ] Pin candidate kernel/libc/runtime sources and run the smallest experiments
  that distinguish their compiler, loader, syscall and suspension assumptions.
- [ ] Select the kernel/userspace memory, syscall, executable, pointer-width,
  TLS, function-pointer, signal and continuation ABIs using those results.
- [ ] Define how the selected kernel/runtime crosses Chronolog's immutable input
  and effect boundaries without host scheduling becoming an implicit input.
- [ ] Build and boot the chosen Linux kernel and an actual Wasm BusyBox shell
  through Chronolog, with no ARM/RISC-V interpreter in that execution path.
- [ ] Establish fork/exec/wait or documented alternatives, descriptors, pipes,
  poll, signals, mmap/TLS and dynamic linking to the selected compatibility target.
- [ ] Demonstrate preemption and restore in both CPU-bound kernel and user code.

### P3 — concurrency, observations, forks and effect authority

- [ ] Specify input-cut selection and observation boundaries, including logical
  process time, admitted timer/readiness observations and late earlier facts.
- [ ] Decide whether a pinned process reducer/verifier enforces receipt validity
  at log adoption, beyond the existing job wrapper's independent verification.
- [ ] Fence adoption and release by process, branch, incarnation and predecessor;
  test competing workers, retries, cancellation and old-generation results.
- [ ] Define shared files, IPC, thread/interleaving and effect-order semantics;
  record any scheduling choice that is not derived from the pinned input cut.
- [ ] Validate external-delivery recovery and fork activation without cloning
  sockets, credentials or already-performed effects through a memory snapshot.

### P4 — paging and snapshots

- [ ] Establish complete-state snapshots before optimizing them.
- [ ] Add direct-store dirty tracking or engine support; verify against full scans.
- [ ] Make demand faults retryable/resumable at the selected safe boundaries.
- [ ] Bound snapshot/serialization/CAS work as well as guest instructions.
- [ ] Measure changed pages, hashing, bytes per quantum and restoration cost.

### P5 — derived progress, finite views and autonomous supervision

- [ ] Integrate the selected continuation format with the existing standard
  derivation evaluator and independently verify predecessor ancestry.
- [ ] Expose finite-prefix evaluation with bounded traversal and verified memo reuse.
- [ ] Discover admitted runnable work after startup and drive it without requiring
  a new client request, fact or ephemeral message for each quantum.
- [ ] Define and test runnable/waiting/terminal states, input consumption, wake
  admission, logical queue policy and bounded fairness under admitted load.
- [ ] Recover after worker loss and distinguish retained authority from cache hints.
- [ ] Use an explicit-state service ABI only where it supports the selected
  architecture; completing that easier path does not close the P1 arbitrary-code gate.

### P6 — incremental mixed applications

- [ ] Add an explicit launcher between existing Linux guests and direct Wasm jobs.
- [ ] Choose the full process/IPC bridge for unported binaries after P2.
- [ ] Test shared descriptors/streams, process identity, signal delivery,
  cancellation, exit status and restart behavior across that bridge.

### P7 — distribution rebuild

- [ ] Inventory the exact target image and its complete source dependency graph.
- [ ] Cross-build libc, loader, compiler runtime, package tooling and application
  dependencies, distinguishing host build generators from target programs.
- [ ] Port interactive/daemon features of the guest exec service and selected apps.
- [ ] Produce a reproducible image with a real package manager, installation
  scripts and service lifecycle; publish unsupported features per package.

### P8 — remaining policy, efficiency and release readiness

- [ ] Enable confidential inputs with scoped/private CAS and salted descriptors.
- [ ] Add further real packages after their ABI/feature audits.
- [ ] Compare instrumented direct Wasm with the canonical emulator and native jet
  on representative CPU, filesystem, syscall and long-running workloads.
- [ ] Measure verification cost, recovery latency, fairness, CAS misses and replay
  windows; optimize only against a demonstrated bottleneck.
- [ ] Gate cross-engine determinism, missing history, large dependency graphs,
  clean rebuilds, full-state forks and interrupted effect delivery.
- [ ] Publish the supported-feature matrix and reproducible benchmark environment.

### Completed foundation — original M0/M1

- [x] Keep OS components and build recipes in this monorepo.
- [x] Build a genuine reproducible C/wasi-libc application with provenance.
- [x] Capture immutable public VFS inputs and bind the complete invocation.
- [x] Run standard deterministic `wasi-proc-v1` derivations with resource limits.
- [x] Independently replay receipts and reject substituted/forged results.
- [x] Atomically publish guarded outputs and a retained receipt, with safe retries.
- [x] Integrate explicit accepted-publication effect release with host policy.
- [x] Cover races, bounded hydration, cold peers and GC during adoption/release.
- [x] Add an executable demo and a dedicated no-VM CI lane.
- [x] Open the reusable upstream derivation/profile work in
  [chronolog PR #32](https://github.com/werg/chronolog/pull/32).
- [x] Consume nine clean upstream packages with checked matching provenance.
- [x] Verify profile isolation, invocation binding, complete result graphs and replay.

The linked PRs remain open for review. Their merge state is distinct from the
implementation and verification checklist above.

## Validation and release strategy

The initial lane has no dependency on a Linux image or emulator build. Run
`npm run check:wasm-apps`, `npm run test:wasm-jobs`, and
`npm run demo:wasm-job`. Rebuild with the pinned SDK to verify the committed module.
The integration suite uses real Chronolog sessions and independently reopened
stores; mocks do not establish atomicity, publication or CAS replay behavior.

Run the upstream package's required lint, types, unit/property verification,
build, documentation and determinism gates for core changes. Record unavailable
engine/tool prerequisites and failures honestly. Existing VM/desktop tests remain
separate gates for existing behavior; lacking their artifacts is not proof that
they passed. Changes that alter an execution profile need a semantic version and
migration decision rather than silently accepting old computation identities.

Open linked PRs for the OS and reusable upstream changes. Keep this checklist and
the PR descriptions synchronized with observed completion. Do not declare the
distribution port complete until the kernel, libc, loader, package closure and
long-lived process conformance gates have actually run.

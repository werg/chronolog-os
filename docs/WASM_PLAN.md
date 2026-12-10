# Direct Wasm Linux and userspace on Chronolog

## Decision and scope

Keep the OS in this monorepo. Build an incremental path from the existing RISC-V
and ARM Linux machines to a system whose kernel **and** application code execute
as WebAssembly, without an ARM/RISC-V interpreter in that path. Keep reusable
execution, derivation, view and effect primitives in upstream
[`werg/chronolog`](https://github.com/werg/chronolog).

The original implementation is a complete, bounded command transaction: capture a
filesystem view, execute a real C program compiled to Wasm, independently verify
the computation, then atomically adopt selected outputs. This is useful before a
direct Wasm kernel is ready. It is not a claim that the existing Linux image, a
shell, arbitrary daemons, or the whole Alpine distribution have been ported.

The intended endpoint preserves the Linux application interface where practical.
It also uses Chronolog's native model for deterministic computation, immutable
inputs, derived state and external effects. Browser workers, a Node service, and
native hosts should execute the same pinned semantics. A faster native
implementation is an optimization only after equivalence has been demonstrated.

### The OS is a native reducer

The shared OS follows the reducer contract now established on both repositories'
main branches. `vm/<name>` is a durable machine reducer; a signed invocation
calls `chronolog:derive` and the same fact's `vfs.applyFrom` part applies its
writes. The native reducer is the application, not an external controller that
copies a host-produced machine image into state.

The [direct-Wasm command reducer](NATIVE_REDUCERS.md) brings the existing
`wasi-proc-v2` execution profile onto this same path. It reads ordered input
files, calls a pinned descriptor, and stages its selected outputs for the same
atomic fact. Chronolog's derivation table, claim policy and verification barriers
remain authoritative. The original captured-job API remains useful for explicit
immutable jobs; it is not the target architecture for a shared OS.

The [experimental Linux reducer](WASM_LINUX_REDUCER.md) now executes the real
context-tracking kernel through that same derivation service. A signed command
authorizes a finite prefix. A new executor can reconstruct each predecessor from
the content store, and an independent verifier checks the sequence from boot.
This pinned fixture has no live external inputs. General input/time cuts and
production qualification of received state are still needed.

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
7. Preserve the signed invocation across reordered inputs. A claim for old inputs
   is recomputed against the ordered drive. All observations after a command's
   own writes must still identify the original dependencies that reproduce them.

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
See upstream [effects](https://github.com/werg/chronolog/blob/b8781dde7df4528d8dce7340f99a27bedbac1fc4/packages/peer-session/src/effect-delivery.ts)
and [derivation verification](https://github.com/werg/chronolog/blob/b8781dde7df4528d8dce7340f99a27bedbac1fc4/docs/DERIVATIONS.md).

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

Queries request a finite machine frontier, such as machine step 120, and project
the desired process. A process-quantum target also needs a transition bound and
a pending result: a waiting process might never reach the requested quantum. A reactive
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

Execution uses the standard `wasi-proc-v2` derivation adapter and its canonical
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

The explicit immutable-job wrapper verifies computation before signing adoption. The standard VFS reducer
enforces authorization, guards and atomic writes; it does not intrinsically verify
Wasm receipts. Another authorized VFS writer can bypass this wrapper. Consumers
and effect adapters must independently verify a receipt before treating it as
computation evidence. The newer [pinned command reducer](NATIVE_REDUCERS.md) now
requests the computation during the fold and places its output in the same fact;
its claims still pass the existing independent-verification barrier before release.

### Upstream integration

[Upstream PR #32](https://github.com/werg/chronolog/pull/32), now merged, implements the process runner as a standard derivation
profile, with a profile-scoped runner registry shared by direct evaluation and
application sessions. A legacy `wasi-cas-v1` wildcard cannot handle another
profile. The adapter binds invocation-affecting inputs, returns a structured CAS
result, and uses the existing verification and memoization contracts.

That work also validates executable identity before jet selection/canonical
fallback, including caller-buffer mutation across asynchronous dispatch, and
preserves ordinary filenames in the runner's returned map. These are reusable
core changes. The OS consumes them through the repository's existing
vendored-package pin mechanism.

[Upstream PR #33](https://github.com/werg/chronolog/pull/33) adds the pinned WASI
descriptor to the existing reducer derivation table, carries its runtime identity
in signed execution claims, and supports same-fact attestation through durable
application submission. The OS command reducer consumes a clean package build of
that published commit; `vendor/chronolog/PIN.json` records its exact provenance.

Views expose verified finite computation prefixes and presentation. Autonomous
execution belongs to a separate supervisor; neither a live-view callback nor a
signed claim becomes a new source of authority. The linked upstream PR documents
the changed contracts and tests their profile isolation and replay behavior.

## The direct Linux target

### Candidate ports and selection gate

The [pinned candidate experiment](WASM_KERNEL_SPIKE.md) selects **Tom Stokes's
Linux/musl port for the next integration gate**, after inspecting both that port
and Joel Severin's implementation. Tom's separate kernel/user memories, native
Linux syscall ABI, static libc, and existing package recipes provide the more
useful starting point for this OS. Its worker execution model still needs a
substantial continuation and deterministic-scheduling adaptation.

The selected kernel, static musl, and C programs now build from pinned source
with the verified LLVM 19 toolchain distributed in WASI SDK 25. The source-built
kernel boots a freestanding syscall/clone probe and an ordinary musl-linked
program that uses `posix_spawn` to run the existing filter's C source unchanged.
The native programs link Linux musl and `linux.*` imports. A normalized local
kernel rebuild reproduced the same bytes. This tested subset required no kernel
or compiler patch; the build recipe handles one out-of-tree helper-path issue.
The [recorded evidence](../experiments/linux-wasm/observed-result.json) binds
source, tool, recipe, configuration, module and artifact identities. A fresh
Ubuntu CI runner reproduced the exact audited kernel bytes, booted both native
application profiles, and passed the bootstrap/wait/task-handoff probes in
[run 48291903138](https://github.com/werg/chronolog-os/actions/runs/48291903138).
Pinning the complete base build environment and the complete distribution remain
open gates.

A separate actual-kernel bootstrap experiment restores complete memory,
globals, control state, and completed host results into fresh instances and
matches the literal original module. It stops before starting the first worker.
The next experiment runs the real initial kernel task into `__switch_to`,
replaces atomic waits with explicit suspension, and restores its live stack.
A matching notification resumes the task, which correctly rechecks ownership
and reblocks; retained-instance and fresh-restored state agree. A further probe
then executes four real task dispatches in Linux's selected order, including a
kernel notification that wakes an already parked task. Restoring one shared
memory and all four started private contexts reproduces every transition.
The next gate now boots the pinned raw C `/init` under one executor and suspends
its real `wait4` through kernel → user → kernel reentry. Fresh kernel/user
instances, memories, globals, control stacks and resumable host frames reproduce
the retained-instance result after child exit. Clone and wait return once;
omitting the saved syscall frame fails. The
[userspace observation record](../experiments/linux-wasm/user-continuation-observed-result.json)
also verifies Linux VFS operations and private parent/child memory.

The automatic experiment below now suspends the selected real kernel/user code.
The [debug kernel and signal gate](WASM_SIGNALS.md) and
[private exec gate](WASM_EXEC.md) cover specific user interruptions and image
replacement. General ABI and production resource qualification remain open.
The port's original atomic
waits retain worker stacks. `cpus: 1`
does not remove those stacks, shared kernel state, clocks, or asynchronous
device activity.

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

The selected first ABI is static wasm32 Linux/musl with separate process
memories, `linux.syscall`, explicit TLS/signal imports, and callback-based clone
plus `posix_spawn`. It is distinct from the existing WASI lane. General `fork`,
dynamic linking, mapped files, and arbitrary threaded programs remain separate
compatibility gates; the selected port's existing package patches often use
spawn or read-backed alternatives. Reuse those patches after the runtime gate,
and publish each package's actual feature coverage.

For the first deterministic Linux runtime, use **one canonical machine state
chain**, including shared kernel memory, every task's private control state,
user-memory identities, scheduler state, and pending devices. Per-process
logical quantum counters live inside that machine. Separate per-process
derivations cannot independently mutate a shared runqueue or VFS root. Later
parallel user computation must make shared observations and adoption dependencies
explicit. This changes neither the per-process logical metronome nor the rule
that derivable progress needs no new tick fact.

The [pinned host-state audit](WASM_HOST_STATE.md) identifies concrete changes
before full userland suspension. Signal-handler cleanup and exec postludes must
distinguish a soft unwind from a real return. Pending module bytes, code/image
generations, memory aliases, and device queue cursors need explicit state.
Under one executor, clone-copy acknowledgments and remote-worker memory requests
can become bounded direct operations over stable memory identities; preserve
their semantic guarantees without reproducing the old worker transport. Resource
limits are fixed by the profile, never silently reduced after host allocation
failures. The audit includes a known exec-from-signal shadow-stack retirement
problem and the regression cases needed for the replacement.

### Continuation and optional fuel work

An arbitrary Wasm application cannot be checkpointed by copying linear memory
alone: execution also depends on live frames, locals, operand state, globals,
tables, TLS and runtime/kernel metadata. JSPI's suspension of a call for an
asynchronous host result is not a portable serialized continuation format.
See the [JSPI proposal](https://github.com/WebAssembly/js-promise-integration/blob/main/proposals/js-promise-integration/Overview.md).

Investigate ordinary-code suspension first. The isolated upstream
[continuation experiments](https://github.com/werg/chronolog/blob/codex/wasi-process-derivations/docs/WASM_CONTINUATIONS.md)
use pinned Binaryen Asyncify with private secondary stack memory. The automatic
subset probe inserts safe points into ordinary loops/calls; the independent
cross-module probe preserves a reentrant kernel-to-user-to-kernel chain and
completed host operations across fresh instances. The original numeric subset
deliberately rejects shared-memory/import, mutable-table and passive-segment
state; a separate internal native compiler now handles the audited Linux fixture.
It reuses the canonical bytecode meter, lowers waits/notifications explicitly,
and supports the kernel's deterministic integer SIMD. Its start-only constructor
proof retains hard fuel/depth charges while omitting impossible soft polls.

The [automatic native gate](../experiments/linux-wasm/README.md#restore-automatic-fuel-stops-in-kernel-and-user-code)
now combines those mechanisms on the source-built kernel and real C `/init`.
One reference run consumes 141,785,826 semantic fuel units across 1,330 Linux
task dispatches. Fixed and varied pause budgets produce 243 and 182 automatic
stops while preserving guest memory/globals, syscall and clock observations,
host frames and cumulative work. Targeted fresh-instance restores cover ordinary
user execution, kernel → user → kernel reentry, and a switch where the outgoing
invocation is still active after another task acquires CPU ownership. For an
identical continuation schedule the complete snapshots match; across different
pause schedules, comparison excludes private Asyncify residue and machine-pause
counters, and compares the full guest projection.

The experiment shares one hard fuel ledger across all modules/tasks and semantic
host operations, with a separate per-task depth ledger. Original construction
spends the remaining transition budget; reconstruction uses bounded normalization
credit and restores the semantic counters. Per-task user instruction totals,
64-unit slice counts and remainders survive machine checkpoints. Those counters
are diagnostic accounting: this fixture does not inject guest preemption.
The exact shared-memory, user-memory and control capacities are fixed before
allocation. Hard failure poisons the attempt and exposes no serializable
successor. Fuel counts normalized guest bytecode before Asyncify plus declared
semantic host costs; transformation, unwind/rewind, reconstruction, hashing and
serialization still need complete production cost qualification.

These are source-pinned experiments with internally produced snapshots, not an
accepted Linux derivation profile or received-input admission API. General
logical preemption across signal/exec boundaries and full engine qualification
remain hard gates. Explicit-state services may use a simpler entry model later,
but do not substitute for this ordinary-code requirement.

Keep hard fuel exhaustion atomic. Add a separate quantum allowance with successful
`yielded`, `waiting` and `exited` results. A yield commits a complete next state,
not a partially executed syscall. Specify safe-point overshoot, host-call charging,
stack bounds and cost-model version. Test split/restored pure execution against
uninterrupted execution for a fixed input sequence. If changing quantum sizes
changes scheduling or input-observation boundaries, specify and test those
semantics explicitly rather than assuming equivalent behavior. See the scheduler
document for the full proposed contract. Distinguish a lifetime budget from an
explicit renewable per-transition policy: an indefinitely runnable chain needs
bounded individual transitions without a finite lifetime allowance accidentally
terminating it. Any such policy is part of the original execution authorization
and checkpoint binding; it must not silently replenish the existing hard budget
or require a client to authorize every derived successor.

The machine's pause budget and a guest process's scheduling slice are distinct.
The process slice and pending preemption request survive executor checkpoints;
the hard transition cap covers all instances and host work together. A pause
during Linux's ownership-transfer sequence resumes the saved active invocation
before dispatching its recipient. An injected `sched_yield` can test the path,
but its syscall/accounting behavior is not transparent timer preemption; the
production architecture needs a defined user entry, including from signal handlers.

The upstream [shared work meter](https://github.com/werg/chronolog/blob/codex/wasi-process-derivations/docs/WASM_SHARED_WORK.md)
now implements that accounting separation for multi-instance experiments. It
consumes the existing bytecode charges, persists each task's spent slice and
pending request, and requires an explicit acknowledgment after guest scheduling
entry returns. Restoration and snapshot preparation spend the hard cap without
spending the soft allowance, preventing a large image from forcing repeated
zero-work pauses. Generated tests and a bounded TLA+ model check conservation
and reject refilling the cap per instance or the slice per checkpoint.

The [native quantum adapter](WASM_NATIVE_QUANTA.md) binds this helper, the exact
kernel/user programs, the architecture's user-entry layout and the overhead
schedule. A scheduling frame binds task, image, kernel exec generation, event
number and user-work position. It resumes the recorded inner kernel operation
before resolving its saved automatic or atomic-wait leaf. Image-work costs are
declared logical charges, not proof of bounded adversarial decoding or host RAM.
For the same predecessor and allowance, complete retained/cold successors must
match. Different allowance schedules compare the guest result and scheduling
state; checkpoint counts, restoration overhead and full roots can differ. The
production profile must select canonical frontiers and input-admission cuts
independently of incidental host evaluation chunks.

The [preemption qualification plan](WASM_PREEMPTION.md) specifies that entry against the
selected kernel source. It must distinguish ordinary user interruption from
saved syscall state, preserve IRQ/RCU and image-generation lifetimes, and make
poll-triggered kernel reentry resumable. Its finite-prefix test requires a child
to progress after the parent has already entered a call-free infinite loop;
child execution during the earlier clone syscall is insufficient evidence.
Disabling guest interrupt dispatch while retaining automatic machine suspension
must fail the same predicate. A debug configuration with effective user context
tracking is part of qualification, because the current configuration can mask
incorrect user/kernel transitions. A separately pinned
[kernel entry patch now builds](../experiments/linux-wasm/preemption-kernel-observed-result.json)
and exports `interrupt_user`, with source/tree/tool provenance and reviewed entry
ordering. That original build has user context tracking disabled; the later
debug profiles use separate source and artifact identities.

The [shared-memory CPU-loop runtime gate](../experiments/linux-wasm/preemption-observed-result.json)
now passes against that exact reviewed kernel. A callback-cloned child spins
13,332 times while the parent has not yet run; two real user-interrupt frames
allow the Linux-selected tasks to complete their handshake, exit/wait status 7
and machine poweroff. Each frame returns and acknowledges its slice once.
Seven selected cold transitions reproduce exact complete successors. Two soft
allowance schedules produce 147 and 125 pauses with identical guest memories,
original globals, depth, task identity, host observations and task-slice state.
Disabling the entry leaves the handshake stalled after 529,298 user units,
exceeding the successful reference's 200,114 user units. A separately bound
63,167,642-unit hard cap supports boot and the accepted spinner prefix, then
rejects an oversized quantum without a successor; its predecessor still resumes.

The subsequent [private-process gate](WASM_PRIVATE_PREEMPTION.md) closes the
endless-parent finite-prefix case. The parent starts its call-free loop while the
private child is incomplete; the child exits through Linux with status 7; the
parent continues afterward. All 11 identity-bound semantic user-work cuts agree
across schedules with 11, 114 and 117 machine pauses. Seven cold successors match
complete retained state. The disabled-interruption control receives more user
work but completes the child before the parent starts, correctly failing this
ordered progress predicate. Changed frames/images/events and a genuine hard-cap
failure publish no successor.

The [tracked-entry and reentry gates](WASM_NATIVE_REENTRY.md) now pass against
two separately built kernels. Effective forced USER tracking, IRQ and RCU
assertions run through real timer delivery and two nested handlers. In one
program both handlers return; in another, Linux installs a different executable
from the inner handler and retires the old user, syscall, signal and interruption
frames. Five signal and seven exec cold successors agree byte for byte, including
the period with both images installed. All 11 signal and 35 exec guest cuts
agree across three machine checkpoint schedules. Adjacent work targets crossed
by a single paid poll share that same checkpoint.

General signal delivery, arbitrary executables and thread/TLS stacks remain open.
The fixture clock advances on kernel reads; the production work/time/input-cut
relationship is still P3. P1/P2 remain active.
The [runtime contract](WASM_NATIVE_QUANTA.md) records the shared-ledger,
complete-frame, cost and authority boundaries in detail.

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
Run direct Wasm commands beside it as pinned reducers over the same VFS and
logged effect boundary. Explicit immutable-job APIs remain available when a
detached result is intended. This permits useful adoption package by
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
| P1 | Portable suspension and the Fuel/continuation contract | Very high | General entry, signal/exec lifetimes and received-state admission after the private preemption fixture | Automatic yields, fresh-instance restoration, transparent logical preemption and complete state/host-effect accounting |
| P2 | Direct Linux kernel/userspace architecture and ABI | Very high | Which real kernel/libc/loader/runtime combination fits P1 and Chronolog's effect boundary | Pinned source builds, executed ABI probes, a selected memory/syscall model, and a reproducible direct-Wasm kernel plus real userspace boot |
| P3 | Shared observations, process concurrency and irreversible effects | Very high | Exactly which choices must be admitted, and how forks/cancellation invalidate work | Executable protocol/model tests covering stale input cuts, competing adopters, late facts, fork generations and delivery recovery |
| P4 | Memory snapshots, dirty tracking and demand faults | High | Capturing direct Wasm stores and retrying/resuming without duplicated effects | Complete-state restore first, then changed-page equivalence and deterministic fault recovery with measured costs |
| P5 | Verified continuation chains, finite-prefix views and autonomous supervision | High | Safe ancestry reuse, durable work discovery and fairness without artificial tick facts | Cold restart, bounded prefix evaluation, no-client progress, wait/wake and duplicate-executor tests over the selected P1/P2 contracts |
| P6 | Mixed-process compatibility for unported applications | High | Descriptor, process, signal, pointer and IPC semantics across ABIs | A chosen bridge with real mixed pipelines, cancellation, exit and restart conformance |
| P7 | Distribution dependency closure and substantial package ports | High, broad | Target feature coverage after the ABI is fixed | Source-built dependencies, package manager/install scripts, selected daemons and reproducible image conformance |
| P8 | Remaining application policy, optimizations and release gates | Bounded after the earlier decisions | Workload-dependent priorities and deployment scope | Confidential-input tests, representative benchmarks, feature matrix and clean release reproduction |

The [signed checkpoint gate](WASM_NATIVE_REENTRY_REDUCER.md) connects
P1, P3 and P5. The shared-image regression follows two replacements, a
nested exit and the last owner's termination in one signed prefix. The Linux
source lanes separately require two retained and replayed successors per
fixture. The highest-uncertainty work comes first.

1. Repeat replacement and nested exit in the **source-built kernel** with
   a shared address space and independent task stacks. Compare all image
   lifetimes, return paths and charges against a retained executor. Then
   broaden loader, signal and segment support.
2. Admit a live observation or wake at an exact work cut. Exercise reordered
   inputs, cancellation, forks and receipt recovery with a real external
   device contract. The current receipt covers prefix completion only.
3. Track direct guest stores and prove equivalence to the full page scan.
   Measure end-to-end capture and restore costs and retry missing pages
   without exposing partial output.
4. Discover runnable chains after process loss. Exercise waiting tasks,
   duplicate workers and durable wakeups before expanding userspace.

### P1 — portable suspension and continuation/Fuel contract — active

Remaining work stays ahead of completed experiments, in descending uncertainty:

- [ ] Extend transparent logical preemption beyond the fixed shared-memory,
  private-process, nested-handler and distinct-executable fixtures. Qualify
  general signal actions, Linux exits during callbacks and arbitrary task stacks while
  preserving non-syscall register origin and return-to-user semantics.
- [ ] Extend repeated replacement and shared-memory exit to source-built Linux
  and general loaders under the same resource policies.
- [x] Run a [shared-image Asyncify fixture](../tests/native-lifetimes.test.mjs)
  with two nested replacements and exit during a third compilation. Verify
  eight cold successors and the uninterrupted guest projection. Preserve
  a clone's shared memory until its final owner exits.
- [x] Apply [bounded snapshot admission](WASM_NATIVE_ADMISSION.md) and
  [complete paged restoration](WASM_NATIVE_CHECKPOINT_PAGES.md) to the two
  locked signal/exec fixtures before allocating received guest resources.
  This establishes local shape and consistency, not predecessor authority.
- [x] Force USER context tracking and RCU diagnostics in the source-built
  [Linux signal probe](WASM_SIGNALS.md). Reenter user code through nested
  handlers, restore the masks on return and preserve callback work across
  nested timer interrupts, with four byte-exact cold successor comparisons.
- [x] In a [private child](WASM_EXEC.md), replace the active image via Linux
  execve, retiring both old frames without resetting work. Resume before and
  after installation and verify arguments, file offsets, CLOEXEC and wait status.
- [x] Independently inventory the prepared binaries and admit the pinned
  fixture checkpoints before guest allocation. Check capacity, live aliases,
  active calls, ownership, wait tokens, pending results and work history.
  The state check alone cannot establish that a predecessor is reachable.
- [ ] Complete the selected kernel/user state inventory: live frames/operands,
  all memories/globals, tables, segment/drop state, runtime metadata, pending
  compilation/exec/signal state, and host resources. Reject any unsupported state.
- [ ] Establish failure atomicity and exactly-once buffered host transitions for
  the real ABI, including traps during unwind, restore, imports, and memory work.
- [ ] Qualify the pinned transform, decoder and execution profile for received
  inputs; compiler-produced manifests and internally generated snapshots are
  trusted inputs to the current experiments, not untrusted admission APIs.
- [ ] Bound transformation, unwind/rewind, host work, serialization and CAS costs
  alongside guest debits; test the complete profile across supported engines.
- [x] Pin an executable candidate: Binaryen 123 Asyncify with private secondary
  control-stack memory; keep it isolated from production derivation profiles.
- [x] Automatically suspend ordinary numeric Wasm inside tight loops, nested and
  supported indirect calls; restore full state in fresh instances. Independent
  tests cover live operands, memory growth, active data and exact numeric bits.
- [x] Distinguish successful soft yielding from hard fuel/stack/depth failure.
  Test both non-refillable lifetime fuel and an explicit per-transition policy
  with cumulative work/counter bounds; reject policy changes on resume.
- [x] Preserve a fixed reentrant kernel/user/kernel fixture's completed host
  operations and entropy across restoration; detect deliberately omitted host state.
- [x] Restore the actual source-built Linux **bootstrap** under four schedules,
  matching original bytes' behavior, before any task worker starts. The pinned
  constructor's segment normalization is audited; generic segment support is open.
- [x] Suspend the real initial kernel task in `__switch_to`, preserve its live
  wait stack across fresh instances, and consume an explicit notification with
  correct reblocking. This gate does not yet execute the selected child task.
- [x] Extend that result to four real Linux task dispatches and a kernel-issued
  wake of a parked task, with all started instances restored over one shared
  memory. Reject dispatch without CPU ownership or the required notification.
- [x] Restore actual native C userspace suspended in Linux `wait4`, including
  kernel → user → kernel reentry, private-copy callback clone, separate memories
  and explicit resumable host frames. Match the complete fresh-instance result;
  reject a missing frame and premature/repeated syscall-return postludes.
- [x] Combine automatic instruction safe points with actual Linux task/syscall
  suspension, shared kernel memory, explicit atomic wait/wake and real native C
  userspace. Fixed and varied machine pause schedules preserve the guest result.
- [x] Restore automatically suspended user code, same-kernel syscall reentry and
  the outgoing-invocation/incoming-owner handoff window in fresh instances.
  Reject omitted invocation/frame state; preserve retired-instance capacity.
- [x] Share the hard semantic fuel cap across kernel/user contexts, host work,
  original constructors and private clone; preserve per-task user work and slice
  remainders. Reject cap exhaustion without a successor, changed constructor
  policy and missing invocation metadata. The copied-initializer memory
  control belongs to the historical observation; the current run omits it.
- [x] Reproduce the entire automatic observation on a fresh Ubuntu runner,
  including prepared modules and selected fresh-instance snapshot hashes; retain
  [the exact CI revision and evidence](../experiments/linux-wasm/automatic-ci-observed-result.json).
- [x] Build a separately pinned, reviewed kernel user-interrupt entry candidate
  with explicit user/kernel boundaries and source/artifact provenance; reproduce
  the exact artifact from fresh source, SDK extraction and output directories.
- [x] Add reusable shared-work accounting with one hard cap across kernel, user,
  host and image work, persistent task slices and explicit return acknowledgment.
  Verify conservation across instance changes and machine pauses with generated
  traces, a bounded model and the Node/Chromium determinism workload. Production
  cost qualification and accepted Linux derivation integration remain open.
- [x] Run a real Linux `CLONE_VM` parent/child CPU-loop handshake through the
  reviewed `interrupt_user` entry, without application yield calls or tick facts.
  Preserve distinct instance/control state over one shared user-memory identity.
- [x] Restore pending task slices, nested interrupt pauses and an actual parked
  scheduler frame; compare seven complete retained/cold successors and two
  different soft schedules, including original globals and persistent depth.
  Acknowledge each interrupt only on its once-only real return.
- [x] Reject missing interrupt frames, changed host/kernel image generations,
  duplicate events and missing host metadata. The historical kernel memory
  mutation checks are not run by the current gate. A budget-matched dispatch-disabled
  control stalls. Actual aggregate hard-cap exhaustion after valid execution
  publishes no successor, poisons the candidate and preserves a retryable seed.
- [x] Qualify private-memory CPU-only child progress after an endless parent has
  begun its call-free loop, the child's real Linux exit, and subsequent parent
  progress. Bind finite semantic user-work cuts independently of checkpoint
  schedules; compare 11 complete guest cuts and seven exact cold successors.
  Reject the interruption-disabled control by the ordered progress predicate,
  rather than final markers that can pass without interrupting the parent.
- [x] Execute effective forced USER tracking and IRQ/RCU boundary assertions in
  the [pinned debug profiles](WASM_NATIVE_REENTRY.md). Deliver nested SIGALRM and
  SIGUSR1 handlers, issue syscalls and preempt handler CPU work. Match 11 semantic
  cuts and five complete cold successors, then resume the interrupted main loop.
- [x] Preserve both generations through Linux `execve` from a nested signal
  handler. Retire all old frames and the unreferenced private memory together,
  restore root stack/depth, and preserve the same task's work account. Match 35
  semantic cuts and seven complete cold successors, including installation
  and execution of the distinct replacement module.
- [x] Group adjacent targets at their first reaching paid poll, preserve the
  entire group through cold reconstruction and resume without double charging.

### P2 — direct Linux kernel and process ABI — active

- [ ] Replace the selected port's live worker stacks with the P1 state contract;
  eliminate implicit host scheduling/time/device observations from transitions.
- [ ] Finish TLS, function-pointer and continuation semantics for the selected
  static wasm32 Linux ABI beyond the fixed nested callback and exec profiles.
- [ ] Establish fork/exec/wait or documented alternatives, descriptors, pipes,
  poll, signals, mmap/TLS and dynamic linking to the selected compatibility target.
- [ ] Boot the source-built kernel and an actual Wasm BusyBox shell **through
  Chronolog's verified transition path**, then demonstrate preemption/restoration
  in CPU-bound kernel and user code. The external worker-host boot is a prerequisite.
- [ ] Pin the complete base build environment, beyond content-pinned
  compiler/generator downloads and successful second-host reproduction.
- [x] Compare fixed candidate source families and select Tom's separate-memory
  Linux/musl/loader ABI for the next gate; document compatibility tradeoffs.
- [x] Build the selected kernel, static musl and startup objects from pinned
  source with SDK25; record source/configuration/tool/custom-section provenance.
- [x] Boot that kernel with native C syscall/VFS/clone/wait probes and a normal
  musl program using `posix_spawn` to run the existing filter source unchanged.
- [x] Run the pinned raw C `/init` on one executor through real VFS operations,
  child creation/exit and `wait4`, replacing clone-copy worker transport with a
  coherent direct copy. The separate fixed `CLONE_VM` handshake also passes;
  general shared-memory thread stacks remain open.
- [x] Exercise Linux signal registration and timer delivery, callbacks issuing
  nested syscalls, and `execve` of a distinct pinned static application in a
  private child. Verify replacement marker, PID, real exit status 7 and later
  progress by the still-runnable parent.
- [x] Reproduce the exact source-built kernel on a fresh Ubuntu CI host, boot
  both native application profiles, and pass all five continuation gates through
  automatic kernel/user restoration; retain build records and logs.
- [x] Choose one canonical shared-kernel machine chain with per-process logical
  counters; keep native Linux and existing WASI executable identities distinct.

### P3 — concurrency, observations, forks and effect authority

- [ ] Specify input-cut selection and observation boundaries, including logical
  process time, admitted timer/readiness observations and late earlier facts.
- [ ] Apply that same reducer boundary to an accepted resumable native Linux
  descriptor, including legitimate predecessor ancestry and received state.
- [ ] Extend the fixed completion policy to arbitrary process effects and
  branch activation with a durable recipient contract.
- [x] Bind adoption to a log, definition and predecessor. Cancel at the
  current cut, refuse stale writes and recover a lost completion reply
  through the sealed effects program and transactional test sink.
- [ ] Define shared files, IPC, thread/interleaving and effect-order semantics;
  record any scheduling choice that is not derived from the pinned input cut.
- [ ] Validate external-delivery recovery and fork activation without cloning
  sockets, credentials or already-performed effects through a memory snapshot.
- [x] Make bounded direct-Wasm execution part of the pinned reducer's fold,
  through the existing derivation/claim pipeline, with command and VFS output
  adopted in one signed fact. Retain the actual runtime identity on claims.
- [x] Keep drive claim validity sound after local mutations: directory metadata
  changes preserve child dependencies, listings use original inputs, and newly
  observed allocated inodes bind the allocator.
- [x] Submit commands through durable operation identities, retain same-fact
  execution evidence, and return only the exact submission's finalized result.
  Concurrent/reopened retries preserve the original write; atomic VFS refusals
  report their actual settled reason and cannot return another command's output.

### P4 — paging and snapshots

- [x] Put guest memories and control stacks in independent 64 KiB Chronolog
  blob trees. Check alignment across trace growth, a one-page write, exact
  wire reconstruction, root links and bounded part sizes. Count reused pages
  in the real Linux reducer gate. This still scans and hashes the full image.
- [x] [Round-trip complete states](WASM_NATIVE_CHECKPOINT_PAGES.md) for
  nested signal handlers and simultaneously live old/new exec images. Both
  3,072-unit cold successors reuse every image page except five; writing the
  identical successor a second time creates zero new nodes.
- [x] Convert image data in 192 KiB chunks, share verified page reads within
  one restore and check the exact padded size before reading image pages.
  Compare every ordered page against a full scan in the source workflow.
- [ ] Extend complete-state snapshots beyond these fixed profiles.
- [ ] Add direct-store dirty tracking or engine support; verify against full scans.
- [ ] Make demand faults retryable/resumable at the selected safe boundaries.
- [ ] Bound snapshot/serialization/CAS work as well as guest instructions.
- [ ] Measure changed pages, hashing, bytes per quantum and restoration cost.

### P5 — derived progress, finite views and autonomous supervision

- [x] Integrate the selected signal fixture with the standard evaluator and
  `chronolog:derive`. Verify the entire bounded prefix from an independently
  reconstructed boot seed and reject a skipped edge and stale commands.
- [x] Add the [signed reentry reducer](WASM_NATIVE_REENTRY_REDUCER.md) with
  a fast Asyncify test and separate source-built signal and exec checks.
  Each descriptor authorizes one checkpoint and up to eight intervals.
  One signed operation can adopt a bounded prefix through termination.
- [x] Reconstruct missing execution steps from an authorized seed on a
  checkpoint reader under an explicit per-request bound. Concurrent retries
  on one table share the same computation.
- [x] [Upstream finite prefixes](https://github.com/werg/chronolog/pull/33):
  bound traversal to 256 steps, re-execute received tails from a locally
  accepted seed and schedule fair rounds over already discovered chains.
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
- [x] Run standard deterministic `wasi-proc-v2` derivations with resource limits.
- [x] Independently replay receipts and reject substituted/forged results.
- [x] Atomically publish guarded outputs and a retained receipt, with safe retries.
- [x] Integrate explicit accepted-publication effect release with host policy.
- [x] Cover races, bounded hydration, cold peers and GC during adoption/release.
- [x] Add an executable demo and a dedicated no-VM CI lane.
- [x] Open the reusable upstream derivation/profile work in
  [chronolog PR #32](https://github.com/werg/chronolog/pull/32).
- [x] Consume nine clean upstream packages with checked matching provenance.
- [x] Verify profile isolation, invocation binding, complete result graphs and replay.

The original [OS PR #1](https://github.com/werg/chronolog-os/pull/1) and upstream
PR #32 are merged. The native reducer integration is a separate review in
upstream PR #33 and its linked OS companion. Review status is distinct from the
implementation and verification checklist above.

## Validation and release strategy

The direct-Wasm lane has no dependency on a Linux image or emulator build. Run
`npm run check:wasm-apps`, `npm run test:wasm-commands`, and
`npm run demo:wasm-command`; the immutable-job compatibility lane remains
`npm run test:wasm-jobs` and `npm run demo:wasm-job`. Rebuild with the pinned SDK to
verify the committed module.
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

# Deterministic scheduling for long-lived Wasm processes

**Status: architecture gates under investigation after bounded Wasm jobs.** The current application
lane runs a module to completion under deterministic limits. Isolated upstream
experiments now demonstrate portable suspension for a declared Wasm subset and
a fixed reentrant cross-module fixture; the selected native Linux ABI also has
executed boot probes. Neither experiment is an integrated Linux continuation
profile. This document specifies the intended execution model; names and record
shapes below are proposed interfaces. Work is
ordered by difficulty and uncertainty in [WASM_PLAN.md](WASM_PLAN.md): portable
ordinary-code suspension and the kernel/userspace ABI must be resolved before
finishing the easier explicit-state service and supervisor layers.

## Accepted execution model

A process may live indefinitely, while each of its state transitions does a
bounded amount of work. Its metronome consists of **logical units of execution
per process**. A quantum is not a wall-clock interval, a browser animation frame,
or a host timer callback.

The selected Linux candidate shares VFS, runqueues, locks, descriptors, and task
records in kernel memory. Its starting design is therefore **one bounded pure
derivation per machine transition**, advancing a selected task's logical work
inside one canonical machine-state chain. The state includes per-process
quantum counters and portable user/kernel continuations. A quantum need not be
a new log fact. It returns the next state, outputs, and effect intentions in CAS.
When the next inputs and scheduling decision follow from pinned rules and the
existing input cut, another executor can derive the same successor directly.

Facts are needed to authorize operations and introduce information that cannot
be derived: external inputs, input-cut or scheduling choices not fixed by the
profile, shared-state adoption, and effect release under the applicable policy.
Publishing an execution claim is optional provenance; the claim does not replace
independent verification. There is no mandatory fact or ephemeral message for
each quantum, and no mandatory traffic for idle intervals.

For example, successive machine transitions may advance process A's quantum 17,
process B's quantum 4, then process A's quantum 18. Their work allowances and host
execution times need not match. The predecessor machine root orders shared
kernel observations; the local process counters alone do not. Independent pure
user computation may later use parallel chains, but it must name the shared
state it observes and serialize any adopted changes. The
[kernel experiment](WASM_KERNEL_SPIKE.md) explains why independent process roots
would otherwise omit real Linux state dependencies.

No human or application client has to submit a fresh request after every quantum.
An admitted process definition and its verified runnable continuation provide
the durable instruction to keep running. A supervisor extends that derivation
chain and reconstructs its work queue after restart. Reactive views that only
rerun when new facts arrive are insufficient: pure computation can remain
runnable without any new input fact. An active execution host is still necessary
to perform it. When every host is offline, execution pauses; a returning host
can resume without the original client.

A view must request a finite machine frontier, such as machine step 120 for a
named input cut, then project the desired process from that state. Asking for
process P's quantum 120 alone does not bound evaluation: P might remain waiting
while another process runs indefinitely. A process-targeted search also needs
`maxTransitions` and a pending/terminal answer when it cannot reach that frontier.
A view must not evaluate an unbounded process to completion. A local
"latest computed" pointer can help discovery, but is a cache hint rather than
authority for a claimed state. Prefixes derived from the same seed, inputs, and
profile must agree wherever they overlap.

## What exists today

| Existing mechanism | What it establishes | What remains to build |
| --- | --- | --- |
| [Reentry host](WASM_NATIVE_REENTRY.md) and [paged states](WASM_NATIVE_CHECKPOINT_PAGES.md) | Real signal and exec images resume at the same paid user frontiers, including callbacks nested inside syscalls. | These measurements still scan whole images. Dirty tracking, restartable demand faults and interactive I/O are separate work. |
| [Signed reentry](WASM_NATIVE_REENTRY_REDUCER.md) | A writer adopts a bounded prefix from a locally accepted checkpoint. A separate chain and an empty-store reader must reproduce every edge. A settled prefix can release one completion receipt. | Arbitrary images, live input and wakeups, discovery after restart and external sink contracts. |
| [Upstream continuation chains](https://github.com/werg/chronolog/pull/33) | Immutable definitions, accepted seeds, capped traversal, independent tail replay and fair rounds over known runnable chains. | Discovering work after restart, wake admission and effective authority remain application responsibilities. |
| [Direct Wasm application fixture](../packages/wasm-apps/README.md) using `wasi-proc-v2` | A real C application can run directly as Wasm with pinned inputs and bytecode fuel limits. | A durable continuation between invocations. |
| Upstream [`runWasiProcess`][wasi-runner] | Deterministic process inputs, metering, bounded memory, returned output and virtual files. Fuel exhaustion raises `WASI_FUEL_EXHAUSTED`. | A successful resumable quantum boundary. A fuel trap is currently a failed invocation, not a saved execution stack. |
| Upstream `createWasiProcessRunner` and [`evaluateDerivation`][derivation-evaluator], consumed by [the OS job adapter](../packages/wasm-jobs/src/index.mjs) | The linked upstream work implements registered `wasi-proc-v2` derivations for complete bounded commands, with standard CAS outcomes and independent evaluation. | A resumable quantum profile and finite-prefix continuation-chain evaluation. The bounded command adapter does not preserve a live stack. |
| [`ChronologOsRuntime.runRiscvProcess`](../packages/os-runtime/src/index.mjs) | A RISC-V timer example stores a snapshot, submits `chronolog/proc` `yield`, then submits a fenced `resume`. | A general runnable-process supervisor. This loop handles its WFI timer case and stops on other result kinds; it does not schedule arbitrary native Wasm continuations. |
| [`stepRiscvMachine`](../packages/riscv-core/ts/index.mjs) and machine snapshots | A bounded CPU step already has an explicit machine state: registers, program counter, devices, and paged RAM. | An equivalent portable state representation for directly compiled Wasm programs. |
| [`TendrilMachine`](../packages/sandbox/src/machine.mjs) | The interactive VM pump advances bounded machine steps, handles device requests, and parks when idle. | A log-defined scheduler for native Wasm processes. Local `setImmediate` and `setTimeout` pacing do not by themselves define replicated process transitions. |
| Upstream [`chronolog/proc`][proc] | Process lifecycle, expected-state guards, continuation fences, and fork descriptors. | Execution verification and queue selection for the proposed quantum profile. The lifecycle reducer accepting a checkpoint reference does not prove that the checkpoint was computed correctly. |
| Upstream [`createWakeScheduler`][live-runtime] | A host timer multiplexes pending deadlines and fires due callbacks in `(wakeAtMs, id)` order. | Admission of wake observations and durable reconstruction of a native Wasm process's wait state. |

The upstream links in this document use the source revision recorded in
[`vendor/chronolog/PIN.json`](../vendor/chronolog/PIN.json). They describe reusable
primitives, not an already completed scheduler.

## A quantum's contract

A proposed transition has the following shape. It describes the inputs and
outputs that must be pinned in a derivation, rather than a new exported
JavaScript API:

```text
step(
  programClosureRoot, executionProfile, schedulerProfile,
  machineId, incarnation, branchId, machineStep,
  selectedTaskId, taskQuantumNumber,
  predecessorMachineRoot, inputCut,
  logicalTime, workBudget
) -> {
  machineRoot,
  machineStatus: runnable | waiting | halted | failed,
  selectedTaskStatus: runnable | waiting | exited | failed,
  waitSet, nextDeadline,
  outputRoot, effectIntentions, usage
}
```

The program, compiler transformation when used, ABI, runtime behavior, cost
model, serialization format, and limits belong to pinned identities. Changing
an instruction cost or a safe-point placement can change where execution yields
and which messages it observes. Such changes require a new profile or an
explicit migration; they cannot be invisible host upgrades.

A selected task waiting or exiting does not imply that the machine waits or
halts. Machine runnability is derived from all task, wake, and device state;
task lifecycle changes are recorded inside the resulting machine root.

Each verifiable quantum must:

1. Name the exact preceding machine state, selected task, and next machine/task
   sequence numbers. The same inputs and predecessor must derive the same successor.
2. Name its immutable input cut, including messages, file roots, timer inputs,
   and any shared-state observations. Host discovery order is absent.
3. Execute within the pinned work and memory limits. Budget accounting covers
   the work performed by imports as well as Wasm instructions; a single import
   must not conceal unbounded work.
4. Produce a portable continuation or a terminal result. State serialization
   and dirty-memory publication also need bounded costs.
5. Return the resulting continuation and proposed changes atomically. A hard
   limit failure must not expose partial state as a successful successor.

If the result is to change shared application state or authorize effects, its
adoption is a separate admitted operation with predecessor and capability checks.
A signed candidate remains a claim: an adopter independently derives the result
or uses the applicable qualified verification mechanism. A state root and an
executor's signature do not establish computation correctness. Follow Chronolog's
[derivation and checkpoint verification rules][derivations].

The bounded command adapter already connects the process runner to the generic
derivation evaluator. The OS wrapper reconstructs a standard descriptor from its
captured invocation and independently checks the standard result and projected
receipt. A resumable profile must extend that model to a quantum descriptor,
bind its accepted seed and trust policy, and independently validate the needed
tail from that seed. Page-log readers retain their default owner/admin-trusted
checkpoint policy: full genesis replay is opt-in or the fallback when no
acceptable checkpoint exists. Verifying a conditional tail does not prove the
seed's earlier history. A downloaded continuation is not verified merely because
its hash matches a claim.
Define finite-prefix evaluation, verified memoization, missing dependencies, and
invalidated input cuts before exposing a long-lived process as a view. Registering
the existing command runner does not implement these continuation semantics.

The quantum descriptor must be retained with the original inputs needed
for replay. Referencing a CAS object is useful only when the complete dependency
closure is retained, available to authorized readers, and correctly linked to
the computation. Process metadata and snapshots inherit the confidentiality
constraints of their inputs.

## The continuation is the substantial runtime work

Saving linear memory alone cannot resume an arbitrary Wasm instruction. A
general continuation needs the values that determine the next instruction:
call frames, locals, operand stack, control location, globals, memories, tables,
and the process's runtime state. The latter can include file positions, pending
reads, queued messages, timers, deterministic random-generator state, and
partially completed operations. References must serialize as stable identities,
not native addresses or host object handles.

The standard browser WebAssembly execution API does not expose a portable
serialization of its active call stack. A JavaScript Promise, paused worker, or
engine-specific in-memory suspension is therefore not a sufficient durable
continuation. A resumed process must work on a fresh host with only its pinned
code, inputs, and authorized CAS closure, without the original instance, JIT
cache, sockets, or JavaScript closures.

There are two candidate entry models. Their descriptions are not an execution
priority: the arbitrary-code continuation gate is investigated first because it
constrains the intended OS architecture.

### Explicit-state durable services

Define a service ABI whose entry point accepts explicit persisted state and a
bounded set of events, performs work, and returns new state plus a status. It
can return `runnable` when more computation remains, or `waiting` with a wait
condition. The Wasm call stack unwinds normally at each boundary, so only the
explicit service state needs serialization.

A long-lived parser, indexer, queue consumer, or request handler can use this
model without keeping a Wasm invocation alive forever. An internal loop stores
its cursor and yields after a bounded amount of work. Pure library code can
still be called inside a quantum, provided that each call fits the admitted
limits. Deterministic fuel remains a backstop against a handler that fails to
return; exhaustion does not silently convert its partial execution into a
successful yield.

This changes the application's service entry point. It does not make an
unmodified POSIX daemon with arbitrary blocking calls, signals, threads, and
`fork()` compatible by itself. That work belongs to the subsequent process ABI.

### Portable suspension of ordinary code — highest-priority gate

General preemption requires a compiler transformation or runtime that makes
continuations explicit. Possible approaches include transformed control flow
with spillable frames, a versioned continuation ABI, or an interpreter whose
execution stack is already data. These are engineering alternatives to evaluate,
not capabilities provided by today's fuel instrumentation.

The runtime must yield at deterministic safe points after the specified logical
work budget. If safe points allow an overshoot, its maximum must be bounded and
part of the profile. A tight loop, recursive call, large memory operation, and
host import all need a defined outcome. Cancellation latency and scheduler
fairness depend on these bounds.

An optional standard-fuel extension should distinguish two limits. A **quantum
budget** requests a successful resumable yield with a complete continuation; a
**hard resource cap** still causes atomic failure. Exhausting today's fuel meter
cannot be relabelled as a continuation. The extension must pin instrumentation
and cost versions, the continuation ABI, and safe-point placement. Host calls
must complete into the quantum's tentative state before a yield, or have an
explicitly serializable partial-operation protocol; a half-performed host effect
cannot be hidden in a suspended JavaScript call. This is future runtime and
upstream integration work, not implemented behavior of `wasi-proc-v2`.

There is a separate choice of **budget scope**. A bounded command can retain a
finite lifetime fuel allowance across every resume. An indefinitely running
process needs an explicitly authorized per-transition cap and a cumulative work
counter, with every transition still finite. Bind that policy in the original
program/admission descriptor and every continuation; changing modes on resume
must fail. Replenishing one transition's budget cannot reset call depth, erase
work already consumed, bypass an optional lifetime quota, or create authorization
for effect release. A host should derive the next allowed budget from the pinned
policy rather than solicit a new client instruction each time.

The [upstream experiments](https://github.com/werg/chronolog/blob/codex/wasi-process-derivations/docs/WASM_CONTINUATIONS.md)
separate automatic safe-point insertion from reentrant cross-module unwinding.
The latter preserves completed buffered host operations and a deterministic
entropy cursor across restoration. The tests do not establish that arbitrary
imports, Linux worker scheduling, or concurrent memory access are supported.

**Suspending a machine is distinct from scheduling another Linux task.** A soft
yield in a tight user loop lets the execution host stop, serialize, and later
resume that loop. Guest-task fairness additionally requires a safe deterministic
entry into Linux's scheduling/preemption machinery. The selected port currently
uses `ARCH_NO_PREEMPT` and checks user timer deadlines on syscall entry. It is
not safe to resume an arbitrary parked worker merely because its process has
the next external quantum number. The integration must preserve kernel CPU
ownership, lock/interrupt state, and the full active user/kernel stack while
introducing a defined logical preemption path.

Keep the **machine checkpoint allowance** separate from the **guest scheduling
allowance**. A machine checkpoint stops the entire executor and first resumes
that exact active invocation, including its lock and IRQ context. It does not
reset the selected process's remaining logical slice or authorize another task
to enter. A scheduling request becomes pending at a genuine user execution
boundary and enters the kernel, which may choose another task or the same task.
That pending request and its completion phase must survive checkpoints. Otherwise
changing verifier chunk sizes would change the guest's schedule.

The hard transition budget aggregates work across all kernel/user instances and
host calls. Task switches, new instances, clone and exec cannot refresh it.
Renewal applies to the next authorized finite machine transition; per-task slices
remain in machine state until the pinned guest scheduling policy replenishes them.

The active host invocation can temporarily differ from the kernel's new CPU
owner. `__switch_to` transfers `running_cpu` and notifies the incoming task before
the outgoing invocation reaches its parked wait. A checkpoint in that interval
must resume the outgoing continuation and finish the handoff protocol. Merely
scanning for a task with CPU 0 would run the recipient too early. The state must
retain the active invocation and transition phase as well as CPU ownership.

The [native quantum experiment](WASM_NATIVE_QUANTA.md) adds an explicit
architecture-specific `interrupt_user()` entry using normal user IRQ/return
processing. Its resumable host frame carries the scheduling request
through machine pauses and kernel waits; the completed return acknowledges the
persistent task slice. Due timer work and Linux's scheduler determine whether an
entry switches tasks; an interrupt opportunity is not a guaranteed switch.
A synthetic `SYS_sched_yield` would add observable syscall
and yield accounting and would not establish transparent preemption. The
CPU-only shared-memory fixture distinguishes machine suspension from actual
guest-task progress. Signal handlers are also user execution
contexts, even with kernel frames below them; they cannot be excluded from logical
preemption merely because a kernel frame is active. Rewind must not repeat the
scheduling request, timer handling, or signal cleanup.

Saving and restoring a continuation must preserve observable execution, not
just produce the same final output on a small example. Test yields inside
nested calls, loops, error paths, file operations, and message handling before
claiming compatibility with ordinary long-running applications.

## Runnable queues and autonomous execution

The supervisor derives its queue from admitted process definitions and their
verified continuation chains. It can scan registered processes at startup,
recover or recompute a finite prefix, and then keep extending runnable chains.
It also watches accepted changes for new inputs and cancellation. A local cache
or callback chain is an optimization; losing it must not strand runnable work.
Waiting processes become runnable when a derived condition or admitted event
satisfies their stored wait condition. Exited, cancelled, or failed processes
require an explicit lifecycle action before running again.

Start with one canonical executor and one logical Linux CPU. The host dispatcher
must honor the kernel's CPU ownership and explicit wait/wake state; Linux's
runqueue remains part of the replicated machine. Define stable identities and
ordering for ready host tasks, device completions, and timeout observations.
Add a pinned logical preemption entry so CPU-bound user code cannot starve the
other guest processes. A round-robin policy is appropriate for independent
explicit-state services; it is not permission to bypass Linux's scheduler.
Fairness depends on this selection/preemption policy plus bounded quanta,
subject to admitted load and available execution capacity.

Independent process candidates may eventually be computed concurrently when
their declared state dependencies permit it. The initial Linux machine chain
serializes shared kernel transitions. Shared-state adoption must respect input
dependencies and resource conflicts. If the
scheduler chooses among competing processes using anything not derivable from
the fixed inputs and verified prior state, record that choice as an admitted
input. Host completion order, worker
availability, and network races must not silently decide application behavior.
For a deterministic global queue, validators must check the chosen process
against that queue's state; a host's scheduling preference is not sufficient.
For independent pure process chains, hosts may compute different prefix lengths
without introducing a scheduling fact, provided that those lengths do not
silently determine shared observations or effect order.

Chronolog's default chronological interpretation orders signed facts by its
pinned keys; an author timestamp alone is not a causal dependency or a trusted
elapsed-time measurement. A late earlier fact may revise a provisional history.
The scheduler therefore needs explicit predecessor/input-cut guards and must
handle invalidated candidates. Where a deployment requires an immutable settled
prefix, use the appropriate pinned interpretation and settlement contract. See
[pinned interpretation and complete revisions][interpretation].

## Concurrent executors, cancellation, and forks

Several hosts may discover the same runnable continuation. Recomputing a pure
successor is harmless: identical results share the same content addresses. Where
a result is adopted into shared state or releases effects, fence that operation
with the process identity, branch, incarnation, expected predecessor/checkpoint,
and quantum number. Equivalent operation retries must retain the same logical
request identity; a stale or competing adoption must not advance shared state
twice. The current `chronolog/proc` resume fence is a useful starting pattern,
not a complete scheduler protocol.

Leases can reduce duplicate computation. Pure derivation does not require an
exclusive executor. Leases do not replace predecessor validation or authorize
an old worker's effects after handoff. If lease expiry
depends on external time, its observation and authority policy need explicit
semantics. A crashed worker's replacement resumes from a verified continuation
or recomputes it, rather than trusting ephemeral output.

Cancellation is an admitted state transition. Define whether an already
computed quantum precedes it and when its effect intentions become releasable.
Cooperative cancellation takes effect at the next bounded safe point. A host
can abandon local work immediately for resource management, but killing that
worker does not itself constitute a replicated process cancellation.

Fork activation needs a distinct branch/incarnation and explicit treatment of
randomness, wait tokens, external capabilities, and outstanding effects. Existing
[`deriveForkActivation`](../packages/os-runtime/src/policy.mjs) and upstream
process descriptors demonstrate deterministic generation identities. Do not
copy a live network handle or accidentally reuse a parent's external-effect
identity in a child. Replaying a historical branch must not repeat an external
action merely because the same code reaches that instruction again.

## Logical execution time, timers, and external readiness

The quantum counter measures execution progress. It does not automatically
measure elapsed seconds. A profile may define virtual time in terms of logical
work, but it must state that relationship. A service that requests calendar time
or real-time delay requires an explicit external-time input policy.

For a purely virtual timer, the scheduler can advance to an eligible deadline
according to pinned rules when no runnable work prevents that jump. All replicas
derive the same advance. For an externally paced timer, a host alarm is an
efficient way to notice that a deadline may be due. Its callback proposes a wake
observation containing the relevant deadline, wait token, process generation,
and input anchor. The accepted observation determines the wake; the callback's
occurrence is not itself replicated state.

Define stable ordering for simultaneous deadlines, duplicate and late wakes,
clock regressions, and periodic timers whose deadlines were missed while hosts
were offline. Whether missed firings are replayed individually or coalesced is
application-visible and must be specified. Use explicit time units and bounded
integer encodings. In particular, RISC-V `mtime` ticks and host milliseconds are
different quantities: the [sandbox pump](../packages/sandbox/src/machine.mjs)
uses `GUEST_TIMEBASE_HZ` for conversion. The existing
[WFI timer test](../tests/timers-sleep.test.mjs) verifies virtual wake progress,
not a guarantee about real-time delay.

When every process is waiting and nothing new has occurred, there is no new
execution quantum to derive. **Idle intervals require neither durable entries
nor ephemeral updates for each elapsed wall-clock interval.** A supervisor can
park on the earliest relevant alarm or input subscription. When a real deadline
or external event becomes relevant, record any required external observation
and derive the resulting process transition. A purely virtual deadline already
fixed by the profile may require no additional fact at all.

Network data, readiness, filesystem observations outside the committed VFS, and
subprocess results have the same issue as clocks: they are external inputs, not
free deterministic imports. Accept their bytes or an authenticated,
content-addressed reference under a defined input policy. Specify read chunking,
EOF, errors, ordering, and partial operations where those affect execution.
Returning whichever socket became ready first on each host would defeat replay.

Outbound operations pass through durable effect intentions. Release follows the
application's verification, admission, and settlement policy, with stable effect
identities and generation fencing. An external system's idempotency support
determines what retry guarantees can be achieved; a local checkpoint alone
cannot promise exactly-once behavior across arbitrary services.

## Ephemeral progress, adoption, and checkpoints

Within a quantum, an executor may stream console previews, progress counters,
or provisional UI changes. Each stream identifies its process generation,
quantum, verified predecessor, and admitted input anchor. A receiver can discard
it after a failed quantum, cancellation, handoff, or changed input cut. Dropping every ephemeral
message must leave replay and the final derived or adopted result unchanged.

Ephemeral output cannot release irreversible effects or become an authoritative
input to another process. Cross-process data needs a verified derivation and a
pinned dependency relationship, plus an admitted operation when shared-state
semantics require one. A latency-sensitive preview can remain speculative until
that relationship is established.

The quantum derivation commits to the continuation root and the dependencies
needed to resume it. A CAS commitment is not itself a log adoption. Neither
requires copying all memory into the log: unchanged state can share
content-addressed pages, as the existing VM's
[paged checkpoints](ARCHITECTURE.md#3-incremental-memory-paging-merklepagefile--crvsnp05-snapshots)
already demonstrate. Distinguish such per-quantum state commitments from larger
replay checkpoints used to accelerate historical reconstruction. Neither type
removes the need to verify its ancestry under the selected Chronolog policy.

Batching may combine derivations for efficient execution or publish several
results in one adoption operation. Specify the process order, intermediate
commitments, maximum batch work, observation boundaries, and effect visibility.
A batch that hides an opportunity for another process or input can change
behavior; it is not automatically equivalent to the unbatched schedule. Compare
against that reference under a pinned policy, with cancellation and cross-process
messages included. Batching is an optimization, not a prerequisite for avoiding
one fact per quantum.

## Implementation stages and acceptance gates

The bounded job lane remains the completed base case. The execution queue below
follows the hardest unresolved gates in [WASM_PLAN.md](WASM_PLAN.md), not the
ease of implementing a cooperative service. The detailed checked work lives in
that plan so this table does not create a second conflicting checklist.

| Stage | Deliverable | Gate before proceeding |
| --- | --- | --- |
| P1/P2: Portable runtime and native Linux ABI | Ordinary-code safe points, complete state, bounded fuel policy, and a source-built kernel/libc/loader with explicit task suspension. | Real kernel/user continuation restoration, including waits and reentry; exact supported state and unsupported features; engine equivalence. |
| P3/P4: Shared-state/effect protocol and snapshots | Canonical machine transitions, input observations, adoption/release fencing, and complete snapshots before incremental optimization. | Stale/competing generations fail; failed or retried work cannot leak effects; changed-page restoration matches full snapshots. |
| P5: Verified finite prefixes and durable supervisor | Independently verified ancestry, bounded machine-frontier views, durable work discovery, and kernel-respecting wait/wake dispatch. | Progress without the submitting client or per-quantum facts; bounded pending views; restart and competing-executor recovery. |
| P6/P7: Mixed applications and distribution | Selected compatibility bridge, reusable package patches, image construction, and actual daemon/process semantics. | Real mixed pipelines and package/service conformance under the established runtime, beyond successful compilation. |
| Optional explicit-state services | Simpler bounded handler ABI using the same verification/adoption rules where an application chooses it. | Useful service behavior and failure atomicity; this does not discharge the ordinary-code or Linux continuation gates. |

The scheduler's tests should cover these concrete properties:

- [ ] Same pinned inputs produce identical continuation roots, outputs, status,
  and usage across supported Node/browser executors, with different host speeds.
- [ ] A continuously runnable process advances over many quanta without new
  client requests or facts; a finite-prefix query terminates at its bounded
  machine frontier and agrees with the same prefix of a longer computation.
- [ ] A view targeting a permanently waiting process returns pending within its
  traversal bound while another process continues; one task's exit cannot halt
  a machine with other runnable tasks.
- [ ] A second process and a newly woken process receive their policy-defined
  shares.
- [ ] An executor restart discovers runnable work from durable state. Loss of
  the initiating client and all ephemeral progress does not affect completion.
- [ ] A fresh host restores from the authorized CAS closure without the original
  worker, engine stack, open socket, or cache. Missing dependencies fail clearly.
- [ ] Tight loops, deep calls, large imports, and memory growth reach deterministic
  limits; successful yield and terminal fuel failure remain distinct outcomes.
- [ ] Duplicate transitions, stale checkpoints, competing hosts, lease handoff,
  cancellation, and fork activation respect sequence and generation fences.
- [ ] Reordered and late input discovery follows the pinned interpretation;
  provisional candidates cannot bypass predecessor or causal dependency checks.
- [ ] Timer units, integer boundaries, equal deadlines, delayed/duplicate wakes,
  offline intervals, and external clock regression have specified outcomes.
- [ ] External-input replay uses recorded bytes and errors; output retries and
  historical replay do not release duplicate effects under the declared policy.
- [ ] Pure deterministic quanta do not require new facts; an idle workload creates
  no periodic entries or required progress traffic. Waking it creates only the
  necessary external observations, if any, and derived work.
- [ ] Dropped ephemeral frames change no derived or adopted result. Batched execution, if
  added, meets its declared equivalence rules at observation/effect boundaries.

Benchmark the design before selecting a default quantum size. Report throughput,
p50/p95/p99 derivation latency and shared-state adoption latency separately,
scheduling/cancellation delay in logical quanta, per-quantum metering and
serialization cost, dirty bytes and CAS writes, log bytes,
verification cost, and cold restore time. Measure idle log growth separately.
Vary process count, runnable/waiting ratio, state size, dirty fraction, input
rate, checkpoint interval, and host speed. Include a CPU-bound service, a timer
service, a message-driven service, and a failure/recovery workload.

Long histories need their own measurements: full replay, verified incremental
replay, checkpoint availability, retained history size, and the cost of a late
input that revises a provisional suffix. Compare against both bounded direct
Wasm jobs and the existing VM stepping path. Logical quanta make work boundaries
reproducible; their actual duration and the overhead of persisting each boundary
are empirical properties of the implementation.

[wasi-runner]: https://github.com/werg/chronolog/blob/65440d2e4a51b7a9b41810802d48d7d9e46d2ab6/packages/materializer/src/wasi-cas-runner.ts
[derivation-evaluator]: https://github.com/werg/chronolog/blob/65440d2e4a51b7a9b41810802d48d7d9e46d2ab6/packages/materializer/src/derivation.ts
[proc]: https://github.com/werg/chronolog/blob/65440d2e4a51b7a9b41810802d48d7d9e46d2ab6/packages/materializer/src/std/programs/proc.mjs
[live-runtime]: https://github.com/werg/chronolog/blob/65440d2e4a51b7a9b41810802d48d7d9e46d2ab6/packages/peer-session/src/live-runtime.ts
[interpretation]: https://github.com/werg/chronolog/blob/65440d2e4a51b7a9b41810802d48d7d9e46d2ab6/docs/INTERPRETATION.md
[derivations]: https://github.com/werg/chronolog/blob/65440d2e4a51b7a9b41810802d48d7d9e46d2ab6/docs/DERIVATIONS.md

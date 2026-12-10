# Automatic native Linux/Wasm machine transitions

This experiment extends the upstream automatic native-continuation compiler
and the OS's `kernel-auto-*` adapter with a small architecture patch for logical
user preemption. It uses their shared standard bytecode charging implementation
as its sole guest metering/compiler foundation. The implementation is an isolated conditional
executor; it is not an accepted Chronolog derivation profile or a distribution
compatibility claim. The executable gates and their result records determine
which parts have actually been demonstrated.

## Two different boundaries

A **machine checkpoint allowance** limits the amount of guest work between
portable checkpoints. A **task scheduling slice** limits a task's user work
before it requests Linux scheduling. The slice belongs to machine state and
survives checkpoints. Reducing a verifier's checkpoint allowance must not give
the task a new slice or choose a different Linux task.

The upstream experimental
[`continuation-work.mjs`](https://github.com/werg/chronolog/blob/codex/wasi-process-derivations/tools/prototypes/continuation-work.mjs)
supplies one accounting object for the entire machine transition. Kernel
instances, user instances and host operations debit that same object. There is
no per-instance replenishment on clone or context switch. The initial policy
selects either a lifetime hard cap or a renewable per-transition hard cap and
binds the maximum counter width and task count. Restoring with another policy
fails. A hard failure poisons the candidate and yields no successor checkpoint.

Full-image restoration and snapshot work debit the hard cap. They do not consume
the soft checkpoint allowance: otherwise restoring a large image could exhaust
that allowance before any guest instruction makes progress. The experimental
accounting has the following boundaries:

| Work | Declared charge |
| --- | --- |
| Guest instructions | The upstream native admission path uses the existing shared bytecode cost schedule, including its bulk-memory charges, weighted call-depth rules and memory-growth limits. |
| Original constructor | Real execution credit from the same remaining machine ledger, further bounded by the program's constructor limit. |
| Host operation | The automatic adapter's fixed operation charge plus byte work for allocation, copying, compilation staging or buffered output. |
| Full-state image | Declared memory, continuation-stack, staging and metadata bytes, rounded to 64-byte units. Restoration also includes a declared constructor-normalization allowance per live instance. |

The upstream compiler records its metering-site count and maximum debit. Compiler identities,
transformation recipe, cost model, original/transformed code and boot inputs are
bound in the generated metadata and machine identity. These are experimental
logical units; the counters do not measure elapsed time or promise a particular
number of CPU instructions on the host.

Two distinct equivalence checks are necessary. Given the same predecessor and
allowance, a retained executor and a fresh executor must produce the exact same
complete successor. Different allowance schedules must preserve the fixture's
guest memory, observations, Linux scheduling and guest-work counters. They need
not have the same checkpoint count, restoration cost or full machine root. The
allowance is an input to each conditional transition; these tests do not make
different transition descriptors interchangeable.

A production profile must therefore fix its canonical transition policy or
explicitly distinguish host evaluation chunks from canonical machine frontiers.
It must also fix input-admission boundaries independently of those host chunks.
The current fixtures have immutable inputs: they do not prove that accepting a
new network packet or timer observation at whichever checkpoint a host happens
to reach would preserve execution.

## A checkpoint can occur during a Linux handoff

The selected port's `__switch_to` first relinquishes the outgoing task's CPU,
then assigns it to the incoming task and notifies that task, and finally parks
the outgoing invocation. An inserted safe point can occur between those steps.
Consequently, a paused machine can temporarily have no CPU owner, or have a
new owner while the outgoing invocation still needs to finish.

The host persists `activeInvocation` independently of Linux's `running_cpu`
field. Resumption first continues that exact invocation. Only a genuine wait,
exit or completed bootstrap returns dispatch control to the kernel-selected
owner. A checkpoint that omits its paused invocation is rejected; scanning for
the new owner is insufficient to reconstruct it.

The saved automatic leaf includes its module and active call chain; its precise
control location remains in the pinned Asyncify state. Those fields must match
on rewind. The already charged leaf is not debited twice. Execution then continues
with the outstanding scheduling obligation intact. The upstream poll has no
arguments: the adapter accounts for the observed shared-fuel delta, and a
resumable scheduling frame binds task, image generation, event number, user-work
position and dispatch phase. Rewind through an outer frame reenters the recorded
inner operation before resolving its actual leaf. The
[received-state admission contract](WASM_NATIVE_ADMISSION.md) checks the
conditional image before reconstruction. It cannot establish ancestry.

## Logical user preemption

The separately pinned
[`preemption-kernel.patch`](../experiments/linux-wasm/preemption-kernel.patch)
adds `interrupt_user()` to the selected Linux architecture port. The runtime
uses that reviewed entry unchanged. It saves the interrupted registers, enters
Linux with an explicit non-syscall context, consumes due timer/pending interrupts,
and follows the generic return-to-user path. Linux decides whether to schedule
and selects the next task; an interrupt opportunity need not cause a task switch.
The patch pairs initial, callback-clone and syscall boundaries, uses the user
IRQ/RCU entry discipline, and restores simulated IRQ flags without draining a
kernel-mode handler after entering USER context.

Only a user-code safe point may request this entry. A kernel safe point can
checkpoint the whole machine while locks or interrupt state are live; it does
not independently switch tasks. The injected entry is represented by a
resumable `preemption` host frame. In the original shared and private preemption
profiles its completed-return postlude acknowledges the task's slice. The
[nested-signal profiles](WASM_NATIVE_REENTRY.md) can instead reach a user
handler before the outer interruption returns. They acknowledge that same
slice once at this first real user boundary and retain the outer frame while
handler work runs. Unwinding, parking or restoring a checkpoint cannot itself
acknowledge a slice.

The adapter binds the kernel's compile-time-asserted task layout. Before a fresh
interrupt it checks the actual USER-context byte, current task and logical CPU
ownership. Each event binds both the host image identity and the kernel's
`exec_count`; replay checks the saved event while the kernel may still be paused
inside its entry. Only a true return checks USER context and ownership again.
Requiring USER context during every rewind would reject valid saved kernel frames.

The native C fixture uses a parent and a callback-cloned `CLONE_VM` child. They
exchange atomic flags through shared memory and wait in CPU-only loops without
an application yield call. Successful execution requires both contexts to run.
The counterfactual disables the preemption entry in a separately bound machine
and stops after a fixed number of machine quanta. That distinguishes successful
machine suspension from successful guest-task scheduling.

Shared user memory is recorded once by memory identity. Parent and child retain
different instance/image identities, globals and control stacks. This fixture
deliberately avoids overlapping C shadow-stack locals; it does not establish a
general pthread or arbitrary shared-stack implementation.

## Source builds and executable gates

Use the pinned SDK and baseline build documented in
[WASM_KERNEL_SPIKE.md](WASM_KERNEL_SPIKE.md), and a clean Chronolog checkout at
`10049dc2fda6d65320704ec5a0d404fa96f80014` with its frozen dependencies installed,
as specified in the [experiment README](../experiments/linux-wasm/README.md).
Both the native compiler and shared work helper must come from that checkout.
The helper is an explicitly hashed experimental source dependency. It does not silently replace any of the
clean vendored packages used by the bounded `wasi-proc-v2` job lane.

Run the automatic checkpoint gate against the existing source-built kernel and
raw C fixture using the source-pinned upstream compiler:

```sh
node experiments/linux-wasm/kernel-auto-continuation.mjs \
  --work "$BASE_WORK" \
  --binaryen "$CHRONOLOG_SOURCE/node_modules/binaryen/index.js" \
  --compiler "$CHRONOLOG_SOURCE/tools/prototypes/compile-native-wasm-continuation.ts"
```

Build the preemption variant in a separate directory, prepare its C fixture and
run its gate. The build helper verifies the exact base and patched Git trees,
rejects extra source inputs, and uses fresh source, SDK extraction and output
directories. The source lock and build record bind the published patch, effective
configuration, compiler and embedded section inputs. Generated files stay outside
this monorepo.

```sh
node experiments/linux-wasm/kernel-preemption-build.mjs \
  --work "$PREEMPT_WORK" --sdk-archive "$WASI_SDK_ARCHIVE" \
  --source "$BASE_WORK/tombl-linux" --jobs 8
node experiments/linux-wasm/kernel-preemption-fixture.mjs \
  --base-work "$BASE_WORK" --work "$PREEMPT_WORK" --sdk "$WASI_SDK"
node experiments/linux-wasm/kernel-preemption-continuation.mjs \
  --work "$PREEMPT_WORK" \
  --binaryen "$CHRONOLOG_SOURCE/node_modules/binaryen/index.js" \
  --compiler "$CHRONOLOG_SOURCE/tools/prototypes/compile-native-wasm-continuation.ts" \
  --chronolog "$CHRONOLOG_SOURCE"
```

The existing automatic gate varies whole-machine budgets, restores selected
user/kernel boundaries in fresh instances and checks full successor hashes,
task handoff, completed host operations, memory aliases and hard failures.

The second gate targets a user poll with an exhausted slice, a nested kernel
pause in the preemption entry and a scheduler wait in the same frame. It checks
shared-memory aliasing, exact cold successors, one completed postlude per frame,
unchanged guest results and unchanged per-task slice counters across different
machine checkpoint schedules. Its disabled-preemption case remains bounded by
logical work.

The [passed observation](../experiments/linux-wasm/preemption-observed-result.json)
records two completed interrupt entries, seven exact cold successors and the same
guest result under schedules with 147 and 125 machine pauses. Disabling the entry
leaves the handshake stalled after 529,298 user units, more than the successful
reference's 200,114. A separate 63,167,642-unit hard-cap control first makes valid
progress, then exhausts the cap without a successor and resumes successfully from
its preserved predecessor. The remaining qualifications below are still open.

Generated `*-result.json` files contain compact, path-independent source,
compiler, program and result identities. Selected large checkpoint images stay
in the work directory. The preemption probe checks that its
loaded source files have not changed during a long offline compilation before
claiming a result.

## Remaining qualification

The runtime still trusts its content-pinned transform and compiler inventories.
The [bounded snapshot decoder](WASM_NATIVE_ADMISSION.md) checks the conditional
state inventory before constructing Wasm instances. Declared restoration charges
alone do not establish a hard bound on host memory allocation or physical
execution time. Native code generation remains an offline build operation.

The fixtures have explicit image, host-operation, task-count and stack limits,
retain diagnostic traces and copy full state images. They are unsuitable as an
unbounded production service in this form. The [paged checkpoint codec](WASM_NATIVE_CHECKPOINT_PAGES.md)
deduplicates unchanged pages on publication and checks bounds during cold
hydration. It still scans the complete image. Dirty-store tracking and a
production image-retention policy remain separate gates.

The additional [private-memory finite-prefix gate](WASM_PRIVATE_PREEMPTION.md)
now demonstrates parent progress before child completion, the child's real Linux
exit and subsequent progress by the endless parent, at identical semantic cuts
across machine budgets and exact cold successors. This establishes that finite
sequence, not arbitrary process fairness or progress of every runnable process.
That original preemption build has user context tracking disabled. The separate
[tracked-entry and reentry gate](WASM_NATIVE_REENTRY.md) enables USER tracking,
checks actual IRQ/RCU state and exercises nested signal callbacks and distinct
executable images. These are fixed, source-pinned applications.

General signal and exec semantics, thread stacks/TLS, dynamic tables or modules,
arbitrary segment/drop state, devices, external I/O and a full POSIX application
closure remain outside these fixtures.
The fixture clock has a fixed epoch and advances one millisecond per kernel
clock read. Selecting the production relationship between logical CPU work,
guest monotonic time, timers and admitted external clock observations remains
part of the P3 observation contract.
Constructors are audited for their pinned normalization behavior. Their immediate
initialization probes and notifications cannot wake guest waiters during restore.
They must not be generalized into an unmetered initializer escape hatch.

These transitions produce tentative computation state and buffered observations.
They grant no effect authority. A future accepted profile must bind its accepted
seed and trust policy, verify the required conditional tail, preserve Chronolog's
default authorized-checkpoint behavior and independently fence authoritative
adoption and effect release. A supervisor may derive successive pure quanta
without a fresh log operation or client message for every quantum. Views still
request a bounded machine frontier; an unbounded runnable process is not a view
to evaluate to completion.

The full dependency order and unresolved acceptance gates remain in
[WASM_PLAN.md](WASM_PLAN.md).

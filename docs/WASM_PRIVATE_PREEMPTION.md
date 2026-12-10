# Private-process progress through native Linux preemption

**Status: the source-built private-process finite-prefix gate passed.**
The [generated observation](../experiments/linux-wasm/private-preemption-observed-result.json)
records the complete cuts, seven cold successors, negative controls and exact
compiler identity. This closes the private endless-parent fixture; the broader
qualification boundary below remains open.

This gate extends the [native Linux interruption contract](WASM_PREEMPTION.md)
to a private-memory child and an endless parent. The earlier shared-memory
handshake interrupted the child; its parent did not enter the spinning loop.
That result could not establish progress while a parent continuously executes
ordinary user code without calling the kernel.

## The discriminating program

The [C source](../experiments/linux-wasm/private-preemption-probe.c) imports the
native Linux syscall interface. Its callback clone uses `SIGCHLD` without
`CLONE_VM`, so Linux requests a private copy of memory. After clone returns,
the parent updates a volatile counter forever. The child performs 65,536
volatile increments, records completion in its own memory, and calls Linux
`exit(7)`. Neither loop contains a syscall, sleep, yield, imported polling
function, or shared-memory handshake.

The [fixture recipe](../experiments/linux-wasm/kernel-private-preemption-fixture.mjs)
binds the reviewed kernel build, SDK, original C source, resulting Wasm bytes,
initialization inventory and initramfs. The prepared application uses the same
upstream bytecode meter and automatic-continuation compiler as the kernel.
The runtime still calls the source-pinned kernel's `interrupt_user` export;
the fixture does not choose a Linux task in host code.

## A finite, reproducible observation

An endless program has no final state to compare. The machine therefore binds
a finite list of cumulative **original user-work** frontiers in its identity.
It stops at the first user instruction poll that reaches each frontier, before
delivering a due scheduling interruption. Such a stop does not advance virtual
time, inject a guest event, acknowledge a task slice, or require a log fact.
The next transition resumes that exact paid poll.

If several closely spaced frontiers are reached by one poll, the observation
names the entire ordered group in `frontier.reached` and advances the cursor
past that group before saving the state. The
[adapter regression](../experiments/linux-reentry/kernel-frontier-regression.mjs)
exercises this case with a cold rewind. The widely spaced private-process
fixture below reaches one frontier per poll.

The soft machine allowance still controls how frequently an executor checkpoints.
It cannot change the user-work frontiers. The gate compares complete guest
projections, original mutable globals, pending host frames, task identities,
private-memory identities, clock observations and task-slice accounts at the
same frontiers under three checkpoint schedules. Full checkpoint roots may differ
because their machine-pause counts and image-work charges differ.

The required sequence is:

1. The parent's counter advances while the child is incomplete.
2. The child finishes its finite work and exits through Linux with status 7,
   while the parent remains runnable.
3. The parent's counter advances again after the child's exit.

The first condition rules out a child that happened to finish during clone's
syscall-exit scheduling before the parent began its call-free loop. A separate
machine with interruption disabled receives slightly more user work within an
explicit finite bound and must fail the complete sequence. Automatic whole-machine
suspension remains enabled in that control.

| Passed observation | Result |
| --- | --- |
| Parent advances before child completion | At 300,003 user-work units, the parent is spinning and the child has completed 26,664 of its 65,536 increments. |
| Child exits while parent remains runnable | At 1,200,006 units the child has entered Linux `exit(7)` and halted; the parent's counter is 88,550. |
| Parent advances afterward | At 1,800,006 units its counter is 163,550; at the final cut it is 563,550. |
| Real Linux interruptions | 49 entries and 49 completed returns: 45 for the parent and 4 for the child. |
| Checkpoint-independent prefixes | All 11 complete guest cuts agree under schedules producing 11, 114 and 117 machine pauses. |
| Fresh executors | Seven selected complete successors match exactly, including nested IRQ and parked scheduler frames. |
| Interruption disabled | 5,008,198 user-work units versus the positive run's 5,000,006. The child finishes **before** the parent starts spinning, so the complete ordering predicate fails even though both final markers exist. |
| Hard resource failure | A separately bound 62,636,178-unit cap exhausts with no successor; its preserved predecessor resumes in a fresh executor. |

The parent's counter is sampled at the first declared semantic cut that observes
the child halted. It is not a measurement at the exact exit instruction. Current
results name that field `parentSpinsAtFirstHaltedChildCut`; the historical
observation remains unchanged.

The [local runtime measurement](../experiments/linux-wasm/private-preemption-runtime-observed-result.json)
records 468.262 seconds after prepared artifacts were cached, with a maximum
child-process RSS of 1,399,616 KiB. This measures this finite qualification gate,
including repeated boots, full-image snapshots, negative controls and cold
restoration; it is not an application throughput or production performance claim.

Selected user, interruption and scheduler-wait checkpoints are restored into
fresh instances. Given the same predecessor and allowance, their entire successor
checkpoints must match the retained executor exactly. The gate also rejects
missing interruption frames, changed image/event identities and a changed
observation policy. A separately bound hard-cap control exhausts the real shared
ledger after valid execution, publishes no successor, and retries the preserved
predecessor successfully in a fresh executor.

## Reproduce the gate

First complete the source build and reviewed interrupt-kernel build described
in the [experiment README](../experiments/linux-wasm/README.md). Keep this fixture
in its own work directory so it does not overwrite the shared-memory experiment.
Use the clean upstream compiler commit recorded with the observation; the newer
compiler includes the memory-growth host-fault check, so its prepared byte hashes
are intentionally distinct from the original compiler's baseline.

```sh
node experiments/linux-wasm/kernel-private-preemption-fixture.mjs \
  --work "$PRIVATE_WORK" --kernel-work "$PREEMPT_WORK" \
  --base-work "$BASE_WORK" --sdk "$WASI_SDK"
node experiments/linux-wasm/compiler-provenance.mjs \
  --root "$CHRONOLOG_SOURCE" --expected-rev "$CHRONOLOG_REV" \
  --output "$PRIVATE_WORK/kernel-auto-compiler-provenance-result.json" --mode record
node experiments/linux-wasm/kernel-private-preemption-continuation.mjs \
  --work "$PRIVATE_WORK" \
  --binaryen "$CHRONOLOG_SOURCE/node_modules/binaryen/index.js" \
  --compiler "$CHRONOLOG_SOURCE/tools/prototypes/compile-native-wasm-continuation.ts" \
  --chronolog "$CHRONOLOG_SOURCE"
```

The gate checks that the compiler checkout and consumed files remain unchanged
and writes `private-preemption-continuation-result.json` in the work directory.
It removes any earlier result before launching its child, and binds the fixture
bytes read at startup to the exact fixture digest in the prepared manifest.
The ordinary hard-fuel retry also checks the freshly reconstructed predecessor's
complete snapshot digest before executing its next quantum.
Selected full checkpoint images also stay in that directory. The result records
each semantic cut and the passed assertions; a generated result must not be
replaced with an expected or hand-written observation.

## Qualification boundary

This finite fixture establishes the recorded progress ordering for the pinned
private processes. The [reentry gate](WASM_NATIVE_REENTRY.md) covers dedicated
forced user-context tracking, IRQ/RCU checks, nested signals and a distinct
replacement application. The [snapshot decoder](WASM_NATIVE_ADMISSION.md) and
[paged CAS check](WASM_NATIVE_CHECKPOINT_PAGES.md) have separate contracts.
Fairness for arbitrary processes, general thread/TLS stacks, a production
CPU-work/clock mapping, dirty-store capture, accepted native execution and
distribution compatibility remain separate gates in the [native Linux plan](WASM_PLAN.md).

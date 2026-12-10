# Source-built Linux user entry, nested signals, and exec

**Both source-built gates passed.** With forced USER tracking and IRQ/RCU
checks enabled, Linux delivered two nested signals. One program returned through
both handlers and resumed ordinary user work. The other called `execve` inside
the inner handler and ran a different executable. Across three checkpoint
schedules, all 11 signal cuts and 35 exec cuts matched. All 12 selected cold
successors also matched their retained executors byte for byte.

This work addresses the next two difficult boundaries after the
[private-process preemption gate](WASM_PRIVATE_PREEMPTION.md): a Linux signal
callback can return to user code while an outer interrupt is still live, and a
successful `execve` must abandon every continuation belonging to the old image.
Neither boundary is represented by simply saving a user memory and restarting
`_start` after each machine pause.

## Real user-context and IRQ/RCU checks

The original preemption kernel deliberately did not claim forced user-context
tracking. The new `entry-debug` source lane selects
`HAVE_CONTEXT_TRACKING_USER`, `HAVE_CONTEXT_TRACKING_USER_OFFSTACK`,
`CONTEXT_TRACKING_USER`, `CONTEXT_TRACKING_USER_FORCE`, `CONTEXT_TRACKING_IDLE`,
`DEBUG_KERNEL`, `DEBUG_ENTRY`, and `RCU_EQS_DEBUG`. The builder verifies that every
selection survives Kconfig before compiling. Compile-time assertions also
require those features in the affected entry source.

The entry functions check the actual per-CPU state at user entry and return:
USER versus KERNEL context, the RCU watching parity bit, logical IRQ enablement,
interrupt nesting, task ownership, and the saved register origin. These are
explicit checks in addition to the generic entry helpers. They do not depend on
lockdep assertions that would become no-ops when a configuration lacks lockdep.
The guest boots with `panic_on_warn=1`, so generic entry and RCU warnings do not
silently continue through this gate.

A bounded, source-pinned diagnostic record counts the boundaries that actually
executed and identifies their observed per-CPU state. The gate reads that record
at paid user-work frontiers and verifies the live USER, IRQ-enabled, RCU-quiescent
state. The recorded RCU mask is the watching bit, rather than the entire
dynticks history counter. No synthetic kernel-state fault control is included in
the reported positive qualification.

The two new kernels have independent source locks and output identities. The
published default, shared-preemption, and private-preemption compiler lanes keep
their existing source and compiler pins.

| Source-built lane | Original kernel SHA-256 | Purpose |
| --- | --- | --- |
| `entry-debug` | `834131716f33eddb5223e2b4f5b403499d44059f8164aa6da000469e92de519d` | Forced tracking, IRQ/RCU assertions, and nested signal returns. |
| `entry-exec` | `349d54f749fd4aea43eb0fd34ed0788eeee848f6797432a8e232661b6475d246` | The same entry checks plus per-task reentry retirement and signal-info cleanup on exec. |

## Adjacent work targets share one checkpoint

The first already-paid user poll at or beyond a target defines its observation.
One block can cross several targets. Its checkpoint reports every one of them
in the ordered `frontier.reached` array, advances the cursor past the entire
group and saves a single machine state. The first target is also available as
`frontier.index` and `frontier.targetUserFuel`. Rewinding that poll must neither
charge the same work again nor postpone a crossed target to a different state.

Both source gates first run a [small adapter regression](../experiments/linux-reentry/kernel-frontier-regression.mjs)
with real Asyncify kernel/user instances and the frozen shared work meter. Boot
suspends first, then a cold reconstruction finishes boot and clears its old
suspension marker. The first user poll charges 25 units and observes targets
20, 21 and 25 together at counter value one. A fresh executor and a retained
executor then reach target 26 at the second paid poll, with 50 total units and
counter value two. Complete successor bytes match. Six incomplete or inconsistent
frontier metadata records are refused by the snapshot validator. The separate
[generated schedule test](../tests/native-frontiers.test.mjs) checks 128 bounded
target/poll schedules against an independent first-reaching-poll calculation.

## Nested signals that make syscalls and are themselves preempted

The [signal application](../experiments/linux-wasm/signal-reentry-probe.c)
installs SIGALRM and SIGUSR1 handlers with Linux `rt_sigaction`, programs an
interval timer, and enters an endless volatile loop containing no application
calls. Linux delivers SIGALRM from the genuine `interrupt_user` return path.
That handler calls `getpid` and `kill`, causing a nested SIGUSR1 handler. The
nested handler performs 32,768 ordinary increments and another syscall; the
outer handler then performs 16,384 increments and returns. The interrupted main
loop must continue afterward.

The syscall result checks distinguish the outer `kill` result from nested
`getpid` results. They exercise the kernel's saved-register and syscall-restart
contract through actual user/kernel reentry. Both handler loops span multiple
logical process slices, so the proof includes user interrupts inside handlers.

The identity-bound `signals/v1` host profile represents every callback with a
resumable `signal-handler` frame. An interrupt that delivers a signal has
already returned to a genuine user boundary even though its outer C invocation
remains live. The host acknowledges that serviced task slice once at callback
entry and retains the outer event as acknowledged. New handler work can request
another interrupt. Normal interrupt returns acknowledge their slice when they
return; an acknowledged outer event is never acknowledged a second time.

Rewinding an outer callback may start from a saved inner kernel invocation.
Reconstruction therefore binds the existing callback frame without pretending
that the saved machine is currently in USER context, delivering another signal,
or acknowledging another slice. Only the original execution crosses those
boundaries.

The [generated signal observation](../experiments/linux-reentry/signal-reentry-observed-result.json)
records the following positive results:

| Signal assertion | Observed result |
| --- | --- |
| Fixed semantic user-work cuts | All 11 complete guest projections agree across schedules producing 10, 47, and 28 pauses after the shared first frontier. |
| Complete cold successors | Five retained-versus-fresh successors agree byte for byte: paid user slice, kernel entry, nested signals, nested kernel call, and nested interruption. |
| Actual kernel boundaries | 28 user/kernel entries, 29 user returns, 19 interrupt entries and returns, and 14 IRQ entries and returns. |
| Nested delivery and return | Two signal entries and returns, maximum signal depth two, final depth zero. |
| Application progress | The nested handler finishes 32,768 increments; the outer handler finishes 16,384; the main loop advances after both returns. |
| Implementation stability | Exact host, admission, transform, binding, compiler recipe, source, and dependency identities remain unchanged during the gate. |

The signal observation SHA-256 is
`cae1433abb52bf18c2474480886a960e76b4e47f5aa99015b6a4bff204720143`.

## Replacing an executable inside a nested handler

The exec fixture uses two independently compiled applications. The
[initial application](../experiments/linux-wasm/exec-reentry-probe.c) creates a
private-memory callback child while its parent continues an endless CPU loop.
The child's timer delivers SIGALRM; its nested SIGUSR1 handler calls Linux
`execve("/replacement", ...)`. The
[replacement application](../experiments/linux-wasm/exec-replacement-probe.c)
has different Wasm bytes, a unique code marker, fresh private state, its own
syscall, 65,536 CPU increments, and a real Linux `exit(7)`.

| Executable | Original Wasm SHA-256 |
| --- | --- |
| Initial application | `b0b88309463b40b44c82d4b8eecdf419bcb38798707aaaad1c7296b3d6342d4b` |
| Replacement application | `37cafc6c03e03c6ee61f532508211013e2147215344518895ea3754ab4117341` |

The `signals-exec/v1` profile binds both complete program specifications. Image
records name exactly `user` or `replacement`; the host admits only the two
audited original module hashes. Each generation still has a separate image ID
and memory ID. This is a distinct-code replacement proof, rather than a
self-exec test that could accidentally reuse the same instance.

Linux first compiles the replacement and reaches its real installation point.
At that point the new memory and normalized instance exist, but old user and
kernel frames are still live below the exec syscall. The snapshot consequently
retains both generations, including the fresh replacement's control state.
Kernel user-memory operations address the newly installed memory; unwinding
still captures the old instance whose frames have not yet retired.

Linux advances its `exec_count` after installation and before `user.unwind`.
A checkpoint inside that interval retains acknowledged interruption frames from
the old generation. Reconstructing those exact frames is allowed only with an
installed replacement, the matching root boundary, and exactly one generation
advance. The old interruption still cannot return to user code: its normal
return postlude requires the unchanged generation, and successful exec reaches
the separate retirement boundary instead.

When the source kernel calls `user.unwind`, the host reaches the original root
`user.call` boundary. It checks the kernel exec generation, retires all old
syscall/signal/interrupt frames together, restores the exact kernel shadow-stack
pointer and shared call-depth baseline saved at that root boundary, and starts
the new instance. It preserves the same task's accumulated work and slice
account. An old private memory is released only when no other task or pending
image references it. A shared parent memory must remain live.

The kernel clears `active_siginfo` and retires the abandoning task's signal and
interrupt depths. These depths are per-task so an unrelated parked task's
frames are not retired. The fixed memory capacity for this profile is 80 MiB:
32 MiB for the kernel and three 16 MiB user capacities during private parent,
old child, and replacement coexistence. Other profiles retain their 64 MiB
aggregate capacity. Actual allocated images can be smaller than these maxima.

The [generated exec observation](../experiments/linux-reentry/exec-reentry-observed-result.json)
records the following positive results:

| Exec assertion | Observed result |
| --- | --- |
| Fixed semantic user-work cuts | All 35 complete guest projections agree across schedules producing 34, 222, and 131 pauses after the shared first frontier. |
| Complete cold successors | The same five classes as the signal gate match, plus one checkpoint with both generations installed and one after the replacement starts. |
| Actual kernel boundaries | 108 user/kernel entries, 109 user returns and 74 paired IRQ entries and returns. Of 99 interruptions, 98 return and one retires at exec. |
| Retired control state | Six host frames retire, including two signal handlers and one interruption. Neither old signal handler returns. Final signal depth is zero. |
| Image and task identity | Linux PID 26 moves from image 2 to image 3. Only the kernel, parent memory `user:1` and replacement memory `user:3` remain at the final frontier. |
| Replacement and parent progress | The replacement writes marker `0x45584543`, performs 65,536 increments and exits with status 7. The parent advances after child exit and reaches 541,923 increments. |

The exec observation SHA-256 is
`05520985d9a98cae821eb17581c67b6bd4b85df8df51d8b6d234bd5ec29698cd`.

## Reproduce the source and execution gates

The isolated [CI workflow](../.github/workflows/linux-wasm-reentry.yml) runs signal
and exec as independent jobs, each with a 60-minute bound and its own evidence
artifact. It pins Node 24.22.3, SDK25, the Linux and boot-helper revisions, pnpm
10.12.4, and clean Chronolog compiler commit
`4010cb80952972a1b02feabf90fd71a01c7b8d2c`. It does not extend the older continuation
job's time or change that job's frozen compiler revisions.

For a local run, keep all generated files outside the repository. Prepare the
verified SDK with `scripts/build-wasm-apps.mjs --verify-build --fetch-sdk`, a clean
tombl/Linux checkout at `9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5`, a clean
tombl/distro checkout at `77a4594f5f712d4ed71d99d1d8dea1eb78edb03b`, and the clean
Chronolog compiler checkout above with `pnpm install --frozen-lockfile
--ignore-scripts`. For the signal lane:

```sh
node experiments/linux-wasm/kernel-entry-debug-build.mjs \
  --work "$KERNEL_WORK" --source "$LINUX_SOURCE" \
  --sdk-archive "$SDK_ARCHIVE"
node experiments/linux-wasm/kernel-signal-reentry-fixture.mjs \
  --work "$REENTRY_WORK" --kernel-work "$KERNEL_WORK" \
  --runtime-source "$DISTRO_SOURCE" --sdk "$WASI_SDK"
node experiments/linux-reentry/compiler-provenance.mjs \
  --root "$CHRONOLOG_SOURCE" \
  --expected-rev 4010cb80952972a1b02feabf90fd71a01c7b8d2c \
  --output "$REENTRY_WORK/kernel-auto-compiler-provenance-result.json" --mode record
node experiments/linux-reentry/kernel-reentry-continuation.mjs \
  --fixture signal --work "$REENTRY_WORK" \
  --binaryen "$CHRONOLOG_SOURCE/node_modules/binaryen/index.js" \
  --compiler "$CHRONOLOG_SOURCE/tools/prototypes/compile-native-wasm-continuation.ts" \
  --chronolog "$CHRONOLOG_SOURCE"
```

For exec, use a separate work directory, `kernel-entry-exec-build.mjs`,
`kernel-exec-reentry-fixture.mjs`, and `--fixture exec`. The preparation cache is
reused only when source, recipe, fixture provenance, compiler inputs, dependency
identity, and limits all agree. Both gates pin the complete prepared program
metadata in addition to checking each module's byte digest. They clear any
earlier result at startup and compare the exact fixture bytes read at startup
with the prepared binding. Source, boot-helper, fixture, prepared-module, and
compiler checks run again after execution. Every loaded seed must still match
its saved digest. The result includes each cold comparison's predecessor,
allowance, and complete successor digest; changing a loaded implementation
requires rerunning the gate.

## What this qualification covers

These are source-pinned finite conformance programs for the selected static
wasm32 Linux ABI. They establish the recorded user-entry boundaries, simple
integer signal handlers, nested syscalls and interruptions, and the exact fixed
replacement applications. The [snapshot admission contract](WASM_NATIVE_ADMISSION.md)
bounds and validates the conditional image before constructing Wasm instances;
execution ancestry still requires the separate verified transition chain.
The [paged checkpoint gate](WASM_NATIVE_CHECKPOINT_PAGES.md) stores this same
canonical state in Chronolog CAS and compares a complete cold successor after
hydration. It still scans the full state to identify pages.

General signal-info/alternate-stack/TLS behavior, arbitrary received executable
admission, dynamic linking, arbitrary thread stacks, kernel preemption, multiple
logical CPUs, cross-engine qualification and the production work/time/input-cut
mapping remain separate gates. Neither conformance run by itself grants a
native-Linux reducer profile.
Full-image checkpointing and these debug configurations are qualification tools;
the result makes no production-throughput claim. Kernel patch licensing and
source correspondence are recorded in the
[source notice](../experiments/linux-wasm/entry-reentry-NOTICE.md).

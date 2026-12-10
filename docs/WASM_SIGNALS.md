# Linux user context and signals in a native continuation

This gate follows the [private-process scheduling test](WASM_PRIVATE_PREEMPTION.md).
It runs a real Linux timer interrupt while a freestanding Wasm program spins
without syscalls. Linux enters the program's alarm callback, handles a second
signal inside that callback, interrupts the callback's own CPU loop and finally
resumes the original computation. All three calls to user code share the same
image, memory, task and transition budget.

## What runs

The [source lock](../experiments/linux-wasm/context-source-lock.json) pins a
[debug overlay](../experiments/linux-wasm/context-kernel.patch) on top of the
previously audited [preemption patch](../experiments/linux-wasm/preemption-kernel.patch).
The [build](../experiments/linux-wasm/kernel-context-build.mjs) verifies the
base, intermediate and final Git trees and builds outside the source tree.
It checks the *effective* configuration: the architecture advertises user
context tracking, Linux forces it on, and tree RCU, RCU extended quiescent
state debugging, generic entry/IRQ entry, periodic user accounting and POSIX
timers are present. Lockdep, PROVE_RCU, DEBUG_ENTRY and TRACE_IRQFLAGS are
absent in this build. The earlier baseline and scheduling kernels retain
their original source and artifact hashes.

Assertions in the kernel itself check that Linux sees user mode with RCU
quiescent and IRQs enabled before a user-originated kernel entry and after
its return. They check kernel mode with RCU watching during syscall, interrupt,
scheduler and signal processing. Hard IRQ checks inspect the actual register
pointer, user origin, both non-syscall sentinels, interrupt nesting and disabled
IRQs. The timer path counts ticks that advanced the interrupted task's user
time. Scheduling is checked outside interrupt context with IRQs disabled.

The single-CPU debug image keeps counters in its own linear memory. The
fixture verifies their location on a separate untransformed instance, then
reads them from the suspended machine image. Calling an extra export on a
suspended instance would change the very state under test.

## Delivery and replay

The [raw C program](../experiments/linux-wasm/signal-probe.c) imports only
linear memory and `linux.syscall`. Its private child sends itself SIGTERM
with the default disposition. The child cannot reach the instruction following
`kill`; the parent must observe termination by signal 15 through `wait4`.

PID 1 installs handlers via `rt_sigaction`, arms a one-shot `ITIMER_REAL`
and spins. Linux delivers SIGALRM on return from a user interruption. The
handler reads the blocked mask, calls `getpid` and `gettid`, then sends
SIGUSR1 to that thread using `tgkill`. The nested handler runs before that
syscall returns. It also calls Linux and reads the mask. The expected low
mask word is 8192 inside SIGALRM, 8704 inside SIGUSR1, 8192 after SIGUSR1
and zero in the interrupted program. The port uses synchronous Wasm
callbacks with Linux mask save/restore; this fixture does not emulate a
native CPU signal frame.

The handler's second loop increments a volatile word exactly 16,384 times.
A pending outer IRQ cannot consume this user work when it returns. Each
interrupt reserves the current slice at entry and records the task, image,
kernel exec count, monotonically issued event ID and cumulative task work.
The meter charges the callback against a fresh slice. Rewind reconstructs
outer frames first; returns acknowledge the corresponding innermost event
once. The call-free application loop must resume after both callbacks,
under its restored mask.

The [gate](../experiments/linux-wasm/kernel-signal-continuation.mjs) compares
the complete predecessor and successor bytes of retained versus fresh
instances inside each callback, inside a nested interrupt and before returning
to the main loop. It separately rejects a changed active signal, a missing task
preemption entry, a missing meter reservation, a wrong predecessor digest and a different execution
policy. A second run starts at the armed checkpoint with a different sequence
of executor allowances. At fixed *guest user work* it must reproduce the
whole guest projection, task account balances, kernel/user/host work, trace
and counters. Administrative snapshot and restore charges depend on the
number of checkpoints and are compared only for identical predecessors and
allowances.

A separately booted control reaches the same armed state and receives more
user work, with the same automatic machine pauses but no user IRQ dispatch.
The alarm must remain undelivered while the application spins. Guest time
here advances by one logical millisecond per clock read; no wall-clock timer,
executor pause or test callback injects the signal.

## Observed cuts

The [recorded run](../experiments/linux-wasm/signal-observed-result.json)
captures the guest and meter state at these original user instruction polls:

| Paid user work | Linux and application state |
| ---: | --- |
| 50,006 | Child status 15, timer armed, 4,528 spins, no user interrupts |
| 100,149 | IRQ 2 has entered SIGALRM after 9,077 spins; the callback's first marker store is still ahead |
| 100,205 | Linux enters SIGUSR1 from the handler's `tgkill` syscall |
| 150,065 | SIGUSR1 has returned. The outer handler has completed 6,644 iterations and its next task slice is due |
| 200,015 | The inner IRQ has returned, the outer IRQ remains reserved and handler work has advanced to 13,304 |
| 300,002 | Both masks have been restored and the application is running again |
| 400,002 | 22,110 post-handler iterations, seven balanced IRQ entries/exits, four timer IRQs and four user tick advances |

The host can stop inside the nested IRQ with both events 2 and 3 outstanding.
Replay acknowledged 3 and then 4 before returning from SIGALRM and acknowledging
2. Four fresh-instance transitions reproduced their entire retained successors.
The alternate executor reached the same six later cuts in 83 transitions from
the armed checkpoint. With user interruption disabled, 38 transitions after
arming reached 410,003 paid user work and 37,255 spins without either handler.

## Reproducing the run

Use Node 24+ and the Linux x86-64 source build and `--built-kernel` probe in
the [experiment README](../experiments/linux-wasm/README.md). Set
`BASE_WORK` to that work directory, `WASI_SDK` to the extracted SDK 25
directory (keep the matching `.tar.gz` alongside), and `CONTEXT_WORK` and
`SIGNAL_WORK` to separate directories outside the repository. Use a clean
`CHRONOLOG_SOURCE` checkout of `werg/chronolog` at the revision below with
`pnpm install --frozen-lockfile --ignore-scripts`. From the OS repository:

```sh
node experiments/linux-wasm/kernel-context-build.mjs \
  --work "$CONTEXT_WORK" --base-work "$BASE_WORK" --sdk "$WASI_SDK"
node experiments/linux-wasm/kernel-signal-fixture.mjs \
  --work "$SIGNAL_WORK" --kernel-work "$CONTEXT_WORK" \
  --base-work "$BASE_WORK" --sdk "$WASI_SDK"
node experiments/linux-wasm/compiler-provenance.mjs \
  --root "$CHRONOLOG_SOURCE" --expected-rev 41ab2a51bc6600a7794e0bd9dd0a4dc5233b00bc \
  --output "$SIGNAL_WORK/kernel-auto-compiler-provenance-result.json" --mode record
node experiments/linux-wasm/kernel-signal-continuation.mjs \
  --work "$SIGNAL_WORK" --chronolog "$CHRONOLOG_SOURCE" \
  --binaryen "$CHRONOLOG_SOURCE/node_modules/binaryen/index.js" \
  --compiler "$CHRONOLOG_SOURCE/tools/prototypes/compile-native-wasm-continuation.ts"
```

By default the build stages both patches in a fresh clone. The optional
`--context-source` accepts only a checkout of the same base commit with
the exact final patched tree already staged and no other files or edits.
It still uses fresh generated headers, host tools and build output. The
fixture binds the exact kernel and application, configuration, C source,
initramfs, build recipes and custom section digests. The gate rechecks the
compiler, prepared programs and state inventories before recording
`signal-continuation-result.json`. The full checkpoint stays outside Git.

## Scope

This is one single-CPU execution prefix for the static Wasm32 Linux callback
ABI. It does not establish arbitrary signal dispositions, signal stacks,
SA_SIGINFO, saved PC/SP or ucontext semantics, syscall restart behavior,
ptrace, rseq, general TLS, SMP, replacement exec, a production virtual clock,
or acceptance as a native Chronolog reducer. The debug assertions and
counters are qualification instruments, not performance measurements.

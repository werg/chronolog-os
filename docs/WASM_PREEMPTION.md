# Transparent logical preemption: native Linux qualification

**The source-built shared-memory and private endless-parent gates passed.**
The separate [tracked-entry and reentry gate](WASM_NATIVE_REENTRY.md) extends
the same boundary to nested signal handlers and distinct executable images.
The baseline automatic-continuation experiment
establishes bounded execution and portable suspension of the selected kernel and C
application. The separate source patch compiles and exports `interrupt_user`. The shared
adapter now drives this entry from persistent logical task slices and preserves its nested
kernel continuation. Source builds, individual runtime fixtures and full architecture
qualification remain distinct claims.

## Completed source/build prerequisite

The [source lock](../experiments/linux-wasm/preemption-source-lock.json),
[kernel patch](../experiments/linux-wasm/preemption-kernel.patch),
[build recipe](../experiments/linux-wasm/kernel-preemption-build.mjs) and
[observed build record](../experiments/linux-wasm/preemption-kernel-observed-result.json)
identify a separate experimental kernel. The recipe verifies the base and patched Git trees,
rejects extra tracked/untracked/ignored source changes, and uses fresh source, SDK extraction
and output directories. It validates the generated module and embedded section inputs before
publishing the build result. Pinned compiler/generator identities and observed GCC/Make
versions are recorded; a completely pinned base host environment and independent
reproduction of this patched kernel remain open.

| Identity | Observed value |
| --- | --- |
| Base Linux commit | `9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5` |
| Patched source tree | `01ec3d7aba8e28e8a7216c2ec26786faabc4f5e9` |
| Patch SHA-256 | `ab10547fb6ae2879d540c10c64fbd1536bce8670952fec35a7ba83cc555878b2` |
| Kernel SHA-256 | `d7d32fe57c616b51d50317eb165fd64cc8679579e16b30793a7dad1cad55fd3c` |
| Kernel size | 5,897,157 bytes |
| Effective user context tracking | Disabled in this original build; the [separate debug kernel](WASM_NATIVE_REENTRY.md) enables forced tracking. |

Source review resolved two entry-ordering issues before compilation: the RCU fallback now
runs with IRQs disabled, and the incoming syscall number/restart state are installed before
generic trace/audit entry. Compile-time assertions bind the host-visible task layout. These
checks establish source/build properties, not executed scheduling or signal correctness.
The patch and added kernel source carry the [Linux license notice](../experiments/linux-wasm/preemption-kernel-NOTICE.md).

## Resumable runtime integration

The [native quantum implementation](WASM_NATIVE_QUANTA.md) extends the same automatic
adapter and upstream bytecode compiler used by the baseline fixture. It has one imported
hard fuel ledger for every kernel/user instance and one persistent task-slice account per
user context. The source-only upstream work helper tracks the existing instruction costs;
it does not introduce another guest meter. Restoration and snapshot work charge the hard
budget without spending the soft machine allowance.

A user poll with an exhausted slice calls the published `interrupt_user` export. The host
checks Linux CPU ownership, `current_task`, the kernel's actual USER-context byte and the
executable generation before creating the event. The saved frame binds task, host image,
kernel `exec_count`, event number, user-work position and dispatch phase. Rewind reenters
that frame before completing the inner automatic or atomic-wait leaf. Only the true
return-to-user postlude acknowledges the slice. An interrupt opportunity can return
without switching tasks: due timer work and the Linux scheduler decide when to switch.

The first runtime fixture uses `CLONE_VM` parent/child contexts and a finite shared-memory
handshake whose wait loops contain no syscall or explicit yield. Its gate compares
different machine checkpoint allowances, exact fresh-instance successors, pending user
slices, nested kernel pauses and a parked scheduler frame. Original mutable globals,
weighted depth, shared-memory identity and pending host state belong in those comparisons.
A separately bound dispatch-disabled machine retains automatic pauses but must fail to
complete the handshake within a fixed logical-work bound. The source, ABI, fixture and
result are separate from the stronger private-memory endless-parent gate below.

The runtime remains a conditional executor over audited code. The
[received-state admission contract](WASM_NATIVE_ADMISSION.md) verifies a bounded
state inventory before reconstruction but does not establish the state’s ancestry.
Signal callbacks, replacement exec and forced context-tracking validation use
separate [source-pinned profiles](WASM_NATIVE_REENTRY.md).

The [runtime observation](../experiments/linux-wasm/preemption-observed-result.json)
records the passed gate and exact consumed source/compiler identities:

| Check | Observed result |
| --- | --- |
| CPU-only dependency | Child spun 13,332 times before the handshake completed; the parent received Linux exit status 7 and powered off successfully. |
| Interrupt frames | Two entered, two returned, two acknowledgments; all belong to the child task. The parent's spin counter stayed zero, so this is not the endless-parent test. |
| Machine schedules | `[16384, 32768, 8192]` gave 147 pauses; `[32768, 12288]` gave 125. Complete guest projection and per-task work/slices matched. |
| Fresh restoration | Seven retained/cold successor comparisons matched exactly, including nested interruption and scheduler-wait paths. |
| Disabled entry | 529,298 user units, exceeding the successful reference's 200,114; the parent-ready/result fields remained zero. |
| Aggregate hard failure | A separately bound 63,167,642-unit cap supported valid boot/spinning, then failed without a successor. Capture/advance rejected the failed candidate; the saved predecessor resumed successfully. |
| Historical refusal checks | The original run rejected a missing frame, a changed host image, a repeated event, a changed kernel exec generation and a cleared USER-context byte. |

The current shared-memory gate exercises ordinary frame, event and image
metadata refusal. Its results explicitly mark the two saved-kernel-memory
controls as unrun. The original observation is preserved verbatim; the new
tracked-entry results rely on positive Linux execution.

The subsequent [private-process gate](WASM_PRIVATE_PREEMPTION.md) closes the
stronger finite-prefix case below. Its parent advances while its private child
is incomplete, the child exits through Linux, and the parent advances afterward.
It observes the same 11 semantic user-work cuts under three machine schedules,
with seven exact cold successors and 49 completed Linux interruption returns.
The interruption-disabled control fails the complete ordering predicate despite
receiving more user work. See the [generated observation](../experiments/linux-wasm/private-preemption-observed-result.json).

Different machine schedules legitimately have different image-work totals and
checkpoint roots. The exact-successor claim uses the same predecessor and allowance;
the cross-schedule claim uses the complete guest projection and scheduling state.

## The missing boundary

All upstream kernel references below identify the unpatched Tombl/Linux commit
`9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5`, the source used by the existing probe.
Descriptions of missing source behavior refer to that base. The separate
candidate addresses the entry paths; the fixed programs above qualify the
specific runtime paths they execute.

In [the Wasm IRQ implementation][irq], `trigger_irq*` only queues pending bits.
`wasm_timer_check()` explicitly describes delivery as cooperative: a task that does not
reenter the kernel cannot be preempted. `run_irq()` supplies a static, zeroed `pt_regs`, so
`user_mode(get_irq_regs())` is false. This affects both [tick accounting][tick] and [RCU's
recognition of user execution][rcu].

The architecture selects `ARCH_NO_PREEMPT`; the observed configuration uses `PREEMPT_NONE`,
`HZ=100`, and `NO_HZ_IDLE`. That does not prevent scheduling on return to userspace: the
generic [exit-to-user work loop][entry] calls `schedule()` when the task has a rescheduling
flag. The missing operation is a correct user interrupt entry and exit around that work, not
an application `sched_yield()`.

## Minimal source interface

The candidate adds one task-instance export, `interrupt_user(void)`. Only the canonical
executor may call it, from a live user-module instrumentation poll for the task and executable
generation currently running on the logical CPU. An arbitrary kernel poll must not use this
entry. Host execution can still stop inside kernel code without asking Linux to switch tasks
at that point.

| Source area | Candidate change; execution still requires qualification |
| --- | --- |
| `arch/wasm/kernel/irq.c` | Add the user-only entry; factor pending-bit draining so a user interrupt uses its actual saved context instead of the dummy kernel context. |
| `arch/wasm/kernel/process.c` | Establish initial and callback-clone user entry explicitly; handle an entry returning to the kernel with the matching transition. |
| `arch/wasm/kernel/syscall.c` | Make the saved-register meaning and return-to-user contract consistent with the new entry. Preserve syscall-specific exit work. |
| `arch/wasm/kernel/signal.c` | Distinguish an interrupted syscall from ordinary user execution before deciding syscall restart; preserve nested register frames. |
| Architecture entry helpers | Centralize the user/kernel boundary discipline and assertions; do not infer execution mode from stale syscall fields. |
| Probe host adapter | Preserve a resumable poll-dispatch frame, a persistent guest-slice policy, and executable-generation checks; qualify each supported runtime fixture. |

The intended user-interrupt sequence is:

1. Validate task identity, logical CPU ownership, user execution origin, and image
   generation. Save the task's previous `pt_regs` and `exec_count`.
2. Install a non-syscall user context: `user_mode=1`, an explicit invalid syscall
   number/cause, no return value that could be interpreted as `-ERESTART*`, and
   `restart_syscall_nr=-1`. Define the sentinel contract in one place.
3. Disable simulated IRQs and call `irqentry_enter_from_user_mode()`. Deliver due
   timer/pending interrupts with the real user register context, `set_irq_regs()`,
   and the `irq_enter_rcu()` / `irq_exit_rcu()` discipline after entry established
   RCU state. Preserve the previous IRQ-register pointer.
4. Call `irqentry_exit_to_user_mode()`. Its TIF loop may schedule another task,
   deliver a signal, or terminate this task. A scheduler wait can suspend the
   complete kernel → user → kernel call chain.
5. On a genuine return to the same executable generation, restore the enclosing
   register context and finish the architecture's return-to-user discipline.
   An exec or task exit must retire the old continuation instead of returning.

The sequence describes the candidate's intended contract, not an execution result. In particular, the base
`arch_local_irq_restore(ENABLED)` drains pending IRQs. Reenabling after the generic exit must
not accidentally run a kernel-mode dummy handler while context tracking already says USER.
Define a final flag-restoration operation and drain ordering appropriate to the single
executor. Consume an expired timer deadline once; injecting an IRQ early or retaining the same
expired deadline can change semantics.

Use the explicit user-only [generic IRQ entry helpers][irqentry]. The generic kernel-mode exit
path can inspect `regs_irqs_disabled()`, whose Wasm implementation currently calls `BUG()` in
[ptrace.h][ptrace]. Kernel preemption is a separate gate.

## User mode is a boundary contract

`pt_regs.user_mode` describes the saved origin of an interruption. It should not also serve as
the host's current execution-mode flag. The host knows which module and resumable frame it is
executing; the kernel must maintain its own entry state.

| Boundary | Required behavior |
| --- | --- |
| Initial exec → `_start` | Process pending return-to-user work, establish USER context, then invoke the executable. Unpatched `task_entry_inner()` calls `wasm_user_call()` directly. |
| Callback clone → child entry | Establish the same contract; unpatched `copy_thread()` zeroes child registers. A copied memory is not an initialized entry context. |
| User → syscall → user | Pair generic entry with syscall exit work exactly once. Nested calls must not erase the enclosing interruption's saved registers. |
| User poll → IRQ → user | Use the non-syscall context and IRQ exit path; never manufacture a syscall or restart the previous one. |
| Kernel → signal callback → kernel | Pair the explicit transitions around the callback, including nested syscalls and interrupts. Preserve masks and active siginfo state. |
| Exec or exit | Retire old-image frames and private control state; prevent all postludes that would resume the old image. |

These requirements follow from the current [process entry][process], [syscall
wrapper][syscall], and [synchronous signal callback][signal] code. The syscall wrapper already
checks `exec_count` and requests an unwind after exec. Its source also documents leaked
enclosing kernel shadow-stack frames when exec occurs in a signal handler. A complete
replacement must retire those frames too.

## Deterministic slices and resumable dispatch

A guest slice is a pinned number of logical user-work units, independently of the host's soft
execution budget. Persist each process's work counter, next slice, and the canonical interrupt
event/phase. Choose and bind a virtual-clock mapping and timer-deadline policy. Changing host
checkpoint frequency must not change guest interrupts, virtual time, scheduling choices, or
application results. No application yield call, external client tick, or fact per logical
slice is required: these transitions derive from the prior state and fixed execution policy.

The poll import uses a resumable frame containing at least task ID, image generation, event
ID/cause, dispatch phase, and any deferred postlude. During rewind it must recreate the nested
IRQ invocation until reaching the actual saved wait or automatic-stop leaf. Treating every
rewound poll as that leaf is insufficient when the poll itself entered an IRQ handler that
later blocked. The adapter now distinguishes the outer interruption frame from the leaf.

Charge the original user block and event creation once. Do not redeliver the interrupt or
repeat postludes during Asyncify unwind/rewind. Preserve `activeInvocation` independently of
the task that now owns the CPU: `__switch_to` transfers ownership before the outgoing
invocation reaches its wait. Never start an unrelated kernel export over an unrewound saved
stack in the same instance.

## Discriminating finite-prefix fixture

The [private C fixture](../experiments/linux-wasm/private-preemption-probe.c) uses
the raw Linux ABI and private-memory callback clone. The parent clones one
child, checks the result, then enters an endless unsigned-integer loop that updates a volatile
counter. After entering that loop it makes **no calls**. The child performs a finite CPU
workload spanning several logical guest slices, stores an observable completion marker, and
invokes `exit(7)`. Neither loop contains an application yield, sleep, syscall, or explicit
polling function. Compiler-inserted instrumentation provides the interruption points.

The gate must establish this sequence at a deterministic finite prefix:

1. The parent's loop counter has advanced while the child is still incomplete.
2. The child makes further progress and exits through Linux while the parent
   remains in its call-free loop.
3. The parent subsequently advances again; its private data remains distinct.
4. A continuation captured inside IRQ → `__switch_to` restores into fresh
   instances and produces the same subsequent state as retained instances.

The first condition prevents a false positive: clone's syscall-exit scheduling could run a
short child to completion before the parent starts spinning, even without transparent
preemption. Disable user IRQ dispatch while retaining automatic host suspension as a negative
control; the complete predicate must then fail within the same bounded experiment.

Compare a fixed logical-event prefix and phase across several host budget schedules, not a
fixed number of host transitions. Compare guest memories, task/image identities, clock state,
instruction accounting, interrupt ordering, and resumable frames. Also reject a missing
dispatch frame, changed image generation, duplicate event, and hard-cap failure publishing a
successor.

## Completion gates and remaining ABI work

The remaining work is ordered by uncertainty, with completed prerequisites last:

- [x] Extend the implemented resumable user-poll → IRQ → scheduler integration to
  the private-memory endless-parent finite-prefix test and its dispatch-disabled control.
- [x] Match that stronger fixture's fixed logical-event prefixes across machine
  budgets and fresh restores, preserving private memory and continued parent progress.
- [x] Qualify effective user-context tracking, IRQ/RCU entry checks, nested
  signal callbacks and default SIGTERM in a [separate debug build](WASM_SIGNALS.md).
- [ ] Complete exec/exit retirement for arbitrary supported interruption points.
- [x] Qualify effective user-context tracking and IRQ/RCU entry checks in
  [separate debug builds](WASM_NATIVE_REENTRY.md), including nested handler
  returns and replacement of the old image from inside a handler. The distinct
  replacement executable exits through Linux and the parent keeps running.
- [ ] Qualify the complete runtime cost profile and execution ancestry beyond
  [conditional snapshot admission](WASM_NATIVE_ADMISSION.md).
- [x] Pin and independently review the kernel entry patch and its complete source tree.
- [x] Build the separate kernel with the pinned SDK; verify its export, source cleanliness,
  artifact identity and custom sections. Reproduce the exact artifact from fresh source,
  SDK extraction and output directories. Preserve baseline prepared bytes and guest
  behavior, and retain its earlier revision-bound CI evidence.
- [x] Execute the finite shared-memory CPU-loop handshake through real Linux
  interruption, with persistent task slices and once-only completed-return postludes.
- [x] Match seven complete retained/cold successors and two machine-pause schedules,
  including nested interrupt pauses and an actual parked scheduler frame.
- [x] Reject missing frames, duplicate events and changed host image generations.
  A work-matched dispatch-disabled control remains stalled.
- [x] Exhaust a separately bound aggregate cap after valid progress, reject all
  publication and further use of that candidate, and resume the saved predecessor.

The original scheduling kernel does not select `HAVE_CONTEXT_TRACKING_USER`.
Adding `CONFIG_CONTEXT_TRACKING_USER_FORCE=y` to a fragment alone would not
establish support. The [signal gate](WASM_SIGNALS.md) builds a distinct
kernel with the architecture capability and [forced user tracking][tracking].
It checks the effective configuration, Linux USER/KERNEL and RCU state,
hard IRQ nesting, user tick accounting, scheduler entry and handler reentry.
Lockdep-dependent checks are absent on this configuration.

The original CPU-loop fixtures still exclude signal delivery and replacement
exec. The separate signal gate covers timer delivery to a call-free loop,
nested syscalls and signals, logical interruption of the handler, and default
termination. Alternate signal stacks, usable saved PC/SP, ptrace and general
ucontext/rseq support require separate evidence.

The [reentry profiles](WASM_NATIVE_REENTRY.md) also exercise replacement of
a running image from a nested handler with a separate pair of debug kernels.

[irq]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/irq.c
[tick]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/kernel/time/tick-common.c
[rcu]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/kernel/rcu/tree.c
[entry]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/kernel/entry/common.c
[irqentry]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/include/linux/irq-entry-common.h
[ptrace]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/include/uapi/asm/ptrace.h
[process]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/process.c
[syscall]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/syscall.c
[signal]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/signal.c
[tracking]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/kernel/time/Kconfig

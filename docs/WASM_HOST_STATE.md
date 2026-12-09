# Host state for portable native Linux/Wasm continuations

This document defines the **remaining host-adapter contract** for the selected
native Linux/Wasm port. It is a source audit and implementation checklist, not a
claim that the complete contract is implemented. The successful kernel and musl
boot probes are described in [WASM_KERNEL_SPIKE.md](WASM_KERNEL_SPIKE.md).
The bootstrap, atomic-wait, four-task-handoff and native C `wait4` experiments
isolate earlier boundaries; they do not establish the full signal, replacement
exec, shared-clone and device contracts.

The audited sources are Tom Stokes's distro/runtime at
`77a4594f5f712d4ed71d99d1d8dea1eb78edb03b` and its Linux source pin
`9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5`. Source links below identify those exact
versions. Changes to either version require reviewing this inventory again.

## The state boundary

A portable continuation must reconstruct the machine's next observable action
from content-addressed state and its declared inputs. A live JavaScript closure,
worker, promise, or native Wasm stack cannot be an unstated dependency.

The selected port has one shared kernel memory, separate user address-space
memories, and several kernel instances with instance-local mutable globals.
Tasks can share a user memory while still having different instances and entry
state. Consequently, a single canonical machine transition must account for
all state that the selected logical process quantum touches. Per-process quantum
numbers can be part of that machine state. Saving only the currently running
process's user memory is insufficient.

| State layer | Required representation |
| --- | --- |
| Code | Original kernel/user module bytes, transformed module bytes, their content hashes, and the pinned transform, continuation ABI, feature profile, and cost model. A `WebAssembly.Module` object is only a disposable compiled cache. |
| Memory topology | Stable memory IDs, current and maximum page counts, address width, shared-memory attributes, bytes, and instance-to-memory bindings. Preserve aliases: two threads sharing a memory must restore the same memory object. |
| Wasm instances | Stable instance IDs; mutable globals; control-stack state; table/segment state when supported; linkage to the correct kernel instance and user image generation. Immutable tables can be reconstructed only when the supported-module audit proves that sufficient. |
| Host control | Explicit host frame kinds, arguments, phases, pending return values, entry mode, and cleanup obligations. A list of active Wasm instances alone does not capture JavaScript post-call behavior. |
| Scheduling | Task lifecycle, logical CPU ownership, runnable order, pending wait records, ordered wake/IRQ/callback inputs, and child creation phases. |
| Host services | Program-loader staging, device adapter state, deterministic clock/entropy state, buffered outputs, effect intents, and the input position consumed by this transition. |

The instance distinction is material: the kernel stores `current_cpu`,
`current_task`, and `thread_done` in Wasm globals while `current_tasks[]` lives in
shared kernel memory. Restoring memory without each instance's globals changes
the task identity seen by the kernel.
([kernel globals][kernel-globals])

As described in [WASM_SCHEDULER.md](WASM_SCHEDULER.md), this state can be a chain of
bounded derivation results. A new accepted fact is not mandatory for each
derivable quantum. External inputs, non-derivable choices, shared-state adoption,
and authorized effect release still require the appropriate recorded boundary.
A supervisor must continue runnable work even when no new input fact arrives.

## Worker state that currently lives in closures

The following inventory comes from the selected [worker implementation][worker].
It identifies semantic obligations; it is not a requirement to serialize the
upstream implementation verbatim. Prefer removing worker-specific protocols
when a single canonical executor can perform the same operation directly.

| Existing value or closure | Portable representation or boundary rule |
| --- | --- |
| Initial `fn`, `arg`, `vmlinux`, kernel `memory`, and `user` | A task bootstrap record with a kernel-instance ID, table entry index, argument bits, user-image ID, and explicit memory bindings. Record whether bootstrap/preparation has already completed. |
| Current `context` and `instance` | Current user-image generation, module identity, user-memory ID, exact maximum pages, and user-instance ID. Old generations may remain referenced by active frames during exec. |
| Captured `parent` and `prepare()` | Preserve preparation status and the existence of an inherited user context. After bootstrap, the original object can be normalized away only after accounting for active frames and lifecycle references. |
| `call_entry` | An explicit entry variant: `_start`, or clone callback with table index and argument. A JavaScript function closure is not the serialized form. |
| `pending_module_bytes` | The exact allocated staging bytes, or equivalent canonical zero-initialized storage plus all writes, while an exec is being assembled. Preserve the presence/absence distinction. |
| `pending` | A validated but not yet installed image, including module bytes/ref, allocated memory, maximum pages, and its installation phase. |
| `siginfo_copy_results` | An ordered stack with one nullable result per nested `SA_SIGINFO` callback. Preserve which frame owns each slot. |
| `get_kernel_instance()` | A stable binding to this task's kernel instance, including through nested user→kernel calls. Table entries resolve against that instance's globals. |
| Spawn `MessageChannel`, forwarded-init listener, and `user_copy_status` | Remove the transport and acknowledgment handshake when one executor owns both memories. Preserve one child creation, a coherent copy or shared-memory binding, and the parent's single return value. |
| `HALT_USER` and `HALT_KERNEL` | Explicit control outcomes with different semantics: image replacement, task/machine termination, ordinary return, guest failure, and resumable yield. |
| Endpoint messages and callbacks | Remove internal worker messaging. Operations that remain deferred become ordered machine events addressed to stable task/instance IDs. Browser delivery order must not silently choose the canonical result. |

The kernel/user linkage is particularly simple but still crosses instance
boundaries: user `linux.syscall` links directly to the kernel export, while
`linux.copy_siginfo` passes through a JavaScript wrapper. The wrapper calls the
kernel and then updates the current signal-result slot. That postlude must run
exactly once after the nested call actually completes. Instrumentation or wrapper
dispatch must track the active instance chain without changing the user ABI.
([worker][worker], [syscall entry][kernel-syscall])

### A soft yield is not a return or an exception

Asyncify can temporarily return through JavaScript while unwinding Wasm frames.
The upstream worker has several postludes that would be wrong at that moment:

- `call_start()` throws if `_start()` returns.
- The clone callback warns if the entry function returns, and the enclosing
  `user.call()` loop would call the entry again.
- `user.call()` catches `HALT_USER` and restarts the new image; other ordinary
  exceptions are reported as user failure before returning to the kernel.
- `call_siginfo_handler()` always calls kernel `clear_siginfo()` and pops its
  host result slot in a JavaScript `finally` block.

The adapter needs an explicit resumable host frame around these operations. On a
soft yield it preserves the frame and defers the postlude. On real completion or
an intentional non-local exit it performs the appropriate cleanup exactly once.
Throwing a new exception through unchanged upstream handlers is not a complete
replacement: they can classify it as failure or execute cleanup while unwinding.
([worker][worker])

A useful internal frame vocabulary is `user-entry`, `clone-entry`,
`signal-callback`, `siginfo-callback`, and `copy-siginfo-result`, each with a
callee-instance ID and a phase such as awaiting result or performing cleanup.
These are proposed implementation concepts, not public APIs currently exposed by
Chronolog.

Moving these operations into an explicit dispatcher, or into instrumented Wasm,
can remove the original JavaScript loops and their closures. Preserve the guest
entry/return/cleanup semantics, rather than the old loop's representation.

## Exec and compilation

The selected loader streams a file through `compile_begin`, repeated
`compile_write`, and `compile_end`, prepares arguments, commits Linux's new exec
state, then invokes `user.instantiate(true)`. The worker promotes `pending` to the
current context and creates the new instance. The kernel increments `exec_count`
and publishes `context_mm` after instantiation. The exported syscall detects the
changed count and invokes `user.unwind`, which abandons the replaced user frames
and restarts `_start`.
([binary loader][kernel-binfmt], [worker][worker], [syscall entry][kernel-syscall])

This creates two distinct requirements:

1. **Preserve loader progress.** Between loader imports, staging bytes and a
   pending image are ordinary machine state. `compile_end` currently discards
   its staging reference and retains only a compiled `WebAssembly.Module`; a
   portable adapter must retain the code's content identity and retrievable
   bytes. Bound executable size and compilation work. Either finish a host
   compilation operation atomically, or represent its phases explicitly; do not
   checkpoint an opaque compiler promise as if it were guest state.
2. **Preserve image replacement semantics.** After promotion, old user frames
   can still be active beneath the syscall. Retain the old image generations
   referenced by those frames until the intentional discard, or establish an
   audited atomic promotion/discard boundary. Resumption must never return into
   the replaced image or run its old syscall continuation a second time.

The current syscall source explicitly notes an additional limitation: a
successful exec inside a signal handler abandons outer kernel frames without
reclaiming their shadow-stack space, and suggests a fresh worker to retire that
stack. A portable lifecycle adapter must test repeated signal-handler exec and
give these abandoned frames an explicit retirement rule. Merely serializing the
upstream state would preserve this existing leak.
([syscall entry][kernel-syscall])

Host resource choices also need normalization. The current allocator halves the
requested memory maximum after a host `RangeError`; loader allocation failures
become guest `ENOMEM`, and compile/validation failures can become `ENOEXEC`.
A deterministic profile must choose memory limits and Wasm features explicitly.
An executor unable to provision that profile must fail the execution attempt;
its transient resource pressure must not silently select a different guest
memory maximum or program result. Deterministic guest budget exhaustion can have
an explicitly defined guest-visible outcome.
([allocator and ABI validator][wasm], [worker][worker])

## Simplify worker protocols instead of preserving their transport

The recommended architecture has one canonical executor owning the kernel
memory and a registry of every process memory. Host workers may eventually run
independent derivations as an optimization, but their message delivery and native
stacks do not define guest semantics. This allows substantial simplification.

| Legacy mechanism | Preferred replacement | Invariant that must survive |
| --- | --- | --- |
| Worker spawn plus direct/forwarded `MessagePort` initialization | Allocate a task/instance record and enqueue its declared entry. | Exactly one child with the correct arguments, TLS, lifetime, and memory bindings. |
| Child-owned memory allocation, copy-status SAB, parent `Atomics.wait`, child acknowledgment | A bounded synchronous memory copy by stable memory ID, completed before publishing the child runnable. A later incremental copy needs explicit progress only if its size exceeds the chosen atomic-operation budget. | Coherent private snapshot, the correct maximum pages, distinct parent/child memory IDs, and a single success/failure return. |
| Owner-worker remote-memory mailbox, kick, claim, reply, and timeout loops | Refactor remote access to a bounded checked copy through the executor's memory registry. | Correct address space/generation, range checks, task/mm lifetime, access permissions, and Linux's returned byte count. |
| Worker termination and `HALT_KERNEL` exception | Explicit task/machine terminal state and resource retirement. | No further guest execution or stale callback writes after retirement. |
| `run_on_main` message | A dispatcher operation or queued callback with explicit kernel-instance affinity. | Correct ordering and correct instance-local globals. |

This is a proposed source/runtime refactor. The pinned kernel still implements
the worker protocols; the existing probes have not replaced them. Their current
invariants are useful evidence for testing the simpler implementation.

### Clone semantics

This port's clone ABI takes an explicit child function and argument. It does not
copy an arbitrary suspended caller stack to obtain POSIX `fork` semantics.
For `CLONE_VM`, the child shares user memory. Otherwise the worker copies the
entire user memory before acknowledging initialization. The kernel rejects this
copy mode when the address space has multiple users, because upstream workers
cannot stop them all to take a coherent copy.
([clone syscall][kernel-fork], [worker][worker])

A single executor can obtain a coherent snapshot by preventing concurrent guest
mutation during the bounded copy. It need not serialize the old message channel
or status word. Retain the existing multiple-user restriction initially, or
relax it in a separate tested change once the new architecture establishes the
required consistency. Either way, restore must not create two children, repeat
a completed copy, or accidentally share a private child memory.

### Remote memory access

The existing kernel stores remote requests in shared memory and asks the worker
owning the relevant user context to perform the copy. Its protocol is
`IDLE → PUBLISHED → CLAIMED → DONE → IDLE`; cancellation is permitted only before
claim. A claimed request retains a pointer to a requester-owned stack object and
buffer. The source assumes no scheduling, exec, or exit between claim and result
publication, and limits the copy to at most one kernel page. Parked tasks can
service requests without owning a logical CPU.
([remote access][kernel-remote])

These are consequences of owner-worker isolation, not a requirement for a new
single-executor architecture. Direct lookup of a stable memory ID and generation
can eliminate the mailbox, parked-owner service path, wait loops, and their
timeouts. Verify permission checks and the lifetime of the selected `mm` before
the copy; keep the copy and its returned byte count atomic. Exec must never make
an old image's memory satisfy an access intended for the new address space.

Until that refactor is made, a compatibility adapter must preserve the existing
claim/cancel/lifetime rules. It can keep claim→checked host copy→DONE atomic. A
more permissive adapter must retain the requester's continuation and forbid
retirement that invalidates a claimed request. This is a migration constraint,
not an argument for retaining the protocol permanently.

Memory-copy and futex imports are also host operations with mutation followed by
a return value. For example, `futex_atomic_op` updates a user word and then stores
the observed old value into kernel memory. Keep the whole operation atomic at
the initial continuation boundary, or record its completion explicitly. Rewind
must not repeat a completed read-modify-write.
([worker][worker])

## Waits, clocks, and callbacks

Lowering `memory.atomic.wait32`, `wait64`, and `notify` to a canonical scheduler
requires explicit wait records: memory ID, address, width, expected value,
timeout/deadline, waiting task and instance, operation token, and completion
phase. Preserve Wasm's distinct return values: `0` for notification, `1` when
the value is already different, and `2` for timeout. Check-and-enqueue must be one
ordered operation; notification order and the returned number of awakened
waiters must be derivable or declared inputs. A source-level scheduler refactor
may replace particular waits with more direct task-state transitions, provided
the corresponding kernel behavior is preserved.

| Kernel site | Existing dependency that the adapter must preserve |
| --- | --- |
| `task_entry_inner` | Waits on `running_cpu == WASM_CPU_PARKED`; a finite timeout can emit a diagnostic before retrying. |
| `__switch_to` | Publishes CPU ownership to another task, notifies it, services remote requests, and waits indefinitely until this task receives a CPU again. |
| `arch_cpu_idle` | Waits on the pending-IRQ summary; timeout causes a timer interrupt to become pending. |
| `cpu_relax` | Uses a short IRQ-summary wait while retrying a condition; its return value is ignored. |
| `__delay` | Requires a timeout result and calls `BUG_ON` for any other result. A generic injected notification is incorrect here. |
| Remote-memory request | Performs bounded waits while retaining its logical CPU and checking timers and request completion; a direct-copy refactor can remove this protocol. |

These sites are defined in [process.c][kernel-process], [irq.c][kernel-irq],
[time.c][kernel-time], and [remote_vm.c][kernel-remote]. The original implementation
reads the host clock through `get_now_nsec`; the proposed scheduler must supply a
declared clock model and accepted external wake inputs where needed. Process
quanta are logical work units, not wall-clock ticks. Waiting alone requires no
periodic durable entry or ephemeral update.

`run_on_main(fn, arg)` is another dispatch boundary: the upstream main thread
invokes the callback on its own kernel instance. The replacement needs the
correct instance affinity and explicit ordering when it defers the operation.
Virtio IRQ callbacks also target the main kernel instance. Executing either
callback immediately on whichever instance happens to be active would change
its globals and call context.
([machine host][machine])

## External services and lifecycle

The host currently obtains its boot entropy from `crypto.getRandomValues`, its
clock from `performance`, and a diagnostic stack trace from `new Error().stack`.
The latter writes host-specific text into kernel memory. Pin, derive, or record
these values as appropriate; diagnostics are not automatically harmless once
their bytes enter canonical state. The boot device tree, initramfs, CPU count,
memory limits, plugin configuration, and module section map are also explicit
bootstrap inputs.
([machine host][machine], [kernel imports][wasm])

Main-thread state includes the worker registry, boot-console closure state,
termination reason, first failure, and shutdown progress. Replace the worker
registry and promise machinery with task/lifecycle state where possible. Native
stream locks, promise resolution order, and worker teardown cannot decide the
canonical machine outcome. Console bytes and device writes should become
buffered outputs or effect intents. Ephemeral progress must not release
irreversible effects. Backend handles remain disposable implementations of this
state.

Devices require their own complete adapter contract. In the pinned runtime,
packed-ring available/used indices and wrap bits live in host objects;
queue validity, pending kicks, in-progress dispatch, queued completions, and IRQ
microtask coalescing also live outside guest memory. Descriptor buffers can be
private copies awaiting writeback. Device reset can wait for asynchronous work
before writing and notifying a guest completion word.
([queue implementation][virtqueue], [device implementation][device],
[bus reset][bus])

For each enabled device, preserve required ring state and retained data, replace
promise/microtask protocols with explicit transitions, give queues/generations
stable IDs, and route external responses through the input boundary. A late
completion from an old queue, process generation, or machine branch must not
mutate a restored successor. An initial no-device experiment may reject these
imports; that restriction must remain visible.

## Discriminating acceptance gates

The following gates deliberately cross the boundaries that a kernel-only wait
probe does not cover:

- **Nested control flow:** suspend a real user syscall and a reentrant
  kernel→signal handler→kernel call; restore fresh kernel and user instances at
  each boundary and compare complete state and outputs with uninterrupted
  execution.
- **Host postludes:** yield inside `_start`, a clone entry, and `copy_siginfo`;
  verify no premature entry restart, warning, guest failure, result-slot update,
  or signal cleanup occurs.
- **Signals:** nested `SA_SIGINFO` callbacks retain their distinct payload/result
  slots, saved registers, signal masks, and `active_siginfo` state. Yield before
  and after each cleanup and verify it occurs exactly once.
- **Exec:** suspend throughout compilation and image installation, then verify
  the old image never resumes after success. Repeat exec from a signal handler
  and verify stack/resource retirement stays bounded. Reject malformed or
  unsupported modules before the loader's point of no return.
- **Clone:** interrupt before and after the canonical copy/publication boundary;
  check private-memory isolation, shared-memory aliasing, callback arguments,
  TLS, and single child creation. If copying is incremental, test every progress
  phase. Compare supported clone behavior with the pinned worker-backed runtime.
- **Waits:** exercise immediate mismatch, notification, timeout, overlapping
  waiters, and unrelated notifications. Preserve returned wake counts and timer
  behavior. Exercise parked-owner remote progress if that protocol remains.
- **Remote copies:** compare direct registry copies with the existing protocol
  for valid ranges, invalid ranges, reads, writes, exec transitions, and task/mm
  retirement. Test reciprocal requests and cancellation if retaining the legacy
  protocol; never free its requester's stack while a claimed copy can use it.
- **Restoration:** check all mutable globals, memory growth, per-instance table
  bindings, start-function behavior, and passive-segment lifecycle for each
  accepted module class. The exact-kernel initializer audit does not establish
  arbitrary userspace-module support.
- **Host independence:** vary executor allocation conditions, compile-cache
  state, callback arrival order, and host clock. A fixed declared input sequence
  must produce the same successful result or a host execution failure, never an
  undeclared alternative guest result.
- **Effects and devices:** crash before and after each staged completion; reject
  stale queue/branch completions; replay without repeating released effects.
  Close/reset and diagnostic output need the same ordering discipline as data
  I/O.

The signal-state requirements above follow the kernel's synchronous handler
implementation, which saves interrupted registers and masks, temporarily
installs `active_siginfo`, and restores them on return.
([signal handling][kernel-signal], [thread state][kernel-thread])

The native C `wait4` experiment now covers reentry, private callback clone,
explicit resumable host frames, and exactly-once syscall postludes for its pinned
image. It also rejects a checkpoint with an omitted frame. The broader cases
above remain required before expanding the accepted native-Linux execution
profile; the fixture's hashes and internally generated snapshots do not provide
untrusted-module admission or computational ancestry.

[worker]: https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/packages/kernel/src/worker.ts
[wasm]: https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/packages/kernel/src/wasm.ts
[machine]: https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/packages/kernel/src/index.ts
[bus]: https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/packages/kernel/src/virtio/bus.ts
[device]: https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/packages/kernel/src/virtio/device.ts
[virtqueue]: https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/packages/kernel/src/virtio/queue.ts
[kernel-globals]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/globals.c
[kernel-process]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/process.c
[kernel-fork]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/fork.c
[kernel-binfmt]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/binfmt_wasm.c
[kernel-syscall]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/syscall.c
[kernel-signal]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/signal.c
[kernel-thread]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/include/asm/thread_info.h
[kernel-remote]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/remote_vm.c
[kernel-irq]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/irq.c
[kernel-time]: https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/time.c

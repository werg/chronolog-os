# Native Linux/Wasm: pinned candidate and executable probe

This spike selects **Tom Stokes's Linux/musl port as the next kernel candidate**.
It already provides the native kernel/userspace ABI, separate process memories,
and a substantial package-porting base. The remaining architectural work for
Chronolog is to replace its live worker stacks, blocking scheduler operations,
and external timing with bounded, reproducible transitions and portable
continuations. A successful native boot does not establish those properties.

The executable experiment is in [experiments/linux-wasm](../experiments/linux-wasm/README.md).
Its source pins and downloaded kernel hash are recorded in
[source-lock.json](../experiments/linux-wasm/source-lock.json). Third-party
checkouts, libraries, kernel images, and generated executables stay outside this
repository.
The checked-in [observation record](../experiments/linux-wasm/observed-result.json)
preserves the measured hashes, import surfaces, build result, and completed boot
checks independently of scratch files.

## What actually ran

Both application probes passed on Node 24.22.3 against **two kernel artifacts**:
the initial content-pinned upstream Linux 7.1.5 binary and a kernel subsequently
built locally from the pinned source with the existing SDK25. The JavaScript
host was generated from the pinned distro source. Applications and their child
processes executed Wasm instructions. No ARM, RISC-V, or x86 instruction
interpreter participated.

| Experiment | Built locally | Observed behavior |
| --- | --- | --- |
| Native ABI probe | A 1,708-byte freestanding C `/init` | Linux returned PID 1 and `ENOSYS` for an invalid syscall; a file survived write/close/reopen/read; an explicit callback child exited with status 7; `wait4` collected it; the child's global mutation left the parent's memory unchanged; Linux powered off. |
| Ordinary C and musl | Pinned musl static libc and `crt1.o`; a 40,978-byte init; the existing filter C source rebuilt into a 9,321-byte native-Linux executable | Normal `main(argc, argv)`, `malloc`, stdio, `posix_spawn` file actions, child `exec`, `waitpid`, and output verification worked. `/filter --upper` transformed the input through Linux files. Linux powered off. |
| ABI rejection | Existing checked-in WASI filter | The selected loader's import validator rejected the WASI module as a native-Linux executable. |

The native filter uses the **same C source** as the existing 11,727-byte WASI
fixture. Its source hash is
`585ddf7966ececc9ffb29c669af8ff46230fb62855a91086a000240f63af4531`.
Only its libc, startup objects, target configuration, and linkage changed. The
native ABI probe imports `env.memory` and `linux.syscall`; the musl-linked
applications additionally use the port's supported Linux imports. None imports
`wasi_snapshot_preview1`.

The recipe verifies the SDK compiler/linker/builtins hashes, source commits, and
kernel artifact hash. It rebuilds musl's static targets, compiles both programs,
constructs minimal initramfs archives, boots them, and checks guest assertions
and orderly machine termination. A boot timeout or missing marker fails the
command. These are integration probes, not a Linux conformance suite.

The SDK used here is the existing **WASI SDK 25.0 distribution of LLVM 19**.
That name does not force the resulting executable to use WASI: the recipe uses
`wasm32-unknown-unknown` code generation, the selected Linux musl, an imported
shared process memory, and explicit Linux syscall imports. The SDK's compiler
runtime supplies arithmetic helpers where required; its WASI libc is not linked.
The upstream distro's full build still pins a patched LLVM toolchain. **The
tested default kernel and static musl/application subset did not require a
patched compiler or linker.** This does not establish that the same replacement
toolchain builds every package or every kernel configuration.

### Source build and provenance

The local source build produced a 5,894,825-byte kernel with SHA-256
`eb32452d41c9c4389fcfdebe7dc1f8abc397e0cf8153f0f3c80c4b64d8bd77a2`.
It uses the exact selected kernel commit, SDK25 compiler/linker, and the port's
default configuration. The build timestamp, user, host, and version are fixed.
The recorded environment used GCC 14.2.0 for native build helpers and GNU Make
4.4.1. Bison, Flex, m4, bc, and WABT were extracted from content-pinned host-tool
packages into scratch without system installation.

The build recipes reject tracked changes and every untracked or ignored file in
their source checkouts. Kernel objects and host generators use fresh temporary
directories for each build; musl uses a fresh out-of-tree output directory and
sysroot. The recipes leave existing source and build files intact. Kernel
publication happens only after artifact and custom-section validation, and the
application probe rejects a build record from a different kernel recipe.
Unused Rust/BTF probes are fixed to unavailable rather than inheriting optional
tools installed on a host. These properties are recorded in the build evidence;
they do not pin the entire base operating-system environment.

There was one build-system workaround, rather than a kernel source patch:
the architecture's section-map recipe invokes `arch/wasm/scripts/sections.pl`
relative to the output directory despite that helper living in the source
directory. The recipe copies the exact pinned helper into generated output.
Compilation, linking, WAT conversion, section-map generation, and insertion of
the `.linux.sections` and `.linux.initramfs` custom sections then completed.
Both embedded custom sections are byte-checked against their generated inputs.

[kernel-build.mjs](../experiments/linux-wasm/kernel-build.mjs) records the source,
compiler/linker hashes, default configuration hash, helper hash, section hashes,
artifact hash, and host tool versions in `kernel-result.json`. The boot probe's
`--built-kernel` path checks that record and boots those exact bytes. This
establishes local source-to-artifact provenance. A fresh Ubuntu 24.04 CI runner
subsequently reproduced the exact audited kernel hash and passed both native
application boots plus bootstrap, wait and task-handoff restoration in
[run 48291903138](https://github.com/werg/chronolog-os/actions/runs/48291903138).
The [CI observation record](../experiments/linux-wasm/ci-observed-result.json)
binds its runner image, tools, job/head identities, matching hashes and retained
evidence artifact.
A fully pinned base build environment, broader kernel configurations, and the
upstream distro package test matrix remain separate gates.

The initial reference kernel was downloaded from a content-addressed-looking
public asset URL and additionally pinned by SHA-256:
`4dcfb469134b9cc2e1bca32997992e572cd00125ab11f49f0c87336b13a9097b`
(6,201,461 bytes). Its embedded version identifies Linux 7.1.5, Clang 22.1.8,
and LLD 22.1.8. The runtime ABI and embedded kernel version match the selected
source revision. **The downloaded binary's correspondence to that source has
not been reproduced or cryptographically attested by this spike.** The locally
built kernel has its own independent hash and build record; it is not claimed to
be byte-identical to that LLVM22-built reference.

The recorded results deliberately mark deterministic execution and portable
continuation support as absent. The upstream host reads its own clock and
randomness and starts real workers during these tests.

## Candidate comparison

The comparison uses fixed source revisions, rather than assuming two similarly
named ports implement the same ABI.

| Concern | Joel Severin's current port | Tom Stokes's selected port |
| --- | --- | --- |
| Pinned source family | Build/runtime `3103d5c8…`; kernel `039e5f3e…`, Linux 7.0 branch | Distro/runtime `77a4594f…`; its kernel pin `9e5ee060…`, Linux 7.1.5 |
| Userspace syscall entry | `__wasm_syscall_0` through `_6`, with user stack/TLS values passed to exported kernel wrappers | `linux.syscall(nr, a0, …, a5)` directly linked to a kernel Wasm export; seven `i32` arguments and an `i32` result for wasm32 |
| Memory model | Kernel and userspace modules import the same linear memory; PIC modules receive relocated data/table bases | Kernel instances share kernel memory; each address space has its own user memory; threads can share that memory |
| Program loading | Relocatable `-fPIC`/`-shared` Wasm modules with runtime relocation/setup | Static executables with imported process memory and exported function table; a restricted Linux import ABI is checked before exec |
| Task suspension | A host worker retains each task's native stack and waits on shared-memory locks | A host worker retains each task's native stack; kernel `__switch_to` uses `memory.atomic.wait32`/notify |
| Build integration | Custom LLVM 18 linker-script support and an ELF-command-line compatibility wrapper; patched musl/BusyBox | Nix build scope, patched LLVM target, musl, static packages, APK metadata/repository, and guest integration tests |
| Chronolog entry point | Requires a new task-state/runtime boundary and a deliberate isolation policy | Requires a new task-state/runtime boundary; existing user-memory isolation and package ports are useful starting points |

The source for Joel's memory/linkage behavior is its pinned
[host](https://github.com/joelseverin/linux-wasm/blob/3103d5c877a8f6251b4b451c866a46941fd1fab3/runtime/linux.js),
[worker](https://github.com/joelseverin/linux-wasm/blob/3103d5c877a8f6251b4b451c866a46941fd1fab3/runtime/linux-worker.js),
and [build recipe](https://github.com/joelseverin/linux-wasm/blob/3103d5c877a8f6251b4b451c866a46941fd1fab3/linux-wasm.sh).
Sharing that complete memory means Wasm's ordinary linear-memory bounds check
does not separate a user process's bytes from kernel bytes; separate process
isolation would need additional machinery. Joel's musl build explicitly disables
its shared-library loader even though the final Wasm executable is linked in a
relocatable shared-module form. Those two uses of “shared” should not be confused.

Tom's corresponding contracts are in the pinned
[host ABI](https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/packages/kernel/src/wasm.ts),
[worker loader](https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/packages/kernel/src/worker.ts),
[kernel syscall boundary](https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/syscall.c),
and [target platform](https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/distro/platform.nix).
The selected kernel comes from the distro's own pin, which is deliberately
different from the separately observed tip of the kernel's moving branch.

## The native process ABI is not WASI

The selected loader accepts `env.memory`, `linux.syscall`,
`linux.get_thread_area`, and `linux.copy_siginfo`, with exact function signatures.
The syscall number and six argument slots follow the port's Linux ABI. Its musl
wrapper arranges 64-bit arguments across 32-bit slots as necessary. Kernel
`copy_from_user`/`copy_to_user` crosses between the distinct kernel and user
memories through host copy helpers. This is native Linux handling the operation;
the host copy is the memory-access bridge.

An ordinary process starts at `_start`. Musl retrieves the argument/environment
blob with the port-specific `wasm_get_args` syscall, initializes libc and
constructors, and calls the usual C main entry. A successful `execve` replaces
the user module; the host then abandons the old call chain so the old executable
cannot resume. These mechanisms are implemented in the pinned
[musl startup](https://github.com/tombl/musl/blob/637b0d25dafa7e4740357f25fb0b5e3949f1ed1f/arch/wasm32/crt_arch.h),
[syscall wrappers](https://github.com/tombl/musl/blob/637b0d25dafa7e4740357f25fb0b5e3949f1ed1f/arch/wasm32/syscall_arch.h),
and worker loader linked above.

The port's `clone` takes an explicit child function and argument. With
`CLONE_VM`, a new thread shares the process memory. Without it, the host can copy
the memory of a single-owner address space, and the child still begins at the
explicit callback. The kernel rejects the copy when multiple tasks share the
source address space. This supplies a useful implementation for
`posix_spawn`; it does not duplicate the caller's live continuation or implement
general `fork()` semantics. See
[kernel fork.c](https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/fork.c).

Chronolog's existing `wasi-proc-v1` job lane therefore remains a different ABI.
A native-Linux executable cannot be relabeled as WASI, or vice versa. A future
manifest must identify the Linux ABI revision, sysroot/runtime, module closure,
and continuation transformation separately. The successful rebuild of the same
filter source demonstrates how a portable C application can participate in both
lanes without making their binaries interchangeable.

## Existing package work changes the distribution plan

The selected distro already has source recipes and port patches for the kinds
of applications Chronolog uses. Reusing and testing those recipes is a much
better starting point than assuming every application needs a new independent
port. This spike inspected the recipes; it did **not** rebuild or run all of the
listed packages.

| Existing recipe | Relevant adaptation or restriction |
| --- | --- |
| BusyBox 1.37.0 | Patched source, NOMMU configuration, static linkage, Hush shell, process/network guest tests. |
| Bash 5.3 | Multiple callback-clone and execution patches, including pipelines/process substitution/coprocess paths. |
| Git 2.55.0 | Child launching rewritten to `posix_spawn`; file-backed pack windows read into memory; selected backgrounding and optional language integrations disabled. |
| CPython 3.13.14 | Static extension set, subprocess/multiprocessing adaptation to spawn, no `mmap` or `_ctypes`, no bundled pip installation in this recipe. |
| SQLite 3.51.0 | Static build with `SQLITE_OMIT_WAL=1` and `SQLITE_MAX_MMAP_SIZE=0`. |
| Dropbear 2026.92 | Command sessions use spawn; PTY sessions use callback clone; selected daemon/backgrounding paths are disabled or rejected. |
| QuickJS-NG 0.15.1 | Process launching adapted to spawn and a correctly typed pthread trampoline; this is a JavaScript interpreter port, not evidence that Node/V8 is ported. |

These are all linked from the pinned
[distro source](https://github.com/tombl/distro/tree/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/distro).
The exact restrictions appear in its
[Python](https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/distro/python/package.nix),
[Git](https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/distro/git/package.nix),
[SQLite](https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/distro/sqlite3/package.nix),
and other package recipes. Rust target/compiler and crate patches also exist in
this tree; their presence is not a claim that the targets are upstream Rust
standard-library targets or that arbitrary crates work unchanged.

The package system builds static Wasm executables, stages FHS paths, publishes
native APK v3 packages, and resolves declared runtime dependencies for images.
Its [standard environment](https://github.com/tombl/distro/blob/77a4594f5f712d4ed71d99d1d8dea1eb78edb03b/distro/stdenv.nix)
records unsupported fork/vfork, mmap, dlopen, and alternate-signal-stack features
so cross-compilation probes do not silently select unusable implementations.
This is a distribution port with explicit tradeoffs; it is not binary
compatibility with the current Alpine riscv64/aarch64 packages.

## What a Chronolog task state must replace

The next integration gate is **suspension through an actual Linux syscall and
task switch, followed by restoration into fresh instances**. The kernel source
makes the missing work concrete:

1. **Worker-resident stacks.** Kernel `__switch_to` publishes a new logical CPU
   owner, wakes another task with an atomic notification, and parks the current
   worker with `memory.atomic.wait32`. Its Wasm call stack still contains the
   syscall and possibly the calling user stack. A memory copy alone loses that
   control state. See
   [process.c](https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/process.c).
2. **Per-instance state outside memory.** Current task, current CPU,
   `thread_done`, shadow-stack pointer, TLS-related values, and function-table
   identities must be captured with each relevant instance. Some kernel globals
   are private at present; a transformation must expose or encode them. See
   [globals.c](https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/globals.c).
3. **Nested cross-module calls.** The direct user-to-kernel syscall link avoids
   a JavaScript frame on the common path. A kernel syscall can call back into
   user code for a signal, which can enter the kernel again. The continuation
   format must preserve that entire active instance chain, including repeated
   activation of the same instance, and resume it without repeating completed
   effects.
4. **Shared kernel state.** User memories are isolated, but VFS, runqueues,
   locks, descriptors, and task records live in shared kernel memory. A first
   implementation should have one canonical machine/scheduler state chain with
   per-process logical quantum counters. Independent process derivations must
   explicitly depend on and serialize updates to the shared kernel root.
5. **Wait, wake, and time semantics.** Atomic waits appear in task switching,
   idle/interrupt handling, remote-memory operations, and even delay helpers.
   Timeouts are in nanoseconds and use host time in the existing runtime.
   Replacing a wait with a no-op would break scheduling; it must become a
   successful bounded suspension with a canonical wait condition and wake rule.
   See [time.c](https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/time.c)
   and [irq.c](https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/kernel/irq.c).

`cpus: 1` is a useful first execution policy, but it does not remove these
requirements. The architecture
[Kconfig](https://github.com/tombl/linux/blob/9e5ee060a4bd6f2ccb5db60e7a2ae881305e40a5/arch/wasm/Kconfig)
unconditionally selects SMP and `ARCH_NO_PREEMPT`; disabling SMP is not an
existing configuration-only escape. One logical CPU still uses multiple task
workers and accepts asynchronous device/interrupt activity. A single canonical
executor can in principle serialize atomic operations, but the scheduler's
blocking semantics and wake relationships need an explicit implementation.

The kernel also states that WebAssembly supplies no asynchronous user-mode
trap. It checks timer deadlines when execution enters a syscall. A tight user
loop therefore needs transformed deterministic safepoints for bounded logical
work. The runtime's clock, boot RNG seed, device input, and I/O completion order
must be supplied from logical state or accepted inputs. They cannot be treated
as free deterministic host services.

The upstream ordinary-code and cross-module continuation experiments are now
joined by a [real-kernel bootstrap restore](../experiments/linux-wasm/README.md#restore-the-actual-kernel-bootstrap).
The latter serializes memory, globals, the private control stack, and completed
host results, then matches the literal source-built kernel after fresh-instance
restoration. Its boundary is before the first worker starts. The actual kernel's
known constructor normalizes all passive segments before these snapshots; this
does not generalize to arbitrary segment/drop state.

Transparent user preemption, compiler SjLj exception handling, signals and image
replacement still need dedicated integration gates. In particular, temporary
unwinding must not trigger the host
signal/exec wrappers' normal-return cleanup or discard an active user image.
The [host-state contract](WASM_HOST_STATE.md) distinguishes semantic obligations
from worker transport that one canonical executor can remove.

The next executed probe now reaches the real initial task's first
`__switch_to` wait after root-filesystem mounting. It serializes that live wait
stack and resumes it in a fresh instance; a matched notification causes the
kernel to recheck CPU ownership and correctly reblock. The
[wait observation record](../experiments/linux-wasm/wait-observed-result.json)
compares fresh restoration with retaining the live instance and records invalid
completion rejection. No queued child task has yet executed in this gate.

The [next handoff probe](../experiments/linux-wasm/README.md#restore-real-linux-task-handoffs)
executes four real task dispatches, including a kernel notification followed by
resumption of the parked task's captured switch stack. Every transition agrees
after rebuilding all started private instances over a fresh shared memory.
Dispatch without Linux CPU ownership, or without the notification needed to
complete a parked wait, is rejected.

The [native-user gate](../experiments/linux-wasm/README.md#restore-a-native-c-process-inside-a-linux-syscall)
now boots the existing raw C `/init` with one executor and reaches an actual
blocking `wait4` through kernel → user → kernel reentry. It serializes explicit
host frames as well as all instance memories, globals and control stacks, then
reconstructs every instance. Linux schedules the callback child, collects its
exit status 7, and terminates with the same complete state as the retained
instances. The test verifies the VFS file round-trip and distinct parent/child
memories. Clone and wait return exactly once, no postlude executes during soft
unwind, and an omitted saved syscall frame fails restoration.

This executes the pinned native C image and initial loader path, with coherent
direct clone copying in place of worker transport. The console device is absent;
return values and memory assertions provide the evidence. It does not establish
arbitrary image admission, signals, replacement exec, shared clone, user futexes,
or general devices/timers. The following automatic gate extends this result; an
accepted verified execution profile remains open. The
[observation record](../experiments/linux-wasm/user-continuation-observed-result.json)
binds the compiler, source images, transformed programs, host adapter, fixture
clock, boot identity and resulting snapshots.

The [automatic fuel gate](../experiments/linux-wasm/README.md#restore-automatic-fuel-stops-in-kernel-and-user-code)
now interrupts both the actual source-built kernel and raw C program at injected
instruction safe points. The pinned upstream compiler shares one hard fuel
ledger across instances and semantic host work, and one depth ledger per task.
Its source-only constructor proof and post-Asyncify local cleanup resolve the
actual kernel's compiler-memory and generated-local limits.

The uninterrupted reference consumes 141,785,826 semantic units and completes
1,330 Linux task dispatches. Fixed and varied machine pause allowances produce
243 and 182 automatic stops with identical guest state, observations and work.
Fresh-instance restoration matches at ordinary user execution, syscall reentry,
the outgoing-invocation/incoming-owner window and after child retirement. Missing
host state, changed constructor policy, a blocking copied initializer and hard
cap exhaustion are rejected. The complete same-schedule snapshots agree; varied
pause schedules compare the guest projection without private transform residue
or pause counters. See the [automatic observation record](../experiments/linux-wasm/automatic-observed-result.json).

Per-task user instruction totals, 64-unit slice counts and remainders persist
through restoration. These counters do not yet cause guest preemption. The
source-pinned experiment also leaves general signal/exec state, received-input
admission and complete transformation/reconstruction/CAS accounting open.

## Next decisive gates

- Add transparent logical user preemption through a defined kernel interrupt
  entry. Preserve IRQ/context state and non-syscall registers, including nested
  user signal callbacks. Merely invoking `sched_yield` is not that contract.
- Connect persistent per-process slices and pending preemption requests to the
  entry. Prove a CPU-bound user loop allows another runnable process to progress
  without an application syscall or per-quantum log fact, independent of machine
  checkpoint budgets.
- Qualify complete signal/exec state, received snapshots and the native profile's
  transformation, unwind/rewind, serialization and CAS costs.
- Replace worker-based scheduling with a deterministic one-executor policy,
  including idle, wake, cancellation, exit, signals, and remote-memory requests.
- Replay the same accepted input stream with fixed and varied host scheduling,
  on a fresh peer, and compare complete machine roots and declared outputs.
  Varying the *logical* scheduler policy is a different experiment and need not
  produce an identical input-observation order.
- Extend the successful native-user second-host reproduction to automatic
  metering, pin the remaining base host environment, and verify
  the source/configuration/artifact manifest before publishing a distribution image.
- Only then import a small existing package closure and run its integration
  tests under the new continuation/runtime boundary. ABI compatibility and
  scheduler compatibility are separate gates.

These gates fit the existing design of finite-prefix pure derivations. A
completed logical quantum need not append a fact merely because it completed.
Accepted external inputs, non-derivable scheduling choices, shared adoption,
and release of externally visible effects retain their explicit authority and
ordering requirements. A durable supervisor must continue runnable machine
state even when no new input fact arrives.

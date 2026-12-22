# Native Linux/Wasm kernel spike

This experiment builds native-Linux Wasm applications and the selected Linux
kernel from pinned source. It evaluates the kernel/user ABI and libc build path,
with a content-pinned upstream kernel available as a reference. It does not
integrate this kernel with Chronolog's deterministic
execution, continuation, publication, or effect-release APIs.

This page is a research log. The design notes it cites (`docs/WASM_*.md`) were
retired when the docs were consolidated in a6ddad6; the links point to their last
revision. Linux on Chronolog OS runs only as reducer runs on shared machines (see
[the architecture](../../docs/ARCHITECTURE.md#4-shared-machines-as-reducers-chronologderive-packagesvmsrcmachine-host)).

See [the architecture decision and results](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_KERNEL_SPIKE.md).
The compact checked-in [observation record](observed-result.json) preserves the
measured module/import hashes, source/tool identities, kernel build result, and
the four successful boot profiles without retaining generated binaries.

## Run

Use Node 24+, git, GNU make, and the pinned Linux x86_64 WASI SDK 25.0 already
described by [the application build lane](../../packages/wasm-apps/README.md).
No Nix, Docker, root privileges, or system package installation is required for
this application/boot probe.

```sh
node experiments/linux-wasm/probe.mjs \
  --work /absolute/path/outside/chronolog-os/linux-wasm-spike \
  --sdk /absolute/path/to/wasi-sdk-25.0-x86_64-linux
```

The command downloads the pinned distro and musl commits and the pinned kernel
artifact if absent. Existing checkouts must match the selected commits and have
no tracked modifications, untracked files, or ignored files. Sources are checked
before and after the build. In particular, an earlier in-tree musl build is
rejected; choose a fresh `--work` directory instead of removing existing files.
The recipe transpiles the pinned upstream host with Node's TypeScript
transformer, builds musl's static library/startup object and headers in a fresh
out-of-tree directory, compiles the probes, creates two initramfs archives, and
boots twice. Source builds and downloads stay under `--work`.

Successful output contains separate assertions for:

- Native Linux syscall routing, file round-trip, explicit callback clone,
  child exit/wait status, and parent/child memory separation.
- Musl startup/arguments, allocation/stdio, `posix_spawn` with file actions,
  `waitpid`, and the existing filter's unchanged C source compiled for Linux.
- Rejection of the existing WASI filter's import ABI by the Linux loader.

`result.json`, `boot.log`, `musl-boot.log`, and build logs are written under
`--work`. A guest failure, timeout, invalid import ABI, changed source commit,
or changed content hash fails the command. The experiment leaves the existing
WASI filter artifact and manifest unchanged.

## Build and boot the kernel from source

The source build additionally requires an x86_64 Linux host with GCC and native
development headers, Perl, and `dpkg-deb`. The recipe downloads and verifies
specific Bison, Flex, m4, bc, and WABT packages, then extracts them under `--work`.
It does not invoke the system package manager or install system packages.

```sh
node experiments/linux-wasm/kernel-build.mjs \
  --work /absolute/path/outside/chronolog-os/linux-wasm-spike \
  --sdk /absolute/path/to/wasi-sdk-25.0-x86_64-linux

node experiments/linux-wasm/probe.mjs \
  --work /absolute/path/outside/chronolog-os/linux-wasm-spike \
  --sdk /absolute/path/to/wasi-sdk-25.0-x86_64-linux \
  --built-kernel
```

The build checks out the pinned kernel, requires a clean source tree including
untracked and ignored files, uses its default configuration, and fixes build
metadata. Each invocation extracts the verified host generators and compiles in
new temporary directories, without reusing generated headers or cached objects.
Unused Rust/BTF tool probes are explicitly disabled so optional host tools do
not alter the configuration. After artifact/custom-section validation, it
publishes `kernel-build/vmlinux.wasm` and `kernel-result.json`. Previous generated
directories are retained. The generated output includes an exact copy of the
architecture's `sections.pl` helper to accommodate its relative path in an
out-of-tree build. No kernel source patch is applied.

`--built-kernel` validates the source and lock pins, toolchain, fresh-output
evidence, build record and artifact hash, then runs the same two application probes. It writes `result-built.json` and
`kernel-built-{raw,musl}-boot.log`. The source build can take several minutes;
its output and logs remain outside the repository. Its `--jobs` option defaults
to eight compile jobs.

The native gates pin what a kernel or fixture is built from and what comes out:
source revision, patches, configuration, toolchain, section and output digests,
and fixture program bytes. They do not hash the JavaScript build and fixture
scripts, so editing a script is checked by the output it produces.

## Restore the actual kernel bootstrap

After the source build and application probe prepare `--work`, use Binaryen
123.0.0 from this monorepo's locked development dependency (`npm ci --ignore-scripts`):

```sh
node experiments/linux-wasm/kernel-bootstrap-continuation.mjs \
  --work /absolute/path/outside/chronolog-os/linux-wasm-spike \
  --binaryen /absolute/path/to/chronolog-os/node_modules/binaryen/index.js
```

This separate experiment transforms the actual source-built kernel with
Asyncify and private secondary stack memory. It yields after completed bootstrap
host calls, serializes the whole 1.5 MiB memory, mutable globals, control stack,
host trace and pending call result, discards every instance and memory, then
restores into fresh ones. Four schedules match the literal untransformed module
and reproduce exact checkpoint bytes when repeated. A negative control rejects
restoration without the completed host-call result.

The recorded [bootstrap observations](bootstrap-observed-result.json) contain
the exact kernel and transform identities, final observations and checkpoint
hashes. The executable requires that audited kernel hash. Its start function
initializes and drops every passive data segment before any checkpoint; later
code does not mutate those segments or the static table. This is a fixed-fixture
initialization audit, not a general passive-segment or untrusted-snapshot codec.

The experiment returns when Linux's `boot()` queues the first worker. It does
**not** execute that worker's `start_kernel`, a user syscall, or a task switch.
It also does not insert automatic instruction-fuel checks. The upstream
automatic ordinary-code probe and this real-module host-boundary probe establish
different prerequisites; their combination in a full task runtime remains P1/P2.

## Restore the first real kernel scheduler wait

```sh
node experiments/linux-wasm/kernel-wait-continuation.mjs \
  --work /absolute/path/outside/chronolog-os/linux-wasm-spike \
  --binaryen /absolute/path/to/chronolog-os/node_modules/binaryen/index.js
```

This next experiment executes the initial kernel task through VFS root mount
into its first `__switch_to` wait. It lowers the pinned kernel's 28 atomic-wait
sites and notify instructions to an explicit host contract, preserving effective
addresses, alignment, wait result codes and timeouts. Its own logical clock and
completion inputs replace wall-clock observations in this fixture.

The live kernel continuation, shared memory, globals, queued task intents and
host state survive destruction and reconstruction of the instance. A matched
notification resumes the parked task, which rechecks CPU ownership and reblocks
as expected. Its state equals the retained-instance execution. Wrong completion
tokens, omitted pending state, and a timeout for an indefinite wait are rejected.
See [the observed wait result](wait-observed-result.json).

No queued child task runs in this gate. A completed Linux task handoff, automatic
instruction fuel, userspace imports, and general scheduler correctness remain
open. [The host-state audit](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_HOST_STATE.md) describes the next
runtime changes, including worker machinery that a single executor can remove.

## Restore real Linux task handoffs

After the wait probe creates its exact transformed kernel and first-wait fixture:

```sh
node experiments/linux-wasm/kernel-handoff-continuation.mjs \
  --work /absolute/path/outside/chronolog-os/linux-wasm-spike
```

This next gate follows Linux's actual `running_cpu` ownership through four task
dispatches, `1 → 2 → 3 → 1`. A real kernel notify completes task 1's parked wait;
its later dispatch resumes the saved `__switch_to` stack. Each transition matches
a fresh reconstruction containing all started tasks' private globals and control
stacks over one shared kernel memory. Wrong-owner dispatch and an omitted
notification fail without publishing a successor. See
[the handoff observations](handoff-observed-result.json).

This proves actual kernel task handoff, including a previously parked context.
It still does not run userspace, define general timer/input scheduling, insert
automatic instruction fuel, or admit untrusted snapshots as verified computation.

## Restore a native C process inside a Linux syscall

```sh
node experiments/linux-wasm/kernel-user-continuation.mjs \
  --work /absolute/path/outside/chronolog-os/linux-wasm-spike \
  --binaryen /absolute/path/to/chronolog-os/node_modules/binaryen/index.js
```

This gate boots the existing raw C `/init` under a single executor. The program
uses real Linux VFS calls, creates a child with the port's explicit callback
clone ABI, and waits for its exit. The parent's `wait4` suspends through the
reentrant kernel → user → kernel chain. Its checkpoint includes all kernel and
user memories, mutable globals, private control stacks, memory identities and
resumable host frames. Private clone memory is copied coherently before the
child becomes runnable, without a worker acknowledgment protocol.

At task dispatch 1,326 the parent is waiting; at 1,330 the child has exited with
status 7, the parent has collected it, and Linux powers off. The pinned kernel's
256 legacy PTY pairs account for much of the earlier synchronous devtmpfs work;
the boot search has an explicit 2,048-transition bound. Repeated input produces
identical checkpoint bytes, and reconstructing every live instance produces
the same complete final snapshot as continuing retained instances. Clone and
wait return exactly once, no syscall postlude runs during soft unwind, and a
missing saved syscall frame is rejected. See the
[userspace observations](user-continuation-observed-result.json).

This fixture has no console device; syscall return values and memory assertions
establish its result. Initial image loading and private callback clone are
supported, while arbitrary images, replacement exec, signals, user futexes,
device adapters and remote-memory requests remain outside the admitted subset.
It uses explicit fixture clocks and atomic-wait suspension, without automatic
instruction fuel or untrusted snapshot admission. The following gate adds
automatic whole-machine pauses with one budget across kernel, user and host
work, while preserving separate per-task work counters.

## Restore automatic fuel stops in kernel and user code

Use the native compiler from a clean `werg/chronolog` checkout at
`10049dc2fda6d65320704ec5a0d404fa96f80014`, with its declared
`pnpm@10.12.4` dependencies installed using
`pnpm install --frozen-lockfile --ignore-scripts`.
Pass that checkout's own Binaryen copy so the normalizer and
compiler consume the same pinned implementation:

```sh
node experiments/linux-wasm/kernel-auto-continuation.mjs \
  --work /absolute/path/outside/chronolog-os/linux-wasm-spike \
  --binaryen /absolute/path/to/chronolog/node_modules/binaryen/index.js \
  --compiler /absolute/path/to/chronolog/tools/prototypes/compile-native-wasm-continuation.ts
```

The upstream compiler reuses Chronolog's bytecode meter and automatically polls
the source-built kernel and raw C program before applying Binaryen 123 Asyncify.
Kernel and user initializer wait/notify operations are lowered against their own
memories. A constructor whose start-only reachability is proved can omit soft
polls, while its original hard fuel/depth charges and imports remain. The pinned
local cleanup passes let the 30,955,686-byte prepared kernel fit both Binaryen's
compilation memory and the engine's local-variable limits.

The [automatic observation record](automatic-observed-result.json) binds the
source images, complete owned compiler helpers, package/lock/configuration
inputs, transformed modules, runtime policy, host adapter and result. The
reference execution completes all 1,330 Linux task dispatches and the VFS,
private clone and `wait4` assertions using 141,785,826 fuel: 109,262,862 from
normalized guest instructions and 32,522,964 from semantic host operations.

| Check | Observed behavior |
| --- | --- |
| Machine pause budgets | A fixed 500,000-unit allowance gives 243 automatic stops; alternating 1,000,003 / 333,331 / 777,779 gives 182. Guest state, clock/syscall observations and cumulative work agree. |
| Automatic restore points | Real user code, kernel → user → kernel reentry, the outgoing-task/incoming-owner window, and a point after child retirement all resume in fresh instances. |
| Complete state | Retained and reconstructed instances give identical complete snapshots for the same continuation schedule. Across different pause schedules, the guest projection excludes private Asyncify residue and machine-pause counters. |
| Per-task work | Parent: 1,920 user units, 30 slices and no remainder. Child: 431 units, 6 slices and remainder 47. Original user constructors are included; reconstruction is excluded. |
| Negative controls | Missing active invocation/host frame, changed constructor bound, a blocking copied initializer, and hard-cap exhaustion across reentry/clone reject. A failed attempt cannot serialize a successor. |

This table describes the preserved historical observation. The current gate keeps
ordinary control-metadata refusal, exact cold restoration and declared hard-fuel
exhaustion. Its saved-initializer byte-alteration control is not run; current
results record `blockingUserInitializerRejected: null` and an explicit
`unrunControls` entry. The [bounded admission contract](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_NATIVE_ADMISSION.md)
can reject incomplete metadata before constructing an instance, so the current
gate also accepts the exact `NATIVE_SNAPSHOT_INVALID` refusal at that earlier
boundary. Historical observation files remain unchanged.

All kernel/user instances share one imported hard fuel ledger; each task shares
a depth ledger across reentry. A new constructor spends the remaining hard
budget, with its own ceiling. Reconstructing an existing checkpoint gets bounded
normalization credit and restores the saved semantic counters. Retired instances
release control capacity identically in retained and reconstructed machines.
Fixed limits are 32 MiB for kernel memory, 16 MiB per distinct user memory,
64 MiB total guest reservation and 160 MiB aggregate private control memory.

The 64-unit user slices are diagnostic counters. **This fixture does not inject
guest preemption or establish scheduler fairness.** Semantic fuel covers the
normalized guest code before Asyncify and declared host work. Compiler work,
unwind/rewind, private buffer clearing, reconstruction, hashing and serialization
have separate fixture bounds and still need full production cost qualification.
The test gives offline preparation a 900-second watchdog and execution a separate
300-second watchdog; these host test limits do not enter guest time or state.
The harness keeps selected full checkpoints on disk and compares complete
successor hashes after releasing each executor. This retains the restoration
checks while avoiding simultaneous copies of many large memory images.

The source-pinned image and internally generated snapshots are trusted test
inputs. General signal/exec state, arbitrary received modules/checkpoints and an
accepted Linux derivation profile remain outside this gate.

The [source and continuation CI lane](../../.github/workflows/linux-wasm.yml)
runs the source build, both native application boots, all five baseline continuation
probes and the separate logical-preemption gate on a fresh Ubuntu runner.
The automatic lane checks out the exact upstream
compiler commit, installs its frozen dependency set and uses
`compiler-provenance.mjs` to record and recheck clean source and consumed input
hashes. The production OS vendor pin is separate. CI retains build records and
logs as evidence. The
bootstrap's exact kernel hash check also detects a changed source-build result;
the [recorded successful CI run](ci-observed-result.json) reproduced the kernel,
both application builds and the first three continuation gates on a fresh host.
The [subsequent native-user run](https://github.com/werg/chronolog-os/actions/runs/48294711455)
also passed the fourth restoration gate. The
[automatic CI record](automatic-ci-observed-result.json) identifies the successful
[all-five-gate run](https://github.com/werg/chronolog-os/actions/runs/48307128771).
Its complete 115,586-byte automatic observation, reconstructed from the job log,
matches [the observation at that exact revision](https://github.com/werg/chronolog-os/blob/6b304084b81c5546efee156bd95f3f6e6bb64a53/experiments/linux-wasm/automatic-observed-result.json),
including prepared modules and selected fresh snapshot hashes. New host/recipe
bindings are recorded separately by subsequent gate runs. This earlier result
establishes reproduction of its recorded experiment; guest scheduling and
arbitrary received-state admission have their own acceptance gates.

## Build the separate user-interrupt kernel candidate

The next hard gate is complete [logical preemption qualification](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_PREEMPTION.md).
The separate [kernel patch](preemption-kernel.patch) adds the `interrupt_user`
entry and explicit user/kernel boundary discipline. Its
[source lock](preemption-source-lock.json) binds the exact base commit, patch,
per-file hashes and complete patched tree. The recipe validates a fresh source
tree and extracts the SDK from the same verified SDK25 archive used above:

```sh
node experiments/linux-wasm/kernel-preemption-build.mjs \
  --work ../linux-wasm-preemption-spike \
  --sdk-archive /absolute/path/to/wasi-sdk-25.0-x86_64-linux.tar.gz
```

An optional `--source DIR` supplies a clean checkout of the exact base commit.
`--prepare-only` validates and materializes the pinned source without compilation;
`--jobs N` controls build parallelism. Generated source, tools, output and logs stay
outside this repository. No existing source checkout is patched in place.

The [observed build](preemption-kernel-observed-result.json) produced a
5,897,157-byte kernel with SHA-256
`d7d32fe57c616b51d50317eb165fd64cc8679579e16b30793a7dad1cad55fd3c`.
The module exports `interrupt_user`; source cleanliness and embedded section
inputs were checked before publication. A fresh source/SDK/output build reproduced
this kernel exactly for the runtime gate below. This original configuration
has user context tracking disabled. The [forced-tracking kernels](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_NATIVE_REENTRY.md)
have their own source locks and output identities, separate from this kernel
and the unpatched baseline artifact.

## Schedule CPU-only user code through real Linux interruptions

Prepare the ordinary C shared-memory parent/child fixture against the reviewed
kernel, then run its continuation gate with the same clean upstream checkout:

```sh
node experiments/linux-wasm/kernel-preemption-fixture.mjs \
  --work ../linux-wasm-preemption-spike \
  --base-work /absolute/path/outside/chronolog-os/linux-wasm-spike \
  --sdk /absolute/path/to/wasi-sdk-25.0-x86_64-linux
node experiments/linux-wasm/kernel-preemption-continuation.mjs \
  --work ../linux-wasm-preemption-spike \
  --binaryen /absolute/path/to/chronolog/node_modules/binaryen/index.js \
  --compiler /absolute/path/to/chronolog/tools/prototypes/compile-native-wasm-continuation.ts \
  --chronolog /absolute/path/to/chronolog
```

The named fixture uses the same compiler, normalizer and host as the baseline;
its audit pins the reviewed kernel, CPU-loop program, initializer, source/patch
trees, build records, ABI and toolchain. The user program imports only the Linux
syscall interface and its shared memory. The wait loops themselves contain no
syscall, sleep or yield. A completed handshake requires both contexts to run.

One shared machine ledger charges the standard guest instruction costs, host
operations, constructors and declared image work. The upstream work helper
persists each task's 100,000-unit user slice across machine pauses. An exhausted
slice enters `interrupt_user`; due timers and Linux's scheduler choose whether
to switch tasks. The host frame carries the exact event through nested kernel
pauses and scheduler waits, and acknowledges the slice only on a real return.
It checks the pinned USER-context field and both host/kernel image generations.

The gate compares complete guest memories, original mutable globals, depth,
task/image identities, clock observations, host state and per-task work across
two machine-pause schedules. Seven selected retained/fresh transitions compare
the exact complete serialized successor. Corruption controls remove an interrupt
frame, change a host image, repeat an event, change kernel exec generation or
clear the USER-context bit; the failed candidate must reject publication.

The dispatch-disabled control keeps the original hard policy, runs at least
64 quanta and at least the successful reference's user work, and must remain in
one CPU-only wait loop without completing the handshake. A separate smaller-cap
machine first boots and reproduces that successful spinner prefix, then runs
with a soft allowance equal to its hard cap. Restoration overhead plus real guest
work must exhaust the cap before a soft checkpoint, publish no successor and
leave the saved predecessor available for a successful cold retry.

The [passed observation](preemption-observed-result.json) records two interrupt
entries/returns, seven exact cold successors and the same guest result under
147-pause and 125-pause schedules. The disabled case used 529,298 user units
against the successful reference's 200,114 and stayed stalled. The separate
63,167,642-unit hard-cap control failed atomically after valid progress and
successfully retried its predecessor. Source and prepared-module hashes, complete
build records, runtime policies and each qualification flag are included.

That observation is historical. The current logical-preemption gate does not run
the controls that altered saved kernel USER-context or `exec_count` bytes. Its
results record both controls as `null` with explicit `unrunControls` entries.
Ordinary event/frame metadata refusal, positive restore/schedule equivalence,
the separately bound dispatch-disabled policy, and declared hard-fuel exhaustion
remain active. No current qualification claim depends on those unrun saved-memory
controls, and the historical JSON record is preserved verbatim.

These are finite, source-audited experiments. The shared-memory handshake by
itself does not establish the stronger private-memory endless-parent sequence;
the following gate covers that finite case. Forced context tracking, signal
callbacks, replacement exec and conditional state admission have their own
gates. General pthread/TLS stacks remain outside these fixtures.
The clock advances deterministically on kernel clock reads; production clock and
input-admission semantics remain P3 work. Full images and bounded diagnostic
traces remain P4 work. The [runtime contract](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_NATIVE_QUANTA.md)
separates these limits from the future accepted derivation/adoption boundary.

## Observe private-process progress while the parent never returns

The separate [private-process gate](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_PRIVATE_PREEMPTION.md) runs
an ordinary C endless parent and a finite callback-cloned child with private
memory. Both loops contain no syscall or explicit yield; the child records its
completed CPU work and exits through Linux with status 7.

This fixture binds a finite sequence of cumulative original user-work cuts.
Whole-machine checkpoint frequency cannot choose those cuts. The gate requires
the parent to advance before child completion, the child to exit while the parent
remains runnable, and the parent to advance again afterward. It compares each
complete guest prefix across different checkpoint schedules, restores exact full
successors at user/IRQ/scheduler boundaries, and runs an interruption-disabled
control with at least the successful reference's user-work bound.

Use the reviewed kernel built above and a separate output directory. This new
gate uses the clean upstream compiler commit
`4010cb80952972a1b02feabf90fd71a01c7b8d2c`, including the subsequent memory-growth
host-fault check. The original gates retain their earlier exact compiler pin;
their prepared byte identities are not interchangeable.

```sh
node experiments/linux-wasm/kernel-private-preemption-fixture.mjs \
  --work ../linux-wasm-private-preemption \
  --kernel-work ../linux-wasm-preemption-spike \
  --base-work /absolute/path/outside/chronolog-os/linux-wasm-spike \
  --sdk /absolute/path/to/wasi-sdk-25.0-x86_64-linux
node experiments/linux-wasm/compiler-provenance.mjs \
  --root /absolute/path/to/current-chronolog \
  --expected-rev 4010cb80952972a1b02feabf90fd71a01c7b8d2c \
  --output ../linux-wasm-private-preemption/kernel-auto-compiler-provenance-result.json \
  --mode record
node experiments/linux-wasm/kernel-private-preemption-continuation.mjs \
  --work ../linux-wasm-private-preemption \
  --binaryen /absolute/path/to/current-chronolog/node_modules/binaryen/index.js \
  --compiler /absolute/path/to/current-chronolog/tools/prototypes/compile-native-wasm-continuation.ts \
  --chronolog /absolute/path/to/current-chronolog
```

The fixture's full images remain generated artifacts, and the result identifies
all source/compiler inputs. The [conditional snapshot decoder](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_NATIVE_ADMISSION.md)
and [source-built reentry gate](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_NATIVE_REENTRY.md) have their own
qualification boundaries. This private-process fixture does not grant a
production native reducer profile.

The [passed observation](private-preemption-observed-result.json) records 49 real
Linux interruption entries and completed returns, seven exact cold successors,
and the same 11 semantic cuts under schedules with 11, 114 and 117 machine
pauses. The parent advances while its child is incomplete; the child exits via
Linux `exit(7)`; the parent then continues its call-free loop. Without interruption,
the child finishes before the parent's loop starts: final counters alone would
give a false positive, while the ordered predicate correctly fails. A real
62,636,178-unit hard-cap exhaustion publishes no successor, and the preserved
predecessor resumes in a fresh executor.

## Reenter userspace and replace a running image

Build the [context-tracking kernel and signal probe](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_SIGNALS.md)
from the same baseline and SDK. This variant enables forced user tracking and
RCU diagnostics. The [private exec probe](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_EXEC.md) reuses that
kernel but installs its own C program. Each recipe records its clean compiler,
checks the transformed binary against its saved-state inventory, and compares
retained execution with fresh instances. The two probes qualify separate ABIs;
neither allows a signal handler to replace its process image.

## Verify a signed Linux prefix

The [source workflow](../../.github/workflows/linux-wasm.yml) prepares the signal
fixture with its pinned context compiler. Keep that work directory and compiler
checkout intact, then run the same gate locally.

```sh
node experiments/linux-wasm/kernel-step-gate.mjs \
  --work "$RUNNER_TEMP/linux-wasm-signal" --chronolog "$PWD/.context-compiler"
```

The `wasm-continuation-v1` descriptor binds the boot image, log, topic, local
implementation and work limits. A writer signs a two-step prefix followed by one
more step. A fresh verifier starts at the local boot seed and checks every
predecessor and successor. A second peer folds the signed commands from an empty
content store. The gate also checks signal ordering and binary page reuse.

Read the generated `kernel-step-result.json` for the v2 proof. Its
`continuationRef` identifies the seed or preceding continuation step. The
[historical v1 observation](kernel-step-observed-result.json) used a retired
experimental profile. For a quick check of the current signed protocol,
`node scripts/test-strict.mjs tests/native-linux-step-state.test.mjs` runs a
small deterministic transition fixture through the real log and CAS.

## Force tracked user entry, deliver nested signals, and replace the image

The [source-build and execution instructions](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_NATIVE_REENTRY.md)
cover two isolated kernel variants and the independently compiled applications.
`entry-debug` enables forced user tracking, IRQ and RCU entry checks. Its ordinary
Linux timer signal interrupts a call-free loop; a nested handler makes a syscall,
does enough work to be preempted itself, then returns through the outer handler.
`entry-exec` qualifies a distinct `execve` target invoked inside a nested handler.
Both image generations must survive a checkpoint between installation and unwind;
the replacement keeps its PID and task-work ledger and exits through Linux.

The kernel and application builds live here. The [reentry execution harness](../linux-reentry/kernel-reentry-continuation.mjs)
and its source-bound observations live in the sibling `linux-reentry` directory.
Use separate `--work` directories for these source gates. Each runs the small
real-Asyncify frontier regression, compares complete guest projections under
three checkpoint schedules, and compares exact retained/cold successors.
The [isolated workflow](../../.github/workflows/linux-wasm-reentry.yml) also
stores the selected nested-signal and installed-image checkpoints in ordinary
Chronolog CAS and checks exact successors after [paged hydration](https://github.com/werg/chronolog-os/blob/323ace9420bd52f4c6a8ae9224ad408dcd2876a1/docs/WASM_NATIVE_CHECKPOINT_PAGES.md).
This work uses fixed modules and immutable boot inputs. General signal ABI,
arbitrary imported executables, and the production clock and effect policy are
separate decisions.

## Artifact and source boundary

[source-lock.json](source-lock.json) records both candidate source families and
the selected test inputs. The default 6,201,461-byte reference kernel is
downloaded from an upstream static asset and checked against its SHA-256. Its
embedded version and runtime ABI match the selected source. This probe has not
reproduced or attested that particular binary from source.

The separate source recipe produces a 5,894,825-byte kernel from the selected
commit with unmodified SDK25 and records all generated inputs and its own
artifact hash. Both application probes passed against it. Its different hash
is expected: it uses a different compiler and build configuration metadata from
the published reference. A second-host clean reproduction passed on the recorded
Ubuntu CI runner. A fully content-pinned base host environment remains open.

The locally rebuilt musl comes from its exact Git commit. Although the compiler
is distributed in *WASI SDK*, these programs use Linux musl and `linux.*`
imports. SDK distribution, Wasm code generation, libc, and execution ABI are
distinct choices.

The kernel patch and verbatim Linux license files are the vendored kernel source
material; see [the patch notice](preemption-kernel-NOTICE.md). Generated binaries
and complete third-party source checkouts stay outside Git. The kernel retains
its upstream Linux licensing; the upstream host, musl, and compiler runtime keep
their respective source notices. Redistribution of a generated image requires
the corresponding source/license and reproducibility work described in the
architecture document.

## Files

| File | Purpose |
| --- | --- |
| `probe.c` | Freestanding C process testing the exact direct Linux syscall and explicit-clone ABI. |
| `musl-probe.c` | Ordinary C main program launching the existing filter with musl `posix_spawn`. |
| `probe.mjs` | Source/artifact verification, libc/application build, initramfs creation, and boot assertions. |
| `boot-probe.mjs` | Isolated child-process host for one bounded experimental boot. |
| `source-lock.json` | Fixed source revisions, toolchain identity, and boot artifact hash. |
| `kernel-build.mjs` | Pinned-source default kernel build, local host-generator bootstrap, and artifact/custom-section checks. |
| `observed-result.json` | Host-path-free build identity and observed results for the source-built and published kernels. |
| `kernel-bootstrap-continuation.mjs` | Actual kernel bootstrap suspended after host calls and restored into fresh instances. |
| `bootstrap-observed-result.json` | Exact bootstrap/checkpoint observations and explicit unsupported scope. |
| `kernel-wait-continuation.mjs` | Actual initial kernel task suspended at its first atomic scheduler wait. |
| `wait-observed-result.json` | Wait completion/reblocking observations and exact state equivalence checks. |
| `kernel-handoff-continuation.mjs` | Real kernel task selection, notification and resumed parked continuations across fresh contexts. |
| `handoff-observed-result.json` | Four executed handoffs, complete machine-state comparison and rejected invalid dispatches. |
| `kernel-user-{transform,host,continuation}.mjs` | Pinned native C image and actual Linux `wait4` with resumable host frames and private clone. |
| `user-continuation-observed-result.json` | Native user/syscall restoration observations and negative controls. |
| `kernel-auto-{transform,host,continuation}.mjs` | Automatic native kernel/user metering, one shared hard cap and exact reconstruction at instruction safe points. |
| `kernel-auto-config.mjs` | Shared source-backed boot configuration, clock policy and fixture-specific initializer identity. |
| `automatic-observed-result.json` | Automatic stops, budget-independent guest state, persisted user work and hard-failure observations. |
| `compiler-provenance.mjs` | Record/check the clean exact upstream compiler checkout and consumed CI inputs. |
| `preemption-probe.c` | Ordinary shared-memory parent/child CPU wait loops with a Linux exit/wait handshake. |
| `private-preemption-probe.c` | An endless parent and finite child with private memory and no calls in their CPU loops. |
| `kernel-preemption-fixture.mjs` | Reproduce the pinned C application and initramfs against the reviewed kernel build. |
| `kernel-private-preemption-fixture.mjs` | Build and pin the separate private-memory fixture without overwriting the shared-memory lane. |
| `kernel-preemption-continuation.mjs` | Persistent logical slices, nested interruption restoration, alternate machine schedules and a dispatch-disabled control. |
| `kernel-private-preemption-continuation.mjs` | Fixed semantic user-work cuts, private-process progress, interruption-disabled control and exact cold successors. |
| `private-preemption-observed-result.json` | Passed private-process ordering, all canonical cuts, cold successor identities and negative controls. |
| `private-preemption-runtime-observed-result.json` | Bound local cached-runtime measurement; no production throughput claim. |
| `preemption-observed-result.json` | Passed CPU-loop scheduling/restoration, budget-matched stalling and genuine hard-exhaustion evidence with explicit qualification limits. |
| `ci-observed-result.json` | Independent source-build and first-three-restoration-gate CI reproduction. |
| `automatic-ci-observed-result.json` | Exact revision, job/artifact identity and full automatic-observation reproduction on a fresh CI host. |
| `preemption-source-lock.json`, `preemption-kernel.patch` | Separately pinned user-interrupt source candidate; the finite CPU-loop gate passes, with broader runtime qualification still open. |
| `kernel-preemption-build.mjs` | Fresh source/SDK/output build with exact patched-tree and artifact validation. |
| `preemption-kernel-observed-result.json` | Build and opcode inventory evidence, explicitly without executed preemption. |
| `preemption-kernel-NOTICE.md`, `licenses/` | Kernel patch licensing and verbatim upstream license texts. |
| `entry-{debug,exec}-source-lock.json`, `entry-{debug,exec}-kernel.patch` | Separate forced USER/IRQ/RCU and per-task exec-retirement source identities. |
| `kernel-entry-{debug,exec}-build.mjs`, `entry-{debug,exec}-kernel-observed-result.json` | Fresh SDK/source builds and effective Kconfig, artifact and opcode evidence. |
| `signal-reentry-probe.c`, `exec-reentry-probe.c`, `exec-replacement-probe.c` | Native Linux handlers, nested syscalls, distinct-code exec and replacement exit. |
| `kernel-{signal,exec}-reentry-fixture.mjs`, `../linux-reentry/kernel-{signal,exec}-reentry-binding.mjs` | Compile, package and bind the exact programs, kernel, boot helpers and source identities. |
| [Frontier regression](../linux-reentry/kernel-frontier-regression.mjs) | Real asynchronous suspension and cold rewind with adjacent targets reached by a single paid poll. |
| [Reentry gate](../linux-reentry/kernel-reentry-continuation.mjs), `../linux-reentry/{signal,exec}-reentry-observed-result.json` | Positive schedule, debug-state, reentry and exact cold-successor evidence. |
| [Snapshot admission](../linux-reentry/kernel-snapshot-admission.mjs) | Strict bounded received-state inventory before Wasm reconstruction. |
| `../linux-reentry/kernel-checkpoint-{cas,pages}.mjs` | Canonical paged CAS persistence and source-built positive hydration checks. |
| `entry-reentry-NOTICE.md` | Patch licensing and exact source correspondence for the two new kernels. |

The boot host intentionally uses the upstream worker runtime. Its live clock,
randomness, native worker stacks, and asynchronous device completion are why the
result records `deterministicExecution: false` and
`portableContinuation: false`, even when every application assertion passes.

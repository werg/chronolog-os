# Native Linux/Wasm kernel spike

This experiment builds native-Linux Wasm applications and the selected Linux
kernel from pinned source. It evaluates the kernel/user ABI and libc build path,
with a content-pinned upstream kernel available as a reference. It does not
integrate this kernel with Chronolog's deterministic
execution, continuation, publication, or effect-release APIs.

See [the architecture decision and results](../../docs/WASM_KERNEL_SPIKE.md).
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

`--built-kernel` validates the current recipe hash, fresh-output evidence, build
record, and artifact hash, then runs the same two application probes. It writes `result-built.json` and
`kernel-built-{raw,musl}-boot.log`. The source build can take several minutes;
its output and logs remain outside the repository. Its `--jobs` option defaults
to eight compile jobs.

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
open. [The host-state audit](../../docs/WASM_HOST_STATE.md) describes the next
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
instruction fuel or untrusted snapshot admission. The next gate adds automatic
whole-machine pauses with one budget across kernel, user and host work, while
preserving a separate per-task scheduling slice.

The [source and continuation CI lane](../../.github/workflows/linux-wasm.yml)
runs the source build, both native application boots and all four continuation probes
on a fresh Ubuntu runner. It retains build records and logs as evidence. The
bootstrap's exact kernel hash check also detects a changed source-build result;
the [recorded successful CI run](ci-observed-result.json) reproduced the kernel,
both application builds and the first three continuation gates on a fresh host.
The native-user gate was added after that run and has its separate local
observation record.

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
the published reference. A second-host clean reproduction and a fully pinned
base host environment remain future checks.

The locally rebuilt musl comes from its exact Git commit. Although the compiler
is distributed in *WASI SDK*, these programs use Linux musl and `linux.*`
imports. SDK distribution, Wasm code generation, libc, and execution ABI are
distinct choices.

No third-party source or generated binary is vendored here. The kernel retains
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

The boot host intentionally uses the upstream worker runtime. Its live clock,
randomness, native worker stacks, and asynchronous device completion are why the
result records `deterministicExecution: false` and
`portableContinuation: false`, even when every application assertion passes.

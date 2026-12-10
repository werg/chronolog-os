# Running native Linux inside a Chronolog reducer

A public Chronolog topic can now run a source-built Linux kernel and native
Wasm C userspace as part of its fold. The [gate](../experiments/linux-wasm/kernel-step-gate.mjs)
uses ordinary signed commands, the standard derivation evaluator and two real
LogSessions. Its userspace is the [signal fixture](WASM_SIGNALS.md), not the
RISC-V emulator or a WASI substitute for Linux syscalls.

## What the writer requests

A writer issues `runTo({ target, predecessor })`. The predecessor is the current
state reference, or the boot seed in the initial binding. The signed operation
names a finite destination, not a snapshot to adopt. One command can move at
most eight transitions, and the descriptor commits to a maximum of 64 per
fixture. This example allows three. A second writer naming a stale predecessor
gets `linux:stale_predecessor`. Progress beyond the bound gets
`linux:invalid_target`. Neither changes state.

The [topic](../experiments/linux-wasm/kernel-step-topic.mjs) calls
`chronolog:derive` once per transition with the exact public descriptor and
one input, `state`. Its bounded result lists each predecessor, derivation and
successor. Neither each kernel interrupt nor each guest poll needs an event
in the log. A valid request publishes the complete new prefix atomically.

## Installation and trust

[installLinuxStep](../experiments/linux-wasm/kernel-step.mjs) takes a trusted
local preparation, copies its configuration, compiles the audited bytes once,
and installs the program, boot data, adapter, execution limits and seed into
the public content store. Each invocation gets fresh instances. The program
commits to the initial state digest, including the host ABI, clock, compiler
inventory, meter implementation and semantic cuts. Changing the policy changes
the descriptor. Both the binding and a replica's own registration must grant
that exact descriptor. There is no wildcard Linux runner.

The profile is `wasm-linux-step-experimental-v1`. Use an execute policy and
pass the returned `linuxStepRunners` in `modules.derive` when constructing the
session. Bind the returned `binding` to the public topic. A replica without
the required implementation interrupts the fold. An attested result is not
a substitute for executing the transition. A peer needs the audited code
locally; arbitrary content on the log cannot install a new executor.

Each step has a hard fuel limit of one billion units, a soft machine allowance
of 900 million, and a persistent user slice of 50,000. Limits reserve 64 MiB
of guest memory and 160 MiB of control stacks. They are not total process RSS.
The clock, random seed and input image are deterministic. There are no live
network, disk or wall-clock inputs, and no authority to release external effects.

## What was checked

The [recorded run](../experiments/linux-wasm/kernel-step-observed-result.json)
contains the exact descriptor, seed, invocations and result references.

| Signed command | Step | Paid user work | Linux state |
| --- | ---: | ---: | --- |
| Run to 2 | 1 | 100,205 | SIGALRM active, nested SIGUSR1 active |
| Same command | 2 | 400,002 | SIGUSR1 returned, then SIGALRM returned |
| Run to 3 | 3 | 500,002 | Original user loop continues after both callbacks |

The gate also submits a stale request and a target beyond the installed
limit. It checks the signed execution claims and independently reconstructs
the prefix from a locally generated seed in a fresh store, with memo reads
disabled. Skipping the first edge is rejected. Finally, a new LogSession
starting with an empty CAS boots from the host, executes exactly three local
derivations and reproduces the author's state. This tests retrieval of the
recorded content as well as deterministic computation.

## State and cost

[Storage](../experiments/linux-wasm/kernel-step-state.mjs) separates each
guest memory, private control stack and staged executable from the surrounding
wire text. Each gets a canonical Chronolog blob tree with 64 KiB leaves.
A change in trace length cannot shift subsequent memory pages. Loading bounds
the index and expanded wire image, checks links and blob structure, rebuilds
the exact original bytes, and verifies their digest before machine admission.
The adapter then checks the trace, alias graph, live frames, wait tokens,
interrupt reservations, controls and budgets before allocating guest memory.

Between steps 1 and 2, **653 of 666** binary page positions in the successor
referenced content present in the predecessor (42,795,008 bytes). This counts
repeated pages by position and excludes JSON metadata. It is not a measurement
of transferred bytes or elapsed time. The writer still scans the full image;
direct dirty tracking, demand paging and production cost bounds remain open.

## Reproduce

Use Node 24 and the pinned dependencies. Complete the
[signal build and qualification](WASM_SIGNALS.md#reproducing-the-run) first,
retaining its work directory and matching clean compiler checkout. Then run
from the repository root:

```sh
npm ci --ignore-scripts
npm run chronolog:check
node --test tests/native-auto-state.test.mjs tests/native-linux-step-state.test.mjs
node experiments/linux-wasm/kernel-step-gate.mjs --work "$SIGNAL_WORK" --chronolog "$CHRONOLOG_SOURCE"
```

The gate consumes only checked prepared artifacts and writes
`kernel-step-result.json` to the work directory. The compiler checkout is
pinned separately from the vendored runtime. See the
[workflow](../.github/workflows/linux-wasm.yml) for both build paths.

## Limits

The [private exec test](WASM_EXEC.md) is a separate executable and ABI
qualification, not an extra command accepted by this topic. Exec from a
handler, unreviewed binaries, general interactive Linux, a package distribution,
and autonomous service progress remain outside this gate. A well-formed image
or a valid one-step result does not prove its history. The prefix verifier
starts at its own boot seed; the general checkpoint trust policy is unchanged.

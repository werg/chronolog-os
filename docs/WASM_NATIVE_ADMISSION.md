# Received native continuation admission

The native Linux experiment now checks received snapshots before constructing a
Wasm memory, global or instance. This is the admission boundary for its exact
pinned compiler and adapter. It does not accept arbitrary Wasm state or establish
that a snapshot follows from an authorized predecessor.

The implementation is
[`kernel-snapshot-admission.mjs`](../experiments/linux-reentry/kernel-snapshot-admission.mjs).
The automatic adapter invokes `admitAutomaticMachineSnapshot` before creating its
work meter or normalizing an instance. Machine identity binds the admission format,
implementation digest, adapter, code and resource policy. Expected program hashes,
export inventories and limits come from that qualified descriptor. The received
snapshot cannot replace them.

## Inventory and allocation order

Admission first bounds the encoded input and checks JSON nesting, node counts and
object widths. Duplicate decoded keys, including escaped duplicate names, fail.
Integer wrappers have a canonical decimal spelling and an explicit width limit;
they are checked before `BigInt` conversion. Unknown schema fields are rejected.
Base64 must use its canonical alphabet, padding and pad bits; permissive decoding
does not repair a damaged image.

The next pass checks the complete conditional state graph:

| State | Required checks |
| --- | --- |
| Guest memories | Unique IDs, exact page count and image length, pinned maxima, aggregate reserved capacity, and references from live or retained task images. |
| Globals | Exactly the compiler's ordered saved exports, signed i32 values, and, for new inventories, stopped Asyncify state and enabled polling. Fuel and task depth use their separate shared ledgers. |
| Control stacks | Exact declared capacity, bounded aggregate capacity, aligned used pointer, correct end pointer and consistent suspended-instance membership. |
| Tasks | Dense task IDs, unique live kernel addresses, saved CPU owners matching the kernel words, bounded call depth, exact kernel/user instance presence, and one active automatic invocation. |
| Executable images | Unique generation IDs below the next-generation counter, an existing memory, and entry bindings consistent with live host frames. Shared memory may have several distinct images. |
| Host frames | Reconstruct each task's live calls from ordered entries, matching returns, halts and executable retirements. Require the same live frames in the resumable control state. |
| Waiting | Aligned in-range atomic address, exact integer width, bounded token, explicit logical timeout or notification, and a matching completion token. |
| Work and preemption | Match each task's completed slices to acknowledgments and returns. Check that the last transition's charges fit each cumulative total, with the rest fitting the earlier transition budgets. |
| Staging and diagnostics | Bounded executable staging, exact known trace variants, bounded console output and metadata. Diagnostic records do not authorize execution or effects. |

After all checks succeed, the adapter creates isolated candidate instances,
normalizes the pinned constructors within their existing fuel limit, restores all
shared images, globals and stacks, and resumes the saved invocation. A malformed
ledger cannot run a constructor first. A rejected candidate never mutates the
caller's snapshot string or an already retained predecessor.

## Bounds

The default bounds are deliberately finite and form part of the adapter profile.
Callers can tighten them; a received image cannot increase them.

| Resource | Maximum |
| --- | ---: |
| Aggregate guest-memory capacity | 64 MiB |
| Aggregate private control stacks | 160 MiB |
| Aggregate executable staging | 16 MiB |
| One staged executable | 4 MiB |
| Non-image metadata | 16 MiB |
| Worker tasks | 128 |
| Recorded host operations | 200,000 |
| Live host frames per task | 64 |
| JSON nesting | 48 |
| JSON nodes | 4,000,000 |
| Nested signal interruptions in the qualified signal profile | 32 |

The explicitly named `signals-exec/v1` profile permits 80 MiB of aggregate guest
capacity while a private parent, old child image and replacement image coexist.
Other profiles retain the 64 MiB ceiling. Its image records name exactly one of
the two locally qualified user programs; a received state cannot introduce a new
module or relabel its saved globals as another program's state.

The encoded-size ceiling also accounts for base64 expansion. Its raw JSON scanner
checks these limits before allocating the decoded object graph. The input string
already belongs to the caller; this API cannot undo memory spent receiving that
string. A transport or CAS loader still needs its own byte limit before reception.
The admission pass performs bounded linear image/metadata work. The
[paged CAS codec](WASM_NATIVE_CHECKPOINT_PAGES.md) deduplicates unchanged image
pages, but capture still scans full images; dirty-page capture remains separate.

## Repeated replacement and exit

The [shared-image test](../tests/native-lifetimes.test.mjs) opts into
`execution.releaseOnHalt` with `signals-exec/v1`. The policy changes the
machine binding and the work charged for retiring stacks and frames.
The default profile retains the private child's final memory for inspection.

Both modes count the old control stack while building a replacement. They
bound all executable staging together and discard unfinished compilation on
exit. In release mode, admission reconstructs the memory owners from the
ordered spawn, compilation, installation, retirement and exit records.
A shared clone keeps its original memory across the parent's two replacements.
The host frees that memory when its last owner exits. The test compares
all eight cold successors with a retained machine and checks that uninterrupted
execution reaches the same guest state.

## State that remains conditional

Memory and control-stack bytes can pass structural checks and still be incorrect
for their claimed history. They can also lead to an ordinary guest trap. Admission
does not interpret every private Asyncify stack slot or replace replay of the
transition. A trap poisons only the candidate and yields no successor; the original
predecessor remains available for an independent cold retry.

The upstream compiler's new `chronolog-native-continuation-inventory/v1` metadata
enumerates memories, global roles, fixed tables, segments, export signatures and
imports. It explicitly labels passive segments that need audited constructor
normalization. A mutable table, external reference, exception object, different
import protocol or unrecorded resource requires a new qualified state contract;
an unknown field cannot silently stand in for it. Earlier source-pinned compiler
revisions retain their original metadata and evidence.

The reentry adapter supports user-entry, syscall and preemption frames.
`signals/v1` separately admits nested signal-handler
frames and ordered interruption records. An acknowledged interruption can remain
live while its handler executes, but its event number cannot be reused. Each live
interruption has exactly one matching preemption frame. The actual source-built
kernel gates determine whether a profile is qualified; this schema by itself is
not a Linux compatibility claim.

One paid user poll may reach several configured work targets. Its checkpoint
records every such target, in order, in `frontier.reached`. Admission checks that
the entries form a contiguous slice of the bound targets, agree with the first
reported index and target, end at the saved next cursor, and leave no due target
unreported at that poll. Kernel checkpoints can occur after an unpolled constructor
charges user work and before the next user observation. A target reached by that
work is observed at the first subsequent paid user poll.

`signals-exec/v1` adds an explicit pending replacement image and a saved root
user-entry boundary. Between installation and `user.unwind`, both generations,
their separate memories and their complete instance states remain present. Live
frames still refer to the old generation. The replacement's control stack counts
against the same aggregate bound; its memory cannot alias the old image or another
staged image. Retirement clears abandoned frames and interruption records together
while preserving the task's work ledger. The fixture admits exactly two distinct
locally prepared user modules. Every image's `program` discriminator selects the
bound `user` or `replacement` hash and its corresponding saved-state inventory.
An arbitrary new executable cannot enter through a received checkpoint.

The accepted Chronolog input cut, seed authority, independent derivation execution
and effect policy remain the surrounding application's responsibility. Neither a
well-formed snapshot nor an authenticated producer claim supplies those decisions.

## Executable checks

Run the standalone admission gate with the repository's pinned Binaryen installed:

```sh
node --test tests/native-snapshot-admission.test.mjs
```

It uses an actual Asyncify module and the automatic adapter to compare retained
execution with newly allocated cold instances over several quantum sizes. Seeded
malformed snapshots must fail before any `WebAssembly.Memory`, `Global` or
`Instance` construction. Other checks cover wire ambiguities, resource ceilings,
closed memory/task/frame/wait graphs, and an unchanged retryable predecessor
after a received candidate is refused. An ordinary fixture also reaches its
declared Wasm `unreachable` during normal execution: retained and cold candidates
return no successor, while an earlier finite prefix remains retryable. No saved
kernel-memory alteration is used to trigger that error path.

The source-built [Linux signal and exec gates](WASM_NATIVE_REENTRY.md) run this
same admission function on their real saved images. The earlier
`experiments/linux-wasm/` fixtures retain their separate, incompatible
[`kernel-auto-state.mjs`](../experiments/linux-wasm/kernel-auto-state.mjs)
snapshot contract. See
[automatic native transitions](WASM_NATIVE_QUANTA.md) for the execution and
accounting contract and [the experiment README](../experiments/linux-wasm/README.md)
for source and toolchain provenance.

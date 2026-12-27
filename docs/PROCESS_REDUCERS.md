# Chronolog Process Reducers (`os/<name>`, `procs`)

Chronolog models computation as deterministic, replicated state transitions — never hidden daemons, PTYs, or side-channel workers. Every process runs **inside a reducer** over content-addressed state (`chronolog/vfs`, `chronolog/sql`, `chronolog/source`), attested by its submitter and zero-exec verifiable by trusting replicas.

## Architecture: Bridging the Barbell

Chronolog provides two tiers behind one unified tool contract (`chronolog-tool/v1`):

| Tier | Topic / Profile | Cold Setup | Warm Command | Memory / Footprint | Best For |
|---|---|---|---|---|---|
| **1. Svelte Wasm OS** | `os/<name>` (`wasi-proc-v3`) | ~200 ms (zero boot) | ~15–150 ms | ~3.8 MiB `.wasm` | Default shell, coreutils, SQL, CAS-native Git, `/pkg/<name>` pipelines, agents, Tendriller Commons/Desktop |
| **2. Resumable Wasm Process Trees** | `procs` (`chronolog/proc-tree`, `wasi-proc-v3`) | Instant | Bounded quanta | 4 KiB `MerklePageFile` CoW pages | Long-running daemons, interactive TUIs/Canvas/View apps, O(1) CoW `fork`, reactive watches, fenced durable continuations |

## Tier 1: Svelte Wasm OS (`packages/wasm-os/`)

`os/<name>` runs `chronolog-shell.wasm` (~3.8 MiB `wasm32-wasip1` Rust binary) directly under `wasi-proc-v3`:
- **Demand-paged `/mnt`**: mounted directly over `chronolog/vfs` Prolly + 4 KiB `MerklePageFile`, tracking fine-grained path and directory read digests so concurrent edits to unrelated files never invalidate claims.
- **Read-only CAS `/pkg/<name>`**: immutable Wasm packages hot-installed in 1 fact (`installOsPackage`) with zero reboots and zero checkpoint bloat.
- **Direct `chronolog_proc` imports**: `log_query`, `sql_query`, `sql_exec`, `source_query`, `source_push`, `cas_get`, `cas_put`, `sha256`, `sha1`, `deflate_raw`, `inflate_raw`, `spawn`.
- **In-process coreutils + CAS-native Git**: zero subprocess overhead for everyday POSIX pipelines and wire-compatible `chronolog/source` Git (`init`, `add`, `commit`, `push`, `clone`, `pull`, `log`, `diff`, `status`, `branch`, `checkout`).
- **Atomic multi-topic facts**: writes to `/mnt`, `db` and `source` go to those topics with the run's answer (`applies`) and apply in the same write, all or none.

## Tier 2: Resumable Continuations & O(1) CoW Fork (`chronolog/proc-tree`)

Long-running Wasm computations are compiled by Chronolog's pausing pass, which lets them stop at any loop or call (`wasi-proc-v3-quantum.ts`), and run in bounded fuel quanta:
- Linear memory is checkpointed in a 4 KiB `MerklePageFile` (`ramRoot`), writing only dirty pages per quantum; the frames of the stopped calls are stored as a separate CAS blob (`stackRoot`).
- What a program starts itself (`fork`, `posix_spawn`, pipelines) runs in its own row, on one schedule, saved in one checkpoint and one fact a step. `processes` lists them (Chronolog's docs/WASI_PROCESSES.md, "A long-running job").
- The topic's `fork` command creates a process row sharing the parent's `checkpointRoot` and `ramRoot` in **O(1)** with zero bytes copied.
- Continuation fencing (`{ incarnation, branchId, expectedCheckpointRoot, consumedStepId }`) prevents double-resume races.
- Pure derivations (`reads.pure === true`) are globally memoized across logs and branches by canonical derivation hash.

## Typing into a process (`@chronolog/wasm-os/process-input`)

`openProcessInput({ app, pid, proc, shown })` is one person's input to one process. `input.act({ kind: 'text', data })` shows the others at once what the program makes of it, as a draft of the log, and writes it once when it ends. When that is, and who gets it, is [Chronolog's to say](https://github.com/werg/chronolog/blob/main/docs/DRAFTS.md).

- **An act that finishes something** (Enter, a control key, a signal) is given with `now`, and is written at once. A line that the terminal collects, and text that it doesn't show, such as a passphrase, stay on the device until then.
- **Single keys count only after the input that was last when they were typed**, or after one's own. If somebody else was first, the process takes nothing of them, and `input.refused` has the text and the reason (`proc:input_moved`). With `together` they land behind the other's.
- **Text the program has no room for** is sent again in pieces as it reads (`input.waiting`).
- `input.open` is what isn't written yet, and `input.discard()` takes it back.
- For a process that nobody else sees, `app` is `writtenAtOnce(write)`: each act is written as soon as the one before is.

## Unified Tool Contract (`chronolog-tool/v1`)

Both tiers, `os/<name>` and `procs`, expose `{ query: 'describe' }` returning `format: 'chronolog-tool/v1'` with capabilities, builtins/packages, and `supportsBranchPreview: true`. Both humans and agents can preview edits locally on `app.branch({ domain: 'os' })`, inspect diffs, and `publish()` atomically.

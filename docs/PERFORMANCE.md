# Performance harness

`scripts/bench-os.ts` measures what a Chronolog OS user waits for. `scripts/bench-shell.ts` is the focused shell benchmark.

```sh
node scripts/bench-os.ts --output bench.json                 # the OS flows
node scripts/bench-os.ts --check default                     # compare with the budgets
node scripts/bench-os.ts --scenarios os --profile-dir prof   # one .cpuprofile per OS scenario
node scripts/bench-os.ts --update-budgets default            # rewrite scripts/bench-os-budgets.json
npm run bench:os:check                                        # what CI runs: the OS flows against the budgets
```

Each group runs in a new process. Pin it to one core on a hybrid CPU, for example `taskset -c 2`. The report records the Node version, commit, load average and free memory at the start and end. A run with a one-minute load above half the CPU count has `heavyLoad: true`. Do not quote its wall times as quiet-machine numbers.

## Scenarios

| Result | What runs |
| --- | --- |
| `prepare-os-image` | Assemble the host image in an empty store and walk its graph to index the nodes the host holds. |
| `create-os-shared` | Bind that image by reference from a device with an empty store. The host is in memory. |
| `first-prompt-shared` | Execute the first echo on that device. `sinceDeviceStartMs` includes log creation, opening the session, binding the drive and OS, and executing the command. Image preparation is measured separately. |
| `create-os-shell` | Bind only the shell in an empty store using `packages: null`, the workload before the default image included preinstalled packages. Keep its original 5,424 ms ceiling. |
| `create-os-cold` | `createOs` in a new process, after a log and its drive exist. The image carries the preinstalled nixpkgs commands, as every OS does. `phases` adds imports, log open and the drive binding. |
| `first-prompt` | The first `echo` after `createOs`. `sinceProcessStartMs` counts from process start. |
| `create-os-warm` | A second `createOs` on the same store. |
| `shell-echo`, `shell-ls`, `shell-pipeline` | Read-only commands. They are answered from a simulation and do not write to the log. |
| `shell-write` | A command that changes the drive: signed, folded and synced. |
| `install` | `installOsPackage` of `jq`, then its first run (`firstRunMs`). |
| `window-open`, `window-keystroke` | The Desktop's process topic, as `bindProcTree` binds it: spawn the shipped `pi` TUI with its first quantum, then send `/model alpha` to the first window while all windows stay open. |


## Counters and budgets

Each OS result carries per-operation counters:

- `usage.wasmOps`: guest fuel
- `counters.perf`: Chronolog's `perfCounters()`, for example `mldsa65.sign` (signatures), `mldsa65.verify`, `sha256Sync.bytes`, `cbor.decode.bytes`, `vm.reduce` (reducer invocations)
- `counters.store` and `counters.hostStore`: bytes the session and the in-process service wrote
- `counters.finalityWaits`

The log's notary key is held by nobody, so nothing becomes final. A flow that waited for finality would time out after two minutes. A call to `finalized()` from a flow increments `finalityWaits`, and its budget is 0.

`scripts/bench-os-budgets.json` holds the budgets, generated on main with `--update-budgets default`. CI runs `npm run bench:os:check` (`--check default`) in its own `bench-os` job of the [engine workflow](../.github/workflows/sandbox-and-replay.yml), so a failure elsewhere never skips it. The `os` group runs on canonical Wasm (`CHRONOLOG_JETS=0`) unless `--jets` is given, so its counters are the same on a machine with or without the native jets built. Fuel and machine states must match exactly. Other counters may grow by half, so that a step up fails and ordinary growth doesn't. Wall-time ceilings are three times a measurement under load, so they catch only gross regressions. Rewrite the budgets with `--update-budgets` after an intended change, and explain the change in the commit. `--update-budgets` replaces the budgets of the scenarios it ran and keeps the others. `--check` fails on a result that has no budget, and on a missing budgets file: an unchecked result is no evidence.


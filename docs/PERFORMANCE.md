# Performance harness

`scripts/bench-os.mjs` measures what a Chronolog OS user waits for. `scripts/bench-shell.mjs` and `scripts/benchmark-wasi-jet.mjs` remain the focused shell and Wasm-engine benchmarks.

```sh
node scripts/bench-os.mjs --output bench.json                 # OS flows + RISC-V hot loop
node scripts/bench-os.mjs --vm --check default                # also boot Linux; compare with the budgets
node scripts/bench-os.mjs --scenarios os --profile-dir prof   # one .cpuprofile per OS scenario
node scripts/bench-os.mjs --vm --update-budgets default       # rewrite scripts/bench-os-budgets.json
npm run bench:os:check                                        # what CI runs: OS flows and hot loops against the budgets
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
| `riscv-loop-<engine>` | An 11-instruction S-mode loop under Sv39 for 50 M cycles, with a store and a load per iteration. |
| `riscv-loop-machine-<engine>` | The same loop in M-mode. The JIT does not compile M-mode loads or stores, so this loop is interpreted on every engine. |
| `riscv-loop-machine-exit-<engine>` | An M-mode ALU loop that stores and loads in a cold block every 256 iterations. The JIT compiles the loop, and the cold block runs in the interpreter. |
| `riscv-loop-bare-<engine>` | The Sv39 loop in S-mode with paging off. The JIT leaves its code at every load or store. |
| `vm-boot-<engine>`, `vm-command-<engine>` (`--vm`) | Alpine boot to `CHRONOLOG_ALPINE_READY` in the `vm/<name>` boot derivation, then one shell command with a drive write on the booted image. |
| `vm-create-boot`, `vm-create-image` (`--vm`) | `createMachine` twice in one session with the default engines. The first boots (`boots` 1). The second has the same boot key and starts from the first's image with an `image` command (`boots` 0, budget `equal`). `firstCommandMs` is its first command. |

The engines are `wasm` (the canonical `reactor.wasm`), `interp` (the native jet with `CHRONOLOG_NO_JIT`) and `jit` (the native jet with Cranelift). Every engine must reach the same device snapshot or RAM root. The JIT reports its compiled instructions (`jitStats.insns`). A JIT run of a loop that the JIT must retire (`sv39`, `machine-exit`, `bare`), or of a Linux boot, that retires 0 instructions is marked `jitBroken` and fails `--check`. `--loops` selects loop variants. Each variant and engine runs in its own process, so JIT statistics are per variant.

## Counters and budgets

Each OS result carries per-operation counters:

- `usage.wasmOps`: guest fuel
- `counters.perf`: Chronolog's `perfCounters()`, for example `mldsa65.sign` (signatures), `mldsa65.verify`, `sha256Sync.bytes`, `cbor.decode.bytes`, `vm.reduce` (reducer invocations)
- `counters.store` and `counters.hostStore`: bytes the session and the in-process service wrote
- `counters.finalityWaits`

The log's notary key is held by nobody, so nothing becomes final. A flow that waited for finality would time out after two minutes. A call to `finalized()` from a flow increments `finalityWaits`, and its budget is 0.

`scripts/bench-os-budgets.json` holds the budgets, generated on main with `--vm --update-budgets default`. CI runs `npm run bench:os:check` (`--check default`, without `--vm`) in its own `bench-os` job of the [engine workflow](../.github/workflows/sandbox-and-replay.yml), so a failure elsewhere never skips it. The `os` group runs on canonical Wasm (`CHRONOLOG_JETS=0`) unless `--jets` is given, so its counters are the same on a machine with or without the native jets built. Fuel and machine states must match exactly. Other counters may grow by up to 10 %. Wall-time ceilings are three times a measurement under load, so they catch only gross regressions. Rewrite the budgets with `--update-budgets` after an intended change, and explain the change in the commit. `--update-budgets` replaces the budgets of the scenarios it ran and keeps the others. `--check` fails on a result that has no budget, and on a missing budgets file: an unchecked result is no evidence. A counter may grow by half over the last recorded run before the check fails; a limit nearer than that failed on ordinary growth and only asked for new numbers.

## Results

### 2026-12-13: RISC-V hot loops after the M-mode JIT fix (d0c5082)

`node scripts/bench-os.mjs --scenarios riscv-loop --engines wasm,interp,jit` with `taskset -c 0-3`. Every measurement was taken under heavy load, so wall times and MIPS are not quiet-machine numbers. The table gives the median MIPS and the range. "Before" is the jet built at 1aa787f, run with this harness in 3 rounds (one-minute load 19-24). "After" is the jet built at d0c5082, run in 5 rounds (load 19-24). A separate run at 1aa787f under heavier load (about 30, `taskset -c 2`) measured the Sv39 loop at 27-42 MIPS for wasm, 74-85 for interp and 471-520 for jit, and bare S-mode JIT at 26 MIPS. Compare the load each run reports, not runs from different days.

| Loop | wasm before / after | interp before / after | jit before / after |
| --- | --- | --- | --- |
| `sv39` | 95 (93-98) / 105 (97-131) | 156 (146-188) / 176 (160-236) | 1384 (1177-1837) / 1100 (1007-1813) |
| `machine` | 81 (65-94) / 91 (70-111) | 123 (119-152) / 142 (131-148) | 132 (110-145) / 135 (123-174) |
| `machine-exit` | 99 (79-134) / 121 (104-169) | 204 (184-253) / 254 (208-277) | 192 (189-201), `jitBroken` / 3777 (2574-5656) |
| `bare` | 75 (73-105) / 97 (76-132) | 137 (127-185) / 152 (120-204) | 91 (69-96) / 85 (70-116) |

JIT statistics are deterministic and the same in every round:

| Loop | Before | After |
| --- | --- | --- |
| `sv39` | 1 compile, 50,077,423 insns, 2 calls, 0 bails | the same |
| `machine` | 0 compiles, 0 insns | 0 compiles, 0 insns |
| `machine-exit` | 0 compiles, 0 insns (`--check` fails) | 1 compile, 50,001,320 insns, 19,533 calls (one per cold-block exit), 0 bails |
| `bare` | 3 compiles, 40,951,957 insns, 9,102,940 calls, 9,102,938 bails | the same |

Compilation takes 0.4-5.0 ms per run after the fix and took 1.2-14 ms before. The 14 ms was the first run after a build.

- d0c5082 fixes the M-mode loop whose loads and stores sit in a cold block. Such a loop goes from 0 JIT instructions to running entirely in JIT code apart from that block, at roughly 15 times the interpreter's speed.
- An M-mode loop with a load or store in its hot block still runs in the interpreter (`machine`). The JIT has no M-mode RAM path.
- In bare S-mode the JIT bails at every load or store, once per iteration. It is slower than the interpreter there.
- `sv39` changed only within noise, and its deterministic statistics did not change.

`--scenarios vm-boot --engines interp,jit` was run once after the fix, at load 17-19. Alpine booted to its ready line in 10.0 s with interp and in 11.4 s with jit. The shell command took 0.45 s with interp and 0.55 s with jit. Both engines reached the same RAM roots, and the roots matched the budgets. The JIT made 452 compiles, which took 1.74 s, and it retired 115,424,124 instructions in 2,744,410 calls with 41,248 bails. Compile time outweighs the speedup in a single boot.

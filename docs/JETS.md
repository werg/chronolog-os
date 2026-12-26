# Chronolog Jets Architecture (`JetRegistry` & Differential Quarantine)

A **jet** is an optional, purely local native accelerator for a canonical Wasm derivation or host primitive. Jets never change consensus: the canonical Wasm module remains the sole normative definition, and trusting replicas never need any jet at all.

## Core Contract (`@chronolog/kernel`)

- **`chronolog-jet-manifest/v1`** (`JetManifest` + `parseJetManifest`): declares a jet's `id`, `version`, `profileId`, `targetHash` (exact CAS SHA-256 of the canonical Wasm program it accelerates), `abi` (`napi` | `wasm-native` | `host-js`), and optional `platform`.
- **`JetRegistry`**:
  - Resolves a registered jet by `(targetHash, profileId)`.
  - **`auditMode: true`** (on `OpenLogApplicationOptions` / `QuickJsSandbox`) bypasses all jets unconditionally to force canonical Wasm execution.
  - **Deterministic differential spot-checking** (`auditSampleRate`, `shouldAudit(seed)`): periodically runs both the jet and the canonical Wasm oracle, compares canonical outputs byte-for-byte, and on any mismatch calls **`recordDivergence(jet, reason)`** — immediately **quarantining** the jet so all subsequent invocations fall back to canonical Wasm and emitting a structured `JetDivergenceRecord`.

## Built-in Jets

1. **RV64GC Cranelift N-API Jet (`packages/riscv-core/jet/`)**:
   - Zero-external-crate pure-Rust Node N-API v8 `cdylib` (`chronolog_riscv_jet.node`, built with `npm run build:riscv-jet`) wrapping `AnyMachine` + Cranelift JIT over `NativePagesHost`.
   - Verified 100% bit-identical (`snapshot`, `ramRoot`, `result`, `reads`, `UsageVector`) against `reactor.wasm` in `tests/riscv-jet-parity.test.mjs`.
   - Loaded by default in Node when it is built (see Zero-Config Loading below), or explicitly via `packages/riscv-core/ts/riscv-jet.mjs` (`registerRiscvMachineJet(registry, emulatorHash)`).
   - **Wasmtime WASI N-API jet (`packages/wasi-jet/`)**: runs `wasi-proc-v3` programs natively with Cranelift (`wasmtime-<platform>-<arch>.node`, built with `npm run build --prefix packages/wasi-jet`), one jet per program root: the shell and the starter `/pkg` tools. Compiled code is cached in a private directory and reused across restarts. Fuel, output and reads equal the canonical Wasm run (`tests/wasi-jet.test.mjs`). It must be asked for: [below](#the-wasi-jet-is-off-unless-asked-for).
2. **`wasi-proc-v3` Host Primitive Jets**:
   - `chronolog_proc.sha256` & `chronolog_proc.sha1` (direct native host hashing)
   - `chronolog_proc.deflate_raw` (deterministic `fflate`) & `chronolog_proc.inflate_raw` (`node:zlib` with `fflate` fallback)
   - `chronolog_proc.cas_get` / `cas_put` (zero-copy `getSyncView` CAS access)
   - `chronolog_proc.sql_query` / `sql_exec` & `source_query` / `source_push` (direct reducer/topic bridge)
3. **Zero-Config Loading & Live Diagnostics**:
   - **On by default in Node.** The Node host APIs (`packages/wasm-os/src/os.mjs` and `packages/vm/src/machines.mjs`) call `ensureDefaultJets()` when they load. It registers the RV64 jet, if it is built, and any `CHRONOLOG_JET_MODULES` as the process-wide default registry (`setDefaultJetRegistry`), unless a default is already set. Every `LogApplicationSession` opened afterwards inherits it unless it passes `jetRegistry: null` or `auditMode: true`.
   - With `CHRONOLOG_WASI_JET=1` it also registers the WASI jet, for the shell at once and for the starter tools in the background. Its compiled code goes to `$CHRONOLOG_WASI_JET_CACHE`, else `$XDG_CACHE_HOME/chronolog-os/wasi-jet`, else `~/.cache/chronolog-os/wasi-jet`, created `0700`; a directory others can write is not used (an operator's `CHRONOLOG_WASI_CACHE_DIR` is kept). Program roots are cached there too, so later processes skip hashing the tools.
   - Opt out of every jet with `CHRONOLOG_JETS=0`, or per session as above. `node scripts/test-strict.mjs` sets it for every group but `jet`, so their evidence comes from the canonical engines whatever this machine has built, and the `jet` group checks the jets themselves.
   - The browser entry (`os-browser.mjs`) never loads the native jets; browsers run the canonical Wasm.
   - `enableAutoJets({ auditSampleRate })` (or `createAutoJetRegistry({ setDefault: true })`) installs a registry with explicit options, the WASI jet included. One run in 20 is compared with the canonical one before it is answered, 1 compares every run. A difference is printed as `JET_DIVERGENCE`, the canonical answer is used, and the jet is off for the rest of the session.
   - Call `await session.jetDiagnostics()` (available directly on `LogApplicationSession`, proxied over `LogOwnerPort` / `RemoteLogApplication`, and surfaced in Tendriller's MCP `app_discover`) to inspect `hostAbi`, `auditMode`, `registered`, `quarantined`, `divergences`, `hits`, and `audits`.

## The WASI jet is off unless asked for

A second engine has to be trusted, or compared, to give the same results, and here it buys no speed. Milliseconds on ARM64 (20 cores, Node 24, 2026-12-23), each engine in processes of its own, the median of up to eight further runs in the same process:

| Command | Canonical (V8), first run | WASI jet, first run | WASI jet, compiled earlier | V8, further runs | WASI jet, further runs |
| --- | ---: | ---: | ---: | ---: | ---: |
| `echo` | 170 | 2,039 | 173 | 0.8 | 1.1 |
| `jq` on a line | 625 | 1,265 | 685 | 12.2 | 11.2 |
| `js` one-liner | 1,181 | 4,954 | 696 | 11.1 | 6.9 |
| `sqlite3` select | 482 | 2,614 | 268 | 5.3 | 6.1 |
| `awk`, 200,000 lines | 405 | 466 | 457 | 207 | 281 |
| `zstd -19`, 7 MB | 992 | 1,001 | 1,168 | 413 | 641 |
| `js`, 10⁷ loop turns | 2,350 | 1,685 | 1,758 | 649 | 1,089 |
| `rg`, 7 MB | 968 | 1,403 | – | 638 | 785 |

Over a mix of 1,000 everyday commands the jet took 14.9 ms a command and V8 12.3 ms (x86-64: 24.4 and 22.4). It saves some 0.2 to 0.5 s when a process runs `js` or `sqlite3` for the first time and the code was compiled before. Python, programs that fork and resident programs never use it.

What it is good for is checking: two engines that were written apart and agree say more about a result than either. `npm run difftest:jet` runs the image's commands and generated programs through both (`tests/fixtures/jet-differential.mjs`) and compares output, files, reads and fuel, and each generated program also at the last instruction it has fuel for. A difference is printed with the seed that repeats it.

Of the ways two engines can differ:

- NaN bits: each instruction that makes a NaN is followed by one that makes it the canonical NaN, in both engines. Relaxed SIMD is refused before either engine sees a program; threads are lowered to plain Wasm by the canonical runtime, while `wasi-jet` falls back to canonical execution for threaded modules.
- Fuel and call depth are counted by instructions in the program, the same in both.
- A trap, or fuel that ran out exactly, is never taken from the jet: the canonical engine runs the program again. That covers what an engine has of its own: the size of its stack and the memory it can give.
- What the host reads of a program between two of its instructions (fuel left, call depth, memory) has to come from the engine. The call depth did not until this test: nested programs could start where the canonical engine refuses.

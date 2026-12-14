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
   - **Wasmtime WASI N-API jet (`packages/wasi-jet/`)**: runs `wasi-proc-v3` programs natively with Cranelift (`wasmtime-<platform>-<arch>.node`, built with `npm run build --prefix packages/wasi-jet`), one jet per program root: the shell and the starter `/pkg` tools. Compiled code is cached in a private directory and reused across restarts. Fuel, output and reads equal the canonical Wasm run (`tests/wasi-jet.test.mjs`).
2. **`wasi-proc-v3` Host Primitive Jets**:
   - `chronolog_proc.sha256` & `chronolog_proc.sha1` (direct native host hashing)
   - `chronolog_proc.deflate_raw` (deterministic `fflate`) & `chronolog_proc.inflate_raw` (`node:zlib` with `fflate` fallback)
   - `chronolog_proc.cas_get` / `cas_put` (zero-copy `getSyncView` CAS access)
   - `chronolog_proc.sql_query` / `sql_exec` & `source_query` / `source_push` (direct reducer/topic bridge)
3. **Zero-Config Loading & Live Diagnostics**:
   - **On by default in Node.** The Node host APIs (`packages/wasm-os/src/os.mjs` and `packages/vm/src/machines.mjs`) call `ensureDefaultJets()` when they load. It registers the platform's built native jets (the RV64 jet, the WASI jet for the shell at once and for the starter tools in the background, and any `CHRONOLOG_JET_MODULES`) as the process-wide default registry (`setDefaultJetRegistry`), unless a default is already set. Every `LogApplicationSession` opened afterwards inherits it unless it passes `jetRegistry: null` or `auditMode: true`. The WASI jet's compiled code goes to `$CHRONOLOG_WASI_JET_CACHE`, else `$XDG_CACHE_HOME/chronolog-os/wasi-jet`, else `~/.cache/chronolog-os/wasi-jet`, created `0700`; a directory others can write is not used (an operator's `CHRONOLOG_WASI_CACHE_DIR` is kept). Program roots are cached there too, so later processes skip hashing the tools.
   - Opt out with `CHRONOLOG_JETS=0` (every jet) or `CHRONOLOG_WASI_JET=0` (the WASI jet), or per session as above. `node scripts/test-strict.mjs` sets `CHRONOLOG_JETS=0` for every group but `jet`, so their evidence comes from the canonical engines whatever this machine has built, and the `jet` group checks the jets themselves, including that a default session runs the shell on the jet.
   - The browser entry (`os-browser.mjs`) never loads the native jets; browsers run the canonical Wasm.
   - `enableAutoJets({ auditSampleRate })` (or `createAutoJetRegistry({ setDefault: true })`) installs a registry with explicit options, such as differential audit sampling.
   - Call `await session.jetDiagnostics()` (available directly on `LogApplicationSession`, proxied over `LogOwnerPort` / `RemoteLogApplication`, and surfaced in Tendriller's MCP `app_discover`) to inspect `hostAbi`, `auditMode`, `registered`, `quarantined`, `divergences`, `hits`, and `audits`.

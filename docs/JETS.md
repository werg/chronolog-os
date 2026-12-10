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
   - Loaded automatically via `@chronolog/wasm-os/jets` (`enableAutoJets()` / `createAutoJetRegistry()`) or explicitly via `packages/riscv-core/ts/riscv-jet.mjs` (`registerRiscvJet(registry, emulatorHash)`).
2. **`wasi-proc-v3` Host Primitive Jets**:
   - `chronolog_proc.sha256` & `chronolog_proc.sha1` (direct native host hashing)
   - `chronolog_proc.deflate_raw` (deterministic `fflate`) & `chronolog_proc.inflate_raw` (`node:zlib` with `fflate` fallback)
   - `chronolog_proc.cas_get` / `cas_put` (zero-copy `getSyncView` CAS access)
   - `chronolog_proc.sql_query` / `sql_exec` & `source_query` / `source_push` (direct reducer/topic bridge)
3. **Zero-Config Loading & Live Diagnostics**:
   - Call `await enableAutoJets({ auditSampleRate: 0.05 })` once at startup (or pass `CHRONOLOG_JET_MODULES=/path/to/jet.mjs`) to auto-register platform-matched native jets via `setDefaultJetRegistry(...)`. Every `LogApplicationSession` opened in the process inherits that registry automatically unless it passes `jetRegistry: null` or `auditMode: true`.
   - Call `await session.jetDiagnostics()` (available directly on `LogApplicationSession`, proxied over `LogOwnerPort` / `RemoteLogApplication`, and surfaced in Tendriller's MCP `app_discover`) to inspect `hostAbi`, `auditMode`, `registered`, `quarantined`, `divergences`, `hits`, and `audits`.

# Chronolog Wasm OS — Tier 2, Tier 3 & Tier 4 Roadmap

> **Baseline (Completed):** Tier 1 is shipped across `chronolog` (`73c00452`), `chronolog-os` (`1b97e47`, `@chronolog/wasm-os@0.1.0`), and `tendriller` (`78f4a8fd`):
> - `chronolog-shell.wasm` (shell, coreutils, `awk`, `xargs`, `grep -E`, `patch`, `tar`/`gzip`/`zstd`, CAS-native `git`, `chronolog pkg|env|proc|fetch` CLI)
> - Core `/pkg/*` Wasm tools: `js` (QuickJS-NG v0.18.0), `jq` (jaq), `rg`, `fd`, `tendril-build` (Oxc), `sqlite3`, `tree-sitter`, `wasm-tools`, `python3` (RustPython + optional pinned CPython 3.13 WASI)
> - Unified `chronolog-pkg/v1` + `chronolog/registry`, declarative `chronolog.env.json` + lockfile + OCI/PyPI/npm importers, O(1) `forkComputer`, WASI FD-preserving Asyncify `chronolog/proc-tree`, `attest: 'deferred'`, zero-config `JetRegistry`, served `/_tendril/sdk/*`, hosted Cloud MCP `page_build`/`page_tool_run`, and Commons in-browser Oxc Wasm builder.

---

## Tier 2 — Specialty Native Wasm Toolchains & Richer Agent Primitives

**Goal:** Eliminate the last common reasons an agent or developer ever needs RV64 Linux `vm/<name>` or a local laptop toolchain.

### 2.1 High-Value `/pkg/*` Wasm Packages (Lazy-Installable from Signed `chronolog/registry` Channels)
> Keep the base `@chronolog/wasm-os` npm tarball lean (~6 MB); publish heavier specialty toolchains into the official signed **`chronolog/registry` Core Channel** (and GHCR OCI Wasm mirror) so logs pull only the CAS subgraphs they declare in `chronolog.env.json`.

| Package | Implementation | Est. Size | Target Workload |
|---|---|---|---|
| `/pkg/ruff` | Ruff (`wasm32-wasip1`, Rust) | ~3.5 MiB | Sub-25 ms Python linting, formatting, and import sorting (`ruff check`, `ruff format`) for Python agent loops. |
| `/pkg/biome` | Biome (`wasm32-wasip1`, Rust) | ~2.8 MiB | Deterministic JS/TS/JSON/CSS formatting & linting alongside `/pkg/oxc` / `/pkg/tendril-build`. |
| `/pkg/duckdb` | DuckDB WASI / `duckdb-wasm` CLI wrapper | ~6–8 MiB | Analytical SQL directly over CSV, JSON, NDJSON, and Parquet files in `/mnt` — covers ~70% of data-science / Pandas agent tasks natively in Wasm. |
| `/pkg/typst` | Typst (`wasm32-wasip1`, Rust) + CAS font pack `libRoot` | ~5–6 MiB | Instant deterministic PDF/SVG/PNG reports, invoices, slides, and technical papers (replaces LaTeX). |
| `/pkg/resvg` & `/pkg/dot` | `resvg` (SVG→PNG) + Graphviz WASI (`dot`→SVG) | ~1.5 MiB each | Deterministic diagrams, architecture graphs, and rasterized charts straight from scripts. |
| `/pkg/cc` | `tinycc` / YoWASP `clang-wasi` + `wasi-libc` `libRoot` | ~1.2–12 MiB | **Full self-hosting inside `os/<name>`:** agents write C/C++ in `/mnt`, compile to `wasm32-wasip1`, and hot-install their own `/pkg/<tool>` in 1 fact. |
| `/pkg/cpython` | Official CPython 3.13 WASI + lazy CAS stdlib `libRoot` | ~6 MiB core + lazy stdlib | Pre-published on the official Core Registry channel so `chronolog env init --preset python` gets full CPython + `pytest`/`pyyaml`/`jinja2`/`sympy` pure wheels with zero manual ZIP download. |

### 2.2 Complete Shell & Workspace Ergonomics
- **Shell parity finishing pass (`chronolog-shell`):** subshell `( ... )` isolation, process substitution `<(...)`, `trap EXIT/INT`, `set -euo pipefail` full semantics, `read -r`, arrays, and `diff -u` unified diff generation (complementing existing `patch` + 3-way `git apply`).
- **One-command `chronolog preview [dir] [--branch <name>]` inside `os/<name>`:** invokes `/pkg/tendril-build`, writes the `chronolog-tree/v1` output ref, and stages a `$publications` preview intent so an agent working purely in a shell gets a live `https://<page>/~<branch>/` URL without leaving the terminal.
- **Official Curated Environment Presets:** publish signed channel locks for `web`, `python`, `data` (`duckdb` + `sqlite3` + `typst`), and `systems` (`cc` + `wasm-tools` + `tree-sitter`).

---

## Tier 3 — Production Mediated Egress, Reactive `proc-tree` Gateways & Multi-Agent Orchestration

**Goal:** Make external APIs, webhooks, background daemons, and multi-agent workflows feel seamless and native while preserving 100% deterministic replay and zero secret leakage.

### 3.1 Upgrade `chronolog fetch` & `http.mjs` to Full CAS-Backed Mediated HTTP (`chronolog-http/v2`)
Currently `http.mjs` caps responses at 16 KiB inline JSON, supports GET only, and requires manual host invocation of `releaseHttpRequest`. Upgrade to:
1. **CAS-backed large responses (`bodyRef: cas:sha256-...`):** Responses >4 KiB are stored in CAS (public or private encrypted partition depending on domain) and referenced by hash in the sealed receipt — allowing megabyte API payloads, package downloads, or document fetches without bloating reducer state.
2. **Typed Methods & Request Bodies (`GET | POST | PUT | PATCH | DELETE`):** Allow bounded JSON/CAS request bodies with strict per-host method & path allowlists in `chronolog.env.json` (`egress.rules: [{ host, methods, pathPrefix, secret }]`).
3. **Host-Side Secret Injection & Response Scrubbing:** Extend `credentials` bindings to support OAuth token refresh, custom headers (`x-api-key`, `authorization`), and declarative JSONPath/field allowlist projections so accidental secret echoes never enter the log.
4. **Optional Non-Replayable Witness Attestations (TLSNotary / Signed Gateway Receipts):** Every committed `chronolog-http-response/v1` receipt is signed by the egress gateway principal with `fetchedAtMs`, `requestDigest`, `status`, and `bodyRef`, creating a verifiable audit trail of *who* observed *what* from the web — while keeping every VM/reducer computation consuming it 100% deterministically replayable forever.

### 3.2 Reactive `proc-tree` + Egress Gateway Daemon (`createEgressGateway`)
Bridge `chronolog/proc-tree` Asyncify continuations directly to `http.mjs`:
- A guest process (JS, Python, or Rust WASI compiled with Asyncify) calls `chronolog_proc.await_http(request)` → stages the `chronolog-http/v2` intent and yields (`status: 'waiting'`, `waitReason: 'http:<id>'`, 0 CPU cost while waiting).
- An authorized host/edge gateway (`createEgressGateway`) watches settled `waiting` processes & `/.chronolog/requests/*.json`, enforces `egress.rules`, executes the HTTP request, commits the CAS-backed receipt, and wakes the exact suspended continuation via `deliver(..., step: true)`!
- **Result:** To the guest program (and coding agent), `fetch()` looks synchronous and natural; to Chronolog, it is 100% deterministic, pauseable, O(1) forkable mid-flight, and replayable years later!

### 3.3 First-Class Multi-Agent & Scheduled Daemons on `chronolog/proc-tree`
- **Deterministic Cron / Timer Triggers:** Wire `nextDeadlineMs` in `chronolog/proc-tree` to Tendriller's Durable Object alarms so resident agent daemons (CI watchers, PR reviewers, nightly data pipelines, webhook processors) sleep at **$0 compute cost** and wake automatically on schedule or incoming messages.
- **Per-Process Capability Attenuation:** Fine-grained VFS path prefixes (`vfsAllow: ['/mnt/home/bot/']`), topic write scopes, and fuel budgets per PID so untrusted third-party agent tools run in tightly scoped sub-processes inside the same log.
- **Browser & MCP Process Inspector:** Live process tree panel in Commons/Tendriller showing active/sleeping PIDs, open FDs, fuel usage, `fork`, `signal`, and `deliver` controls.

---

## Tier 4 — Native Wasmtime/Cranelift Jets, Distributed Compute Farms & Ecosystem Scale

**Goal:** Deliver near-native CPU performance for heavy workloads (`cpython`, `duckdb`, `typst`, `clang-wasi`, large builds) and zero-trust horizontal compute scaling without sacrificing browser/edge portability or consensus determinism.

### 4.1 Wasmtime / Cranelift Native Jet for `wasi-proc-v3` (`@chronolog/wasi-jet`)
- **Architecture:** A platform-specific N-API / Rust `cdylib` wrapping **Wasmtime + Cranelift** with deterministic fuel metering matching `wasi-proc-v3`'s canonical `UsageVector`, AOT compiled artifact cache keyed by `wasmHash`, and direct `chronolog_proc` host bindings.
- **Safety via `JetRegistry`:** Loaded automatically via `enableAutoJets()` (`CHRONOLOG_JET_MODULES`), audited continuously via `auditSampleRate` against canonical JS `WebAssembly` execution, and auto-quarantined on any 1-bit divergence (`recordDivergence`).
- **Impact:** Heavy builds (`clang-wasi`, `duckdb`, `cpython`, `typst`, `tree-sitter` over large repos) execute at near-native speed with sub-millisecond cold module instantiation from cached Cranelift machine code, while browser tabs and Cloudflare Workers continue running the exact same canonical Wasm with zero jets required.

### 4.2 Zero-Trust Distributed Compute & Build Farm Network
- **Public + Team Compute Executors (`createComputeExecutor`):** Stateless worker pools (Cloudflare Containers, Fly.io, bare-metal Linux/macOS nodes with `@chronolog/wasi-jet` + RV64 Cranelift jet) subscribe to `attest: 'deferred'` intents, execute derivations in parallel, and publish ML-DSA-65 signed execution claims (`chronolog-attestation/v1`).
- **Economic & Governance Layer:** Wire Chronolog's existing `chronolog/builders` quorum challenges, non-interactive replay step proofs, and reversible sanctions into Tendriller so users/teams can opt into fast untrusted compute pools with cryptographic verification (fraud-proof fallback + `auditMode: true` spot checks).
- **Cross-Log Shared Pure Derivation Cache (`pure: true` + CAS Mirrors):** Publish deterministic `/pkg/*` builds, `tendril-build` outputs, and Nix/Guix upstream cross-compilations to public HTTP CAS mirrors so identical builds across *different* logs and users hit cache in **~5 ms** instead of recompiling.

### 4.3 Upstream Supply-Chain & Reproducible Build Automation
- **Automated Nix Flake + GNU Guix Channel Build Farm (GitHub Actions):**
  - Reproducibly cross-compiles all Tier-1 & Tier-2 `/pkg/*.wasm` binaries from pinned upstream sources (`flake.nix` + optional `guix.scm`), verifies bit-identical hashes across two independent builders, attaches SLSA/GitHub build provenance, and publishes simultaneously to:
    1. **Official Signed Chronolog Core Registry Log** (`chronolog/registry` + public CAS mirror)
    2. **GHCR OCI Wasm Registry (`ghcr.io/werg/chronolog-pkg/*`, `wkg`-compatible)**
    3. **npm (`@chronolog/wasm-os` via OIDC Trusted Publishing)**
- **Thin Pure-JS Tendriller CLI & Browser Self-Hosting Default:**
  - Retire local native `esbuild` + 50 MiB SEA binary as the default build path in favor of `@chronolog/wasm-os` + `/_tendril/sdk/*`, making every Tendriller page 100% editable, buildable, previewable, and publishable from browsers, phones, and cloud MCP agents with zero local setup.

---

## Suggested Execution Sequence

```mermaid
flowchart LR
  T2["Tier 2 (1–2 wks)<br/>Core Channel + ruff/duckdb/typst/cc<br/>+ chronolog preview + shell polish"]
  T3["Tier 3 (2–3 wks)<br/>CAS HTTP v2 + proc-tree Egress Gateway<br/>+ DO Alarm Cron Daemons"]
  T4["Tier 4 (3–5 wks)<br/>Wasmtime/Cranelift wasi-proc-v3 Jet<br/>+ Compute Pool + Nix/Guix Auto-Farm"]
  T2 --> T3 --> T4
```

1. **First (Highest Immediate Leverage):** **Tier 3.1 + 3.2** (CAS-backed `chronolog-http/v2` + reactive `proc-tree` egress gateway) & **Tier 2.2** (`chronolog preview` + official Core Registry channel hosting CPython 3.13 WASI). Together, these unlock full end-to-end autonomous coding agents (fetch docs/APIs safely → write code → run full CPython/pytest or TS/Oxc → publish live preview URL) entirely inside Chronolog.
2. **Second:** **Tier 2.1** (`ruff`, `biome`, `duckdb`, `typst`, `cc`) published onto the Core Registry channel via the reproducible Nix build workflow.
3. **Third:** **Tier 4** (`@chronolog/wasi-jet` Wasmtime/Cranelift native jet + autoscaled `attest: 'deferred'` compute pool + retiring legacy SEA/esbuild build burden).

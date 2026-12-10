# Configuring a Chronolog Agentic Sandbox

Every Chronolog log is a complete, deterministic, forkable computer (`os/<name>` + `vfs` + `db` + `source` + `chronolog/proc-tree`). Unlike cloud container/microVM sandboxes (E2B, Daytona, Modal, Vercel), it boots in **0 ms**, runs warm commands in **~12–25 ms**, runs identically in browsers, laptops, Edge workers, and servers, and forks the entire computer (files + SQL + Git + suspended process RAM) in **O(1)**.

---

## 1. Quick Start: Declarative `chronolog.env.json` + `chronolog.lock.json`

Declare your sandbox's tools, channels (signed `chronolog/registry` logs), and topics in one file:

```json
{
  "format": "chronolog-env/v1",
  "runtime": "wasm-os",
  "packages": {
    "js": "core:quickjs-ng@0.18.0",
    "jq": "starter:jq",
    "tendril-build": "starter:tendril-build",
    "ast": "starter:ast",
    "python3": "starter:python3"
  },
  "topics": ["vfs", "db", "source", "procs"]
}
```

Resolve and converge any log in code:

```js
import { createOs, runOnOs } from '@chronolog/wasm-os'
import { ENV_PRESETS, lockEnv, applyEnv } from '@chronolog/wasm-os/env'

await createOs(app, { name: 'dev', domain: 'os', drive: 'vfs' })
const lock = await lockEnv(ENV_PRESETS.web, { cas: app.cas })
await applyEnv(app, { lock, osName: 'dev', domain: 'os' })

const res = await runOnOs(app, { name: 'dev', cmd: 'js -e "console.log(1 + 2)"' })
```

---

## 2. Core Wasm-Native Packages (`/pkg/*`)

| Mount | Engine / Crate | Size | Capabilities |
|---|---|---|---|
| Built-in shell | `chronolog-shell.wasm` (Rust) | 1.0 MiB | POSIX/bash (heredocs, functions, `$((...))`, `case`, globs, pipes, redirects), 35 coreutils, `awk`, `xargs`, `grep -E`/`rg`, `chronolog` CLI, CAS-native `git`, structured `result.cwd`. |
| `/pkg/js` | **QuickJS-NG v0.18.0** (C → `wasm32-wasip1`) | **709 KiB** | Full ES2023+ & microtasks, `console`, `process`, `fs`, `path`, `TextEncoder`/`TextDecoder`, native `chronolog.{sql,exec,query,readFile,writeFile,readdir,exists,sha256}`. |
| `/pkg/jq` | **`jaq`** (Rust → `wasm32-wasip1`) | **951 KiB** | Full `jq` filter language (`-r`, `-c`, `-n`, `-s`, `-e`, `--arg`, `--argjson`). |
| `/pkg/tendril-build` (`/pkg/oxc`, `/pkg/ast`) | **Oxc** (Rust → `wasm32-wasip1`) | **2.3 MiB** | `page` (zero-`node_modules` Tendriller page builder w/ CAS importmap), `transpile`/`bundle` (TS/TSX/JSX → ES2022 + minify), `lint` (AST reducer determinism linter + builtin detector), `ast` (LSP-grade symbol outliner), `check` (syntax+semantic diagnostics). |
| `/pkg/python3` | **RustPython** (or **CPython 3.12 WASI** via CAS `libRoot`) | 7.9 MiB | Python 3 with `import chronolog` + pure-Python PyPI wheels mounted read-only under `/pkg/<wheel>/lib`. |

---

## 3. Unified Package Schema (`chronolog-pkg/v1`) & Registry Channels (`chronolog/registry`)

Every `/pkg/<name>` tool uses the exact same `chronolog-pkg/v1` CAS DAG format as Chronolog reducers (`runtime: 'wasi-proc-v3'`), adding optional `tool: { bin, libRoot, env, description }`:
- **`tool.libRoot`**: An immutable `chronolog-tree/v1` mounted read-only at `/pkg/<name>/lib/...` (demand-paged out of CAS — zero bytes copied into checkpoints!).
- **`tool.env`**: Default environment variables merged automatically when spawning the tool (e.g. `PYTHONHOME`, `PYTHONPATH`).
- **Signed Channels (`chronolog/registry`)**: Publish packages into a `chronolog/registry` log (`createPackageRegistry`, `publishRegistryPackage`, `searchRegistry` via FTS5, `installFromRegistry` with publisher verification).

---

## 4. Upstream Ecosystem Importers

- **PyPI pure-Python wheels (`py3-none-any.whl`)**: `importPyPiWheelToCas(cas, { name, version, wheelBytes, expectedSha256 })` unpacks the wheel into a verified CAS `chronolog-tree/v1` mounted read-only at `/pkg/<name>/lib` (zero `pip` runtime mutation!).
- **OCI 1.1 Wasm artifacts (`oci://ghcr.io/...`, `wkg`)**: `importOciWasmToCas(cas, { imageRef })` fetches the Wasm layer, verifies its exact SHA-256 digest, and stores it as a `chronolog-pkg/v1`.
- **CAS SDK / npm library trees**: `importLibraryTreeToCas(cas, { name, version, files })` mounts shared JS/TS assets (such as Tendriller's pre-bundled runtime importmap) read-only at `/pkg/<name>/lib`.

---

## 5. Forking, Resident Daemons, Cross-Log Pure Cache & Offloading

- **Fork the Entire Computer (`@chronolog/wasm-os/fork`)**: `forkComputer(app)` clones VFS + SQL + Git + suspended `proc-tree` continuations in O(1); inspect `fork.diff()`, then `fork.publish()` or `fork.discard()`.
- **Sleep-at-Zero-Cost Resident Daemons (`@chronolog/wasm-os/proc-tree`)**: `bindProcTree`, `spawnProc`, `deliverToProc`, `signalProc`, `forkProc`, `createProcTreeDriver` — WASI+Asyncify daemons consume 0 CPU between inbox deliveries or deadlines.
- **Cross-Log Pure Build Cache**: Pass `pure: true` to `runOnOs` for pure tool/build commands; identical inputs across completely independent logs hit Chronolog's global `wasi-proc-v3` memo with 0 Wasm instantiations.
- **Zero-Trust Compute Offloading (`@chronolog/wasm-os/offload`)**: Lightweight `claims-only` clients enqueue commands with `attest: 'deferred', wait: false` (~2 ms, 0 Wasm executions), fast executors (`createComputeExecutor`) fold once in global order and publish signed claims, and verifiers audit on demand via `queryFinal()`.

## Reproduce the shell comparison

Run from the repository root with Node 24 and the PR base commit available locally.

```sh
npm ci --ignore-scripts
npm run chronolog:check
baseline=$(mktemp)
git show 2157aec73302697a6decddc449bbbbf9161657fa:packages/wasm-os/artifacts/chronolog-shell.wasm > "$baseline"
node scripts/bench-shell.mjs "$baseline"
rm "$baseline"
```

The benchmark runs 48 `cat | cat | wc -c` pipelines per invocation on 15,000 bytes
of stdin. Two OS descriptors share a VFS and the same Chronolog runtime. Each
round alternates which descriptor runs first. The harness checks all 48 outputs
and identical metering across two warmups and eleven timed calls per binary.

| Shell revision | Wasm operations per invocation | Median ms, run 1 | Median ms, run 2 |
| --- | ---: | ---: | ---: |
| Base `2157aec7` | 97,656,603 | 63.0 | 62.2 |
| PR `f18a68b2` | 2,001,158 | 48.0 | 36.4 |

These are two local runs on Node 24.22.3 with the vendored `ae61b210` runtime.
The timings include ephemeral host simulation and vary with machine load.
The operation counts apply to this pipeline workload. Each JSON line includes
the SHA-256 of the shell bytes used in that run.

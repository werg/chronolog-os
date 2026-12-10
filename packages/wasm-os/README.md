# `@chronolog/wasm-os`

Standalone Chronolog-native Wasm OS reducer (`os/<name>` on `wasi-proc-v3`). Turns any Chronolog log into a deterministic, O(1)-forkable, zero-boot computer that runs identically in browsers, Cloudflare Workers, Node.js, and servers — with **zero Linux kernel, zero VM boot, and nothing ever running outside a Chronolog reducer**.

## Included Wasm Runtimes & Tools (`artifacts/`)

- **`chronolog-shell.wasm`** (~1.3 MiB): POSIX/bash shell, 35+ coreutils (`awk`, `xargs`, `grep -E`, `patch`, `tar`/`gzip`/`zstd`), CAS-native `git`, and in-shell `chronolog {sql,exec,query,source,cas,fetch,preview,pkg,env,proc,utc}` CLI.
- **`js.wasm`** (717 KiB): QuickJS-NG v0.18.0 ES2023+ runtime with Node-compat shim and native `chronolog.*` bindings.
- **`jq.wasm`** (949 KiB): Full `jq` JSON processor (`jaq`).
- **`rg.wasm`** (551 KiB) & **`fd.wasm`** (530 KiB): Deterministic `.gitignore`-aware code search & file finder (`--json`, globs, context).
- **`tendril-build.wasm`** (2.3 MiB): Oxc-powered JS/TS/JSX/TSX transpiler, minifier, Tendriller on-sandbox page builder, reducer determinism linter, and AST symbol outliner.
- **`sqlite3.wasm`** (956 KiB): SQLite 3.55 batch CLI (JSON, CSV, FTS5, RTree) over `/mnt`.
- **`tree-sitter.wasm`** (4.2 MiB): Multi-language parser, outliner, and query engine (TS/JS, Python, Rust, Go, C, JSON).
- **`wasm-tools.wasm`** (1.3 MiB): Bytecode Alliance WAT/Wasm compiler & validator.
- **`py.wasm`** (7.9 MiB): RustPython runtime with `import chronolog` and PyPI wheel `sys.meta_path` loader (plus optional pinned CPython 3.13 WASI support via `@chronolog/wasm-os/cpython`).

The host needs the matching `@chronolog/peer-session` runtime. In this
checkout, `npm ci` installs the exact revision in `vendor/chronolog/PIN.json`.
Install `binaryen@123.0.0` when compiling a new Asyncify program. Loading the
precompiled TTY and Canvas2D examples needs no compiler.

## Quick Start

```js
import { createOs, runOnOs } from '@chronolog/wasm-os'
import { installStarterPackages } from '@chronolog/wasm-os/packages'

await createOs(app, { name: 'dev', domain: 'os', drive: 'vfs' })
await installStarterPackages(app, { name: 'dev', packages: ['js', 'jq', 'rg', 'fd'] })

// Read-only commands automatically run ephemerally (~12 ms, 0 log writes);
// modifying commands commit atomically with /mnt (chronolog/vfs).
const res = await runOnOs(app, {
  name: 'dev',
  cmd: 'printf "hello world\\n" > /mnt/hi.txt && rg world /mnt/hi.txt',
})
console.log(res.result.stdout)
```

## Subpath Exports

| Export | Purpose |
|---|---|
| `@chronolog/wasm-os` | Node host API (`createOs`, `runOnOs`, `installOsPackage`, `describeOs`) |
| `@chronolog/wasm-os/browser` | Browser / Workers-safe helpers (zero `node:*` imports) |
| `@chronolog/wasm-os/packages` | Bundled `/pkg/*` starter artifacts & `installStarterPackages` |
| `@chronolog/wasm-os/env` | Declarative `chronolog.env.json` manifests, lockfiles, OCI/PyPI/npm importers |
| `@chronolog/wasm-os/converge` | Atomic `diffEnv` & `applyEnv` convergence |
| `@chronolog/wasm-os/registry` | Signed `chronolog/registry` FTS5 package channels |
| `@chronolog/wasm-os/fork` | O(1) `forkComputer` (VFS + SQL + Git + suspended `proc-tree`) |
| `@chronolog/wasm-os/proc-tree` | Sleep-at-zero-cost Asyncify resident daemons |
| `@chronolog/wasm-os/http` | Effect-mediated allowlisted HTTPS egress & secret projection |
| `@chronolog/wasm-os/jets` | Zero-config `enableAutoJets()` & `createAutoJetRegistry()` |
| `@chronolog/wasm-os/offload` | Non-blocking `attest: 'deferred'` zero-trust compute offloading |
| `@chronolog/wasm-os/core` | Sign, verify and resolve trusted Core preset locks |
| `@chronolog/wasm-os/install-built` | Install digest-approved WASI commands from a public drive |
| `@chronolog/wasm-os/preview` | Verify staged branch outputs and construct a preview tree |

See the [sandbox guide](../../docs/AGENTIC_SANDBOX_GUIDE.md) for CPython,
mediated HTTP, preview publication and compute pools. The [specialty
toolchains](../specialty/README.md) are built separately.

## CLI

```bash
npx chronolog env init --preset web
npx chronolog env lock
npx chronolog env apply --session host.mjs --os dev
```

## License

MIT

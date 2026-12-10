# Configure a Chronolog Wasm sandbox

An `os/dev` topic runs a WASI shell against a log drive mounted at `/mnt`.
Commands can use immutable packages under `/pkg`, a temporary `/tmp` and
explicitly bound topics for SQL, Git and resident processes. The examples
below use Node 24 from the root of this repository. The checked-in commands
work without a Linux image.

## Create a manifest and lock it locally

```sh
npm ci --ignore-scripts
npm run chronolog:check
npm run chronolog -- env init --preset web
npm run chronolog -- env lock
```

`init` refuses to overwrite `chronolog.env.json`. Choose `minimal`, `web`,
`python`, `data`, `systems` or `full`. Review the manifest before resolving
remote sources. The lock pins exact package references and available
provenance. Keep the corresponding bytes in `.chronolog/packages.sqlite`
or another trusted content-addressed store (CAS). A lock alone cannot
reconstruct missing bytes offline. Use `--manifest`, `--lock` and `--store`
to select other paths.

For example, save the following as `report.env.json` and run
`npm run chronolog -- env lock --manifest report.env.json --lock report.lock.json`.

```json
{
  "format": "chronolog-env/v1",
  "runtime": "wasm-os",
  "packages": { "jq": "starter:jq", "sqlite3": "starter:sqlite3" },
  "seeds": { "/mnt/work/input.json": "{\"count\":42}\n" },
  "sql": ["CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY, payload TEXT)"],
  "policy": { "writes": ["db"], "env": { "PROJECT": "reports" } }
}
```

## Review and apply to a log

The host supplies a trusted local ES module exporting `async function openSession()`.
It returns `{ app, close }` for an administrator on the target log. The CLI calls
`close()` on exit. Bind the drive and create the OS first. The example needs
`os/dev`, `vfs` and `db` in the same `os` domain. Listing topics in a manifest
does not create bindings. See the [session setup and rollback test](../tests/env-convergence.test.mjs)
for a complete in-memory example.

```sh
npm run chronolog -- env diff --session ./host.mjs --os dev --lock report.lock.json
npm run chronolog -- env apply --session ./host.mjs --os dev --lock report.lock.json
```

- Review package changes, policy and SQL before applying. Add `--prune` to
  **both** commands to include removal of unlisted packages.
- Apply recomputes the diff, verifies missing package nodes and submits one fact
  with the expected revision. A stale revision or a failed migration rejects
  the whole fact. Review a new diff before retrying.
- Seeds only create missing files. The OS remembers the digest of the **last**
  SQL batch. Make migrations safe to repeat if you switch between locks.
  An unchanged environment submits nothing.
- An explicit `policy` replaces the policy. Inferred library paths and a top-level
  `egress` alone merge into the existing policy. `writes` limits additional
  write topics such as `db` and `source`. The drive is separate.
- A `daemons` entry names a resident process and a previously bound
  `descriptorRef`. New processes start paused. Handle conflicts with existing
  processes explicitly. Pruning packages leaves processes alone.

In application code, pass a separate `sourceCas` to `applyEnv` when the
packages were locked outside the destination app. A simple local example
with an existing `app` is shown below.

```js
import { ENV_PRESETS, lockEnv, diffEnv, applyEnv } from './packages/wasm-os/src/env.mjs'
import { runOnOs } from './packages/wasm-os/src/os.mjs'

const lock = await lockEnv(ENV_PRESETS.web, { cas: app.cas })
const plan = await diffEnv(app, { lock })
if (plan.changed) await applyEnv(app, { lock })
const { result } = await runOnOs(app, { name: 'dev', cmd: 'js -e "console.log(1 + 2)"' })
console.log(result.stdout)
```

## Choose packages

| Source or command | What to expect |
| --- | --- |
| `starter:js`, `starter:node` | QuickJS-NG with relative ESM, mapped bare imports and a text-oriented subset of Node APIs. |
| `starter:jq` | JSON filters via jaq. |
| `starter:tendril-build`, `starter:oxc`, `starter:ast` | Oxc page builds, transforms, diagnostics and outlines. Aliases reuse the binary. |
| `starter:tree-sitter` | Syntax checks, outlines, queries and capture replacements for Python, Rust, Go, C, JavaScript, TypeScript and JSON. |
| `starter:sqlite3` | Batch SQL, JSON, CSV, FTS5 and RTree on SQLite files up to 8 MiB. These files live on the drive separately from the log's SQL topic. |
| `starter:wasm-tools` | Parse WAT, print and validate core Wasm. |
| `starter:python3` | RustPython with the Chronolog bridge. See below for CPython. |
| `cas:sha256-…` | An existing WASI package root. Its graph must be available at apply time. |

The shell also supports `patch -p1`, `git apply --check`, `git apply --3way`,
`cmp`, `comm`, `realpath`, `tar`, `gzip` and `zstd`. See the
[shell examples](../tests/linux-shell.test.mjs) and
[Tree-sitter examples](../tests/linux-tree-sitter.test.mjs).

For a signed channel, supply `channels` in the host session and use
`env lock --session ./host.mjs`. Declare channels in lookup order with
`name`, `logId` and optionally `publisher`, `auditors` and `auditQuorum`.
A spec like `core:tool@^1` selects the highest compatible unrevoked WASI
release from `core`. A bare `tool@^1` searches the declared channels in
order. Range queries require a registry with `packages.versions`. Check
the [registry upgrade instructions](https://github.com/werg/chronolog/blob/codex/wasi-demand-paging/docs/PACKAGES_AND_DERIVATIONS.md)
before upgrading an existing log.

Remote imports run during locking. `npm:name@range` verifies the tarball
integrity and maps supported ESM entries. CommonJS-only libraries remain
data. `pypi:name==version` selects a pure Python wheel and checks SHA-256.
`oci://registry.example/org/tool@sha256:…` verifies the manifest and the
single Wasm layer. To inspect one import without writing a lock, use
`npm run chronolog -- pkg import npm:is-number@7.0.0 --name is-number`.

### Publish a reviewed starter

Use an existing registry bound with `createPackageRegistry`. Have the trusted
host session return `channels: { core: { app: registryApp, topic: 'packages' } }`.
Review the target log and signer and the `jq` entry from the local lock before
running the following command. It signs a real release in that channel.

```sh
npm run chronolog -- pkg publish --channel core --name jq --lock report.lock.json --session ./host.mjs
```

Publication recreates the selected `starter:` package from local artifact
bytes and checks its reference and version against the lock. The mount
becomes the published name. The command waits for a final result and
returns the log ID, topic, publisher, name, version, reference and `changed`.
An identical, unrevoked release from that publisher returns `changed: false`.
A different graph at the same version is a conflict. Update the starter
version and review a fresh lock before publishing changed bytes. This
command does not sign a build attestation or confer auditor approval.

### Use an operator-managed OCI mirror

For `env lock --session ./host.mjs` and `pkg import --session ./host.mjs`,
the host can return an `ociMirrors` Map alongside `app`. The same option
works with `lockEnv` and `importOciWasmToCas`.

```js
const ociMirrors = new Map([
  ['registry.example/team/tool', {
    repository: 'mirror.example:8443/cache/team/tool',
    fetchFn: privateRegistryFetch,
  }],
])
```

Use a host-provided Fetch-compatible function for private access. Without
`fetchFn`, the route uses the normal importer transport. The map covers exact
repositories. When supplied, it rejects unlisted repositories and never
falls back to the origin. The target has no tag or digest. Both requests
use HTTPS, preserve the requested tag or manifest pin and verify the layer.
The lock contains the original reference and digests. The imported bytes
go to the public CAS partition, so only import packages suitable for sharing
with the log.

### Lock an npm dependency graph

For example, a manifest with `"libraries": { "npm": { "strip-ansi": "7.1.0" } }`
also locks `ansi-regex`. Each entry records the exact version, URL, integrity,
archive hash and package root. Required dependency ranges come from the
verified tarball. Apply transfers all selected packages without contacting npm.

QuickJS uses one version per bare name. The resolver tries compatible versions
in descending order, revisiting earlier choices when a later dependency
narrows a range. It stops at 64 names or 128 candidate selections. An
incompatible graph fails the lock. Scoped `@org/lib` mounts at `org-lib`.
If this collides with another mount, set an explicit alias in `packages`,
for example `"math": "npm:@org/lib@^1"`.

The resolver follows regular semver dependencies only. It skips development,
peer and optional dependencies, rejects file and Git ranges, and runs no
install scripts. Libraries must have compatible ESM entry points to execute.

## Run CPython with a pinned standard library

Set `packages.python3` to `"cpython:3.13.17"` in the manifest.
Use the [pinned SDK 24 archive](https://github.com/brettcannon/cpython-wasi-build/releases/download/v3.13.17/python-3.13.17-wasi_sdk-24.zip).
The builder checks the archive digest before opening it. The optional
`--precompile` flag requires `python3.13` on the host and records its version.
Use it for larger imports under the normal 500 million operation shell limit.

```sh
npm run chronolog -- env lock --cpython-zip ./python.zip --precompile
CPYTHON_WASI_ZIP=./python.zip CPYTHON_PRECOMPILE=1 node --test tests/cpython.test.mjs
```

The test runs a CSV report on a real log, re-applies the lock and reads the
resulting JSON from a later shell command. The CPython `chronolog` module
offers file helpers. The RustPython bridge also supports SQL and log queries.

## Preview changes and review network requests

`forkComputer(app)` creates an isolated branch. Run commands with `fork.run`,
review `fork.diff()`, then call `fork.publish()` or `fork.discard()`.
Use [the process helpers](../packages/wasm-os/src/proc-tree.mjs) for resident
process delivery and stepping.

The guest command `chronolog fetch https://api.example.org/items --id items`
only stages a GET. The host binds `http/dev` and `effects` with
`bindHttpEffects`, sets `egress: { mode: 'outbox', allow: ['api.example.org'] }`
and reviews the payload through `releaseHttpRequest`. The signed receipt appears
at `/mnt/.chronolog/responses/items.json`. Responses are limited to 16 KiB.
A crash after the GET can cause a retry. See the [mocked host integration](../tests/http.test.mjs).

## Rebuild the checked-in tools

Run `npm run test:sandbox` to exercise the shipped tools. For local rebuilds
use Rust 1.94.1 with `wasm32-wasip1`, Zig 0.14.1, curl, tar and unzip.
The following checks rebuild in temporary or ignored target directories
and compare the resulting bytes with the checked-in commands.

```sh
node scripts/build-wasm-tools.mjs --check
node scripts/build-quickjs-wasi.mjs --check
node scripts/build-sqlite-wasi.mjs --check
node scripts/build-tree-sitter.mjs --check
```

Omit `--check` to update the corresponding artifacts. The Rust script covers
the shell, jaq and Wasm tools. On Linux, `nix build .#wasm-tools` builds
this same subset with locked inputs. `npm run build:wasm-os:all` also builds
Oxc and RustPython with Cargo.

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

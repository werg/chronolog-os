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

## Resolve a Core preset

For a host with an approved Core registry, request a signed preset explicitly.

```sh
npm run chronolog -- env init --preset web --channel core
npm run chronolog -- env lock --session ./host.mjs
npm run chronolog -- env diff --session ./host.mjs
npm run chronolog -- env apply --session ./host.mjs
```

Return `core: { app, logId, publisher, locks, topic: 'packages' }` alongside
the target `app` and `close` from the session provider. The nested app is
the registry session. Configure its expected log ID and publisher from an
independent trust source. The host checks the preset signature, resolves
the graph against settled releases and repeats the check on application.
A modified graph or revoked release fails the operation. See the
[registry and mirror integration test](../tests/core-channel.test.mjs).
A session with only registry metadata can use a public mirror for the
package bytes. The [Core release guide](../packages/core/README.md)
shows how to configure a mirror and enforce a preset at the host.

When the provider has Core configured, an unmodified curated preset uses
it automatically. `--channel core` requires that provider. For a custom
manifest, remove the preset markers and review the package sources before
locking. The default release selection covers web, Python and systems.
The full signed data preset requires a compatible DuckDB package. The
local data starter uses SQLite.

## Run CPython with pinned libraries

```sh
npm run chronolog -- env init --preset python
npm run chronolog -- env lock --precompile
```

In a fresh directory, this resolves the pinned CPython 3.13.17 WASI
archive and ten library distributions, including pytest, PyYAML, Jinja2
and SymPy. The loader verifies each digest before unpacking. It selects
pure Python files from the PyYAML and MarkupSafe sources and uses the
standard library to measure C long width for SymPy on WASI. It never runs
a package's setup script. To supply a cached interpreter, add
`--cpython-zip ./python.zip`. For just the standard library use
`"python3": "cpython:3.13.17"` under `packages`.

The optional `--precompile` needs CPython 3.13 on the build host. Even
with bytecode, large imports can exceed the default 500 million fuel
budget. The combined guest test runs with an explicit 18 billion ceiling.
An operator can set that limit when creating a dedicated OS with
`createOs(app, { name: 'python', maxFuel: 18_000_000_000 })`. A manifest
may further lower it. Review resource limits per workload.

```sh
CPYTHON_WASI_ZIP=./python.zip CHRONOLOG_PYTHON_LIBS=1 CPYTHON_PRECOMPILE=1 node --test tests/cpython.test.mjs
```

The tests run pytest in the guest, apply a lock twice, and read back a CSV
report committed to the drive. The CPython bridge includes file helpers.
The RustPython bridge also supports SQL and log queries.

## Stage a branch preview

In a web environment, run `chronolog preview ./site --branch draft`.
The command calls `tendril-build`, verifies each output and stages a
`chronolog-preview/v1` intent for `$publications` under
`/mnt/.chronolog/previews/draft.json`. It prints the branch route, with
the origin when `CHRONOLOG_PAGE_URL` is set. This is a prospective URL.
The host calls `readPreviewTree(app, { branch: 'draft' })` from
`@chronolog/wasm-os/preview` to verify settled files and obtain a tree
root. Tendriller's `page_os_preview` handles review and publication. The
route goes live after the page host accepts the publication. The guest
cannot select the main branch.

For a private working copy, use `forkComputer(app)`, run commands with
`fork.run`, review `fork.diff()`, then call `fork.publish()` or
`fork.discard()`.

## Release a mediated HTTP request

Include the OS, drive, `http/dev` and `effects` in one domain. A guest
only stages a request. For example, apply this manifest before running
the command below.

```json
{
  "format": "chronolog-env/v1",
  "egress": {
    "rules": [
      { "host": "api.example.org", "methods": ["POST"], "pathPrefix": "/v2/items", "secret": "secret:catalog" }
    ]
  }
}
```

```sh
chronolog fetch https://api.example.org/v2/items --id item-42 -X POST --json '{"name":"sample"}' --secret secret:catalog
```

Bind effects once. The trusted host supplies the credential provider and
the approval decision. Keep both outside the guest.

```js
import { bindHttpEffects, createEgressGateway } from '@chronolog/wasm-os/http'

await bindHttpEffects(app, { destinations: ['api.example.org'] })
const gateway = createEgressGateway(app, {
  approve: (request, context) => operator.review(request, context),
  credentials: new Map([['secret:catalog', {
    hostname: 'api.example.org',
    header: 'authorization',
    resolve: ({ signal }) => catalog.currentToken(signal),
    refresh: ({ signal }) => catalog.refreshToken(signal),
    fields: ['$.item.id', '$.item.name'],
  }]]),
})
gateway.start()
// Call gateway.stop() when the host shuts down.
```

Return a token string or `{ accessToken, expiresAtMs }` from `resolve`.
An expiring token triggers `refresh`. The gateway accepts Bearer
authorization and `x-api-key`. A credential binding needs either a
projection function or selected scalar fields. Use the smallest useful
projection. Do not place secrets in URLs, guest JSON, CAS uploads or logs.
The credential echo check cannot recognize arbitrary transformations.

Use `gateway.tick()` for an externally scheduled scan. The gateway
observes settled files and HTTP waits on bound processes, validates
policy and commits an ML-DSA-65 observation. A write interrupted after
dispatch stays uncertain. Reconcile its effect ID with the provider
before considering a new request. GET may be retried. The signature
identifies the observing gateway. It does not authenticate the server
independently of that gateway.

The request envelope fits in 8 KiB. `--body-ref` names a public CAS blob
with a default 1 MiB upload limit. Responses above 4 KiB, or smaller
responses whose signature would overfill the envelope, go into domain
content storage. The response limit defaults to 16 MiB. The receipt at
`/mnt/.chronolog/responses/item-42.json` contains the digest and either
inline bytes or a reference. Verify it with `verifyHttpReceipt(receipt,
{ signer, logId, payload })` against the trusted signer and original
request before calling `readHttpBody(app, receipt)`. See the
[public](../tests/http.test.mjs) and [encrypted](../tests/http-private.test.mjs)
integration tests.

## Run resident processes and deferred workers

Use the [process helpers](../packages/wasm-os/src/proc-tree.mjs) to bind
an Asyncify program. Pass `capabilities` such as
`{ vfsAllow: ['/mnt/home/bot/'], topicWrites: [], fuelBudget: 50000 }`
when spawning a PID. A guest can yield through
`chronolog_proc.await_http` and consume the signed receipt through
`read_last_out`. Delivery checks the incarnation, checkpoint and consumed
step before resuming. The host's next deadline drives scheduled wakeups.

The [offload module](../packages/wasm-os/src/offload.mjs) supports both
a long-lived session and an on-demand worker pool. Provision each public
log with a host, genesis and identity authorized to issue claims. Pass only
the log ID from the queue. Use a durable store per target if repeated
cold sync costs matter.

```js
import { createComputePool } from '@chronolog/wasm-os/offload'
const pool = createComputePool({ targets, concurrency: 4, auditMode: true })
try {
  const results = await Promise.all(logIds.map(id => pool.wake(id)))
  for (const result of results) await operator.reviewStatus(result)
} finally {
  await pool.close()
}
```

Each worker closes after its sync. The caller owns queue acknowledgements
and retries. Check status and derivation evidence before acknowledging.
The pool coalesces duplicate wakes per log and never accepts a signing
identity from a message. It runs on public logs only. See the
[optional native engine](../packages/wasi-jet/README.md) for differential
audit configuration.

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

## Run a local process driver

```js
import { createProcTreeDriver } from '@chronolog/wasm-os/proc-tree'

const driver = createProcTreeDriver(app, { topic: 'procs', domain: 'os', onError: console.error })
driver.start()
// Call driver.stop() during host shutdown.
```

A live session wakes the driver on materialization. The driver handles
ready processes and queued messages, then sets a single timer for the next
deadline. When there is no deadline it leaves no polling timer running.
HTTP waits belong to the egress gateway. Session transport and sync can
still do their own work. If the host has disabled live sync and needs to
pull external changes, set an explicit `pollMs` interval. For deterministic
tests, inject `now` and call `await driver.tick()` without starting it.

Opt-in `watches: [{ pid, topic, prefix }]` establish a settled baseline for a
process incarnation. A later observation with a different digest advances the
cursor and enqueues the same signed watch event in one transition. A new driver
reads the cursor after restart. Concurrent scans compete on its sequence, and
the guest receives the event ID and sequence. A watch observes the latest
settled view at each scan, so intermediate states between scans can coalesce.

The Desktop Pi process publishes a virtual HTTP request to `llm.local`. The
browser with live input first settles a claim for that exact process incarnation
and request digest. It records dispatch in its IndexedDB journal before calling
the selected model and stores the result before resuming the process. Reopening
can deliver the retained result with the original operation ID. A crash during
dispatch leaves the outcome unknown until the user cancels or starts a new
request. Forking a pending Pi continuation carries the request beyond its
original live dispatch boundary, so the child must issue a new request. Shared
logs need the OS proc-tree wrapper bound by Desktop provisioning before these
commands are available. Private execution uses the local branch and its browser
journal for recovery while that branch survives.

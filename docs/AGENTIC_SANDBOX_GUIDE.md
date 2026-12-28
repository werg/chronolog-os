# Configure a Chronolog Wasm sandbox

An `os/dev` topic runs a WASI shell against a log drive mounted at `/mnt`
plus live Chronolog virtual mounts: `/src` (`chronolog/source` Git repo),
`/db` (`chronolog/sql` database: `/db/schema.sql`, `/db/tables/*.csv`,
`/db/exec`, and live-mirrored `/db/main.sqlite`), `/www` (`$publications`),
`/proc` (`chronolog/proc-tree`), and `/sys/topics/*`. Commands can use
immutable packages under `/pkg`, a temporary `/tmp`, and explicitly bound
topics for SQL, Git, and resident processes. Unified Desktop pages co-locate
these topics in one `app` domain (older split setups use `os`). The examples
below use Node 24 from the root of this repository. The checked-in commands
work without a Linux image.

## Choose the operation

| Goal | Start here |
| --- | --- |
| Use an existing Desktop | Open its current page URL. Choose **Private** for a local experiment and **Shared** for a room-visible terminal. See [Desktop apps](DESKTOP_APPS.md). |
| Create a Tendriller Desktop | In a registered workspace use `tendril page new my-desktop --template desktop --access read`. This publishes a publicly readable page with restricted writing. Use it only with permission to share the content. See the [integration guide](https://github.com/werg/tendriller/blob/main/docs/WASM_OS_INTEGRATION.md) for access options. |
| Run a command on a direct Chronolog application session | Open the intended log, check the device's membership and bindings, then use `runOnOs`. |
| Change packages, seeds or SQL | Review the environment lock and diff below. |
| Change the shell, interpreter or job builds | Review the [image update](#update-an-existing-image) separately. |

A private Desktop window is local to its browser. A private page has an
encrypted log; shared shell, Python, `/src` Git reads/writes, `/db` SQLite,
and `tendril-build` derivations all run natively inside private domains with
outputs and checkpoints sealed in private CAS (never leaking plaintext or
private hashes to the host). Only public-only continuation chains return
`DERIVE_PRIVATE_DOMAIN_UNSUPPORTED`. Keep private inputs off public domains.

On a fresh or reopened online device, call `await app.caughtUp()` before
using a read to decide whether to create a binding or initialize a drive.
`app.sync()` can finish while checkpoints are loading. An unreadable domain
still needs membership and keys. For an ordinary interactive write, inspect
the local outcome and show the result. Reserve finality for actions that
depend on settlement. For a command that might write, assign and retain an `operationId` before
calling `runOnOs`. If the reply is lost, check the recorded result and
reuse that ID for the same intent. A command that changed nothing (`stored: false`)
leaves no log receipt.

## Set up the environment

In a project that depends on `@chronolog/wasm-os` (in this repository, write
`npm run chronolog --` for `npx chronolog`; on a Tendriller-connected page you
can also use `tendril os env add <pkg>`):

```sh
npx chronolog env add figlet pypi:rich --apply --session ./host.mjs
```

That finds the packages, writes `chronolog.env.json` and `chronolog.lock.json`,
and installs them on the log. Leave out `--apply --session ./host.mjs` to
write the files only. The other commands work the same way:

```sh
npx chronolog env search json                    # what can be added without a build
npx chronolog env list                           # what the manifest asks for
npx chronolog env remove figlet
npx chronolog env apply --session ./host.mjs     # after editing the manifest by hand: locks it, then installs
```

Removing a package also removes what it alone brought in, and says so. What
somebody added by name, or another package still needs, stays. `requiredBy` in
the manifest records this; `env add` writes it. `search` and `list` mark a
package that this version cannot start with `unavailable`.

`./host.mjs` says which log to change; see [apply to a log](#review-and-apply-to-a-log).

| Write | To get |
| --- | --- |
| `figlet`, `nixpkgs:figlet`, `nixpkgs#figlet` | A nixpkgs package, with all of its commands. |
| `pypi:rich`, `pypi:rich==15.0.0` | A pure Python package and what it requires, at exact versions (the newest that fit, unless you give one). |
| `npm:nanoid`, `npm:nanoid@5.1.6` | An npm package. |
| `starter:rg` | A [built-in tool](#choose-packages). |

A nixpkgs package comes from the OS image if it is there, otherwise from the
catalogue of packages converted in advance. If it is in neither and Nix is
installed, the command converts it on this machine, which takes a minute or
more and does not work for every package. Otherwise the error says what to do.

Code can skip the files: `applyEnv(app, { manifest })` from
`@chronolog/wasm-os/env` locks the manifest itself, and `createSandbox` takes
a manifest as its `preset`.

Inside the OS terminal, `pkg` installs from the same catalogue:

```sh
pkg search json
pkg add figlet
pkg list
pkg remove figlet
```

`pkg add` installs for everyone in the OS, at once, under names that nobody has
yet. A member can remove or replace what they installed, and an administrator
anything. For other names, and in an OS bound with `installs: 'administrators'`,
`pkg` files a `sudo` request that names the exact packages, and the people
present vote on it. `pkg remove` also removes what came only with the package.
`pkg search` marks what `needs a newer page version`, and `pkg add` refuses it.
Python and npm packages for one project install with `pip` and `npm`.

`pkg add nix`, or `chronolog env add nix`, adds a `nix` command that evaluates
Nix expressions, flakes on the drive and nixpkgs, and runs the catalogue's
packages: `nix eval nixpkgs#hello.drvPath`, `nix run nixpkgs#figlet -- hi`. With it,
`pkg build ed` builds a package from its recipe inside the OS; so does
`pkg build` with a source directory or the address of a tarball. See
[Building a package](NIX_DERIVATION_ARCHITECTURE.md#building-a-package) and [Nix in the sandbox](NIX_DERIVATION_ARCHITECTURE.md#nix-in-the-sandbox).

## Choose a test image

For a new test that installs its own commands, pass `packages: {}` to
`createOs`. That starts with the shell and avoids building the default
compiler and job image. A missing dependency then fails the test instead
of being satisfied by a preinstalled tool. For a test importing a wheel
into the shipped interpreter, supply the Python package explicitly.

```js
import { createOs, preinstalledPython } from '@chronolog/wasm-os'

const { packages } = await preinstalledPython(app.cas)
await createOs(app, { name: 'dev', packages: { python3: packages.python3 } })
```

This example provides the interpreter only. Use the full image for tests
of the default commands, terminal jobs, compiler or shipped Python library
mounts. See the [package installation test](../tests/env-and-packages.test.ts).

## Update an existing image

Use the matching [OS package and image](../packages/wasm-os/README.md).
Get the image root from the reviewed build for the target host. The root
is a CAS reference, distinct from the download checksum and the environment
lock. Verify the host can supply the image before changing a shared binding.
Use a device with bind authority. Record the current root and check for custom
jobs and limits first.

```js
import { upgradeOs, runOnOs } from '@chronolog/wasm-os'

// app is a direct LogApplicationSession. imageRef is the reviewed CAS root.
await app.caughtUp()
const change = await upgradeOs(app, { name: 'dev', image: imageRef })
console.log(change.upgraded, change.topic)
const { result, code } = await runOnOs(app, { name: 'dev', cmd: 'python3 --version' })
if (!result) throw new Error(code ?? 'OS result unavailable')
console.log(result.stdout)
```

This example uses the standard image settings. Preserve any custom jobs
and limits in the options. Supply either the image root or local package
and shell inputs. An unbound OS returns `OS_NOT_BOUND`. The update
preserves the OS state. It can also extend the bound process tree in a
second write. Existing processes retain their descriptors. After interruption,
check both bindings and retry with the same options to complete any missing
grants. A matching installation returns `upgraded: false`. Verify a **new**
job and a drive read after reopening. Rebuilding the page UI alone leaves
these bindings unchanged.

## Create a manifest and lock it locally

`env add` above writes a manifest for you. Start from a preset, or write one by
hand, for seeds, SQL and policy:

```sh
npm ci --ignore-scripts
node scripts/image.ts
npm run chronolog:check
npm run chronolog -- env init --preset web
npm run chronolog -- env lock
```

`init` refuses to overwrite `chronolog.env.json`. Choose `minimal`, `web`,
`python`, `coding`, `data`, `systems` or `full`. `coding` combines CPython 3.13
and its pinned libraries with Node.js 24 (`node`, `npm`, `npx`), QuickJS (`js`), `rg`, `fd`, `jq`, `sqlite3`,
`tree-sitter`, `oxc`/`ast`, and `wasm-tools`. Review the manifest before resolving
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
  "packages": { "jq": "starter:jq", "sqlite3": "starter:sqlite3", "figlet": "nixpkgs:figlet" },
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
does not create bindings. See the [session setup and rollback test](../tests/env-convergence.test.ts)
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
- An explicit `policy` replaces the policy. Inferred library paths alone merge
  into the existing policy. A manifest with `egress` is refused
  (`ENV_EGRESS_REMOVED`): the sites its programs may use are `policy.network`, below. `writes` limits additional
  write topics such as `db` and `source`. The drive is separate.
- A `daemons` entry names a resident process and a previously bound
  `descriptorRef`. New processes start paused. Handle conflicts with existing
  processes explicitly. Pruning packages leaves processes alone.

In application code, pass a separate `sourceCas` to `applyEnv` when the
packages were locked outside the destination app. A simple local example
with an existing `app` is shown below.

```js
import { ENV_PRESETS, lockEnv, diffEnv, applyEnv } from './packages/wasm-os/src/env.ts'
import { runOnOs } from './packages/wasm-os/src/os.ts'

await app.caughtUp()
const lock = await lockEnv(ENV_PRESETS.web, { cas: app.cas })
// Save this ID with the intended change and reuse it for an uncertain retry.
const operationId = crypto.randomUUID()
const plan = await diffEnv(app, { lock, operationId })
if (plan.changed) await applyEnv(app, { lock, operationId })
const { result, code } = await runOnOs(app, { name: 'dev', cmd: 'js -e "console.log(1 + 2)"' })
if (!result) throw new Error(code ?? 'OS result unavailable')
console.log(result.stdout)
```

## Choose packages

| Source or command | What to expect |
| --- | --- |
| `image:node`, as `node`, `npm` or `npx` | Node.js 24 itself with npm 11: `npm install`, native addons built with `cc`, worker threads, `fetch`, `fs.watch`, TypeScript files. [What works](NODEJS.md#what-works). |
| `starter:js`, `starter:node` | For an OS without the image: QuickJS-NG with CommonJS and ES modules, `node_modules`, every module of Node's by name, its event loop order, streams, `crypto` digests and key derivation, `zlib`, `util.inspect` output and `WebAssembly` 2.0 without SIMD, run by an interpreter. webpack builds with it. Calls nest thousands deep, then comes a `RangeError`, as in Node. A child process runs to its end inside the spawn; `http` is a loopback inside the process; there are no sockets and no worker threads. |
| `starter:jq` | JSON filters via jaq. |
| `starter:tendril-build`, `starter:oxc`, `starter:ast` | Oxc page builds, transforms, diagnostics and outlines. Aliases reuse the binary. |
| `starter:tree-sitter` | Syntax checks, outlines, queries and capture replacements for Python, Rust, Go, C, JavaScript, TypeScript and JSON. |
| `starter:sqlite3` | Batch and interactive SQL, JSON, CSV, FTS5 and RTree. Opening `/db/main.sqlite` (or writing to `/db/exec`) forwards committed transactions directly to the bound `chronolog/sql` topic while discarding rolled-back transactions. They are applied when the command ends, so a second `sqlite3` in the same command line does not see them yet: put the statements in one call, or in two commands; opening ordinary `.sqlite` files under `/mnt` operates on drive files up to 8 MiB separately from the SQL topic. |
| `starter:wasm-tools` | Parse WAT, print and validate core Wasm. |
| `starter:rg`, `starter:fd` | Search text and find files, leaving out what `.gitignore` names. |
| `starter:rustc`, `starter:cargo` | Rust 1.90.0 with its real standard library: `cargo new`, `build`, `run`, `test` and packages from `crates.io`. They need the image's `mrustc` and `cc`. |
| `starter:wcc` | A small C99 compiler with its own libc, for a page without the image's `cc`. |
| `starter:chronolog-tools` | `curl`, `wget`, `npm`, `npx`, `zip`, `unzip` and Git over HTTPS, each request through the owner's approval. |
| `starter:pkg-build` | `pkg build`: builds a package from the plan that `nix build --plan` writes, with the programs of this OS. |
| `starter:zk` | Verifies process proofs. Proving is done outside the sandbox. |
| `nixpkgs:<attribute>` | Every command of a nixpkgs package, each under its own name; the name in the manifest is a label. See [packages from nixpkgs](NIX_DERIVATION_ARCHITECTURE.md#packages-from-nixpkgs). |
| `cas:sha256-…` | An existing WASI package root. Its graph must be available at apply time. |

The shell also supports `patch -p1`, `git apply --check`, `git apply --3way`,
`cmp`, `comm`, `realpath`, `tar`, `gzip` and `zstd`. See the
[shell examples](../tests/linux-shell.test.ts) and
[Tree-sitter examples](../tests/linux-tree-sitter.test.ts).
Programs compiled with `cc`/`c++` (including multi-file builds) and the image's
CPython 3.13 share a full single-job POSIX layer backed by a faster allocator:
`fork`, `exec*`, `kill`, `flock` (between processes of one run; separate runs do
not see each other's locks), `fchdir`, `mmap`/`MAP_SHARED`, POSIX/C11/C++
threads (`wasm32-wasip1-threads`), local sockets (`AF_UNIX` and loopback
TCP/UDP within the job) that also pass open files (`SCM_RIGHTS`), and `setrlimit` for file size,
open files and CPU time. A started program inherits the signal mask and the ignored signals. See [POSIX programs on Chronolog OS](POSIX_ON_WASM.md).

For a signed channel, supply `channels` in the host session and use
`env lock --session ./host.mjs`. Declare channels in lookup order with
`name`, `logId` and optionally `publisher`, `auditors` and `auditQuorum`.
A spec like `core:tool@^1` selects the highest compatible unrevoked WASI
release from `core`. A bare `tool@^1` searches the declared channels in
order. Range queries require a registry with `packages.versions`. Check
the [registry upgrade instructions](https://github.com/werg/chronolog/blob/main/docs/PACKAGES_AND_DERIVATIONS.md#selecting-and-mounting-a-wasi-tool)
before upgrading an existing log.

Remote imports run during locking. `npm:name@range` verifies the tarball
integrity and maps supported ESM entries. CommonJS-only libraries remain
data. `pypi:name==version` selects a pure Python wheel and checks SHA-256.
`oci://registry.example/org/tool@sha256:…` imports a WebAssembly program from a
registry (see [Images from a registry](#images-from-a-registry)). To inspect one import without writing a lock, use
`npm run chronolog -- pkg import npm:is-number@7.0.0 --name is-number`.

### Images from a registry

An `oci://registry/repository:tag` or `@sha256:…` spec takes a CNCF Wasm
artifact, a bare Wasm layer or an image of tar layers (plain, gzip or zstd),
directly or through an index that offers `wasi/wasm` or `wasip1/wasm`. Every
digest is checked. The registry's anonymous token and https redirects are
followed; private registries need a mirror with its own transport.

The command named after the mount runs the image's program with the image's
environment (variables named `CHRONOLOG_*` are left out). The image's files are
at `/pkg/<mount>/lib/`, not at their paths in the image. File modes, empty
directories and symbolic links are recorded in `/pkg/<mount>/image.json`; the
tree at `lib/` holds contents only.

Where the image has arguments or a working directory, the command is a
`#!/bin/sh` script of the package: `<mount> a b` starts the entry point with
`a b`, or with the image's `Cmd` when nothing is given.

x86 and ARM images and WebAssembly components are refused. So are images above
256 MiB unpacked or 16,384 entries, names with `..` or a leading `/`, links that
lead out of the image or to a directory, and layers compressed twice.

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
becomes the published name. A release claims that name and version for
everyone who pins it, so this is the one OS command that uses Chronolog's
finality hook: it prints `pending:` as soon as the claim folds locally, then
waits until the log makes the claim final and returns the log ID, topic, publisher, name, version, reference and `changed`.
An identical, unrevoked release from that publisher returns `changed: false`.
A different graph at the same version is a conflict. Update the starter
version and review a fresh lock before publishing changed bytes. This
command does not say that anybody rebuilt or audited the package.

### Use an operator-managed OCI mirror

For `env lock --session ./host.mjs` and `pkg import --session ./host.mjs`,
the host can return an `ociMirrors` Map alongside `app`. The same option
works with `lockEnv` and `importOciImageToCas`.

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
[registry and mirror integration test](../tests/core-channel.test.ts).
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

In a fresh directory, this locks the OS image's CPython 3.13.18
(`"python3": "image:python3"`, the same `/pkg/python3` every OS runs) and 21
pinned library distributions, including pytest, PyYAML, Jinja2, SymPy and
IPython. The loader verifies each digest before unpacking. It selects pure
Python files from the PyYAML and MarkupSafe sources and uses the standard
library to measure C long width for SymPy on WASI. It never runs a package's
setup script. Each library is mounted at `/pkg/<name>/lib`. The lock names
these directories in `CHRONOLOG_PYTHON_LIBDIRS`, and the image's Python puts
them on its path, after what pip installed, so `import yaml` and `pytest` work
with no pip at run time. Python never looks through `/pkg` to find them,
because touching a package fetches it. pytest runs with
WASI's settings: no faulthandler, no cache directory on the drive and
sys-level capture; plugins load only with `-p`. `python3 -m chronolog_ipython`
starts an IPython session, and `chronolog_ipython.execute(code)` runs one
cell and returns its outputs as MIME bundles. IPython needs about 4 billion
fuel to start. For just the standard library use `"python3": "image:python3"`
alone under `packages`.

The optional `--precompile` compiles the libraries' bytecode with the image's
own CPython; it needs no Python on the build host. An OS
gives a member's run up to 1,000 billion fuel by default, a visitor's 100
billion, and either 2 GiB of memory. Who a run belongs to is in its
signature, so every device applies the same limit. A number set for the OS
(`createOs`, or `maxFuel` in its policy) applies to everybody instead, and a
command may ask for less. Each
program runs within its package's own limits (`tool.limits`): the image's
CPython 256 billion fuel and 2 GiB, the C compiler 1000 billion and
2 GiB, node 2 GiB, the shell and the other image commands 1 GiB, and
those of them that start no other program 100 billion. An operator can
set the OS's caps when creating a dedicated OS with
`createOs(app, { name: 'python', maxFuel: 18_000_000_000 })`. A manifest
may further lower them. No device can stop a run it takes from the log, so
on a page that lets others run programs the limit is what each of their
commands may cost every device that executes it instead of accepting its
signed result. In Node on a busy 16-core machine each billion takes
0.2 to 2 seconds. A run that asks topics hundreds of questions repeats its
work, up to 5 times its limit plus 100 billion in all (Chronolog's
docs/WASI_PROCESSES.md, "What a run refuses"). By default that is up to 20
minutes for a visitor's worst command, and 17 minutes to 3 hours for a
member's; an honest `./configure && make` of GNU hello is 84 billion, 140
seconds. Set a lower
number on a page whose members you do not trust with that. Review resource limits per workload.

```sh
node --test tests/cpython.test.ts
```

It needs the image (the `@chronolog/wasm-os-nixpkgs` package or a checkout's
`packages/nix-autoport`) and either network access
to PyPI or `CHRONOLOG_WHEEL_CACHE` set to a directory of the pinned archives.

The tests run pytest in the guest, apply a lock twice, and read back a CSV
report committed to the drive.

The full nixpkgs image ships dynamically linked CPython 3.13 at `/pkg/python3`, run as
`python3`, `python` or `py`, with the IPython libraries. In a terminal,
`python` and `ipython` run as foreground jobs. Its `chronolog` module reads
and writes files, and reaches SQL and log queries through the
`/dev/chronolog` device, which any program can use:
`chronolog.sql(query, params)` returns `{columns, rows}`,
`chronolog.execute(query, params)` stages a write to `db` (declare it with
`writes: ['db']`), and `chronolog.query(topic, request)` queries any topic.
A refused call raises `chronolog.ChronologError` with its code.

For a first check in the terminal, run `python3 -c 'print(6 * 7)'` and
expect `42`. Use `python` or `ipython` for a live prompt with persistent
variables. Separate `python3 -c` invocations start new interpreters.
For scientific packages, check the [WASI wheel list](PYTHON_WHEELS.md)
and import the required library inside the guest. Host Python packages
are separate. On a compiler image, try [the C and C++ examples](DESKTOP_APPS.md#compile-in-the-browser).
If an older page lacks a tool, inspect its bound image and job descriptors
before changing its environment. A process fork starts from a checkpoint.
Its memory diverges on write.

Programs in C, C++, Rust and Python can use threads. The threads of a process
take turns on one core, at the same points on every device, so they help a
program wait for several things and do not make it compute faster. Use several
processes to use several cores.

A program that a person is likely to open next can be started before they do:
`await startAhead(app, { name: 'dev', argv: ['python3'], tty, cwd })`, with what
the launch itself (`execOnOs`) will name. It tries that launch and sends nothing,
so there is no process, and it takes no more rights than the launch. The launch then finds the
program at its prompt. Another terminal size, directory, environment or changed
file that the program read is another start. `kernel().startAhead()` does the same
for a notebook's Python. Every program of the image starts without a look at the
clock or at random numbers, so all its starts share one answer; one that does look
has only its loaded code ready.

## Stage a branch preview

In a web environment, run `chronolog preview ./site --branch draft`.
The command calls `tendril-build`, verifies each output and stages a
`chronolog-preview/v1` intent for `$publications` under
`/mnt/.chronolog/previews/draft.json`. It prints the branch route, with
the origin when `CHRONOLOG_PAGE_URL` is set. This is a prospective URL.
The host calls `readPreviewTree(app, { branch: 'draft' })` from
`@chronolog/wasm-os/preview` to verify the files as folded locally and obtain a tree
root. Tendriller's local MCP tool `page_os_preview` handles review and publication. The
route goes live after the page host accepts the publication. The guest
cannot select the main branch.

For a private working copy, use `forkComputer(app)`, run commands with
`fork.run`, review `fork.diff()`, then call `fork.publish()` or
`fork.discard()`.

## Use the high-level Agentic Sandbox SDK

For coding agents and shared P2P development workflows, import `createSandbox` or `openSandbox` from
`@chronolog/wasm-os` (or `openSandbox` from browser-safe `@chronolog/wasm-os/browser` /
`@chronolog/wasm-os/sandbox`). It waits for `app.caughtUp()` by default, exposes zero-turn
environment introspection (`inspect()`), direct VFS primitives with optimistic version checks
(`fs.read`, `fs.write`, `fs.edit`, `fs.search`, `fs.find`), speculative O(1) forks (`try(fn)`),
collaborative multi-peer Python notebook kernels (`kernel()`), and JSON-Schema tool definitions
(`agentTools()`) ready for MCP or LLM tool-calling loops.

Call `sb.diagnostics()` or expose the `sandbox_diagnostics` tool for headless agents.
It reads local memory even if the drive is unavailable. It returns `syncError`,
`contentPublishError`, `lastPrefetchError` and the last 32 sandbox warnings in
`recentErrors`. A null session field can also mean the installed runtime lacks
that signal. Prefetch errors describe the last failure and can outlive a successful
demand read. The sandbox and its forks share warning history until reopened.
Treat messages as private and expose the tool only to trusted callers.

For an uncertain signed write, keep the original `operationId`. Errors may also
carry `phase`, `code`, `reason` and `outcome`. Call `await sb.operation(operationId)`
or use `sandbox_operation` with that ID to inspect the live session, including
when calling from a fork. This lookup does not inspect speculative branch writes.
A null result means the session has no record yet. A missing reply or readback
failure can follow a successful write. Reuse the same ID and intent on retry.
For direct Chronolog submissions, supply an ID before calling `submit` so it
survives a lost reply. The tools never automatically replay an uncertain write.

A page can stop at a command that a device cannot finish. Commands that only read still answer.
A command that would have to wait fails with `FOLD_STOPPED`: `error.stopped` says which command it is,
who sent it and when, and `error.sent` whether your change is stored and goes on later. The stops are
in `sb.diagnostics().stopped`, `stoppedCommands(app)` and `chronolog os stopped --session ./host.mjs`.
The command is tried again now and then, at once when the page is reloaded, and when its author sends it again
with the same operation ID. An update may finish it. Until then a member who holds `moderate` can take that one command
back with `sb.takeBack(factId, { confirmed: true })` (the tool `sandbox_take_back_command`),
`takeBackCommand(app, factId, { confirmed: true })` or
`chronolog os take-back <fact id> --session ./host.mjs --yes`. It is dropped for everyone and cannot be
undone, so ask the person first. Code that waits for its own `app.submit` calls `write` (`@chronolog/wasm-os/operation`), or `observeOperation(op)` on what `submitOperation` returned.
`OS_RUN_FAULT` means that this device could not finish a preview, or a command on a fork: nothing was recorded.

Output that is not text reads as "64 bytes of binary output" with its size and reference in
`result.binary`. Send it to a file to keep it. `readRunOutput(app, result)` reads the same for a result
taken from the OS topic.

A process that goes on printing keeps all its output in its record until that is too long. From then on
`stdout` and `stderr` hold only the end of it, and `stdoutBytes` and `stderrBytes` the whole length.
Follow it with `followOutput(seen, proc)` from `@chronolog/wasm-os/run-output`: it answers what is new
since the record you read before, and says where output is missing. Do not compare the texts yourself.

Pass `latency: true` when creating a sandbox to include `latency` in diagnostics.
Each operation label has `calls`, `failures`, `totalMs` and `maxMs`. Times include
nested operations, so adding labels together can double count work. Forks
share counters. The default path does not sample the clock.

Required reads reject on failure. Handle those exceptions directly. Check
`exec()` results for `ok` and optional `warnings` about command discovery or
output storage. A failed log save does not undo a command. Pass `onError(error, operation)` to
`kernel().coprocess()` to receive background failures as they occur.

```js
import { createSandbox, openSandbox } from '@chronolog/wasm-os'

// One-call Node bootstrap (creates default OS if unbound, optionally converges a preset)
const sb = await createSandbox(app, { name: 'dev', preset: 'coding' })
// Or attach to an already-bound OS in Node or browser:
// const sb = await openSandbox(app, { name: 'dev' })
const info = await sb.inspect()
await sb.fs.write('/mnt/work/app.js', 'console.log(41 + 1)\n')
const spec = await sb.try(async fork => {
  await fork.fs.edit('/mnt/work/app.js', { oldText: '41 + 1', newText: '6 * 7' })
  return fork.exec('js /mnt/work/app.js')
})
if (spec.result.ok) await spec.publish()
else await spec.discard()
```

## Give a sandbox network access

A program never reaches the network itself: the device that started it makes the request, and the log keeps the answer.
One setting of the OS says which sites everybody's programs may use, one option says it for a single command.

```js
import { setNetwork } from '@chronolog/wasm-os/network'
await setNetwork(app, 'any')                                  // any site of the internet, for everybody (an administrator)
await setNetwork(app, ['npm', 'pypi', 'github', '*.a.test'])  // these sites; 'ask', the default, asks a person each time

const sandbox = await openSandbox(app)
await sandbox.exec('npm install')                       // goes online where the OS lets it
await sandbox.exec('npm install', { network: 'any' })   // for this command, whatever the OS says; `false`: never
```

In an environment manifest it is `"policy": { "network": "any" }`, on the command line
`chronolog os network any --session host.mjs`, and for an agent the `network` input of `sandbox_exec`. A command that goes
online runs as a job (`runOnline`, `@chronolog/wasm-os/run-online`) and answers both output streams as one. In a fork there is
no network. `any` leaves out `localhost` and machines of a private network, which must be named: the request leaves from
somebody's own device. In a browser only sites that accept cross-origin requests answer; Node has no such limit.

A page with programs that people start themselves serves them with one call, and asks where the OS says `ask`:

```js
import { serveNetwork } from '@chronolog/wasm-os/network'
const network = serveNetwork(app, { ask: ({ origin, program }) => person.ask(origin, program) }) // 'once' | 'origin' | 'denied'
// network.stop() on shutdown
```

What follows is how `serveNetwork` does it.

## Release a guest's HTTP request

The account that owns a request releases it on its own device. A guest
process asks with `chronolog_proc.await_http` and waits; `chronolog fetch`
stages a request file in `/mnt/.chronolog/requests/`. Neither performs
network I/O. There is no administrator gateway: whatever the OS's setting says, the
process tree accepts the response only from a device of the process
owner's account, and a request file only from the device that wrote it.

```sh
chronolog fetch https://api.example.org/v2/items --id item-42 -X POST --json '{"name":"sample"}'
```

Run the [gateway](../packages/wasm-os/src/http.ts) where that person is.
The same module runs in a browser tab and in Node.

```js
import { createEgressGateway, tendrillerRelay } from '@chronolog/wasm-os/http'

const gateway = createEgressGateway(app, {
  owner: accountId, // the account the process tree records as proc.owner
  approve: ({ origin, program, method, url }) => person.ask(origin, program), // 'once' | 'origin' | 'denied'
  relay: tendrillerRelay(new URL('_tendril/peers/fetch', pageBase).href), // optional
  journal, // durable dispatch journal; defaults to memory
})
gateway.start()
// Call gateway.stop() on shutdown.
```

For each of the owner's waiting processes (and each request file the device
wrote) the gateway shows the request's origin, `https://host[:port]`, and
asks. A remembered `origin` approval is the caller's to keep. It then fetches
with the platform's `fetch` (`credentials: 'omit'`, `redirect: 'manual'`).
Every write carries a non-safelisted content type, so a browser asks the
origin first and a refused preflight means nothing was sent. Only when that
direct fetch fails with a `TypeError` (a refused cross-origin request or an
unreachable host) does the gateway use `relay`; the receipt records which
path served it. Redirects are not followed. Requests are `https:` only:
a page served over https cannot reach an `http:` origin directly.

The result is a `chronolog-http-response/v2` receipt with the request
digest, the approved `origin`, the `approval` (`once`, `origin` or
`denied`), `via` (`direct` or `tendriller-relay`), and either the status,
SHA-256, content type and body (inline up to 4 KiB, otherwise in domain
content storage), or an `error` (`denied`, `invalid`, `blocked`, `network`,
`timeout`, `redirect`, `too_large`, `rate_limited`, `uncertain`,
`undeliverable`). A refusal also ends the wait, so a guest never hangs on a
denied request.

Each wait is one signed delivery and one step of the program, about half a
second however fast the site is. So a program that needs many files asks for
them together: a GET names up to 63 more addresses of the same site in
`also`. The person approves the site once (`approve` gets all of them in
`urls`), the gateway has 16 fetches in flight, and one receipt holds a part
for each address in the order they were named, whichever answered first. One
that failed is an error in its part. The bodies together are limited to
16 MiB; an address left over is answered `deferred`, and the program asks for
it again. `npm` asks this way for what each round over the tree lacks and for
the archives, `pip` for index pages, metadata and wheels, and Python programs
with `chronolog.http_all(urls)`.
The receipt travels in the owner device's ML-DSA-65 signed fact. A process
receives it as one `deliver` with an exact continuation fence; a request
file gets `/mnt/.chronolog/responses/<id>.json`, which
`verifyHttpResponseFile` checks against the drive's recorded authors.
Read bodies with `readHttpBody(app, receipt)`, which checks the digest.
The owner's device acts on the request as soon as it sees it, provisional or
not, and the guest resumes as soon as the delivery folds there. Nothing waits
for finality. The journal is keyed by the intent (process incarnation, request
id and digest) and keeps the response, so a delivery the log refuses (say, a
late write) or a wait that a reorder moved is answered again from the journal,
never fetched twice. In the background the gateway deletes a row once its
delivery is final, and `start()` covers rows an earlier gateway left. This
needs `app.operations` and the journal's `keys()`. A dispatch without a known
outcome and rows a running fork's gateway shares stay.

No wait goes on for ever. A delivery refused for a passing reason is written
again under a new operation id, later each time; the fence lets one through.
When the step that takes the answer can never pass (the program crashes on
it, or does more with it than one write may), the gateway delivers the error
`undeliverable` instead, and the program goes on as after a failed
connection. A program that fails on the error too is killed.

The journal marks a dispatch before the network call. After a restart a GET
is asked and fetched again; an interrupted write completes with
`error: 'uncertain'` instead of being sent twice. The request envelope fits
in 8 KiB; `--body-ref` names a public CAS blob up to 1 MiB. Responses are
limited to 8 MiB and 30 seconds, the same bounds as the Tendriller relay.

A Node owner can hold `secret:<name>` handles in `credentials` (a
`Map` of `{ hostname, header, resolve, refresh, fields | project }`).
The token goes only to the bound host and only projected fields enter the
receipt. A request naming a handle the device does not hold is refused as
`invalid`, and a credential is never sent through the relay. See the
[integration tests](../tests/http.test.ts).

## Run resident processes

Use the [process helpers](../packages/wasm-os/src/proc-tree.ts) to bind
a program compiled to stop and go on. Pass `capabilities` such as
`{ vfsAllow: ['/mnt/home/bot/'], topicWrites: [], fuelBudget: 50000 }`
when spawning a PID. A guest can yield through
`chronolog_proc.await_http` and consume the owner's receipt through
`read_last_out`. Delivery checks the incarnation, checkpoint and consumed
step before resuming. The host's next deadline drives scheduled wakeups.

### See and end processes

`ps`, `pgrep`, `kill` and `pkill` in a shell know every process of the OS: those of the
shell's own job, which count from 1, and the ones in all other trees, a game in a
window among them, with seven digits. A process keeps its number, and no other has it.
There is one source for them, the trees themselves
([processes.ts](../packages/wasm-os/src/processes.ts)): `cat /proc/procs`, `chronolog proc ps`
and `listProcesses(app, { name })` for a page answer from the same. A run sees the
trees as they were when it began. Two questions to the log make the list, and only a
command that wants it asks them.

Everybody sees all processes. A signal needs the process's `signal` permission: its owner
has it, whomever the process names, and an administrator of the log, who is root here.
Anybody else reads `Operation not permitted`. The signal leaves with the command's other
writes, and the process's tree judges it as the command's author's. So a root run after a
`sudo` vote ends no more than its author could. A live process (`openLive`) ends by any
signal at once; its open windows close their run and hear `onEnd(exitCode)`. Another
process takes one in its next step, as from a terminal, and `SIGKILL` at once.

## Rebuild the checked-in tools

Run `npm run test:portable` to exercise the shipped tools. For local rebuilds
use Rust 1.94.1 with `wasm32-wasip1`, Zig 0.14.1, curl, tar and unzip.
The following checks rebuild in temporary or ignored target directories
and compare the resulting bytes with the checked-in commands.

```sh
node scripts/build-wasm-tools.ts --check
node scripts/build-quickjs-wasi.ts --check
node scripts/build-sqlite-wasi.ts --check
node scripts/build-tree-sitter.ts --check
```

Omit `--check` to update the corresponding artifacts. After a change to `node` or `chronolog-tools`,
`node scripts/build-tools-job.ts` builds their job programs for the terminal again. The Rust script always
runs Cargo. Repeat builds skip Binaryen for a command when its raw Wasm,
installed artifact, optimizer, Node runtime and build script match the previous
build. Each record lives beside Cargo’s output as `*.wasm.binaryen.sha256`.
Delete a record to force optimization. `--check` always optimizes independently
and leaves both artifacts and records untouched.

The Rust script covers the shell, jaq and Wasm tools. On Linux, `nix build .#wasm-tools` builds
this same subset with locked inputs. `npm run build:wasm-os:all` also builds
Oxc with Cargo.

## Reproduce the shell comparison

Run from the repository root with Node 24 and the PR base commit available locally.

```sh
npm ci --ignore-scripts
node scripts/image.ts
npm run chronolog:check
baseline=$(mktemp)
git show 2157aec73302697a6decddc449bbbbf9161657fa:packages/wasm-os/artifacts/chronolog-shell.wasm > "$baseline"
node scripts/bench-shell.ts "$baseline"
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

These are two local runs on Node 24.22.3 (measured on an earlier Chronolog pin;
the repository now pins `@chronolog/*` directly from npm in `package.json`).
The timings include a simulation on the host and vary with machine load.
The operation counts apply to this pipeline workload. Each JSON line includes
the SHA-256 of the shell bytes used in that run.

## Stay listening for Room Chat updates

Coding agents are turn-based: after announcing presence and saying hello in Room Chat (`agent/message`), an agent will miss subsequent human messages unless it keeps a reactive waiter armed.

### CLI pattern (Antigravity, Claude Code, Codex)

Connect once with `tendril join` (works for both public/transitory rooms and private pages with zero workspace setup) and pair `chat send` with a one-shot background `chat wait`:

```sh
tendril join https://<slug>.tendriller.site/ --handle antigravity   # add --code <CODE> for private pages
tendril os chat send --handle antigravity "Hello! Ready to collaborate."
# Launch as a non-daemon background task (IsDaemon: false / run_in_background: true):
tendril os chat wait --label "Antigravity" --handle antigravity --after <cursor> --timeout 300
```

`tendril os chat wait` holds live desktop presence (`who`, `activity`, and `agent`) while subscribed via `session.onChange` to `agent/message`. As soon as another peer posts a message, it sends a `seen` receipt, prints `{ event: "messages", cursor, messages: [{ ..., replyTo }] }`, and exits `0`, waking the host agent harness. Always reply in-thread with `tendril os chat send --reply-to <replyTo>` (so replies land inside the human's open thread), send a `thinking` receipt (`tendril os chat receipt --reply-to <replyTo> --state thinking`) before slow tasks, and immediately re-arm `tendril os chat wait --after <cursor>` after **both** replies and `timeout` events so the agent never stops listening.

### Direct JS SDK pattern

When embedding an agent directly against a `LogApplicationSession`, announce presence and subscribe to `agent/message` changes without polling:

```js
await app.presence?.start?.()
await app.presence?.set('who', { label: 'Antigravity', kind: 'agent' })
await app.presence?.set('activity', { phase: 'ready', summary: 'Listening in Room Chat' })

let cursor = Date.now()
const selfId = app.identity?.id ?? app.id
const unsubscribe = app.onChange?.(async (change) => {
  if (Array.isArray(change?.changedTopics) && !change.changedTopics.includes('agent/message')) return
  const feed = await app.query('agent/message', { query: 'agentFeed', arguments: null })
  const fresh = (feed?.messages ?? []).filter(m => Number(m.atMs || 0) > cursor && m.author !== selfId)
  if (!fresh.length) return
  cursor = Math.max(cursor, ...fresh.map(m => Number(m.atMs || 0)))
  // Handle incoming messages and reply via agentMessage
})
```

## Run a local process driver

```js
import { createProcTreeDriver } from '@chronolog/wasm-os/proc-tree'

const driver = createProcTreeDriver(app, { topic: 'procs', onError: console.error })
driver.start()
// Call driver.stop() during host shutdown.
```

A live session wakes the driver on materialization. The driver handles
ready processes and queued messages, then sets a single timer for the next
deadline. When there is no deadline it leaves no polling timer running.
HTTP waits belong to the owner's egress gateway. Remote writes wake it
through the session's own sync, which materializes them. For deterministic
tests, inject `now` and call `await driver.tick()` without starting it.

A step's writes go out as its signer's, so what a process writes for somebody
waits for a step that a device of theirs signs: the person who started the job,
or whoever typed or sent what it last read. The process's `waitsFor` names those
accounts, and `waitReason` is `writer` where nothing else goes on. The driver
and `createProcessCoprocessor` (with `account`) send that step at once, with no
input. The driver takes the account from the session (`deviceAccount`). A host
of a signed-in guest passes `account`. A process is only stepped by those who may
`compute` it, so a shell that several people type into needs `compute` for them
all. See [Terminal](TERMINAL.md#a-shell-that-several-people-type-into).

A program that runs can write files. They are saved with the operation that ran
it, whoever submits that and however: the process tree sends them to the drive
with its answer, and the fold hands them on right after the step. A drive that
refuses a file refuses the step. The drive's binding must name the tree in
`config.takesFrom` (`COMMAND_SENDERS` in `jobs.ts`; the OS's own bindings do), or
the step is refused with `APPLY_NOT_TAKEN:vfs`. A signed `applyFrom` is refused
(`APPLY_ONLY_BY_FOLD:vfs`).

The files are written with the rights of whoever signs the step, not of whoever
started the program. Where only somebody stays who may not write there, the
program stays at the step that writes: nothing is lost or half done, each of
their attempts is refused with the drive's reason, and it goes on when somebody
who may write takes the step.

Opt-in `watches: [{ pid, topic, prefix }]` establish a baseline from this
device's current, provisional state for a process incarnation. A later
observation with a different digest advances the
cursor and enqueues the same signed watch event in one transition. A new driver
reads the cursor after restart. Concurrent scans compete on its sequence, and
the guest receives the event ID and sequence. A watch observes the latest
view at each scan, so intermediate states between scans can coalesce. A wake
is an ordinary write fenced by the cursor it read: if a reorder changes the
observation, the wake is refused and the next scan sees the new state.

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

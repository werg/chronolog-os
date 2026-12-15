# Core releases

The Core channel resolves a curated preset from a public registry log.
The registry authenticates each package version. A separate ML-DSA-65
signature binds the full lock to a preset, log, topic and publisher.
The mirror transports public content-addressed bytes. It cannot select
versions or override the registry.

## Use a release

Follow the [sandbox guide](../../docs/AGENTIC_SANDBOX_GUIDE.md#resolve-a-core-preset)
to create a manifest and run the host CLI. A trusted session provider
returns both the target OS session and the Core registry session.

```js
import { createCasMirrorClient } from '@chronolog/peer-session/mirror'

export async function openSession() {
  const { target, registry, config, locks, close } = await openConfiguredSessions()
  return {
    app: target,
    core: {
      app: registry,
      logId: config.registryLogId,
      publisher: config.publisherKey,
      topic: 'packages',
      locks,
      mirror: createCasMirrorClient(config.publicReadUrl),
      requiredPreset: 'systems',
    },
    close,
  }
}
```

Supply the host-specific `openConfiguredSessions` implementation.
Obtain the expected log ID and public key from trusted operator
configuration, independently of the downloaded JSON. The `locks` map
contains the complete signed documents indexed by preset. A reader can
omit `mirror` if its local registry session already has the public CAS.
The CLI checks missing nodes against their requested hashes and rechecks
the registry metadata (releases and revocations, as the registry session
holds them after a sync) even when the local cache is complete. Publishing is
the one place the OS uses Chronolog's finality hook: a release claims its name
and version for every replica and every installer that pins it, so a new
release shows as pending at once and the publish returns when the log has made
the claim final.

Use `requiredPreset` to enforce a preset for a managed host, including
when there is no project manifest. Omit it for hosts that accept custom
projects. Treat the session module as trusted code. Never take its path
from a guest or a project manifest.

| Preset | Selected packages |
| --- | --- |
| web | QuickJS, jq, rg, fd, tendril-build with oxc and ast aliases, Biome |
| python | The OS image's CPython (`cpython`, mounted as python3), 21 pinned libraries including IPython, Ruff, tree-sitter, jq, ast |
| systems | Clang driver, LLVM and SDK, wasm-tools, tree-sitter, jq, ast |
| data | DuckDB 1.4.4 (`.#duckdb`, `wasm-eh-v1`), SQLite, Typst, resvg, Graphviz dot, jq |

The `cpython` release is the package of the image's `/pkg/python3` under
Core's name (`packages/core/python.mjs`): the same interpreter, library
and environment an OS runs. Its version names that package
(`3.13.17-image.<12 hex>`), so a refreshed image is a new release. The
preset's lock names its libraries (`/pkg/<name>/lib`) in
`CHRONOLOG_PYTHON_LIBDIRS`, and the image's Python puts them on its path, so
they import with no pip at run time.

For larger workloads, allocate memory and fuel explicitly when creating
the OS. The [Python test](../../tests/core-python.test.mjs) records the
limits used for pytest, Jinja2, PyYAML and SymPy.

## Rehearse a release

Dispatch [Reproducible WASI commands](../../.github/workflows/reproducible-wasi.yml)
to build and compare on two Linux images. Both jobs use the locked flake
and verify the interactive commands. Graphviz and compiler inputs have
separate source or archive pins documented in [specialty](../specialty).
A third job compares hashes, runs the commands and rehearses publishing
against an ephemeral local log. Main and eligible tag runs also attest
the verified artifacts.

Extract the matching `wasi-verified-<commit>` and `python-verified-<commit>`
artifacts to separate directories. Run from the repository root with
Node 24 and Python 3.13.5.

```sh
npm ci --ignore-scripts
(cd verified && sha256sum --check SHA256SUMS)
(cd python && sha256sum --check SHA256SUMS)
npm run test:portable
CORE_PYTHON_DIR=python node scripts/test-strict.mjs --group core-python
node packages/core/release.mjs --verified verified --python python \
  --version 0.0.0-test --presets web,python,systems --out trial-locks
```

Omitting `--session` creates a local publisher and in-memory registry.
The resulting locks are test artifacts. Use `--presets` explicitly while
the data preset is incomplete. The publisher checks every selected mount
before writing packages. It allows a retry of an identical release and
rejects changes to an existing version or revoked package.

## Publish from the release workflow

[Publish Wasm OS](../../.github/workflows/publish-wasm-os.yml) gates each
destination on the verified build. A package version change on main or
a `wasm-os-v*` tag starts the release path. For a manual build with no
publishing, turn off the workflow's `publish` input.

- Configure the npm trusted publisher for the repository and workflow.
  npm receives the starter package. A separate job installs the published
  version with its pinned peer and checks the command bytes.
- Enable `CHRONOLOG_OCI_ENABLED=true` for the `chronolog-oci` environment.
  The job uploads Wasm and any corresponding library archive under
  `ghcr.io/werg/chronolog-pkg/<command>` and checks the remote layer
  digests. The CPython image is the OS image's interpreter, its library and license.
  The ten extra Python packages are separate Core mounts.
- Enable `CHRONOLOG_CORE_ENABLED=true` for the `chronolog-core` environment
  on a protected self-hosted Linux runner labeled `chronolog-core`.
  Provision `/etc/chronolog/core-session.mjs` there. Its `openSession()`
  returns `{ core: { app, logId, publisher, topic, mirror }, close }`.
  Use an existing registry with a public packages topic, an authorized
  publishing session and a mirror client able to push batches and fetch nodes.
  The publisher reads back each node before it writes registry facts.
  Keep signing material on the runner. The job checks the destination and
  publisher before assembling packages. The optional
  `CHRONOLOG_CORE_PRESETS` variable defaults to `web,python,systems`.

The destinations run independently. Before advertising a release, check
each job, verify the attestations and fetch the signed locks from the
`signed-core-locks-<commit>` artifact. Retain them with the release beyond
the workflow retention period. Test installing a preset from an empty
CAS using a read-only mirror client. On a partial failure retry unchanged
artifacts, preserving the original publisher and version.

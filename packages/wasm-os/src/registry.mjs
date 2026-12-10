//! Unified CAS Package Registry Channels (rebased directly onto Chronolog's `chronolog/registry`).
//!
//! Every `/pkg/<name>` Wasm OS tool is stored as a standard `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`,
//! with optional `tool: { bin, libRoot, env, description }`) and published into a signed
//! `chronolog/registry` log (SQLite + FTS5 full-text search, ML-DSA-65 build/audit attestations,
//! revocation, and `$builders` mount approval).

import { seedStandardModules } from '@chronolog/materializer'
import { parseCasRef, putBlobDag, putPackageDag, putTreeDag, casRef } from '@chronolog/records'
import { ensurePackages } from './converge.mjs'
import { installOsPackage } from './os.mjs'

export const PACKAGE_REGISTRY_FORMAT = 'chronolog/registry'

/**
 * Package a `wasm32-wasip1` tool binary (and optional read-only library tree `libFiles` / `libRoot`)
 * as a canonical `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`) DAG in `cas`.
 */
export async function putWasiToolPackage(cas, {
  name,
  version = '1.0.0',
  wasmBytes = null,
  wasmRef = null,
  binName = null,
  libFiles = null,
  libRoot = null,
  env = null,
  description = null,
  schema = null,
} = {}) {
  const entryPath = `bin/${binName ?? name}.wasm`
  let binRef = wasmRef
  if (binRef === null) {
    if (!(wasmBytes instanceof Uint8Array)) throw new Error('WASI_TOOL_WASM_REQUIRED')
    const { hash } = await putBlobDag(cas, wasmBytes, 'public')
    binRef = casRef(hash)
  }
  let resolvedLibRoot = libRoot
  if (resolvedLibRoot === null && libFiles !== null && Object.keys(libFiles).length > 0) {
    const tree = await putTreeDag(cas, libFiles, 'public')
    resolvedLibRoot = tree.ref
  }
  return putPackageDag(cas, {
    name,
    version,
    runtime: 'wasi-proc-v3',
    fileRefs: { [entryPath]: binRef },
    wasm: { entry: entryPath, abi: 'wasi-proc-v3' },
    tool: {
      bin: { [binName ?? name]: entryPath },
      ...(resolvedLibRoot !== null ? { libRoot: resolvedLibRoot } : {}),
      ...(env !== null && Object.keys(env).length > 0 ? { env } : {}),
      ...(schema !== null ? { schema } : {}),
      ...(description !== null ? { description } : {}),
    },
  }, 'public')
}

/** Bind Chronolog's built-in SQLite + FTS5 `chronolog/registry` topic on `app`. */
export async function createPackageRegistry(app, {
  topic = 'packages',
  domain = 'registry',
} = {}) {
  const std = await seedStandardModules(app.cas)
  const bound = await app.session.bindTopic({
    domain,
    topic,
    module: std['chronolog/registry'],
    exportName: 'packageRegistry',
    imports: std,
  })
  if (!bound.ok) throw new Error(`REGISTRY_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  await app.sync()
  return { topic, domain, module: std['chronolog/registry'] }
}

/**
 * Publish a `wasi-proc-v3` Wasm tool package (`chronolog-pkg/v1`, with optional `libFiles` / `libRoot`
 * and `env`) into a signed `chronolog/registry` channel log in ONE fact.
 */
export async function publishRegistryPackage(app, {
  topic = 'packages',
  domain = 'registry',
  name,
  version = '1.0.0',
  wasmBytes = null,
  pkgRef = null,
  binName = null,
  libFiles = null,
  libRoot = null,
  env = null,
  drvRef = null,
  description = '',
  schema = null,
} = {}) {
  let resolvedPkgRef = pkgRef
  if (resolvedPkgRef === null) {
    const stored = await putWasiToolPackage(app.cas, {
      name,
      version,
      wasmBytes,
      binName,
      libFiles,
      libRoot,
      env,
      description: description || null,
      schema,
    })
    resolvedPkgRef = stored.ref
  }
  const pkgHash = parseCasRef(resolvedPkgRef)
  const op = await app.submit({
    domain,
    updates: [{
      topic,
      command: 'publish',
      input: {
        command: 'publish',
        arguments: {
          name,
          version,
          pkgRef: resolvedPkgRef,
          runtime: 'wasi-proc-v3',
          description: description ?? '',
          ...(drvRef !== null ? { drvRef } : {}),
          ...(schema !== null ? { describeSchema: schema } : {}),
        },
      },
    }],
    content: [pkgHash],
  })
  const done = await op.materialized()
  if (done.outcome !== 'accepted') throw new Error(`REGISTRY_PUBLISH_REFUSED:${done.rejectionCode ?? 'refused'}`)
  await app.sync()
  const resolved = await app.query(topic, { query: 'resolve', arguments: { name, version } })
  return {
    ...resolved,
    ref: resolved.pkgRef,
    publisherKey: resolved.publisher,
  }
}

/** Full-text search a `chronolog/registry` channel via SQLite FTS5. */
export async function searchRegistry(registryApp, { topic = 'packages', query = '', limit = 25 } = {}) {
  if (typeof registryApp.sync === 'function') await registryApp.sync()
  return registryApp.query(topic, { query: 'search', arguments: { q: query, limit } })
}

/**
 * Install a signed Wasm tool package (`chronolog-pkg/v1`, including any lazy CAS `tool.libRoot`
 * tree!) from `registryApp` directly into `targetApp`'s `os/<osName>` in ONE fact.
 */
export async function installFromRegistry(targetApp, {
  registryApp,
  registryTopic = 'packages',
  osName,
  pkgName,
  version = null,
  targetPkgName = null,
  domain = 'os',
  verifyPublisher = null,
} = {}) {
  if (typeof registryApp.sync === 'function') await registryApp.sync()
  const entry = await registryApp.query(registryTopic, {
    query: 'resolve',
    arguments: {
      name: pkgName,
      ...(version !== null ? { version } : {}),
    },
  })
  if (!entry) throw new Error(`REGISTRY_PACKAGE_NOT_FOUND:${pkgName}${version ? `@${version}` : ''}`)
  if (entry.revoked || entry.attestations?.some(a => a.kind === 'audit' && a.verdict === 'revoked')) throw new Error(`REGISTRY_PACKAGE_REVOKED:${pkgName}@${entry.version}`)
  const normalized = { ...entry, ref: entry.pkgRef, publisherKey: entry.publisher }
  if (typeof verifyPublisher === 'string' && entry.publisher !== verifyPublisher) {
    throw new Error(`REGISTRY_PUBLISHER_UNTRUSTED:${entry.publisher}`)
  }
  if (typeof verifyPublisher === 'function' && await verifyPublisher(normalized) !== true) {
    throw new Error(`REGISTRY_PUBLISHER_UNTRUSTED:${entry.publisher}`)
  }
  await ensurePackages(targetApp.cas, [entry.pkgRef], registryApp.cas)
  const installed = await installOsPackage(targetApp, {
    name: osName,
    pkgName: targetPkgName ?? pkgName,
    ref: entry.pkgRef,
    description: entry.description || null,
    schema: entry.describeSchema ?? null,
    domain,
  })
  return { ...installed, entry: normalized }
}

//! Unified CAS Package Registry Channels (rebased directly onto Chronolog's `chronolog/registry`).
//!
//! Every `/pkg/<name>` Wasm OS tool is stored as a standard `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`,
//! with optional `tool: { bin, libRoot, env, description }`) and published into a signed
//! `chronolog/registry` log (SQLite + FTS5 full-text search, ML-DSA-65 build/audit attestations,
//! revocation, and `$builders` mount approval).

import { createHash } from 'node:crypto'
import { casRef, parseCasRef, putBlobDag, putPackageDag, putTreeDag, seedStandardModules } from '@chronolog/peer-session/kernel'
import { ensurePackages } from './converge.mjs'
import { installOsPackage } from './os.mjs'
import { evaluateArtifactTrust } from './trust-policy.mjs'

export { DEFAULT_TRUST_POLICY, TRUST_POLICIES, normalizeTrustPolicy, evaluateArtifactTrust } from './trust-policy.mjs'
export const PACKAGE_REGISTRY_FORMAT = 'chronolog/registry'

/** Fetch a raw file by its SHA-256, not the root of a chunked blob or a package DAG. */
export async function fetchImmutableCasBinary(casRef, {
  baseUrl, fetchFn = globalThis.fetch, maxBytes = 32 * 1024 * 1024,
} = {}) {
  const match = typeof casRef === 'string' && /^(?:cas:sha256-)?([0-9a-f]{64})$/u.exec(casRef)
  if (!match) throw new Error('INVALID_CAS_REF')
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('CAS_LIMIT_INVALID')
  const hex = match[1]
  const url = `${baseUrl.replace(/\/+$/u, '')}/sha256-${hex}`
  const response = await fetchFn(url, { method: 'GET', redirect: 'error' })
  if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel()
    throw new Error(response.ok ? 'CAS_TOO_LARGE' : `CAS_HTTP_${response.status}`)
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength
    if (size > maxBytes) throw new Error('CAS_TOO_LARGE')
    chunks.push(chunk)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  if (createHash('sha256').update(bytes).digest('hex') !== hex) throw new Error('CAS_DIGEST_MISMATCH')
  return bytes
}

/** Bind the download to the trusted output digest and preserve any required rebuild job. */
export async function fetchVerifiedPackageBinary({ drvHash, outputSha256, attestations }, {
  baseUrl, trustContext, fetchFn, maxBytes,
} = {}) {
  const artifact = { drvHash, outputSha256, attestations }
  function requireTrust() {
    const trust = evaluateArtifactTrust(artifact, { ...trustContext, origin: 'cache' })
    if (!trust.accepted) throw new Error(`ARTIFACT_TRUST_REJECTED:${trust.reason}`)
    return trust
  }
  requireTrust()
  const bytes = await fetchImmutableCasBinary(outputSha256, { baseUrl, fetchFn, maxBytes })
  if (!WebAssembly.validate(bytes)) throw new Error('INVALID_WASM_BINARY')
  // Revocations or verified challenges may have arrived while fetching.
  return { bytes, trust: requireTrust() }
}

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
  await app.sync()
  const done = await op.finalized()
  if (done.outcome !== 'accepted') throw new Error(`REGISTRY_PUBLISH_REFUSED:${done.rejectionCode ?? 'refused'}`)
  const resolved = await finalRelease(app, { domain, topic, name, version })
  if (resolved?.pkgRef !== resolvedPkgRef || resolved.publisher !== app.publicKeyHex) {
    throw new Error('REGISTRY_RELEASE_MISMATCH:' + name)
  }
  return {
    ...resolved,
    ref: resolved.pkgRef,
    publisherKey: resolved.publisher,
  }
}

async function finalRelease(app, { domain, topic, name, version }) {
  const result = await app.session.queryFinal(domain, topic, { query: 'resolve', arguments: { name, version } })
  if (result.kind !== 'final') throw new Error('REGISTRY_NOT_FINAL:' + topic)
  const entry = result.value
  if (entry?.revoked || entry?.attestations?.some(a => a.kind === 'audit' && a.verdict === 'revoked')) {
    throw new Error('REGISTRY_PACKAGE_REVOKED:' + name + '@' + version)
  }
  return entry
}

/** Publish a checked-in starter only if its locally reconstructed graph matches the reviewed lock. */
export async function publishLockedStarter(app, { lock, name, topic = 'packages' }) {
  const item = lock?.packages && Object.hasOwn(lock.packages, name) && lock.packages[name]
  if (typeof name !== 'string' || lock?.format !== 'chronolog-env-lock/v1' || lock.runtime !== 'wasm-os' ||
      typeof item?.source !== 'string' || !item.source.startsWith('starter:')) {
    throw new Error('REGISTRY_STARTER_REQUIRED:' + name)
  }
  // Use the same packaging code and local bytes as env lock. Never resolve a
  // remote spec or take metadata, a destination or an executable from the lock.
  const { lockEnv, ENV_MANIFEST_FORMAT } = await import('./env.mjs')
  const rebuilt = await lockEnv({ format: ENV_MANIFEST_FORMAT, packages: { [name]: item.source } }, { cas: app.cas })
  const { ref, version, description } = rebuilt.packages[name]
  if (ref !== item.ref || version !== item.version) throw new Error('REGISTRY_STARTER_MISMATCH:' + name)
  const domain = app.session.domainOfTopic(topic)
  await app.sync()
  const existing = await finalRelease(app, { domain, topic, name, version })
  if (existing) {
    if (existing.pkgRef !== ref || existing.runtime !== 'wasi-proc-v3' || existing.publisher !== app.publicKeyHex ||
        existing.drvRef != null || existing.describeSchema != null) throw new Error('REGISTRY_VERSION_CONFLICT:' + name)
  } else {
    await publishRegistryPackage(app, { topic, domain, name, version, pkgRef: ref, description })
  }
  return { logId: app.logId, topic, name, version, ref, publisher: app.publicKeyHex, changed: !existing }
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

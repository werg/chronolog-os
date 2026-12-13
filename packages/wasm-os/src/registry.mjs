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

/** How long a publish waits for the log to settle its claim on name@version by default. */
export const REGISTRY_SETTLE_TIMEOUT_MS = 300_000

/**
 * Publish a `wasi-proc-v3` Wasm tool package (`chronolog-pkg/v1`, with optional `libFiles` / `libRoot`
 * and `env`) into a signed `chronolog/registry` channel log in ONE fact.
 *
 * This is the OS's one genuine transaction on finality. A release claims name@version for every
 * replica and for installers outside this log, and a concurrent claim by another publisher can
 * win the authored order, so a provisional "published" could be withdrawn after others pinned it.
 * The claim is shown at once: `onPending(release)` gets this replica's provisional release as
 * soon as the write folds here (`status: 'pending'`). Only the publish result waits for the
 * log's finality hook (`finalized()`, at most `settleTimeoutMs`) and reports the settled outcome.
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
  settleTimeoutMs = REGISTRY_SETTLE_TIMEOUT_MS,
  onPending = null,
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
  // A retry of the same release (after a timeout, or a restart) continues the original write
  const op = await app.submit({
    operationId: publishOperationId({ topic, name, version, pkgRef: resolvedPkgRef }),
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
  await pendingClaim(app, op, { topic, name, version, onPending })
  await app.sync()
  const done = await settled(op, settleTimeoutMs, `REGISTRY_PUBLISH_NOT_SETTLED:${name}@${version}`)
  if (done.outcome !== 'accepted') throw new Error(`REGISTRY_PUBLISH_REFUSED:${done.rejectionCode ?? 'refused'}`)
  const resolved = await localRelease(app, { topic, name, version })
  if (resolved?.pkgRef !== resolvedPkgRef || resolved.publisher !== app.publicKeyHex) {
    throw new Error('REGISTRY_RELEASE_MISMATCH:' + name)
  }
  return {
    ...resolved,
    ref: resolved.pkgRef,
    publisherKey: resolved.publisher,
  }
}

/** Show this device's claim as pending once it folds here; a claim refused already fails now. */
async function pendingClaim(app, op, { topic, name, version, onPending }) {
  const local = await op.materialized()
  if (local.outcome !== 'accepted') throw new Error(`REGISTRY_PUBLISH_REFUSED:${local.rejectionCode ?? 'refused'}`)
  if (typeof onPending !== 'function') return
  const release = await localRelease(app, { topic, name, version })
  if (release) onPending({ ...release, ref: release.pkgRef, publisherKey: release.publisher, status: 'pending' })
}

/**
 * Wait for the log to settle `op` (the generic `finalized()`, whatever settles the log), at most
 * `timeoutMs`. The write stays queued after a timeout; the caller can retry with the same input.
 */
export async function settled(op, timeoutMs, code) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('SETTLE_TIMEOUT_INVALID')
  // A referenced timer, unlike AbortSignal.timeout: an offline CLI publish has nothing else
  // pending, and the bounded wait must still end with an error instead of an unsettled promise.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await op.finalized({ signal: controller.signal })
  } catch (err) {
    if (/ABORTED/u.test(String(err?.message ?? err))) {
      throw new Error(`${code}: the log did not settle the write within ${timeoutMs} ms`, { cause: err })
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/** The stable operation id of this device's publish of one release (`app.operations.get`). */
export function publishOperationId({ topic, name, version, pkgRef }) {
  return 'registry-publish:' + createHash('sha256').update(JSON.stringify([topic, name, version, pkgRef])).digest('hex').slice(0, 48)
}

/**
 * A release this replica already holds may be this device's own earlier publish that did not
 * settle yet (an interrupted run): wait for it, as a new publish would. A release published from
 * elsewhere has no local operation and is taken as found.
 */
export async function settleOwnRelease(app, { topic, name, version, pkgRef, settleTimeoutMs = REGISTRY_SETTLE_TIMEOUT_MS, onPending = null }) {
  const op = await app.operations?.get(publishOperationId({ topic, name, version, pkgRef }))
  if (!op) return
  await pendingClaim(app, op, { topic, name, version, onPending })
  const done = await settled(op, settleTimeoutMs, `REGISTRY_PUBLISH_NOT_SETTLED:${name}@${version}`)
  if (done.outcome !== 'accepted') throw new Error(`REGISTRY_PUBLISH_REFUSED:${done.rejectionCode ?? 'refused'}`)
}

/** This replica's release of name@version after a sync: settled and provisional writes alike. */
async function localRelease(app, { topic, name, version }) {
  const entry = await app.query(topic, { query: 'resolve', arguments: { name, version } })
  if (entry?.revoked || entry?.attestations?.some(a => a.kind === 'audit' && a.verdict === 'revoked')) {
    throw new Error('REGISTRY_PACKAGE_REVOKED:' + name + '@' + version)
  }
  return entry
}

/** Publish a checked-in starter only if its locally reconstructed graph matches the reviewed lock. */
export async function publishLockedStarter(app, { lock, name, topic = 'packages', settleTimeoutMs = REGISTRY_SETTLE_TIMEOUT_MS, onPending = null }) {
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
  // An existing release, settled or still provisional (an earlier run's own publish), is checked
  // rather than claimed twice; a new claim shows as pending at once and waits for settlement
  const existing = await localRelease(app, { topic, name, version })
  if (existing) {
    if (existing.pkgRef !== ref || existing.runtime !== 'wasi-proc-v3' || existing.publisher !== app.publicKeyHex ||
        existing.drvRef != null || existing.describeSchema != null) throw new Error('REGISTRY_VERSION_CONFLICT:' + name)
    await settleOwnRelease(app, { topic, name, version, pkgRef: ref, settleTimeoutMs, onPending })
  } else {
    await publishRegistryPackage(app, { topic, domain, name, version, pkgRef: ref, description, settleTimeoutMs, onPending })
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

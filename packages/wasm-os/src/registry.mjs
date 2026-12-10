//! Unlock 4 — 1-Fact CAS Package Registry Logs + Cross-Log Pure Build Cache.
//!
//! A package registry is just a signed Chronolog log holding immutable `(name, version) -> casRef`
//! entries. Any workspace can install a signed `/pkg/<name>` tool from a registry log in ONE fact
//! (transferring verified CAS blobs by hash) and immediately share cross-log pure-derivation
//! memoization with every other log running the same immutable Wasm binary on the same inputs.

import { createHash } from 'node:crypto'
import { seedStandardModules } from '@chronolog/materializer'
import { casRef, parseCasRef, putBlobDag, putPackageDag } from '@chronolog/records'
import { installOsPackage } from './os.mjs'

export const PACKAGE_REGISTRY_FORMAT = 'chronolog-pkg-registry/v1'

const REGISTRY_TOPIC_SOURCE = `
export const FORMAT = 'chronolog-pkg-registry/v1'
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/u
const VER_RE = /^[A-Za-z0-9._+-]{1,32}$/u
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u

function init(state) {
  if (state && typeof state === 'object' && state.format === FORMAT) return state
  return { format: FORMAT, packages: {} }
}

export default {
  reduce(state, tx) {
    const cur = init(state)
    const input = tx.payload
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, code: 'registry:invalid_input' }
    if (tx.intent !== 'publish') return { ok: false, code: 'registry:unknown_command' }
    const { name, version, ref, sha256, bytes, description, schema } = input
    if (typeof name !== 'string' || !NAME_RE.test(name)) return { ok: false, code: 'registry:invalid_name' }
    if (typeof version !== 'string' || !VER_RE.test(version)) return { ok: false, code: 'registry:invalid_version' }
    if (typeof ref !== 'string' || !CAS_REF_RE.test(ref)) return { ok: false, code: 'registry:invalid_ref' }
    const existing = cur.packages[name] || { latest: null, versions: {} }
    if (existing.versions[version] !== undefined) return { ok: false, code: 'registry:version_exists' }
    const publisher = typeof tx.account === 'string' && tx.account !== '' ? tx.account : String(tx.author)
    const entry = {
      name,
      version,
      ref,
      sha256: typeof sha256 === 'string' ? sha256 : null,
      bytes: typeof bytes === 'number' ? bytes : null,
      description: typeof description === 'string' ? description : null,
      schema: schema && typeof schema === 'object' ? schema : null,
      publisher,
      publisherKey: String(tx.author),
      publishedAtMs: Number(tx.authorTimestampMs || 0),
    }
    return {
      ok: true,
      state: {
        format: FORMAT,
        packages: {
          ...cur.packages,
          [name]: {
            latest: version,
            versions: { ...existing.versions, [version]: entry },
          },
        },
      },
    }
  },
  query(state, q) {
    const cur = init(state)
    if (q && typeof q === 'object' && q.query === 'get') {
      const pkg = cur.packages[q.name]
      if (!pkg) return null
      const ver = typeof q.version === 'string' && q.version.length > 0 ? q.version : pkg.latest
      return ver ? (pkg.versions[ver] ?? null) : null
    }
    if (q && typeof q === 'object' && q.query === 'list') {
      return Object.values(cur.packages).map(p => p.versions[p.latest]).filter(Boolean)
    }
    if (q && typeof q === 'object' && q.query === 'describe') {
      return {
        format: 'chronolog-tool/v1',
        kind: 'package-registry',
        packages: Object.keys(cur.packages).sort(),
      }
    }
    return cur
  },
}
`

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Bind a signed package registry topic on `app`. */
export async function createPackageRegistry(app, {
  topic = 'packages',
  domain = 'registry',
} = {}) {
  const pkg = await putPackageDag(app.cas, {
    name: 'chronolog-os/pkg-registry-topic',
    version: '1.0.0',
    runtime: 'esm-quickjs',
    files: { 'index.mjs': REGISTRY_TOPIC_SOURCE },
    exports: { '.': 'index.mjs' },
    builtins: [],
  }, 'public')
  const imports = await seedStandardModules(app.cas)
  const bound = await app.session.bindTopic({
    domain,
    topic,
    module: pkg.ref,
    imports,
    initialState: { format: PACKAGE_REGISTRY_FORMAT, packages: {} },
  })
  if (!bound.ok) throw new Error(`REGISTRY_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  await app.sync()
  return { topic, domain, module: pkg.ref }
}

/** Publish a Wasm binary to a signed Chronolog package registry log (1 fact + chunked CAS DAG). */
export async function publishRegistryPackage(app, {
  topic = 'packages',
  domain = 'registry',
  name,
  version = '1.0.0',
  wasmBytes,
  description = null,
  schema = null,
} = {}) {
  if (!(wasmBytes instanceof Uint8Array)) throw new Error('REGISTRY_WASM_BYTES_REQUIRED')
  const { hash } = await putBlobDag(app.cas, wasmBytes, 'public')
  const ref = casRef(hash)
  const sha256 = sha256Hex(wasmBytes)
  const op = await app.submit({
    domain,
    updates: [{
      topic,
      command: 'publish',
      input: {
        name,
        version,
        ref,
        sha256,
        bytes: wasmBytes.byteLength,
        ...(description !== null ? { description } : {}),
        ...(schema !== null ? { schema } : {}),
      },
    }],
    content: [hash],
  })
  const done = await op.materialized()
  if (done.outcome !== 'accepted') throw new Error(`REGISTRY_PUBLISH_REFUSED:${done.rejectionCode ?? 'refused'}`)
  await app.sync()
  return app.query(topic, { query: 'get', name, version })
}

/**
 * Install a signed Wasm package from `registryApp` directly into `targetApp`'s `os/<osName>`
 * in ONE fact: verifies optional publisher policy, transfers the verified CAS blob DAG into
 * `targetApp.cas`, and hot-installs `/pkg/<pkgName>`.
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
    query: 'get',
    name: pkgName,
    ...(version !== null ? { version } : {}),
  })
  if (!entry) throw new Error(`REGISTRY_PACKAGE_NOT_FOUND:${pkgName}${version ? `@${version}` : ''}`)
  if (typeof verifyPublisher === 'string' && entry.publisherKey !== verifyPublisher && entry.publisher !== verifyPublisher) {
    throw new Error(`REGISTRY_PUBLISHER_UNTRUSTED:${entry.publisherKey}`)
  }
  if (typeof verifyPublisher === 'function' && !verifyPublisher(entry)) {
    throw new Error(`REGISTRY_PUBLISHER_UNTRUSTED:${entry.publisherKey}`)
  }
  const rootHash = parseCasRef(entry.ref)
  const subgraph = await registryApp.cas.collectSubgraph([rootHash], { allowedPartition: 'public' })
  await targetApp.cas.putManyVerified(subgraph)
  const installed = await installOsPackage(targetApp, {
    name: osName,
    pkgName: targetPkgName ?? pkgName,
    ref: entry.ref,
    description: entry.description,
    schema: entry.schema,
    domain,
  })
  return { ...installed, entry }
}

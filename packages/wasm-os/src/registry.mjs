//! Unified CAS Package Registry Channels (rebased directly onto Chronolog's `chronolog/registry`).
//!
//! Every `/pkg/<name>` Wasm OS tool is stored as a standard `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`,
//! with optional `tool: { bin, libRoot, env, description }`) and published into a signed
//! `chronolog/registry` log (SQLite + FTS5 full-text search, ML-DSA-65 build/audit attestations,
//! revocation, and `$builders` mount approval).
//!
//! A static RISC-V Linux command (`runtime: 'linux-rv64-static'`) is a `chronolog-tree/v1` holding
//! `bin/<name>` and optional `lib/...`. Installing one writes those files to the drive under
//! `/pkg/<name>/`, where a reducer machine runs them (`runMachineCommand`).

import { createHash } from 'node:crypto'
import { casRef, decodeTreeNode, parseCasRef, readBlobDag, seedStandardModules } from '@chronolog/peer-session/kernel'
import { assertMount, copyDags, ensurePackages } from './converge.mjs'
import { installOsPackage } from './os.mjs'
import { evaluateArtifactTrust } from './trust-policy.mjs'
import { putWasiToolPackage } from './wasi-package.mjs'
import { backendForRuntime, inspectBinaryFormat, resolveExecutionBackend } from './posix/runtime-router.mjs'

export { DEFAULT_TRUST_POLICY, TRUST_POLICIES, normalizeTrustPolicy, evaluateArtifactTrust } from './trust-policy.mjs'
export const PACKAGE_REGISTRY_FORMAT = 'chronolog/registry'
/** Runtimes a release may name: a WASI command for `os/<name>`, or a static rv64 ELF for `vm/<name>`. */
export const PACKAGE_RUNTIMES = Object.freeze(['wasi-proc-v3', 'linux-rv64-static'])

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

export { putWasiToolPackage } from './wasi-package.mjs'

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
  runtime = 'wasi-proc-v3',
} = {}) {
  if (!PACKAGE_RUNTIMES.includes(runtime)) throw new Error(`REGISTRY_RUNTIME_INVALID:${runtime}`)
  let resolvedPkgRef = pkgRef
  if (resolvedPkgRef === null && runtime !== 'wasi-proc-v3') throw new Error('REGISTRY_PKG_REF_REQUIRED')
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
          runtime,
          description: description ?? '',
          ...(drvRef !== null ? { drvRef } : {}),
          ...(schema !== null ? { describeSchema: schema } : {}),
        },
      },
    }],
    content: drvRef !== null ? [pkgHash, parseCasRef(drvRef)] : [pkgHash],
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
  const backend = backendForRuntime(entry.runtime)
  if (backend !== 'wasi-proc-v3') {
    await copyDags(targetApp.cas, [entry.pkgRef], registryApp.cas)
    const installed = await installMachineCommand(targetApp, { name: targetPkgName ?? pkgName, ref: entry.pkgRef, domain })
    return { ...installed, backend, entry: normalized }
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
  return { ...installed, backend, entry: normalized }
}

/**
 * The argv a member asks the room to approve (`sudo ...`) to install a WASI release on `os/<name>`
 * by root consensus, after copying the package DAG into the target's CAS. Pages show this request;
 * a passed vote lets the requester run it once as root (see os-topic.mjs).
 */
export async function rootInstallRequest(targetApp, { registryApp, registryTopic = 'packages', pkgName, version = null, targetPkgName = null }) {
  if (typeof registryApp.sync === 'function') await registryApp.sync()
  const entry = await registryApp.query(registryTopic, { query: 'resolve', arguments: { name: pkgName, ...(version !== null ? { version } : {}) } })
  if (!entry) throw new Error(`REGISTRY_PACKAGE_NOT_FOUND:${pkgName}`)
  if (entry.revoked) throw new Error(`REGISTRY_PACKAGE_REVOKED:${pkgName}@${entry.version}`)
  if (backendForRuntime(entry.runtime) !== 'wasi-proc-v3') throw new Error(`REGISTRY_RUNTIME_NOT_WASI:${entry.runtime}`)
  const name = targetPkgName ?? pkgName
  assertMount(name)
  await ensurePackages(targetApp.cas, [entry.pkgRef], registryApp.cas)
  return { argv: ['chronolog', 'pkg', 'install', name, entry.pkgRef, ...(entry.description ? [entry.description] : [])], entry }
}

export const MACHINE_PACKAGE_ROOT = '/pkg'
const DRIVE_PART_BYTES = 30 * 1024

/** Read a `chronolog-tree/v1` package (a `linux-rv64-static` release) from `cas`. */
export async function readTreePackage(cas, ref) {
  const node = await cas.get(parseCasRef(ref), 'public')
  if (!node) throw new Error('MACHINE_PACKAGE_MISSING:' + ref)
  const tree = decodeTreeNode(node.bytes)
  if (tree?.format !== 'chronolog-tree/v1') throw new Error('MACHINE_PACKAGE_NOT_TREE')
  return tree.entries
}

/**
 * Write a static rv64 command package into the drive at `/pkg/<name>/` (`bin/<name>` mode 0755,
 * `lib/...` 0644), one signed drive fact per 30 KB part. A machine sees it at `/mnt/pkg/<name>/`.
 * Drive files are ordinary member writes, not a change to the OS image.
 */
export async function installMachineCommand(app, { name, ref, drive = 'vfs', domain = 'os' }) {
  assertMount(name)
  const entries = await readTreePackage(app.cas, ref)
  const bin = `bin/${name}`
  if (!Object.hasOwn(entries, bin)) throw new Error(`MACHINE_PACKAGE_NO_COMMAND:${name}`)
  const paths = Object.keys(entries).filter(p => p === bin || p.startsWith('lib/'))
  if (paths.length !== Object.keys(entries).length) throw new Error('MACHINE_PACKAGE_UNEXPECTED_FILE')
  const submit = async updates => {
    const op = await app.submit({ domain, updates: updates.map(([command, args]) => ({ topic: drive, command, input: { command, arguments: args } })) })
    await app.sync()
    const done = await op.finalized()
    if (done.outcome !== 'accepted') throw new Error(`MACHINE_INSTALL_REFUSED:${done.rejectionCode ?? 'refused'}`)
  }
  const root = `${MACHINE_PACKAGE_ROOT}/${name}`
  for (const path of paths.sort()) {
    const bytes = await readBlobDag(app.cas, parseCasRef(entries[path]))
    if (path === bin) inspectBinaryFormat(bytes)
    const target = `${root}/${path}`
    for (let offset = 0; offset === 0 || offset < bytes.length; offset += DRIVE_PART_BYTES) {
      const base64 = Buffer.from(bytes.subarray(offset, offset + DRIVE_PART_BYTES)).toString('base64')
      await submit([[offset === 0 ? 'writeFile' : 'append', { path: target, base64 }]])
    }
    await submit([['chmod', { path: target, mode: path === bin ? 0o755 : 0o644 }]])
  }
  return { name, ref, path: `${root}/${bin}` }
}

/**
 * Run an installed machine command on the shared machine `machine` (`vm/<machine>`), routed by
 * the binary's own format exactly as the unified launcher does. Extra options go to runOnMachine.
 */
export async function runMachineCommand(app, { machine, name, args = [], runOnMachine, drive = 'vfs', domain = 'os', ...options }) {
  assertMount(name)
  const path = `${MACHINE_PACKAGE_ROOT}/${name}/bin/${name}`
  const head = await app.session.queryFinal(domain, drive, { query: 'readRange', arguments: { path, offset: 0, length: 258 } })
  const bytes = head.kind === 'final' && typeof head.value?.base64 === 'string' ? Buffer.from(head.value.base64, 'base64') : null
  if (!bytes?.length) throw new Error(`MACHINE_COMMAND_NOT_INSTALLED:${name}`)
  const { backend } = resolveExecutionBackend({ bytes })
  if (backend !== 'linux-rv64') throw new Error(`MACHINE_COMMAND_BACKEND:${backend}`)
  return runOnMachine(app, { name: machine, argv: [`/mnt${path}`, ...args.map(String)], drive, domain, ...options })
}

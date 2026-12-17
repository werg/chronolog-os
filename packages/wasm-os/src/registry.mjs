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

import { observeOperation, submitOperation } from './operation.mjs'
import { createHash } from 'node:crypto'
import { casRef, decodeTreeNode, parseCasRef, readBlobDag, seedStandardModules } from '@chronolog/peer-session/kernel'
import { assertMount, copyDags, ensurePackages } from './converge.mjs'
import { installOsPackage } from './os.mjs'
import { readDriveRange } from './drive-read.mjs'
import { attestationMessage, buildAttestationPayload, releaseRevoked, verifyRelease } from './release-trust.mjs'
import { putWasiToolPackage } from './wasi-package.mjs'

export { verifyRelease } from './release-trust.mjs'
export const PACKAGE_REGISTRY_FORMAT = 'chronolog/registry'
/** Runtimes a release may name: a WASI command for `os/<name>`, or a static rv64 ELF for `vm/<name>`. */
export const PACKAGE_RUNTIMES = Object.freeze(['wasi-proc-v3', 'linux-rv64-static'])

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
  runtime = 'wasi-proc-v3',
  settleTimeoutMs = REGISTRY_SETTLE_TIMEOUT_MS,
  onPending = null,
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
  // A retry of the same release (after a timeout, or a restart) continues the original write
  const op = await submitOperation(app, {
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
          runtime,
          description: description ?? '',
          ...(drvRef !== null ? { drvRef } : {}),
          ...(schema !== null ? { describeSchema: schema } : {}),
        },
      },
    }],
    content: drvRef !== null ? [pkgHash, parseCasRef(drvRef)] : [pkgHash],
  })
  await pendingClaim(app, op, { topic, name, version, onPending })
  await observeOperation(op, 'caughtUp', () => app.caughtUp())
  const done = await observeOperation(op, 'finalized', () => settled(op, settleTimeoutMs, `REGISTRY_PUBLISH_NOT_SETTLED:${name}@${version}`))
  if (done.outcome !== 'accepted') throw new Error(`REGISTRY_PUBLISH_REFUSED:${done.rejectionCode ?? 'refused'}`)
  const resolved = await observeOperation(op, 'readback', () => localRelease(app, { topic, name, version }))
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
  const local = await observeOperation(op)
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
  const done = await observeOperation(op, 'finalized', () => settled(op, settleTimeoutMs, `REGISTRY_PUBLISH_NOT_SETTLED:${name}@${version}`))
  if (done.outcome !== 'accepted') throw new Error(`REGISTRY_PUBLISH_REFUSED:${done.rejectionCode ?? 'refused'}`)
}

/** This replica's release of name@version after a sync: settled and provisional writes alike. */
async function localRelease(app, { topic, name, version }) {
  const entry = await app.query(topic, { query: 'resolve', arguments: { name, version } })
  if (releaseRevoked(entry)) {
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
  await app.caughtUp()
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
  await registryApp.caughtUp()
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
  trust = null,
} = {}) {
  await registryApp.caughtUp()
  const entry = await registryApp.query(registryTopic, {
    query: 'resolve',
    arguments: {
      name: pkgName,
      ...(version !== null ? { version } : {}),
    },
  })
  if (!entry) throw new Error(`REGISTRY_PACKAGE_NOT_FOUND:${pkgName}${version ? `@${version}` : ''}`)
  if (releaseRevoked(entry)) throw new Error(`REGISTRY_PACKAGE_REVOKED:${pkgName}@${entry.version}`)
  const normalized = { ...entry, ref: entry.pkgRef, publisherKey: entry.publisher }
  if (typeof verifyPublisher === 'string' && entry.publisher !== verifyPublisher) {
    throw new Error(`REGISTRY_PUBLISHER_UNTRUSTED:${entry.publisher}`)
  }
  if (typeof verifyPublisher === 'function' && await verifyPublisher(normalized) !== true) {
    throw new Error(`REGISTRY_PUBLISHER_UNTRUSTED:${entry.publisher}`)
  }
  if (trust !== null) {
    const verdict = verifyRelease(entry, trust)
    if (!verdict.ok) throw new Error(`REGISTRY_RELEASE_UNTRUSTED:${verdict.reason}`)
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
 * Record, in the registry log, that `identity` rebuilt recipe `drvRef` and produced package
 * `outputRef` (a signed `chronolog-attestation/v1` build statement the reducer verifies). Only
 * attest after an independent rebuild matched; verifyRelease counts these toward a quorum.
 */
export async function attestBuild(registryApp, { operationId, identity, outputRef, drvRef, runtime, narHash = null, topic = 'packages', domain = 'registry', settleTimeoutMs = REGISTRY_SETTLE_TIMEOUT_MS }) {
  const { signMLDSA65Sync } = await import('@chronolog/peer-session')
  const payload = buildAttestationPayload({ outputRef, drvRef, runtime, narHash })
  const signature = Buffer.from(signMLDSA65Sync(identity.signingSeed, attestationMessage(payload))).toString('hex')
  const op = await submitOperation(registryApp, { domain, operationId, content: [outputRef, drvRef].filter(Boolean).map(parseCasRef), updates: [{ topic, command: 'attest',
    input: { command: 'attest', arguments: { attestation: { payload, signer: identity.publicKeyHex, signature } } } }] })
  // A refused attestation (bad signature) fails here at once; counting it toward a quorum is a
  // registry claim other peers must agree on, so that waits for the log to settle it.
  const local = await observeOperation(op)
  if (local.outcome !== 'accepted') throw new Error(`REGISTRY_ATTEST_REFUSED:${local.rejectionCode ?? 'refused'}`)
  await observeOperation(op, 'sync', () => registryApp.sync())
  const done = await observeOperation(op, 'finalized', () => settled(op, settleTimeoutMs, 'REGISTRY_ATTEST_NOT_SETTLED'))
  if (done.outcome !== 'accepted') throw new Error(`REGISTRY_ATTEST_REFUSED:${done.rejectionCode ?? 'refused'}`)
  return { payload, signer: identity.publicKeyHex }
}

/**
 * The argv a member asks the room to approve (`sudo ...`) to install a WASI release on `os/<name>`
 * by root consensus, after copying the package DAG into the target's CAS. Pages show this request;
 * a passed vote lets the requester run it once as root (see os-topic.mjs).
 */
export async function rootInstallRequest(targetApp, { registryApp, registryTopic = 'packages', pkgName, version = null, targetPkgName = null }) {
  await registryApp.caughtUp()
  const entry = await registryApp.query(registryTopic, { query: 'resolve', arguments: { name: pkgName, ...(version !== null ? { version } : {}) } })
  if (!entry) throw new Error(`REGISTRY_PACKAGE_NOT_FOUND:${pkgName}`)
  if (releaseRevoked(entry)) throw new Error(`REGISTRY_PACKAGE_REVOKED:${pkgName}@${entry.version}`)
  if (backendForRuntime(entry.runtime) !== 'wasi-proc-v3') throw new Error(`REGISTRY_RUNTIME_NOT_WASI:${entry.runtime}`)
  const name = targetPkgName ?? pkgName
  assertMount(name)
  await ensurePackages(targetApp.cas, [entry.pkgRef], registryApp.cas)
  return { argv: ['chronolog', 'pkg', 'install', name, entry.pkgRef], entry }
}

export const MACHINE_PACKAGE_ROOT = '/pkg'

/** Package runtime (registry `runtime`) -> execution backend. */
export const RUNTIME_BACKENDS = Object.freeze({ 'wasi-proc-v3': 'wasi-proc-v3', 'linux-rv64-static': 'linux-rv64' })
export function backendForRuntime(runtime) {
  if (!Object.hasOwn(RUNTIME_BACKENDS, runtime)) throw new Error(`RUNTIME_UNSUPPORTED:${runtime}`)
  return RUNTIME_BACKENDS[runtime]
}
/** A machine command must be a 64-bit little-endian RISC-V ELF. */
function assertRv64Elf(bytes, what) {
  const elf = bytes.length >= 20 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46
  if (!elf || bytes[4] !== 2 || bytes[5] !== 1 || (bytes[18] | bytes[19] << 8) !== 0xf3) throw new Error(`MACHINE_BINARY_NOT_RV64:${what}`)
}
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
    const op = await submitOperation(app, { domain, updates: updates.map(([command, args]) => ({ topic: drive, command, input: { command, arguments: args } })) })
    const done = await observeOperation(op)
    if (done.outcome !== 'accepted') throw new Error(`MACHINE_INSTALL_REFUSED:${done.rejectionCode ?? 'refused'}`)
    await app.sync()
  }
  const root = `${MACHINE_PACKAGE_ROOT}/${name}`
  for (const path of paths.sort()) {
    const bytes = await readBlobDag(app.cas, parseCasRef(entries[path]))
    if (path === bin) assertRv64Elf(bytes, path)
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
 * Run an installed machine command on the shared machine `machine` (`vm/<machine>`), which must be
 * a static rv64 ELF. Extra options go to runOnMachine.
 */
export async function runMachineCommand(app, { machine, name, args = [], runOnMachine, drive = 'vfs', domain = 'os', ...options }) {
  assertMount(name)
  const path = `${MACHINE_PACKAGE_ROOT}/${name}/bin/${name}`
  const head = await readDriveRange(app, (topic, input) => app.query(topic, input), drive, { path, offset: 0, length: 258 })
  const bytes = typeof head?.base64 === 'string' ? Buffer.from(head.base64, 'base64') : null
  if (!bytes?.length) throw new Error(`MACHINE_COMMAND_NOT_INSTALLED:${name}`)
  assertRv64Elf(bytes, path)
  return runOnMachine(app, { name: machine, argv: [`/mnt${path}`, ...args.map(String)], drive, domain, ...options })
}

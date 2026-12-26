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
import { resolveTopicDomain } from './internal/util.mjs'
import { principalOf } from './principal.mjs'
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

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/** @import { RegistryEntry, ReleaseTrust } from './release-trust.mjs' */
/** @import { Session } from './shapes.mjs' */
/** @typedef {import('./shapes.mjs').LogOperation} LogOperation */
/** A settled release, under the names callers use. @typedef {RegistryEntry & { ref: string, publisherKey: string }} Release */
/**
 * How the log settled a publish.
 * @typedef {{ status: 'confirmed', release?: Release | null } |
 *   { status: 'taken', by: string | null, release: Release | null, code: string } |
 *   { status: 'refused', code: string } | { status: 'unsettled', error: unknown }} PublicationSettlement
 */
/** @typedef {Release & { status: 'pending', settlement: Promise<PublicationSettlement> }} PendingPublication */
/** @typedef {((settled: PublicationSettlement) => void) | null} OnSettled */

/** Bind Chronolog's built-in SQLite + FTS5 `chronolog/registry` topic on `app`. */
export async function createPackageRegistry(/** @type {Session} */ app, {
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
  if (bound.ok === false) throw new Error(`REGISTRY_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  await app.sync()
  return { topic, domain, module: std['chronolog/registry'] }
}

/** @typedef {import('./wasi-package.mjs').PutWasiToolPackageOptions} ToolPackageOptions */
/**
 * @typedef {object} PublishRegistryPackageOptions
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {string} name
 * @property {string} [version]
 * @property {ToolPackageOptions['wasmBytes']} [wasmBytes]
 * @property {string | null} [pkgRef]
 * @property {ToolPackageOptions['binName']} [binName]
 * @property {ToolPackageOptions['libFiles']} [libFiles]
 * @property {ToolPackageOptions['libRoot']} [libRoot]
 * @property {ToolPackageOptions['env']} [env]
 * @property {string | null} [drvRef]
 * @property {string | null} [description]
 * @property {ToolPackageOptions['schema']} [schema]
 * @property {string} [runtime]
 * @property {OnSettled} [onSettled]
 */
/**
 * Publish a `wasi-proc-v3` Wasm tool package (`chronolog-pkg/v1`, with optional `libFiles` / `libRoot`
 * and `env`) into a signed `chronolog/registry` channel log in ONE fact, without waiting for finality.
 *
 * The release is usable at once: this replica resolves and installs it while it is pending, and peers
 * do as soon as they sync. The registry folds every claim on a name in log order, so when two
 * publishers race for the same name or name@version, the claim earlier in the log wins it on every
 * replica alike. The returned publication has `status: 'pending'` and a `settlement` promise (also
 * passed to `onSettled`) that resolves, never rejects (barring a throwing `onSettled`), to how the claim ended:
 * `{ status: 'confirmed', release }`, `{ status: 'taken', by, release, code }` when another
 * publisher's claim came first (offer a rename), `{ status: 'refused', code }`, or
 * `{ status: 'unsettled', error }` when the log could not report it.
 */
export async function publishRegistryPackage(/** @type {Session} */ app, /** @type {PublishRegistryPackageOptions} */ {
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
  onSettled = null,
} = /** @type {PublishRegistryPackageOptions} */ ({})) {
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
  // A retry of the same release (after a restart) continues the original write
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
  return pendingPublication(app, op, { topic, name, version, pkgRef: resolvedPkgRef, onSettled })
}

const releaseOf = (/** @type {RegistryEntry | null} */ entry) => entry ? { ...entry, ref: entry.pkgRef, publisherKey: entry.publisher } : null
// Codes the registry gives a claim that another publisher's earlier claim already holds.
const TAKEN_CODES = new Set(['version_already_exists', 'package_owner_mismatch'])

/** @typedef {{ topic: string, name: string, version: string }} ReleaseName */
/** @typedef {ReleaseName & { pkgRef: string }} PublicationKey */
/** @typedef {PublicationKey & { onSettled?: OnSettled }} PendingPublicationOptions */
/**
 * This device's claim as folded here: refused now if this replica refuses it, else the pending
 * release with its settlement. Nothing here waits for finality.
 */
async function pendingPublication(/** @type {Session} */ app, /** @type {LogOperation} */ op, /** @type {PendingPublicationOptions} */ { topic, name, version, pkgRef, onSettled }) {
  const local = await observeOperation(op)
  if (local.outcome !== 'accepted') throw new Error(`REGISTRY_PUBLISH_REFUSED:${local.rejectionCode ?? 'refused'}`)
  const release = await observeOperation(op, 'readback', () => localRelease(app, { topic, name, version }))
  if (release?.pkgRef !== pkgRef || release.publisher !== principalOf(app.publicKeyHex)) throw new Error('REGISTRY_RELEASE_MISMATCH:' + name)
  const settlement = settlePublication(app, op, { topic, name, version }).then(result => {
    if (typeof onSettled === 'function') onSettled(result)
    return result
  })
  return { .../** @type {Release} */ (releaseOf(release)), status: /** @type {const} */ ('pending'), settlement }
}

/** How the log settles a publish: the same on every replica, since the registry folds in log order. */
/** @returns {Promise<PublicationSettlement>} */
async function settlePublication(/** @type {Session} */ app, /** @type {LogOperation} */ op, /** @type {ReleaseName} */ { topic, name, version }) {
  let done
  try { done = await op.finalized() } catch (error) { return { status: 'unsettled', error } }
  const read = async (/** @type {{ name: string, version?: string }} */ args) => /** @type {RegistryEntry | null} */ (await app.query(topic, { query: 'resolve', arguments: args }).catch(() => null))
  if (done.outcome === 'accepted') return { status: 'confirmed', release: releaseOf(await read({ name, version })) }
  const code = done.rejectionCode ?? 'refused'
  if (!TAKEN_CODES.has(code)) return { status: 'refused', code }
  const winner = await read({ name, version }) ?? await read({ name })
  return { status: 'taken', by: winner?.publisher ?? null, release: releaseOf(winner), code }
}

/** The stable operation id of this device's publish of one release (`app.operations.get`). */
export function publishOperationId(/** @type {PublicationKey} */ { topic, name, version, pkgRef }) {
  return 'registry-publish:' + createHash('sha256').update(JSON.stringify([topic, name, version, pkgRef])).digest('hex').slice(0, 48)
}

/**
 * A release this replica already holds may be this device's own earlier publish (an interrupted
 * run): its pending publication, as a new publish would return. A release published from elsewhere
 * has no local operation; that gives null.
 */
export async function ownPublication(/** @type {Session} */ app, /** @type {PendingPublicationOptions} */ { topic, name, version, pkgRef, onSettled = null }) {
  const op = await app.operations?.get(publishOperationId({ topic, name, version, pkgRef }))
  if (!op) return null
  return pendingPublication(app, op, { topic, name, version, pkgRef, onSettled })
}

/** This replica's release of name@version after a sync: settled and provisional writes alike. */
async function localRelease(/** @type {Session} */ app, /** @type {ReleaseName} */ { topic, name, version }) {
  const entry = /** @type {RegistryEntry | null} */ (await app.query(topic, { query: 'resolve', arguments: { name, version } }))
  if (releaseRevoked(entry)) {
    throw new Error('REGISTRY_PACKAGE_REVOKED:' + name + '@' + version)
  }
  return entry
}

/** Publish a checked-in starter only if its locally reconstructed graph matches the reviewed lock. */
export async function publishLockedStarter(/** @type {Session} */ app, /** @type {{ lock: import('./env.mjs').EnvLock, name: string, topic?: string, onSettled?: OnSettled }} */ { lock, name, topic = 'packages', onSettled = null }) {
  const item = lock?.packages && Object.hasOwn(lock.packages, name) ? lock.packages[name] : undefined
  if (typeof name !== 'string' || lock?.format !== 'chronolog-env-lock/v1' || lock.runtime !== 'wasm-os' ||
      typeof item?.source !== 'string' || !item.source.startsWith('starter:')) {
    throw new Error('REGISTRY_STARTER_REQUIRED:' + name)
  }
  // Use the same packaging code and local bytes as env lock. Never resolve a
  // remote spec or take metadata, a destination or an executable from the lock.
  const { lockEnv, ENV_MANIFEST_FORMAT } = await import('./env.mjs')
  const rebuilt = await lockEnv({ format: ENV_MANIFEST_FORMAT, packages: { [name]: item.source } }, { cas: app.cas })
  // A starter's lock names its version
  const { ref, version, description } = /** @type {import('./env.mjs').LockedPackage & { version: string }} */ (rebuilt.packages[name])
  if (ref !== item.ref || version !== item.version) throw new Error('REGISTRY_STARTER_MISMATCH:' + name)
  const domain = /** @type {string} */ (app.session.domainOfTopic(topic)) // a bound registry topic
  await app.caughtUp()
  // An existing release, settled or still provisional (an earlier run's own publish), is checked
  // rather than claimed twice. A new claim, or this device's own earlier one, is pending until the
  // log settles it; a release published from this key elsewhere is taken as found.
  const existing = await localRelease(app, { topic, name, version })
  /** @type {{ status: 'pending' | 'confirmed', settlement: Promise<PublicationSettlement> } | null} */
  let publication
  if (existing) {
    if (existing.pkgRef !== ref || existing.runtime !== 'wasi-proc-v3' || existing.publisher !== principalOf(app.publicKeyHex) ||
        existing.drvRef != null || existing.describeSchema != null) throw new Error('REGISTRY_VERSION_CONFLICT:' + name)
    publication = await ownPublication(app, { topic, name, version, pkgRef: ref, onSettled })
    if (!publication) {
      /** @type {PublicationSettlement} */
      const found = { status: 'confirmed', release: releaseOf(existing) }
      if (typeof onSettled === 'function') onSettled(found)
      publication = { status: 'confirmed', settlement: Promise.resolve(found) }
    }
  } else {
    publication = await publishRegistryPackage(app, { topic, domain, name, version, pkgRef: ref, description, onSettled })
  }
  return { logId: app.logId, topic, name, version, ref, publisher: principalOf(app.publicKeyHex), changed: !existing,
    status: publication.status, settlement: publication.settlement }
}

/** Full-text search a `chronolog/registry` channel via SQLite FTS5. */
export async function searchRegistry(/** @type {Pick<Session, 'caughtUp' | 'query'>} */ registryApp, { topic = 'packages', query = '', limit = 25 } = {}) {
  await registryApp.caughtUp()
  return registryApp.query(topic, { query: 'search', arguments: { q: query, limit } })
}

/**
 * @typedef {object} InstallFromRegistryOptions
 * @property {Session} registryApp
 * @property {string} [registryTopic]
 * @property {string} [osName]
 * @property {string} pkgName
 * @property {string | null} [version]
 * @property {string | null} [targetPkgName]
 * @property {string} [domain]
 * @property {string | ((release: Release) => boolean | Promise<boolean>) | null} [verifyPublisher]
 * @property {ReleaseTrust | null} [trust]
 */
/**
 * Install a signed Wasm tool package (`chronolog-pkg/v1`, including any lazy CAS `tool.libRoot`
 * tree!) from `registryApp` directly into `targetApp`'s `os/<osName>` in ONE fact.
 * A machine command (not a Wasm tool) is installed as a drive file: the result then carries its `path`.
 * @returns {Promise<{ backend: string, entry: Release, path?: string, [key: string]: unknown }>}
 */
export async function installFromRegistry(/** @type {Session} */ targetApp, /** @type {InstallFromRegistryOptions} */ {
  registryApp,
  registryTopic = 'packages',
  osName,
  pkgName,
  version = null,
  targetPkgName = null,
  domain: rawDomain,
  verifyPublisher = null,
  trust = null,
} = /** @type {InstallFromRegistryOptions} */ ({})) {
  const domain = resolveTopicDomain(targetApp, osName ? `os/${osName}` : 'vfs', rawDomain)
  await registryApp.caughtUp()
  const entry = /** @type {RegistryEntry | null} */ (await registryApp.query(registryTopic, {
    query: 'resolve',
    arguments: {
      name: pkgName,
      ...(version !== null ? { version } : {}),
    },
  }))
  if (!entry) throw new Error(`REGISTRY_PACKAGE_NOT_FOUND:${pkgName}${version ? `@${version}` : ''}`)
  if (releaseRevoked(entry)) throw new Error(`REGISTRY_PACKAGE_REVOKED:${pkgName}@${entry.version}`)
  const normalized = { ...entry, ref: entry.pkgRef, publisherKey: entry.publisher }
  if (typeof verifyPublisher === 'string' && entry.publisher !== principalOf(verifyPublisher)) {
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
    name: /** @type {string} */ (osName), // checked there (OS_NAME_INVALID)
    pkgName: targetPkgName ?? pkgName,
    ref: entry.pkgRef,
    description: entry.description || null,
    schema: /** @type {import('./shapes.mjs').JsonObject | null} */ (entry.describeSchema ?? null),
    domain,
  })
  return { ...installed, backend, entry: normalized }
}

/**
 * @typedef {object} AttestBuildOptions
 * @property {string} [operationId]
 * @property {{ signingSeed: Uint8Array, publicKeyHex: string }} identity
 * @property {string} outputRef
 * @property {string} drvRef
 * @property {string} runtime
 * @property {string | null} [narHash]
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {((settled: { status: 'confirmed' } | { status: 'refused', code: string } | { status: 'unsettled', error: unknown }) => void) | null} [onSettled]
 */
/**
 * Record, in the registry log, that `identity` rebuilt recipe `drvRef` and produced package
 * `outputRef` (a signed `chronolog-attestation/v1` build statement the reducer verifies). Only
 * attest after an independent rebuild matched; verifyRelease counts these toward a quorum.
 */
export async function attestBuild(/** @type {Session} */ registryApp, /** @type {AttestBuildOptions} */ { operationId, identity, outputRef, drvRef, runtime, narHash = null, topic = 'packages', domain = 'registry', onSettled = null }) {
  const { signMLDSA65Sync } = await import('@chronolog/peer-session')
  const payload = buildAttestationPayload({ outputRef, drvRef, runtime, narHash })
  const signature = Buffer.from(signMLDSA65Sync(identity.signingSeed, attestationMessage(payload))).toString('hex')
  const op = await submitOperation(registryApp, { domain, operationId, content: [outputRef, drvRef].filter(Boolean).map(parseCasRef), updates: [{ topic, command: 'attest',
    input: { command: 'attest', arguments: { attestation: { payload, signer: identity.publicKeyHex, signature } } } }] })
  // A refused attestation (bad signature) fails here at once. An accepted one counts toward a
  // quorum here at once and on peers once they sync; `settlement` reports whether the log kept it.
  const local = await observeOperation(op)
  if (local.outcome !== 'accepted') throw new Error(`REGISTRY_ATTEST_REFUSED:${local.rejectionCode ?? 'refused'}`)
  const settlement = op.finalized().then(
    done => done.outcome === 'accepted' ? { status: /** @type {const} */ ('confirmed') } : { status: /** @type {const} */ ('refused'), code: done.rejectionCode ?? 'refused' },
    error => ({ status: /** @type {const} */ ('unsettled'), error }),
  ).then(result => {
    if (typeof onSettled === 'function') onSettled(result)
    return result
  })
  return { payload, signer: identity.publicKeyHex, status: 'pending', settlement }
}

/**
 * @typedef {object} RootInstallRequestOptions
 * @property {Session} registryApp
 * @property {string} [registryTopic]
 * @property {string} pkgName
 * @property {string | null} [version]
 * @property {string | null} [targetPkgName]
 */
/**
 * The argv a member asks the room to approve (`sudo ...`) to install a WASI release on `os/<name>`
 * by root consensus, after copying the package DAG into the target's CAS. Pages show this request;
 * a passed vote lets the requester run it once as root (see os-topic.mjs).
 */
export async function rootInstallRequest(/** @type {Session} */ targetApp, /** @type {RootInstallRequestOptions} */ { registryApp, registryTopic = 'packages', pkgName, version = null, targetPkgName = null }) {
  await registryApp.caughtUp()
  const entry = /** @type {RegistryEntry | null} */ (await registryApp.query(registryTopic, { query: 'resolve', arguments: { name: pkgName, ...(version !== null ? { version } : {}) } }))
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
export const RUNTIME_BACKENDS = Object.freeze(/** @type {Record<string, string>} */ ({ 'wasi-proc-v3': 'wasi-proc-v3', 'linux-rv64-static': 'linux-rv64' }))
/** @param {string} runtime */
export function backendForRuntime(runtime) {
  if (!Object.hasOwn(RUNTIME_BACKENDS, runtime)) throw new Error(`RUNTIME_UNSUPPORTED:${runtime}`)
  return RUNTIME_BACKENDS[runtime]
}
/** A machine command must be a 64-bit little-endian RISC-V ELF. */
function assertRv64Elf(/** @type {Uint8Array} */ bytes, /** @type {string} */ what) {
  const elf = bytes.length >= 20 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46
  if (!elf || bytes[4] !== 2 || bytes[5] !== 1 || (bytes[18] | bytes[19] << 8) !== 0xf3) throw new Error(`MACHINE_BINARY_NOT_RV64:${what}`)
}
const DRIVE_PART_BYTES = 30 * 1024

/** Read a `chronolog-tree/v1` package (a `linux-rv64-static` release) from `cas`. */
export async function readTreePackage(/** @type {ContentAddressedStore} */ cas, /** @type {string} */ ref) {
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
export async function installMachineCommand(/** @type {Session} */ app, /** @type {{ name: string, ref: string, drive?: string, domain?: string }} */ { name, ref, drive = 'vfs', domain: rawDomain }) {
  const domain = resolveTopicDomain(app, drive, rawDomain)
  assertMount(name)
  const entries = await readTreePackage(app.cas, ref)
  const bin = `bin/${name}`
  if (!Object.hasOwn(entries, bin)) throw new Error(`MACHINE_PACKAGE_NO_COMMAND:${name}`)
  const paths = Object.keys(entries).filter(p => p === bin || p.startsWith('lib/'))
  if (paths.length !== Object.keys(entries).length) throw new Error('MACHINE_PACKAGE_UNEXPECTED_FILE')
  const submit = async (/** @type {[command: string, args: Record<string, unknown>][]} */ updates) => {
    const op = await submitOperation(app, { domain, updates: updates.map(([command, args]) => ({ topic: drive, command, input: { command, arguments: args } })) })
    const done = await observeOperation(op)
    if (done.outcome !== 'accepted') throw new Error(`MACHINE_INSTALL_REFUSED:${done.rejectionCode ?? 'refused'}`)
    await app.sync()
  }
  const root = `${MACHINE_PACKAGE_ROOT}/${name}`
  for (const path of paths.sort()) {
    // A package's blobs are in the store: it was read from it above
    const bytes = /** @type {Uint8Array} */ (await readBlobDag(app.cas, parseCasRef(entries[path])))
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
 * `runOnMachine` is `@chronolog/vm`'s (it takes the machine's name, the argv and the other options).
 * @typedef {object} RunMachineCommandOptions
 * @property {string} machine
 * @property {string} name
 * @property {unknown[]} [args]
 * @property {(app: Session, options: { name: string, argv: string[], domain: string, [option: string]: unknown }) => Promise<any>} runOnMachine its answer is handed back unread
 * @property {string} [drive]
 * @property {string} [domain]
 */
/**
 * Run an installed machine command on the shared machine `machine` (`vm/<machine>`), which must be
 * a static rv64 ELF, read from `drive`. The machine runs it from its own drive. Extra options go to
 * runOnMachine.
 */
export async function runMachineCommand(/** @type {Session} */ app, /** @type {RunMachineCommandOptions & Record<string, unknown>} */ { machine, name, args = [], runOnMachine, drive = 'vfs', domain: rawDomain, ...options }) {
  const domain = resolveTopicDomain(app, drive, rawDomain)
  assertMount(name)
  const path = `${MACHINE_PACKAGE_ROOT}/${name}/bin/${name}`
  const head = await readDriveRange(app, (topic, input) => app.query(topic, input), drive, { path, offset: 0, length: 258 })
  const bytes = typeof head?.base64 === 'string' ? Buffer.from(head.base64, 'base64') : null
  if (!bytes?.length) throw new Error(`MACHINE_COMMAND_NOT_INSTALLED:${name}`)
  assertRv64Elf(bytes, path)
  return runOnMachine(app, { name: machine, argv: [`/mnt${path}`, ...args.map(String)], domain, ...options })
}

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

import { observeOperation, submitOperation } from './operation.ts'
import { resolveTopicDomain } from './internal/util.ts'
import { principalOf } from './principal.ts'
import { createHash } from 'node:crypto'
import { casRef, decodeTreeNode, parseCasRef, readBlobDag, seedStandardModules } from '@chronolog/peer-session/kernel'
import { assertMount, copyDags, ensurePackages } from './converge.ts'
import { installOsPackage } from './os.ts'
import { readDriveRange } from './drive-read.ts'
import { attestationMessage, buildAttestationPayload, releaseRevoked, verifyRelease } from './release-trust.ts'
import { putWasiToolPackage } from './wasi-package.ts'

export { verifyRelease } from './release-trust.ts'
export const PACKAGE_REGISTRY_FORMAT = 'chronolog/registry'
/** Runtimes a release may name: a WASI command for `os/<name>`, or a static rv64 ELF for `vm/<name>`. */
export const PACKAGE_RUNTIMES = Object.freeze(['wasi-proc-v3', 'linux-rv64-static'])

export { putWasiToolPackage } from './wasi-package.ts'

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'
import type { RegistryEntry, ReleaseTrust } from './release-trust.ts'
import type { Session } from './shapes.ts'
export type LogOperation = import('./shapes.ts').LogOperation
/** A settled release, under the names callers use. */
export type Release = RegistryEntry & { ref: string, publisherKey: string }
/** How the log settled a publish. */
export type PublicationSettlement = { status: 'confirmed', release?: Release | null } |
   { status: 'taken', by: string | null, release: Release | null, code: string } |
   { status: 'refused', code: string } | { status: 'unsettled', error: unknown }
export type PendingPublication = Release & { status: 'pending', settlement: Promise<PublicationSettlement> }
export type OnSettled = ((settled: PublicationSettlement) => void) | null

/** Bind Chronolog's built-in SQLite + FTS5 `chronolog/registry` topic on `app`. */
export async function createPackageRegistry(app: Session, {
  topic = 'packages',
  domain = 'registry',
} = {}) {
  const std = await seedStandardModules(app.cas)
  const regModule = std['chronolog/registry']
  if (!regModule) throw new Error(`REGISTRY_BIND_REFUSED:${topic}:missing_module`)
  const bound = await app.session.bindTopic({
    domain,
    topic,
    module: regModule,
    exportName: 'packageRegistry',
    imports: std,
  })
  if (bound.ok === false) throw new Error(`REGISTRY_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  await app.sync()
  return { topic, domain, module: regModule }
}

export type ToolPackageOptions = import('./wasi-package.ts').PutWasiToolPackageOptions
export interface PublishRegistryPackageOptions {
  topic?: string
  domain?: string
  name: string
  version?: string
  wasmBytes?: ToolPackageOptions['wasmBytes']
  pkgRef?: string | null
  binName?: ToolPackageOptions['binName']
  libFiles?: ToolPackageOptions['libFiles']
  libRoot?: ToolPackageOptions['libRoot']
  env?: ToolPackageOptions['env']
  drvRef?: string | null
  description?: string | null
  schema?: ToolPackageOptions['schema']
  runtime?: string
  onSettled?: OnSettled
}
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
export async function publishRegistryPackage(app: Session, {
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
}: PublishRegistryPackageOptions = ({} as PublishRegistryPackageOptions)) {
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

const releaseOf = (entry: RegistryEntry | null) => entry ? { ...entry, ref: entry.pkgRef, publisherKey: entry.publisher } : null
// Codes the registry gives a claim that another publisher's earlier claim already holds.
const TAKEN_CODES = new Set(['version_already_exists', 'package_owner_mismatch'])

export type ReleaseName = { topic: string, name: string, version: string }
export type PublicationKey = ReleaseName & { pkgRef: string }
export type PendingPublicationOptions = PublicationKey & { onSettled?: OnSettled }
/**
 * This device's claim as folded here: refused now if this replica refuses it, else the pending
 * release with its settlement. Nothing here waits for finality.
 */
async function pendingPublication(app: Session, op: LogOperation, { topic, name, version, pkgRef, onSettled }: PendingPublicationOptions) {
  const local = await observeOperation(op)
  if (local.outcome !== 'accepted') throw new Error(`REGISTRY_PUBLISH_REFUSED:${local.rejectionCode ?? 'refused'}`)
  const release = await observeOperation(op, 'readback', () => localRelease(app, { topic, name, version }))
  if (release?.pkgRef !== pkgRef || release.publisher !== principalOf(app.publicKeyHex)) throw new Error('REGISTRY_RELEASE_MISMATCH:' + name)
  const settlement = settlePublication(app, op, { topic, name, version }).then(result => {
    if (typeof onSettled === 'function') onSettled(result)
    return result
  })
  return { ...(releaseOf(release) as Release), status: ('pending' as const), settlement }
}

/** How the log settles a publish: the same on every replica, since the registry folds in log order. */
async function settlePublication(app: Session, op: LogOperation, { topic, name, version }: ReleaseName): Promise<PublicationSettlement> {
  let done
  try { done = await op.finalized() } catch (error) { return { status: 'unsettled', error } }
  const read = async (args: { name: string, version?: string }) => (await app.query(topic, { query: 'resolve', arguments: args }).catch(() => null) as RegistryEntry | null)
  if (done.outcome === 'accepted') return { status: 'confirmed', release: releaseOf(await read({ name, version })) }
  const code = done.rejectionCode ?? 'refused'
  if (!TAKEN_CODES.has(code)) return { status: 'refused', code }
  const winner = await read({ name, version }) ?? await read({ name })
  return { status: 'taken', by: winner?.publisher ?? null, release: releaseOf(winner), code }
}

/** The stable operation id of this device's publish of one release (`app.operations.get`). */
export function publishOperationId({ topic, name, version, pkgRef }: PublicationKey) {
  return 'registry-publish:' + createHash('sha256').update(JSON.stringify([topic, name, version, pkgRef])).digest('hex').slice(0, 48)
}

/**
 * A release this replica already holds may be this device's own earlier publish (an interrupted
 * run): its pending publication, as a new publish would return. A release published from elsewhere
 * has no local operation; that gives null.
 */
export async function ownPublication(app: Session, { topic, name, version, pkgRef, onSettled = null }: PendingPublicationOptions) {
  const op = await app.operations?.get(publishOperationId({ topic, name, version, pkgRef }))
  if (!op) return null
  return pendingPublication(app, op, { topic, name, version, pkgRef, onSettled })
}

/** This replica's release of name@version after a sync: settled and provisional writes alike. */
async function localRelease(app: Session, { topic, name, version }: ReleaseName) {
  const entry = (await app.query(topic, { query: 'resolve', arguments: { name, version } }) as RegistryEntry | null)
  if (releaseRevoked(entry)) {
    throw new Error('REGISTRY_PACKAGE_REVOKED:' + name + '@' + version)
  }
  return entry
}

/** Publish a checked-in starter only if its locally reconstructed graph matches the reviewed lock. */
export async function publishLockedStarter(app: Session, { lock, name, topic = 'packages', onSettled = null }: { lock: import('./env.ts').EnvLock, name: string, topic?: string, onSettled?: OnSettled }) {
  const item = lock?.packages && Object.hasOwn(lock.packages, name) ? lock.packages[name] : undefined
  if (typeof name !== 'string' || lock?.format !== 'chronolog-env-lock/v1' || lock.runtime !== 'wasm-os' ||
      typeof item?.source !== 'string' || !item.source.startsWith('starter:')) {
    throw new Error('REGISTRY_STARTER_REQUIRED:' + name)
  }
  // Use the same packaging code and local bytes as env lock. Never resolve a
  // remote spec or take metadata, a destination or an executable from the lock.
  const { lockEnv, ENV_MANIFEST_FORMAT } = await import('./env.ts')
  const rebuilt = await lockEnv({ format: ENV_MANIFEST_FORMAT, packages: { [name]: item.source } }, { cas: app.cas })
  // A starter's lock names its version
  const { ref, version, description } = (rebuilt.packages[name] as import('./env.ts').LockedPackage & { version: string })
  if (ref !== item.ref || version !== item.version) throw new Error('REGISTRY_STARTER_MISMATCH:' + name)
  const domain = (app.session.domainOfTopic(topic) as string) // a bound registry topic
  await app.caughtUp()
  // An existing release, settled or still provisional (an earlier run's own publish), is checked
  // rather than claimed twice. A new claim, or this device's own earlier one, is pending until the
  // log settles it; a release published from this key elsewhere is taken as found.
  const existing = await localRelease(app, { topic, name, version })
  let publication: { status: 'pending' | 'confirmed', settlement: Promise<PublicationSettlement> } | null
  if (existing) {
    if (existing.pkgRef !== ref || existing.runtime !== 'wasi-proc-v3' || existing.publisher !== principalOf(app.publicKeyHex) ||
        existing.drvRef != null || existing.describeSchema != null) throw new Error('REGISTRY_VERSION_CONFLICT:' + name)
    publication = await ownPublication(app, { topic, name, version, pkgRef: ref, onSettled })
    if (!publication) {
      const found: PublicationSettlement = { status: 'confirmed', release: releaseOf(existing) }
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
export async function searchRegistry(registryApp: Pick<Session, 'caughtUp' | 'query'>, { topic = 'packages', query = '', limit = 25 } = {}) {
  await registryApp.caughtUp()
  return registryApp.query(topic, { query: 'search', arguments: { q: query, limit } })
}

export interface InstallFromRegistryOptions {
  registryApp: Session
  registryTopic?: string
  osName?: string
  pkgName: string
  version?: string | null
  targetPkgName?: string | null
  domain?: string
  verifyPublisher?: string | ((release: Release) => boolean | Promise<boolean>) | null
  trust?: ReleaseTrust | null
}
/**
 * Install a signed Wasm tool package (`chronolog-pkg/v1`, including any lazy CAS `tool.libRoot`
 * tree!) from `registryApp` directly into `targetApp`'s `os/<osName>` in ONE fact.
 * A machine command (not a Wasm tool) is installed as a drive file: the result then carries its `path`.
 */
export async function installFromRegistry(targetApp: Session, {
  registryApp,
  registryTopic = 'packages',
  osName,
  pkgName,
  version = null,
  targetPkgName = null,
  domain: rawDomain,
  verifyPublisher = null,
  trust = null,
}: InstallFromRegistryOptions = ({} as InstallFromRegistryOptions)): Promise<{ backend: string, entry: Release, path?: string, [key: string]: unknown }> {
  const domain = resolveTopicDomain(targetApp, osName ? `os/${osName}` : 'vfs', rawDomain)
  await registryApp.caughtUp()
  const entry = (await registryApp.query(registryTopic, {
    query: 'resolve',
    arguments: {
      name: pkgName,
      ...(version !== null ? { version } : {}),
    },
  }) as RegistryEntry | null)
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
    const installed = await installMachineCommand(targetApp, { name: targetPkgName ?? pkgName ?? '', ref: entry.pkgRef, domain })
    return { ...installed, backend: backend ?? '', entry: normalized }
  }
  await ensurePackages(targetApp.cas, [entry.pkgRef], registryApp.cas)
  const installed = await installOsPackage(targetApp, {
    name: (osName as string), // checked there (OS_NAME_INVALID)
    pkgName: targetPkgName ?? pkgName,
    ref: entry.pkgRef,
    description: entry.description || null,
    schema: ((entry.describeSchema ?? null) as import('./shapes.ts').JsonObject | null),
    domain,
  })
  return { ...installed, backend, entry: normalized }
}

export interface AttestBuildOptions {
  operationId?: string
  identity: { signingSeed: Uint8Array, publicKeyHex: string }
  outputRef: string
  drvRef: string
  runtime: string
  narHash?: string | null
  topic?: string
  domain?: string
  onSettled?: ((settled: { status: 'confirmed' } | { status: 'refused', code: string } | { status: 'unsettled', error: unknown }) => void) | null
}
/**
 * Record, in the registry log, that `identity` rebuilt recipe `drvRef` and produced package
 * `outputRef` (a signed `chronolog-attestation/v1` build statement the reducer verifies). Only
 * attest after an independent rebuild matched; verifyRelease counts these toward a quorum.
 */
export async function attestBuild(registryApp: Session, { operationId, identity, outputRef, drvRef, runtime, narHash = null, topic = 'packages', domain = 'registry', onSettled = null }: AttestBuildOptions) {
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
    done => done.outcome === 'accepted' ? { status: ('confirmed' as const) } : { status: ('refused' as const), code: done.rejectionCode ?? 'refused' },
    error => ({ status: ('unsettled' as const), error }),
  ).then(result => {
    if (typeof onSettled === 'function') onSettled(result)
    return result
  })
  return { payload, signer: identity.publicKeyHex, status: 'pending', settlement }
}

export interface RootInstallRequestOptions {
  registryApp: Session
  registryTopic?: string
  pkgName: string
  version?: string | null
  targetPkgName?: string | null
}
/**
 * The argv a member asks the room to approve (`sudo ...`) to install a WASI release on `os/<name>`
 * by root consensus, after copying the package DAG into the target's CAS. Pages show this request;
 * a passed vote lets the requester run it once as root (see os-topic.ts).
 */
export async function rootInstallRequest(targetApp: Session, { registryApp, registryTopic = 'packages', pkgName, version = null, targetPkgName = null }: RootInstallRequestOptions) {
  await registryApp.caughtUp()
  const entry = (await registryApp.query(registryTopic, { query: 'resolve', arguments: { name: pkgName, ...(version !== null ? { version } : {}) } }) as RegistryEntry | null)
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
export const RUNTIME_BACKENDS = Object.freeze(({ 'wasi-proc-v3': 'wasi-proc-v3', 'linux-rv64-static': 'linux-rv64' } as Record<string, string>))
export function backendForRuntime(runtime: string) {
  if (!Object.hasOwn(RUNTIME_BACKENDS, runtime)) throw new Error(`RUNTIME_UNSUPPORTED:${runtime}`)
  return RUNTIME_BACKENDS[runtime]
}
/** A machine command must be a 64-bit little-endian RISC-V ELF. */
function assertRv64Elf(bytes: Uint8Array, what: string) {
  const elf = bytes.length >= 20 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46
  if (!elf || bytes[4] !== 2 || bytes[5] !== 1 || ((bytes[18] ?? 0) | ((bytes[19] ?? 0) << 8)) !== 0xf3) throw new Error(`MACHINE_BINARY_NOT_RV64:${what}`)
}
const DRIVE_PART_BYTES = 30 * 1024

/** Read a `chronolog-tree/v1` package (a `linux-rv64-static` release) from `cas`. */
export async function readTreePackage(cas: ContentAddressedStore, ref: string) {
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
export async function installMachineCommand(app: Session, { name, ref, drive = 'vfs', domain: rawDomain }: { name: string, ref: string, drive?: string, domain?: string }) {
  const domain = resolveTopicDomain(app, drive, rawDomain)
  assertMount(name)
  const entries = await readTreePackage(app.cas, ref)
  const bin = `bin/${name}`
  if (!Object.hasOwn(entries, bin)) throw new Error(`MACHINE_PACKAGE_NO_COMMAND:${name}`)
  const paths = Object.keys(entries).filter(p => p === bin || p.startsWith('lib/'))
  if (paths.length !== Object.keys(entries).length) throw new Error('MACHINE_PACKAGE_UNEXPECTED_FILE')
  const submit = async (updates: [command: string, args: Record<string, unknown>][]) => {
    const op = await submitOperation(app, { domain, updates: updates.map(([command, args]) => ({ topic: drive, command, input: { command, arguments: args } })) })
    const done = await observeOperation(op)
    if (done.outcome !== 'accepted') throw new Error(`MACHINE_INSTALL_REFUSED:${done.rejectionCode ?? 'refused'}`)
    await app.sync()
  }
  const root = `${MACHINE_PACKAGE_ROOT}/${name}`
  for (const path of paths.sort()) {
    // A package's blobs are in the store: it was read from it above
    const entryRef = entries[path]
    if (entryRef === undefined) throw new Error(`MACHINE_PACKAGE_MISSING:${path}`)
    const bytes = (await readBlobDag(app.cas, parseCasRef(entryRef)) as Uint8Array)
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

/** `runOnMachine` is `@chronolog/vm`'s (it takes the machine's name, the argv and the other options). */
export interface RunMachineCommandOptions {
  machine: string
  name: string
  args?: unknown[]
  runOnMachine: (app: Session, options: { name: string, argv: string[], domain: string, [option: string]: unknown }) => Promise<unknown> // its answer is handed back unread
  drive?: string
  domain?: string
}
/**
 * Run an installed machine command on the shared machine `machine` (`vm/<machine>`), which must be
 * a static rv64 ELF, read from `drive`. The machine runs it from its own drive. Extra options go to
 * runOnMachine.
 */
export async function runMachineCommand(app: Session, { machine, name, args = [], runOnMachine, drive = 'vfs', domain: rawDomain, ...options }: RunMachineCommandOptions & Record<string, unknown>) {
  const domain = resolveTopicDomain(app, drive, rawDomain)
  assertMount(name)
  const path = `${MACHINE_PACKAGE_ROOT}/${name}/bin/${name}`
  const head = await readDriveRange(app, (topic, input) => app.query(topic, input), drive, { path, offset: 0, length: 258 })
  const bytes = typeof head?.base64 === 'string' ? Buffer.from(head.base64, 'base64') : null
  if (!bytes?.length) throw new Error(`MACHINE_COMMAND_NOT_INSTALLED:${name}`)
  assertRv64Elf(bytes, path)
  return runOnMachine(app, { name: machine, argv: [`/mnt${path}`, ...args.map(String)], domain, ...options })
}

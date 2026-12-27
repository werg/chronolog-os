//! Unified CAS Package Registry Channels (rebased directly onto Chronolog's `chronolog/registry`).
//!
//! Every `/pkg/<name>` Wasm OS tool is stored as a standard `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`,
//! with optional `tool: { bin, libRoot, env, description }`) and published into a signed
//! `chronolog/registry` log (SQLite + FTS5 full-text search, what builders and auditors said,
//! revocation, and `$builders` mount approval).

import { observeOperation, submitOperation } from './operation.ts'
import { resolveTopicDomain } from './internal/util.ts'
import { principalOf } from './principal.ts'
import { createHash } from 'node:crypto'
import { parseCasRef, seedStandardModules } from '@chronolog/peer-session/kernel'
import { assertMount, ensurePackages } from './converge.ts'
import { installOsPackage } from './os.ts'
import { releaseRevoked, verifyRelease } from './release-trust.ts'
import { putWasiToolPackage } from './wasi-package.ts'

export { verifyRelease } from './release-trust.ts'
export const PACKAGE_REGISTRY_FORMAT = 'chronolog/registry'
/** What the packages of an OS are built for. The registry keeps releases for other systems too. */
const RUNTIME = 'wasi-proc-v3'

export { putWasiToolPackage } from './wasi-package.ts'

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
  onSettled = null,
}: PublishRegistryPackageOptions = ({} as PublishRegistryPackageOptions)) {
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
          runtime: RUNTIME,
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
    if (existing.pkgRef !== ref || existing.runtime !== RUNTIME || existing.publisher !== principalOf(app.publicKeyHex) ||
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
}: InstallFromRegistryOptions = ({} as InstallFromRegistryOptions)): Promise<{ entry: Release, [key: string]: unknown }> {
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
  if (entry.runtime !== RUNTIME) throw new Error(`RUNTIME_UNSUPPORTED:${entry.runtime}`)
  await ensurePackages(targetApp.cas, [entry.pkgRef], registryApp.cas)
  const installed = await installOsPackage(targetApp, {
    name: (osName as string), // checked there (OS_NAME_INVALID)
    pkgName: targetPkgName ?? pkgName,
    ref: entry.pkgRef,
    description: entry.description || null,
    schema: ((entry.describeSchema ?? null) as import('./shapes.ts').JsonObject | null),
    domain,
  })
  return { ...installed, entry: normalized }
}

export interface AttestBuildOptions {
  operationId?: string
  outputRef: string
  drvRef: string
  runtime: string
  topic?: string
  domain?: string
  onSettled?: ((settled: { status: 'confirmed' } | { status: 'refused', code: string } | { status: 'unsettled', error: unknown }) => void) | null
}
/**
 * Say in the registry log that you rebuilt recipe `drvRef` and got package `outputRef`. It is an ordinary
 * command, and counts as the word of whoever `registryApp` writes as. Only say so after a rebuild of
 * your own matched; verifyRelease counts these toward a quorum.
 */
export async function attestBuild(registryApp: Session, { operationId, outputRef, drvRef, runtime, topic = 'packages', domain = 'registry', onSettled = null }: AttestBuildOptions) {
  const op = await submitOperation(registryApp, { domain, operationId, content: [outputRef, drvRef].filter(Boolean).map(parseCasRef), updates: [{ topic, command: 'attest',
    input: { command: 'attest', arguments: { kind: 'build', outputRef, drvRef, runtime } } }] })
  // One that the registry refuses fails here at once. An accepted one counts toward a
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
  return { status: 'pending', settlement }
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
  if (entry.runtime !== RUNTIME) throw new Error(`RUNTIME_UNSUPPORTED:${entry.runtime}`)
  const name = targetPkgName ?? pkgName
  assertMount(name)
  await ensurePackages(targetApp.cas, [entry.pkgRef], registryApp.cas)
  return { argv: ['chronolog', 'pkg', 'install', name, entry.pkgRef], entry }
}

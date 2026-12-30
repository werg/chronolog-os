// SPDX-License-Identifier: MIT
// Keep this module browser-safe. The lock and all source bytes are supplied by the caller.
import { decodePackageNode, parseCasRef } from '@chronolog/peer-session/kernel'
import { canonicalJson } from './internal/util.ts'
import { observeOperation, submitOperation, mergeFields, operation } from './operation.ts'
import { osTopic } from './os-name.ts'
import { joinRequiredBy, planRemoval, removalRefusal } from './package-needs.ts'
import { assertRuntimeProvides } from './wasi-ext.ts'

export { joinRequiredBy, planRemoval, removalNote, removalRefusal } from './package-needs.ts'

import type { Cas, CasRef, CasSource, OsApp, OsPackage, ProcRecord, VfsEntry } from './shapes.ts'
import type { EnvLock, LockedPackage } from './env.ts'
export type DagStore = Pick<Cas, 'get' | 'putManyVerified'> & Partial<Pick<Cas, 'getSyncView' | 'getMany'>>
export type EnvUpdate = { topic: string, command: string, input: Record<string, unknown> }
/** A resident program an environment starts, by its pid. */
export interface EnvDaemon {
  descriptorRef: CasRef
  capabilities?: import('./shapes.ts').ProcCapabilities
  permissions?: Partial<import('./shapes.ts').ProcPermissions>
  argv?: string[]
  env?: Record<string, string>
}
export type OsBindApp = import('./os-browser.ts').OsBindApp
/** it binds topics only where its session can */
export type EnvApp = OsApp & Required<Pick<OsApp, 'cas'>>
/** What an environment write changes, computed against the OS's current state (`diffEnv`). */
export interface EnvDiff {
  osName: string
  changed: boolean
  packages: Record<string, Pick<LockedPackage, 'ref' | 'description' | 'schema' | 'requiredBy'>> // to install, or already there with another description or record of why
  remove: string[]
  updates: readonly EnvUpdate[]
  task: import('./operation.ts').Operation | null // null when nothing changes
}
/** the OS topic's `environment` answer. `keepsRequiredBy`: it records why packages are there (one bound before that does not) */
export type OsEnvironment = { packages?: Record<string, OsPackage>, policy?: EnvLock['policy'], drive: string, migration?: string | null, envRevision?: number, keepsRequiredBy?: boolean, processes?: string }
export interface DiffEnvOptions {
  lock: EnvLock
  osName?: string
  prune?: boolean // also remove packages the lock does not name
  remove?: readonly string[] // packages to remove without `prune`, and with them what came only for them (ENV_PACKAGE_NEEDED when one that stays needs them); those the OS does not have are passed over
  operationId?: string
}
export type EnvProgress = { phase: 'topics', topics: string[] } | { phase: 'diff', osName: string } | { phase: 'transfer', count: number } |
   { phase: 'submit', operationId: string, installed: number, removed: number }
/**
 * `hostRoots`: content roots the log's host holds whole (its shared nixpkgs catalogue, nix-catalogue.ts). A locked
 * package under one of them (`catalogue`) is named by ref alone: not read, copied or uploaded here.
 */
export type ApplyEnvOptions = DiffEnvOptions & { sourceCas?: CasSource | null, onProgress?: ((progress: EnvProgress) => void) | null,
   ensureTopics?: boolean, signal?: AbortSignal, hostRoots?: readonly CasRef[] }
export type AppliedEnv = { osName: string, operationId: string | null, installed: { name: string, ref: CasRef }[], removed: string[], totalPackages: number, changed: boolean }

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const keys = (v: object) => Object.keys(v).sort()
const normalize = (v: unknown): string => canonicalJson(v)

export function assertMount(name: string) {
  if (!/^[A-Za-z0-9._+-]{1,64}$/u.test(name) || name === '.' || name === '..' || Object.hasOwn(Object.prototype, name)) {
    throw new Error('ENV_MOUNT_INVALID:' + name)
  }
}

function validateLock(lock: EnvLock) {
  if (lock?.format !== 'chronolog-env-lock/v1' || (lock.runtime ?? 'wasm-os') !== 'wasm-os' || !object(lock.packages)) {
    throw new Error('ENV_LOCK_INVALID')
  }
  for (const [name, item] of Object.entries(lock.packages)) {
    assertMount(name)
    parseCasRef(item?.ref)
  }
  if (lock.seeds !== undefined && !object(lock.seeds)) throw new Error('ENV_SEEDS_INVALID')
  if (lock.daemons !== undefined && !object(lock.daemons)) throw new Error('ENV_DAEMONS_INVALID')
  if (lock.policy !== undefined && !object(lock.policy)) throw new Error('ENV_POLICY_INVALID')
  if (lock.sql !== undefined && (!Array.isArray(lock.sql) || !lock.sql.length || !lock.sql.every((s: unknown) => typeof s === 'string'))) {
    throw new Error('ENV_SQL_INVALID')
  }
}

// Reconcile whole mount descriptions by name. Keep policy, SQL, topic
// bindings and grants together. A merge must never synthesize authority.
export function mergeLocks(base: EnvLock, mine: EnvLock, theirs: EnvLock): { conflicts: string[], value: EnvLock } {
  function project(lock: EnvLock) {
    validateLock(lock)
    const { packages, manifestDigest: _, ...settings } = lock
    return {
      settings: normalize(settings),
      packages: Object.fromEntries(keys(packages).map(k => [k, normalize(packages[k])])),
    }
  }
  // The projections are JSON strings, merged field by field
  const { value, conflicts } = mergeFields(project(base), project(mine), project(theirs))
  return { conflicts, value: {
    ...JSON.parse(value.settings),
    packages: Object.fromEntries(keys(value.packages).map(k => [k, JSON.parse(value.packages[k] ?? 'null')])),
  } }
}

// Compare the normalized grants the reducer persists, ignoring inherited
// ceilings on fields the manifest leaves unspecified.
function daemonGrantsMatch(grants: Record<string, unknown> | undefined, requested: unknown) {
  if (requested === undefined) return true
  if (!object(requested)) return false
  return Object.entries(requested).every(([key, value]) => {
    if (key === 'fuelBudget') return grants?.fuelBudget === value
    if (!['vfsAllow', 'topicWrites'].includes(key) || !Array.isArray(value)) return false
    const entries = value.map(v => key === 'vfsAllow' && typeof v === 'string' && v.endsWith('/') ? v.slice(0, -1) : v)
    return normalize(grants?.[key]) === normalize([...new Set(entries)].sort())
  })
}

async function migrationId(sql: readonly string[]) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(sql)))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

// Read only environment metadata, never retained command output. An old topic cannot
// implement these semantics, so fail explicitly instead of silently doing N installs.
export async function diffEnv(app: Pick<OsApp, 'query' | 'applicationId'>, { lock, osName = 'dev', prune = false, remove: unwanted = [], operationId = 'env.' + crypto.randomUUID() }: DiffEnvOptions = ({} as DiffEnvOptions)): Promise<EnvDiff> {
  validateLock(lock)
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(osName)) throw new Error('OS_NAME_INVALID')
  const topic = 'os/' + osName
  const current = (await app.query(topic, { query: 'environment' }) as OsEnvironment | null)
  if (current?.envRevision === undefined || !Number.isSafeInteger(current.envRevision)) throw new Error('ENV_TOPIC_UPGRADE_REQUIRED:' + topic)
  const existing = current.packages ?? {}
  const packages: EnvDiff['packages'] = {}
  const expected: Record<string, CasRef | null> = {}
  const removal = planRemoval(existing, unwanted.filter(name => Object.hasOwn(existing, name) && !Object.hasOwn(lock.packages, name)))
  const refusal = prune ? null : removalRefusal(removal)
  if (refusal) throw new Error(`ENV_PACKAGE_NEEDED:${refusal}`)
  const remove = (prune ? keys(existing) : removal.remove).filter(k => !Object.hasOwn(lock.packages, k))
  for (const name of remove) {
    const prev = existing[name]
    if (prev) expected[name] = prev.ref
  }
  for (const name of keys(lock.packages)) {
    const item = lock.packages[name]
    if (!item) continue
    const { ref, description, schema } = item
    const prev = existing[name]
    // Without `prune` the lock adds to what the OS has, also why
    const requiredBy = current.keepsRequiredBy !== true ? undefined
      : prev && !prune ? joinRequiredBy(prev.requiredBy, item.requiredBy) : item.requiredBy
    if (prev?.ref === ref && normalize(prev.requiredBy ?? null) === normalize(requiredBy ?? null) && (prev.description ?? null) === (description ?? null) &&
      normalize(prev.schema ?? null) === normalize(schema ?? null)) continue
    expected[name] = prev?.ref ?? null
    packages[name] = { ref, ...(description != null ? { description } : {}), ...(schema != null ? { schema } : {}), ...(requiredBy ? { requiredBy } : {}) }
  }
  const input: Record<string, unknown> & { seeds?: Record<string, string> } = { packages, remove, expected, expectedRevision: current.envRevision }
  if (lock.policy !== undefined) {
    const desired = lock.mergePolicy === true ? {
      ...current.policy, ...lock.policy,
      ...(lock.policy.env ? { env: { ...current.policy?.env, ...lock.policy.env } } : {}),
    } : lock.policy
    if (normalize(desired) !== normalize(current.policy)) input.policy = desired
  }
  // Initialization data never overwrites user files. The reducer checks expectedVersion
  // in the VFS so a concurrent creation aborts the whole operation.
  const lockSeeds = lock.seeds ?? {}
  const seedPaths = keys(lockSeeds)
  for (const path of seedPaths) {
    if (!path.startsWith('/mnt/') || path.split('/').slice(2).some(p => !p || p === '.' || p === '..' || p.includes('\0')) ||
        typeof lockSeeds[path] !== 'string') throw new Error('ENV_SEED_INVALID:' + path)
  }
  const daemons = lock.daemons ?? {}
  const daemonPids = keys(daemons)
  for (const pid of daemonPids) {
    assertMount(pid)
    const descriptorRef = daemons[pid]?.descriptorRef
    if (typeof descriptorRef !== 'string') throw new Error('ENV_DAEMON_INVALID:' + pid)
    parseCasRef(descriptorRef)
  }
  const procTopic = current.processes && !current.processes.endsWith('/') ? current.processes : 'procs'
  const [seedStats, daemonProcs, sqlMigId] = await Promise.all([
    (Promise.all(seedPaths.map(path => app.query(current.drive, { query: 'stat', arguments: { path: path.slice(4) } }))) as Promise<(VfsEntry | null)[]>),
    (Promise.all(daemonPids.map(pid => app.query(procTopic, { query: 'get', arguments: { pid } }))) as Promise<(ProcRecord | null)[]>),
    lock.sql ? migrationId(lock.sql) : null,
  ])
  const seeds: Record<string, string> = {}
  for (let i = 0; i < seedPaths.length; i++) {
    const path = seedPaths[i]
    if (path === undefined) continue
    const stat = seedStats[i]
    const value = lockSeeds[path]
    if (!stat && value !== undefined) seeds[path] = value
    else if (stat && stat.kind !== 'file') throw new Error('ENV_SEED_NOT_FILE:' + path)
  }
  if (keys(seeds).length) input.seeds = seeds
  const updates: EnvUpdate[] = [{ topic, command: 'applyEnv', input }]
  const add = (topic: string, command: string, args: Record<string, unknown>) => updates.push({ topic, command, input: { command, arguments: args } })
  if (lock.sql && current.migration !== sqlMigId) {
    input.migration = sqlMigId
    add('db', 'migrate', { statements: lock.sql })
  }
  for (let i = 0; i < daemonPids.length; i++) {
    const pid = daemonPids[i]
    if (pid === undefined) continue
    const spec = daemons[pid]
    if (!spec) continue
    const proc = daemonProcs[i]
    if (proc) {
      if (proc.descriptorRef !== spec.descriptorRef || proc.lifecycle !== 'resident' ||
          !daemonGrantsMatch(proc.capabilities, spec.capabilities) ||
          Object.entries(spec.permissions ?? {}).some(([k, v]) => normalize(proc.permissions[(k as keyof ProcRecord['permissions'])]) !== normalize(v)) ||
          normalize(proc.argv) !== normalize(spec.argv ?? [pid]) || normalize(proc.env) !== normalize(spec.env ?? {}) ||
          ['exited', 'killed'].includes(proc.status)) throw new Error('ENV_DAEMON_CONFLICT:' + pid)
      continue
    }
    // The proc-tree binding enforces its descriptor list. Start paused so the first
    // quantum cannot stage VFS writes before the drive has applied its seed files.
    add(procTopic, 'spawn', { pid, lifecycle: 'resident', descriptorRef: spec.descriptorRef,
      ...(spec.capabilities !== undefined ? { capabilities: spec.capabilities } : {}),
      permissions: spec.permissions ?? {}, argv: spec.argv ?? [pid], env: spec.env ?? {}, runFirstQuantum: false })
  }
  const changed = keys(expected).length > 0 || input.policy !== undefined || input.seeds !== undefined || updates.length > 1
  const task = changed ? operation({
    scope: app.applicationId ?? topic, id: operationId, basis: current.envRevision,
    intent: { updates }, reads: { [topic]: String(current.envRevision),
      ...Object.fromEntries(keys(expected).map(name => [topic + '/pkg/' + name, expected[name] ?? null])),
      ...Object.fromEntries(keys(seeds).map(path => [current.drive + ':' + path.slice(4), null])),
    },
    // The drive takes the seeds from this topic, in the same write
    writes: [...new Set([...updates.map(update => update.topic), ...(input.seeds ? [current.drive] : [])])],
  }) : null
  return { osName, changed, packages, remove, updates: (task?.intent as { updates: EnvUpdate[] } | undefined)?.updates ?? [], task }
}

// Transfer shared subgraphs once. Check the closure even for an existing root, as a
// previously interrupted transfer can leave missing descendants in a local store.
/** Copy the DAGs under `refs` from `sourceCas` into `cas` where missing, verifying each node. */
export async function copyDags(cas: DagStore, refs: readonly CasRef[], sourceCas?: CasSource | null): Promise<string[]> {
  const roots = [...new Set(refs.map(parseCasRef))]
  if (!roots.length) return roots
  const own: unknown = cas
  const queue = [...roots]
  const seen = new Set(roots)
  const visit = (node: import('@chronolog/peer-session/kernel').CasNode) => {
    for (const link of node.links) {
      if (!seen.has(link)) {
        seen.add(link)
        queue.push(link)
      }
    }
  }
  let head = 0
  while (head < queue.length) {
    const slice = queue.slice(head, Math.min(queue.length, head + 64))
    head += slice.length
    const missing: string[] = []
    const asyncHashes: string[] = []
    for (const hash of slice) {
      const node = cas.getSyncView?.(hash, 'public') ?? null
      if (node) visit(node)
      else asyncHashes.push(hash)
    }
    if (asyncHashes.length) {
      const nodes = typeof cas.getMany === 'function'
        ? await cas.getMany(asyncHashes, 'public', { cache: false, view: true })
        : await Promise.all(asyncHashes.map(hash => cas.get(hash, 'public', { cache: false })))
      for (let i = 0; i < asyncHashes.length; i++) {
        const hash = asyncHashes[i]
        if (hash === undefined) continue
        const node = nodes[i]
        if (node) visit(node)
        else missing.push(hash)
      }
    }
    if (!missing.length) continue
    if (!sourceCas || sourceCas === own) throw new Error('ENV_CAS_MISSING:' + missing[0])
    const batchSource = sourceCas as CasSource & Partial<Pick<Cas, 'getRawMany'>>
    const rawList = typeof batchSource.getRawMany === 'function'
      ? await batchSource.getRawMany(missing.map(hash => ({ hash, partition: ('public' as const) })))
      : await Promise.all(missing.map(hash => sourceCas.getRaw(hash, 'public')))
    const batch = missing.map((hash, i) => {
      const bytes = rawList[i]
      if (!bytes) throw new Error('ENV_CAS_MISSING:' + hash)
      return { hash, bytes, partition: ('public' as const) }
    })
    await cas.putManyVerified(batch)
    const verified = typeof cas.getMany === 'function'
      ? await cas.getMany(missing, 'public', { view: true })
      : await Promise.all(missing.map(hash => cas.getSyncView?.(hash, 'public') ?? cas.get(hash, 'public')))
    for (let i = 0; i < missing.length; i++) {
      const node = verified[i]
      if (!node) throw new Error('ENV_CAS_MISSING:' + missing[i])
      visit(node)
    }
  }
  return roots
}

export async function ensurePackages(cas: DagStore, refs: readonly CasRef[], sourceCas?: CasSource | null) {
  const roots = await copyDags(cas, refs, sourceCas)
  await Promise.all(roots.map(async root => {
    const pkg = decodePackageNode((await cas.get(root, 'public') as { bytes: Uint8Array }).bytes) // copyDags just read it
    if (pkg.runtime !== 'wasi-proc-v3') throw new Error('ENV_RUNTIME_INVALID:' + root)
  }))
}

/** Bring an OS to the environment `lock` names, in one write. */
export async function applyEnv(app: EnvApp, options: ApplyEnvOptions = ({} as ApplyEnvOptions)): Promise<AppliedEnv> {
  options.signal?.throwIfAborted()
  const { sourceCas = null, lock, onProgress = null } = options
  if (options.ensureTopics !== false && Array.isArray(lock?.topics) && lock.topics.length && app.session?.bindTopic) {
    onProgress?.({ phase: 'topics', topics: lock.topics })
    const [{ seedStandardModules }, { bindOsTopic }] = await Promise.all([import('@chronolog/peer-session/kernel'), import('./os-browser.ts')])
    const bindings = app.session.authority?.latest()?.registers?.bindings ?? null
    let std: Record<string, string> | null = null
    let boundAny = false
    for (const t of lock.topics) {
      if (bindings ? bindings.has(t) : (await app.query(t, null).catch(() => null)) !== null) continue
      std ??= await seedStandardModules(app.cas)
      try {
        if (await bindOsTopic((app as OsBindApp), t, { accountsTopic: osTopic(options.osName ?? 'dev'), imports: std, sync: false })) boundAny = true
      } catch (error) {
        // A member who may not bind still converges packages; the drive must be bound, though.
        if (t === 'vfs' || !String((error as Error)?.message).startsWith('OS_TOPIC_BIND_REFUSED:')) throw error
      }
    }
    if (boundAny) await app.caughtUp?.()
  }
  onProgress?.({ phase: 'diff', osName: options.osName ?? 'dev' })
  const { osName, changed, packages, remove, updates, task } = await diffEnv(app, options)
  const installed = keys(packages).flatMap(name => {
    const pkg = packages[name]
    return pkg ? [{ name, ref: pkg.ref }] : []
  })
  assertRuntimeProvides(Object.fromEntries(installed.flatMap(({ name }) => {
    const pkg = lock.packages[name]
    return pkg ? [[name, pkg] as const] : []
  })))
  if (changed) {
    const held = new Set(options.hostRoots)
    const refs = [...new Set(installed.filter(item => !held.has(lock.packages[item.name]?.catalogue ?? '')).map(item => item.ref))]
    onProgress?.({ phase: 'transfer', count: refs.length })
    await ensurePackages(app.cas, refs, sourceCas)
    options.signal?.throwIfAborted()
    // diffEnv makes the task whenever the environment changed
    const { id: taskId } = (task as NonNullable<typeof task>)
    onProgress?.({ phase: 'submit', operationId: taskId, installed: installed.length, removed: remove.length })
    const op = await submitOperation(app, { operationId: taskId, updates, content: refs.map(parseCasRef) })
    // The environment is installed once the write folds here; a preview cannot acknowledge it.
    // A later refusal (a late write) is an ordinary rejection the next read shows, not a wait.
    if (!('materialized' in op)) throw new Error('ENV_WRITE_REQUIRED')
    const accepted = (done: { conflictRecorded?: unknown, outcome?: string, rejectionCode?: string | null, outcomes?: readonly { reason?: string | null }[] }) => {
      if (done.conflictRecorded) throw new Error('ENV_APPLY_CONFLICT:' + taskId)
      if (done.outcome === 'accepted') return
      const code = done.rejectionCode ?? done.outcomes?.[0]?.reason ?? 'refused'
      throw new Error('ENV_APPLY_REFUSED:' + code + (code === 'CONTENT_UNAVAILABLE' && held.size
        ? `: the log's host does not hold the packages of ${[...held].join(', ')}; apply without hostRoots, which sends them` : ''))
    }
    accepted(await observeOperation(op))
    if (typeof app.sync === 'function') {
      await observeOperation(op, 'sync', () => app.sync?.())
      // The host has answered by now: it refuses a write that names content it does not hold
      accepted(await observeOperation(op))
    }
  }
  return { osName, operationId: task?.id ?? null, installed, removed: remove, totalPackages: keys(lock.packages).length, changed }
}

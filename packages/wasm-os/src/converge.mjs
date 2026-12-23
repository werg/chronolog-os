// SPDX-License-Identifier: MIT
// Keep this module browser-safe. The lock and all source bytes are supplied by the caller.
import { decodePackageNode, parseCasRef, readWasiProcV3Descriptor } from '@chronolog/peer-session/kernel'
import { observeOperation, submitOperation, mergeFields, operation } from './operation.mjs'
import { bindOsTopic, osTopic } from './os-browser.mjs'
import { joinRequiredBy, planRemoval, removalRefusal } from './package-needs.mjs'
import { assertRuntimeProvides } from './wasi-ext.mjs'

export { joinRequiredBy, planRemoval, removalNote, removalRefusal } from './package-needs.mjs'

/** @import { Cas, CasRef, CasSource, OsApp, OsPackage, ProcRecord, VfsEntry } from './shapes.mjs' */
/** @import { EnvLock, LockedPackage } from './env.mjs' */
/** @typedef {Pick<Cas, 'get' | 'putManyVerified'> & Partial<Pick<Cas, 'getSyncView'>>} DagStore */
/** @typedef {{ topic: string, command: string, input: Record<string, unknown> }} EnvUpdate */
/**
 * A resident program an environment starts, by its pid.
 * @typedef {object} EnvDaemon
 * @property {CasRef} descriptorRef
 * @property {import('./shapes.mjs').ProcCapabilities} [capabilities]
 * @property {Partial<import('./shapes.mjs').ProcPermissions>} [permissions]
 * @property {string[]} [argv]
 * @property {Record<string, string>} [env]
 */
/** @typedef {import('./os-browser.mjs').OsBindApp} OsBindApp */
/** @typedef {OsApp & Required<Pick<OsApp, 'cas'>>} EnvApp it binds topics only where its session can */
/**
 * What an environment write changes, computed against the OS's current state (`diffEnv`).
 * @typedef {object} EnvDiff
 * @property {string} osName
 * @property {boolean} changed
 * @property {Record<string, Pick<LockedPackage, 'ref' | 'description' | 'schema' | 'requiredBy'>>} packages to install, or already there with another description or record of why
 * @property {string[]} remove
 * @property {readonly EnvUpdate[]} updates
 * @property {import('./operation.mjs').Operation | null} task null when nothing changes
 */
/** @typedef {{ packages?: Record<string, OsPackage>, policy?: EnvLock['policy'], drive: string, migration?: string | null, envRevision?: number, keepsRequiredBy?: boolean }} OsEnvironment
 *   the OS topic's `environment` answer. `keepsRequiredBy`: it records why packages are there (one bound before that does not) */
/**
 * @typedef {object} DiffEnvOptions
 * @property {EnvLock} lock
 * @property {string} [osName]
 * @property {boolean} [prune] also remove packages the lock does not name
 * @property {readonly string[]} [remove] packages to remove without `prune`, and with them what came only for them (ENV_PACKAGE_NEEDED
 *   when one that stays needs them); those the OS does not have are passed over
 * @property {string} [operationId]
 */
/** @typedef {{ phase: 'topics', topics: string[] } | { phase: 'diff', osName: string } | { phase: 'transfer', count: number } |
 *   { phase: 'submit', operationId: string, installed: number, removed: number }} EnvProgress */
/**
 * @typedef {DiffEnvOptions & { domain?: string, sourceCas?: CasSource | null, onProgress?: ((progress: EnvProgress) => void) | null,
 *   ensureTopics?: boolean, signal?: AbortSignal, hostRoots?: readonly CasRef[] }} ApplyEnvOptions
 *   `hostRoots`: content roots the log's host holds whole (its shared nixpkgs catalogue, nix-catalogue.mjs). A locked
 *   package under one of them (`catalogue`) is named by ref alone: not read, copied or uploaded here.
 */
/** @typedef {{ osName: string, operationId: string | null, installed: { name: string, ref: CasRef }[], removed: string[], totalPackages: number, changed: boolean }} AppliedEnv */

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const object = v => !!v && typeof v === 'object' && !Array.isArray(v)
const keys = (/** @type {object} */ v) => Object.keys(v).sort()
/** @param {unknown} v @returns {string} */
const normalize = v => JSON.stringify(v, (_, item) => object(item)
  ? Object.fromEntries(keys(item).map(k => [k, item[k]])) : item)

/** @param {string} name */
export function assertMount(name) {
  if (!/^[A-Za-z0-9._+-]{1,64}$/u.test(name) || name === '.' || name === '..' || Object.hasOwn(Object.prototype, name)) {
    throw new Error('ENV_MOUNT_INVALID:' + name)
  }
}

/** @param {EnvLock} lock as read from a file or a caller: this checks it */
function validateLock(lock) {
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
  if (lock.sql !== undefined && (!Array.isArray(lock.sql) || !lock.sql.length || !lock.sql.every((/** @type {unknown} */ s) => typeof s === 'string'))) {
    throw new Error('ENV_SQL_INVALID')
  }
}

// Reconcile whole mount descriptions by name. Keep policy, SQL, topic
// bindings and grants together. A merge must never synthesize authority.
/** @param {EnvLock} base @param {EnvLock} mine @param {EnvLock} theirs @returns {{ conflicts: string[], value: EnvLock }} */
export function mergeLocks(base, mine, theirs) {
  function project(/** @type {EnvLock} */ lock) {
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
    packages: Object.fromEntries(keys(value.packages).map(k => [k, JSON.parse(value.packages[k])])),
  } }
}

// Compare the normalized grants the reducer persists, ignoring inherited
// ceilings on fields the manifest leaves unspecified.
/** @param {Record<string, unknown> | undefined} grants @param {unknown} requested */
function daemonGrantsMatch(grants, requested) {
  if (requested === undefined) return true
  if (!object(requested)) return false
  return Object.entries(requested).every(([key, value]) => {
    if (key === 'fuelBudget') return grants?.fuelBudget === value
    if (!['vfsAllow', 'topicWrites'].includes(key) || !Array.isArray(value)) return false
    const entries = value.map(v => key === 'vfsAllow' && typeof v === 'string' && v.endsWith('/') ? v.slice(0, -1) : v)
    return normalize(grants?.[key]) === normalize([...new Set(entries)].sort())
  })
}

/** @param {readonly string[]} sql */
async function migrationId(sql) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(sql)))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

// Read only environment metadata, never retained command output. An old topic cannot
// implement these semantics, so fail explicitly instead of silently doing N installs.
/** @param {Pick<OsApp, 'query' | 'applicationId'>} app @param {DiffEnvOptions} options @returns {Promise<EnvDiff>} */
export async function diffEnv(app, { lock, osName = 'dev', prune = false, remove: unwanted = [], operationId = 'env.' + crypto.randomUUID() } = /** @type {DiffEnvOptions} */ ({})) {
  validateLock(lock)
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(osName)) throw new Error('OS_NAME_INVALID')
  const topic = 'os/' + osName
  const current = /** @type {OsEnvironment | null} */ (await app.query(topic, { query: 'environment' }))
  if (current?.envRevision === undefined || !Number.isSafeInteger(current.envRevision)) throw new Error('ENV_TOPIC_UPGRADE_REQUIRED:' + topic)
  const existing = current.packages ?? {}
  /** @type {EnvDiff['packages']} */
  const packages = {}
  /** @type {Record<string, CasRef | null>} */
  const expected = {}
  const removal = planRemoval(existing, unwanted.filter(name => Object.hasOwn(existing, name) && !Object.hasOwn(lock.packages, name)))
  const refusal = prune ? null : removalRefusal(removal)
  if (refusal) throw new Error(`ENV_PACKAGE_NEEDED:${refusal}`)
  const remove = (prune ? keys(existing) : removal.remove).filter(k => !Object.hasOwn(lock.packages, k))
  for (const name of remove) expected[name] = existing[name].ref
  for (const name of keys(lock.packages)) {
    const { ref, description, schema } = lock.packages[name]
    const prev = existing[name]
    // Without `prune` the lock adds to what the OS has, also why
    const requiredBy = current.keepsRequiredBy !== true ? undefined
      : prev && !prune ? joinRequiredBy(prev.requiredBy, lock.packages[name].requiredBy) : lock.packages[name].requiredBy
    if (prev?.ref === ref && normalize(prev.requiredBy ?? null) === normalize(requiredBy ?? null) && (prev.description ?? null) === (description ?? null) &&
      normalize(prev.schema ?? null) === normalize(schema ?? null)) continue
    expected[name] = prev?.ref ?? null
    packages[name] = { ref, ...(description != null ? { description } : {}), ...(schema != null ? { schema } : {}), ...(requiredBy ? { requiredBy } : {}) }
  }
  /** @type {Record<string, unknown> & { seeds?: Record<string, string> }} */
  const input = { packages, remove, expected, expectedRevision: current.envRevision }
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
    parseCasRef(daemons[pid].descriptorRef)
  }
  const [seedStats, daemonProcs, sqlMigId] = await Promise.all([
    /** @type {Promise<(VfsEntry | null)[]>} */ (Promise.all(seedPaths.map(path => app.query(current.drive, { query: 'stat', arguments: { path: path.slice(4) } })))),
    /** @type {Promise<(ProcRecord | null)[]>} */ (Promise.all(daemonPids.map(pid => app.query('procs', { query: 'get', arguments: { pid } })))),
    lock.sql ? migrationId(lock.sql) : null,
  ])
  /** @type {Record<string, string>} */
  const seeds = {}
  for (let i = 0; i < seedPaths.length; i++) {
    const path = seedPaths[i]
    const stat = seedStats[i]
    if (!stat) seeds[path] = lockSeeds[path]
    else if (stat.kind !== 'file') throw new Error('ENV_SEED_NOT_FILE:' + path)
  }
  if (keys(seeds).length) input.seeds = seeds
  /** @type {EnvUpdate[]} */
  const updates = [{ topic, command: 'applyEnv', input }]
  const add = (/** @type {string} */ topic, /** @type {string} */ command, /** @type {Record<string, unknown>} */ args) => updates.push({ topic, command, input: { command, arguments: args } })
  if (lock.sql && current.migration !== sqlMigId) {
    input.migration = sqlMigId
    add('db', 'migrate', { statements: lock.sql })
  }
  for (let i = 0; i < daemonPids.length; i++) {
    const pid = daemonPids[i]
    const spec = daemons[pid]
    const proc = daemonProcs[i]
    if (proc) {
      if (proc.descriptorRef !== spec.descriptorRef || proc.lifecycle !== 'resident' ||
          !daemonGrantsMatch(proc.capabilities, spec.capabilities) ||
          Object.entries(spec.permissions ?? {}).some(([k, v]) => normalize(proc.permissions[/** @type {keyof ProcRecord['permissions']} */ (k)]) !== normalize(v)) ||
          normalize(proc.argv) !== normalize(spec.argv ?? [pid]) || normalize(proc.env) !== normalize(spec.env ?? {}) ||
          ['exited', 'killed'].includes(proc.status)) throw new Error('ENV_DAEMON_CONFLICT:' + pid)
      continue
    }
    // The proc-tree binding enforces its descriptor list. Start paused so the first
    // quantum cannot stage VFS writes before the drive has applied its seed files.
    add('procs', 'spawn', { pid, lifecycle: 'resident', descriptorRef: spec.descriptorRef,
      ...(spec.capabilities !== undefined ? { capabilities: spec.capabilities } : {}),
      permissions: spec.permissions ?? {}, argv: spec.argv ?? [pid], env: spec.env ?? {}, runFirstQuantum: false })
  }
  const changed = keys(expected).length > 0 || input.policy !== undefined || input.seeds !== undefined || updates.length > 1
  const task = changed ? operation({
    scope: app.applicationId ?? topic, id: operationId, basis: current.envRevision,
    intent: { updates }, reads: { [topic]: String(current.envRevision),
      ...Object.fromEntries(keys(expected).map(name => [topic + '/pkg/' + name, expected[name]])),
      ...Object.fromEntries(keys(seeds).map(path => [current.drive + ':' + path.slice(4), null])),
    },
    // The drive takes the seeds from this topic, in the same write
    writes: [...new Set([...updates.map(update => update.topic), ...(input.seeds ? [current.drive] : [])])],
  }) : null
  return { osName, changed, packages, remove, updates: /** @type {{ updates: EnvUpdate[] } | undefined} */ (task?.intent)?.updates ?? [], task }
}

// Transfer shared subgraphs once. Check the closure even for an existing root, as a
// previously interrupted transfer can leave missing descendants in a local store.
/**
 * Copy the DAGs under `refs` from `sourceCas` into `cas` where missing, verifying each node.
 * @param {DagStore} cas @param {readonly CasRef[]} refs @param {CasSource | null} [sourceCas]
 * @returns {Promise<string[]>} the roots' hashes
 */
export async function copyDags(cas, refs, sourceCas) {
  const roots = [...new Set(refs.map(parseCasRef))]
  if (!roots.length) return roots
  /** @type {unknown} */
  const own = cas
  const queue = [...roots]
  const seen = new Set(roots)
  const visit = (/** @type {import('@chronolog/peer-session/kernel').CasNode} */ node) => {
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
    /** @type {string[]} */
    const missing = []
    if (typeof cas.getSyncView === 'function') {
      const asyncHashes = []
      for (const hash of slice) {
        const node = cas.getSyncView(hash, 'public')
        if (node) visit(node)
        else asyncHashes.push(hash)
      }
      if (asyncHashes.length) {
        const nodes = await Promise.all(asyncHashes.map(hash => cas.get(hash, 'public', { cache: false })))
        for (let i = 0; i < asyncHashes.length; i++) {
          const node = nodes[i]
          if (node) visit(node)
          else missing.push(asyncHashes[i])
        }
      }
    } else {
      const nodes = await Promise.all(slice.map(hash => cas.get(hash, 'public', { cache: false })))
      for (let i = 0; i < slice.length; i++) {
        const node = nodes[i]
        if (node) visit(node)
        else missing.push(slice[i])
      }
    }
    if (!missing.length) continue
    if (!sourceCas || sourceCas === own) throw new Error('ENV_CAS_MISSING:' + missing[0])
    const batch = await Promise.all(missing.map(async hash => {
      const bytes = await sourceCas.getRaw(hash, 'public')
      if (!bytes) throw new Error('ENV_CAS_MISSING:' + hash)
      return { hash, bytes, partition: /** @type {const} */ ('public') }
    }))
    await cas.putManyVerified(batch)
    const verified = await Promise.all(missing.map(hash => cas.getSyncView?.(hash, 'public') ?? cas.get(hash, 'public')))
    for (let i = 0; i < missing.length; i++) {
      const node = verified[i]
      if (!node) throw new Error('ENV_CAS_MISSING:' + missing[i])
      visit(node)
    }
  }
  return roots
}

/** @param {DagStore} cas @param {readonly CasRef[]} refs @param {CasSource | null} [sourceCas] */
export async function ensurePackages(cas, refs, sourceCas) {
  const roots = await copyDags(cas, refs, sourceCas)
  await Promise.all(roots.map(async root => {
    const pkg = decodePackageNode(/** @type {{ bytes: Uint8Array }} */ (await cas.get(root, 'public')).bytes) // copyDags just read it
    if (pkg.runtime !== 'wasi-proc-v3') throw new Error('ENV_RUNTIME_INVALID:' + root)
  }))
}

// A program that uses Wasm exceptions traps in an OS whose descriptor lacks the profile, so refuse it
// here, where the message can say so. An OS this device cannot read is left to the run.
/** @param {EnvApp} app @param {string} osName @param {string[]} names the packages that need it */
async function assertProfile(app, osName, names) {
  if (!names.length) return
  const config = /** @type {import('./shapes.mjs').OsConfig | null | undefined} */ (app.session?.authority?.latest()?.registers?.bindings?.get('os/' + osName)?.config)
  const ref = config?.derive?.descriptors?.[0]
  if (typeof ref !== 'string') return
  const descriptor = await readWasiProcV3Descriptor(app.cas, ref, 'public').catch(() => null)
  if (descriptor === null || descriptor.exceptions !== undefined) return
  throw new Error(`ENV_EXCEPTIONS_REQUIRED:${names.join(',')}: needs an OS created with exceptions: 'wasm-eh-v1'; os/${osName} was not (upgradeOs can change it)`)
}

/**
 * Bring an OS to the environment `lock` names, in one write.
 * @param {EnvApp} app
 * @param {ApplyEnvOptions} options
 * @returns {Promise<AppliedEnv>}
 */
export async function applyEnv(app, options = /** @type {ApplyEnvOptions} */ ({})) {
  options.signal?.throwIfAborted()
  const { domain = 'os', sourceCas = null, lock, onProgress = null } = options
  if (options.ensureTopics !== false && Array.isArray(lock?.topics) && lock.topics.length && app.session?.bindTopic) {
    onProgress?.({ phase: 'topics', topics: lock.topics })
    const { seedStandardModules } = await import('@chronolog/peer-session/kernel')
    const bindings = app.session.authority?.latest()?.registers?.bindings ?? null
  /** @type {Record<string, string> | null} */
    let std = null
    let boundAny = false
    for (const t of lock.topics) {
      if (bindings ? bindings.has(t) : (await app.query(t, null).catch(() => null)) !== null) continue
      std ??= await seedStandardModules(app.cas)
      try {
        if (await bindOsTopic(/** @type {OsBindApp} */ (app), t, { accountsTopic: osTopic(options.osName ?? 'dev'), domain, imports: std, sync: false })) boundAny = true
      } catch (error) {
        // A member who may not bind still converges packages; the drive must be bound, though.
        if (t === 'vfs' || !String(/** @type {Error} */ (error)?.message).startsWith('OS_TOPIC_BIND_REFUSED:')) throw error
      }
    }
    if (boundAny) await app.caughtUp?.()
  }
  onProgress?.({ phase: 'diff', osName: options.osName ?? 'dev' })
  const { osName, changed, packages, remove, updates, task } = await diffEnv(app, options)
  const installed = keys(packages).map(name => ({ name, ref: packages[name].ref }))
  assertRuntimeProvides(Object.fromEntries(installed.map(({ name }) => [name, lock.packages[name]])))
  await assertProfile(app, osName, installed.filter(({ name }) => lock.packages[name].exceptions !== undefined).map(({ name }) => name))
  if (changed) {
    const held = new Set(options.hostRoots)
    const refs = [...new Set(installed.map(item => item.ref).filter((_, i) => !held.has(lock.packages[installed[i].name].catalogue ?? '')))]
    onProgress?.({ phase: 'transfer', count: refs.length })
    await ensurePackages(app.cas, refs, sourceCas)
    options.signal?.throwIfAborted()
    // diffEnv makes the task whenever the environment changed
    const { id: taskId } = /** @type {NonNullable<typeof task>} */ (task)
    onProgress?.({ phase: 'submit', operationId: taskId, installed: installed.length, removed: remove.length })
    const op = await submitOperation(app, { domain, operationId: taskId, updates, content: refs.map(parseCasRef) })
    // The environment is installed once the write folds here; a preview cannot acknowledge it.
    // A later refusal (a late write) is an ordinary rejection the next read shows, not a wait.
    if (typeof op.materialized !== 'function') throw new Error('ENV_WRITE_REQUIRED')
    const accepted = (/** @type {{ conflictRecorded?: unknown, outcome?: string, rejectionCode?: string | null, outcomes?: readonly { reason?: string | null }[] }} */ done) => {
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

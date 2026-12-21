// SPDX-License-Identifier: MIT
// Keep this module browser-safe. The lock and all source bytes are supplied by the caller.
import { decodePackageNode, parseCasRef } from '@chronolog/peer-session/kernel'
import { observeOperation, submitOperation, mergeFields, operation } from './operation.mjs'
import { bindOsTopic, osTopic } from './os-browser.mjs'

const object = v => !!v && typeof v === 'object' && !Array.isArray(v)
const keys = v => Object.keys(v).sort()
const normalize = v => JSON.stringify(v, (_, item) => object(item)
  ? Object.fromEntries(keys(item).map(k => [k, item[k]])) : item)

export function assertMount(name) {
  if (!/^[A-Za-z0-9._+-]{1,64}$/u.test(name) || name === '.' || name === '..' || Object.hasOwn(Object.prototype, name)) {
    throw new Error('ENV_MOUNT_INVALID:' + name)
  }
}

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
  if (lock.sql !== undefined && (!Array.isArray(lock.sql) || !lock.sql.length || !lock.sql.every(s => typeof s === 'string'))) {
    throw new Error('ENV_SQL_INVALID')
  }
}

// Reconcile whole mount descriptions by name. Keep policy, SQL, topic
// bindings and grants together. A merge must never synthesize authority.
export function mergeLocks(base, mine, theirs) {
  function project(lock) {
    validateLock(lock)
    const { packages, ...settings } = lock
    return {
      settings: normalize(settings),
      packages: Object.fromEntries(keys(packages).map(k => [k, normalize(packages[k])])),
    }
  }
  /** @type {{ value: any, conflicts: string[] }} the projections are JSON strings, merged field by field */
  const { value, conflicts } = mergeFields(...[base, mine, theirs].map(project))
  return { conflicts, value: {
    ...JSON.parse(value.settings),
    packages: Object.fromEntries(keys(value.packages).map(k => [k, JSON.parse(value.packages[k])])),
  } }
}

// Compare the normalized grants the reducer persists, ignoring inherited
// ceilings on fields the manifest leaves unspecified.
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

async function migrationId(sql) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(sql)))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

// Read only environment metadata, never retained command output. An old topic cannot
// implement these semantics, so fail explicitly instead of silently doing N installs.
export async function diffEnv(app, /** @type {{ lock?: any, osName?: string, prune?: boolean, operationId?: any }} */ { lock, osName = 'dev', prune = false, operationId = 'env.' + crypto.randomUUID() } = {}) {
  validateLock(lock)
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(osName)) throw new Error('OS_NAME_INVALID')
  const topic = 'os/' + osName
  const current = await app.query(topic, { query: 'environment' })
  if (!Number.isSafeInteger(current?.envRevision)) throw new Error('ENV_TOPIC_UPGRADE_REQUIRED:' + topic)
  const existing = current.packages ?? {}
  const packages = {}
  const expected = {}
  const remove = prune ? keys(existing).filter(k => !Object.hasOwn(lock.packages, k)) : []
  for (const name of remove) expected[name] = existing[name].ref
  for (const name of keys(lock.packages)) {
    const { ref, description, schema } = lock.packages[name]
    const prev = existing[name]
    if (prev?.ref === ref && (prev.description ?? null) === (description ?? null) &&
      normalize(prev.schema ?? null) === normalize(schema ?? null)) continue
    expected[name] = prev?.ref ?? null
    packages[name] = { ref, ...(description != null ? { description } : {}), ...(schema != null ? { schema } : {}) }
  }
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
  const seedPaths = keys(lock.seeds ?? {})
  for (const path of seedPaths) {
    if (!path.startsWith('/mnt/') || path.split('/').slice(2).some(p => !p || p === '.' || p === '..' || p.includes('\0')) ||
        typeof lock.seeds[path] !== 'string') throw new Error('ENV_SEED_INVALID:' + path)
  }
  const daemonPids = keys(lock.daemons ?? {})
  for (const pid of daemonPids) {
    assertMount(pid)
    parseCasRef(lock.daemons[pid].descriptorRef)
  }
  const [seedStats, daemonProcs, sqlMigId] = await Promise.all([
    Promise.all(seedPaths.map(path => app.query(current.drive, { query: 'stat', arguments: { path: path.slice(4) } }))),
    Promise.all(daemonPids.map(pid => app.query('procs', { query: 'get', arguments: { pid } }))),
    lock.sql ? migrationId(lock.sql) : null,
  ])
  const seeds = {}
  for (let i = 0; i < seedPaths.length; i++) {
    const path = seedPaths[i]
    const stat = seedStats[i]
    if (!stat) seeds[path] = lock.seeds[path]
    else if (stat.kind !== 'file') throw new Error('ENV_SEED_NOT_FILE:' + path)
  }
  if (keys(seeds).length) input.seeds = seeds
  /** @type {any[]} */
  const updates = [{ topic, command: 'applyEnv', input }]
  const add = (topic, command, args) => updates.push({ topic, command, input: { command, arguments: args } })
  if (input.seeds) add(current.drive, 'applyFrom', { topic })
  if (lock.sql && current.migration !== sqlMigId) {
    input.migration = sqlMigId
    add('db', 'migrate', { statements: lock.sql })
  }
  for (let i = 0; i < daemonPids.length; i++) {
    const pid = daemonPids[i]
    const spec = lock.daemons[pid]
    const proc = daemonProcs[i]
    if (proc) {
      if (proc.descriptorRef !== spec.descriptorRef || proc.lifecycle !== 'resident' ||
          !daemonGrantsMatch(proc.capabilities, spec.capabilities) ||
          Object.entries(spec.permissions ?? {}).some(([k, v]) => normalize(proc.permissions[k]) !== normalize(v)) ||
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
  const changed = keys(expected).length > 0 || input.policy !== undefined || updates.length > 1
  const task = changed ? operation({
    scope: app.applicationId ?? topic, id: operationId, basis: current.envRevision,
    intent: { updates }, reads: { [topic]: String(current.envRevision),
      ...Object.fromEntries(keys(expected).map(name => [topic + '/pkg/' + name, expected[name]])),
      ...Object.fromEntries(keys(seeds).map(path => [current.drive + ':' + path.slice(4), null])),
    },
    writes: [...new Set(updates.map(update => update.topic))],
  }) : null
  return { osName, changed, packages, remove, updates: /** @type {any} */ (task?.intent)?.updates ?? [], task }
}

// Transfer shared subgraphs once. Check the closure even for an existing root, as a
// previously interrupted transfer can leave missing descendants in a local store.
/** Copy the DAGs under `refs` from `sourceCas` into `cas` where missing, verifying each node. */
export async function copyDags(cas, refs, sourceCas) {
  const roots = [...new Set(refs.map(parseCasRef))]
  if (!roots.length) return roots
  const queue = [...roots]
  const seen = new Set(roots)
  const visit = node => {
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
          if (nodes[i]) visit(nodes[i])
          else missing.push(asyncHashes[i])
        }
      }
    } else {
      const nodes = await Promise.all(slice.map(hash => cas.get(hash, 'public', { cache: false })))
      for (let i = 0; i < slice.length; i++) {
        if (nodes[i]) visit(nodes[i])
        else missing.push(slice[i])
      }
    }
    if (!missing.length) continue
    if (!sourceCas || sourceCas === cas) throw new Error('ENV_CAS_MISSING:' + missing[0])
    const batch = await Promise.all(missing.map(async hash => {
      const bytes = await sourceCas.getRaw(hash, 'public')
      if (!bytes) throw new Error('ENV_CAS_MISSING:' + hash)
      return { hash, bytes, partition: 'public' }
    }))
    await cas.putManyVerified(batch)
    const verified = await Promise.all(missing.map(hash => cas.getSyncView?.(hash, 'public') ?? cas.get(hash, 'public')))
    for (let i = 0; i < missing.length; i++) {
      if (!verified[i]) throw new Error('ENV_CAS_MISSING:' + missing[i])
      visit(verified[i])
    }
  }
  return roots
}

export async function ensurePackages(cas, refs, sourceCas) {
  const roots = await copyDags(cas, refs, sourceCas)
  await Promise.all(roots.map(async root => {
    const pkg = decodePackageNode((await cas.get(root, 'public')).bytes)
    if (pkg.runtime !== 'wasi-proc-v3') throw new Error('ENV_RUNTIME_INVALID:' + root)
  }))
}

export async function applyEnv(app, options = {}) {
  options.signal?.throwIfAborted()
  const { domain = 'os', sourceCas = null, lock, onProgress = null } = options
  if (options.ensureTopics !== false && Array.isArray(lock?.topics) && lock.topics.length && app.session?.bindTopic) {
    onProgress?.({ phase: 'topics', topics: lock.topics })
    const { seedStandardModules } = await import('@chronolog/peer-session/kernel')
    const bindings = app.session.authority?.latest()?.registers?.bindings ?? null
    let std = null
    let boundAny = false
    for (const t of lock.topics) {
      if (bindings ? bindings.has(t) : (await app.query(t, null).catch(() => null)) !== null) continue
      std ??= await seedStandardModules(app.cas)
      try {
        if (await bindOsTopic(app, t, { accountsTopic: osTopic(options.osName ?? 'dev'), domain, imports: std, sync: false })) boundAny = true
      } catch (error) {
        // A member who may not bind still converges packages; the drive must be bound, though.
        if (t === 'vfs' || !String(error?.message).startsWith('OS_TOPIC_BIND_REFUSED:')) throw error
      }
    }
    if (boundAny) await app.caughtUp()
  }
  onProgress?.({ phase: 'diff', osName: options.osName ?? 'dev' })
  const { osName, changed, packages, remove, updates, task } = await diffEnv(app, options)
  const installed = keys(packages).map(name => ({ name, ref: packages[name].ref }))
  if (changed) {
    const refs = [...new Set(installed.map(item => item.ref))]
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
    const done = await observeOperation(op)
    if (done.conflictRecorded) throw new Error('ENV_APPLY_CONFLICT:' + taskId)
    if (done.outcome !== 'accepted') {
      throw new Error('ENV_APPLY_REFUSED:' + (done.rejectionCode ?? done.outcomes?.[0]?.reason ?? 'refused'))
    }
    if (typeof app.sync === 'function') await observeOperation(op, 'sync', () => app.sync())
  }
  return { osName, operationId: task?.id ?? null, installed, removed: remove, totalPackages: keys(lock.packages).length, changed }
}

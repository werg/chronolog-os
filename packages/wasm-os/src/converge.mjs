// SPDX-License-Identifier: MIT
// Keep this module browser-safe. The lock and all source bytes are supplied by the caller.
import { decodePackageNode, parseCasRef } from '@chronolog/peer-session/kernel'

const object = v => !!v && typeof v === 'object' && !Array.isArray(v)
const keys = v => Object.keys(v).sort()
const normalize = v => JSON.stringify(v, (_, item) => object(item)
  ? Object.fromEntries(keys(item).map(k => [k, item[k]])) : item)

export function assertMount(name) {
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(name) || name === '.' || name === '..' || Object.hasOwn(Object.prototype, name)) {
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
export async function diffEnv(app, { lock, osName = 'dev', prune = false } = {}) {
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
  const seeds = {}
  for (const path of keys(lock.seeds ?? {})) {
    if (!path.startsWith('/mnt/') || path.split('/').slice(2).some(p => !p || p === '.' || p === '..' || p.includes('\0')) ||
        typeof lock.seeds[path] !== 'string') throw new Error('ENV_SEED_INVALID:' + path)
    const stat = await app.query(current.drive, { query: 'stat', arguments: { path: path.slice(4) } })
    if (!stat) seeds[path] = lock.seeds[path]
    else if (stat.kind !== 'file') throw new Error('ENV_SEED_NOT_FILE:' + path)
  }
  if (keys(seeds).length) input.seeds = seeds
  const updates = [{ topic, command: 'applyEnv', input }]
  const add = (topic, command, args) => updates.push({ topic, command, input: { command, arguments: args } })
  if (input.seeds) add(current.drive, 'applyFrom', { topic })
  if (lock.sql) {
    const id = await migrationId(lock.sql)
    if (current.migration !== id) {
      input.migration = id
      add('db', 'migrate', { statements: lock.sql })
    }
  }
  for (const pid of keys(lock.daemons ?? {})) {
    const spec = lock.daemons[pid]
    assertMount(pid)
    parseCasRef(spec.descriptorRef)
    const proc = await app.query('procs', { query: 'get', arguments: { pid } })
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
  return { osName, changed, packages, remove, updates: changed ? updates : [] }
}

// Transfer shared subgraphs once. Check the closure even for an existing root, as a
// previously interrupted transfer can leave missing descendants in a local store.
export async function ensurePackages(cas, refs, sourceCas) {
  const roots = [...new Set(refs.map(parseCasRef))]
  if (!roots.length) return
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
    const end = Math.min(queue.length, head + 64)
    const missing = []
    for (; head < end; head++) {
      const hash = queue[head]
      const node = cas.getSyncView?.(hash, 'public') ?? await cas.get(hash, 'public', { cache: false })
      if (node) visit(node)
      else missing.push(hash)
    }
    if (!missing.length) continue
    if (!sourceCas || sourceCas === cas) throw new Error('ENV_CAS_MISSING:' + missing[0])
    const batch = await Promise.all(missing.map(async hash => {
      const bytes = await sourceCas.getRaw(hash, 'public')
      if (!bytes) throw new Error('ENV_CAS_MISSING:' + hash)
      return { hash, bytes, partition: 'public' }
    }))
    await cas.putManyVerified(batch)
    for (const hash of missing) {
      const node = cas.getSyncView?.(hash, 'public') ?? await cas.get(hash, 'public')
      if (!node) throw new Error('ENV_CAS_MISSING:' + hash)
      visit(node)
    }
  }
  for (const root of roots) {
    const pkg = decodePackageNode((await cas.get(root, 'public')).bytes)
    if (pkg.runtime !== 'wasi-proc-v3') throw new Error('ENV_RUNTIME_INVALID:' + root)
  }
}

export async function applyEnv(app, options = {}) {
  const { domain = 'os', sourceCas = null, lock } = options
  if (options.ensureTopics !== false && Array.isArray(lock?.topics) && lock.topics.length && app.session?.bindTopic) {
    const { seedStandardModules } = await import('@chronolog/peer-session/kernel')
    let std = null
    let boundAny = false
    for (const t of lock.topics) {
      const modName = t === 'vfs' ? 'chronolog/vfs'
        : (t === 'db' || t.startsWith('db/')) ? 'chronolog/sql'
        : (t === 'source' || t.startsWith('source/')) ? 'chronolog/source'
        : null
      if (!modName) continue
      const existing = await app.query(t, null).catch(() => null)
      if (existing !== null) continue
      std ??= await seedStandardModules(app.cas)
      const bound = await app.session.bindTopic({
        domain,
        topic: t,
        module: std[modName],
        ...(modName === 'chronolog/source' ? { exportName: 'sourceRepo' } : {}),
        imports: std,
      })
      if (bound.ok) boundAny = true
    }
    if (boundAny && typeof app.sync === 'function') await app.sync()
  }
  const { osName, changed, packages, remove, updates } = await diffEnv(app, options)
  const installed = keys(packages).map(name => ({ name, ref: packages[name].ref }))
  if (changed) {
    const refs = [...new Set(installed.map(item => item.ref))]
    await ensurePackages(app.cas, refs, sourceCas)
    const op = await app.submit({ domain, updates, content: refs.map(parseCasRef) })
    if (typeof app.sync === 'function') await app.sync()
    // A provisional local fold can still be refused by the service.
    const done = typeof op.finalized === 'function' ? await op.finalized({ signal: options.signal })
      : typeof op.materialized === 'function' ? await op.materialized() : op
    if (done.outcome !== undefined ? done.outcome !== 'accepted' : done.accepted !== true) {
      throw new Error('ENV_APPLY_REFUSED:' + (done.rejectionCode ?? done.outcomes?.[0]?.reason ?? 'refused'))
    }
  }
  return { osName, installed, removed: remove, totalPackages: keys(lock.packages).length, changed }
}

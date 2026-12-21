// SPDX-License-Identifier: MIT
// Portable planning data (`chronolog/operation/v1`): operations with reads, writes, dependencies and
// effects, planned into one speculative order, invalidated by changed keys and merged field by
// field. A plan describes work. Only a signed submission and the log's own inspection establish
// what actually happened.
//
// Chronolog's v2 application stack shipped these helpers (`@chronolog/peer-session/browser`). The
// v3 page log does not plan operations, so the OS owns them now; the page's fold still validates
// every accepted command by its own schema.

/**
 * @typedef {object} OperationInput
 * @property {string} id
 * @property {string} scope
 * @property {unknown} basis
 * @property {unknown} intent
 * @property {Readonly<Record<string, string | null>>} [reads]
 * @property {readonly string[]} [writes]
 * @property {readonly string[]} [dependsOn]
 * @property {readonly string[]} [effects]
 * @property {string} [format] an operation passed on again carries its format, which must be this one
 */
/** @typedef {Required<OperationInput> & { readonly format: 'chronolog/operation/v1' }} Operation */

export const OPERATION_FORMAT = 'chronolog/operation/v1'

function record(value) {
  return typeof value === 'object' && value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

// Reject values that JSON would silently drop, coerce or invoke. Property order is stable even if
// the operation arrived through a different transport.
function snapshot(value, depth = 0) {
  if (depth > 64) throw TypeError('operation: depth exceeded')
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value
  const array = Array.isArray(value)
  if (!array && !record(value)) throw TypeError('operation: JSON data required')
  const keys = Object.keys(value)
  if (Reflect.ownKeys(value).length !== keys.length + Number(array) ||
    (array && (keys.length !== value.length || keys.some((key, i) => key !== String(i))))) {
    throw TypeError('operation: expected plain data')
  }
  const get = key => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field || !('value' in field)) throw TypeError('operation: expected data property')
    return snapshot(field.value, depth + 1)
  }
  return Object.freeze(array ? keys.map(get) : Object.fromEntries(keys.sort().map(key => [key, get(key)])))
}

const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 4096

/**
 * A plan's operation: a frozen, key-sorted copy of plain JSON data with checked identifiers, no
 * duplicate writes, dependencies or effects, and no dependency on itself.
 * @param {OperationInput} input
 * @returns {Operation}
 */
export function operation(input) {
  if (!record(input)) throw TypeError('operation: expected an object')
  const { id, scope, basis, intent, reads = {}, writes = [], dependsOn = [], effects = [] } = input
  if ('format' in input && input.format !== OPERATION_FORMAT) throw TypeError('operation: invalid format')
  const copy = snapshot({ id, scope, basis, intent, reads, writes, dependsOn, effects, format: OPERATION_FORMAT })
  if (!identifier(id) || !identifier(scope) || !record(copy.reads) ||
    Object.entries(copy.reads).some(([k, v]) => !identifier(k) || (v !== null && !identifier(v))) ||
    [copy.writes, copy.dependsOn, copy.effects].some(list => !Array.isArray(list) || !list.every(identifier) || new Set(list).size !== list.length) ||
    copy.dependsOn.includes(id)) throw TypeError('operation: invalid identity or dependencies')
  return copy
}

/**
 * What the log says of a planned operation, from its inspection (`{ applicationId, operationId,
 * author?, opId?, materialized, excluded, finalized }`): unknown, excluded, pending, provisional,
 * conflicted, accepted or rejected. An inspection of another operation, author or signed op is
 * unknown. A recorded conflict never reads as accepted, even when final.
 * @param {{ scope: string, id: string, author?: string, opId?: string }} task
 * @param {null | { applicationId: string, operationId: string, author?: string, opId?: string,
 *   materialized: null | { outcome: 'accepted' | 'rejected', conflictRecorded?: boolean },
 *   excluded: boolean, finalized: boolean }} inspection
 */
export function operationStatus(task, inspection) {
  if (!inspection || task.scope !== inspection.applicationId || task.id !== inspection.operationId) return 'unknown'
  if ((task.author !== undefined && task.author !== inspection.author) ||
      (task.opId !== undefined && task.opId !== inspection.opId)) return 'unknown'
  if (inspection.excluded) return 'excluded'
  if (!inspection.materialized) return 'pending'
  if (!inspection.finalized) return 'provisional'
  if (inspection.materialized.conflictRecorded) return 'conflicted'
  return inspection.materialized.outcome
}

/**
 * Order one dependency graph. Refuses mixed scopes, a reused id, missing parents, cycles, duplicate
 * effects and an access to a key another operation writes unless a dependency orders the two. A
 * graph describes a single speculative cut, never the log's ordering policy.
 * @param {readonly OperationInput[]} inputs
 * @returns {readonly Operation[]}
 */
export function planOperations(inputs) {
  const tasks = new Map()
  for (const input of inputs) {
    const task = operation(input)
    if (task.scope !== inputs[0]?.scope) throw Error('operation: mixed scopes')
    const existing = tasks.get(task.id)
    if (existing && JSON.stringify(existing) !== JSON.stringify(task)) throw Error('operation: id reused')
    tasks.set(task.id, task)
  }
  const waiting = new Map()
  const children = new Map()
  const ready = []
  for (const id of [...tasks.keys()].sort()) {
    const deps = tasks.get(id).dependsOn
    if (!deps.length) ready.push(id)
    waiting.set(id, deps.length)
    for (const dep of deps) {
      if (!tasks.has(dep)) throw Error('operation: missing dependency')
      const list = children.get(dep) ?? []
      list.push(id)
      children.set(dep, list)
    }
  }
  const ordered = []
  // Hold just the latest writer and the readers since that write. Search ancestry only on an
  // overlapping access, never store the transitive closure.
  const writers = new Map()
  const readers = new Map()
  const effects = new Set()
  for (const id of ready) {
    const task = tasks.get(id)
    const needed = new Map()
    for (const key of task.effects) {
      if (effects.has(key)) throw Error('operation: duplicate effect ' + key)
      effects.add(key)
    }
    const writes = new Set(task.writes)
    for (const key of new Set([...Object.keys(task.reads), ...task.writes])) {
      const writer = writers.get(key)
      if (writer !== undefined) needed.set(writer, key)
      const list = readers.get(key) ?? []
      if (writes.has(key)) {
        for (const reader of list) needed.set(reader, key)
        readers.delete(key)
        writers.set(key, id)
      } else {
        list.push(id)
        readers.set(key, list)
      }
    }
    if (needed.size) {
      const prior = new Set(task.dependsOn)
      for (const key of prior) {
        needed.delete(key)
        if (!needed.size) break
        for (const dep of tasks.get(key).dependsOn) prior.add(dep)
      }
      if (needed.size) throw Error('operation: unordered access to ' + needed.values().next().value)
    }
    ordered.push(task)
    for (const child of children.get(id) ?? []) {
      const count = waiting.get(child) - 1
      waiting.set(child, count)
      if (!count) ready.push(child)
    }
  }
  if (ordered.length !== tasks.size) throw Error('operation: dependency cycle')
  return Object.freeze(ordered)
}

/**
 * The ids made stale by changed read keys and rejected ids, with all their dependents. Works on a
 * partial graph: a missing dependency may already have settled outside it.
 * @param {readonly Operation[]} tasks
 * @param {Iterable<string>} changedKeys
 * @param {Iterable<string>} [rejectedIds]
 * @returns {Set<string>}
 */
export function invalidated(tasks, changedKeys, rejectedIds = []) {
  const changed = new Set(changedKeys)
  const stale = new Set(rejectedIds)
  const children = new Map()
  for (const task of tasks) {
    if (task.scope !== tasks[0]?.scope) throw Error('operation: mixed scopes')
    if (Object.keys(task.reads).some(key => changed.has(key))) stale.add(task.id)
    for (const dep of task.dependsOn) {
      const ids = children.get(dep) ?? []
      ids.push(task.id)
      children.set(dep, ids)
    }
  }
  for (const id of stale) for (const child of children.get(id) ?? []) stale.add(child)
  return stale
}

/**
 * Three-way merge for independent fields and fixed-coordinate arrays only. Variable length
 * sequences need an adapter with stable object identities. Conflict paths are JSON pointers, where
 * `theirs` wins; callers must keep the original proposal.
 * @returns {{ value: unknown, conflicts: string[] }}
 */
export function mergeFields(base, mine, theirs) {
  const conflicts = []
  const absent = Symbol('missing')
  const equal = (a, b) => a === b || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b))
  function visit(b, m, t, path) {
    if (equal(m, t) || equal(b, m)) return t
    if (equal(b, t)) return m
    if (Array.isArray(b) && Array.isArray(m) && Array.isArray(t) && b.length === m.length && b.length === t.length) {
      return b.map((val, i) => visit(val, m[i], t[i], path + '/' + i))
    }
    if (record(b) && record(m) && record(t)) {
      const fields = []
      for (const k of [...new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)])].sort()) {
        const read = o => Object.hasOwn(o, k) ? o[k] : absent
        const merged = visit(read(b), read(m), read(t), path + '/' + k.replaceAll('~', '~0').replaceAll('/', '~1'))
        if (merged !== absent) fields.push([k, merged])
      }
      return Object.fromEntries(fields)
    }
    conflicts.push(path)
    return t
  }
  return { value: visit(snapshot(base), snapshot(mine), snapshot(theirs), ''), conflicts }
}

/**
 * Compare two independent, disposable interpreters ('replay' and 'checkpoint') step by step,
 * observing only staged effects. Stops at the first step whose result, state digest or observation
 * differs, or whose rejection changed the state. A match is scoped to the adapter's projection and
 * the exact tested prefix.
 * @template {{ label: string, rejection?: string }} S
 * @param {readonly S[]} steps
 * @param {string} initial the 64-hex state digest before the first step
 * @param {(side: 'replay' | 'checkpoint', step: S) => Promise<{ result: 'accepted' | 'rejected' | 'error',
 *   observed?: string, error?: string, outputs?: unknown, reads?: unknown, writes?: unknown,
 *   effects?: unknown, fuel?: number, receipts?: unknown }>} observe
 */
export async function compareSuccessors(steps, initial, observe) {
  /** @param {unknown} s @returns {s is string} */
  const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s)
  if (!steps.length || !digest(initial)) throw Error('operation: probe needs initial digest and steps')
  const checks = []
  let observed = initial
  for (const step of steps) {
    const [replay, checkpoint] = await Promise.all([observe('replay', step), observe('checkpoint', step)])
    const expected = step.rejection ? 'rejected' : 'accepted'
    if (replay.result !== expected || checkpoint.result !== expected ||
        !digest(replay.observed) || replay.observed !== checkpoint.observed ||
        (step.rejection && replay.observed !== observed) ||
        JSON.stringify(snapshot(replay)) !== JSON.stringify(snapshot(checkpoint))) {
      return { checks, mismatch: { label: step.label, replay, checkpoint } }
    }
    checks.push(step.label)
    observed = replay.observed
  }
  return { checks }
}

/** Find the refusal that caused an atomic rollback, even when it came after the first update. */
export function refusalReason(result) {
  const code = result?.rejectionCode
  const placeholder = value => value === 'ATOMIC_FACT_ROLLED_BACK' || value === 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE'
  if (code && !placeholder(code)) return code
  let fallback = code
  if (Array.isArray(result?.outcomes)) {
    for (const item of result.outcomes) {
      if (item?.outcome === 'accepted') continue
      const reason = item?.reason ?? item?.rejectionCode
      if (reason && !placeholder(reason)) return reason
      fallback ??= reason
    }
  }
  return fallback
}

/** Only a missing binding means absence. An unreadable topic has unknown state. */
export async function queryOptionalTopic(app, topic, input) {
  try {
    return await app.query(topic, input)
  } catch (error) {
    if (error?.message === 'SESSION_TOPIC_NOT_QUERYABLE:' + topic || error?.message === 'UNKNOWN_TOPIC:' + topic) return null
    throw error
  }
}

/** Carry the retry identity through a failed write or observation, without replaying it. */
export function operationError(error, operationId, phase) {
  /** @type {Error & { operationId?: any, phase?: any, code?: any, reason?: any, outcome?: any }} */
  const cause = error instanceof Error ? error : new Error(String(error), { cause: error })
  const shared = operationId != null && cause.operationId != null && operationId !== cause.operationId
  const fields = { operationId: operationId ?? cause.operationId, phase: shared ? phase : cause.phase ?? phase }
  const wrap = () => Object.assign(new Error(cause.message, { cause }), fields, {
    name: cause.name, code: cause.code, reason: cause.reason, outcome: cause.outcome,
  })
  if (shared) return wrap()
  try { return Object.assign(cause, fields) }
  catch { return wrap() }
}

// Transports may scope or omit the caller’s ID on their handles. Keep the handle
// itself intact, including prototype methods and any private fields.
const submittedIds = new WeakMap()
export async function submitOperation(app, submission) {
  const operationId = submission.operationId ?? 'os.' + globalThis.crypto.randomUUID()
  try {
    const op = await app.submit(submission.operationId === operationId ? submission : { ...submission, operationId })
    if (op && typeof op === 'object' && op.operationId !== operationId) submittedIds.set(op, operationId)
    return op
  } catch (error) {
    throw operationError(error, operationId, 'submit')
  }
}

/**
 * @param {any} op
 * @param {string} [phase]
 * @param {(() => any) | null} [read] what to observe instead of `op[phase]()`
 */
export async function observeOperation(op, phase = 'materialized', read = null) {
  try { return await (read ? read() : op[phase]()) }
  catch (error) { throw operationError(error, submittedIds.get(op) ?? op?.operationId, phase) }
}

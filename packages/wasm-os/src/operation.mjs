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

import { assertGoesOn, notRecorded, whenFolded } from './stopped.mjs'

/** @import { JsonValue, LogBranchOutcome, LogMaterialized, LogOperation, OsApp, OsSubmission, Submitted, TopicReader } from './shapes.mjs' */
/** @import { LogChange } from '@chronolog/peer-session' */
/**
 * How a write folded here. An attachment that answers at once also gives each part's outcome.
 * @typedef {LogMaterialized & { conflictRecorded?: boolean, outcomes?: readonly LogBranchOutcome[] }} SettledWrite
 */
/**
 * An error of a write or a read of it, with the operation it belongs to and the step it failed at.
 * @typedef {Error & { operationId?: string, phase?: string, code?: string, reason?: string, outcome?: string,
 *   stopped?: import('./stopped.mjs').StoppedCommand, sent?: boolean }} OperationError
 */

export const OPERATION_FORMAT = 'chronolog/operation/v1'

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return typeof value === 'object' && value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

// Reject values that JSON would silently drop, coerce or invoke. Property order is stable even if
// the operation arrived through a different transport.
/** @param {unknown} value @param {number} [depth] @returns {JsonValue} */
function snapshot(value, depth = 0) {
  if (depth > 64) throw TypeError('operation: depth exceeded')
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return /** @type {JsonValue} */ (value)
  if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value
  const array = Array.isArray(value)
  if (!array && !record(value)) throw TypeError('operation: JSON data required')
  const keys = Object.keys(value)
  if (Reflect.ownKeys(value).length !== keys.length + Number(array) ||
    (array && (keys.length !== value.length || keys.some((key, i) => key !== String(i))))) {
    throw TypeError('operation: expected plain data')
  }
  const get = (/** @type {string} */ key) => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field || !('value' in field)) throw TypeError('operation: expected data property')
    return snapshot(field.value, depth + 1)
  }
  return Object.freeze(array ? keys.map(get) : Object.fromEntries(keys.sort().map(key => [key, get(key)])))
}

/** @param {unknown} value @returns {value is string} */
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
  const copy = /** @type {Operation} */ (snapshot({ id, scope, basis, intent, reads, writes, dependsOn, effects, format: OPERATION_FORMAT }))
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
  /** @type {Map<string, Operation>} */
  const tasks = new Map()
  for (const input of inputs) {
    const task = operation(input)
    if (task.scope !== inputs[0]?.scope) throw Error('operation: mixed scopes')
    const existing = tasks.get(task.id)
    if (existing && JSON.stringify(existing) !== JSON.stringify(task)) throw Error('operation: id reused')
    tasks.set(task.id, task)
  }
  const taskOf = (/** @type {string} */ id) => /** @type {Operation} */ (tasks.get(id)) // only ids of this graph
  /** @type {Map<string, number>} */
  const waiting = new Map()
  /** @type {Map<string, string[]>} */
  const children = new Map()
  /** @type {string[]} */
  const ready = []
  for (const id of [...tasks.keys()].sort()) {
    const deps = taskOf(id).dependsOn
    if (!deps.length) ready.push(id)
    waiting.set(id, deps.length)
    for (const dep of deps) {
      if (!tasks.has(dep)) throw Error('operation: missing dependency')
      const list = children.get(dep) ?? []
      list.push(id)
      children.set(dep, list)
    }
  }
  /** @type {Operation[]} */
  const ordered = []
  // Hold just the latest writer and the readers since that write. Search ancestry only on an
  // overlapping access, never store the transitive closure.
  /** @type {Map<string, string>} */
  const writers = new Map()
  /** @type {Map<string, string[]>} */
  const readers = new Map()
  const effects = new Set()
  for (const id of ready) {
    const task = taskOf(id)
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
        for (const dep of taskOf(key).dependsOn) prior.add(dep)
      }
      if (needed.size) throw Error('operation: unordered access to ' + needed.values().next().value)
    }
    ordered.push(task)
    for (const child of children.get(id) ?? []) {
      const count = Number(waiting.get(child)) - 1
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
  /** @type {Map<string, string[]>} */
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
 * @template T
 * @param {T} base
 * @param {T} mine
 * @param {T} theirs
 * @returns {{ value: T, conflicts: string[] }}
 */
export function mergeFields(base, mine, theirs) {
  /** @type {string[]} */
  const conflicts = []
  const absent = Symbol('missing')
  const equal = (/** @type {unknown} */ a, /** @type {unknown} */ b) => a === b || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b))
  /** @param {unknown} b @param {unknown} m @param {unknown} t @param {string} path @returns {unknown} */
  function visit(b, m, t, path) {
    if (equal(m, t) || equal(b, m)) return t
    if (equal(b, t)) return m
    if (Array.isArray(b) && Array.isArray(m) && Array.isArray(t) && b.length === m.length && b.length === t.length) {
      return b.map((val, i) => visit(val, m[i], t[i], path + '/' + i))
    }
    if (record(b) && record(m) && record(t)) {
      /** @type {[string, unknown][]} */
      const fields = []
      for (const k of [...new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)])].sort()) {
        const read = (/** @type {Record<string, unknown>} */ o) => Object.hasOwn(o, k) ? o[k] : absent
        const merged = visit(read(b), read(m), read(t), path + '/' + k.replaceAll('~', '~0').replaceAll('/', '~1'))
        if (merged !== absent) fields.push([k, merged])
      }
      return Object.fromEntries(fields)
    }
    conflicts.push(path)
    return t
  }
  const value = /** @type {T} */ (visit(snapshot(base), snapshot(mine), snapshot(theirs), ''))
  return { value, conflicts }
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

/**
 * Find the refusal that caused an atomic rollback, even when it came after the first update.
 * @param {{ rejectionCode?: string | null, outcomes?: readonly { outcome?: string, reason?: string | null, rejectionCode?: string | null }[] } | null | undefined} result
 * @returns {string | null | undefined}
 */
export function refusalReason(result) {
  const code = result?.rejectionCode
  const placeholder = (/** @type {string} */ value) => value === 'ATOMIC_FACT_ROLLED_BACK' || value === 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE'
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

/**
 * Only a missing binding means absence. An unreadable topic has unknown state.
 * @param {TopicReader} app
 * @param {string} topic
 * @param {unknown} [input]
 */
export async function queryOptionalTopic(app, topic, input) {
  try {
    return await app.query(topic, input)
  } catch (error) {
    const { message } = /** @type {Error} */ (error)
    if (message === 'SESSION_TOPIC_NOT_QUERYABLE:' + topic || message === 'UNKNOWN_TOPIC:' + topic) return null
    throw error
  }
}

/**
 * Carry the retry identity through a failed write or observation, without replaying it.
 * @param {unknown} error
 * @param {string | null | undefined} operationId
 * @param {string} phase
 * @returns {OperationError}
 */
export function operationError(error, operationId, phase) {
  /** @type {OperationError} */
  const cause = error instanceof Error ? error : new Error(String(error), { cause: error })
  const shared = operationId != null && cause.operationId != null && operationId !== cause.operationId
  const fields = { operationId: operationId ?? cause.operationId, phase: shared ? phase : cause.phase ?? phase }
  const wrap = () => Object.assign(new Error(cause.message, { cause }), fields, {
    name: cause.name, code: cause.code, reason: cause.reason, outcome: cause.outcome,
    ...(cause.stopped && { stopped: cause.stopped, sent: cause.sent }),
  })
  if (shared) return wrap()
  try { return Object.assign(cause, fields) }
  catch { return wrap() }
}

// Transports may scope or omit the caller’s ID on their handles. Keep the handle
// itself intact, including prototype methods and any private fields.
/** @type {WeakMap<object, { app: OsApp, operationId: string, topic: string | undefined }>} */
const submitted = new WeakMap()
/**
 * Submit a write. One that could only wait behind a command the page stands still at is refused
 * (`FOLD_STOPPED`, nothing sent), and one this device cannot finish is not recorded (`OS_RUN_FAULT`).
 * @template {Submitted} R
 * @param {{ submit(submission: OsSubmission): Promise<R> }} app
 * @param {OsSubmission} submission
 */
export async function submitOperation(app, submission) {
  const operationId = submission.operationId ?? 'os.' + globalThis.crypto.randomUUID()
  try {
    await assertGoesOn(/** @type {OsApp} */ (/** @type {unknown} */ (app)), { operationId, updates: submission.updates })
    const op = await app.submit(submission.operationId === operationId ? submission : { ...submission, operationId })
    if (op && typeof op === 'object') submitted.set(op, { app: /** @type {OsApp} */ (/** @type {unknown} */ (app)), operationId, topic: submission.updates[0]?.topic })
    return op
  } catch (error) {
    throw operationError(await notRecorded(/** @type {OsApp} */ (/** @type {unknown} */ (app)), error, operationId), operationId, 'submit')
  }
}

/**
 * Wait for a write's outcome as folded here, or read something of it: `phase` names what, in the
 * error of a failure. A write the page stands still before fails with `FOLD_STOPPED` (`whenFolded`).
 * @overload
 * @param {Submitted} op
 * @returns {Promise<SettledWrite>}
 */
/**
 * @template T
 * @overload
 * @param {Submitted | { operationId?: string }} op
 * @param {string} phase
 * @param {() => T} read what to observe instead of `op[phase]()`
 * @returns {Promise<Awaited<T>>}
 */
/**
 * @param {Submitted | { operationId?: string }} op
 * @param {string} [phase]
 * @param {(() => unknown) | null} [read]
 * @returns {Promise<unknown>}
 */
export async function observeOperation(op, phase = 'materialized', read = null) {
  const from = submitted.get(op)
  try {
    if (read) return await read()
    if (from && phase === 'materialized') return await whenFolded(from.app, /** @type {LogOperation} */ (op), from.topic)
    return await /** @type {Record<string, () => unknown>} */ (/** @type {unknown} */ (op))[phase]()
  } catch (error) { throw operationError(error, from?.operationId ?? op?.operationId, phase) }
}

/**
 * A session or a branch of one, as writing and waiting use it.
 * @typedef {object} WritableApp
 * @property {(submission: OsSubmission) => Promise<Submitted>} submit
 * @property {() => unknown} [sync] a Node session's
 * @property {() => unknown} [caughtUp] a session's
 * @property {(listener: (change?: LogChange) => void) => () => void} [onChange] a session's
 * @property {(listener: () => void) => () => void} [subscribe] a branch's
 */
/**
 * One interface over a session and a branch. `write` submits and settles: a session's write is
 * observed as this device folds it, then synced (a Node session syncs on request; a browser tab's
 * owner Worker syncs by itself) or, with `after: 'caughtUp'`, waited on until the session has caught
 * up. A branch answers at once. Neither waits for finality. `op` is the handle to read back from; a
 * refused write is returned, not thrown, with the log's `rejectionCode`. `watch` calls back on a
 * change (a branch names no topics) and returns the unsubscribe.
 * @param {WritableApp} app
 */
export function writeAndWatch(app) {
  return {
    /** @param {OsSubmission} submission @param {{ after?: 'sync' | 'caughtUp' }} [options] */
    async write(submission, { after = 'sync' } = {}) {
      const op = await submitOperation(app, submission)
      const stored = typeof op.materialized === 'function'
      let done = stored ? await observeOperation(op) : /** @type {import('./shapes.mjs').LogBranchSubmitResult} */ (op)
      let accepted = 'outcome' in done ? done.outcome === 'accepted' : done.accepted
      const wait = app[after]
      if (accepted && stored && wait) {
        await observeOperation(op, after, () => wait.call(app))
        // Until here only this device had accepted it. The log may have refused it since, as late for one
        done = await observeOperation(op)
        accepted = /** @type {SettledWrite} */ (done).outcome === 'accepted'
      }
      return {
        op,
        accepted,
        outcome: accepted ? 'accepted' : 'rejected',
        reason: accepted ? null : refusalReason(done),
        // A branch's answer has no code of its own: the refused update's reason stands for it.
        rejectionCode: accepted ? null : stored ? /** @type {SettledWrite} */ (done).rejectionCode : refusalReason(done),
      }
    },
    /** @param {(change?: LogChange) => void} listener @returns {() => void} */
    watch: listener => app.onChange ? app.onChange(listener) : /** @type {NonNullable<typeof app.subscribe>} */ (app.subscribe)(listener),
  }
}

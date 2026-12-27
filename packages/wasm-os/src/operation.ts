// SPDX-License-Identifier: MIT
// Portable planning data (`chronolog/operation/v1`): operations with reads, writes, dependencies and
// effects, planned into one speculative order, invalidated by changed keys and merged field by
// field. A plan describes work. Only a signed submission and the log's own inspection establish
// what actually happened.
//
// Chronolog's v2 application stack shipped these helpers (`@chronolog/peer-session/browser`). The
// v3 page log does not plan operations, so the OS owns them now; the page's fold still validates
// every accepted command by its own schema.

export interface OperationInput {
  id: string
  scope: string
  basis: unknown
  intent: unknown
  reads?: Readonly<Record<string, string | null>>
  writes?: readonly string[]
  dependsOn?: readonly string[]
  effects?: readonly string[]
  format?: string // an operation passed on again carries its format, which must be this one
}
export type Operation = Required<OperationInput> & { readonly format: 'chronolog/operation/v1' }

import { assertGoesOn, notRecorded, whenFolded } from './stopped.ts'
import { afterTrial } from './trial.ts'

import type { JsonValue, LogBranchOutcome, LogMaterialized, LogOperation, OsApp, OsSubmission, Submitted, TopicReader } from './shapes.ts'
import type { LogChange } from '@chronolog/peer-session'
/** How a write folded here. An attachment that answers at once also gives each part's outcome. */
export type SettledWrite = LogMaterialized & { conflictRecorded?: boolean, outcomes?: readonly LogBranchOutcome[] }
/** An error of a write or a read of it, with the operation it belongs to and the step it failed at. */
export type OperationError = Error & { operationId?: string, phase?: string, code?: string, reason?: string, outcome?: string,
   stopped?: import('./stopped.ts').StoppedCommand, sent?: boolean }

export const OPERATION_FORMAT = 'chronolog/operation/v1'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

// Reject values that JSON would silently drop, coerce or invoke. Property order is stable even if
// the operation arrived through a different transport.
function snapshot(value: unknown, depth: number = 0): JsonValue {
  if (depth > 64) throw TypeError('operation: depth exceeded')
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return (value as JsonValue)
  if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value
  const array = Array.isArray(value)
  if (!array && !record(value)) throw TypeError('operation: JSON data required')
  const keys = Object.keys(value)
  if (Reflect.ownKeys(value).length !== keys.length + Number(array) ||
    (array && (keys.length !== value.length || keys.some((key, i) => key !== String(i))))) {
    throw TypeError('operation: expected plain data')
  }
  const get = (key: string) => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field || !('value' in field)) throw TypeError('operation: expected data property')
    return snapshot(field.value, depth + 1)
  }
  return Object.freeze(array ? keys.map(get) : Object.fromEntries(keys.sort().map(key => [key, get(key)])))
}

const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 4096

/**
 * A plan's operation: a frozen, key-sorted copy of plain JSON data with checked identifiers, no
 * duplicate writes, dependencies or effects, and no dependency on itself.
 */
export function operation(input: OperationInput): Operation {
  if (!record(input)) throw TypeError('operation: expected an object')
  const { id, scope, basis, intent, reads = {}, writes = [], dependsOn = [], effects = [] } = input
  if ('format' in input && input.format !== OPERATION_FORMAT) throw TypeError('operation: invalid format')
  const copy = (snapshot({ id, scope, basis, intent, reads, writes, dependsOn, effects, format: OPERATION_FORMAT }) as Operation)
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
 */
export function operationStatus(task: { scope: string, id: string, author?: string, opId?: string }, inspection: null | { applicationId: string, operationId: string, author?: string, opId?: string,
   materialized: null | { outcome: 'accepted' | 'rejected', conflictRecorded?: boolean },
   excluded: boolean, finalized: boolean }) {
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
 */
export function planOperations(inputs: readonly OperationInput[]): readonly Operation[] {
  const tasks: Map<string, Operation> = new Map()
  for (const input of inputs) {
    const task = operation(input)
    if (task.scope !== inputs[0]?.scope) throw Error('operation: mixed scopes')
    const existing = tasks.get(task.id)
    if (existing && JSON.stringify(existing) !== JSON.stringify(task)) throw Error('operation: id reused')
    tasks.set(task.id, task)
  }
  const taskOf = (id: string) => (tasks.get(id) as Operation) // only ids of this graph
  const waiting: Map<string, number> = new Map()
  const children: Map<string, string[]> = new Map()
  const ready: string[] = []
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
  const ordered: Operation[] = []
  // Hold just the latest writer and the readers since that write. Search ancestry only on an
  // overlapping access, never store the transitive closure.
  const writers: Map<string, string> = new Map()
  const readers: Map<string, string[]> = new Map()
  const effects = new Set<string>()
  for (const id of ready) {
    const task = taskOf(id)
    const needed = new Map<string, string>()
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
 */
export function invalidated(tasks: readonly Operation[], changedKeys: Iterable<string>, rejectedIds: Iterable<string> = []): Set<string> {
  const changed = new Set(changedKeys)
  const stale = new Set(rejectedIds)
  const children: Map<string, string[]> = new Map()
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
 */
export function mergeFields<T>(base: T, mine: T, theirs: T): { value: T, conflicts: string[] } {
  const conflicts: string[] = []
  const absent = Symbol('missing')
  const equal = (a: unknown, b: unknown) => a === b || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b))
  function visit(b: unknown, m: unknown, t: unknown, path: string): unknown {
    if (equal(m, t) || equal(b, m)) return t
    if (equal(b, t)) return m
    if (Array.isArray(b) && Array.isArray(m) && Array.isArray(t) && b.length === m.length && b.length === t.length) {
      return b.map((val, i) => visit(val, m[i], t[i], path + '/' + i))
    }
    if (record(b) && record(m) && record(t)) {
      const fields: [string, unknown][] = []
      for (const k of [...new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)])].sort()) {
        const read = (o: Record<string, unknown>) => Object.hasOwn(o, k) ? o[k] : absent
        const merged = visit(read(b), read(m), read(t), path + '/' + k.replaceAll('~', '~0').replaceAll('/', '~1'))
        if (merged !== absent) fields.push([k, merged])
      }
      return Object.fromEntries(fields)
    }
    conflicts.push(path)
    return t
  }
  const value = (visit(snapshot(base), snapshot(mine), snapshot(theirs), '') as T)
  return { value, conflicts }
}

/**
 * Compare two independent, disposable interpreters ('replay' and 'checkpoint') step by step,
 * observing only staged effects. Stops at the first step whose result, state digest or observation
 * differs, or whose rejection changed the state. A match is scoped to the adapter's projection and
 * the exact tested prefix.
 */
export async function compareSuccessors<S extends { label: string, rejection?: string }>(steps: readonly S[], initial: string, observe: (side: 'replay' | 'checkpoint', step: S) => Promise<{ result: 'accepted' | 'rejected' | 'error',
   observed?: string, error?: string, outputs?: unknown, reads?: unknown, writes?: unknown,
   effects?: unknown, fuel?: number, receipts?: unknown }>) {
  const digest = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s)
  if (!steps.length || !digest(initial)) throw Error('operation: probe needs initial digest and steps')
  const checks: string[] = []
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
export function refusalReason(result: { rejectionCode?: string | null, outcomes?: readonly { outcome?: string, reason?: string | null, rejectionCode?: string | null }[] } | null | undefined): string | null | undefined {
  const code = result?.rejectionCode
  const placeholder = (value: string) => value === 'ATOMIC_FACT_ROLLED_BACK' || value === 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE'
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
export async function queryOptionalTopic(app: TopicReader, topic: string, input?: unknown) {
  try {
    return await app.query(topic, input)
  } catch (error) {
    const { message } = (error as Error)
    if (message === 'SESSION_TOPIC_NOT_QUERYABLE:' + topic || message === 'UNKNOWN_TOPIC:' + topic) return null
    throw error
  }
}

/** Carry the retry identity through a failed write or observation, without replaying it. */
export function operationError(error: unknown, operationId: string | null | undefined, phase: string): OperationError {
  const cause: OperationError = error instanceof Error ? error : new Error(String(error), { cause: error })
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
const submitted: WeakMap<object, { app: OsApp, operationId: string, topic: string | undefined }> = new WeakMap()
/**
 * Submit a write. One that could only wait behind a command the page stands still at is refused
 * (`FOLD_STOPPED`, nothing sent), and one this device cannot finish is not recorded (`OS_RUN_FAULT`).
 */
export async function submitOperation<R extends Submitted>(app: { submit(submission: OsSubmission): Promise<R> }, submission: OsSubmission) {
  const operationId = submission.operationId ?? 'os.' + globalThis.crypto.randomUUID()
  try {
    await assertGoesOn(((app as unknown) as OsApp), { operationId, updates: submission.updates })
    const op = await app.submit(submission.operationId === operationId ? submission : { ...submission, operationId })
    if (op && typeof op === 'object') submitted.set(op, { app: ((app as unknown) as OsApp), operationId, topic: submission.updates[0]?.topic })
    return op
  } catch (error) {
    throw operationError(await notRecorded(((app as unknown) as OsApp), error, operationId), operationId, 'submit')
  }
}

/**
 * Wait for a write's outcome as folded here, or read something of it: `phase` names what, in the
 * error of a failure. A write the page stands still before fails with `FOLD_STOPPED` (`whenFolded`).
 */
export function observeOperation(op: Submitted): Promise<SettledWrite>
export function observeOperation<T>(op: Submitted | { operationId?: string }, phase: string, read: () => T): Promise<Awaited<T>>
export async function observeOperation(op: Submitted | { operationId?: string }, phase: string = 'materialized', read: (() => unknown) | null = null): Promise<unknown> {
  const from = submitted.get(op)
  try {
    if (read) return await read()
    if (from && phase === 'materialized') return await whenFolded(from.app, (op as LogOperation), from.topic)
    const fn = ((op as unknown) as Record<string, (() => unknown) | undefined>)[phase]
    if (typeof fn !== 'function') throw new TypeError(`Operation has no phase '${phase}'`)
    return await fn.call(op)
  } catch (error) { throw operationError(error, from?.operationId ?? op?.operationId, phase) }
}

/** A session or a branch of one, as writing and waiting use it. */
export interface WritableApp {
  submit: (submission: OsSubmission) => Promise<Submitted>
  simulate?: OsApp['simulate'] // tries a write that a person may stop
  sync?: () => unknown // a Node session's
  caughtUp?: () => unknown // a session's
  onChange?: (listener: (change?: LogChange) => void) => () => void // a session's
  subscribe?: (listener: () => void) => () => void // a branch's
}
/**
 * A write goes out before its programs run, and can't be stopped then. One that a person may stop (`signal`) is
 * tried here first, unless it was already: an abort leaves nothing behind, and what the trial ran stands.
 */
async function stoppable(app: WritableApp, submission: OsSubmission): Promise<OsSubmission> {
  const { signal, updates, operationId = 'os.' + globalThis.crypto.randomUUID(), shown } = submission
  if (signal === undefined || submission.from !== undefined || !app.simulate || !app.caughtUp) return submission
  await assertGoesOn(app as unknown as OsApp, { operationId, updates })
  const simulate = (app.simulate as NonNullable<import('./shapes.ts').Session['simulate']>).bind(app)
  const trial = await simulate({ updates, operationId, signal, ...(shown && { shown }) }).catch(async error => {
    throw operationError(await notRecorded(app as unknown as OsApp, error, operationId), operationId, 'simulate')
  })
  return { ...submission, ...afterTrial(trial) }
}

/**
 * One interface over a session and a branch. `write` submits and settles: a session's write is
 * observed as this device folds it, then synced (a Node session syncs on request; a browser tab's
 * owner Worker syncs by itself) or, with `after: 'caughtUp'`, waited on until the session has caught
 * up. A branch answers at once. Neither waits for finality. `op` is the handle to read back from; a
 * refused write is returned, not thrown, with the log's `rejectionCode`. `watch` calls back on a
 * change (a branch names no topics) and returns the unsubscribe.
 */
export function writeAndWatch(app: WritableApp) {
  return {
    async write(submission: OsSubmission, { after = 'sync' }: { after?: 'sync' | 'caughtUp' } = {}) {
      const op = await submitOperation(app, await stoppable(app, submission))
      const stored = typeof op.materialized === 'function'
      let done = stored ? await observeOperation(op) : (op as import('./shapes.ts').LogBranchSubmitResult)
      let accepted = 'outcome' in done ? done.outcome === 'accepted' : done.accepted
      const wait = app[after]
      if (accepted && stored && wait) {
        await observeOperation(op, after, () => wait.call(app))
        // Until here only this device had accepted it. The log may have refused it since, as late for one
        done = await observeOperation(op)
        accepted = (done as SettledWrite).outcome === 'accepted'
      }
      return {
        op,
        accepted,
        outcome: accepted ? 'accepted' : 'rejected',
        reason: accepted ? null : refusalReason(done),
        // A branch's answer has no code of its own: the refused update's reason stands for it.
        rejectionCode: accepted ? null : stored ? (done as SettledWrite).rejectionCode : refusalReason(done),
      }
    },
    watch: (listener: (change?: LogChange) => void): () => void => app.onChange ? app.onChange(listener) : (app.subscribe as NonNullable<typeof app.subscribe>)(listener),
  }
}

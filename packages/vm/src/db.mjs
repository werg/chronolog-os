//! SQL topics for Linux-on-Chronolog: the standard `chronolog/sql` module (Merkle-paged SQLite,
//! `chronolog-db`) bound next to `vfs`, plus the host half of the guest's `/chronolog/db/*` files.
//!
//! - `sqlQuery` runs one read-only statement; `sqlExec` dry-runs a transaction (so a failing
//!   statement never becomes a signed operation), then submits it and waits for its outcome.
//! Errors are `SqlError`s with a short `code` and SQLite's own message.

import { observeOperation, submitOperation, operationError } from '../../wasm-os/src/operation.mjs'
import { submitAuthorTime } from '../../wasm-os/src/author-time.mjs'
import { createBuiltinRuntime, machineProvider, sqliteProvider } from '@chronolog/peer-session/log-service'

import { isReadStatement, ROW_FORMATS, renderRows, SqlError, sqlErrorFrom } from './machine-host/sql-text.mjs'
/** @import { Session, TopicReader } from '../../wasm-os/src/shapes.mjs' */

export { isReadStatement, ROW_FORMATS, renderRows, SqlError, sqlErrorFrom }

export const DEFAULT_SQL_TOPIC = 'db'

/** `db` and `db/<name>` are SQL databases. */
export function isSqlTopic(/** @type {unknown} */ topic) {
  return typeof topic === 'string' && /^db(\/[A-Za-z0-9_.-]+)?$/u.test(topic)
}

/** @type {ReturnType<typeof createBuiltinRuntime> | null} */
let builtins = null
/**
 * The process's heavy builtins (`chronolog:sqlite`, `chronolog:machine`): one runtime, so each loads
 * and compiles once, the first time a call needs it. Give it to every sandbox (`QuickJsSandbox({ builtins })`).
 */
export function osBuiltins() {
  builtins ??= createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] })
  return builtins
}

function requireSqlTopic(/** @type {unknown} */ topic) {
  if (!isSqlTopic(topic)) throw new SqlError('db:no_database', `${topic} is not a database topic (db or db/<name>)`)
}

/**
 * Run one read-only statement at the current state: `{ columns, rows }` with rows as arrays.
 * @param {TopicReader} app
 */
export async function sqlQuery(app, /** @type {{ topic?: string, sql?: unknown, params?: unknown }} */ { topic = DEFAULT_SQL_TOPIC, sql, params = [] }) {
  requireSqlTopic(topic)
  if (typeof sql !== 'string' || sql.trim() === '') throw new SqlError('sql:invalid', 'sql must be a non-empty string')
  try {
    const res = /** @type {{ columns?: string[], rows?: unknown[][] } | null | undefined} */ (
      await app.query(topic, { query: 'sql', arguments: { sql, params: Array.isArray(params) ? params : [params] } }))
    return { columns: res?.columns ?? [], rows: res?.rows ?? [] }
  } catch (e) {
    throw sqlErrorFrom(e, { readOnly: true })
  }
}

function normalizeStatements(/** @type {{ statements?: unknown, sql?: unknown, params?: unknown }} */ { statements, sql, params }) {
  const list = statements ?? (sql === undefined ? [] : [{ sql, params }])
  if (!Array.isArray(list) || list.length === 0) throw new SqlError('sql:invalid', 'nothing to execute: give sql or statements')
  return list.map(/** @param {unknown} s */ s => {
    const stmt = /** @type {{ sql?: unknown, params?: unknown } | null | undefined} */ (typeof s === 'string' ? { sql: s } : s)
    if (typeof stmt?.sql !== 'string' || stmt.sql.trim() === '') throw new SqlError('sql:invalid', 'every statement needs sql')
    return { sql: stmt.sql, params: Array.isArray(stmt.params) ? stmt.params : stmt.params === undefined ? [] : [stmt.params] }
  })
}

/**
 * @typedef {object} SqlExecOptions
 * @property {string} [topic]
 * @property {unknown} [statements] each a string or `{ sql, params? }`
 * @property {unknown} [sql]
 * @property {unknown} [params]
 * @property {unknown} [preconditions]
 * @property {unknown} [postconditions]
 * @property {string} [operationId]
 * @property {boolean} [dryRun]
 */
/**
 * Execute statements as one atomic, signed transaction. Optional `preconditions` /
 * `postconditions` are `{ sql, params, code }` checks that must return a truthy first column.
 * `dryRun` only simulates. Resolves to `{ opId, dbRoot }` (`opId` is null for a dry run).
 * @param {Session} app
 */
export async function sqlExec(app, /** @type {SqlExecOptions} */ { topic = DEFAULT_SQL_TOPIC, statements, sql, params, preconditions, postconditions, operationId, dryRun = false }) {
  requireSqlTopic(topic)
  /** @type {Record<string, unknown>} */
  const args = { statements: normalizeStatements({ statements, sql, params }) }
  if (preconditions !== undefined) args.preconditions = preconditions
  if (postconditions !== undefined) args.postconditions = postconditions
  const updates = [{ topic, input: { command: 'exec', arguments: args } }]

  let sim
  try {
    sim = await app.simulate({ updates, ...(operationId !== undefined && { operationId }) })
  } catch (e) {
    throw sqlErrorFrom(e)
  }
  const outcome = sim.outcomes?.[0]
  if (outcome?.outcome !== 'accepted') throw sqlErrorFrom(outcome?.reason ?? 'rejected')
  if (dryRun) return { opId: null, dbRoot: /** @type {{ dbRoot?: string | null } | undefined} */ (sim.states?.[topic])?.dbRoot ?? null }

  const domain = app.session?.domainOfTopic?.(topic)
  const id = operationId ?? sim.operationId
  const op = await submitOperation(app, { updates, operationId: id,
    ...(domain && Number.isSafeInteger(sim.authorTimeMs) && { authorTimeMs: submitAuthorTime(app, domain, /** @type {number} checked */ (sim.authorTimeMs)) }),
  })
  // Answer from this device's fold, like any optimistic write; finality is not waited for.
  const folded = async () => {
    const mat = await observeOperation(op)
    if (mat.outcome !== 'accepted') throw operationError(sqlErrorFrom(mat.rejectionCode ?? 'rejected'), id, 'materialized')
    return mat
  }
  await folded()
  await observeOperation(op, 'caughtUp', () => app.caughtUp())
  // The sync may have found the write late: it is written again, and stands once it folds here again
  const mat = await folded()
  const state = await observeOperation(op, 'readback', () => app.query(topic, null))
  return { opId: mat.opId ?? op.id, dbRoot: /** @type {{ dbRoot?: string | null } | null | undefined} */ (state)?.dbRoot ?? null }
}

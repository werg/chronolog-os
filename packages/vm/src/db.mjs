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

export { isReadStatement, ROW_FORMATS, renderRows, SqlError, sqlErrorFrom }

export const DEFAULT_SQL_TOPIC = 'db'

/** `db` and `db/<name>` are SQL databases. */
export function isSqlTopic(topic) {
  return typeof topic === 'string' && /^db(\/[A-Za-z0-9_.-]+)?$/u.test(topic)
}

let builtins = null
/**
 * The process's heavy builtins (`chronolog:sqlite`, `chronolog:machine`): one runtime, so each loads
 * and compiles once, the first time a call needs it. Give it to every sandbox (`QuickJsSandbox({ builtins })`).
 */
export function osBuiltins() {
  builtins ??= createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] })
  return builtins
}

function requireSqlTopic(topic) {
  if (!isSqlTopic(topic)) throw new SqlError('db:no_database', `${topic} is not a database topic (db or db/<name>)`)
}

/** Run one read-only statement at the current state: `{ columns, rows }` with rows as arrays. */
export async function sqlQuery(app, /** @type {{ topic?: any, sql?: any, params?: any[] }} */ { topic = DEFAULT_SQL_TOPIC, sql, params = [] }) {
  requireSqlTopic(topic)
  if (typeof sql !== 'string' || sql.trim() === '') throw new SqlError('sql:invalid', 'sql must be a non-empty string')
  try {
    const res = await app.query(topic, { query: 'sql', arguments: { sql, params: Array.isArray(params) ? params : [params] } })
    return { columns: res?.columns ?? [], rows: res?.rows ?? [] }
  } catch (e) {
    throw sqlErrorFrom(e, { readOnly: true })
  }
}

function normalizeStatements(/** @type {{ statements?: any, sql?: any, params?: any }} */ { statements, sql, params }) {
  const list = statements ?? (sql === undefined ? [] : [{ sql, params }])
  if (!Array.isArray(list) || list.length === 0) throw new SqlError('sql:invalid', 'nothing to execute: give sql or statements')
  return list.map(s => {
    const stmt = typeof s === 'string' ? { sql: s } : s
    if (typeof stmt?.sql !== 'string' || stmt.sql.trim() === '') throw new SqlError('sql:invalid', 'every statement needs sql')
    return { sql: stmt.sql, params: Array.isArray(stmt.params) ? stmt.params : stmt.params === undefined ? [] : [stmt.params] }
  })
}

/**
 * @typedef {object} SqlExecOptions
 * @property {any} [topic]
 * @property {any} [statements]
 * @property {any} [sql]
 * @property {any} [params]
 * @property {any} [preconditions]
 * @property {any} [postconditions]
 * @property {any} [operationId]
 * @property {boolean} [dryRun]
 */
/**
 * Execute statements as one atomic, signed transaction. Optional `preconditions` /
 * `postconditions` are `{ sql, params, code }` checks that must return a truthy first column.
 * `dryRun` only simulates. Resolves to `{ opId, dbRoot }` (`opId` is null for a dry run).
 */
export async function sqlExec(app, /** @type {SqlExecOptions} */ { topic = DEFAULT_SQL_TOPIC, statements, sql, params, preconditions, postconditions, operationId, dryRun = false }) {
  requireSqlTopic(topic)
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
  if (dryRun) return { opId: null, dbRoot: sim.states?.[topic]?.dbRoot ?? null }

  const domain = app.session?.domainOfTopic?.(topic)
  const id = operationId ?? sim.operationId
  const op = await submitOperation(app, { updates, operationId: id,
    ...(domain && Number.isSafeInteger(sim.authorTimeMs) && { authorTimeMs: submitAuthorTime(app, domain, sim.authorTimeMs) }),
  })
  // Answer from this device's fold, like any optimistic write; finality is not waited for.
  const mat = await observeOperation(op)
  if (mat.outcome !== 'accepted') throw operationError(sqlErrorFrom(mat.rejectionCode ?? 'rejected'), id, 'materialized')
  await observeOperation(op, 'caughtUp', () => app.caughtUp())
  const state = await observeOperation(op, 'readback', () => app.query(topic, null))
  return { opId: mat.opId ?? op.id, dbRoot: state?.dbRoot ?? null }
}

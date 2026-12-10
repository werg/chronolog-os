//! SQL topics for Linux-on-Chronolog: the standard `chronolog/sql` module (Merkle-paged SQLite,
//! `chronolog-db`) bound next to `vfs`, plus the host half of the guest's `/chronolog/db/*` files.
//!
//! - `bindOsTopics` binds each OS topic to its standard module (`vfs`, `proc/*`, `db`, `db/*`).
//! - `ensureSqlTopic` binds a SQL topic into an existing log that predates it.
//! - `sqlQuery` runs one read-only statement; `sqlExec` dry-runs a transaction (so a failing
//!   statement never becomes a signed operation), then submits it and waits for its outcome.
//! Errors are `SqlError`s with a short `code` and SQLite's own message.

import { seedStandardModules } from '@chronolog/materializer'
import { createBuiltinRuntime, machineProvider, sqliteProvider } from '@chronolog/peer-session/log-service'

import { isReadStatement, ROW_FORMATS, renderRows, SqlError, sqlErrorFrom } from '../../vm/src/machine-host/sql-text.mjs'

export { isReadStatement, ROW_FORMATS, renderRows, SqlError, sqlErrorFrom }

export const DEFAULT_SQL_TOPIC = 'db'

/** `db` and `db/<name>` are SQL databases. */
export function isSqlTopic(topic) {
  return typeof topic === 'string' && /^db(\/[A-Za-z0-9_.-]+)?$/u.test(topic)
}

/** The standard module an OS topic runs. */
export function osTopicModule(topic) {
  if (topic === 'vfs') return 'chronolog/vfs'
  if (topic.startsWith('proc/')) return 'chronolog/proc'
  if (isSqlTopic(topic)) return 'chronolog/sql'
  throw new Error(`OS_TOPIC_UNKNOWN:${topic} (expected vfs, proc/<pid>, db or db/<name>)`)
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

// Both API names share the same lazy runtime across durable and sandbox sessions.
export const getOsBuiltinRuntime = osBuiltins

export function getSqliteDriver() {
  return osBuiltins().load('chronolog:sqlite')
}

/** Bind every topic to its standard module through a `LogSession` that may bind (the log's creator). */
export async function bindOsTopics(session, cas, topics, { domain = 'os' } = {}) {
  const imports = await seedStandardModules(cas)
  for (const topic of topics) {
    const r = await session.bindTopic({ domain, topic, module: imports[osTopicModule(topic)], imports })
    if (!r.ok) throw new Error(`BIND_FAILED:${topic}:${r.code ?? 'unknown'}`)
  }
}

async function topicBound(app, topic) {
  try {
    await app.query(topic, null)
    return true
  } catch (e) {
    if (String(e?.message ?? e).includes('UNKNOWN_TOPIC')) return false
    throw e
  }
}

/** Bind a SQL topic into a log created before SQL topics existed. Returns whether it bound one. */
export async function ensureSqlTopic(app, topic = DEFAULT_SQL_TOPIC, { domain = 'os' } = {}) {
  if (await topicBound(app, topic)) return false
  await bindOsTopics(app.session, app.cas, [topic], { domain })
  await app.sync()
  return true
}

function requireSqlTopic(topic) {
  if (!isSqlTopic(topic)) throw new SqlError('db:no_database', `${topic} is not a database topic (db or db/<name>)`)
}

/** Run one read-only statement at the current state: `{ columns, rows }` with rows as arrays. */
export async function sqlQuery(app, { topic = DEFAULT_SQL_TOPIC, sql, params = [] }) {
  requireSqlTopic(topic)
  if (typeof sql !== 'string' || sql.trim() === '') throw new SqlError('sql:invalid', 'sql must be a non-empty string')
  try {
    const res = await app.query(topic, { query: 'sql', arguments: { sql, params: Array.isArray(params) ? params : [params] } })
    return { columns: res?.columns ?? [], rows: res?.rows ?? [] }
  } catch (e) {
    throw sqlErrorFrom(e, { readOnly: true })
  }
}

function normalizeStatements({ statements, sql, params }) {
  const list = statements ?? (sql === undefined ? [] : [{ sql, params }])
  if (!Array.isArray(list) || list.length === 0) throw new SqlError('sql:invalid', 'nothing to execute: give sql or statements')
  return list.map(s => {
    const stmt = typeof s === 'string' ? { sql: s } : s
    if (typeof stmt?.sql !== 'string' || stmt.sql.trim() === '') throw new SqlError('sql:invalid', 'every statement needs sql')
    return { sql: stmt.sql, params: Array.isArray(stmt.params) ? stmt.params : stmt.params === undefined ? [] : [stmt.params] }
  })
}

/**
 * Execute statements as one atomic, signed transaction. Optional `preconditions` /
 * `postconditions` are `{ sql, params, code }` checks that must return a truthy first column.
 * `dryRun` only simulates. Resolves to `{ opId, dbRoot }` (`opId` is null for a dry run).
 */
export async function sqlExec(app, { topic = DEFAULT_SQL_TOPIC, statements, sql, params, preconditions, postconditions, dryRun = false }) {
  requireSqlTopic(topic)
  const args = { statements: normalizeStatements({ statements, sql, params }) }
  if (preconditions !== undefined) args.preconditions = preconditions
  if (postconditions !== undefined) args.postconditions = postconditions
  const updates = [{ topic, input: { command: 'exec', arguments: args } }]

  let sim
  try {
    sim = await app.simulate({ updates })
  } catch (e) {
    throw sqlErrorFrom(e)
  }
  const outcome = sim.outcomes?.[0]
  if (outcome?.outcome !== 'accepted') throw sqlErrorFrom(outcome?.reason ?? 'rejected')
  if (dryRun) return { opId: null, dbRoot: sim.states?.[topic]?.dbRoot ?? null }

  const op = await app.submit({ updates })
  await app.sync()
  const mat = await op.finalized()
  if (mat.outcome !== 'accepted') throw sqlErrorFrom(mat.rejectionCode ?? 'rejected')
  const state = await app.query(topic, null)
  return { opId: mat.opId ?? op.id, dbRoot: state?.dbRoot ?? null }
}

/**
 * Run SQL the way a shell does: a read answers `{ kind: 'rows', columns, rows }`; anything else
 * (or a script of several statements) commits as one transaction, `{ kind: 'write', opId, dbRoot }`.
 */
export async function sqlRun(app, { topic = DEFAULT_SQL_TOPIC, sql, params = [], dryRun = false }) {
  if (isReadStatement(sql)) {
    try {
      return { kind: 'rows', ...(await sqlQuery(app, { topic, sql, params })) }
    } catch (e) {
      if (e?.code !== 'sql:not_read_only') throw e
    }
  }
  return { kind: 'write', ...(await sqlExec(app, { topic, sql, params, dryRun })) }
}

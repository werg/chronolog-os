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

export class SqlError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SqlError'
    this.code = code
  }
}

/**
 * Turn a reducer's rejection (`sql:constraint_unique: SQLITE_STEP_ERROR(1555): UNIQUE constraint
 * failed: t.id`, `reducer:crash: SQLITE_PREPARE_ERROR(1): no such table: x`) into a `SqlError`.
 */
export function sqlErrorFrom(reason, { readOnly = false } = {}) {
  const text = String(reason?.message ?? reason ?? 'unknown error')
  if (text.includes('UNKNOWN_TOPIC')) {
    return new SqlError('db:no_database', `${text.replace(/^.*UNKNOWN_TOPIC:?/u, '') || 'this'} is not a database in this log`)
  }
  // `<code>: [SQLITE_X_ERROR(n): ]<message>`; a guard's own code (`balance_changed`) may lack a namespace
  const m = /^(?:([a-z][a-z0-9_]*(?::[a-z0-9_]+)*):\s+)?(?:SQLITE_[A-Z_]+\((\d+)\):\s*)?([\s\S]*)$/u.exec(text)
  let code = m?.[1] ?? 'sql:error'
  const sqliteCode = m?.[2] === undefined ? null : Number(m[2])
  let message = (m?.[3] ?? text).trim()
  if (code === 'reducer:crash') code = 'sql:error'
  if (readOnly && sqliteCode === 23) {
    code = 'sql:not_read_only'
    message = 'not a read-only statement: writes go through exec'
  } else if (readOnly && sqliteCode === 21) {
    code = 'sql:one_statement'
    message = 'a query runs exactly one statement'
  }
  return new SqlError(code, message || code)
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

const READ_STATEMENT = /^\s*(?:(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)\s*)*(?:select|with|values|explain)\b/iu

/** Whether a statement reads (SELECT / WITH / VALUES / EXPLAIN); a `WITH ... INSERT` is found out by `sqlRun`. */
export function isReadStatement(sql) {
  return READ_STATEMENT.test(String(sql))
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

export const ROW_FORMATS = Object.freeze(['table', 'json', 'jsonl', 'csv', 'tsv', 'line'])

function cellText(v) {
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

function csvField(text, sep) {
  return text.includes(sep) || /["\n\r]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** Render a result for people (`table`, `line`) or programs (`json`, `jsonl`, `csv`, `tsv`). */
export function renderRows(columns, rows, format = 'table') {
  const objects = () => rows.map(r => Object.fromEntries(columns.map((c, i) => [c, r[i]])))
  switch (format) {
    case 'json':
      return `${JSON.stringify(objects(), null, 2)}\n`
    case 'jsonl':
      return objects().map(o => `${JSON.stringify(o)}\n`).join('')
    case 'csv':
    case 'tsv': {
      const sep = format === 'csv' ? ',' : '\t'
      return [columns, ...rows.map(r => r.map(cellText))].map(r => r.map(t => csvField(String(t), sep)).join(sep)).join('\n') + '\n'
    }
    case 'line': {
      const width = Math.max(0, ...columns.map(c => c.length))
      return rows.map(r => columns.map((c, i) => `${c.padStart(width)} = ${cellText(r[i])}\n`).join('')).join('\n')
    }
    case 'table': {
      const cells = rows.map(r => r.map(cellText))
      const widths = columns.map((c, i) => Math.max(c.length, ...cells.map(r => r[i].length)))
      const numeric = columns.map((_c, i) => rows.length > 0 && rows.every(r => r[i] === null || typeof r[i] === 'number'))
      const line = values => values.map((v, i) => (numeric[i] ? v.padStart(widths[i]) : v.padEnd(widths[i]))).join('  ').trimEnd()
      return [line(columns), widths.map(w => '-'.repeat(w)).join('  '), ...cells.map(line)].join('\n') + '\n'
    }
    default:
      throw new SqlError('sql:invalid', `unknown format ${format} (${ROW_FORMATS.join(', ')})`)
  }
}

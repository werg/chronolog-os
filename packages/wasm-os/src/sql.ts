// SPDX-License-Identifier: MIT
//! Host SQL helpers over a `chronolog/sql` topic (Merkle-paged SQLite, `chronolog-db`) bound next
//! to `vfs`: `sqlQuery` runs one read-only statement; `sqlExec` dry-runs a transaction (so a
//! failing statement never becomes a signed operation), then submits it and waits for its outcome.
//! Errors are `SqlError`s with a short `code` and SQLite's own message.

import { observeOperation, submitOperation, operationError } from './operation.ts'
import { afterTrial } from './trial.ts'
import { createBuiltinRuntime, sqliteProvider } from '@chronolog/peer-session/log-service'
import type { Session, TopicReader } from './shapes.ts'

export const DEFAULT_SQL_TOPIC = 'db'

export class SqlError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SqlError'
    this.code = code
  }
}

/**
 * Turn a reducer's rejection (`sql:constraint_unique: SQLITE_STEP_ERROR(1555): UNIQUE constraint
 * failed: t.id`, `reducer:crash: SQLITE_PREPARE_ERROR(1): no such table: x`) into a `SqlError`.
 */
export function sqlErrorFrom(reason: unknown, { readOnly = false } = {}) {
  const raw = (reason as { message?: unknown } | null | undefined)?.message ?? reason ?? 'unknown error'
  const text = typeof raw === 'string' ? raw
    : typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint' ? String(raw)
      : raw instanceof Error ? raw.message
        : JSON.stringify(raw) ?? 'unknown error'
  if (text.includes('UNKNOWN_TOPIC')) {
    return new SqlError('db:no_database', `${text.replace(/^.*UNKNOWN_TOPIC:?/u, '') || 'this'} is not a database in this log`)
  }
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

const READ_STATEMENT = /^\s*(?:(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)\s*)*(?:select|with|values|explain)\b/iu

/** Whether a statement reads (SELECT / WITH / VALUES / EXPLAIN). */
export function isReadStatement(sql: unknown) {
  return READ_STATEMENT.test(String(sql))
}

export const ROW_FORMATS = Object.freeze(['table', 'json', 'jsonl', 'csv', 'tsv', 'line'])

function cellText(v: unknown) {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' || typeof v === 'symbol') return String(v)
  return JSON.stringify(v) ?? ''
}

function csvField(text: string, sep: string) {
  return text.includes(sep) || /["\n\r]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** Render a result for people (`table`, `line`) or programs (`json`, `jsonl`, `csv`, `tsv`). */
export function renderRows(columns: readonly string[], rows: readonly (readonly unknown[])[], format = 'table') {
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
      const widths = columns.map((c, i) => Math.max(c.length, ...cells.map(r => r[i]?.length ?? 0)))
      const numeric = columns.map((_c, i) => rows.length > 0 && rows.every(r => r[i] === null || typeof r[i] === 'number'))
      const line = (values: readonly string[]) => values.map((v, i) => (numeric[i] ? v.padStart(widths[i] ?? 0) : v.padEnd(widths[i] ?? 0))).join('  ').trimEnd()
      return [line(columns), widths.map(w => '-'.repeat(w)).join('  '), ...cells.map(line)].join('\n') + '\n'
    }
    default:
      throw new SqlError('sql:invalid', `unknown format ${format} (${ROW_FORMATS.join(', ')})`)
  }
}

/** `db` and `db/<name>` are SQL databases. */
export function isSqlTopic(topic: unknown) {
  return typeof topic === 'string' && /^db(\/[A-Za-z0-9_.-]+)?$/u.test(topic)
}

let builtins: ReturnType<typeof createBuiltinRuntime> | null = null
/**
 * The process's heavy builtins (`chronolog:sqlite`): one runtime, so it loads and compiles once,
 * the first time a call needs it.
 */
export function osBuiltins() {
  builtins ??= createBuiltinRuntime({ providers: [sqliteProvider()] })
  return builtins
}

function requireSqlTopic(topic: unknown) {
  if (!isSqlTopic(topic)) throw new SqlError('db:no_database', `${topic} is not a database topic (db or db/<name>)`)
}

/** Run one read-only statement at the current state: `{ columns, rows }` with rows as arrays. */
export async function sqlQuery(app: TopicReader, { topic = DEFAULT_SQL_TOPIC, sql, params = [] }: { topic?: string, sql?: unknown, params?: unknown }) {
  requireSqlTopic(topic)
  if (typeof sql !== 'string' || sql.trim() === '') throw new SqlError('sql:invalid', 'sql must be a non-empty string')
  try {
    const res = (
      await app.query(topic, { query: 'sql', arguments: { sql, params: Array.isArray(params) ? params : [params] } }) as { columns?: string[], rows?: unknown[][] } | null | undefined)
    return { columns: res?.columns ?? [], rows: res?.rows ?? [] }
  } catch (e) {
    throw sqlErrorFrom(e, { readOnly: true })
  }
}

function normalizeStatements({ statements, sql, params }: { statements?: unknown, sql?: unknown, params?: unknown }) {
  const list = statements ?? (sql === undefined ? [] : [{ sql, params }])
  if (!Array.isArray(list) || list.length === 0) throw new SqlError('sql:invalid', 'nothing to execute: give sql or statements')
  return list.map( (s: unknown) => {
    const stmt = ((typeof s === 'string' ? { sql: s } : s) as { sql?: unknown, params?: unknown } | null | undefined)
    if (typeof stmt?.sql !== 'string' || stmt.sql.trim() === '') throw new SqlError('sql:invalid', 'every statement needs sql')
    return { sql: stmt.sql, params: Array.isArray(stmt.params) ? stmt.params : stmt.params === undefined ? [] : [stmt.params] }
  })
}

export interface SqlExecOptions {
  topic?: string
  statements?: unknown // each a string or `{ sql, params? }`
  sql?: unknown
  params?: unknown
  preconditions?: unknown
  postconditions?: unknown
  operationId?: string
  dryRun?: boolean
}
/**
 * Execute statements as one atomic, signed transaction. Optional `preconditions` /
 * `postconditions` are `{ sql, params, code }` checks that must return a truthy first column.
 * `dryRun` only simulates. Resolves to `{ opId, dbRoot }` (`opId` is null for a dry run).
 */
export async function sqlExec(app: Session, { topic = DEFAULT_SQL_TOPIC, statements, sql, params, preconditions, postconditions, operationId, dryRun = false }: SqlExecOptions) {
  requireSqlTopic(topic)
  const args: Record<string, unknown> = { statements: normalizeStatements({ statements, sql, params }) }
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
  if (dryRun) return { opId: null, dbRoot: (sim.states?.[topic] as { dbRoot?: string | null } | undefined)?.dbRoot ?? null }

  const id = operationId ?? sim.operationId
  const op = await submitOperation(app, { updates, operationId: id, ...afterTrial(sim) })
  const folded = async () => {
    const mat = await observeOperation(op)
    if (mat.outcome !== 'accepted') throw operationError(sqlErrorFrom(mat.rejectionCode ?? 'rejected'), id, 'materialized')
    return mat
  }
  await folded()
  await observeOperation(op, 'caughtUp', () => app.caughtUp())
  const mat = await folded()
  const state = await observeOperation(op, 'readback', () => app.query(topic, null))
  return { opId: mat.opId ?? op.id, dbRoot: (state as { dbRoot?: string | null } | null | undefined)?.dbRoot ?? null }
}

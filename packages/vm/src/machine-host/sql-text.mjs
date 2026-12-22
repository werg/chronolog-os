//! SQL as text, with no dependencies: what a database answer looks like to a person or a program
//! (`renderRows`), which statements only read (`isReadStatement`), and SQLite's errors as short codes
//! (`SqlError`, `sqlErrorFrom`). The host's SQL helpers (`packages/vm/src/db.mjs`) and a shared machine's
//! `/chronolog/db/*` files (`log-port.mjs`, inside the machine host) answer through it alike.

export class SqlError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'SqlError'
    this.code = code
  }
}

/**
 * Turn a reducer's rejection (`sql:constraint_unique: SQLITE_STEP_ERROR(1555): UNIQUE constraint
 * failed: t.id`, `reducer:crash: SQLITE_PREPARE_ERROR(1): no such table: x`) into a `SqlError`.
 * @param {unknown} reason an `Error` or its message
 */
export function sqlErrorFrom(reason, { readOnly = false } = {}) {
  const text = String(/** @type {{ message?: unknown } | null | undefined} */ (reason)?.message ?? reason ?? 'unknown error')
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

const READ_STATEMENT = /^\s*(?:(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)\s*)*(?:select|with|values|explain)\b/iu

/**
 * Whether a statement reads (SELECT / WITH / VALUES / EXPLAIN); a `WITH ... INSERT` is found out by `sqlRun`.
 * @param {unknown} sql
 */
export function isReadStatement(sql) {
  return READ_STATEMENT.test(String(sql))
}

export const ROW_FORMATS = Object.freeze(['table', 'json', 'jsonl', 'csv', 'tsv', 'line'])

/** @param {unknown} v a column value */
function cellText(v) {
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/**
 * @param {string} text
 * @param {string} sep
 */
function csvField(text, sep) {
  return text.includes(sep) || /["\n\r]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/**
 * Render a result for people (`table`, `line`) or programs (`json`, `jsonl`, `csv`, `tsv`).
 * @param {readonly string[]} columns
 * @param {readonly (readonly unknown[])[]} rows
 */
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
      const line = (/** @type {readonly string[]} */ values) => values.map((v, i) => (numeric[i] ? v.padStart(widths[i]) : v.padEnd(widths[i]))).join('  ').trimEnd()
      return [line(columns), widths.map(w => '-'.repeat(w)).join('  '), ...cells.map(line)].join('\n') + '\n'
    }
    default:
      throw new SqlError('sql:invalid', `unknown format ${format} (${ROW_FORMATS.join(', ')})`)
  }
}

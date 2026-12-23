//! A shared machine command's way to the log: the control files the guest's `chronolog` command
//! talks to (`/chronolog/log/query`, `/chronolog/db/{query,sql,exec}`), answered inside the
//! derivation. One open file is one conversation: the request is written, the answer read.
//!
//! - Reads ask the log as the command's own fact sees it (the vm reducer's view, `ctx.query`), and
//!   are recorded with what they answered (`reads`): the command's output holds wherever those
//!   queries answer the same, and only there. A replica checks that (`logReadsHold`) before it
//!   takes someone's attestation, so a write the command never read leaves it valid.
//! - Writes are staged (`staged`: topic -> commands) and applied with the command: the vm topic
//!   keeps them for its fact, whose `applyFrom` part on each topic applies them, all or none. A
//!   command writes only the topics it declares (`writes`), since each needs its part in the fact.
//!   A read of a topic after this command wrote it is refused: it would not see the write.
//! A command's output depends on nothing else: there are no other control files.

import { base64Decode, base64Encode, utf8Decode, utf8Encode } from './bytes.mjs'
import { isReadStatement, renderRows, ROW_FORMATS, SqlError, sqlErrorFrom } from './sql-text.mjs'
/** @import { Digest } from './drive.mjs' */
/** @import { StagedCommand } from '../../../wasm-os/src/shapes.mjs' */

/** The control files under `/chronolog` a command may open (`<dir>/<name>`). */
export const CONTROL_FILES = Object.freeze({
  log: ['query'],
  db: ['exec', 'query', 'sql'],
  source: ['blob', 'push', 'put-blob', 'query'],
})

/** @param {string} path */
export const isControlPath = path => {
  const m = /^\/chronolog\/([a-z]+)\/([a-z-]+)$/u.exec(path)
  return m !== null && /** @type {Record<string, readonly string[]>} */ (CONTROL_FILES)[m[1]]?.includes(m[2]) === true
}

/**
 * JSON with sorted keys: one text per value, wherever it was made.
 * @param {unknown} v
 * @returns {string}
 */
export function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null)
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  const map = /** @type {Record<string, unknown>} */ (v)
  return `{${Object.keys(map).sort().map(k => `${JSON.stringify(k)}:${canonical(map[k])}`).join(',')}}`
}

const SQL_TOPIC_RE = /^db(\/[A-Za-z0-9_.-]+)?$/u
const SOURCE_TOPIC_RE = /^source(\/[A-Za-z0-9_.-]+)?$/u
const HEX64_RE = /^[0-9a-f]{64}$/u
const reply = (/** @type {object} */ v) => utf8Encode(`${JSON.stringify(v)}\n`)
const refusal = (/** @type {string} */ code, /** @type {string} */ error) => reply({ ok: false, code, error })

/** @typedef {(topic: string, input: unknown) => unknown} LogQuery the log as the command's fact sees it */
/** @typedef {{ value: unknown, error?: undefined } | { value?: undefined, error: string }} Asked */
/** @typedef {{ topic: string, query: unknown, answer: string }} LogRead a query a run made, and the digest of what it answered */
/** @typedef {Record<string, StagedCommand[]>} TopicWrites topic -> the commands staged for it */
/** @typedef {{ get(hash: string): { bytes: Uint8Array, links: readonly string[] } | null, put(bytes: Uint8Array, links?: readonly string[]): string }} CasPort */

/**
 * A query's outcome as recorded and compared: its value, or the error it threw.
 * @param {LogQuery} query
 * @param {string} topic
 * @param {unknown} input
 * @returns {Asked}
 */
function asked(query, topic, input) {
  try {
    return { value: query(topic, input) ?? null }
  } catch (e) {
    return { error: String(/** @type {{ message?: unknown } | null | undefined} */ (e)?.message ?? e) }
  }
}

export class LogPort {
  /**
   * `query(topic, input)`: the log as the command's fact sees it (null: this run has no log).
   * `writes`: the topics the command declared it writes. `digest`: string -> hex.
   */
  constructor(/** @type {{ query?: LogQuery | null, writes?: readonly string[], digest: Digest, cas?: CasPort | null }} */ { query = null, writes = [], digest, cas = null }) {
    this.query = query
    this.writes = new Set(writes)
    this.digest = digest
    this.cas = cas
    /** @type {LogRead[]} */
    this.reads = []
    /** @type {Map<string, Asked>} */
    this.seen = new Map()
    /** @type {TopicWrites} */
    this.staged = {}
  }

  /**
   * @param {string} topic
   * @param {unknown} input
   * @returns {Asked}
   */
  #ask(topic, input) {
    if (this.query === null) return { error: 'LOG_UNAVAILABLE' }
    const key = canonical([topic, input])
    const cached = this.seen.get(key)
    if (cached !== undefined) return cached
    const out = asked(this.query, topic, input)
    this.seen.set(key, out)
    this.reads.push({ topic, query: input, answer: this.digest(canonical(out)) })
    return out
  }

  /**
   * The answer (bytes) to `request` (bytes) on the control file `path`.
   * @param {string} path
   * @param {Uint8Array} request
   */
  answer(path, request) {
    /** @type {unknown} */
    let parsed
    try {
      parsed = JSON.parse(utf8Decode(request) || 'null')
    } catch {
      return refusal('chronolog:bad_request', 'the request is not JSON')
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return refusal('chronolog:bad_request', 'the request is not a JSON object')
    const req = /** @type {Record<string, unknown>} */ (parsed)
    if (path === '/chronolog/log/query') {
      const topic = String(req.topic ?? 'vfs')
      if (this.staged[topic] !== undefined) return refusal('vm:read_after_write', `${topic} was written by this command: a read would not see the write`)
      const out = this.#ask(topic, req.query ?? null)
      if (out.error !== undefined) return refusal(out.error.includes('UNKNOWN_TOPIC') ? 'UNKNOWN_TOPIC' : 'QUERY_FAILED', out.error)
      return reply({ ok: true, value: out.value })
    }
    if (path.startsWith('/chronolog/source/')) return this.#source(path, req)
    return this.#sql(path, req)
  }

  /**
   * @param {string} path
   * @param {Record<string, unknown>} req
   */
  #source(path, req) {
    if (path === '/chronolog/source/query') {
      const topic = typeof req.topic === 'string' && req.topic !== '' ? req.topic : 'source'
      if (!SOURCE_TOPIC_RE.test(topic)) return refusal('source:invalid_topic', `${topic} is not a source topic`)
      if (this.staged[topic] !== undefined) return refusal('vm:read_after_write', `${topic} was written by this command: a read would not see the write`)
      const out = this.#ask(topic, req.query ?? null)
      if (out.error !== undefined) return refusal(out.error.includes('UNKNOWN_TOPIC') ? 'UNKNOWN_TOPIC' : 'QUERY_FAILED', out.error)
      return reply({ ok: true, value: out.value })
    }
    if (path === '/chronolog/source/blob') {
      if (this.cas === null) return refusal('source:cas_unavailable', 'CAS is not available in this run')
      const hash = typeof req.hash === 'string' ? req.hash : ''
      if (!HEX64_RE.test(hash)) return refusal('source:invalid_hash', 'hash must be 64 lowercase hex characters')
      const node = this.cas.get(hash)
      if (node === null) return refusal('source:blob_not_found', `blob ${hash} not found`)
      return reply({ ok: true, bytesB64: base64Encode(node.bytes), links: node.links })
    }
    if (path === '/chronolog/source/put-blob') {
      if (this.cas === null) return refusal('source:cas_unavailable', 'CAS is not available in this run')
      if (typeof req.bytesB64 !== 'string') return refusal('source:invalid_input', 'bytesB64 must be a base64 string')
      const links = /** @type {unknown[]} */ (Array.isArray(req.links) ? req.links : [])
      if (!links.every(/** @returns {h is string} */ h => typeof h === 'string' && HEX64_RE.test(h))) return refusal('source:invalid_links', 'links must be 64-hex hashes')
      const bytes = base64Decode(req.bytesB64)
      const hash = this.cas.put(bytes, links)
      return reply({ ok: true, hash, bytes: bytes.byteLength })
    }
    if (path === '/chronolog/source/push') {
      const topic = typeof req.topic === 'string' && req.topic !== '' ? req.topic : 'source'
      if (!SOURCE_TOPIC_RE.test(topic)) return refusal('source:invalid_topic', `${topic} is not a source topic`)
      if (!this.writes.has(topic)) {
        return refusal('vm:undeclared_write', `this command does not write ${topic}: declare it (runOnMachine writes: ['${topic}'])`)
      }
      const action = req.action === 'deleteRef' ? 'deleteRef' : 'push'
      const args = { ...req }
      delete args.topic
      delete args.action
      ;(this.staged[topic] ??= []).push({ command: action, arguments: args })
      return reply({ ok: true, staged: true })
    }
    return refusal('chronolog:bad_request', `unknown source control file ${path}`)
  }

  /**
   * @param {string} path
   * @param {Record<string, unknown>} req
   */
  #sql(path, req) {
    const text = path === '/chronolog/db/sql' && typeof req.format === 'string'
    const fail = (/** @type {string} */ code, /** @type {string} */ error) => (text ? utf8Encode(`error ${code}\n${error}\n`) : refusal(code, error))
    if (text && !ROW_FORMATS.includes(/** @type {string} a string when `text` */ (req.format))) return fail('sql:invalid', `unknown format ${req.format} (${ROW_FORMATS.join(', ')})`)
    const topic = req.db === undefined || req.db === null ? 'db' : `db/${req.db}`
    if (!SQL_TOPIC_RE.test(topic)) return fail('db:no_database', `${req.db} is not a database name`)
    try {
      const read = path === '/chronolog/db/query' || (path === '/chronolog/db/sql' && req.statements === undefined && isReadStatement(req.sql))
      if (read) {
        try {
          const res = this.#select(topic, req.sql, req.params)
          if (!text) return reply({ ok: true, ...(path === '/chronolog/db/sql' ? { kind: 'rows' } : {}), ...res })
          return utf8Encode(`ok rows=${res.rows.length}\n${renderRows(res.columns, res.rows, /** @type {string} */ (req.format))}`)
        } catch (e) {
          // `WITH ... INSERT` reads as a read until SQLite says otherwise
          if (!(/** @type {{ code?: unknown } | null | undefined} */ (e)?.code === 'sql:not_read_only' && path === '/chronolog/db/sql')) throw e
        }
      }
      if (path === '/chronolog/db/query') return null
      if (req.dryRun === true) return fail('sql:dry_run_unavailable', 'a shared machine\'s command cannot dry-run a write: it commits with the command, or not at all')
      this.#stage(topic, statementsOf(req), req)
      return text ? utf8Encode('ok op=staged dbRoot=\n') : reply({ ok: true, kind: 'write', opId: null, staged: true })
    } catch (e) {
      const failed = /** @type {SqlError | null | undefined} */ (e)
      if (failed?.name === 'SqlError') return fail(failed.code, failed.message)
      throw e
    }
  }

  /**
   * @param {string} topic
   * @param {unknown} sql
   * @param {unknown} params
   */
  #select(topic, sql, params) {
    if (typeof sql !== 'string' || sql.trim() === '') throw new SqlError('sql:invalid', 'sql must be a non-empty string')
    if (this.staged[topic] !== undefined) throw new SqlError('vm:read_after_write', `${topic} was written by this command: a read would not see the write`)
    const out = this.#ask(topic, { query: 'sql', arguments: { sql, params: Array.isArray(params) ? params : params === undefined ? [] : [params] } })
    if (out.error !== undefined) throw sqlErrorFrom(out.error, { readOnly: true })
    const value = /** @type {{ columns?: string[], rows?: unknown[][] } | null | undefined} a `chronolog/sql` answer */ (out.value)
    return { columns: value?.columns ?? [], rows: value?.rows ?? [] }
  }

  /**
   * @param {string} topic
   * @param {ReturnType<typeof statementsOf>} statements
   * @param {{ preconditions?: unknown, postconditions?: unknown }} req
   */
  #stage(topic, statements, req) {
    if (!this.writes.has(topic)) {
      throw new SqlError('vm:undeclared_write', `this command does not write ${topic}: declare it (runOnMachine writes: ['${topic}'], or chronolog vm NAME --write ${topic} ...)`)
    }
    /** @type {Record<string, unknown>} */
    const args = { statements }
    if (req.preconditions !== undefined) args.preconditions = req.preconditions
    if (req.postconditions !== undefined) args.postconditions = req.postconditions
    ;(this.staged[topic] ??= []).push({ command: 'exec', arguments: args })
  }
}

function statementsOf(/** @type {Record<string, unknown>} */ { statements, sql, params }) {
  const list = statements ?? (sql === undefined ? [] : [{ sql, params }])
  if (!Array.isArray(list) || list.length === 0) throw new SqlError('sql:invalid', 'nothing to execute: give sql or statements')
  return list.map(/** @param {unknown} s */ s => {
    const stmt = /** @type {{ sql?: unknown, params?: unknown } | null | undefined} */ (typeof s === 'string' ? { sql: s } : s)
    if (typeof stmt?.sql !== 'string' || stmt.sql.trim() === '') throw new SqlError('sql:invalid', 'every statement needs sql')
    return { sql: stmt.sql, params: Array.isArray(stmt.params) ? stmt.params : stmt.params === undefined ? [] : [stmt.params] }
  })
}

/**
 * Whether every query a run recorded (`LogPort.reads`) answers the same through `query`.
 * @param {LogQuery} query
 * @param {unknown} reads a claim's `LogRead[]`, as signed
 * @param {Digest} digest
 */
export function logReadsHold(query, reads, digest) {
  if (reads === undefined) return true
  if (!Array.isArray(reads)) return false
  for (const r of reads) {
    if (!r || typeof r.topic !== 'string' || typeof r.answer !== 'string') return false
    if (digest(canonical(asked(query, r.topic, r.query ?? null))) !== r.answer) return false
  }
  return true
}

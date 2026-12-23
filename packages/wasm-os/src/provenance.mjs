// SPDX-License-Identifier: MIT
//! Where a file came from: the command that last wrote a drive path, who signed it and when, and
//! the earlier runs that wrote it. Portable (no imports): give it a `query(topic, input)` that asks
//! a topic's program, as `app.query` or a page session's `query` does.
//!
//! Lazy by design: it reads one drive entry (`stat`) and one OS result, and the file's history only
//! when asked. Nothing is fetched or run for a file nobody clicks.
//!
//!   const where = await pathProvenance(query, '/shared/notes.txt', { os: 'os/desktop' })
//!   // { path, version, opId, author, atMs, command: { cmd, cwd }, user, principal, exitCode, ... }
//!   const versions = await fileHistory(query, '/shared/notes.txt', { os: 'os/desktop' })
//!
//! A drive entry names the fact that last changed it (`opId`, `updatedBy`, `updatedAtMs`). The OS
//! topic keeps its last `RESULTS_KEPT` runs with their fact id and the paths each wrote (`wrote`),
//! so a write made by a recent command resolves to that command. A write that did not come from a
//! command (the Files app, a GUI save), or whose run is older than the kept results, resolves to
//! its author and time with `command: null` and says why (`source`).

/**
 * Asks a topic's program, as `app.query` or a page session's `query` does.
 * @typedef {(topic: string, input: Record<string, unknown>) => Promise<unknown>} TopicQuery
 */
/**
 * A kept OS run as the OS topic's `result` and `wrote` queries return it.
 * @typedef {object} KeptRunRow
 * @property {string} [opId]
 * @property {string} [factId]
 * @property {string} [operationId]
 * @property {{ cmd?: string, argv?: string[], cwd?: string }} [command]
 * @property {string} [user]
 * @property {string} [principal]
 * @property {number} [timeMs]
 * @property {{ exitCode?: number, reads?: Record<string, string | null>, readsOver?: number | true }} [result]
 * @property {unknown} [sudo]
 */

/**
 * Drive paths as the OS mounts them: `/mnt/shared/a.txt` is the drive's `/shared/a.txt`.
 * @param {unknown} path
 */
export function drivePath(path, { mount = '/mnt' } = {}) {
  if (typeof path !== 'string' || !path.startsWith('/')) return null
  /** @type {string[]} */
  const parts = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') { if (parts.length === 0) return null; parts.pop(); continue }
    parts.push(part)
  }
  const clean = '/' + parts.join('/')
  if (mount && (clean === mount || clean.startsWith(mount + '/'))) return clean.slice(mount.length) || '/'
  return clean
}

const commandText = (/** @type {KeptRunRow['command']} */ command) => command?.cmd ?? (Array.isArray(command?.argv) ? command.argv.join(' ') : null)

/**
 * One kept OS run as provenance: what ran, as whom, when, and how it ended.
 * @param {unknown} kept a `KeptRunRow`
 */
export function runProvenance(kept) {
  if (!kept || typeof kept !== 'object') return null
  const row = /** @type {KeptRunRow} */ (kept) // each field is checked below
  return {
    opId: typeof row.opId === 'string' ? row.opId : null,
    // The fact that ran it: what history, a moment link (`#/?t=`) and its evidence name
    factId: typeof row.factId === 'string' ? row.factId : null,
    operationId: typeof row.operationId === 'string' ? row.operationId : null,
    command: commandText(row.command),
    cwd: typeof row.command?.cwd === 'string' ? row.command.cwd : null,
    user: typeof row.user === 'string' ? row.user : null,
    principal: typeof row.principal === 'string' ? row.principal : null,
    atMs: Number.isSafeInteger(row.timeMs) ? /** @type {number} */ (row.timeMs) : null,
    exitCode: Number.isInteger(row.result?.exitCode) ? /** @type {number} */ (row.result?.exitCode) : null,
    // What the run read (`/mnt/…` path: what it found by content, null where nothing was), or how
    // many paths when it read more than the OS keeps (true: too many to count); null from a run
    // that kept neither
    reads: row.result?.reads && typeof row.result.reads === 'object' ? row.result.reads : null,
    readsOver: row.result?.readsOver === true || Number.isSafeInteger(row.result?.readsOver) ? /** @type {number | true} */ (row.result?.readsOver) : null,
    ...(row.sudo !== undefined ? { sudo: row.sudo } : {}),
  }
}

/**
 * Which command made `path` as it is now: its drive entry and, when the fact that last changed it
 * is a kept OS run, that run. Null when the path does not exist.
 * @param {TopicQuery} query
 * @param {string} path
 */
export async function pathProvenance(query, path, { os = 'os/desktop', drive = 'vfs', mount = '/mnt' } = {}) {
  const at = drivePath(path, { mount })
  if (at === null) return null
  const stat = await query(drive, { query: 'stat', arguments: { path: at } })
  if (!stat || typeof stat !== 'object') return null
  const entry = /** @type {{ opId?: unknown, kind?: string, version?: number, size?: number, updatedBy?: unknown, updatedAtMs?: number, createdBy?: unknown }} */ (stat)
  const opId = typeof entry.opId === 'string' ? entry.opId : null
  const row = opId === null ? null : await query(os, { query: 'result', opId })
  const run = runProvenance(row)
  return {
    path: at,
    kind: entry.kind ?? null,
    version: Number.isSafeInteger(entry.version) ? /** @type {number} */ (entry.version) : null,
    size: Number.isSafeInteger(entry.size) ? /** @type {number} */ (entry.size) : null,
    opId,
    author: typeof entry.updatedBy === 'string' ? entry.updatedBy : null,
    atMs: Number.isSafeInteger(entry.updatedAtMs) ? /** @type {number} */ (entry.updatedAtMs) : null,
    createdBy: typeof entry.createdBy === 'string' ? entry.createdBy : null,
    // `command`: the run made this version; `direct`: a write that names the path itself (the
    // Files app, a GUI save) or a run no longer kept; `unknown`: the entry names no fact.
    source: run !== null ? 'command' : opId !== null ? 'direct' : 'unknown',
    // The fact of the run that made this version; null for a direct write (its entry names only
    // the write's `opId`)
    factId: run?.factId ?? null,
    command: run?.command ?? null,
    cwd: run?.cwd ?? null,
    user: run?.user ?? null,
    principal: run?.principal ?? null,
    exitCode: run?.exitCode ?? null,
    operationId: run?.operationId ?? null,
    // What that command read (`runProvenance`), so Where from? can list it without another lookup
    reads: run?.reads ?? null,
    readsOver: run?.readsOver ?? null,
  }
}

/**
 * The kept runs that wrote `path` (created, changed, moved or removed it), newest first, each as
 * `runProvenance`. Reaches back as far as the OS keeps results; a page reads older writes from the
 * log's history.
 * @param {TopicQuery} query
 * @param {string} path
 */
export async function fileHistory(query, path, { os = 'os/desktop', mount = '/mnt' } = {}) {
  const at = drivePath(path, { mount })
  if (at === null) return []
  const rows = await query(os, { query: 'wrote', path: at })
  return (Array.isArray(rows) ? rows : []).map(runProvenance).filter(Boolean)
}

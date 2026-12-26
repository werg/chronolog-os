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

/** Asks a topic's program, as `app.query` or a page session's `query` does. */
export type TopicQuery = (topic: string, input: Record<string, unknown>) => Promise<unknown>
/** Deterministic execution verification commitment attached to a kept OS run. */
export interface ProvenanceVerification {
  format: 'chronolog-run-verification/v1'
  readsDigest: string
  wroteDigest: string
  writesTopics: readonly string[]
  resultDigest: string
  provable: boolean
}
/** A kept OS run as the OS topic's `result` and `wrote` queries return it. */
export interface KeptRunRow {
  opId?: string
  factId?: string
  operationId?: string
  command?: { cmd?: string, argv?: string[], cwd?: string }
  user?: string
  principal?: string
  timeMs?: number
  result?: { exitCode?: number, reads?: Record<string, string | null>, readsOver?: number | true, verification?: ProvenanceVerification | null }
  sudo?: unknown
}

/** Drive paths as the OS mounts them: `/mnt/shared/a.txt` is the drive's `/shared/a.txt`. */
export function drivePath(path: unknown, { mount = '/mnt' } = {}) {
  if (typeof path !== 'string' || !path.startsWith('/')) return null
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') { if (parts.length === 0) return null; parts.pop(); continue }
    parts.push(part)
  }
  const clean = '/' + parts.join('/')
  if (mount && (clean === mount || clean.startsWith(mount + '/'))) return clean.slice(mount.length) || '/'
  return clean
}

const commandText = (command: KeptRunRow['command']) => command?.cmd ?? (Array.isArray(command?.argv) ? command.argv.join(' ') : null)

const HEX_64 = /^[0-9a-f]{64}$/u

function runVerification(raw: unknown): ProvenanceVerification | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const v = raw as Partial<ProvenanceVerification>
  if (v.format !== 'chronolog-run-verification/v1') return null
  if (
    typeof v.readsDigest !== 'string' || !HEX_64.test(v.readsDigest) ||
    typeof v.wroteDigest !== 'string' || !HEX_64.test(v.wroteDigest) ||
    typeof v.resultDigest !== 'string' || !HEX_64.test(v.resultDigest)
  ) return null
  if (typeof v.provable !== 'boolean') return null
  if (!Array.isArray(v.writesTopics) || !v.writesTopics.every(t => typeof t === 'string' && t.length > 0)) return null
  return {
    format: v.format,
    readsDigest: v.readsDigest,
    wroteDigest: v.wroteDigest,
    writesTopics: [...v.writesTopics],
    resultDigest: v.resultDigest,
    provable: v.provable,
  }
}

/** One kept OS run as provenance: what ran, as whom, when, and how it ended. */
export function runProvenance(kept: unknown) {
  if (!kept || typeof kept !== 'object') return null
  const row = (kept as KeptRunRow) // each field is checked below
  return {
    opId: typeof row.opId === 'string' ? row.opId : null,
    // The fact that ran it: what history, a moment link (`#/?t=`) and its evidence name
    factId: typeof row.factId === 'string' ? row.factId : null,
    operationId: typeof row.operationId === 'string' ? row.operationId : null,
    command: commandText(row.command),
    cwd: typeof row.command?.cwd === 'string' ? row.command.cwd : null,
    user: typeof row.user === 'string' ? row.user : null,
    principal: typeof row.principal === 'string' ? row.principal : null,
    atMs: Number.isSafeInteger(row.timeMs) ? (row.timeMs as number) : null,
    exitCode: Number.isInteger(row.result?.exitCode) ? (row.result?.exitCode as number) : null,
    // What the run read (`/mnt/…` path: what it found by content, null where nothing was), or how
    // many paths when it read more than the OS keeps (true: too many to count); null from a run
    // that kept neither
    reads: row.result?.reads && typeof row.result.reads === 'object' ? row.result.reads : null,
    readsOver: row.result?.readsOver === true || Number.isSafeInteger(row.result?.readsOver) ? (row.result?.readsOver as number | true) : null,
    verification: runVerification(row.result?.verification),
    ...(row.sudo !== undefined ? { sudo: row.sudo } : {}),
  }
}

/**
 * Which command made `path` as it is now: its drive entry and, when the fact that last changed it
 * is a kept OS run, that run. Null when the path does not exist.
 */
export async function pathProvenance(query: TopicQuery, path: string, { os = 'os/desktop', drive = 'vfs', mount = '/mnt' } = {}) {
  const at = drivePath(path, { mount })
  if (at === null) return null
  const stat = await query(drive, { query: 'stat', arguments: { path: at } })
  if (!stat || typeof stat !== 'object') return null
  const entry = (stat as { opId?: unknown, kind?: string, version?: number, size?: number, updatedBy?: unknown, updatedAtMs?: number, createdBy?: unknown })
  const opId = typeof entry.opId === 'string' ? entry.opId : null
  const row = opId === null ? null : await query(os, { query: 'result', opId })
  const run = runProvenance(row)
  return {
    path: at,
    kind: entry.kind ?? null,
    version: Number.isSafeInteger(entry.version) ? (entry.version as number) : null,
    size: Number.isSafeInteger(entry.size) ? (entry.size as number) : null,
    opId,
    author: typeof entry.updatedBy === 'string' ? entry.updatedBy : null,
    atMs: Number.isSafeInteger(entry.updatedAtMs) ? (entry.updatedAtMs as number) : null,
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
    verification: run?.verification ?? null,
  }
}

/**
 * The kept runs that wrote `path` (created, changed, moved or removed it), newest first, each as
 * `runProvenance`. Reaches back as far as the OS keeps results; a page reads older writes from the
 * log's history.
 */
export async function fileHistory(query: TopicQuery, path: string, { os = 'os/desktop', mount = '/mnt' } = {}) {
  const at = drivePath(path, { mount })
  if (at === null) return []
  const rows = await query(os, { query: 'wrote', path: at })
  return (Array.isArray(rows) ? rows : []).map(runProvenance).filter(Boolean)
}

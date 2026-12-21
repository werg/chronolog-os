// SPDX-License-Identifier: MIT
//! The machine's timeline: every moment the computer changed, the computer as it was at one of
//! them, a file or folder brought back from it, a fork from it, and the difference between two
//! computers. Portable: it reads through any session with `history`, `query` and `submit`.
//!
//! A moment is a command of the page log that touched the machine (`MACHINE_TOPICS`), as
//! `app.history()` lists it. Showing the machine at a moment never runs it again: the past is a
//! read view the session builds from its checkpoints (`app.readViewAt`, Chronolog U-TT). A session
//! without one says so (`TIME_TRAVEL_UNAVAILABLE`) instead of guessing.

import { observeOperation, submitOperation, queryOptionalTopic } from './operation.mjs'
import { readDriveFile } from './drive-read.mjs'
import { bytesToBase64 } from './base64.mjs'

/** The topics whose commands are moments of the machine: drive, processes, windows, shell, database. */
export const MACHINE_TOPICS = Object.freeze(['vfs', 'procs', 'wm', 'os/desktop', 'os/journals', 'db'])

const timeTravelError = (code, message) => Object.assign(new Error(message), { code })

const clip = (text, max = 60) => (text.length <= max ? text : text.slice(0, max - 1) + '…')
const argsOf = part => (part?.input && typeof part.input === 'object' && part.input.arguments && typeof part.input.arguments === 'object'
  ? part.input.arguments : part?.input && typeof part.input === 'object' ? part.input : {})
const commandOf = part => part?.command ?? part?.input?.command ?? ''

/**
 * What one command did, in plain words, from its parts alone: `{ label, kind, paths }`. `kind` is
 * `shell`, `files`, `input`, `window` or `other`; `paths` are the drive paths it names (for a
 * search, and for Restore to offer). A shell command's label is the command line it ran.
 */
export function describeMoment(command) {
  const parts = Array.isArray(command?.parts) ? command.parts.filter(p => p && typeof p.topic === 'string') : []
  const paths = []
  let label = null
  let kind = 'other'
  for (const part of parts) {
    const name = commandOf(part)
    const args = argsOf(part)
    if (part.topic.startsWith('os/') && part.topic !== 'os/journals' && name === 'run') {
      const run = args.command ?? part.input?.command ?? {}
      const line = typeof run?.cmd === 'string' ? run.cmd : Array.isArray(run?.argv) ? run.argv.join(' ') : ''
      if (line) { label ??= 'Ran ' + clip(line.trim()); kind = 'shell' }
      continue
    }
    if (part.topic === 'vfs') {
      const path = typeof args.path === 'string' ? args.path : null
      if (path) paths.push(path)
      const verb = { writeFile: 'Wrote', writeRange: 'Wrote', append: 'Appended to', truncate: 'Truncated', mkdir: 'Made folder',
        delete: 'Deleted', move: 'Moved', symlink: 'Linked', chmod: 'Changed mode of', resolveConflict: 'Resolved' }[name]
      if (verb && path) {
        if (name === 'move' && typeof args.to === 'string') paths.push(args.to)
        if (kind !== 'shell') { label = label && kind === 'files' ? label : verb + ' ' + clip(path); kind = 'files' }
      }
      continue
    }
    if (part.topic === 'procs') {
      const pid = typeof args.pid === 'string' ? args.pid : null
      if (kind === 'other' && pid) {
        label = ({ deliver: 'Input to ', spawn: 'Started ', signal: 'Signalled ', fork: 'Forked ', resize: 'Resized ', step: 'Ran ' }[name] ?? 'Changed ') + clip(pid, 32)
        kind = 'input'
      }
      continue
    }
    if (part.topic === 'wm' && kind === 'other') {
      const summary = args.point?.action?.summary ?? args.point?.label
      label = name === 'openWindow' ? 'Opened ' + clip(String(args.title ?? args.appName ?? 'a window'))
        : name === 'closeWindow' ? 'Closed a window'
          : name === 'saveGui' && typeof summary === 'string' ? clip(summary)
            : 'Changed windows'
      kind = 'window'
    }
  }
  if (parts.length > 1 && kind === 'files') {
    const files = parts.filter(p => p.topic === 'vfs').length
    if (files > 1) label = 'Changed ' + files + ' files'
  }
  return { label: label ?? (parts.length ? 'Changed ' + parts[0].topic : 'A change'), kind, paths: [...new Set(paths)] }
}

/**
 * One page of the machine's moments, oldest first, through `app.history` (sync in a Node session,
 * async over a page's port): `{ moments, next, more }`. A moment is `{ id, atMs, author, final,
 * label, kind, paths, accepted }`; `id` is the command's fact id, which `openPast` and a link take.
 * Refused and withdrawn commands changed nothing and are left out.
 */
export async function machineMoments(app, /** @type {{ topics?: any, cursor?: any, limit?: number }} */ { topics = MACHINE_TOPICS, cursor, limit = 200 } = {}) {
  const page = await app.history({ topics: [...topics], ...(cursor ? { cursor } : {}), limit })
  const moments = []
  for (const command of page?.commands ?? []) {
    if (command.withdrawn) continue
    const parts = (command.parts ?? []).filter(p => topics.includes(p.topic))
    if (!parts.length || parts.some(p => p.outcome && p.outcome !== 'accepted')) continue
    const { label, kind, paths } = describeMoment({ parts })
    moments.push(Object.freeze({
      id: command.factId,
      atMs: Number.isFinite(command.authorTimeMs) ? command.authorTimeMs : null,
      author: command.authorHex ?? null,
      account: command.credentialAccount ?? null,
      final: command.final === true,
      label, kind, paths: Object.freeze(paths),
    }))
  }
  return { moments, next: page?.next ?? null, more: page?.more === true }
}

/**
 * What `openPast` answers: a read-only machine (`query`, `readFile`) and what it could not show.
 * @typedef {object} PastView
 * @property {(topic: string, input?: any) => Promise<any>} query
 * @property {Readonly<{ factId: any, atMs: any, final: boolean, pending: readonly Readonly<{ domain: any, factId: any, reason: any }>[], withheld: readonly Readonly<{ domain: any, access: any }>[] }>} at
 * @property {Readonly<{ reused: number, folded: number }>} cost
 * @property {string} drive
 * @property {string} procTopic
 * @property {string} wmTopic
 * @property {(path: string) => Promise<any>} readFile
 * @property {() => any} release
 */

/**
 * A query target (anything with `query(topic, input)`), read only: it has no `submit`.
 * @param {PastView['query']} query
 * @param {Omit<PastView, 'query'>} extra
 * @returns {PastView}
 */
const readOnly = (query, extra) => Object.freeze({ query, ...extra })

/**
 * The machine as it was right after moment `target` (`{ factId }` or `{ atMs }`), read only.
 * Needs the session's `readViewAt` (Chronolog U-TT): it reads the state from a checkpoint and never
 * runs a step again. Throws `TIME_TRAVEL_UNAVAILABLE` on a session without it, and passes on the
 * session's `TIME_TRAVEL_*` refusals (unknown moment, before the history this device can reach,
 * no access). `release()` lets the session drop what it pinned.
 * @returns {Promise<PastView>}
 */
export async function openPast(app, target, { drive = 'vfs', procTopic = 'procs', wmTopic = 'wm' } = {}) {
  if (!target || (typeof target.factId !== 'string' && !Number.isFinite(target.atMs))) {
    throw timeTravelError('TIME_TRAVEL_UNKNOWN_FACT', 'Name a moment by its fact id or time.')
  }
  if (typeof app?.readViewAt !== 'function') {
    throw timeTravelError('TIME_TRAVEL_UNAVAILABLE', 'This version of Chronolog cannot read the machine at an earlier moment.')
  }
  const view = await app.readViewAt(target)
  let released = false
  const query = (topic, input) => {
    if (released) return Promise.reject(timeTravelError('TIME_TRAVEL_RELEASED', 'This view of the past was closed.'))
    return Promise.resolve(view.query(topic, input))
  }
  return readOnly(query, {
    // What the view shows honestly: whether the moment is final, the steps it could not answer
    // without running them (their domain shows the state before them), the private domains it
    // leaves out (`access`: 'then' or 'now'), and what reading it cost
    at: Object.freeze({
      factId: view.at?.factId ?? target.factId ?? null,
      atMs: view.at?.authorTimeMs ?? target.atMs ?? null,
      final: view.at?.final === true,
      pending: Object.freeze((Array.isArray(view.at?.pending) ? view.at.pending : []).map(p => Object.freeze({ domain: p.domain, factId: p.factId, reason: p.reason }))),
      withheld: Object.freeze((Array.isArray(view.at?.withheld) ? view.at.withheld : []).map(w => Object.freeze({ domain: w.domain, access: w.access }))),
    }),
    cost: Object.freeze({ reused: view.cost?.reused ?? 0, folded: view.cost?.folded ?? 0 }),
    drive, procTopic, wmTopic,
    /** The whole file at `path` as bytes, or null when there was none. */
    readFile: path => readDriveFile(app, query, drive, path),
    release() {
      if (released) return
      released = true
      return view.release?.()
    },
  })
}

/** Every entry of `drive` on `target`, by path, with its stat (one `tree` query). */
async function driveEntries(target, drive) {
  const tree = await target.query(drive, { query: 'tree', arguments: {} })
  const out = new Map()
  for (const entry of Array.isArray(tree?.entries) ? tree.entries : []) {
    if (typeof entry?.path === 'string' && entry.path !== '/') out.set(entry.path, entry)
  }
  return out
}

const beneath = (path, root) => path === root || path.startsWith(root === '/' ? '/' : root + '/')
// What an entry holds: its pages, its blob, or its link target (a `tree` entry or fork.mjs's summary of one)
const contentOf = e => e.contentRef ?? e.pageRoot ?? e.ref ?? e.target ?? null
const sameFile = (a, b) => (a.kind ?? 'file') === (b.kind ?? 'file') && (a.kind === 'dir' || ((a.size ?? 0) === (b.size ?? 0) && contentOf(a) === contentOf(b)))

/**
 * What restoring `root` from `past` into `present` does (both `Map<path, stat>`): `create` are
 * entries missing now, `same` are unchanged, `conflicts` are paths that hold something else now.
 * Parents come before children. Nothing outside `root` is touched.
 */
export function planRestore(past, present, root) {
  const create = []
  const conflicts = []
  const same = []
  const paths = [...past.keys()].filter(path => beneath(path, root)).sort()
  for (const path of paths) {
    const was = past.get(path)
    const now = present.get(path)
    if (!now) create.push(path)
    else if (sameFile(was, now)) same.push(path)
    else conflicts.push(path)
  }
  return { create, conflicts, same, found: paths.length > 0 }
}

/** The path a kept-both copy takes: `name (restored <label>)` beside the original, before any extension. */
export function restoredName(path, label) {
  const slash = path.lastIndexOf('/')
  const dir = path.slice(0, slash + 1)
  const name = path.slice(slash + 1)
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  return dir + stem + ' (restored ' + label + ')' + ext
}

const command = (topic, name, args) => ({ topic, command: name, input: { command: name, arguments: args } })

/**
 * @typedef {object} RestoreFromPastOptions
 * @property {string} [drive]
 * @property {any} [domain]
 * @property {string} [onConflict]
 * @property {string} [label]
 * @property {any} [operationId]
 * @property {any} [maxBytes]
 * @property {any} [byReference]
 */
/**
 * Bring `root` back from `past` (a target from `openPast`, or any read-only machine) into the
 * present `app`, as one operation with a stable `operationId`, so a retry never restores twice.
 * Each write is guarded by what this device saw now: a path missing now must still be missing
 * (`expectedVersion: 0`), a path being replaced must still be at the version seen. Paths that hold
 * something else now are refused (`RESTORE_CONFLICT`, `error.paths`) unless `onConflict` is
 * `replace` (write over them) or `keep-both` (write beside them as `restoredName(path, label)`).
 * Resolves to `{ operationId, created, replaced, kept, same, operation }`; nothing to restore
 * resolves with no operation.
 *
 * From a view of the past (`openPast`; `byReference`), a file is written by reference: the
 * present takes the pages the past `stat` names (`writeFile { path, pageRoot }`) and no byte is
 * sent again. Its bytes go instead when the stat names no pages, when this Chronolog's drive
 * cannot copy by reference (it would write an empty file: `supportsPageRoot` asks without
 * writing), or when the write is refused with `vfs:page_size_mismatch` (then sent again with the
 * bytes, under `operationId + '.bytes'`). `result.form` says which was sent: 'pages' or 'bytes'.
 */
export async function restoreFromPast(app, past, root, /** @type {RestoreFromPastOptions} */ {
  drive = 'vfs', domain, onConflict = 'refuse', label = 'earlier', operationId, maxBytes = 4 * 1024 * 1024,
  byReference = Boolean(past?.at),
} = {}) {
  if (typeof root !== 'string' || !root.startsWith('/') || root === '/') throw timeTravelError('RESTORE_INVALID_PATH', 'Choose a file or folder to restore.')
  if (!['refuse', 'replace', 'keep-both'].includes(onConflict)) throw new TypeError('onConflict is refuse, replace or keep-both')
  const [was, now] = await Promise.all([driveEntries(past, drive), driveEntries(app, drive)])
  const plan = planRestore(was, now, root)
  if (!plan.found) throw timeTravelError('RESTORE_NOT_FOUND', root + ' did not exist at that moment.')
  if (plan.conflicts.length && onConflict === 'refuse') {
    throw Object.assign(timeTravelError('RESTORE_CONFLICT', plan.conflicts.length + ' path(s) changed since then.'), { paths: plan.conflicts })
  }
  const renamed = new Map()
  if (onConflict === 'keep-both') {
    // A kept-both copy of a folder renames the folder: everything beneath it follows
    for (const path of plan.conflicts) {
      if ([...renamed.keys()].some(parent => beneath(path, parent))) continue
      renamed.set(path, restoredName(path, label))
    }
  }
  const destination = path => {
    for (const [from, to] of renamed) if (beneath(path, from)) return to + path.slice(from.length)
    return path
  }
  const created = []
  const replaced = []
  const kept = []
  // Each write in order: a folder or link as it is, a file as its pages or its bytes (`build`)
  const steps = []
  const writes = [...plan.create, ...plan.conflicts].sort()
  for (const path of writes) {
    const entry = was.get(path)
    const to = destination(path)
    const current = to === path ? now.get(path) : now.get(to)
    if (to !== path && current) throw Object.assign(timeTravelError('RESTORE_CONFLICT', to + ' exists too.'), { paths: [to] })
    const guard = current ? { expectedVersion: current.version, onConflict: 'reject' } : { expectedVersion: 0, onConflict: 'reject' }
    if (entry.kind === 'dir') {
      // A file standing where the folder was is never deleted by a restore: keep both instead
      if (current) throw Object.assign(timeTravelError('RESTORE_CONFLICT', to + ' is a file now.'), { paths: [to] })
      steps.push({ update: command(drive, 'mkdir', { path: to, parents: true }) })
    } else if (entry.kind === 'symlink') {
      if (current?.kind === 'dir') throw Object.assign(timeTravelError('RESTORE_CONFLICT', to + ' is a folder now.'), { paths: [to] })
      steps.push({ update: command(drive, 'symlink', { path: to, target: entry.target }) })
    } else {
      if (current?.kind === 'dir') throw Object.assign(timeTravelError('RESTORE_CONFLICT', to + ' is a folder now.'), { paths: [to] })
      steps.push({ file: { path, to, entry, guard } })
    }
    if (to !== path) kept.push(to)
    else if (current) replaced.push(path)
    else created.push(path)
  }
  const id = operationId ?? null
  if (!steps.length) return { operationId: id, created, replaced, kept, same: plan.same, operation: null, form: null }
  const blobs = new Map()
  const build = async pages => {
    let bytes = 0
    const updates = []
    for (const step of steps) {
      if (step.update) { updates.push(step.update); continue }
      const { path, to, entry, guard } = step.file
      if (pages && typeof entry.pageRoot === 'string') {
        updates.push(command(drive, 'writeFile', { path: to, pageRoot: entry.pageRoot, ...guard }))
        continue
      }
      const content = await readDriveFile(app, (topic, input) => past.query(topic, input), drive, path, { expect: entry, blobs })
      if (content === null) throw timeTravelError('RESTORE_UNREADABLE', 'Could not read ' + path + ' at that moment.')
      bytes += content.byteLength
      if (bytes > maxBytes) throw timeTravelError('RESTORE_TOO_LARGE', 'Restore at most ' + Math.floor(maxBytes / 1048576) + ' MiB at a time.')
      updates.push(command(drive, 'writeFile', { path: to, base64: bytesToBase64(content), ...guard }))
    }
    return updates
  }
  const submit = (updates, opId) => submitOperation(app, { ...(domain ? { domain } : {}), ...(opId ? { operationId: opId } : {}), updates })
  const firstFile = steps.find(step => step.file && typeof step.file.entry.pageRoot === 'string')?.file
  const pages = byReference && firstFile !== undefined && await supportsPageRoot(app, drive, domain, firstFile)
  if (!pages) return { operationId: id, created, replaced, kept, same: plan.same, operation: await submit(await build(false), id), form: 'bytes' }
  const first = await submit(await build(true), id)
  // Pages of another size than the file's: the drive refuses, and the bytes go instead
  const result = { operationId: id, created, replaced, kept, same: plan.same, operation: null, form: 'pages' }
  let settled = null
  const materialized = () => {
    settled ??= (async () => {
      const done = await observeOperation(first)
      if (done?.outcome !== 'rejected' || done.rejectionCode !== 'vfs:page_size_mismatch') return done
      result.form = 'bytes'
      const again = await submit(await build(false), id ? id + '.bytes' : null)
      return observeOperation(again)
    })()
    return settled
  }
  // The session's operation as it is (its own fields and methods), but settling through the fallback
  result.operation = new Proxy(first, {
    get(target, key) {
      if (key === 'materialized') return materialized
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return result
}

/**
 * Whether the present's drive copies a file by reference (`writeFile { path, pageRoot }`), asked
 * without writing: a drive that can refuses `pageRoot` together with bytes (`vfs:invalid_ref`); an
 * older one ignores `pageRoot`, takes the bytes, and would write an empty file for `pageRoot`
 * alone. Anything else (no `simulate`, another refusal) answers no, and the bytes go.
 */
export async function supportsPageRoot(app, drive, domain, /** @type {{ to?: any, entry?: any, guard?: any }} */ { to, entry, guard }) {
  if (typeof app?.simulate !== 'function') return false
  try {
    const probe = await app.simulate({ ...(domain ? { domain } : {}),
      updates: [command(drive, 'writeFile', { path: to, pageRoot: entry.pageRoot, base64: 'AA==', ...guard })] })
    const outcome = probe?.outcomes?.find(o => o.topic === drive)
    return outcome?.outcome === 'rejected' && outcome.reason === 'vfs:invalid_ref'
  } catch {
    return false
  }
}

/** A stable operation id for restoring `root` from moment `factId`: retries and other tabs share it. */
export async function restoreOperationId(factId, root, mode = 'refuse') {
  const data = new TextEncoder().encode(factId + '\n' + root + '\n' + mode)
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data))
  return 'restore.' + [...digest.subarray(0, 12)].map(b => b.toString(16).padStart(2, '0')).join('')
}

const windowsOf = state => (state && typeof state === 'object' && state.windows && typeof state.windows === 'object' ? state.windows : {})
const procsOf = value => (Array.isArray(value) ? value : value && typeof value === 'object' && value.procs && typeof value.procs === 'object'
  ? Object.values(value.procs) : [])

/**
 * The difference between two machines (any targets with `query`: a session, a branch, a past
 * view): `{ vfs: { added, modified, deleted }, procs: [{ pid, before, after, step }], windows:
 * { opened, closed, changed } }`, each sorted. `right` is the newer or forked side. The drive is
 * compared with one `treeRoot` query per side, and walked with one `tree` query per side only when
 * the roots differ. Windows are compared when `wmTopic` is given.
 */
export async function diffMachines(left, right, /** @type {{ drive?: string, procTopic?: string, wmTopic?: any, snapshot?: any }} */ { drive = 'vfs', procTopic = 'procs', wmTopic = null, snapshot = driveEntries } = {}) {
  const rootOf = v => (typeof v === 'string' ? v : typeof v?.treeRoot === 'string' ? v.treeRoot : null)
  const [lRoot, rRoot, lProcs, rProcs, lWm, rWm] = await Promise.all([
    left.query(drive, { query: 'treeRoot', arguments: {} }).catch(() => null),
    right.query(drive, { query: 'treeRoot', arguments: {} }).catch(() => null),
    queryOptionalTopic(left, procTopic, { query: 'tree', arguments: {} }),
    queryOptionalTopic(right, procTopic, { query: 'tree', arguments: {} }),
    wmTopic ? queryOptionalTopic(left, wmTopic, { query: 'wm', arguments: {} }) : null,
    wmTopic ? queryOptionalTopic(right, wmTopic, { query: 'wm', arguments: {} }) : null,
  ])
  const added = []
  const modified = []
  const deleted = []
  const a = rootOf(lRoot)
  const b = rootOf(rRoot)
  if (!a || !b || a !== b) {
    const [was, now] = await Promise.all([snapshot(left, drive), snapshot(right, drive)])
    for (const [path, info] of now) {
      const prev = was.get(path)
      if (prev === undefined) added.push(path)
      else if (!sameFile(prev, info)) modified.push(path)
    }
    for (const path of was.keys()) if (!now.has(path)) deleted.push(path)
  }
  const before = new Map(procsOf(lProcs).map(p => [p.pid, p]))
  const after = new Map(procsOf(rProcs).map(p => [p.pid, p]))
  const procs = []
  for (const [pid, p] of after) {
    const q = before.get(pid)
    if (!q || q.step !== p.step || q.status !== p.status || q.checkpointRoot !== p.checkpointRoot) {
      procs.push({ pid, before: q?.status ?? null, after: p.status ?? null, step: p.step ?? null })
    }
  }
  for (const [pid, q] of before) if (!after.has(pid)) procs.push({ pid, before: q.status ?? null, after: null, step: null })
  procs.sort((x, y) => (x.pid < y.pid ? -1 : x.pid > y.pid ? 1 : 0))
  /** @type {{ opened: string[], closed: string[], changed: string[] }} */
  const windows = { opened: [], closed: [], changed: [] }
  if (wmTopic) {
    const was = windowsOf(lWm)
    const now = windowsOf(rWm)
    const head = w => w?.points?.at?.(-1)?.id ?? null
    for (const id of Object.keys(now)) {
      if (!Object.hasOwn(was, id)) windows.opened.push(id)
      else if (head(was[id]) !== head(now[id]) || was[id].title !== now[id].title || was[id].pid !== now[id].pid) windows.changed.push(id)
    }
    for (const id of Object.keys(was)) if (!Object.hasOwn(now, id)) windows.closed.push(id)
    for (const list of Object.values(windows)) list.sort()
  }
  return { vfs: { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() }, procs, windows }
}

// SPDX-License-Identifier: MIT
//! The machine's timeline: every moment the computer changed, the computer as it was at one of
//! them, a file or folder brought back from it, a fork from it, and the difference between two
//! computers. Portable: it reads through any session with `history`, `query` and `submit`.
//!
//! A moment is a command of the page log that touched the machine (`MACHINE_TOPICS`), as
//! `app.history()` lists it. Showing the machine at a moment never runs it again: the past is a
//! read view the session builds from its checkpoints (`app.readViewAt`, Chronolog U-TT). A session
//! without one says so (`TIME_TRAVEL_UNAVAILABLE`) instead of guessing.

import { observeOperation, submitOperation, queryOptionalTopic } from './operation.ts'
import { readDriveFile } from './drive-read.ts'
import { bytesToBase64 } from './base64.ts'

import type { OsApp, TopicReader, VfsEntry } from './shapes.ts'
import type { Session } from './shapes.ts'
export type MomentTarget = import('@chronolog/peer-session').LogMomentTarget
export type HistoryPage = import('@chronolog/peer-session').LogHistoryPage
export type MomentKind = 'shell' | 'files' | 'input' | 'window' | 'other'
export type CommandPart = HistoryPage['commands'][number]['parts'][number]
/** one command part, as far as it is described */
export type MomentPart = Pick<CommandPart, 'topic'> & Partial<CommandPart>
/** one command that changed the machine */
export interface Moment {
  id: string // its fact id
  atMs: number | null
  author: string | null
  account: string | null
  final: boolean
  label: string
  kind: MomentKind
  paths: readonly string[]
}
/** What two entries are compared by: a `VfsEntry`, or `fork.ts`'s summary of one. */
export type ComparableEntry = Partial<Omit<VfsEntry, 'kind'>> & { kind?: string, contentRef?: string | null }

/** The topics whose commands are moments of the machine: drive, processes, windows, shell, database. */
export const MACHINE_TOPICS = Object.freeze(['vfs', 'procs', 'wm', 'os/desktop', 'os/journals', 'db'])

const timeTravelError = (code: string, message: string) => Object.assign(new Error(message), { code })

const clip = (text: string, max = 60) => (text.length <= max ? text : text.slice(0, max - 1) + '…')
export type PartInput = { command?: unknown, arguments?: unknown }
const inputOf = (part: MomentPart) => (part?.input as PartInput | null | undefined)
const argsOf = (part: MomentPart) => {
  const input = inputOf(part)
  return ((input && typeof input === 'object' && input.arguments && typeof input.arguments === 'object'
    ? input.arguments : input && typeof input === 'object' ? input : {}) as Record<string, unknown>)
}
const commandOf = (part: MomentPart) => ((part?.command ?? inputOf(part)?.command ?? '') as string)

/**
 * What one command did, in plain words, from its parts alone: `{ label, kind, paths }`. `kind` is
 * `shell`, `files`, `input`, `window` or `other`; `paths` are the drive paths it names (for a
 * search, and for Restore to offer). A shell command's label is the command line it ran.
 */
export function describeMoment(command: { parts?: readonly MomentPart[] } | null | undefined): { label: string, kind: MomentKind, paths: string[] } {
  const parts = Array.isArray(command?.parts) ? (command.parts as readonly MomentPart[]).filter(p => p && typeof p.topic === 'string') : []
  const paths: string[] = []
  let label: string | null = null
  let kind: MomentKind = 'other'
  for (const part of parts) {
    const name = commandOf(part)
    const args = argsOf(part)
    if (part.topic.startsWith('os/') && part.topic !== 'os/journals' && name === 'run') {
      const run = ((args.command ?? inputOf(part)?.command ?? {}) as { cmd?: unknown, argv?: unknown })
      const line = typeof run?.cmd === 'string' ? run.cmd : Array.isArray(run?.argv) ? run.argv.join(' ') : ''
      if (line) { label ??= 'Ran ' + clip(line.trim()); kind = 'shell' }
      continue
    }
    if (part.topic === 'vfs') {
      const path = typeof args.path === 'string' ? args.path : null
      if (path) paths.push(path)
      const verb = ({ writeFile: 'Wrote', writeRange: 'Wrote', append: 'Appended to', truncate: 'Truncated', mkdir: 'Made folder',
        delete: 'Deleted', move: 'Moved', symlink: 'Linked', chmod: 'Changed mode of', resolveConflict: 'Resolved' } as Record<string, string>)[name]
      if (verb && path) {
        if (name === 'move' && typeof args.to === 'string') paths.push(args.to)
        if (kind !== 'shell') { label = label && kind === 'files' ? label : verb + ' ' + clip(path); kind = 'files' }
      }
      continue
    }
    if (part.topic === 'procs') {
      const pid = typeof args.pid === 'string' ? args.pid : null
      if (kind === 'other' && pid) {
        label = (({ deliver: 'Input to ', spawn: 'Started ', signal: 'Signalled ', fork: 'Forked ', resize: 'Resized ', step: 'Ran ' } as Record<string, string>)[name] ?? 'Changed ') + clip(pid, 32)
        kind = 'input'
      }
      continue
    }
    if (part.topic === 'wm' && kind === 'other') {
      const point = (args.point as { action?: { summary?: unknown }, label?: unknown } | undefined)
      const summary = point?.action?.summary ?? point?.label
      const title = typeof args.title === 'string' ? args.title : typeof args.appName === 'string' ? args.appName : 'a window'
      label = name === 'openWindow' ? 'Opened ' + clip(title)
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
  return { label: label ?? (parts[0] !== undefined ? 'Changed ' + parts[0].topic : 'A change'), kind, paths: [...new Set(paths)] }
}

/**
 * One page of the machine's moments, oldest first, through `app.history` (sync in a Node session,
 * async over a page's port): `{ moments, next, more }`. A moment is `{ id, atMs, author, final,
 * label, kind, paths, accepted }`; `id` is the command's fact id, which `openPast` and a link take.
 * Refused and withdrawn commands changed nothing and are left out.
 */
export async function machineMoments(app: { history(query: NonNullable<Parameters<Session['history']>[0]>): HistoryPage | Promise<HistoryPage> }, { topics = MACHINE_TOPICS, cursor, limit = 200 }: { topics?: readonly string[], cursor?: string, limit?: number } = {}): Promise<{ moments: Readonly<Moment>[], next: string | null, more: boolean }> {
  const page = await app.history({ topics: [...topics], ...(cursor ? { cursor } : {}), limit })
  const moments: Readonly<Moment>[] = []
  for (const command of page?.commands ?? []) {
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

/** What `openPast` answers: a read-only machine (`query`, `readFile`) and what it could not show. */
export interface PastView {
  query: TopicReader['query']
  at: Readonly<{ factId: string | null, atMs: number | null, final: boolean, pending: readonly Readonly<{ domain: string, factId: string, reason: string }>[], withheld: readonly Readonly<{ domain: string, access: 'then' | 'now' }>[] }>
  cost: Readonly<{ reused: number, folded: number }>
  drive: string
  procTopic: string
  wmTopic: string
  readFile: (path: string) => Promise<Uint8Array | null>
  release: () => unknown
}

/** A query target (anything with `query(topic, input)`), read only: it has no `submit`. */
const readOnly = (query: PastView['query'], extra: Omit<PastView, 'query'>): PastView => Object.freeze({ query, ...extra })

/**
 * The machine as it was right after moment `target` (`{ factId }` or `{ atMs }`), read only.
 * Needs the session's `readViewAt` (Chronolog U-TT): it reads the state from a checkpoint and never
 * runs a step again. Throws `TIME_TRAVEL_UNAVAILABLE` on a session without it, and passes on the
 * session's `TIME_TRAVEL_*` refusals (unknown moment, before the history this device can reach,
 * no access). `release()` lets the session drop what it pinned.
 */
export async function openPast(app: OsApp & { readViewAt?: Session['readViewAt'] }, target: MomentTarget | null | undefined, { drive = 'vfs', procTopic = 'procs', wmTopic = 'wm' } = {}): Promise<PastView> {
  const named = (target as { factId?: string, atMs?: number } | null | undefined)
  if (!target || (typeof named?.factId !== 'string' && !Number.isFinite(named?.atMs))) {
    throw timeTravelError('TIME_TRAVEL_UNKNOWN_FACT', 'Name a moment by its fact id or time.')
  }
  if (typeof app?.readViewAt !== 'function') {
    throw timeTravelError('TIME_TRAVEL_UNAVAILABLE', 'This version of Chronolog cannot read the machine at an earlier moment.')
  }
  const view = await app.readViewAt(target)
  let released = false
  const query = (topic: string, input: unknown) => {
    if (released) return Promise.reject(timeTravelError('TIME_TRAVEL_RELEASED', 'This view of the past was closed.'))
    return Promise.resolve(view.query(topic, input))
  }
  return readOnly(query, {
    // What the view shows honestly: whether the moment is final, the steps it could not answer
    // without running them (their domain shows the state before them), the private domains it
    // leaves out (`access`: 'then' or 'now'), and what reading it cost
    at: Object.freeze({
      factId: view.at?.factId ?? named?.factId ?? null,
      atMs: view.at?.authorTimeMs ?? named?.atMs ?? null,
      final: view.at?.final === true,
      pending: Object.freeze((Array.isArray(view.at?.pending) ? view.at.pending : []).map(p => Object.freeze({ domain: p.domain, factId: p.factId, reason: p.reason }))),
      withheld: Object.freeze((Array.isArray(view.at?.withheld) ? view.at.withheld : []).map(w => Object.freeze({ domain: w.domain, access: w.access }))),
    }),
    cost: Object.freeze({ reused: view.cost?.reused ?? 0, folded: view.cost?.folded ?? 0 }),
    drive, procTopic, wmTopic,
    /** The whole file at `path` as bytes, or null when there was none. */
    readFile: (path: string) => readDriveFile(app, query, drive, path),
    release() {
      if (released) return
      released = true
      return view.release?.()
    },
  })
}

/** Every entry of `drive` on `target`, by path, with its stat (one `tree` query). */
async function driveEntries(target: TopicReader, drive: string) {
  const tree = (await target.query(drive, { query: 'tree', arguments: {} }) as { entries?: VfsEntry[] } | null)
  const out: Map<string, VfsEntry> = new Map()
  for (const entry of Array.isArray(tree?.entries) ? tree.entries : []) {
    if (typeof entry?.path === 'string' && entry.path !== '/') out.set(entry.path, entry)
  }
  return out
}

const beneath = (path: string, root: string) => path === root || path.startsWith(root === '/' ? '/' : root + '/')
// What an entry holds: its pages, its blob, or its link target (a `tree` entry or fork.ts's summary of one)
const contentOf = (e: ComparableEntry) => e.contentRef ?? e.pageRoot ?? e.ref ?? e.target ?? null
const sameFile = (a: ComparableEntry, b: ComparableEntry) => (a.kind ?? 'file') === (b.kind ?? 'file') && (a.kind === 'dir' || ((a.size ?? 0) === (b.size ?? 0) && contentOf(a) === contentOf(b)))

/**
 * What restoring `root` from `past` into `present` does (both `Map<path, stat>`): `create` are
 * entries missing now, `same` are unchanged, `conflicts` are paths that hold something else now.
 * Parents come before children. Nothing outside `root` is touched.
 */
export function planRestore(past: ReadonlyMap<string, ComparableEntry>, present: ReadonlyMap<string, ComparableEntry>, root: string) {
  const create: string[] = []
  const conflicts: string[] = []
  const same: string[] = []
  const paths = [...past.keys()].filter(path => beneath(path, root)).sort()
  for (const path of paths) {
    const was = (past.get(path) as ComparableEntry) // a key of past
    const now = present.get(path)
    if (!now) create.push(path)
    else if (sameFile(was, now)) same.push(path)
    else conflicts.push(path)
  }
  return { create, conflicts, same, found: paths.length > 0 }
}

/** The path a kept-both copy takes: `name (restored <label>)` beside the original, before any extension. */
export function restoredName(path: string, label: string) {
  const slash = path.lastIndexOf('/')
  const dir = path.slice(0, slash + 1)
  const name = path.slice(slash + 1)
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  return dir + stem + ' (restored ' + label + ')' + ext
}

const command = (topic: string, name: string, args: Record<string, unknown>) => ({ topic, command: name, input: { command: name, arguments: args } })

export interface RestoreFromPastOptions {
  drive?: string
  domain?: string
  onConflict?: 'refuse' | 'replace' | 'keep-both'
  label?: string
  operationId?: string
  maxBytes?: number
  byReference?: boolean
}
/** The part of a past machine a restore reads; `at` marks a view of the past. */
export type PastMachine = TopicReader & { at?: unknown }
export interface RestoreResult {
  operationId: string | null
  created: string[]
  replaced: string[]
  kept: string[]
  same: string[]
  operation: Awaited<ReturnType<typeof submitOperation>> | null
  form: 'pages' | 'bytes' | null
}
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
export async function restoreFromPast(app: OsApp, past: PastMachine, root: string, {
  drive = 'vfs', domain, onConflict = 'refuse', label = 'earlier', operationId, maxBytes = 4 * 1024 * 1024,
  byReference = Boolean(past?.at),
}: RestoreFromPastOptions = {}): Promise<RestoreResult> {
  if (typeof root !== 'string' || !root.startsWith('/') || root === '/') throw timeTravelError('RESTORE_INVALID_PATH', 'Choose a file or folder to restore.')
  if (!['refuse', 'replace', 'keep-both'].includes(onConflict)) throw new TypeError('onConflict is refuse, replace or keep-both')
  const [was, now] = await Promise.all([driveEntries(past, drive), driveEntries(app, drive)])
  const plan = planRestore(was, now, root)
  if (!plan.found) throw timeTravelError('RESTORE_NOT_FOUND', root + ' did not exist at that moment.')
  if (plan.conflicts.length && onConflict === 'refuse') {
    throw Object.assign(timeTravelError('RESTORE_CONFLICT', plan.conflicts.length + ' path(s) changed since then.'), { paths: plan.conflicts })
  }
  const renamed: Map<string, string> = new Map()
  if (onConflict === 'keep-both') {
    // A kept-both copy of a folder renames the folder: everything beneath it follows
    for (const path of plan.conflicts) {
      if ([...renamed.keys()].some(parent => beneath(path, parent))) continue
      renamed.set(path, restoredName(path, label))
    }
  }
  const destination = (path: string) => {
    for (const [from, to] of renamed) if (beneath(path, from)) return to + path.slice(from.length)
    return path
  }
  const created: string[] = []
  const replaced: string[] = []
  const kept: string[] = []
  // Each write in order: a folder or link as it is, a file as its pages or its bytes (`build`)
  type FileStep = { path: string, to: string, entry: VfsEntry, guard: { expectedVersion: number, onConflict: 'reject' } }
  type Update = ReturnType<typeof command>
  const steps: ({ update: Update, file?: undefined } | { file: FileStep, update?: undefined })[] = []
  const writes = [...plan.create, ...plan.conflicts].sort()
  for (const path of writes) {
    const entry = (was.get(path) as VfsEntry) // the plan's paths are the past's
    const to = destination(path)
    const current = to === path ? now.get(path) : now.get(to)
    if (to !== path && current) throw Object.assign(timeTravelError('RESTORE_CONFLICT', to + ' exists too.'), { paths: [to] })
    const guard = current ? { expectedVersion: current.version, onConflict: ('reject' as const) } : { expectedVersion: 0, onConflict: ('reject' as const) }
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
  const blobs = new Map<import('./shapes.ts').CasRef, Uint8Array>()
  const build = async (pages: boolean) => {
    let bytes = 0
    const updates: Update[] = []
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
  const submit = (updates: Update[], opId: string | null) => submitOperation(app, { ...(domain ? { domain } : {}), ...(opId ? { operationId: opId } : {}), updates })
  const firstFile = steps.find(step => step.file && typeof step.file.entry.pageRoot === 'string')?.file
  const pages = byReference && firstFile !== undefined && await supportsPageRoot(app, drive, domain, firstFile)
  if (!pages) return { operationId: id, created, replaced, kept, same: plan.same, operation: await submit(await build(false), id), form: 'bytes' }
  const first = await submit(await build(true), id)
  // Pages of another size than the file's: the drive refuses, and the bytes go instead
  const result: RestoreResult = { operationId: id, created, replaced, kept, same: plan.same, operation: null, form: 'pages' }
  let settled: ReturnType<typeof observeOperation> | null = null
  const materialized = () => {
    if (!settled) {
      settled = (async () => {
        const done = await observeOperation(first)
        if (done?.outcome !== 'rejected' || done.rejectionCode !== 'vfs:page_size_mismatch') return done
        result.form = 'bytes'
        const again = await submit(await build(false), id ? id + '.bytes' : null)
        return observeOperation(again)
      })()
    }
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
export async function supportsPageRoot(app: OsApp, drive: string, domain: string | undefined, { to, entry, guard }: { to: string, entry: VfsEntry, guard: Record<string, unknown> }) {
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
export async function restoreOperationId(factId: string, root: string, mode = 'refuse') {
  const data = new TextEncoder().encode(factId + '\n' + root + '\n' + mode)
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data))
  return 'restore.' + [...digest.subarray(0, 12)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** a window of the `wm` topic, as far as it is compared */
export type WindowState = { title?: string, pid?: string, points?: { id?: string }[] }
const windowsOf = (state: unknown): Record<string, WindowState> => {
  const windows = state && typeof state === 'object' ? (state as { windows?: unknown }).windows : undefined
  return windows && typeof windows === 'object' ? (windows as Record<string, WindowState>) : {}
}
const procsOf = (value: unknown): import('./shapes.ts').ProcRecord[] => {
  if (Array.isArray(value)) return value
  const procs = value && typeof value === 'object' ? (value as { procs?: unknown }).procs : undefined
  return procs && typeof procs === 'object' ? Object.values(procs) : []
}

/**
 * The difference between two machines (any targets with `query`: a session, a branch, a past
 * view): `{ vfs: { added, modified, deleted }, procs: [{ pid, before, after, step }], windows:
 * { opened, closed, changed } }`, each sorted. `right` is the newer or forked side. The drive is
 * compared with one `treeRoot` query per side, and walked with one `tree` query per side only when
 * the roots differ. Windows are compared when `wmTopic` is given.
 */
export async function diffMachines(left: TopicReader, right: TopicReader, { drive = 'vfs', procTopic = 'procs', wmTopic = null, snapshot = driveEntries }: { drive?: string, procTopic?: string, wmTopic?: string | null,
   snapshot?: (target: TopicReader, drive: string) => Promise<ReadonlyMap<string, ComparableEntry>> } = {}) {
  const rootOf = (v: unknown) => {
    if (typeof v === 'string') return v
    const root = (v as { treeRoot?: unknown } | null | undefined)?.treeRoot
    return typeof root === 'string' ? root : null
  }
  const [lRoot, rRoot, lProcs, rProcs, lWm, rWm] = await Promise.all([
    left.query(drive, { query: 'treeRoot', arguments: {} }).catch(() => null),
    right.query(drive, { query: 'treeRoot', arguments: {} }).catch(() => null),
    queryOptionalTopic(left, procTopic, { query: 'tree', arguments: {} }),
    queryOptionalTopic(right, procTopic, { query: 'tree', arguments: {} }),
    wmTopic ? queryOptionalTopic(left, wmTopic, { query: 'wm', arguments: {} }) : null,
    wmTopic ? queryOptionalTopic(right, wmTopic, { query: 'wm', arguments: {} }) : null,
  ])
  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []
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
  const procs: { pid: string, before: string | null, after: string | null, step: number | null }[] = []
  for (const [pid, p] of after) {
    const q = before.get(pid)
    if (!q || q.step !== p.step || q.status !== p.status || q.checkpointRoot !== p.checkpointRoot) {
      procs.push({ pid, before: q?.status ?? null, after: p.status ?? null, step: p.step ?? null })
    }
  }
  for (const [pid, q] of before) if (!after.has(pid)) procs.push({ pid, before: q.status ?? null, after: null, step: null })
  procs.sort((x, y) => (x.pid < y.pid ? -1 : x.pid > y.pid ? 1 : 0))
  const windows: { opened: string[], closed: string[], changed: string[] } = { opened: [], closed: [], changed: [] }
  if (wmTopic) {
    const was = windowsOf(lWm)
    const now = windowsOf(rWm)
    const head = (w: WindowState) => w?.points?.at?.(-1)?.id ?? null
    for (const id of Object.keys(now)) {
      const n = now[id]
      if (n === undefined) continue
      const w = Object.hasOwn(was, id) ? was[id] : undefined
      if (w === undefined) windows.opened.push(id)
      else if (head(w) !== head(n) || w.title !== n.title || w.pid !== n.pid) windows.changed.push(id)
    }
    for (const id of Object.keys(was)) if (!Object.hasOwn(now, id)) windows.closed.push(id)
    for (const list of Object.values(windows)) list.sort()
  }
  return { vfs: { added: added.sort(), modified: modified.sort(), deleted: deleted.sort() }, procs, windows }
}

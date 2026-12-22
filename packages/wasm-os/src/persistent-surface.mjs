// SPDX-License-Identifier: MIT
import { operation } from './operation.mjs'

const FORMAT = 'chronolog/persistent-surface/v1'
const RECONCILIATION = 'chronolog/surface-reconciliation/v1'
const EDIT_CELLS = 1_000_000
/** @typedef {'paths' | 'rows' | 'text'} SurfaceKind */
/** @typedef {{ scope: string, resource?: string, revision?: string | null }} SurfaceIdentity what was observed: `scope` names the log or app, `revision` its version */
/** @typedef {Record<string, unknown>} SurfaceEntries */
/** @typedef {{ format: string, scope: string, resource: string, revision: string | null }} SurfaceBase */
/** @typedef {SurfaceBase & { kind: 'paths', entries: SurfaceEntries }} PathSurface */
/** @typedef {SurfaceBase & { kind: 'rows', entries: Record<string, unknown[]> } & RowSchema} RowSurface rows by their key's JSON */
/** @typedef {SurfaceBase & { kind: 'text', text: string }} TextSurface */
/** @typedef {Readonly<PathSurface> | Readonly<RowSurface> | Readonly<TextSurface>} Surface */
/** @typedef {{ present: false, value?: undefined } | { present: true, value: unknown }} Entry */
/** @typedef {{ start: number, end: number, text: string }} TextEdit */
/** @typedef {{ columns: readonly string[], key: readonly string[] }} RowSchema */
/** @typedef {SurfaceBase & RowSchema & { kind: SurfaceKind, text: string, entries: SurfaceEntries }} ComparedSurface one of several observations of the same kind, which says the fields it has */
/** @typedef {string | unknown[]} EntryKey a path, or a row's key values */
/** @typedef {{ key: EntryKey, before: Entry, after: Entry }} EntryChange */
/**
 * @typedef {{ changes: TextEdit[], schema: null } | { changes: EntryChange[], schema: { before: RowSchema, after: RowSchema } | null }} SurfaceDiff
 */
/**
 * @typedef {{ kind: 'text', mine: TextEdit, theirs: TextEdit[] } |
 *   { kind: 'schema', base: RowSchema, mine: RowSchema, theirs: RowSchema } |
 *   { kind: 'ancestor', key: EntryKey, parent: string, base: Entry, mine: Entry, theirs: Entry } |
 *   { kind: 'field', key: EntryKey, column: string, base: unknown, mine: unknown, theirs: unknown } |
 *   { kind: 'entry', key: EntryKey, base: Entry, mine: Entry, theirs: Entry }} SurfaceConflict
 */
/**
 * @typedef {object} SurfaceReconciliation
 * @property {string} format
 * @property {Surface} basis what the others have
 * @property {Surface} value both sides' changes; where they conflict, the others'
 * @property {SurfaceConflict[]} conflicts
 * @property {Surface} [ancestor]
 * @property {Surface} [proposal]
 */

/** @type {Entry} */
const abs = Object.freeze({ present: false })
const own = (/** @type {object} */ value, /** @type {string} */ key) => Object.hasOwn(value, key)
const keys = (/** @type {object[]} */ ...objects) => [...new Set(objects.flatMap(Object.keys))].sort()
const equal = (/** @type {unknown} */ left, /** @type {unknown} */ right) => left === right || JSON.stringify(left) === JSON.stringify(right)
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const record = value => Boolean(value && [Object.prototype, null].includes(Object.getPrototypeOf(value)))
/** @param {unknown} value @returns {value is string} */
const name = value => typeof value === 'string' && value.length > 0 && value.length <= 2048
/** @param {SurfaceEntries} map @param {string} key @returns {Entry} */
const item = (map, key) => own(map, key) ? { present: true, value: map[key] } : abs
/** @type {(message: string) => never} */
const fail = (message) => { throw TypeError('persistent surface: ' + message) }

/**
 * The value as plain immutable JSON.
 * @template T
 * @param {string} scope
 * @param {T} value
 * @returns {T}
 */
function freeze(scope, value) {
  // Use the same plain immutable JSON contract that will carry a prepared change.
  return /** @type {T} */ (operation({ id: FORMAT, scope, basis: null, intent: value }).intent)
}

/**
 * @template {SurfaceKind} K
 * @template {object} F
 * @param {K} kind
 * @param {SurfaceIdentity} identity
 * @param {F} fields
 */
function surface(kind, { scope, resource = kind, revision = null }, fields) {
  if (!name(scope) || !name(resource) || (revision !== null && !name(revision))) fail('invalid surface identity or revision')
  return freeze(scope, /** @type {SurfaceBase & { kind: K } & F} */ ({ format: FORMAT, kind, scope, resource, revision, .../** @type {object} */ (fields) }))
}

/** @param {unknown} path @returns {path is string} */
function canonicalPath(path) {
  return path === '/' || name(path) && path.startsWith('/') && !/[\\\u0000]/u.test(path) &&
    path.slice(1).split('/').every(part => part && part.length <= 255 && part !== '.' && part !== '..')
}

/**
 * A complete or explicitly scoped path projection. Accepts VFS tree/readdir entries or a path map.
 * @param {SurfaceIdentity & { entries: SurfaceEntries | readonly { path: string }[] }} observed
 * @returns {Readonly<PathSurface>}
 */
export function observePaths({ entries, ...identity }) {
  const data = freeze(identity.scope, entries)
  if (!record(data) && !Array.isArray(data)) fail('expected a path map or VFS entries')
  const pairs = Array.isArray(data) ? data.map(entry => [entry?.path, entry]) : Object.entries(data)
  /** @type {Map<string, unknown>} */
  const map = new Map()
  for (const [path, value] of pairs) {
    if (!canonicalPath(path) || map.has(path) || (record(value) && own(value, 'path') && value.path !== path)) {
      fail('ambiguous or invalid path')
    }
    map.set(path, value)
  }
  return surface('paths', identity, { entries: Object.fromEntries(map) })
}

/**
 * Rows from a single SQLite SELECT, keyed by named columns. A key component must be a non-null SQLite scalar.
 * @param {SurfaceIdentity & { columns: readonly string[], rows: readonly (readonly unknown[])[], key: string | readonly string[] }} observed
 * @returns {Readonly<RowSurface>}
 */
export function observeRows({ columns, rows, key, ...identity }) {
  if (key === undefined) fail('missing explicit row key')
  const data = freeze(identity.scope, { columns, rows, key: typeof key === 'string' ? [key] : key })
  const labels = (/** @type {readonly string[]} */ fields) => Array.isArray(fields) && fields.length > 0 && fields.every(name) && new Set(fields).size === fields.length
  if (!labels(data.columns) || !labels(data.key) || data.key.some(field => !data.columns.includes(field)) || !Array.isArray(data.rows)) {
    fail('ambiguous row schema or missing explicit key')
  }
  const positions = data.key.map(field => data.columns.indexOf(field))
  /** @type {Map<string, unknown[]>} */
  const entries = new Map()
  for (const row of data.rows) {
    if (!Array.isArray(row) || row.length !== data.columns.length) fail('row does not match columns')
    const parts = positions.map(position => row[position])
    if (parts.some(value => typeof value !== 'string' && typeof value !== 'number')) fail('null or non-scalar row key')
    const id = JSON.stringify(parts)
    if (entries.has(id)) fail('duplicate row key ' + id)
    entries.set(id, row)
  }
  return surface('rows', identity, { columns: data.columns, key: data.key, entries: Object.fromEntries(entries) })
}

/** @param {SurfaceIdentity & { text: string }} observed @returns {Readonly<TextSurface>} */
export function observeText({ text, ...identity }) {
  if (typeof text !== 'string') fail('expected text')
  return surface('text', identity, { text })
}

/**
 * Validate an observation read back from untrusted JSON storage.
 * @param {unknown} stored
 * @returns {Surface}
 */
export function restoreSurface(stored) {
  if (!record(stored) || stored.format !== FORMAT) fail('invalid observation format')
  const value = /** @type {Surface} */ (/** @type {unknown} */ (stored)) // each observe* below checks its fields
  if (value.kind === 'paths') return observePaths(value)
  if (value.kind === 'text') return observeText(value)
  if (value.kind !== 'rows' || !record(value.entries)) fail('invalid observation kind')
  const restored = observeRows({ ...value, rows: Object.values(value.entries) })
  if (!equal(restored.entries, freeze(value.scope, value.entries))) fail('stored row key does not match row')
  return restored
}

/** @param {unknown[]} values @returns {ComparedSurface[]} */
function compatible(...values) {
  const snapshots = values.map(restoreSurface)
  const [first] = snapshots
  if (snapshots.some(other => other.kind !== first.kind || other.scope !== first.scope || other.resource !== first.resource)) {
    fail('cannot combine different surfaces')
  }
  return /** @type {ComparedSurface[]} */ (/** @type {unknown[]} */ (snapshots))
}

/** @param {readonly string[]} before @param {readonly string[]} after @param {boolean} [fallback] @returns {TextEdit[] | null} */
function textTokenEdits(before, after, fallback = false) {
  let first = 0
  let end = before.length
  let nextEnd = after.length
  while (first < end && first < nextEnd && before[first] === after[first]) first++
  while (end > first && nextEnd > first && before[end - 1] === after[nextEnd - 1]) { end--; nextEnd-- }
  if (end === first && nextEnd === first) return []
  const rows = end - first + 1
  const cols = nextEnd - first + 1
  if (rows === 1 || cols === 1 || fallback) return [{ start: first, end, text: after.slice(first, nextEnd).join('') }]
  if (rows * cols > EDIT_CELLS) return null
  const lengths = new Uint32Array(rows * cols)
  for (let a = rows - 2; a >= 0; a--) {
    for (let b = cols - 2; b >= 0; b--) {
      const at = a * cols + b
      lengths[at] = before[first + a] === after[first + b]
        ? lengths[at + cols + 1] + 1
        : Math.max(lengths[at + cols], lengths[at + 1])
    }
  }
  const edits = []
  let a = 0
  let b = 0
  while (a < rows - 1 || b < cols - 1) {
    if (a < rows - 1 && b < cols - 1 && before[first + a] === after[first + b]) { a++; b++; continue }
    const start = a
    const inserted = []
    while (a < rows - 1 || b < cols - 1) {
      if (a < rows - 1 && b < cols - 1 && before[first + a] === after[first + b]) break
      if (a < rows - 1 && (b === cols - 1 || lengths[(a + 1) * cols + b] >= lengths[a * cols + b + 1])) a++
      else inserted.push(after[first + b++])
    }
    edits.push({ start: first + start, end: first + a, text: inserted.join('') })
  }
  return edits
}

/** @param {string} before @param {string} after @returns {TextEdit[]} */
function textEdits(before, after) {
  if (before === after) return []
  const a = Array.from(before)
  const b = Array.from(after)
  const byCharacter = textTokenEdits(a, b)
  if (byCharacter) return byCharacter
  const lines = (/** @type {string} */ text) => text.match(/[^\n]*\n|[^\n]+$/gu) ?? []
  const baseLines = lines(before)
  const byLine = textTokenEdits(baseLines, lines(after))
  if (!byLine) return /** @type {TextEdit[]} */ (textTokenEdits(a, b, true)) // the fallback always answers
  const offsets = [0]
  for (const line of baseLines) offsets.push(offsets[offsets.length - 1] + Array.from(line).length)
  return byLine.map(edit => ({ ...edit, start: offsets[edit.start], end: offsets[edit.end] }))
}

/** @param {TextEdit} a @param {TextEdit} b */
function touches(a, b) {
  if (a.start === a.end && b.start === b.end) return a.start === b.start
  return a.start < b.end && b.start < a.end
}

/** @param {string} base @param {string} mine @param {string} theirs @param {SurfaceConflict[]} conflicts */
function mergeText(base, mine, theirs, conflicts) {
  if (mine === theirs || mine === base) return theirs
  if (theirs === base) return mine
  const remote = textEdits(base, theirs)
  const accepted = [...remote]
  for (const edit of textEdits(base, mine)) {
    if (remote.some(other => equal(edit, other))) continue
    const overlaps = remote.filter(other => touches(edit, other))
    if (overlaps.length) conflicts.push({ kind: 'text', mine: edit, theirs: overlaps })
    else accepted.push(edit)
  }
  const original = Array.from(base)
  const parts = []
  let offset = 0
  for (const edit of accepted.sort((a, b) => a.start - b.start || a.end - b.end)) {
    parts.push(original.slice(offset, edit.start).join(''), edit.text)
    offset = edit.end
  }
  parts.push(original.slice(offset).join(''))
  return parts.join('')
}

const rowSchema = (/** @type {RowSchema} */ { columns, key }) => ({ columns, key })
/** @param {SurfaceKind} kind @param {string} key @returns {EntryKey} */
const rowKey = (kind, key) => kind === 'rows' ? JSON.parse(key) : key

/**
 * Report entry changes, an explicit schema transition, or text splices in Unicode code-point offsets.
 * @param {unknown} before
 * @param {unknown} after
 * @returns {SurfaceDiff}
 */
export function diffSurface(before, after) {
  const [a, b] = compatible(before, after)
  if (a.kind === 'text') return { changes: textEdits(a.text, b.text), schema: null }
  if (a.kind === 'rows' && !equal(rowSchema(a), rowSchema(b))) return { changes: [], schema: { before: rowSchema(a), after: rowSchema(b) } }
  return { schema: null, changes: keys(a.entries, b.entries).flatMap(key => {
    const before = item(a.entries, key)
    const after = item(b.entries, key)
    return equal(before, after) ? [] : [{ key: rowKey(a.kind, key), before, after }]
  }) }
}

/** @template T @param {T} base @param {T} mine @param {T} theirs @param {() => void} conflict @returns {T} */
function choose(base, mine, theirs, conflict) {
  if (equal(base, mine) || equal(mine, theirs)) return theirs
  if (equal(base, theirs)) return mine
  conflict()
  return theirs
}

/** @param {SurfaceEntries} base @param {SurfaceEntries} one @param {SurfaceEntries} other @param {string} key */
function ancestorChanges(base, one, other, key) {
  if (key === '/') return null
  let path = key
  for (;;) {
    path = path.slice(0, path.lastIndexOf('/')) || '/'
    const before = item(base, path)
    const changed = item(other, path)
    if ((!changed.present && before.present || changed.present && /** @type {{ kind?: string } | null} */ (changed.value)?.kind !== 'dir') &&
      !equal(changed, before) && !equal(changed, item(one, path))) return path
    if (path === '/') return null
  }
}

/**
 * Reconcile observations from one common ancestor. Conflicts preserve both choices; the candidate keeps the remote value at that location.
 * @param {unknown} base
 * @param {unknown} mine
 * @param {unknown} theirs
 * @returns {SurfaceReconciliation}
 */
export function reconcileSurface(base, mine, theirs) {
  const [a, m, t] = compatible(base, mine, theirs)
  /** @type {SurfaceConflict[]} */
  const conflicts = []
  let data
  if (a.kind === 'text') {
    data = { text: mergeText(a.text, m.text, t.text, conflicts) }
  } else if (a.kind === 'rows' && ![m, t].every(side => equal(rowSchema(a), rowSchema(side)))) {
    const projection = (/** @type {ComparedSurface} */ value) => ({ ...rowSchema(value), entries: value.entries })
    data = choose(projection(a), projection(m), projection(t), () => {
      conflicts.push({ kind: 'schema', base: rowSchema(a), mine: rowSchema(m), theirs: rowSchema(t) })
    })
  } else {
    const entries = []
    for (const key of keys(a.entries, m.entries, t.entries)) {
      const prior = item(a.entries, key)
      const local = item(m.entries, key)
      const remote = item(t.entries, key)
      const id = rowKey(a.kind, key)
      let selected
      const parent = a.kind === 'paths' && (
        (!equal(prior, local) && ancestorChanges(a.entries, m.entries, t.entries, key)) ||
        (!equal(prior, remote) && ancestorChanges(a.entries, t.entries, m.entries, key)))
      if (parent) {
        conflicts.push({ kind: 'ancestor', key: id, parent, base: prior, mine: local, theirs: remote })
        selected = remote
      } else if (a.kind === 'rows' && prior.present && local.present && remote.present) {
        const [was, ours, others] = /** @type {unknown[][]} */ ([prior.value, local.value, remote.value])
        selected = { present: true, value: a.columns.map((column, i) => choose(was[i], ours[i], others[i], () => {
          conflicts.push({ kind: 'field', key: id, column, base: was[i], mine: ours[i], theirs: others[i] })
        })) }
      } else selected = choose(prior, local, remote, () => conflicts.push({ kind: 'entry', key: id, base: prior, mine: local, theirs: remote }))
      if (selected.present) entries.push([key, selected.value])
    }
    data = { ...(a.kind === 'rows' ? rowSchema(a) : {}), entries: Object.fromEntries(entries) }
  }
  // When the combined path tree would inherit only one side of an ancestor
  // conflict, leave the current projection intact for explicit resolution.
  if (conflicts.some(conflict => conflict.kind === 'ancestor')) data = { entries: t.entries }
  const value = surface(a.kind, { scope: a.scope, resource: a.resource }, data)
  return /** @type {SurfaceReconciliation} */ (freeze(a.scope, { format: RECONCILIATION, basis: t, value, conflicts,
    ...(conflicts.length ? { ancestor: a, proposal: m } : {}) }))
}

/** @param {unknown} value */
async function version(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Prepare an Operation from a live observation and an edit or conflict-free reconciliation. It authorizes no writes or effects.
 * @param {{ id: string, before: unknown, after: unknown, dependsOn?: readonly string[] }} change `after`: an observation, or a reconciliation
 */
export async function planSurfaceChange({ id, before, after, dependsOn = [] }) {
  const current = restoreSurface(before)
  let target = after
  const merged = /** @type {Partial<SurfaceReconciliation> | null | undefined} */ (after)
  if (merged?.format === RECONCILIATION) {
    if (!Array.isArray(merged.conflicts) || merged.conflicts.length) fail('unresolved reconciliation')
    if (!equal(current, restoreSurface(merged.basis))) fail('reconciliation basis changed')
    target = merged.value
  }
  const [a, b] = compatible(current, target)
  const diff = diffSurface(a, b)
  const qualify = (/** @type {unknown[]} */ ...parts) => JSON.stringify([a.resource, a.kind, ...parts])
  /** @type {Map<string, string | null>} */
  const reads = new Map()
  const writes = new Set()
  const remember = async (/** @type {string} */ key, /** @type {Entry} */ previous, write = false) => {
    if (!reads.has(key)) reads.set(key, previous.present ? await version(previous.value) : null)
    if (write) writes.add(key)
  }
  if (a.kind === 'rows' && (diff.schema || diff.changes.length)) {
    await remember(qualify('schema'), { present: true, value: rowSchema(a) }, diff.schema !== null)
  }
  if (a.kind === 'text' && diff.changes.length) await remember(qualify('text'), { present: true, value: a.text }, true)
  if (a.kind !== 'text') {
    const changes = /** @type {EntryChange[]} */ (diff.changes)
    for (const change of changes) await remember(qualify('entry', change.key), change.before, true)
    if (a.kind === 'paths') {
      for (const change of changes) {
        let parent = /** @type {string} */ (change.key)
        while (parent !== '/') {
          parent = parent.slice(0, parent.lastIndexOf('/')) || '/'
          if (own(a.entries, parent)) await remember(qualify('entry', parent), item(a.entries, parent))
        }
      }
    }
  }
  return operation({ id, scope: a.scope, basis: { kind: a.kind, resource: a.resource, revision: a.revision },
    intent: { ...diff, ...(diff.schema ? { entries: b.entries } : {}) }, reads: Object.fromEntries(reads), writes: [...writes], dependsOn })
}

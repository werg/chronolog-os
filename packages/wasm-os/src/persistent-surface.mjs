// SPDX-License-Identifier: MIT
import { operation } from './operation.mjs'

const FORMAT = 'chronolog/persistent-surface/v1'
const RECONCILIATION = 'chronolog/surface-reconciliation/v1'
const EDIT_CELLS = 1_000_000
const abs = Object.freeze({ present: false })
const own = (value, key) => Object.hasOwn(value, key)
const keys = (...objects) => [...new Set(objects.flatMap(Object.keys))].sort()
const equal = (left, right) => left === right || JSON.stringify(left) === JSON.stringify(right)
const record = value => Boolean(value && [Object.prototype, null].includes(Object.getPrototypeOf(value)))
const name = value => typeof value === 'string' && value.length > 0 && value.length <= 2048
const item = (map, key) => own(map, key) ? { present: true, value: map[key] } : abs
const fail = (message) => { throw TypeError('persistent surface: ' + message) }

/**
 * @param {string} scope
 * @param {unknown} value
 * @returns {any} the value as plain immutable JSON (its shape is the caller's to know)
 */
function freeze(scope, value) {
  // Use the same plain immutable JSON contract that will carry a prepared change.
  return operation({ id: FORMAT, scope, basis: null, intent: value }).intent
}

function surface(kind, /** @type {{ scope?: any, resource?: any, revision?: any }} */ { scope, resource = kind, revision = null }, fields) {
  if (!name(scope) || !name(resource) || (revision !== null && !name(revision))) fail('invalid surface identity or revision')
  return freeze(scope, { format: FORMAT, kind, scope, resource, revision, ...fields })
}

function canonicalPath(path) {
  return path === '/' || name(path) && path.startsWith('/') && !/[\\\u0000]/u.test(path) &&
    path.slice(1).split('/').every(part => part && part.length <= 255 && part !== '.' && part !== '..')
}

/** A complete or explicitly scoped path projection. Accepts VFS tree/readdir entries or a path map. */
export function observePaths(/** @type {{ entries?: any, [key: string]: any }} */ { entries, ...identity }) {
  const data = freeze(identity.scope, entries)
  if (!record(data) && !Array.isArray(data)) fail('expected a path map or VFS entries')
  const pairs = Array.isArray(data) ? data.map(entry => [entry?.path, entry]) : Object.entries(data)
  const map = new Map()
  for (const [path, value] of pairs) {
    if (!canonicalPath(path) || map.has(path) || (record(value) && own(value, 'path') && value.path !== path)) {
      fail('ambiguous or invalid path')
    }
    map.set(path, value)
  }
  return surface('paths', identity, { entries: Object.fromEntries(map) })
}

/** Rows from a single SQLite SELECT, keyed by named columns. A key component must be a non-null SQLite scalar. */
export function observeRows(/** @type {{ columns?: any, rows?: any, key?: any, [key: string]: any }} */ { columns, rows, key, ...identity }) {
  if (key === undefined) fail('missing explicit row key')
  const data = freeze(identity.scope, { columns, rows, key: typeof key === 'string' ? [key] : key })
  const labels = fields => Array.isArray(fields) && fields.length > 0 && fields.every(name) && new Set(fields).size === fields.length
  if (!labels(data.columns) || !labels(data.key) || data.key.some(field => !data.columns.includes(field)) || !Array.isArray(data.rows)) {
    fail('ambiguous row schema or missing explicit key')
  }
  const positions = data.key.map(field => data.columns.indexOf(field))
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

export function observeText(/** @type {{ text?: any, [key: string]: any }} */ { text, ...identity }) {
  if (typeof text !== 'string') fail('expected text')
  return surface('text', identity, { text })
}

/** Validate an observation read back from untrusted JSON storage. */
export function restoreSurface(value) {
  if (!record(value) || value.format !== FORMAT) fail('invalid observation format')
  if (value.kind === 'paths') return observePaths(value)
  if (value.kind === 'text') return observeText(value)
  if (value.kind !== 'rows' || !record(value.entries)) fail('invalid observation kind')
  const restored = observeRows({ ...value, rows: Object.values(value.entries) })
  if (!equal(restored.entries, freeze(value.scope, value.entries))) fail('stored row key does not match row')
  return restored
}

function compatible(...values) {
  const snapshots = values.map(restoreSurface)
  const [first] = snapshots
  if (snapshots.some(other => other.kind !== first.kind || other.scope !== first.scope || other.resource !== first.resource)) {
    fail('cannot combine different surfaces')
  }
  return snapshots
}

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

/** @returns {{ start: number, end: number, text: string }[]} */
function textEdits(before, after) {
  if (before === after) return []
  const a = Array.from(before)
  const b = Array.from(after)
  const byCharacter = textTokenEdits(a, b)
  if (byCharacter) return byCharacter
  const lines = text => text.match(/[^\n]*\n|[^\n]+$/gu) ?? []
  const baseLines = lines(before)
  const byLine = textTokenEdits(baseLines, lines(after))
  if (!byLine) return /** @type {{ start: number, end: number, text: string }[]} */ (textTokenEdits(a, b, true)) // the fallback always answers
  const offsets = [0]
  for (const line of baseLines) offsets.push(offsets[offsets.length - 1] + Array.from(line).length)
  return byLine.map(edit => ({ ...edit, start: offsets[edit.start], end: offsets[edit.end] }))
}

function touches(a, b) {
  if (a.start === a.end && b.start === b.end) return a.start === b.start
  return a.start < b.end && b.start < a.end
}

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

const rowSchema = (/** @type {{ columns?: any, key?: any }} */ { columns, key }) => ({ columns, key })
const rowKey = (kind, key) => kind === 'rows' ? JSON.parse(key) : key

/**
 * Report entry changes, an explicit schema transition, or text splices in Unicode code-point offsets.
 * @returns {{ changes: any[], schema: any }}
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

function choose(base, mine, theirs, conflict) {
  if (equal(base, mine) || equal(mine, theirs)) return theirs
  if (equal(base, theirs)) return mine
  conflict()
  return theirs
}

function ancestorChanges(base, one, other, key) {
  if (key === '/') return null
  let path = key
  for (;;) {
    path = path.slice(0, path.lastIndexOf('/')) || '/'
    const before = item(base, path)
    const changed = item(other, path)
    if ((!changed.present && before.present || changed.present && changed.value?.kind !== 'dir') &&
      !equal(changed, before) && !equal(changed, item(one, path))) return path
    if (path === '/') return null
  }
}

/** Reconcile observations from one common ancestor. Conflicts preserve both choices; the candidate keeps the remote value at that location. */
export function reconcileSurface(base, mine, theirs) {
  const [a, m, t] = compatible(base, mine, theirs)
  const conflicts = []
  let data
  if (a.kind === 'text') {
    data = { text: mergeText(a.text, m.text, t.text, conflicts) }
  } else if (a.kind === 'rows' && ![m, t].every(side => equal(rowSchema(a), rowSchema(side)))) {
    const projection = value => ({ ...rowSchema(value), entries: value.entries })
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
        selected = { present: true, value: a.columns.map((column, i) => choose(prior.value[i], local.value[i], remote.value[i], () => {
          conflicts.push({ kind: 'field', key: id, column, base: prior.value[i], mine: local.value[i], theirs: remote.value[i] })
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
  return freeze(a.scope, { format: RECONCILIATION, basis: t, value, conflicts,
    ...(conflicts.length ? { ancestor: a, proposal: m } : {}) })
}

async function version(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Prepare an Operation from a live observation and an edit or conflict-free reconciliation. It authorizes no writes or effects. */
export async function planSurfaceChange(/** @type {{ id?: any, before?: any, after?: any, dependsOn?: any[] }} */ { id, before, after, dependsOn = [] }) {
  const current = restoreSurface(before)
  let target = after
  if (after?.format === RECONCILIATION) {
    if (!Array.isArray(after.conflicts) || after.conflicts.length) fail('unresolved reconciliation')
    if (!equal(current, restoreSurface(after.basis))) fail('reconciliation basis changed')
    target = after.value
  }
  const [a, b] = compatible(current, target)
  const diff = diffSurface(a, b)
  const qualify = (...parts) => JSON.stringify([a.resource, a.kind, ...parts])
  const reads = new Map()
  const writes = new Set()
  const remember = async (key, previous, write = false) => {
    if (!reads.has(key)) reads.set(key, previous.present ? await version(previous.value) : null)
    if (write) writes.add(key)
  }
  if (a.kind === 'rows' && (diff.schema || diff.changes.length)) {
    await remember(qualify('schema'), { present: true, value: rowSchema(a) }, diff.schema !== null)
  }
  if (a.kind === 'text' && diff.changes.length) await remember(qualify('text'), { present: true, value: a.text }, true)
  if (a.kind !== 'text') {
    for (const change of diff.changes) await remember(qualify('entry', change.key), change.before, true)
    if (a.kind === 'paths') {
      for (const change of diff.changes) {
        let parent = change.key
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

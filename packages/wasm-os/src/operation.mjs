// SPDX-License-Identifier: MIT
// Portable planning data, carried over from Chronolog's v2 operation plans (removed upstream with
// the v2 application stack). A plan describes work. Only a signed submission and the log's own
// inspection establish what actually happened.

const FORMAT = 'chronolog/operation/v1'

function record(value) {
  return typeof value === 'object' && value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

// Reject values that JSON would silently drop, coerce or invoke. Property order is stable even if
// the operation arrived through a different transport.
function snapshot(value, depth = 0) {
  if (depth > 64) throw TypeError('operation: depth exceeded')
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value
  const array = Array.isArray(value)
  if (!array && !record(value)) throw TypeError('operation: JSON data required')
  const keys = Object.keys(value)
  if (Reflect.ownKeys(value).length !== keys.length + Number(array) ||
    (array && (keys.length !== value.length || keys.some((key, i) => key !== String(i))))) {
    throw TypeError('operation: expected plain data')
  }
  const get = key => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field || !('value' in field)) throw TypeError('operation: expected data property')
    return snapshot(field.value, depth + 1)
  }
  return Object.freeze(array ? keys.map(get) : Object.fromEntries(keys.sort().map(key => [key, get(key)])))
}

const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 4096

/**
 * A frozen, canonical plan of one piece of work: `{ id, scope, basis, intent, reads, writes,
 * dependsOn, effects, format }`. Throws on data JSON would not keep or on a bad identity.
 */
export function operation(input) {
  if (!record(input)) throw TypeError('operation: expected an object')
  const { id, scope, basis, intent, reads = {}, writes = [], dependsOn = [], effects = [] } = input
  if ('format' in input && input.format !== FORMAT) throw TypeError('operation: invalid format')
  const copy = snapshot({ id, scope, basis, intent, reads, writes, dependsOn, effects, format: FORMAT })
  if (!identifier(id) || !identifier(scope) || !record(copy.reads) ||
    Object.entries(copy.reads).some(([k, v]) => !identifier(k) || (v !== null && !identifier(v))) ||
    [copy.writes, copy.dependsOn, copy.effects].some(list => !Array.isArray(list) || !list.every(identifier) || new Set(list).size !== list.length) ||
    copy.dependsOn.includes(id)) throw TypeError('operation: invalid identity or dependencies')
  return copy
}

/** A dependency graph describes a single speculative cut, never the log's ordering policy. */
export function planOperations(inputs) {
  const tasks = new Map()
  for (const input of inputs) {
    const task = operation(input)
    if (task.scope !== inputs[0]?.scope) throw Error('operation: mixed scopes')
    const existing = tasks.get(task.id)
    if (existing && JSON.stringify(existing) !== JSON.stringify(task)) throw Error('operation: id reused')
    tasks.set(task.id, task)
  }
  const waiting = new Map()
  const children = new Map()
  const ready = []
  for (const id of [...tasks.keys()].sort()) {
    const deps = tasks.get(id).dependsOn
    if (!deps.length) ready.push(id)
    waiting.set(id, deps.length)
    for (const dep of deps) {
      if (!tasks.has(dep)) throw Error('operation: missing dependency')
      const list = children.get(dep) ?? []
      list.push(id)
      children.set(dep, list)
    }
  }
  const ordered = []
  // Hold just the latest writer and readers since that write. Search ancestry only on
  // overlapping access, never store the transitive closure.
  const writers = new Map()
  const readers = new Map()
  const effects = new Set()
  for (const id of ready) {
    const task = tasks.get(id)
    const needed = new Map()
    for (const key of task.effects) {
      if (effects.has(key)) throw Error('operation: duplicate effect ' + key)
      effects.add(key)
    }
    const writes = new Set(task.writes)
    for (const key of new Set([...Object.keys(task.reads), ...task.writes])) {
      const writer = writers.get(key)
      if (writer !== undefined) needed.set(writer, key)
      const list = readers.get(key) ?? []
      if (writes.has(key)) {
        for (const reader of list) needed.set(reader, key)
        readers.delete(key)
        writers.set(key, id)
      } else {
        list.push(id)
        readers.set(key, list)
      }
    }
    if (needed.size) {
      const prior = new Set(task.dependsOn)
      for (const key of prior) {
        needed.delete(key)
        if (!needed.size) break
        for (const dep of tasks.get(key).dependsOn) prior.add(dep)
      }
      if (needed.size) throw Error('operation: unordered access to ' + needed.values().next().value)
    }
    ordered.push(task)
    for (const child of children.get(id) ?? []) {
      const count = waiting.get(child) - 1
      waiting.set(child, count)
      if (!count) ready.push(child)
    }
  }
  if (ordered.length !== tasks.size) throw Error('operation: dependency cycle')
  return Object.freeze(ordered)
}

/**
 * Three-way merge for independent fields and fixed-coordinate arrays only. Variable-length
 * sequences need an adapter with stable object identities. Conflict paths are JSON pointers;
 * callers keep the original proposal.
 */
export function mergeFields(base, mine, theirs) {
  const conflicts = []
  const absent = Symbol('missing')
  const equal = (a, b) => a === b || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b))
  function visit(b, m, t, path) {
    if (equal(m, t) || equal(b, m)) return t
    if (equal(b, t)) return m
    if (Array.isArray(b) && Array.isArray(m) && Array.isArray(t) && b.length === m.length && b.length === t.length) {
      return b.map((val, i) => visit(val, m[i], t[i], path + '/' + i))
    }
    if (record(b) && record(m) && record(t)) {
      const fields = []
      for (const k of [...new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)])].sort()) {
        const read = o => Object.hasOwn(o, k) ? o[k] : absent
        const merged = visit(read(b), read(m), read(t), path + '/' + k.replaceAll('~', '~0').replaceAll('/', '~1'))
        if (merged !== absent) fields.push([k, merged])
      }
      return Object.fromEntries(fields)
    }
    conflicts.push(path)
    return t
  }
  return { value: visit(snapshot(base), snapshot(mine), snapshot(theirs), ''), conflicts }
}

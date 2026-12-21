// SPDX-License-Identifier: MIT
// The OS's planning helpers (`@chronolog/wasm-os/operation`), ported with their tests from
// Chronolog's v2 peer session (operation-plan.test.ts and verify/operation-plan.test.ts).
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  compareSuccessors, invalidated, mergeFields, operation, operationStatus, planOperations,
} from '../packages/wasm-os/src/operation.mjs'

const op = (id, deps = []) => operation({ scope: 'editor', id, basis: 'a', intent: { command: id }, dependsOn: deps, writes: [id] })

// A seeded generator stands in for fast-check: the same cases on every run.
function random(seed) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

test('an operation snapshots immutable intent and rejects lossy inputs and ambiguous identities', () => {
  const intent = { value: [1] }
  const task = operation({ id: 'm', scope: 'a', basis: null, intent })
  intent.value.push(2)
  const kept = /** @type {any} */ (task.intent) // plain JSON of any shape
  assert.deepEqual(kept.value, [1])
  assert.equal(Object.isFrozen(kept.value), true)
  assert.equal(task.format, 'chronolog/operation/v1')
  for (const bad of [undefined, NaN, Infinity, new Date(), new Array(2)]) {
    assert.throws(() => operation({ ...task, intent: bad }), TypeError)
  }
  assert.throws(() => operation({ ...task, format: 'other' }), /invalid format/u)
  assert.throws(() => operation({ ...task, dependsOn: ['m'] }), /invalid identity/u)
  assert.throws(() => planOperations([task, operation({ ...task, intent: 2 })]), /id reused/u)
  assert.deepEqual(planOperations([task, task]).map(x => x.id), ['m'])
})

test('a plan orders dependencies, invalidates descendants and rejects cycles and undeclared hazards', () => {
  const build = operation({ ...op('build'), reads: { file: '1' } })
  const check = op('test', ['build'])
  const publish = op('publish', ['test'])
  const css = op('css')
  assert.deepEqual(planOperations([publish, check, css, build]).map(x => x.id), ['build', 'css', 'test', 'publish'])
  assert.deepEqual([...invalidated([publish, css, check, build], ['file'])].sort(), ['build', 'publish', 'test'])
  assert.throws(() => planOperations([check]), /missing/u)
  assert.throws(() => planOperations([op('x', ['y']), op('y', ['x'])]), /cycle/u)
  assert.throws(() => planOperations([build, op('file')]), /unordered/u)
  assert.throws(() => planOperations([op('a'), operation({ ...op('b'), scope: 'other' })]), /mixed scopes/u)
})

test('a status tells provisional acceptance from settlement and checks the requested identity', () => {
  const task = op('x')
  const receipt = { operationId: task.id, applicationId: task.scope, finalized: false, excluded: false, materialized: { outcome: /** @type {'accepted'} */ ('accepted') } }
  assert.equal(operationStatus(task, null), 'unknown')
  assert.equal(operationStatus(task, { ...receipt, materialized: null }), 'pending')
  assert.equal(operationStatus(task, receipt), 'provisional')
  assert.equal(operationStatus(task, { ...receipt, finalized: true }), 'accepted')
  assert.equal(operationStatus(task, { ...receipt, finalized: true, materialized: { outcome: 'rejected' } }), 'rejected')
  assert.equal(operationStatus(task, { ...receipt, applicationId: 'other' }), 'unknown')
  assert.equal(operationStatus(task, { ...receipt, excluded: true }), 'excluded')
})

test('a recorded conflict cannot release an effect, even at finality', () => {
  const identity = { scope: 'app', id: 'save', author: 'alice', opId: 'original' }
  const receipt = { applicationId: 'app', operationId: 'save', author: 'alice', opId: 'original', excluded: false,
    finalized: true, materialized: { outcome: /** @type {'accepted'} */ ('accepted'), conflictRecorded: true } }
  assert.equal(operationStatus(identity, receipt), 'conflicted')
  assert.equal(operationStatus(identity, { ...receipt, author: 'bob' }), 'unknown')
  assert.equal(operationStatus(identity, { ...receipt, opId: 'other' }), 'unknown')
})

test('a merge keeps disjoint fields but reports conflicting values and deletion boundaries', () => {
  const base = { a: 1, b: [1, 2], c: { n: 1 }, 'x/y': 0 }
  const mine = { a: 2, b: [2, 2], 'x/y': 1 }
  const theirs = { a: 1, b: [1, 3], c: { n: 2 }, 'x/y': 2 }
  assert.deepEqual(mergeFields(base, mine, theirs), { value: { a: 2, b: [2, 3], c: { n: 2 }, 'x/y': 2 }, conflicts: ['/c', '/x~1y'] })
  assert.deepEqual(mergeFields(base, mine, base).value, mine)
  assert.deepEqual(mergeFields([1], [], [2]).conflicts, [''])
})

test('a plan rejects duplicate effects and requires dependencies across intermediate readers', () => {
  const write = op('file')
  const read = operation({ ...op('read', ['file']), reads: { file: 'a' }, effects: ['mail.1'] })
  const save = operation({ ...op('save', ['file']), writes: ['file'] })
  assert.throws(() => planOperations([read, write, save]), /unordered/u)
  assert.equal(planOperations([read, write, operation({ ...save, dependsOn: ['read'] })]).length, 3)
  assert.throws(() => planOperations([read, write, operation({ ...op('other'), effects: read.effects })]), /duplicate effect/u)
})

test('a successor comparison stops at the first differing step even when the state matches', async () => {
  const observed = '0'.repeat(64)
  const steps = [{ label: 'open' }, { label: 'save' }, { label: 'close' }]
  const calls = []
  const report = await compareSuccessors(steps, observed, async (side, step) => {
    calls.push(step.label)
    return { result: 'accepted', observed, effects: step.label === 'save' && side === 'checkpoint' ? ['upload'] : [] }
  })
  assert.deepEqual(calls, ['open', 'open', 'save', 'save'])
  assert.deepEqual(report.checks, ['open'])
  assert.equal(report.mismatch?.label, 'save')
  assert.deepEqual(await compareSuccessors(steps, observed, async () => ({ result: 'accepted', observed })), { checks: ['open', 'save', 'close'] })
  const moved = await compareSuccessors([{ label: 'bad', rejection: 'nope' }], observed, async () => ({ result: 'rejected', observed: '1'.repeat(64) }))
  assert.equal(moved.mismatch?.label, 'bad', 'a rejected step that changed the state is a mismatch')
  await assert.rejects(compareSuccessors([], observed, async () => ({ result: 'accepted', observed })))
})

test('invalidation matches a fixed-point oracle across delivery order, duplicates and gaps', () => {
  const next = random(12581)
  for (let run = 0; run < 160; run++) {
    const seed = Array.from({ length: Math.floor(next() * 46) }, () => Math.floor(next() * 1000))
    const tasks = seed.map((n, i) => operation({
      id: String(i), scope: 'log', basis: null, intent: n,
      reads: { [String(n % 7)]: String(i) }, writes: ['out/' + i],
      dependsOn: i ? [String(n % i)] : [],
    }))
    const expected = new Set(['2'])
    for (let pass = 0; pass <= seed.length; pass++) {
      for (let i = 0; i < seed.length; i++) {
        const n = seed[i]
        if (n % 7 === 0 || (i && expected.has(String(n % i)))) expected.add(String(i))
      }
    }
    const delivered = [...tasks, ...tasks].reverse()
    assert.deepEqual(invalidated(delivered, ['0'], ['2']), expected)
    const order = planOperations(delivered).map(t => t.id)
    assert.deepEqual(order, planOperations(tasks).map(t => t.id))
    for (const task of tasks) for (const dep of task.dependsOn) assert.ok(order.indexOf(dep) < order.indexOf(task.id))
  }
})

test('a merge matches independent fixed-cell assignments, including collisions', () => {
  const next = random(19067)
  const int = () => Math.floor(next() * 7) - 3
  for (let run = 0; run < 400; run++) {
    const rows = Array.from({ length: Math.floor(next() * 12) }, () => [int(), int(), int()])
    const [base, mine, theirs] = [0, 1, 2].map(i => rows.map(row => row[i]))
    const value = rows.map(([b, m, t]) => b === t ? m : t)
    const conflicts = rows.flatMap(([b, m, t], i) => new Set([b, m, t]).size === 3 ? ['/' + i] : [])
    assert.deepEqual(mergeFields(base, mine, theirs), { value, conflicts })
  }
})

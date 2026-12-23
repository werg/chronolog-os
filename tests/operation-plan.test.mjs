// SPDX-License-Identifier: MIT
// The OS's planning helpers (`@chronolog/wasm-os/operation`).
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  invalidated, mergeFields, operation, operationStatus, planOperations,
} from '../packages/wasm-os/src/operation.mjs'

const op = (id, deps = []) => operation({ scope: 'editor', id, basis: 'a', intent: { command: id }, dependsOn: deps, writes: [id] })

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
  assert.throws(() => planOperations([write, operation({ ...write, intent: 'another' })]), /id reused/u, 'a retry keeps its intent')
})

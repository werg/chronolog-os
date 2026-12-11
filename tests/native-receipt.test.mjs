// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import projection from '../experiments/linux-reentry/kernel-reentry-receipt.mjs'

test('only the exact completed prefix on the original log may release a receipt', () => {
  const config = { logId: 'original', topic: 'vm/demo', definition: 'program', maxTransitions: 3 }
  const input = { query: 'intention', arguments: { effectId: 'receipt' } }
  const state = { definition: config.definition, sequence: 3, stateRef: 'post', predecessor: 'prior' }
  const receipt = { id: 'receipt', topic: config.topic, payload: { ...state, logId: config.logId } }
  const done = { ...state, status: 'runnable', completion: receipt }
  const read = output => projection.query(null, input, { config, logId: config.logId,
    topic(name) { assert.equal(name, config.topic); return output } })
  assert.deepEqual(read(done), receipt)
  assert.equal(read({ ...done, status: 'cancelled' }), null, 'cancelled receipt')
  assert.equal(read({ ...done, completion: { ...receipt, id: 'another' } }), null, 'receipt id')
  assert.equal(read({ ...done, completion: { ...receipt, topic: 'vm/other' } }), null, 'receipt topic')
  for (const [key, value] of Object.entries({
    logId: 'other', definition: 'another', sequence: 2, stateRef: 'outdated', predecessor: 'stale',
  })) {
    const payload = { ...receipt.payload, [key]: value }
    assert.equal(read({ ...done, completion: { ...receipt, payload } }), null, 'mismatched ' + key)
  }
  for (const payload of [null, undefined, {}]) {
    assert.equal(read({ ...done, completion: { ...receipt, payload } }), null, 'missing receipt fields')
  }
  for (const sequence of [-1, 0, 1.5, 1, 2, 3, 4]) {
    const completion = { ...receipt, payload: { ...receipt.payload, sequence } }
    const output = { ...done, sequence, completion }
    assert.deepEqual(read(output), sequence === 3 ? completion : null, 'runnable horizon')
    assert.deepEqual(read({ ...output, status: 'terminated' }), Number.isInteger(sequence) && sequence > 0 && sequence <= 3 ? completion : null, 'terminated horizon')
  }
})

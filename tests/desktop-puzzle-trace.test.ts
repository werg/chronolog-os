import assert from 'node:assert/strict'
import test from 'node:test'
import { puzzleCheckpoint } from '../scripts/desktop-apps/puzzle-checkpoint.ts'
import { puzzleTrace } from '../scripts/desktop-apps/puzzle-trace.ts'

// The builder writes these functions into each puzzle's page as their source text
const shipped = <F>(fn: F): F => new Function(`return (${String(fn)})`)() as F

test('a shipped puzzle trace names a menu move without anything from its module', () => {
  const state = { save: 'STATEPOS:1:1\nDESC :1:a\n', text: '' }
  const chosen: string[] = []
  const tracing = shipped(puzzleTrace)({
    name: 'Fifteen', ready: () => true, read: () => state, click: () => {}, menu: action => { chosen.push(action) }, key: () => {},
  })
  tracing.perform(['menu', 'new'])
  assert.deepEqual(chosen, ['new'])
  assert.equal(typeof shipped(puzzleCheckpoint), 'function')
})

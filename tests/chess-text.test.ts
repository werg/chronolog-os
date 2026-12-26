// SPDX-License-Identifier: MIT
// The Chess app's typed moves (scripts/desktop-apps/chess-text.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { findMove } from '../scripts/desktop-apps/chess-text.ts'

test('a typed move finds the legal move, in any common spelling, and nothing else', () => {
  // chess.js verbose moves from a position where White can castle, capture with check and promote
  const moves = [
    { san: 'e4', lan: 'e2e4' }, { san: 'Nf3', lan: 'g1f3' }, { san: 'Nxe5+', lan: 'f3e5' },
    { san: 'O-O', lan: 'e1g1' }, { san: 'e8=Q#', lan: 'e7e8q' }, { san: 'e8=N', lan: 'e7e8n' },
    { san: 'Bc4', lan: 'f1c4' }, { san: 'bxc4', lan: 'b3c4' },
  ]
  const lan = (typed: string) => findMove(moves, typed)?.lan ?? null
  assert.equal(lan('e4'), 'e2e4')
  assert.equal(lan(' nf3 '), 'g1f3')
  assert.equal(lan('Ne5'), 'f3e5', 'without the capture sign and check')
  assert.equal(lan('Nxe5+'), 'f3e5')
  assert.equal(lan('0-0'), 'e1g1')
  assert.equal(lan('e8Q'), 'e7e8q')
  assert.equal(lan('e7e8n'), 'e7e8n')
  assert.equal(lan('e2e4'), 'e2e4')
  assert.equal(lan('o-o'), 'e1g1')
  assert.equal(lan('Bc4'), 'f1c4')
  assert.equal(lan('bxc4'), 'b3c4')
  assert.equal(lan('bc4'), 'b3c4', 'a lower-case b is the pawn, as SAN writes it')
  assert.equal(lan('BC4'), null, 'ambiguous between the bishop and the pawn')
  assert.equal(lan('e5'), null, 'not legal here')
  assert.equal(lan('O-O-O'), null)
  assert.equal(lan(''), null)
})

// SPDX-License-Identifier: MIT
// The Chess app's board and moves in words for screen readers (scripts/desktop-apps/chess-text.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { boardText, findMove, moveText, piecesOf, plyColor } from '../scripts/desktop-apps/chess-text.mjs'

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'

test('the start position, piece by piece', () => {
  assert.equal(boardText(START),
    'White: king e1, queen d1, rooks a1 and h1, bishops c1 and f1, knights b1 and g1, pawns a2, b2, c2, d2, e2, f2, g2 and h2. ' +
    'Black: king e8, queen d8, rooks a8 and h8, bishops c8 and f8, knights b8 and g8, pawns a7, b7, c7, d7, e7, f7, g7 and h7.')
})

test('an endgame, and a position that is not a FEN is refused', () => {
  assert.equal(boardText('8/8/8/4k3/8/8/4P3/4K3 b - - 0 60'), 'White: king e1, pawn e2. Black: king e5.')
  assert.deepEqual(piecesOf('8/8/8/8/8/8/8/K6k w - - 0 1'), { w: { k: ['a1'] }, b: { k: ['h1'] } })
  assert.throws(() => piecesOf('8/8/8 w - - 0 1'), /Not a FEN/)
  assert.throws(() => piecesOf('9/8/8/8/8/8/8/8 w - - 0 1'), /Not a FEN/)
  assert.throws(() => piecesOf('x7/8/8/8/8/8/8/8 w - - 0 1'), /Not a FEN/)
})

test('moves in words: pawn, capture, check, mate, castling, promotion', () => {
  assert.equal(moveText({ san: 'e4', uci: 'e2e4' }, 'w'), 'White pawn e2 to e4.')
  assert.equal(moveText({ san: 'Nxf6+', uci: 'g8f6' }, 'b'), 'Black knight g8 takes on f6, check.')
  assert.equal(moveText({ san: 'Qxf7#', uci: 'h5f7' }, 'w'), 'White queen h5 takes on f7, checkmate.')
  assert.equal(moveText({ san: 'O-O', uci: 'e1g1' }, 'w'), 'White castles kingside.')
  assert.equal(moveText({ san: 'O-O-O+', uci: 'e8c8' }, 'b'), 'Black castles queenside, check.')
  assert.equal(moveText({ san: 'exd8=Q', uci: 'e7d8q' }, 'w'), 'White pawn e7 takes on d8, promotes to queen.')
  assert.equal(plyColor('w', 0), 'w')
  assert.equal(plyColor('w', 3), 'b')
  assert.equal(plyColor('b', 0), 'b')
})

test('a typed move finds the legal move, in any common spelling, and nothing else', () => {
  // chess.js verbose moves from a position where White can castle, capture with check and promote
  const moves = [
    { san: 'e4', lan: 'e2e4' }, { san: 'Nf3', lan: 'g1f3' }, { san: 'Nxe5+', lan: 'f3e5' },
    { san: 'O-O', lan: 'e1g1' }, { san: 'e8=Q#', lan: 'e7e8q' }, { san: 'e8=N', lan: 'e7e8n' },
    { san: 'Bc4', lan: 'f1c4' }, { san: 'bxc4', lan: 'b3c4' },
  ]
  const lan = typed => findMove(moves, typed)?.lan ?? null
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

test('the Chess page reads the board and announces the last move', () => {
  const view = readFileSync(new URL('../scripts/desktop-apps/chess-view.mjs', import.meta.url), 'utf8')
  const page = readFileSync(new URL('../scripts/desktop-apps/chess.mjs', import.meta.url), 'utf8')
  assert.match(view, /\$\('#board-text'\)\.textContent = boardText\(fen\)/)
  assert.match(view, /\$\('#last-move'\)\.textContent = last \? moveText\(last, plyColor\(/)
  assert.match(view, /findMove\(game\.moves\(\{ verbose: true \}\), event\.target\.value\)/)
  assert.match(page, /<input id="move-entry"/)
  assert.match(page, /<section class="board-wrap" aria-label="Board">/)
  assert.match(page, /<p id="last-move" class="sr-only" role="status"><\/p>/)
})

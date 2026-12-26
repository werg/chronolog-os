// SPDX-License-Identifier: MIT
// The Desktop Chess game: the shared lens document, canonical PGN, legality,
// concurrent moves on one position, history labels and engine-move replay (with a stub search here;
// desktop-chess-engine.test.ts runs the pinned Stockfish build).
import test from 'node:test'
import assert from 'node:assert/strict'
import * as chess from '../scripts/desktop-apps/chess-game.ts'
import { present } from './present.ts'

type GameState = ReturnType<typeof chess.newGame>
type GameDoc = ReturnType<typeof chess.gameDocument>

const play = (state: GameState, ...moves: string[]) => moves.reduce((s, uci) => chess.playMove(s, uci), state)
const engineMove = (state: GameState, uci: string, nodes = 100000) => chess.playMove(state, uci, { nodes, hash: 16 })

test('a game saves as canonical PGN and restores to the same document and identities', () => {
  let state = chess.newGame('two-knights', { engineSide: 'black', engineNodes: 20000 })
  state = play(engineMove(state, 'd7d5', 20000), 'e4d5')
  const pgn = chess.serializePgn(state)
  assert.match(pgn, /^\[Event "Chronolog Desktop game"\]\n/)
  assert.match(pgn, /\[Black "Stockfish 19 lite \(20000 nodes\)"\]/)
  assert.match(pgn, /\n\n1\. e4 e5 2\. Nf3 Nc6 3\. Bc4 Nf6 4\. Ng5 d5 \{\[%engine stockfish-19-lite-single@ee4f115bdb2d nodes=20000 hash=16\]\} 5\. exd5 \*\n$/)
  const restored = chess.parsePgn(pgn)
  assert.deepEqual(restored, state)
  assert.equal(chess.serializePgn(restored), pgn)
  assert.deepEqual(chess.view(restored).ids, chess.view(state).ids)

  // A start position other than the standard one, with Black to move.
  const custom = { ...chess.newGame('start'), start: '4k3/8/8/8/8/8/4P3/4K3 b - - 0 40' }
  const ended = play(custom, 'e8d7', 'e2e4')
  const text = chess.serializePgn(ended)
  assert.match(text, /\[SetUp "1"\]\n\[FEN "4k3\/8\/8\/8\/8\/8\/4P3\/4K3 b - - 0 40"\]/)
  assert.match(text, /\n\n40\.\.\. Kd7 41\. e4 \*\n$/)
  assert.deepEqual(chess.parsePgn(text), ended)

  // A decisive game records its result in the tag and the movetext.
  const mate = play(chess.newGame('start'), 'f2f3', 'e7e5', 'g2g4', 'd8h4')
  assert.match(chess.serializePgn(mate), /\[Result "0-1"\][\s\S]*2\. g4 Qh4# 0-1\n$/)
})

test('restore refuses a PGN that is not a legal canonical game', () => {
  const pgn = chess.serializePgn(play(chess.newGame('start'), 'e2e4', 'e7e5'))
  for (const [name, text] of [
    ['an illegal move', pgn.replace('1. e4 e5 *', '1. e4 e5 2. Nf6 *')],
    ['two moves for one side, as a blind text merge of two futures makes', pgn.replace('1. e4 e5 *', '1. e4 e5 2. Nf3 Nc3 *')],
  ]) assert.throws(() => chess.parsePgn(present(text)), /chess game|Illegal move|Unknown engine/, name)
})

test('the shared document lists tags by name and moves by ply, and reopens only as the same legal game', () => {
  const state = play(engineMove(chess.newGame('two-knights', { engineSide: 'black' }), 'd7d5'), 'e4d5')
  const doc = chess.gameDocument(state)
  assert.deepEqual(doc.headers.map(item => item.name),
    ['Black', 'Date', 'Engine', 'EngineNodes', 'Event', 'Opening', 'OpeningId', 'Result', 'Round', 'Site', 'White'])
  const ids = chess.view(state).ids
  assert.deepEqual(doc.moves.at(-2), { ply: 8, id: ids[8], uci: 'd7d5', san: 'd5',
    engine: { build: chess.engineBuild, nodes: 100000, hash: 16 } })
  assert.deepEqual(doc.moves.at(-1), { ply: 9, id: ids[9], uci: 'e4d5', san: 'exd5' })
  // The lens adds its description; reopening ignores it and checks the rest.
  const stored = JSON.parse(JSON.stringify({ ...doc, type: 'chess', version: 1, keyed: {} }))
  assert.deepEqual(chess.gameFromDocument(stored), state)

  const mainLine = chess.gameDocument(play(chess.newGame('two-knights'), 'd7d5'))
  // Bob's 2…Nc6 on 1.e4 e5 2.Nf3, merged after Ada replaced 1…e5 with 1…e6.
  const bob = chess.gameDocument(play(chess.newGame('start'), 'e2e4', 'e7e5', 'g1f3', 'b8c6'))
  const ada = chess.gameDocument(play(chess.newGame('start'), 'e2e4', 'e7e6', 'g1f3'))
  const edit = (base: GameDoc, change: (copy: GameDoc) => void) => { const copy = structuredClone(base); change(copy); return copy }
  for (const [name, bad] of ([
    ['a legal move added on a line that changed underneath it', { ...ada, moves: [...ada.moves, present(bob.moves[3])] }],
    ['an illegal move', edit(mainLine, d => { present(d.moves[7]).uci = 'd7d4' })],
  ] as [string, GameDoc][])) assert.throws(() => chess.gameFromDocument(bad), /chess game|Illegal move|missing|Unknown engine/, name)
})

test('of two moves made on one position exactly one joins the game; the other is kept for a fork', async () => {
  // Alice plays against the engine; Bob, in the same shared window, moves at the same time.
  const position = chess.newGame('two-knights', { engineSide: 'white' })
  const alice: chess.ChessAction[] = [{ type: 'move', uci: 'd7d5' }]
  const bob: chess.ChessAction[] = [{ type: 'move', uci: 'f8c5' }]
  const aliceCommand = chess.commandFor(position, alice)
  const bobCommand = present(chess.commandFor(position, bob))
  assert.deepEqual(aliceCommand, ['chess', chess.view(position).position, 'm:d7d5:b'], 'a hand move names the side it is for')
  assert.equal(aliceCommand[1], bobCommand[1], 'both name the position they were made from')

  // The Desktop orders Alice's move first, then her browser's engine reply.
  let head = await chess.performCommand(position, aliceCommand)
  head = engineMove(head, 'e4d5')
  await assert.rejects(chess.performCommand(head, bobCommand), /made from another position/,
    'a move made from another position is refused')

  // Bob's move still applies to the position it names: "Keep on a fork".
  const fork = await chess.performCommand(position, bobCommand)
  assert.equal(present(fork.moves.at(-1)).san, 'Bc5')
  assert.notEqual(chess.view(fork).position, chess.view(head).position)
  assert.equal(chess.lineIds(fork.start, fork.moves)[7], chess.lineIds(head.start, head.moves)[7], 'shared moves keep their identity')

  // A settings change names no position, so it commutes with moves.
  const setting = chess.commandFor(position, [{ type: 'side', side: 'both' }])
  assert.deepEqual(setting, ['chess', null, 's:both'])
  assert.equal((await chess.performCommand(head, setting)).engineSide, 'both')
})

test('an engine move replays only when the same search finds the same move', async () => {
  const position = chess.newGame('two-knights')
  const command = chess.commandFor(position, [{ type: 'engine', uci: 'd7d5', nodes: 20000, hash: 16 }])
  const requests: unknown[] = []
  const search = (answer: Awaited<ReturnType<chess.ChessSearchFn>>): chess.ChessSearchFn => async (request) => { requests.push(request); return answer }
  const next = await chess.performCommand(position, command, { search: search('d7d5') })
  assert.deepEqual(requests[0], { start: chess.STANDARD_START, moves: position.moves.map(m => m.uci), nodes: 20000, hash: 16 })
  assert.deepEqual(next.moves.at(-1), { uci: 'd7d5', san: 'd5', engine: { build: chess.engineBuild, nodes: 20000, hash: 16 } })
  await assert.rejects(chess.performCommand(position, command, { search: search('f8c5') }),
    /The engine plays Bc5 here, not d5\./, 'an engine move the search does not reproduce is refused')
  await assert.rejects(chess.performCommand(position, command), /No engine/)
})

test('an engine move carries the search\'s depth, score and line, and replays only when the search reports them again', async () => {
  const position = chess.newGame('two-knights')
  const analysis = { depth: 14, score: 'cp-34', pv: ['d7d5', 'e4d5', 'c6a5'] }
  const action: chess.ChessAction = { type: 'engine', uci: 'd7d5', nodes: 20000, hash: 16, ...analysis }
  const command = chess.commandFor(position, [action])
  assert.deepEqual(command, ['chess', chess.view(position).position, 'e:d7d5:20000:16:14:cp-34:d7d5.e4d5.c6a5'])
  assert.deepEqual(chess.parseStep(command[2]), action)

  const search = (answer: Awaited<ReturnType<chess.ChessSearchFn>>): chess.ChessSearchFn => async () => answer
  const next = await chess.performCommand(position, command, { search: search({ uci: 'd7d5', analysis }) })
  assert.deepEqual(present(next.moves.at(-1)).engine, { build: chess.engineBuild, nodes: 20000, hash: 16, ...analysis })
  for (const [name, other, message] of ([
    ['another score', { ...analysis, score: 'cp-35' }, /analysis here differs: depth 14, −0\.35, d7d5 e4d5 c6a5, not depth 14, −0\.34/],
  ] as [string, typeof analysis, RegExp][])) await assert.rejects(chess.performCommand(position, command, { search: search({ uci: 'd7d5', analysis: other }) }), message, name)
  await assert.rejects(chess.performCommand(position, command, { search: search({ uci: 'f8c5', analysis }) }),
    /The engine plays Bc5 here, not d5\./, 'the move is still checked first')

  // The analysis is saved with the move in PGN and in the shared document, and reopens as itself.
  const pgn = chess.serializePgn(next)
  assert.match(pgn, /4\. Ng5 d5 \{\[%engine stockfish-19-lite-single@ee4f115bdb2d nodes=20000 hash=16 depth=14 score=cp-34 pv=d7d5,e4d5,c6a5\]\} \*\n$/)
  assert.deepEqual(chess.parsePgn(pgn), next)
  const doc = JSON.parse(JSON.stringify(chess.gameDocument(next)))
  assert.deepEqual(chess.gameFromDocument(doc), next)
  // A line that is not legal from the position, or a malformed score, is refused.
  assert.throws(() => chess.parsePgn(pgn.replace('pv=d7d5,e4d5,c6a5', 'pv=d7d5,e4d5,c6a6')), /illegal line|chess game/,
    'a line that is not legal from the position is refused')
  assert.throws(() => chess.gameFromDocument({ ...doc, moves: doc.moves.map((m: GameDoc['moves'][number], i: number) => i === 7 ? { ...m, engine: { ...m.engine, pv: ['e2e4'] } } : m) }),
    /illegal line/, 'a line that is not legal from the position is refused')
  assert.throws(() => chess.playMove(position, 'd7d5', { nodes: 1, hash: 16, ...analysis, score: 'cp+3' }), /Invalid engine analysis/)
  assert.throws(() => chess.parseStep('e:d7d5:20000:16:14:pawns:d7d5'), /Unknown chess step/)

  // What a re-run in this browser finds, as the Verify badge shows it.
  const move = present(next.moves.at(-1))
  assert.equal(chess.compareSearch(move, { uci: 'd7d5', analysis }), 'reproduced')
  assert.equal(chess.compareSearch(move, { uci: 'd7d5', analysis: { ...analysis, score: 'cp-33' } }), 'differs',
    'a re-run with another analysis is not reproduced')
  assert.equal(chess.compareSearch(move, { uci: 'f8c5', analysis }), 'differs')
  assert.equal(chess.compareSearch({ ...move, engine: { build: chess.engineBuild, nodes: 20000, hash: 16 } }, 'd7d5'), 'reproduced',
    'a record without analysis checks its move only')
})

test('a hand move names the side to move; replaying it for the other side is refused', async () => {
  const position = chess.newGame('two-knights')
  const both = present(chess.commandFor(position, [{ type: 'move', uci: 'd7d5' }, { type: 'move', uci: 'e4d5' }]))
  assert.deepEqual(both.slice(2), ['m:d7d5:b', 'm:e4d5:w'])
  assert.deepEqual(chess.parseStep('m:d7d5:b'), { type: 'move', uci: 'd7d5', as: 'b' })
  assert.equal(present((await chess.performCommand(position, both)).moves.at(-1)).san, 'exd5')
  const lie = ['chess', chess.view(position).position, 'm:d7d5:w']
  await assert.rejects(chess.performCommand(position, lie), /made for the other side/, 'a move claimed for the side not to move is refused')
})

// A browser's check of an engine move ("reproduced", "ran here") is local knowledge kept in a map.
// It vouches for what was checked: the line (position and move), the engine build and settings, and
// the analysis that was signed. The line's id alone is not that: the same line searched again with
// other settings reports another analysis, and nothing here ran that search.
test('a browser\'s check of an engine move is kept for the search it ran, and for no other', () => {
  const position = chess.newGame('two-knights')
  const analysis = { depth: 14, score: 'cp-34', pv: ['d7d5', 'e4d5', 'c6a5'] }
  const made = (uci: string, settings: Record<string, unknown>) => chess.playMove(position, uci, { nodes: 20000, hash: 16, ...settings })
  const [checkedRaw] = chess.engineMoves(made('d7d5', analysis))
  const checked = present(checkedRaw)
  assert.equal(present(chess.engineMoves(made('d7d5', analysis))[0]).key, checked.key, 'the same search is the same check')
  assert.equal(chess.checkKey(checked.id, present(made('d7d5', analysis).moves.at(-1))), checked.key)
  for (const [name, settings] of ([
    ['another score', { ...analysis, score: 'cp-33' }],
    ['another depth', { ...analysis, depth: 15 }],
    ['another line', { ...analysis, pv: ['d7d5', 'e4d5', 'f6d5'] }],
    ['another strength', { ...analysis, nodes: 100000 }],
    ['another hash', { ...analysis, hash: 32 }],
    ['another build', { ...analysis, build: 'stockfish-other-build' }],
    ['no analysis', {}],
  ] as [string, Record<string, unknown>][])) {
    const other = present(chess.engineMoves(made('d7d5', settings))[0])
    assert.equal(other.id, checked.id, name + ': the line is the same, so its id cannot tell the searches apart')
    assert.notEqual(other.key, checked.key, name + ': a check of one search does not vouch for the other')
  }
  assert.notEqual(present(chess.engineMoves(made('f8c5', analysis))[0]).key, checked.key, 'another move is another check')
})

test('an engine move signed elsewhere counts as verified only after this browser re-runs it', () => {
  const move = present(engineMove(chess.newGame('two-knights'), 'd7d5').moves.at(-1))
  assert.deepEqual(chess.engineEvidence(move, undefined).attestation, { claimed: 1 })
  assert.deepEqual(chess.engineEvidence(move, 'reproduced').attestation, { verified: 1 })
  assert.deepEqual(chess.engineEvidence(move, 'differs').attestation, { overturned: 1 })
})

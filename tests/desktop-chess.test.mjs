// SPDX-License-Identifier: MIT
// The Desktop Chess game: the shared lens document, canonical PGN, legality,
// concurrent moves on one position, history labels and engine-move replay (with a stub search here;
// desktop-chess-engine.test.mjs runs the pinned Stockfish build).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as chess from '../scripts/desktop-apps/chess-game.mjs'
import { style } from '../scripts/desktop-apps/chess.mjs'
import { contrast, declarations } from './contrast.mjs'
import { present } from './present.mjs'

const play = (state, ...moves) => moves.reduce((s, uci) => chess.playMove(s, uci), state)
const engineMove = (state, uci, nodes = 100000) => chess.playMove(state, uci, { nodes, hash: 16 })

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
    ['a wrong result', pgn.replace('1. e4 e5 *', '1. e4 e5 1-0')],
    ['a malformed engine record', pgn.replace('e5 *', 'e5 {[%engine stockfish nodes=1 hash=16]} *')],
    ['a free comment', pgn.replace('e5 *', 'e5 {a good move} *')],
    ['non-canonical spacing', pgn.replace('1. e4', '1.e4')],
    ['an unknown setting', pgn.replace('[Engine "none"]', '[Engine "sometimes"]')],
    ['a missing tag', pgn.replace('[Round "-"]\n', '')],
  ]) assert.throws(() => chess.parsePgn(text), /chess game|Illegal move|Unknown engine/, name)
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
  const rival = chess.gameDocument(play(chess.newGame('two-knights'), 'f8c5'))
  // Bob's 2…Nc6 on 1.e4 e5 2.Nf3, merged after Ada replaced 1…e5 with 1…e6.
  const bob = chess.gameDocument(play(chess.newGame('start'), 'e2e4', 'e7e5', 'g1f3', 'b8c6'))
  const ada = chess.gameDocument(play(chess.newGame('start'), 'e2e4', 'e7e6', 'g1f3'))
  const edit = (base, change) => { const copy = structuredClone(base); change(copy); return copy }
  for (const [name, bad] of [
    ['a missing ply', edit(doc, d => d.moves.splice(3, 1))],
    ['a legal move added on a line that changed underneath it', { ...ada, moves: [...ada.moves, bob.moves[3]] }],
    ['a move whose id names another line', edit(mainLine, d => { d.moves[7].id = rival.moves[7].id })],
    ['an illegal move', edit(mainLine, d => { d.moves[7].uci = 'd7d4' })],
    ['a SAN that does not match the move', edit(mainLine, d => { d.moves[7].san = 'Bc5' })],
    ['an engine record without its build', edit(doc, d => { delete d.moves[7].engine.build })],
    ['a stale result tag', edit(doc, d => { d.headers.find(h => h.name === 'Result').value = '1-0' })],
    ['a stale player tag', edit(doc, d => { d.headers.find(h => h.name === 'Black').value = 'Black' })],
    ['an unknown tag', edit(doc, d => { d.headers.push({ name: 'Annotator', value: 'x' }) })],
    ['an unknown setting', edit(doc, d => { d.headers.find(h => h.name === 'Engine').value = 'sometimes' })],
  ]) assert.throws(() => chess.gameFromDocument(bad), /chess game|Illegal move|missing|Unknown engine/, name)
})

test('an illegal move is refused and leaves the game unchanged', () => {
  const state = chess.newGame('two-knights')
  const before = chess.serializePgn(state)
  assert.throws(() => chess.playMove(state, 'e8e6'), /^Error: Illegal move\.$/)
  assert.throws(() => chess.playMove(state, 'e2e4'), /Illegal move/, 'a White move on Black’s turn')
  assert.throws(() => chess.playMove(state, 'e7e5x'), /Illegal move/)
  assert.equal(chess.serializePgn(state), before)
  const promotion = { ...chess.newGame('start'), start: '8/4P1k1/8/8/8/8/6K1/8 w - - 0 1' }
  assert.throws(() => chess.playMove(promotion, 'e7e8'), /Illegal move/, 'a promotion must name its piece')
  assert.equal(chess.playMove(promotion, 'e7e8n').moves[0].san, 'e8=N+')
  const mate = play(chess.newGame('start'), 'f2f3', 'e7e5', 'g2g4', 'd8h4')
  assert.throws(() => chess.playMove(mate, 'a2a3'), /The game is over/)
})

test('of two moves made on one position exactly one joins the game; the other is kept for a fork', async () => {
  // Alice plays against the engine; Bob, in the same shared window, moves at the same time.
  const position = chess.newGame('two-knights', { engineSide: 'white' })
  const alice = [{ type: 'move', uci: 'd7d5' }]
  const bob = [{ type: 'move', uci: 'f8c5' }]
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
  assert.equal(fork.moves.at(-1).san, 'Bc5')
  assert.notEqual(chess.view(fork).position, chess.view(head).position)
  assert.equal(chess.lineIds(fork.start, fork.moves)[7], chess.lineIds(head.start, head.moves)[7], 'shared moves keep their identity')

  // A settings change names no position, so it commutes with moves.
  const setting = chess.commandFor(position, [{ type: 'side', side: 'both' }])
  assert.deepEqual(setting, ['chess', null, 's:both'])
  assert.equal((await chess.performCommand(head, setting)).engineSide, 'both')
})

test('history labels name the moves, the engine and the settings', () => {
  const position = play(chess.newGame('start'), 'e2e4', 'e7e5', 'f1c4', 'g8f6', 'g1f3', 'f6e4')
  const actions = [{ type: 'engine', uci: 'c4f7', nodes: 100000, hash: 16 }]
  assert.equal(chess.describeActions(position, actions), 'Engine: Bxf7+')
  assert.equal(chess.scopeOf(position, actions), 'Chess game · move 4, White to play')
  assert.deepEqual(chess.commandFor(position, actions), ['chess', chess.view(position).position, 'e:c4f7:100000:16'])
  const start = chess.newGame('start')
  assert.equal(chess.describeActions(start, [{ type: 'move', uci: 'e2e4' }]), 'e4')
  assert.equal(chess.describeActions(play(start, 'e2e4', 'e7e5'), [{ type: 'move', uci: 'g1f3' }]), 'Nf3')
  assert.equal(chess.describeActions(start, [{ type: 'side', side: 'black' }, { type: 'nodes', nodes: 20000 }]),
    'Engine plays Black, Engine strength · 20000 nodes')
  assert.equal(chess.describeActions(start, [{ type: 'new', opening: 'two-knights' }]), 'New game · Two Knights Defense')
  assert.equal(chess.scopeOf(start, [{ type: 'side', side: 'black' }]), 'Chess game settings')
})

test('an engine move replays only when the same search finds the same move', async () => {
  const position = chess.newGame('two-knights')
  const command = chess.commandFor(position, [{ type: 'engine', uci: 'd7d5', nodes: 20000, hash: 16 }])
  const requests = []
  const search = answer => async request => { requests.push(request); return answer }
  const next = await chess.performCommand(position, command, { search: search('d7d5') })
  assert.deepEqual(requests[0], { start: chess.STANDARD_START, moves: position.moves.map(m => m.uci), nodes: 20000, hash: 16 })
  assert.deepEqual(next.moves.at(-1), { uci: 'd7d5', san: 'd5', engine: { build: chess.engineBuild, nodes: 20000, hash: 16 } })
  await assert.rejects(chess.performCommand(position, command, { search: search('f8c5') }),
    /The engine plays Bc5 here, not d5\./, 'an engine move the search does not reproduce is refused')
  await assert.rejects(chess.performCommand(position, command), /No engine/)
  // Every search starts from a cleared engine and is bounded by nodes only.
  const { setup, search: go } = chess.engineCommands(requests[0])
  assert.deepEqual(setup, ['ucinewgame', 'setoption name Threads value 1', 'setoption name Hash value 16', 'isready'])
  assert.deepEqual(go, ['position startpos moves ' + position.moves.map(m => m.uci).join(' '), 'go nodes 20000'])
  assert.equal(chess.bestMove('bestmove d7d5 ponder e4d5'), 'd7d5')
  assert.throws(() => chess.bestMove('bestmove (none)'), /no move/)
})

test('an engine move carries the search\'s depth, score and line, and replays only when the search reports them again', async () => {
  const position = chess.newGame('two-knights')
  const analysis = { depth: 14, score: 'cp-34', pv: ['d7d5', 'e4d5', 'c6a5'] }
  const action = { type: 'engine', uci: 'd7d5', nodes: 20000, hash: 16, ...analysis }
  const command = chess.commandFor(position, [action])
  assert.deepEqual(command, ['chess', chess.view(position).position, 'e:d7d5:20000:16:14:cp-34:d7d5.e4d5.c6a5'])
  assert.deepEqual(chess.parseStep(command[2]), action)

  const search = answer => async () => answer
  const next = await chess.performCommand(position, command, { search: search({ uci: 'd7d5', analysis }) })
  assert.deepEqual(next.moves.at(-1).engine, { build: chess.engineBuild, nodes: 20000, hash: 16, ...analysis })
  for (const [name, other, message] of /** @type {[string, any, RegExp][]} */ ([
    ['another score', { ...analysis, score: 'cp-35' }, /analysis here differs: depth 14, −0\.35, d7d5 e4d5 c6a5, not depth 14, −0\.34/],
    ['another depth', { ...analysis, depth: 13 }, /analysis here differs/],
    ['another line', { ...analysis, pv: ['d7d5', 'e4d5', 'f6d5'] }, /analysis here differs/],
    ['no analysis at all', null, /analysis here differs: no analysis/],
  ])) await assert.rejects(chess.performCommand(position, command, { search: search({ uci: 'd7d5', analysis: other }) }), message, name)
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
  assert.throws(() => chess.gameFromDocument({ ...doc, moves: doc.moves.map((m, i) => i === 7 ? { ...m, engine: { ...m.engine, pv: ['e2e4'] } } : m) }),
    /illegal line/, 'a line that is not legal from the position is refused')
  assert.throws(() => chess.playMove(position, 'd7d5', { nodes: 1, hash: 16, ...analysis, score: 'cp+3' }), /Invalid engine analysis/)
  assert.throws(() => chess.parseStep('e:d7d5:20000:16:14:pawns:d7d5'), /Unknown chess step/)

  // What a re-run in this browser finds, as the Verify badge shows it.
  const move = next.moves.at(-1)
  assert.equal(chess.compareSearch(move, { uci: 'd7d5', analysis }), 'reproduced')
  assert.equal(chess.compareSearch(move, { uci: 'd7d5', analysis: { ...analysis, score: 'cp-33' } }), 'differs',
    'a re-run with another analysis is not reproduced')
  assert.equal(chess.compareSearch(move, { uci: 'f8c5', analysis }), 'differs')
  assert.equal(chess.compareSearch({ ...move, engine: { build: chess.engineBuild, nodes: 20000, hash: 16 } }, 'd7d5'), 'reproduced',
    'a record without analysis checks its move only')
})

test('a finished search gives its move and the last scored line; the bar shows the score for White', () => {
  const lines = [
    'info string NNUE evaluation using nn-37f18f62d772.nnue',
    'info depth 1 seldepth 1 multipv 1 score cp 20 nodes 30 nps 30000 hashfull 0 tbhits 0 time 1 pv e2e4',
    'info depth 9 seldepth 12 multipv 1 score cp -41 upperbound nodes 19870 nps 900000 hashfull 3 tbhits 0 time 22 pv d7d5 e4d5 c6a5 c4b5 c7c6 d5c6 b7c6 b5e2 h7h6 g5f3 e5e4 f3e5 d8c7 d2d4',
    'info depth 9 currmove d7d5 currmovenumber 1',
    'bestmove d7d5 ponder e4d5',
  ]
  assert.deepEqual(chess.searchResult(lines), { uci: 'd7d5',
    analysis: { depth: 9, score: 'cp-41u', pv: ['d7d5', 'e4d5', 'c6a5', 'c4b5', 'c7c6', 'd5c6', 'b7c6', 'b5e2', 'h7h6', 'g5f3', 'e5e4', 'f3e5'] } })
  assert.deepEqual(chess.searchResult(['info depth 3 score mate -2 nodes 9 pv g7g6 d1h5', 'bestmove g7g6']).analysis,
    { depth: 3, score: 'mate-2', pv: ['g7g6', 'd1h5'] })
  assert.deepEqual(chess.searchResult(['bestmove e2e4']), { uci: 'e2e4', analysis: null })
  assert.throws(() => chess.searchResult(['info depth 1 score cp 3 pv e2e4']), /did not finish/)
  assert.equal(chess.whiteScore('cp-41', 'b'), 0.41, 'Black to move and worse by 0.41: White is better')
  assert.equal(chess.whiteScore('cp-41', 'w'), -0.41)
  assert.equal(chess.whiteScore('mate-2', 'b'), 100)
  assert.equal(chess.whiteScore('mate3', 'b'), -100)
  assert.equal(chess.whiteScore('cp-41u', 'b'), 0.41, 'a bound shows as its value on the bar')
  assert.deepEqual(['cp-41', 'cp0', 'cp120', 'mate3', 'mate-2', 'cp2u', 'cp-8l'].map(chess.scoreText),
    ['−0.41', '0.00', '+1.20', 'Mate in 3', 'Mated in 2', '≤ +0.02', '≥ −0.08'])
})

test('the analysis panel shows the engine\'s score for the side that moved, its depth, its line in SAN and the bar', () => {
  const position = chess.newGame('two-knights')
  const analysed = chess.playMove(position, 'd7d5', { nodes: 20000, hash: 16, depth: 13, score: 'cp-8l', pv: ['d7d5', 'e4d5', 'c6a5', 'c4b5'] })
  assert.deepEqual(chess.analysisView(analysed, 7), { score: '≥ −0.08 for Black', depth: 13, line: 'd5 exd5 Na5 Bb5+', white: 51 })
  const mating = chess.playMove(chess.newGame('start'), 'e2e4', { nodes: 20000, hash: 16, depth: 20, score: 'mate3', pv: ['e2e4'] })
  assert.deepEqual(chess.analysisView(mating, 0), { score: 'Mate in 3 for White', depth: 20, line: 'e4', white: 100 })
  assert.equal(chess.analysisView(engineMove(position, 'd7d5'), 7), null, 'an engine move recorded without analysis shows none')
  assert.equal(chess.analysisView(play(position, 'd7d5'), 7), null, 'a hand move has no analysis')
})

test('the move list names who made each move from the signed history, and a badge reads only this browser\'s evidence', () => {
  const position = chess.newGame('two-knights')
  const ids = chess.view(position).ids
  let state = engineMove(play(position, 'd7d5'), 'e4d5')
  const history = [
    { command: ['chess', ids.at(-1), 'm:d7d5'], by: 'Witty Moose ee' },
    { command: ['chess', chess.view(play(position, 'd7d5')).position, 'e:e4d5:100000:16'], by: 'Calm Otter 42' },
    { command: ['chess', 'f'.repeat(64), 'm:a7a6'], by: 'Someone Else' },
    { command: ['chess', null, 's:both'], by: 'Calm Otter 42' },
    { command: ['other', ids.at(-1), 'm:d7d5'], by: 'Not Chess' },
  ]
  const authors = chess.moveAuthors(state, history)
  assert.equal(authors.length, 9)
  assert.deepEqual(authors.slice(7), ['Witty Moose ee', 'Calm Otter 42'])
  assert.equal(authors.slice(0, 7).filter(Boolean).length, 0, 'the opening moves nobody signed here stay unnamed')
  // Two moves in one saved step name the same author; a step past the line's end names nothing.
  assert.deepEqual(chess.moveAuthors(state, [{ command: ['chess', ids.at(-1), 'm:d7d5', 'e:e4d5:100000:16', 'm:c6a5'], by: 'Ada' }]).slice(7), ['Ada', 'Ada'])

  const move = state.moves.at(-1)
  assert.deepEqual(chess.engineEvidence(move, 'here'), { mine: true, attestation: null, checking: false })
  assert.deepEqual(chess.engineEvidence(move, undefined), { mine: false, checking: false, attestation: { claimed: 1 } },
    'a move signed elsewhere and not re-run here is taken on trust')
  assert.deepEqual(chess.engineEvidence(move, 'reproduced'), { mine: false, checking: false, attestation: { verified: 1 } })
  assert.deepEqual(chess.engineEvidence(move, 'differs'), { mine: false, checking: false, attestation: { overturned: 1 } })
  assert.deepEqual(chess.engineEvidence(move, 'checking'), { mine: false, checking: true, attestation: { claimed: 1 } })
  const foreign = { ...move, engine: { ...move.engine, build: 'stockfish-18@000000000000' } }
  assert.deepEqual(chess.engineEvidence(foreign, 'reproduced'), { mine: false, attestation: null, checking: false },
    'another build cannot be checked here, whatever this browser recorded')
})

test('a hand move names the side to move; replaying it for the other side is refused', async () => {
  const position = chess.newGame('two-knights')
  const both = present(chess.commandFor(position, [{ type: 'move', uci: 'd7d5' }, { type: 'move', uci: 'e4d5' }]))
  assert.deepEqual(both.slice(2), ['m:d7d5:b', 'm:e4d5:w'])
  assert.deepEqual(chess.parseStep('m:d7d5:b'), { type: 'move', uci: 'd7d5', as: 'b' })
  assert.equal((await chess.performCommand(position, both)).moves.at(-1).san, 'exd5')
  const lie = ['chess', chess.view(position).position, 'm:d7d5:w']
  await assert.rejects(chess.performCommand(position, lie), /made for the other side/, 'a move claimed for the side not to move is refused')
  assert.throws(() => chess.parseStep('m:d7d5:x'), /Unknown chess step/)
  // A move recorded before moves named their side still replays
  assert.equal((await chess.performCommand(position, ['chess', chess.view(position).position, 'm:d7d5'])).moves.at(-1).san, 'd5')
})

test('in a window with seats only the side to move\'s holder moves; either seat asks the engine; a watcher does neither', () => {
  const ada = { held: true, mine: true, by: 'Nimble Fox b2' }, bo = { held: true, mine: false, by: 'Witty Moose ee' }, free = { held: false, mine: false, by: null }
  assert.deepEqual(chess.seatGate([ada, bo], 'w'), { move: true, act: true, reason: '' })
  assert.deepEqual(chess.seatGate([ada, bo], 'b'), { move: false, act: true, reason: 'Witty Moose ee plays Black.' },
    'White\'s holder may not move Black\'s pieces')
  assert.deepEqual(chess.seatGate([free, bo], 'w'), { move: false, act: false, reason: 'Play White to move its pieces.' },
    'a watcher moves nothing and asks no engine')
  assert.deepEqual(chess.seatGate([free, ada], 'w'), { move: false, act: true, reason: 'Stop playing Black to play White.' },
    'someone who plays Black has no Play button, so the reason names the way to White')
  assert.deepEqual(chess.seatGate(null, 'b'), { move: true, act: true, reason: '' }, 'without seats anyone plays')
})

// What a person reads in the Chess window speaks of sides and playing: seats are the mechanism's
// name (comments, identifiers, the #seats element and its class), never a label, title or notice.
test('Chess says sides and playing, never seats, in any text a person reads', () => {
  const words = /\b(seats?|sit|sits|sitting|sat|seated|leave)\b/i, hooks = /^[#.]?seats?$/
  const found = []
  for (const file of ['chess-view.mjs', 'chess-game.mjs']) {
    const source = readFileSync(new URL('../scripts/desktop-apps/' + file, import.meta.url), 'utf8').replace(/(^|\s)\/\/.*$/gm, '$1')
    for (const [, , literal] of source.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
      const text = literal.replace(/\$\{[^}]*\}/g, '') // an interpolation is code, not what is read
      if (words.test(text) && !hooks.test(text)) found.push(`${file}: ${literal}`)
    }
  }
  assert.deepEqual(found, [])
})

test('the window never assigns an element\'s read-only dataset (the throw kept an engine move from saving)', () => {
  const source = readFileSync(new URL('../scripts/desktop-apps/chess-view.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /Object\.assign\([^;]*\{\s*dataset\s*:/u, 'Object.assign(element, { dataset }) throws: element.dataset has only a getter')
  assert.match(source, /trust\.dataset\.trust = b\.state/u, 'the badge says its trust state')
})

// A browser's check of an engine move ("reproduced", "ran here") is local knowledge kept in a map.
// It vouches for what was checked: the line (position and move), the engine build and settings, and
// the analysis that was signed. The line's id alone is not that: the same line searched again with
// other settings reports another analysis, and nothing here ran that search.
test('a browser\'s check of an engine move is kept for the search it ran, and for no other', () => {
  const position = chess.newGame('two-knights')
  const analysis = { depth: 14, score: 'cp-34', pv: ['d7d5', 'e4d5', 'c6a5'] }
  const made = (uci, settings) => chess.playMove(position, uci, { nodes: 20000, hash: 16, ...settings })
  const [checked] = chess.engineMoves(made('d7d5', analysis))
  assert.equal(chess.engineMoves(made('d7d5', analysis))[0].key, checked.key, 'the same search is the same check')
  assert.equal(chess.checkKey(checked.id, made('d7d5', analysis).moves.at(-1)), checked.key)
  for (const [name, settings] of [
    ['another score', { ...analysis, score: 'cp-33' }],
    ['another depth', { ...analysis, depth: 15 }],
    ['another line', { ...analysis, pv: ['d7d5', 'e4d5', 'f6d5'] }],
    ['another strength', { ...analysis, nodes: 100000 }],
    ['another hash', { ...analysis, hash: 32 }],
    ['another build', { ...analysis, build: 'stockfish-other-build' }],
    ['no analysis', {}],
  ]) {
    const [other] = chess.engineMoves(made('d7d5', settings))
    assert.equal(other.id, checked.id, name + ': the line is the same, so its id cannot tell the searches apart')
    assert.notEqual(other.key, checked.key, name + ': a check of one search does not vouch for the other')
  }
  assert.notEqual(chess.engineMoves(made('f8c5', analysis))[0].key, checked.key, 'another move is another check')
  // The window keeps and reads every check under that key, never under a bare line id
  const view = readFileSync(new URL('../scripts/desktop-apps/chess-view.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(view, /checks\.(?:get|set|has|delete)\((?:ids\[|item\.id|chess\.view\(state\)\.position[,)])/u)
})

// "Verified in this browser" says what the check compared: the analysis only when one was signed.
test('a reproduced engine move claims its analysis only when one was signed and compared', () => {
  const position = chess.newGame('two-knights')
  const bare = chess.playMove(position, 'd7d5', { nodes: 20000, hash: 16 }).moves.at(-1)
  const analysed = chess.playMove(position, 'd7d5', { nodes: 20000, hash: 16, depth: 14, score: 'cp-34', pv: ['d7d5', 'e4d5'] }).moves.at(-1)
  assert.equal(chess.compareSearch(bare, { uci: 'd7d5', analysis: { depth: 9, score: 'cp0', pv: ['d7d5'] } }), 'reproduced', 'a bare move compares the move alone')
  assert.doesNotMatch(chess.reproducedText(bare), /analysis/u, 'a move signed without analysis is not said to have reproduced one')
  assert.match(chess.reproducedText(analysed), /same move and analysis/u)
  const view = readFileSync(new URL('../scripts/desktop-apps/chess-view.mjs', import.meta.url), 'utf8')
  assert.match(view, /Verified in this browser: \$\{chess\.reproducedText\(move\)\}/u, 'the badge uses those words')
})

test('move identities are SHA-256 chains over the whole line', () => {
  assert.equal(chess.sha256Hex('abc'), createHash('sha256').update('abc').digest('hex'))
  const long = 'x'.repeat(1000)
  assert.equal(chess.sha256Hex(long), createHash('sha256').update(long).digest('hex'))
  // A transposition reaches the same board by another line: a different identity.
  const a = play(chess.newGame('start'), 'g1f3', 'g8f6', 'b1c3')
  const b = play(chess.newGame('start'), 'b1c3', 'g8f6', 'g1f3')
  assert.equal(chess.view(a).fen, chess.view(b).fen)
  assert.notEqual(chess.view(a).position, chess.view(b).position)
  assert.equal(chess.view(a).ids[0], chess.view(b).ids[0])
})

// axe-core's color-contrast (serious, WCAG 1.4.3) found white text on the dark theme's light-green accent
// (2.1:1) on #engine-move. Every text colour the window sets keeps 4.5:1 on what it sits on, in both themes.
test('the Chess window\'s text keeps 4.5:1 on its surfaces in the light and dark themes', () => {
  const light = declarations(present(style.match(/:root\{([^}]*)\}/u))[1])
  const dark = { ...light, ...declarations(present(style.match(/\[data-desktop-theme=dark\]\{([^}]*)\}/u))[1]) }
  const rule = (selector, property) => {
    const at = style.indexOf(selector + '{')
    assert.notEqual(at, -1, 'a rule for ' + selector)
    return style.slice(at + selector.length + 1, style.indexOf('}', at)).match(new RegExp('(?:^|;)' + property + ':([^;]+)'))?.[1]
  }
  // `var(--x)` or a colour, in a theme
  const value = (text, theme) => {
    const name = text?.match(/^var\((--[\w-]+)\)$/u)?.[1]
    return name ? theme[name] : text
  }
  const checks = [
    // text colour rule · background it sits on (a rule's, or a surface), the tint over the panel if any
    ['the Engine move button text keeps 4.5:1 on its accent', rule('button.primary', 'color'), rule('button.primary', 'background')],
    ['the page\'s text keeps 4.5:1 on the page', 'var(--ink)', 'var(--bg)'],
    ['the page\'s text keeps 4.5:1 on a panel', 'var(--ink)', 'var(--panel)'],
    ['muted text keeps 4.5:1 on a panel', 'var(--muted)', 'var(--panel)'],
    ['muted text keeps 4.5:1 on the page', 'var(--muted)', 'var(--bg)'],
    ['the status notice keeps 4.5:1 on its pill', rule('#status.notice', 'color'), 'var(--panel)'],
    ['an engine move\'s "ok" badge keeps 4.5:1 on its tint', rule('.sf.ok,.proof.ok b', 'color'), rule('.sf.ok', 'background'), 'var(--panel)'],
    ['an engine move\'s "bad" badge keeps 4.5:1 on its tint', rule('.sf.bad,.proof.bad b', 'color'), rule('.sf.bad', 'background'), 'var(--panel)'],
    ['the proof\'s "ok" word keeps 4.5:1 on its panel', rule('.sf.ok,.proof.ok b', 'color'), 'var(--panel)'],
    ['the proof\'s "bad" word keeps 4.5:1 on its panel', rule('.sf.bad,.proof.bad b', 'color'), 'var(--panel)'],
    ['the latest move keeps 4.5:1 on its highlight', 'var(--ink)', rule('#moves .m.last', 'background'), 'var(--panel)'],
  ]
  for (const [name, foreground, background, backdrop] of checks) {
    for (const [theme, colours] of [['light', light], ['dark', dark]]) {
      const ratio = contrast(value(foreground, colours), value(background, colours), backdrop && value(backdrop, colours))
      assert.ok(ratio >= 4.5, `${name}: ${ratio.toFixed(2)}:1 in the ${theme} theme`)
    }
  }
  // The button uses the accent's own text colour, not a fixed white
  assert.equal(rule('button.primary', 'color'), 'var(--on-accent)')
})

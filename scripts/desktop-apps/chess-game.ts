// SPDX-License-Identifier: MIT
// The Chess app's game: shared as a chess format lens document (PGN tags and
// moves keyed by ply, with derived move identities) and exported as canonical
// PGN. Pure and synchronous apart from engine searches, so the browser app and
// the Node tests share every rule. A Desktop command names the position its
// first move was made from; on any other position it is refused, so of two moves
// made concurrently on one position exactly one can join the shared history.
import { Chess } from 'chess.js'

export const STANDARD_START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'

// The pinned engine. A move it plays is a function of this build, the game so
// far, the node count and the hash size: Threads=1, no time limit and a cleared
// hash and history ("ucinewgame") before each search.
export const ENGINE = Object.freeze({
  id: 'stockfish-19-lite-single',
  wasm: 'ee4f115bdb2d32cadf96cada104a05b5ec257d7ad6f57582190b49bc71f096de',
  name: 'Stockfish 19 lite',
  hash: 16,
  // The lite network is embedded in the Wasm data segments.
  network: { name: 'nn-61e7af4bb97d.nnue', address: 39600, length: 1166381,
    sha256: '61e7af4bb97d51eeeb25d322916f86513b5cd3a827ce189c98c6e31946f99e5b' },
})
export const engineBuild = ENGINE.id + '@' + ENGINE.wasm.slice(0, 12)
export const NODE_CHOICES = Object.freeze([20000, 100000, 400000])
export const DEFAULT_NODES = 100000
export const SIDES = Object.freeze(['none', 'white', 'black', 'both'])

export const OPENINGS = Object.freeze([
  { id: 'two-knights', name: 'Two Knights Defense', moves: 'e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 f3g5',
    prompt: 'Black to move. The main line 4…d5, or the Traxler counterattack 4…Bc5?' },
  { id: 'opera', name: 'Opera Game, Paris 1858', moves:
    'e2e4 e7e5 g1f3 d7d6 d2d4 c8g4 d4e5 g4f3 d1f3 d6e5 f1c4 g8f6 f3b3 d8e7 b1c3 c7c6 c1g5 b7b5',
    prompt: 'White to move. Morphy played 10.Nxb5. Find another way.' },
  { id: 'najdorf', name: 'Sicilian Najdorf', moves: 'e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6',
    prompt: 'White to move. The English Attack 6.Be3, or the sharp 6.Bg5?' },
  { id: 'queens-gambit', name: "Queen's Gambit", moves: 'd2d4 d7d5 c2c4',
    prompt: 'Black to move. Accept with 2…dxc4, or decline with 2…e6?' },
  { id: 'start', name: 'Standard position', moves: '', prompt: 'White to move.' },
])
export const DEMO_OPENING = 'two-knights'

const uciPattern = /^[a-h][1-8][a-h][1-8][qrbn]?$/
const annotation = /^\[%engine ([a-z0-9-]+@[0-9a-f]{12}) nodes=(\d{1,9}) hash=(\d{1,5})(?: depth=(\d{1,3}) score=((?:cp|mate)-?\d{1,5}[ul]?) pv=([a-h1-8qrbn,]{4,90}))?\]$/
// What the search reported with its move: the depth it reached, its score for the side to move
// (centipawns `cp34`, or `mate3` / `mate-2` in moves; a `u` or `l` suffix when the search stopped
// with only an upper or lower bound) and the start of its principal variation.
export const PV_MAX = 12
const scorePattern = /^(?:cp|mate)-?\d{1,5}[ul]?$/

// Small synchronous SHA-256 for move identities (UTF-8 input, hex output).
const K = Uint32Array.from([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,
  0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,
  0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,
  0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,
  0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,
  0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2])
export function sha256Hex(input: string | Uint8Array): string {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const length = ((data.length + 9 + 63) >> 6) << 6
  const bytes = new Uint8Array(length)
  bytes.set(data)
  bytes[data.length] = 0x80
  const view = new DataView(bytes.buffer)
  view.setUint32(length - 8, Math.floor(data.length / 0x20000000))
  view.setUint32(length - 4, (data.length << 3) >>> 0)
  const h = Uint32Array.from([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19])
  const w = new Uint32Array(64)
  const rot = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let offset = 0; offset < length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!, b = w[i - 2]!
      w[i] = w[i - 16]! + (rot(a, 7) ^ rot(a, 18) ^ (a >>> 3)) + w[i - 7]! + (rot(b, 17) ^ rot(b, 19) ^ (b >>> 10))
    }
    let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, k = h[7]!
    for (let i = 0; i < 64; i++) {
      const t1 = k + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!
      const t2 = (rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))
      k = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0
    }
    h[0] = h[0]! + a; h[1] = h[1]! + b; h[2] = h[2]! + c; h[3] = h[3]! + d
    h[4] = h[4]! + e; h[5] = h[5]! + f; h[6] = h[6]! + g; h[7] = h[7]! + k
  }
  return Array.from(h, x => x.toString(16).padStart(8, '0')).join('')
}

// A move's identity names its whole line: the start and every earlier move.
// Two moves are the same move exactly when they are made from the same line.
export function lineIds(start: string, moves: readonly { uci: string }[]): string[] {
  const ids = [sha256Hex('chess-start:' + start).slice(0, 16)]
  for (const move of moves) ids.push(sha256Hex(ids.at(-1) + ':' + move.uci).slice(0, 16))
  return ids
}

export type EngineAnalysis = { depth: number, score: string, pv: string[] }
export type EngineRecord = { build: string, nodes: number, hash: number, depth?: number, score?: string, pv?: string[] }
export type Move = { uci: string, san: string, engine?: EngineRecord }
export type Game = { start: string, moves: Move[], opening: string | null, engineSide: string, engineNodes: number }
export type ChessAction =
  | { type: 'move', uci: string, as?: string }
  | { type: 'engine', uci: string, nodes: number, hash: number, build?: string, depth?: number, score?: string, pv?: string[] }
  | { type: 'side', side: string }
  | { type: 'nodes', nodes: number }
  | { type: 'new', opening: string }
export type ChessSearchRequest = { start: string, moves: string[], nodes: number, hash: number }
export type ChessSearchAnswer = string | { uci: string, analysis?: EngineAnalysis | null }
export type ChessSearchFn = (request: ChessSearchRequest) => Promise<ChessSearchAnswer>
export type ChessSeat = { held?: boolean, mine?: boolean, by?: string, idleAt: number }

export function newGame(openingId: string = 'start', settings: { engineSide?: string, engineNodes?: number } = {}): Game {
  const opening = OPENINGS.find(item => item.id === openingId)
  if (!opening) throw Error('Unknown opening.')
  let state: Game = { start: STANDARD_START, moves: [], opening: opening.id === 'start' ? null : opening.id,
    engineSide: settings.engineSide ?? 'none', engineNodes: settings.engineNodes ?? DEFAULT_NODES }
  checkSettings(state)
  for (const uci of opening.moves.split(' ').filter(Boolean)) state = playMove(state, uci)
  return state
}

function checkSettings(state: Game) {
  if (!SIDES.includes(state.engineSide)) throw Error('Unknown engine side.')
  if (!NODE_CHOICES.includes(state.engineNodes)) throw Error('Unsupported engine node count.')
}

// Replays the whole line. Every stored SAN must be what chess.js derives.
export function replay(state: Game): Chess {
  const game = new Chess(state.start)
  if (game.fen() !== state.start) throw Error('Unsupported start position.')
  for (const move of state.moves) {
    let played
    try { played = game.move(uciMove(move.uci)) } catch { played = null }
    if (!played || (move.san !== undefined && played.san !== move.san)) throw Error('Illegal move in the game.')
  }
  return game
}

function uciMove(uci: string) {
  if (!uciPattern.test(uci)) throw Error('Illegal move.')
  return { from: uci.slice(0, 2), to: uci.slice(2, 4), ...(uci[4] && { promotion: uci[4] }) }
}

// Returns a new state. A refusal leaves the old state untouched.
export function playMove(state: Game, uci: string, engine?: Partial<EngineRecord> | null): Game {
  const game = replay(state)
  if (game.isGameOver()) throw Error('The game is over.')
  let played
  try { played = game.move(uciMove(uci)) } catch { played = null }
  if (!played) throw Error('Illegal move.')
  const move: Move = { uci: played.lan, san: played.san }
  if (engine) {
    if (!Number.isSafeInteger(engine.nodes) || (engine.nodes as number) < 1 || !Number.isSafeInteger(engine.hash) || (engine.hash as number) < 1)
      throw Error('Invalid engine settings.')
    move.engine = { build: engine.build ?? engineBuild, nodes: engine.nodes as number, hash: engine.hash as number }
    if (engine.depth !== undefined || engine.score !== undefined || engine.pv !== undefined)
      Object.assign(move.engine, checkAnalysis(state, engine))
  }
  return { ...state, moves: [...state.moves, move] }
}

// The search's analysis of the position it moved from: a depth, a score and a legal line.
function checkAnalysis(state: Game, { depth, score, pv }: { depth?: unknown, score?: unknown, pv?: unknown }): EngineAnalysis {
  if (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 1 || depth > 245 || typeof score !== 'string' || !scorePattern.test(score) ||
      !Array.isArray(pv) || !pv.length || pv.length > PV_MAX || !pv.every((uci): uci is string => typeof uci === 'string' && uciPattern.test(uci)))
    throw Error('Invalid engine analysis.')
  const game = replay(state)
  for (const uci of pv) {
    let played
    try { played = game.move(uciMove(uci)) } catch { played = null }
    if (!played) throw Error('The engine analysis plays an illegal line.')
  }
  return { depth, score, pv: [...pv] }
}

// The score for White, in pawns (mate as ±100), for an evaluation bar: `score` is for the side
// that moved from `fen`'s position (`turn`).
export function whiteScore(score: string | undefined, turn: string): number | null {
  const match = /^(cp|mate)(-?\d+)[ul]?$/.exec(score ?? '')
  if (!match) return null
  const n = Number(match[2]), mate = match[1] === 'mate'
  const value = mate ? (n > 0 || Object.is(n, 0) ? 100 : -100) : n / 100
  return turn === 'w' ? value : -value
}

// "+0.34", "−1.20", "Mate in 3", "Mated in 2", "≤ +0.02" (a bound), from the mover's view.
export function scoreText(score: string | undefined): string {
  const match = /^(cp|mate)(-?\d+)([ul]?)$/.exec(score ?? '')
  if (!match) return ''
  const n = Number(match[2]), bound = ({ u: '≤ ', l: '≥ ', '': '' } as Record<string, string>)[match[3] ?? ''] ?? ''
  if (match[1] === 'mate') return bound + (n > 0 ? `Mate in ${n}` : `Mated in ${-n}`)
  return bound + (n > 0 ? '+' : n < 0 ? '−' : '') + (Math.abs(n) / 100).toFixed(2)
}

export function result(game: Chess): string {
  if (game.isCheckmate()) return game.turn() === 'w' ? '0-1' : '1-0'
  return game.isDraw() || game.isStalemate() ? '1/2-1/2' : '*'
}

export function playerName(state: Game, color: string): string {
  const side = color === 'w' ? 'white' : 'black'
  return state.engineSide === side || state.engineSide === 'both'
    ? `${ENGINE.name} (${state.engineNodes} nodes)` : color === 'w' ? 'White' : 'Black'
}

const quote = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'

// The tag pairs of a game in canonical order.
export function pgnTags(state: Game): [string, string][] {
  checkSettings(state)
  const tags: [string, string][] = [
    ['Event', 'Chronolog Desktop game'], ['Site', 'Chronolog Desktop'], ['Date', '????.??.??'], ['Round', '-'],
    ['White', playerName(state, 'w')], ['Black', playerName(state, 'b')], ['Result', result(replay(state))],
  ]
  if (state.start !== STANDARD_START) tags.push(['SetUp', '1'], ['FEN', state.start])
  if (state.opening) {
    const opening = OPENINGS.find(item => item.id === state.opening)
    if (!opening) throw Error('Unknown opening.')
    tags.push(['Opening', opening.name], ['OpeningId', opening.id])
  }
  tags.push(['Engine', state.engineSide], ['EngineNodes', String(state.engineNodes)])
  return tags
}

export function serializePgn(state: Game): string {
  const tags = pgnTags(state)
  const outcome = tags[6]?.[1] ?? '*'
  const lines = tags.map(([key, value]) => `[${key} ${quote(value)}]`)
  const startParts = state.start.split(' ')
  let number = Number(startParts[5]), white = startParts[1] === 'w', resume = true
  const tokens: string[] = []
  for (const move of state.moves) {
    if (white) tokens.push(number + '.')
    else if (resume) tokens.push(number + '...')
    tokens.push(move.san)
    resume = false
    if (move.engine) {
      const { build, nodes, hash, depth, score, pv } = move.engine
      tokens.push(`{[%engine ${build} nodes=${nodes} hash=${hash}${depth ? ` depth=${depth} score=${score} pv=${(pv ?? []).join(',')}` : ''}]}`)
      resume = true
    }
    if (!white) number++
    white = !white
  }
  tokens.push(outcome)
  return lines.join('\n') + '\n\n' + tokens.join(' ') + '\n'
}

// Accepts only the canonical form serializePgn writes, so a document that a
// text merge or another tool changed in any other way is refused, not guessed.
export function parsePgn(text: string): Game {
  if (typeof text !== 'string' || text.length > 512 * 1024) throw Error('Not a chess game.')
  const [head, body, ...rest] = text.split('\n\n')
  if (rest.length || !head || body === undefined) throw Error('Not a canonical chess game.')
  const tags = new Map<string, string>()
  for (const line of head.split('\n')) {
    const tag = /^\[([A-Za-z]+) "((?:[^"\\]|\\.)*)"\]$/.exec(line)
    const tagKey = tag?.[1], tagVal = tag?.[2]
    if (!tagKey || tagVal === undefined || tags.has(tagKey)) throw Error('Not a canonical chess game.')
    tags.set(tagKey, tagVal.replace(/\\(.)/g, '$1'))
  }
  const opening = tags.get('OpeningId') ?? null
  const state: Game = {
    start: tags.get('SetUp') === '1' ? tags.get('FEN')! : STANDARD_START, moves: [], opening,
    engineSide: tags.get('Engine')!, engineNodes: Number(tags.get('EngineNodes')),
  }
  const written: { san: string, engine?: EngineRecord }[] = []
  const tokens = body.replace(/\n$/, '').match(/\{[^}]*\}|\S+/g) || []
  for (const token of tokens.slice(0, -1)) {
    if (/^\d+\.(?:\.\.)?$/.test(token)) continue
    if (token.startsWith('{')) {
      const engine = annotation.exec(token.slice(1, -1))
      const last = written.at(-1)
      if (!engine || !engine[1] || !last || last.engine) throw Error('Not a canonical chess game.')
      last.engine = { build: engine[1], nodes: Number(engine[2]), hash: Number(engine[3]),
        ...(engine[4] && engine[5] !== undefined && engine[6] !== undefined ? { depth: Number(engine[4]), score: engine[5], pv: engine[6].split(',') } : {}) }
      continue
    }
    written.push({ san: token })
  }
  // Resolve SAN to UCI on the replayed board; any illegal move fails here.
  let game
  try { game = new Chess(state.start) } catch { throw Error('Unsupported start position.') }
  state.moves = written.map(({ san, engine }) => {
    let played
    try { played = game.move(san, { strict: true }) } catch { played = null }
    if (!played || played.san !== san) throw Error('Illegal move in the game.')
    return { uci: played.lan, san, ...(engine && { engine }) }
  })
  // Each engine record's analysis must be a legal line from the position it moved from.
  state.moves.forEach((move, i) => {
    if (move.engine?.depth !== undefined) checkAnalysis({ ...state, moves: state.moves.slice(0, i) }, move.engine)
  })
  if (serializePgn(state) !== text) throw Error('Not a canonical chess game.')
  return state
}

// The shared document: the chess format lens body, in the lens's order (tags
// by name, moves by ply). Tags merge one by one and
// moves are keyed by ply, each with the id of the line it ends, so the Desktop
// merges two edits item by item and two different moves at one ply conflict.
export function gameDocument(state: Game) {
  const ids = lineIds(state.start, state.moves)
  return {
    headers: pgnTags(state).map(([name, value]) => ({ name, value })).sort((a, b) => a.name < b.name ? -1 : 1),
    moves: state.moves.map((move, i) => ({ ply: i + 1, id: ids[i + 1], ...move })),
  }
}

const stable = (value: unknown) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(name => [name, (item as Record<string, unknown>)[name]])) : item)

// Reopens a document, merged or not. Moves replay from the start in ply order;
// a gap, an illegal move, a wrong id or any tag the game would not write
// refuses the whole document.
export function gameFromDocument(doc: Record<string, unknown>): Game {
  if (!doc || !Array.isArray(doc.headers) || !Array.isArray(doc.moves)) throw Error('Not a chess game.')
  const tags = new Map<string, string>(doc.headers.map((item: { name?: string, value?: string }) => [item?.name as string, item?.value as string]))
  const opening = tags.get('OpeningId') ?? null
  let state: Game = {
    start: (tags.get('SetUp') === '1' ? tags.get('FEN') : STANDARD_START) as string, moves: [], opening,
    engineSide: tags.get('Engine') as string, engineNodes: Number(tags.get('EngineNodes')),
  }
  checkSettings(state)
  if (typeof state.start !== 'string') throw Error('Unsupported start position.')
  try { new Chess(state.start) } catch { throw Error('Unsupported start position.') }
  for (const [i, move] of doc.moves.entries()) {
    if (move?.ply !== i + 1) throw Error('A move is missing from the game.')
    state = playMove(state, move.uci, move.engine)
  }
  const { type: _type, version: _version, keyed: _keyed, ...body } = doc
  if (stable(gameDocument(state)) !== stable(body)) throw Error('Not a canonical chess game.')
  return state
}

export function view(state: Game) {
  const game = replay(state)
  const ids = lineIds(state.start, state.moves)
  return { game, ids, position: ids.at(-1)!, fen: game.fen(), turn: game.turn(), result: result(game) }
}

// The side whose turn it is plays with the engine in this mode.
export function engineToMove(state: Game): boolean {
  const { game } = view(state)
  if (game.isGameOver()) return false
  const side = game.turn() === 'w' ? 'white' : 'black'
  return state.engineSide === 'both' || state.engineSide === side
}

// One step per local action. Steps are compact strings so a Desktop command
// stays far below its 2 KiB limit.
//   m:<uci>:<w|b>              a move made by hand, for the side it names (White is seat 1, Black
//                              seat 2 of the window: the Desktop refuses it from anyone else)
//   e:<uci>:<nodes>:<hash>[:<depth>:<score>:<pv>]
//                              an engine move with the search's analysis (pv moves joined by
//                              '.'); replaying it re-runs the search, which must find both
//   s:<side>                   who the engine plays for
//   n:<nodes>                  the engine's node count
//   g:<opening>                a new game from the opening catalog
export function stepFor(action: ChessAction): string {
  switch (action.type) {
    case 'move': return 'm:' + action.uci + (action.as ? ':' + action.as : '')
    case 'engine': return `e:${action.uci}:${action.nodes}:${action.hash}` +
      (action.depth !== undefined ? `:${action.depth}:${action.score}:${(action.pv ?? []).join('.')}` : '')
    case 'side': return 's:' + action.side
    case 'nodes': return 'n:' + action.nodes
    case 'new': return 'g:' + action.opening
  }
  throw Error('Unknown chess action.')
}

export function parseStep(step: unknown): ChessAction {
  if (typeof step !== 'string') throw Error('Unknown chess step.')
  const [kind, ...args] = step.split(':')
  const [a0, a1, a2, a3, a4, a5] = args
  if (kind === 'm' && args.length === 1 && a0 !== undefined && uciPattern.test(a0)) return { type: 'move', uci: a0 }
  if (kind === 'm' && args.length === 2 && a0 !== undefined && a1 !== undefined && uciPattern.test(a0) && /^[wb]$/.test(a1)) return { type: 'move', uci: a0, as: a1 }
  if (kind === 'e' && args.length === 3 && a0 !== undefined && a1 !== undefined && a2 !== undefined && uciPattern.test(a0) && /^\d{1,9}$/.test(a1) && /^\d{1,5}$/.test(a2))
    return { type: 'engine', uci: a0, nodes: Number(a1), hash: Number(a2) }
  if (kind === 'e' && args.length === 6 && a0 !== undefined && a1 !== undefined && a2 !== undefined && a3 !== undefined && a4 !== undefined && a5 !== undefined &&
      uciPattern.test(a0) && /^\d{1,9}$/.test(a1) && /^\d{1,5}$/.test(a2) &&
      /^\d{1,3}$/.test(a3) && scorePattern.test(a4) && /^[a-h1-8qrbn.]{4,90}$/.test(a5))
    return { type: 'engine', uci: a0, nodes: Number(a1), hash: Number(a2),
      depth: Number(a3), score: a4, pv: a5.split('.') }
  if (kind === 's' && args.length === 1 && a0 !== undefined && SIDES.includes(a0)) return { type: 'side', side: a0 }
  if (kind === 'n' && args.length === 1 && a0 !== undefined && NODE_CHOICES.includes(Number(a0))) return { type: 'nodes', nodes: Number(a0) }
  if (kind === 'g' && args.length === 1 && a0 !== undefined && OPENINGS.some(item => item.id === a0)) return { type: 'new', opening: a0 }
  throw Error('Unknown chess step.')
}

const movesIn = (actions: readonly ChessAction[]) => actions.some(action => action.type === 'move' || action.type === 'engine')

// A Desktop command: ['chess', <position or null>, ...steps]. Settings changes
// alone name no position, so they commute with moves made elsewhere.
export function commandFor(before: Game, actions: readonly ChessAction[]) {
  if (!actions.length || actions.length > 64) return null
  // Each hand move names the side it was made for, so the Desktop can check its seat
  let state = before
  const steps = actions.map(action => {
    if (action.type === 'move') {
      const as = view(state).turn
      state = playMove(state, action.uci)
      return stepFor({ ...action, as })
    }
    if (action.type === 'engine') state = playMove(state, action.uci, action)
    else if (action.type === 'new') state = newGame(action.opening, state)
    return stepFor(action)
  })
  return ['chess', movesIn(actions) ? view(before).position : null, ...steps]
}

export function describeActions(before: Game, actions: readonly ChessAction[]): string {
  const parts: string[] = []
  let state = before
  for (const action of actions) {
    if (action.type === 'move' || action.type === 'engine') {
      const next = playMove(state, action.uci, action.type === 'engine' ? action : null)
      const san = next.moves.at(-1)!.san
      parts.push(action.type === 'engine' ? 'Engine: ' + san : san)
      state = next
    } else if (action.type === 'side') {
      parts.push(({ none: 'Engine off', white: 'Engine plays White', black: 'Engine plays Black',
        both: 'Engine plays both sides' } as Record<string, string>)[action.side] ?? action.side)
      state = { ...state, engineSide: action.side }
    } else if (action.type === 'nodes') {
      parts.push(`Engine strength · ${action.nodes} nodes`)
      state = { ...state, engineNodes: action.nodes }
    } else if (action.type === 'new') {
      parts.push('New game · ' + OPENINGS.find(item => item.id === action.opening)?.name) // newGame rejects an unknown one
      state = newGame(action.opening, state)
    }
  }
  const summary = parts.join(', ')
  return summary.length > 120 ? summary.slice(0, 119) + '…' : summary
}

export function scopeOf(before: Game, actions: readonly ChessAction[]): string {
  if (!movesIn(actions)) return 'Chess game settings'
  const { game } = view(before)
  return `Chess game · move ${game.moveNumber()}, ${game.turn() === 'w' ? 'White' : 'Black'} to play`
}

// Applies a Desktop command. Engine steps re-run the pinned engine through
// `search` and must find the recorded move; the caller observes the result.
export async function performCommand(state: Game, command: unknown, { search, build = engineBuild }: { search?: ChessSearchFn, build?: string } = {}): Promise<Game> {
  if (!Array.isArray(command) || command[0] !== 'chess' || command.length < 3) throw Error('Unknown chess command.')
  const [, position, ...steps] = command
  const actions = steps.map(parseStep)
  if (movesIn(actions) ? position !== view(state).position : position !== null)
    throw Error('This move was made from another position.')
  let next = state
  for (const action of actions) next = await applyAction(next, action, { search, build })
  return next
}

export async function applyAction(state: Game, action: ChessAction, { search, build = engineBuild }: { search?: ChessSearchFn, build?: string } = {}): Promise<Game> {
  switch (action.type) {
    case 'move': {
      // A move names the side it was made for; the Desktop checked that side's seat
      if (action.as && view(state).turn !== action.as) throw Error('This move was made for the other side.')
      return playMove(state, action.uci)
    }
    case 'engine': {
      if (!search) throw Error('No engine to check this move.')
      const answer = await search({ start: state.start, moves: state.moves.map(move => move.uci),
        nodes: action.nodes, hash: action.hash })
      const found = typeof answer === 'string' ? answer : answer?.uci
      const { type: _type, uci, ...settings } = action
      const next = playMove(state, uci, { ...settings, build })
      if (found !== uci) {
        let other = found
        try { other = playMove(state, found).moves.at(-1)!.san } catch { /* Report the raw engine answer. */ }
        throw Error(`The engine plays ${other} here, not ${next.moves.at(-1)!.san}.`)
      }
      // A recorded analysis is part of what was signed: the same search must report it exactly.
      if (action.depth !== undefined) {
        const got = typeof answer === 'string' ? null : answer?.analysis
        if (!got || got.depth !== action.depth || got.score !== action.score || got.pv.join(' ') !== (action.pv ?? []).join(' '))
          throw Error(`The engine's analysis here differs: ${analysisText(got)}, not ${analysisText(action)}.`)
      }
      return next
    }
    case 'side': { const next = { ...state, engineSide: action.side }; checkSettings(next); return next }
    case 'nodes': { const next = { ...state, engineNodes: action.nodes }; checkSettings(next); return next }
    case 'new': return newGame(action.opening, state)
  }
  throw Error('Unknown chess action.')
}

// The UCI conversation for one deterministic search.
export function engineCommands({ start, moves, nodes, hash }: ChessSearchRequest) {
  if (!Number.isSafeInteger(nodes) || nodes < 1 || !Number.isSafeInteger(hash) || hash < 1)
    throw Error('Invalid engine settings.')
  const position = (start === STANDARD_START ? 'position startpos' : 'position fen ' + start) +
    (moves.length ? ' moves ' + moves.join(' ') : '')
  return {
    setup: ['ucinewgame', 'setoption name Threads value 1', `setoption name Hash value ${hash}`, 'isready'],
    search: [position, 'go nodes ' + nodes],
  }
}

// The Worker script for the unmodified engine glue. Its one fetch, for the
// Wasm next to it, is answered with the bytes posted as the first message.
export function engineWorkerSource(glue: string): string {
  return 'let wasm;self.fetch=async()=>new Response(wasm,{headers:{"Content-Type":"application/wasm"}});' +
    'onmessage=event=>{wasm=event.data;onmessage=null;(function(){\n' + glue + '\n}).call(self)}'
}

const analysisText = (a: { depth?: number, score?: string, pv?: string[] } | null | undefined) =>
  a ? `depth ${a.depth}, ${scoreText(a.score)}, ${(a.pv ?? []).slice(0, 3).join(' ')}` : 'no analysis'

// The move and analysis of one finished search, from the engine's lines: the last `info` line
// with a score and a principal variation (wall-clock fields are not part of it).
export function searchResult(lines: string[]): { uci: string, analysis: EngineAnalysis | null } {
  const uci = bestMove(lines.at(-1) ?? '')
  if (!uci) throw Error('The engine did not finish its search.')
  const info = lines.findLast(line => /^info .* score (?:cp|mate) -?\d+.* pv \S/.test(line))
  if (!info) return { uci, analysis: null }
  const depth = Number(/ depth (\d+)/.exec(info)?.[1])
  const scoreMatch = / score (cp|mate) (-?\d+)(?: (upperbound|lowerbound))?/.exec(info)
  const pvMatch = / pv (.+)$/.exec(info)
  if (!scoreMatch?.[1] || !scoreMatch[2] || !pvMatch?.[1]) return { uci, analysis: null }
  const [, kind, n, bound] = scoreMatch
  const pv = pvMatch[1].trim().split(/\s+/).slice(0, PV_MAX)
  return { uci, analysis: { depth, score: kind + n + (bound ? bound[0] : ''), pv } }
}

export function bestMove(line: string): string | null {
  const match = /^bestmove (\S+)/.exec(line)
  const move = match?.[1]
  if (!move) return null
  if (!uciPattern.test(move)) throw Error('The engine found no move.')
  return move
}

// What this browser's check of an engine move vouches for: the line (its position id and the move),
// the engine build and settings the move was made with, and the analysis it signed. A line's id is
// only the position and the move, so a check kept under it alone would also vouch for the same line
// searched again with other settings, which reports another analysis that nothing here ran.
export function checkKey(id: string, move: Move): string {
  const { build, nodes, hash, depth, score, pv } = move.engine!
  return JSON.stringify([id, move.uci, build, nodes, hash, depth ?? null, score ?? null, pv ?? null])
}

// Engine moves recorded by the pinned engine and re-runnable here. `key` names this browser's check.
export function engineMoves(state: Game) {
  const ids = lineIds(state.start, state.moves)
  return state.moves.flatMap((move, i) => {
    const id = ids[i + 1]
    return move.engine && id ? [{ index: i, id, key: checkKey(id, move), move,
      request: { start: state.start, moves: state.moves.slice(0, i).map(m => m.uci), nodes: move.engine.nodes, hash: move.engine.hash } }] : []
  })
}

// What the analysis panel shows for the engine move at `index`: its score for the side that moved
// ("−0.41 for Black"), the depth, the line in SAN from that position, and the evaluation bar's
// white share in percent (50 is level; mate fills it). Null when the move carries no analysis.
export function analysisView(state: Game, index: number) {
  const engine = state.moves[index]?.engine
  if (!engine || engine.depth === undefined) return null
  let at = { ...state, moves: state.moves.slice(0, index) }
  const turn = view(at).turn, line: string[] = []
  for (const uci of engine.pv ?? []) {
    try { at = playMove(at, uci) } catch { break }
    line.push(at.moves.at(-1)!.san)
  }
  const pawns = whiteScore(engine.score, turn)
  const share = Math.round(100 / (1 + Math.exp(-0.55 * Math.max(-12, Math.min(12, (pawns as number))))))
  return { score: `${scoreText(engine.score)} for ${turn === 'w' ? 'White' : 'Black'}`, depth: engine.depth, line: line.join(' '), white: share }
}

// Who made each move, from the Desktop's signed history of the window ([{ command, by }], names
// only): a step `m:`/`e:` in a command made from the position at ply i is ply i's move. Moves
// no entry names stay undefined.
export function moveAuthors(state: Game, entries: unknown): (string | undefined)[] {
  const ids = lineIds(state.start, state.moves)
  const at = new Map(ids.map((id, i) => [id, i]))
  const by: (string | undefined)[] = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const e = entry as { command?: unknown, by?: unknown } | null
    const [app, position, ...steps] = Array.isArray(e?.command) ? e.command : []
    let ply = app === 'chess' ? at.get(position) : undefined
    if (ply === undefined || typeof e?.by !== 'string' || !e.by) continue
    for (const step of steps) {
      if (typeof step !== 'string' || !/^[me]:/.test(step) || ply >= state.moves.length) break
      by[ply++] = e.by
    }
  }
  return by
}

// The evidence this browser has for an engine move, as the Desktop's trustBadge reads it:
// `status` is this browser's check ('here' ran it, 'reproduced', 'differs', 'checking', none).
// A move from another engine build cannot run here, so it stays signed and unchecked.
export function engineEvidence(move: Move, status: string | undefined) {
  if (move.engine?.build !== engineBuild) return { mine: false, attestation: null, checking: false }
  if (status === 'here') return { mine: true, attestation: null, checking: false }
  return { mine: false, checking: status === 'checking',
    attestation: status === 'reproduced' ? { verified: 1 } : status === 'differs' ? { overturned: 1 } : { claimed: 1 } }
}

// What this browser may do in a window with seats (`seats` as the Desktop tells the app:
// [{ held, mine, by }], White first): `move` the side to move's pieces only from that side's seat;
// `act` (ask the engine, change the settings, start a new game) from either seat. The Desktop's
// reducer refuses the same writes (turn-seats.mjs); this only says so before trying.
// Without seats (a window outside the Desktop, or a local one) anyone does anything.
// The reason is what the window says: people play a side, they never "sit" (the mechanism's name
// stays seats). Someone who plays the other side has no Play button, so it names Stop playing.
export function seatGate(seats: (ChessSeat | null)[] | null, turn: string) {
  if (!Array.isArray(seats)) return { move: true, act: true, reason: '' }
  const name = turn === 'w' ? 'White' : 'Black', other = turn === 'w' ? 'Black' : 'White'
  const holder = seats[turn === 'w' ? 0 : 1]
  const move = !!holder?.mine, act = seats.some(seat => seat?.mine)
  const reason = move ? '' : holder?.held ? `${holder.by || 'Someone'} plays ${name}.`
    : act ? `Stop playing ${other} to play ${name}.` : `Play ${name} to move its pieces.`
  return { move, act, reason }
}

// What this browser's re-run of a recorded engine move found: 'reproduced' when the same search
// plays the same move and, if one was recorded, reports the same analysis; else 'differs'.
/**
 * What a reproduced check of an engine move found: the move, and its analysis only when one was
 * signed with it (`compareSearch` compares the analysis only then).
 */
export function reproducedText(move: Move): string {
  return move.engine?.depth === undefined ? 'the same search found the same move' : 'the same search found the same move and analysis'
}

export function compareSearch(move: Move, answer: ChessSearchAnswer): 'reproduced' | 'differs' {
  const found = typeof answer === 'string' ? answer : answer?.uci
  if (found !== move.uci) return 'differs'
  if (move.engine?.depth === undefined) return 'reproduced'
  const got = typeof answer === 'string' ? null : answer?.analysis
  return got && got.depth === move.engine.depth && got.score === move.engine.score &&
    got.pv.join(' ') === (move.engine.pv ?? []).join(' ') ? 'reproduced' : 'differs'
}

// Reads bytes from the linear memory image that a Wasm module's active data
// segments describe, without instantiating it. Missing ranges read as zeros.
export function wasmDataSegments(bytes: Uint8Array) {
  let offset = 8
  const leb = () => {
    let value = 0, shift = 0, byte: number
    do { byte = bytes[offset++] ?? 0; value += (byte & 0x7f) * 2 ** shift; shift += 7 } while (byte & 0x80)
    return value
  }
  if (bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) throw Error('Not a Wasm module.')
  const segments: { address: number, data: Uint8Array }[] = []
  while (offset < bytes.length) {
    const id = bytes[offset++], size = leb(), end = offset + size
    if (id === 11) {
      for (let count = leb(); count > 0; count--) {
        // Only active segments for memory 0 with an i32.const offset.
        if (leb() !== 0 || bytes[offset++] !== 0x41) throw Error('Unsupported data segment.')
        let address = 0, shift = 0, byte: number
        do { byte = bytes[offset++] ?? 0; address |= (byte & 0x7f) << shift; shift += 7 } while (byte & 0x80)
        if (bytes[offset++] !== 0x0b) throw Error('Unsupported data segment.')
        const length = leb()
        segments.push({ address: address >>> 0, data: bytes.subarray(offset, offset + length) })
        offset += length
      }
    }
    offset = end
  }
  return segments
}

export function readWasmData(segments: readonly { address: number, data: Uint8Array }[], address: number, length: number): Uint8Array {
  const out = new Uint8Array(length)
  for (const { address: at, data } of segments) {
    const from = Math.max(at, address), to = Math.min(at + data.length, address + length)
    if (from < to) out.set(data.subarray(from - at, to - at), from - address)
  }
  return out
}

// The GPL network file, recovered byte for byte from the engine build.
export function embeddedNetwork(wasm: Uint8Array): Uint8Array {
  const { address, length, sha256 } = ENGINE.network
  const data = readWasmData(wasmDataSegments(wasm), address, length)
  if (sha256Hex(data) !== sha256) throw Error('The engine does not contain the expected network.')
  return data
}

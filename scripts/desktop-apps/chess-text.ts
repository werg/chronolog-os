// SPDX-License-Identifier: MIT
// The Chess board and moves in words, for screen readers: where every piece stands (read from the
// FEN the board shows) and what the last move did (from its SAN and UCI).

const NAMES: Record<string, string> = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' }
const PLURAL: Record<string, string> = { k: 'kings', q: 'queens', r: 'rooks', b: 'bishops', n: 'knights', p: 'pawns' }
const ORDER = 'kqrbnp'
const list = (items: string[]) => items.length < 2 ? items.join('') : items.slice(0, -1).join(', ') + ' and ' + items.at(-1)

/** Squares of each piece from the FEN's placement field: `{ w: { k: ['e1'], … }, b: { … } }`. */
export function piecesOf(fen: string): { w: Record<string, string[]>, b: Record<string, string[]> } {
  const out: { w: Record<string, string[]>, b: Record<string, string[]> } = { w: {}, b: {} }
  const ranks = (String(fen).split(' ')[0] ?? '').split('/')
  if (ranks.length !== 8) throw new TypeError('Not a FEN position: ' + fen)
  ranks.forEach((row, r) => {
    let file = 0
    for (const ch of row) {
      if (/[1-8]/.test(ch)) { file += Number(ch); continue }
      const color = ch === ch.toUpperCase() ? 'w' : 'b', type = ch.toLowerCase()
      if (!NAMES[type] || file > 7) throw new TypeError('Not a FEN position: ' + fen)
      ;(out[color][type] ??= []).push(('abcdefgh'[file] ?? '') + (8 - r))
      file++
    }
  })
  for (const side of Object.values(out)) for (const squares of Object.values(side)) squares.sort()
  return out
}

/** "White: king g1, queen d1, rooks a1 and f1, …. Black: …." */
export function boardText(fen: string) {
  const pieces = piecesOf(fen)
  return ([['w', 'White'], ['b', 'Black']] as const).map(([color, name]) => {
    const parts = [...ORDER].flatMap(type => {
      const squares = pieces[color][type]
      return squares ? [(squares.length > 1 ? PLURAL[type] : NAMES[type]) + ' ' + list(squares)] : []
    })
    return name + ': ' + (parts.length ? parts.join(', ') : 'no pieces') + '.'
  }).join(' ')
}

/** "White pawn e2 to e4." · "Black knight takes on f6, check." · "White castles kingside." */
export function moveText(move: { san?: unknown, uci?: unknown } | null | undefined, color: string) {
  const side = color === 'w' ? 'White' : 'Black'
  const san = String(move?.san ?? '')
  const uci = String(move?.uci ?? '')
  const end = san.endsWith('#') ? ', checkmate' : san.endsWith('+') ? ', check' : ''
  if (/^O-O-O/.test(san)) return side + ' castles queenside' + end + '.'
  if (/^O-O/.test(san)) return side + ' castles kingside' + end + '.'
  const type = /^[KQRBN]/.test(san) ? (san[0]?.toLowerCase() ?? 'p') : 'p'
  const [from, to] = [uci.slice(0, 2), uci.slice(2, 4)]
  const promo = /=([QRBN])/.exec(san)
  return side + ' ' + NAMES[type] + ' ' + from + (san.includes('x') ? ' takes on ' : ' to ') + to +
    (promo?.[1] ? ', promotes to ' + NAMES[promo[1].toLowerCase()] : '') + end + '.'
}

/** The side that made ply `index` (0-based) of a game starting with `startColor` to move. */
export const plyColor = (startColor: string, index: number) => (index % 2 === 0) === (startColor === 'w') ? 'w' : 'b'

/**
 * The legal move a typed move names: SAN with or without check marks and capture signs (e4,
 * Nf3, Nxf3+, O-O, 0-0, e8=Q) or coordinates (e2e4, e7e8q). `moves`: chess.js verbose moves.
 */
export function findMove<T extends { lan: string, san: string }>(moves: T[], typed: unknown): T | null {
  const clean = (text: unknown) => String(text ?? '').trim().replace(/0/g, 'O').replace(/[+#!?x=]/g, '')
  const want = clean(typed)
  if (!want) return null
  const exact = moves.find(move => move.lan === want.toLowerCase() || clean(move.san) === want)
  if (exact) return exact
  // Lower case only when it names one move: "nf3" is Nf3, but "bc4" may be Bc4 or bxc4.
  const loose = moves.filter(move => clean(move.san).toLowerCase() === want.toLowerCase())
  return loose.length === 1 ? (loose[0] ?? null) : null
}

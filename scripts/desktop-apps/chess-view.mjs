// SPDX-License-Identifier: MIT
// The Chess app inside its opaque Desktop frame. The document is a PGN game
// (chess-game.mjs). Stockfish runs in a blob Worker whose only fetch is
// answered with the Wasm bytes embedded in this page; there is no network.
import { Chessboard, COLOR, INPUT_EVENT_TYPE, BORDER_TYPE } from 'cm-chessboard/src/Chessboard.js'
import { Markers, MARKER_TYPE } from 'cm-chessboard/src/extensions/markers/Markers.js'
import { PromotionDialog, PROMOTION_DIALOG_RESULT_TYPE } from 'cm-chessboard/src/extensions/promotion-dialog/PromotionDialog.js'
import { canonicalText } from 'chronolog-format-lens'
import { chessLens } from 'chronolog-chess-lens'
import * as chess from './chess-game.mjs'
import { boardText, findMove, moveText, plyColor } from './chess-text.mjs'

// The shared checkpoint is the chess lens document; PGN is the export.
const documentText = game => canonicalText(chessLens.document(chess.gameDocument(game)))

const assets = globalThis.chessAssets
const $ = selector => document.querySelector(selector)
const decode = base64 => Uint8Array.fromBase64 ? Uint8Array.fromBase64(base64)
  : Uint8Array.from(atob(base64), char => char.charCodeAt(0))
const number = n => n.toLocaleString('en-US')

class Engine {
  #worker = null
  #lines = null
  #queue = Promise.resolve()
  #wasm = null
  #listen(pattern, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.stop(); reject(Error('The engine did not answer in time.')) }, ms)
      this.#lines = line => {
        if (!pattern.test(line)) return
        clearTimeout(timer)
        this.#lines = null
        resolve(line)
      }
    })
  }
  async #start() {
    if (this.#worker) return
    this.#wasm ??= decode(assets.wasm)
    const source = chess.engineWorkerSource(assets.glue)
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
    try { this.#worker = new Worker(url) } finally { URL.revokeObjectURL(url) }
    this.#worker.onmessage = ({ data }) => { if (typeof data === 'string') this.#lines?.(data) }
    this.#worker.onerror = () => this.stop()
    const ready = this.#listen(/^uciok/, 20000)
    this.#worker.postMessage(this.#wasm.slice())
    this.#worker.postMessage('uci')
    await ready
  }
  search(request) {
    const run = async () => {
      await this.#start()
      const { setup, search } = chess.engineCommands(request)
      const ready = this.#listen(/^readyok/, 10000)
      for (const command of setup) this.#worker.postMessage(command)
      await ready
      const done = this.#listen(/^bestmove/, 25000)
      for (const command of search) this.#worker.postMessage(command)
      return chess.bestMove(await done)
    }
    const job = this.#queue.then(run)
    this.#queue = job.catch(() => {})
    return job
  }
  stop() {
    this.#worker?.terminate()
    this.#worker = null
    this.#lines = null
  }
}

const engine = new Engine()
const search = request => engine.search(request)

let state = chess.newGame(chess.DEMO_OPENING)
let base = state, pending = [], described = {}
let revision = 0, savedRevision = 0, generation = 0
let thinking = false, autoplay = false, notice = '', noticeTimer, verifyTimer
let orientation = COLOR.white
// Local, per-browser knowledge of engine moves. Never part of the document.
const checks = new Map()

const board = new Chessboard($('#board'), {
  position: chess.view(state).fen,
  orientation,
  assetsCache: true,
  style: { cssClass: 'chronolog', borderType: BORDER_TYPE.none, showCoordinates: true, animationDuration: 180 },
  extensions: [{ class: Markers, props: { autoMarkers: MARKER_TYPE.frame } }, { class: PromotionDialog }],
})

function say(text) {
  notice = text
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { notice = ''; render() }, 3500)
  render()
}

function sideOf(color) { return color === 'w' ? 'white' : 'black' }
function engineSide(white, black) {
  return white && black ? 'both' : white ? 'white' : black ? 'black' : 'none'
}
function engineOwns(color) { return state.engineSide === 'both' || state.engineSide === sideOf(color) }

function local(action, { trigger = true } = {}) {
  let next
  try {
    if (action.type === 'move') next = chess.playMove(state, action.uci)
    else if (action.type === 'engine') next = chess.playMove(state, action.uci, action)
    else if (action.type === 'side' || action.type === 'nodes') {
      next = { ...state, ...(action.type === 'side' ? { engineSide: action.side } : { engineNodes: action.nodes }) }
      chess.serializePgn(next)
    } else if (action.type === 'new') next = chess.newGame(action.opening, state)
  } catch (error) {
    say(error.message)
    return false
  }
  if (savedRevision === revision) { base = state; pending = [] }
  pending.push(action)
  state = next
  revision++
  if (action.type !== 'engine') autoplay = false
  render(true)
  globalThis.chronologDesktop?.changed()
  if (trigger && chess.engineToMove(state)) void think({ auto: true })
  return true
}

// Plays one engine move from this browser. The human move that triggered it
// is captured by the Desktop first, so each move is its own history point.
async function think({ auto = false } = {}) {
  if (thinking) return
  const token = generation, from = chess.view(state).position, nodes = state.engineNodes
  const request = { start: state.start, moves: state.moves.map(move => move.uci), nodes, hash: chess.ENGINE.hash }
  const waitFor = revision
  let played = false
  thinking = true
  autoplay = auto && state.engineSide === 'both'
  render()
  try {
    const uci = await search(request)
    const connected = !!globalThis.chronologDesktop
    for (let waited = 0; connected && savedRevision < waitFor && waited < 8000; waited += 60)
      await new Promise(resolve => setTimeout(resolve, 60))
    if (token !== generation || chess.view(state).position !== from) return
    thinking = false
    played = local({ type: 'engine', uci, nodes, hash: chess.ENGINE.hash }, { trigger: false })
    if (played) checks.set(chess.view(state).position, { status: 'here' })
  } catch (error) {
    if (token === generation) say(error.message)
  } finally {
    if (token === generation) { thinking = false; render() }
  }
  // Engine against engine continues from the browser that started it.
  if (played && autoplay && chess.engineToMove(state)) setTimeout(() => {
    if (token === generation && autoplay && !thinking) void think({ auto: true })
  }, 650)
}

function moveInput(event) {
  const { game } = chess.view(state)
  switch (event.type) {
    case INPUT_EVENT_TYPE.moveInputStarted: {
      if (thinking) { say('Stockfish is thinking.'); return false }
      if (game.isGameOver()) { say('The game is over. Start a new game or fork an earlier move.'); return false }
      const piece = event.piece
      if (!piece || piece[0] !== game.turn()) return false
      if (engineOwns(game.turn())) {
        say(`Stockfish plays ${game.turn() === 'w' ? 'White' : 'Black'}. Press Engine move, or change the players.`)
        return false
      }
      return true
    }
    case INPUT_EVENT_TYPE.validateMoveInput: {
      const moves = game.moves({ square: event.squareFrom, verbose: true }).filter(move => move.to === event.squareTo)
      if (!moves.length) {
        say(`Illegal move: ${event.squareFrom}–${event.squareTo}.`)
        return false
      }
      if (moves[0].promotion) {
        board.showPromotionDialog(event.squareTo, game.turn() === 'w' ? COLOR.white : COLOR.black, result => {
          if (result?.type === PROMOTION_DIALOG_RESULT_TYPE.pieceSelected)
            local({ type: 'move', uci: event.squareFrom + event.squareTo + result.piece.charAt(1) })
          else render(true)
        })
        return true
      }
      setTimeout(() => local({ type: 'move', uci: moves[0].lan }))
      return true
    }
  }
}
board.enableMoveInput(moveInput)

// Keyboard and screen-reader play: type a move in algebraic notation (e4, Nf3, O-O, e7e8q)
$('#move-entry').addEventListener('keydown', event => {
  if (event.key !== 'Enter') return
  event.preventDefault()
  const { game } = chess.view(state)
  const turn = game.turn()
  if (thinking) return say('Stockfish is thinking.')
  if (game.isGameOver()) return say('The game is over. Start a new game or fork an earlier move.')
  if (engineOwns(turn)) return say(`Stockfish plays ${turn === 'w' ? 'White' : 'Black'}. Press Engine move, or change the players.`)
  const move = findMove(game.moves({ verbose: true }), event.target.value)
  if (!move) return say(`Not a legal move here: ${event.target.value.trim() || 'nothing typed'}.`)
  event.target.value = ''
  local({ type: 'move', uci: move.lan })
})

function verificationText(entry, move) {
  const params = `${chess.ENGINE.name} · ${number(move.engine.nodes)} nodes · ${move.engine.hash} MB hash · 1 thread`
  if (move.engine.build !== chess.engineBuild) return ['other', 'Recorded by another engine build. ' + params]
  switch (entry?.status) {
    case 'here': return ['here', 'Played in this browser. Other browsers can re-run the search to check it. ' + params]
    case 'reproduced': return ['ok', 'Verified in this browser: the same search found the same move. ' + params]
    case 'differs': return ['bad', `Not reproduced here: the same search plays ${entry.found}. ` + params]
    case 'checking': return ['wait', 'Re-running the search to check this move… ' + params]
    default: return ['signed', 'Played in another browser and signed there. Verify re-runs the search here. ' + params]
  }
}

function status(game) {
  if (thinking) return `Stockfish is thinking · ${number(state.engineNodes)} nodes`
  const side = game.turn() === 'w' ? 'White' : 'Black', other = game.turn() === 'w' ? 'Black' : 'White'
  if (game.isCheckmate()) return `Checkmate · ${other} wins`
  if (game.isStalemate()) return 'Draw · stalemate'
  if (game.isInsufficientMaterial()) return 'Draw · insufficient material'
  if (game.isThreefoldRepetition()) return 'Draw · threefold repetition'
  if (game.isDraw()) return 'Draw · fifty-move rule'
  return `${side} to move${game.inCheck() ? ' · check' : ''}`
}

let spokenMoves = -1
function render(animate = false) {
  const { game, ids, fen } = chess.view(state)
  void board.setPosition(fen, animate)
  board.removeMarkers(MARKER_TYPE.square)
  board.removeMarkers(MARKER_TYPE.circleDanger)
  const last = state.moves.at(-1)
  if (last) for (const square of [last.uci.slice(0, 2), last.uci.slice(2, 4)]) board.addMarker(MARKER_TYPE.square, square)
  if (game.inCheck()) {
    const king = game.findPiece({ type: 'k', color: game.turn() })[0]
    if (king) board.addMarker(MARKER_TYPE.circleDanger, king)
  }
  $('#status').textContent = notice || status(game)
  // In words for screen readers: the board on request, the last move once when it is made
  $('#board-text').textContent = boardText(fen)
  if (state.moves.length !== spokenMoves) {
    spokenMoves = state.moves.length
    $('#last-move').textContent = last ? moveText(last, plyColor(state.start.split(' ')[1], state.moves.length - 1)) : ''
  }
  $('#status').classList.toggle('notice', !!notice)
  document.body.classList.toggle('thinking', thinking)
  $('#white-player').value = engineOwns('w') ? 'engine' : 'human'
  $('#black-player').value = engineOwns('b') ? 'engine' : 'human'
  $('#nodes').value = String(state.engineNodes)
  $('#engine-move').disabled = thinking || game.isGameOver()
  $('#engine-move').textContent = thinking ? 'Thinking…' : 'Engine move'

  const opening = chess.OPENINGS.find(item => item.id === state.opening)
  const fresh = opening && state.moves.length === opening.moves.split(' ').filter(Boolean).length
  $('#prompt').hidden = !fresh
  if (fresh) {
    $('#prompt strong').textContent = opening.name
    $('#prompt span').textContent = opening.prompt
  }

  const list = $('#moves')
  list.replaceChildren()
  const startParts = state.start.split(' ')
  let moveNumber = Number(startParts[5]), white = startParts[1] === 'w', row
  state.moves.forEach((move, i) => {
    if (white || !row) {
      row = document.createElement('li')
      const n = document.createElement('span')
      n.className = 'n'
      n.textContent = moveNumber + (white ? '.' : '…')
      row.append(n)
      if (!white) row.append(Object.assign(document.createElement('span'), { className: 'm' }))
      list.append(row)
    }
    const cell = document.createElement('span')
    cell.className = 'm' + (i === state.moves.length - 1 ? ' last' : '')
    cell.textContent = move.san
    if (move.engine) {
      const [kind, text] = verificationText(checks.get(ids[i + 1]), move)
      const badge = document.createElement('span')
      badge.className = 'sf ' + kind
      badge.textContent = { ok: 'SF ✓', bad: 'SF ✗', here: 'SF', wait: 'SF …', other: 'SF ?' }[kind]
      badge.title = text
      cell.append(badge)
    }
    row.append(cell)
    if (!white) moveNumber++
    white = !white
  })
  list.lastElementChild?.scrollIntoView({ block: 'nearest' })

  const lastEngine = [...state.moves.keys()].reverse().find(i => state.moves[i].engine)
  const proof = $('#proof')
  proof.hidden = lastEngine === undefined
  let unchecked = false
  if (lastEngine !== undefined) {
    const move = state.moves[lastEngine]
    const [kind, text] = verificationText(checks.get(ids[lastEngine + 1]), move)
    proof.className = 'proof ' + kind
    proof.querySelector('b').textContent = 'Engine: ' + move.san
    proof.querySelector('span').textContent = text
    unchecked = kind === 'signed'
  }
  $('#verify').hidden = !unchecked
}

// Re-run recent engine moves that this browser has not checked yet. Only on request: a visitor
// sees the signed move without paying for its search (Verify, or the Desktop's audit replay).
function verifyRecent() {
  clearTimeout(verifyTimer)
  const token = generation
  verifyTimer = setTimeout(async () => {
    const todo = chess.engineMoves(state).filter(item => !checks.has(item.id) && item.move.engine.build === chess.engineBuild)
      .reverse().slice(0, 6)
    for (const item of todo) {
      if (token !== generation) return
      checks.set(item.id, { status: 'checking' })
      render()
      try {
        const found = await search(item.request)
        let san = found
        try { san = chess.playMove({ ...state, moves: state.moves.slice(0, item.index) }, found).moves.at(-1).san } catch { /* raw */ }
        checks.set(item.id, found === item.move.uci ? { status: 'reproduced' } : { status: 'differs', found: san })
      } catch {
        checks.delete(item.id)
      }
      if (token === generation) render()
    }
  }, 0)
}

function reset(next) {
  generation++
  thinking = false
  autoplay = false
  state = base = next
  pending = []
  savedRevision = revision
  render()
}

globalThis.chronologDesktop?.register({
  mode: 'state',
  observe: () => documentText(state),
  save() {
    const text = documentText(state)
    savedRevision = revision
    described = pending.length
      ? { summary: chess.describeActions(base, pending), scope: chess.scopeOf(base, pending), command: chess.commandFor(base, pending) }
      : {}
    return new TextEncoder().encode(text)
  },
  label: () => described.summary || 'Chess',
  describe: () => described,
  restore(bytes) {
    const next = chess.gameFromDocument(chessLens.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
    reset(next)
  },
  async perform(command) {
    generation++
    thinking = false
    autoplay = false
    const before = state
    const next = await chess.performCommand(state, command, { search })
    // performCommand re-ran every engine step and found the recorded move.
    const ids = chess.lineIds(next.start, next.moves)
    if (command.slice(2).some(step => step.startsWith('e:')))
      for (let i = before.moves.length; i < next.moves.length; i++)
        if (next.moves[i].engine) checks.set(ids[i + 1], { status: 'reproduced' })
    reset(next)
  },
})

$('#engine-move').onclick = () => void think()
$('#white-player').onchange = $('#black-player').onchange = () => {
  local({ type: 'side', side: engineSide($('#white-player').value === 'engine', $('#black-player').value === 'engine') })
}
$('#nodes').onchange = () => local({ type: 'nodes', nodes: Number($('#nodes').value) }, { trigger: false })
for (const opening of chess.OPENINGS) $('#new-game').append(new Option(opening.name, opening.id))
$('#new-game').onchange = () => {
  const opening = $('#new-game').value
  $('#new-game').value = ''
  if (opening) local({ type: 'new', opening }, { trigger: false })
}
$('#verify').onclick = () => verifyRecent()
$('#flip').onclick = () => {
  orientation = orientation === COLOR.white ? COLOR.black : COLOR.white
  void board.setOrientation(orientation, true)
}
function download(name, bytes, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }))
  const link = Object.assign(document.createElement('a'), { href: url, download: name })
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
$('#pgn').onclick = () => download('chronolog-game.pgn', chess.serializePgn(state), 'application/x-chess-pgn')
$('#engine-source').onclick = () => download(assets.sourceName, decode(assets.source), 'application/gzip')
$('#engine-network').onclick = () => {
  try { download(chess.ENGINE.network.name, chess.embeddedNetwork(decode(assets.wasm)), 'application/octet-stream') }
  catch (error) { say(error.message) }
}
$('#notices').textContent = assets.notices
render()

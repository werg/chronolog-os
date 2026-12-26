// SPDX-License-Identifier: MIT
// The Chess app inside its opaque Desktop frame. The document is a PGN game
// (chess-game.mjs). Stockfish runs in a blob Worker whose only fetch is
// answered with the Wasm bytes embedded in this page; there is no network.
import { Chessboard, COLOR, INPUT_EVENT_TYPE, BORDER_TYPE } from 'cm-chessboard/src/Chessboard.js'
import { Markers, MARKER_TYPE } from 'cm-chessboard/src/extensions/markers/Markers.js'
import { PromotionDialog, PROMOTION_DIALOG_RESULT_TYPE } from 'cm-chessboard/src/extensions/promotion-dialog/PromotionDialog.js'
import { canonicalText } from 'chronolog-format-lens'
import { chessLens } from 'chronolog-chess-lens'
import * as chess from './chess-game.ts'
import { boardText, findMove, moveText, plyColor } from './chess-text.ts'
// The Desktop's words for trust (kit helpers/trust.mjs) and its design system, bundled from the
// Tendriller checkout the app is built for (chess.mjs aliases), so a badge reads the same here
import { runVerify, trustBadge, verifySummary } from 'chronolog-trust'
import { badge, button, installDesign } from 'chronolog-desktop-design'

// The shared checkpoint is the chess lens document; PGN is the export.
const documentText = game => canonicalText(chessLens.document(chess.gameDocument(game)))

const assets = globalThis.chessAssets
const $ = selector => document.querySelector(selector)
const decode = base64 => Uint8Array.fromBase64 ? Uint8Array.fromBase64(base64)
  : Uint8Array.from(atob(base64), char => char.charCodeAt(0))
const number = n => n.toLocaleString('en-US')

class Engine {
  #worker: Worker | null = null
  #lines: ((line: string) => void) | null = null
  #heard: string[] = []
  #queue: Promise<unknown> = Promise.resolve()
  #wasm: Uint8Array | null = null
  #listen(pattern, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.stop(); reject(Error('The engine did not answer in time.')) }, ms)
      this.#heard = []
      this.#lines = line => {
        this.#heard.push(line)
        if (!pattern.test(line)) return
        clearTimeout(timer)
        this.#lines = null
        resolve(this.#heard)
      }
    })
  }
  async #start() {
    if (this.#worker) return
    this.#wasm ??= decode(assets.wasm)
    const source = chess.engineWorkerSource(assets.glue)
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
    let worker
    try { worker = this.#worker = new Worker(url) } finally { URL.revokeObjectURL(url) }
    worker.onmessage = ({ data }: { data?: any }) => { if (typeof data === 'string') this.#lines?.(data) }
    worker.onerror = () => this.stop()
    const ready = this.#listen(/^uciok/, 20000)
    worker.postMessage(this.#wasm.slice())
    worker.postMessage('uci')
    await ready
  }
  search(request) {
    const run = async () => {
      await this.#start()
      const { setup, search } = chess.engineCommands(request)
      const ready = this.#listen(/^readyok/, 10000)
      for (const command of setup) (this.#worker as Worker).postMessage(command)
      await ready
      const done = this.#listen(/^bestmove/, 25000)
      for (const command of search) (this.#worker as Worker).postMessage(command)
      // The move and the analysis it came with: depth, score and principal variation
      return chess.searchResult(await done)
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
let base = state, pending: Record<string, unknown>[] = [], described: { summary?: string, scope?: string, command?: unknown } = {}
let revision = 0, savedRevision = 0, generation = 0
let thinking = false, autoplay = false, notice = '', noticeTimer
let orientation = COLOR.white
// Local, per-browser knowledge of engine moves, by chess.checkKey (the line, the settings and the
// analysis that were checked). Never part of the document.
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
    say((error as Error).message)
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
  // In a window with seats only a seated player asks the engine (the Desktop refuses others)
  if (!chess.seatGate(seats, chess.view(state).turn).act) return say('Play White or Black to ask the engine.')
  const token = generation, from = chess.view(state).position, nodes = state.engineNodes
  const request = { start: state.start, moves: state.moves.map(move => move.uci), nodes, hash: chess.ENGINE.hash }
  const waitFor = revision
  let played = false
  thinking = true
  autoplay = auto && state.engineSide === 'both'
  render()
  try {
    const found = await search(request)
    const connected = !!globalThis.chronologDesktop
    for (let waited = 0; connected && savedRevision < waitFor && waited < 8000; waited += 60)
      await new Promise(resolve => setTimeout(resolve, 60))
    if (token !== generation || chess.view(state).position !== from) return
    thinking = false
    played = local({ type: 'engine', uci: found.uci, nodes, hash: chess.ENGINE.hash, ...found.analysis }, { trigger: false })
    if (played) checks.set(chess.checkKey(chess.view(state).position, state.moves.at(-1)), { status: 'here' })
  } catch (error) {
    if (token === generation) say((error as Error).message)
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
      const gate = chess.seatGate(seats, game.turn())
      if (!gate.move && !engineOwns(game.turn())) { say(gate.reason); return false }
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
  const gate = chess.seatGate(seats, turn)
  if (!gate.move && !engineOwns(turn)) return say(gate.reason)
  if (engineOwns(turn)) return say(`Stockfish plays ${turn === 'w' ? 'White' : 'Black'}. Press Engine move, or change the players.`)
  const move = findMove(game.moves({ verbose: true }), event.target.value)
  if (!move) return say(`Not a legal move here: ${event.target.value.trim() || 'nothing typed'}.`)
  event.target.value = ''
  local({ type: 'move', uci: move.lan })
})

// Who made each move comes from the Desktop's signed history of this window (bridge `history`),
// the others in the window from its presence (chess-game.mjs moveAuthors)
let history: unknown[] = [], viewers: { label?: unknown }[] = []
// White and Black seats when the window has them (the Desktop's `seats`): null means anyone moves
let seats: ({ held?: boolean, mine?: boolean, by?: string, idleAt: number } | null)[] | null = null

function engineBadge(entry, move, signer) {
  return trustBadge({ signer, ...chess.engineEvidence(move, entry?.status) })
}

function verificationText(entry, move, signer): [kind: string, text: string, badge: ReturnType<typeof engineBadge>] {
  const params = `${chess.ENGINE.name} · ${number(move.engine.nodes)} nodes · ${move.engine.hash} MB hash · 1 thread`
  const b = engineBadge(entry, move, signer)
  if (move.engine.build !== chess.engineBuild) return ['other', 'Recorded by another engine build, so this browser cannot run it again. ' + params, b]
  switch (entry?.status) {
    case 'here': return ['here', 'Played in this browser. Other browsers can re-run the search to check it. ' + params, b]
    case 'reproduced': return ['ok', `Verified in this browser: ${chess.reproducedText(move)}. ` + params, b]
    case 'differs': return ['bad', `Not reproduced here: the same search plays ${entry.found}. The game keeps the signed move. ` + params, b]
    case 'checking': return ['wait', 'Re-running the search to check this move… ' + params, b]
    default: return ['signed', `Played in ${signer ? signer + '’s' : 'another'} browser and signed there. Verify re-runs the search here. ` + params, b]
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
  const gate = chess.seatGate(seats, game.turn())
  $('#engine-move').disabled = thinking || game.isGameOver() || !gate.act
  $('#engine-move').title = gate.act ? '' : 'Play White or Black to ask the engine'
  for (const control of ['#white-player', '#black-player', '#nodes', '#new-game']) {
    $(control).disabled = !gate.act
    $(control).title = gate.act ? '' : 'Play White or Black to change the game'
  }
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
  const authors = chess.moveAuthors(state, history)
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
    if (authors[i]) {
      cell.dataset.by = authors[i]
      cell.title = (move.engine ? 'Stockfish, run by ' : 'Played by ') + authors[i]
    }
    if (move.engine) {
      const [kind, text, b] = verificationText(checks.get(chess.checkKey(ids[i + 1], move)), move, authors[i])
      const mark = document.createElement('span')
      mark.className = 'sf ' + kind
      mark.dataset.trust = b.state
      mark.textContent = { ok: 'SF ✓', bad: 'SF ✗', here: 'SF', wait: 'SF …', other: 'SF ?' }[kind] ?? 'SF'
      mark.title = b.text + ' · ' + text
      cell.append(mark)
    }
    row.append(cell)
    if (!white) moveNumber++
    white = !white
  })
  list.lastElementChild?.scrollIntoView({ block: 'nearest' })
  renderPlayers(authors)

  const lastEngine = [...state.moves.keys()].reverse().find(i => state.moves[i].engine)
  const proof = $('#proof')
  proof.hidden = lastEngine === undefined
  let canVerify = false
  if (lastEngine !== undefined) {
    const move = state.moves[lastEngine]
    const [kind, text, b] = verificationText(checks.get(chess.checkKey(ids[lastEngine + 1], move)), move, authors[lastEngine])
    proof.className = 'proof ' + kind
    proof.dataset.trust = b.state
    proof.querySelector('b').textContent = 'Engine: ' + move.san
    // An element's dataset is read-only: assigning it throws, and the throw stopped local() before
    // it told the Desktop, so an engine move was never saved
    const trust = badge(b.text, b.tone, { title: b.detail })
    trust.dataset.trust = b.state
    proof.querySelector('.trust').replaceChildren(trust)
    proof.querySelector('.detail').textContent = text
    // The search's own view of the position it moved from: the score, how deep, the line it expects
    const analysis = chess.analysisView(state, lastEngine)
    proof.querySelector('.analysis').hidden = !analysis
    const bar = $('#eval')
    bar.hidden = !analysis
    if (analysis) {
      $('#score').textContent = analysis.score
      $('#depth').textContent = String(analysis.depth)
      $('#pv').textContent = analysis.line
      bar.style.setProperty('--white', analysis.white + '%')
      bar.setAttribute('aria-label', `Stockfish before ${move.san}: ${analysis.score}, depth ${analysis.depth}`)
      bar.title = bar.getAttribute('aria-label')
    }
    canVerify = b.canVerify && kind !== 'other' && kind !== 'wait'
  } else $('#eval').hidden = true
  verifyButton.hidden = !canVerify
}

// "White: Ada · Black: Stockfish (run by Bo) · Also here: Cy", from the signed history and the
// window's other viewers. Names who moved; it does not reserve a side for anyone.
function renderPlayers(authors) {
  const sides = { w: new Set<string>(), b: new Set<string>() }
  const first = chess.view({ ...state, moves: [] }).turn
  state.moves.forEach((move, i) => {
    if (!authors[i]) return
    sides[plyColor(first, i)].add(move.engine ? `Stockfish (run by ${authors[i]})` : authors[i])
  })
  const playing = new Set([...sides.w, ...sides.b].map(name => name.replace(/^Stockfish \(run by (.*)\)$/u, '$1')))
  const watching = [...new Set(viewers.map(v => typeof v?.label === 'string' ? v.label.slice(0, 40) : '').filter(name => name && !playing.has(name)))]
  const parts: string[] = []
  if (sides.w.size) parts.push('White: ' + [...sides.w].join(', '))
  if (sides.b.size) parts.push('Black: ' + [...sides.b].join(', '))
  if (watching.length) parts.push('Also here: ' + watching.join(', '))
  const node = $('#seats')
  const activeSeats = seats
  if (activeSeats) return renderSeats(node, watching.filter(name => !activeSeats.some(seat => seat?.by === name)))
  node.hidden = !parts.length
  node.textContent = parts.join(' · ')
}

// White and Black as seats (the mechanism; people only play a side): who plays each, Play for a
// free one, Take over for one whose player saved nothing for ten minutes (the Desktop frees it
// then; turn-seats.mjs). A writer already plays a free side when the board opens (the Desktop
// seats it), so Play shows only to someone who watches; whoever plays a side sees no Play or
// Take over, only one Stop playing.
let idleTimer: ReturnType<typeof setTimeout> | undefined
function renderSeats(node, watching) {
  if (!seats) return
  node.hidden = false
  const now = Date.now()
  clearTimeout(idleTimer)
  const next = Math.min(...seats.map(seat => seat && seat.idleAt > now ? seat.idleAt : Infinity))
  if (next < Infinity) idleTimer = setTimeout(render, Math.min(next - now + 50, 2 ** 31 - 1))
  const playing = seats.some(seat => seat?.mine)
  node.replaceChildren(...seats.slice(0, 2).map((seat, slot) => {
    const name = slot ? 'Black' : 'White'
    const idle = !!seat?.held && !seat.mine && seat.idleAt <= now
    const row = document.createElement('span')
    row.className = 'seat'
    row.dataset.slot = String(slot)
    row.dataset.state = seat?.mine ? 'mine' : idle ? 'idle' : seat?.held ? 'taken' : 'free'
    row.append(name + ': ' + (seat?.mine ? `${seat.by} (you)` : idle ? `${seat.by} (away)` : seat?.held ? seat.by : 'free') + ' ')
    if (seat?.mine || (!playing && (!seat?.held || idle))) {
      const take = !seat?.mine
      const b = button(idle ? `Take over ${name}` : take ? `Play ${name}` : 'Stop playing', { variant: take ? 'primary' : 'ghost', size: 'sm',
        title: idle ? `${seat.by} saved nothing for ten minutes: play ${name} instead`
          : take ? `Play ${name}: only you move its pieces until you stop playing` : `Stop playing ${name}`,
        onClick: async () => {
          b.disabled = true
          try { await globalThis.chronologDesktop?.seat(slot, take) } catch (error) { say((error as Error).message) } finally { b.disabled = false }
        } })
      b.dataset.seat = String(slot)
      row.append(b)
    }
    return row
  }), ...(watching.length ? [Object.assign(document.createElement('span'), { textContent: 'Watching: ' + watching.join(', ') })] : []))
}

// Re-run recent engine moves that this browser has not checked yet. Only on request: a visitor
// sees the signed move without paying for its search (Verify, or the Desktop's audit replay).
// Each must give the same move and the same analysis (chess-game.mjs compareSearch).
const verifyProgress = Object.assign(document.createElement('p'), { id: 'verify-progress', hidden: true })
verifyProgress.setAttribute('aria-live', 'polite')
const verifyButton = button('Verify', { variant: 'secondary', size: 'sm',
  title: 'Run the engine’s search again in this browser and compare the move and analysis', onClick: () => void verifyRecent() })
verifyButton.id = 'verify'
verifyButton.hidden = true
async function verifyRecent() {
  const token = generation
  const authors = chess.moveAuthors(state, history)
  const todo = chess.engineMoves(state).filter(item => !checks.has(item.key) && item.move.engine.build === chess.engineBuild)
    .reverse().slice(0, 6)
  const signer = [...new Set(todo.map(item => authors[item.index]).filter(Boolean))].join(' and ') || null
  verifyButton.disabled = true
  verifyProgress.hidden = false
  type Differs = { move: string, found: string, same: boolean }
  let differs = (null as Differs | null)
  const run = await runVerify({
    onProgress: p => { verifyProgress.textContent = `Running the search again · ${(p.elapsedMs / 1000).toFixed(1)} s` },
    async verify() {
      let verified = 0, overturned = 0
      for (const item of todo) {
        if (token !== generation) break
        checks.set(item.key, { status: 'checking' })
        render()
        try {
          const found = await search(item.request)
          let san = found.uci
          try { san = chess.playMove({ ...state, moves: state.moves.slice(0, item.index) }, found.uci).moves.at(-1).san } catch { /* raw */ }
          const status = chess.compareSearch(item.move, found)
          checks.set(item.key, status === 'reproduced' ? { status } : { status, found: san })
          if (status === 'reproduced') verified++
          else { overturned++; differs ??= { move: item.move.san, found: san, same: found.uci === item.move.uci } }
        } catch (error) {
          checks.delete(item.key)
          throw error
        } finally { if (token === generation) render() }
      }
      return { verified: verified + overturned, overturned }
    },
  })
  verifyButton.disabled = false
  verifyProgress.textContent = run.outcome === 'overturned'
    ? ((differs as Differs).same ? `Not reproduced: the same search here plays ${(differs as Differs).found} but with a different analysis than ${signer ?? 'its signer'} signed.`
      : `Not reproduced: the same search here plays ${(differs as Differs).found}, not ${(differs as Differs).move}.`) + ' The game keeps the signed move; fork the window to continue from your own.'
    : verifySummary(run, { signer })
  if (token === generation) render()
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
        if (next.moves[i].engine) checks.set(chess.checkKey(ids[i + 1], next.moves[i]), { status: 'reproduced' })
    reset(next)
  },
  // Who signed each saved step, and who else is in the window (the Desktop's bridge)
  history(entries) { history = entries; render() },
  seats(list) { seats = Array.isArray(list) ? list : null; render() },
  presence(list) { viewers = list; render() },
  // A small picture of the board for others' window summaries, from the position itself
  preview: () => boardPicture(chess.view(state).fen),
})

function boardPicture(fen, size = 192) {
  const canvas = Object.assign(document.createElement('canvas'), { width: size, height: size })
  const ctx = (canvas.getContext('2d') as CanvasRenderingContext2D), cell = size / 8
  const glyphs = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' }
  const rows = fen.split(' ')[0].split('/')
  const flipped = orientation === COLOR.black
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = `${Math.round(cell * 0.86)}px "Segoe UI Symbol","Noto Sans Symbols 2","DejaVu Sans",sans-serif`
  rows.forEach((row, r) => {
    let f = 0
    for (const ch of row) {
      if (/\d/.test(ch)) { for (let k = 0; k < Number(ch); k++, f++) square(r, f, null); continue }
      square(r, f++, ch)
    }
  })
  function square(r, f, piece) {
    const x = (flipped ? 7 - f : f) * cell, y = (flipped ? 7 - r : r) * cell
    ctx.fillStyle = (r + f) % 2 ? '#769656' : '#eeeed2'
    ctx.fillRect(x, y, cell, cell)
    if (!piece) return
    const white = piece === piece.toUpperCase()
    ctx.lineWidth = Math.max(1, cell / 14)
    ctx.strokeStyle = white ? '#222' : '#f4f4f4'
    ctx.fillStyle = white ? '#fff' : '#111'
    const glyph = glyphs[piece.toLowerCase()]
    ctx.strokeText(glyph, x + cell / 2, y + cell * 0.54)
    ctx.fillText(glyph, x + cell / 2, y + cell * 0.54)
  }
  return canvas
}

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
$('#proof .verify-row').append(verifyButton, verifyProgress)
// The Desktop's design tokens follow the Desktop theme the bridge reports
installDesign(document)
const root = document.documentElement
const followTheme = () => { root.dataset.theme = root.dataset.desktopTheme === 'dark' ? 'dark' : 'light' }
new MutationObserver(followTheme).observe(root, { attributes: true, attributeFilter: ['data-desktop-theme'] })
followTheme()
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
  catch (error) { say((error as Error).message) }
}
$('#notices').textContent = assets.notices
render()

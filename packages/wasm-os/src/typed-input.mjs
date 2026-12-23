// SPDX-License-Identifier: MIT
// Browser-safe: text typed or pasted for a process, of any length. A process takes only so much
// waiting input at once and refuses the rest (`proc:inbox_full`), so a long text goes in pieces, one
// after the other. What is typed meanwhile follows it. Ctrl-C drops what was not sent yet. The
// terminals of the OS and of its hosts share this; how a piece becomes a write is theirs.
import { processRefusal } from './proc-interactions.mjs'

/** @import { ProcView } from './shapes.mjs' */

/** What one piece takes in a step's inputs, which are JSON: `"` counts twice, a control character up to six times. */
export const INPUT_PIECE_BYTES = 32 * 1024
const MIN_PIECE_BYTES = 1024
const INTERRUPT = '\x03'
/** The longest key sequence kept in one piece: a program that sees only its ESC takes that for the key. */
const KEY_SEQUENCE = 16

/** @param {number} c a code point */
function bytesInJson(c) {
  if (c < 0x20) return c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6
  if (c < 0x80) return c === 0x22 || c === 0x5c ? 2 : 1
  if (c < 0x800) return 2
  if (c >= 0xd800 && c <= 0xdfff) return 6
  return c < 0x10000 ? 3 : 4
}

/** Where the first piece of `text` ends: after a whole character. @param {string} text @param {number} maxBytes */
function pieceEnd(text, maxBytes) {
  let bytes = 0, at = 0
  while (at < text.length) {
    const c = /** @type {number} */ (text.codePointAt(at))
    bytes += bytesInJson(c)
    if (bytes > maxBytes) {
      const escape = text.lastIndexOf('\x1b', at)
      return escape > 0 && at - escape < KEY_SEQUENCE ? escape : at
    }
    at += c > 0xffff ? 2 : 1
  }
  return at
}

/** Whether `text` needs more than one piece. @param {string} text @param {number} [maxBytes] */
export const isLongInput = (text, maxBytes = INPUT_PIECE_BYTES) => text.length > maxBytes / 6 && pieceEnd(text, maxBytes) < text.length

/** The process that terminal input to `pid` reaches: the child it waits for, if any. @param {Readonly<Record<string, ProcView>>} procs @param {string} pid @returns {ProcView | null} */
export function foregroundProcess(procs, pid) {
  let proc = Object.hasOwn(procs, pid) ? procs[pid] : null
  for (let depth = 0; depth < 16 && proc?.status === 'waiting' && proc.waitReason === 'child'; depth++) {
    const { waitPid } = proc
    const child = Object.values(procs).find(p => p.guestPid === waitPid && p.status !== 'exited' && p.status !== 'killed')
    if (child === undefined) break
    proc = child
  }
  return proc
}

const ended = (/** @type {ProcView | null} */ proc) => proc?.status === 'exited' || proc?.status === 'killed'
const refusedFor = (/** @type {unknown} */ error, /** @type {string} */ code) => {
  const { reason, message } = /** @type {{ reason?: unknown, message?: unknown }} */ (error ?? {})
  return [reason, message].some(text => typeof text === 'string' && text.split(/[^\w:]/u).some(word => word === code || word.endsWith(':' + code)))
}

const noRoom = (/** @type {unknown} */ error) => refusedFor(error, 'proc:inbox_full') || refusedFor(error, 'proc:http_pending')

/**
 * @typedef {object} TypedInputOptions
 * @property {(piece: string, at: { offset: number, attempt: number }) => Promise<unknown>} send
 *   delivers one piece and settles once the process took or refused it. `offset` counts from the start
 *   of this input, `attempt` the refusals so far: together they name the write, also when it is retried
 * @property {() => ProcView | null | Promise<ProcView | null>} getProc the process the input reaches (`foregroundProcess`), as it is now
 * @property {() => Promise<unknown>} [interrupt] a SIGINT, which is never refused: for a Ctrl-C there is no room for
 * @property {(waiting: { left: number } | null) => void} [onWaiting] the process has no room for the
 *   `left` characters that remain (`proc:input_waiting` says so in words); null: it goes on
 * @property {(error: unknown, unsent: string) => void} [onStop] a piece failed: `unsent` starts with it, and nothing after it was sent
 * @property {number} [pieceBytes]
 */
/**
 * One terminal's input to one process.
 * @param {TypedInputOptions} options
 */
export function createTypedInput({ send, getProc, interrupt, onWaiting = () => {}, onStop = () => {}, pieceBytes = INPUT_PIECE_BYTES }) {
  // What the process has not taken yet, with the piece on its way
  let rest = ''
  let offset = 0, attempt = 0, size = pieceBytes
  let drops = 0, moves = 0
  let running = false
  /** @type {(() => void) | null} */
  let wake = null

  /** Wait until the process is another than the one that refused, or its input was dropped. @param {string | null | undefined} stateRoot @param {number} before */
  async function untilMoved(stateRoot, before) {
    for (;;) {
      const seen = moves
      // A refusal is itself a write that changes the page: only another state is worth another try
      if ((await getProc())?.stateRoot !== stateRoot || drops !== before) return
      if (moves === seen) await new Promise(resolve => { wake = () => resolve(undefined) })
      wake = null
      if (drops !== before) return
    }
  }

  /** After a refusal of `piece`: returns when it is worth another try, throws when none is. @param {string} piece @param {number} before @param {unknown} error */
  async function refused(piece, before, error) {
    if (!noRoom(error)) throw error
    const full = refusedFor(error, 'proc:inbox_full')
    if (full && piece === INTERRUPT && interrupt !== undefined) {
      await interrupt()
      if (drops === before) rest = rest.slice(1)
      return
    }
    const proc = await getProc()
    if (drops !== before) return
    const smaller = Math.max(Math.min(MIN_PIECE_BYTES, size), size >> 1)
    if (proc?.httpRequest || proc?.inbox?.some(d => d.kind !== 'output')) {
      onWaiting({ left: rest.length })
      try { await untilMoved(proc.stateRoot, before) } finally { onWaiting(null) }
    } else if (full && smaller === size) throw error
    // With nothing else waiting, what the process was started with (arguments, environment) takes the room
    if (full) size = smaller
  }

  async function run() {
    running = true
    let sent = false
    try {
      while (rest !== '') {
        if (sent && ended(await getProc()) && rest !== '') throw processRefusal('proc:terminated')
        const before = drops
        const piece = rest.slice(0, rest.startsWith(INTERRUPT) ? 1 : pieceEnd(rest, size))
        if (piece === '') break
        try {
          await send(piece, { offset, attempt })
        } catch (error) {
          attempt++
          if (drops === before) await refused(piece, before, error)
          // Dropped meanwhile: what was typed since still goes, a Ctrl-C above all
          else if (!noRoom(error)) onStop(error, '')
          continue
        }
        offset += piece.length
        attempt = 0
        sent = true
        if (drops === before) rest = rest.slice(piece.length)
      }
    } catch (error) {
      const unsent = rest
      rest = ''
      running = false
      onStop(sent && refusedFor(error, 'proc:terminated') ? Object.assign(processRefusal('proc:input_unread'), { cause: error }) : error, unsent)
      return
    }
    running = false
  }

  /** Forget what was not sent yet. A piece on its way still arrives. */
  function drop() {
    rest = ''
    drops++
    wake?.()
  }

  return {
    /** Send `text` after all that was typed before it. Ctrl-C by itself first drops what still waits here. @param {string} text */
    type(text) {
      if (text === INTERRUPT) drop()
      rest += text
      if (!running && rest !== '') void run()
    },
    drop,
    /** The host calls this whenever the process may have changed. */
    changed() {
      moves++
      wake?.()
    },
    /** Whether something typed was not taken yet: what is typed now goes through here too, to stay behind it. */
    get busy() { return running },
  }
}

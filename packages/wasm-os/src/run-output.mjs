// SPDX-License-Identifier: MIT
// Browser-safe: what a run or a process printed, whatever way it was recorded.

/** @import { OsApp, RunResult } from './shapes.mjs' */

const TEXT_ONLY = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** What stands for output that is not text. @param {number} size */
export const binaryOutputNote = size => `${size} ${size === 1 ? 'byte' : 'bytes'} of binary output, not shown. To keep it, send it to a file: command > /mnt/output.bin\n`

/**
 * A run's result with each stream recorded as a blob (`stdoutRef`, `stderrRef`: one too large to
 * keep inline, or not text) read back into `stdout` / `stderr`, through `app.content`. One that is not
 * text reads as a line that says so, and `binary` has its size and its reference. `runOnOs` answers
 * this; a result read from the OS topic (another member's command) needs it too.
 * @template {Partial<Pick<RunResult, 'stdoutRef' | 'stderrRef'>>} R
 * @param {Pick<OsApp, 'content'>} app
 * @param {R} result
 * @returns {Promise<R & Partial<Pick<RunResult, 'binary'>>>}
 */
export async function readRunOutput(app, result) {
  if (result.stdoutRef === undefined && result.stderrRef === undefined) return result
  /** @type {{ stdout?: string, stderr?: string }} */
  const streams = {}
  /** @type {import('./shapes.mjs').BinaryOutput} */
  const binary = {}
  for (const stream of /** @type {const} */ (['stdout', 'stderr'])) {
    const ref = result[/** @type {const} */ (`${stream}Ref`)]
    if (typeof ref !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(ref)) continue
    const bytes = await app.content?.get(ref.slice('cas:sha256-'.length))
    if (!bytes) throw new Error(`CAS_MISSING_NODE:${ref}`)
    try {
      streams[stream] = TEXT_ONLY.decode(bytes)
    } catch {
      streams[stream] = binaryOutputNote(bytes.byteLength)
      binary[stream] = { ref, size: bytes.byteLength }
    }
  }
  return { ...result, ...streams, ...(binary.stdout || binary.stderr ? { binary } : {}) }
}

// ---- A process's output ----
// A process record holds all the process printed, until that no longer fits: then only the end of it,
// with the whole length beside it (`stdoutBytes`), and of a step too long by itself also only the end,
// with its bytes as a blob (`stdoutDeltaRef`). The text of the next step then does not start with the
// text of the one before, so what is new is told from the lengths.

/** Where output is missing, as a reader sees it. */
export const OUTPUT_NOT_KEPT = '… earlier output not kept'
/** Of a text followed for long, what is kept, once it is twice as long. */
const FOLLOWED_TEXT = 262_144
// So many characters in common show that one text goes on from the other
const SURE = 1024

/** @typedef {'stdout' | 'stderr'} Stream */
/** @typedef {Partial<Pick<import('./shapes.mjs').ProcRecord, 'stdout' | 'stderr' | 'stdoutBytes' | 'stderrBytes'>> & { tty?: { raw?: boolean } | null }} Printed */

/** The UTF-8 length of a character: 3 for half of a surrogate pair, as U+FFFD. @param {number} code */
const charBytes = code => code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
/** @param {string} text */
function utf8Length(text) {
  let bytes = 0
  for (const char of text) bytes += charBytes(/** @type {number} */ (char.codePointAt(0)))
  return bytes
}
/** `text` without its last `bytes` of UTF-8 (at least), or null where it is not that long. @param {string} text @param {number} bytes */
function withoutLast(text, bytes) {
  let at = text.length
  while (bytes > 0) {
    if (at === 0) return null
    at -= at > 1 && /** @type {number} */ (text.codePointAt(at - 2)) > 0xffff ? 2 : 1
    bytes -= charBytes(/** @type {number} */ (text.codePointAt(at)))
  }
  return text.slice(0, at)
}
/** How much of the start of `after` is the end of `before`. @param {string} before @param {string} after */
function overlap(before, after) {
  const back = new Int32Array(after.length)
  const step = (/** @type {number} */ k, /** @type {number} */ code) => {
    while (k > 0 && (k === after.length || after.charCodeAt(k) !== code)) k = back[k - 1]
    return after.charCodeAt(k) === code ? k + 1 : k
  }
  for (let i = 1, k = 0; i < after.length; i++) back[i] = k = step(k, after.charCodeAt(i))
  let k = 0
  for (let i = Math.max(0, before.length - after.length); i < before.length; i++) k = step(k, before.charCodeAt(i))
  return k
}

/**
 * A text that is only the end of a longer one, without the rest of a terminal control sequence it may
 * begin inside of, which a terminal would show as characters.
 * @param {string} text
 */
export function cleanStart(text) {
  // The end of a title or another string (BEL or ST ends it), then of a cursor, colour or character set sequence
  return text.replace(/^[^\x07\x1b\n]{0,4096}(?:\x07|\x1b\\)/u, '')
    .replace(/^(?:\[[0-9;:<=>?]*[ -/]*[@-~]|[0-9;:<=>?]+[ -/]*[@-~]|[()][0-9A-Z])/u, '')
}

/** How long a stream is, for telling two records apart. @param {Printed | null | undefined} proc @param {Stream} [stream] */
export const outputLength = (proc, stream = 'stdout') => proc?.[/** @type {const} */ (`${stream}Bytes`)] ?? proc?.[stream]?.length ?? 0

/**
 * What a reader saw of a process's stream (`followOutput`).
 * @typedef {object} FollowedOutput
 * @property {string} text what to show: all that was read so far, a line saying so where some of it is missing.
 *   It goes on from the text before, without `dropped`, unless `restart`
 * @property {string} added what the process printed since, as recorded
 * @property {boolean} restart another history: a fork, or an earlier step
 * @property {boolean} missing output from before `added` was not kept
 * @property {number} dropped how many characters went from the start of the text shown before, which only grows otherwise
 * @property {string} at the stream in the record read last
 * @property {number} bytes its length
 * @property {boolean} cut whether that record held only the end of it
 */

/**
 * Follow what a process prints from one record of it to a later one, whichever steps were between.
 * Pass what the last call answered, or null at first.
 * @param {FollowedOutput | null} seen
 * @param {Printed | null | undefined} proc
 * @param {Stream} [stream]
 * @returns {FollowedOutput}
 */
export function followOutput(seen, proc, stream = 'stdout') {
  const at = proc?.[stream] ?? '', whole = proc?.[/** @type {const} */ (`${stream}Bytes`)]
  if (seen && at === seen.at && (whole ?? seen.bytes) === seen.bytes) return { ...seen, added: '', restart: false, missing: false, dropped: 0 }
  const bytes = whole ?? utf8Length(at), cut = whole !== undefined
  // A line of ours would move what a full-screen program draws
  const note = proc?.tty?.raw ? '' : `${OUTPUT_NOT_KEPT}\r\n`
  const now = (/** @type {string} */ text, /** @type {string} */ added, { restart = false, missing = false } = {}) => {
    const from = !restart && text.length > 2 * FOLLOWED_TEXT ? text.length - FOLLOWED_TEXT : 0
    const kept = from ? cleanStart(text.slice(from)) : text
    return { text: kept, added, restart, missing, dropped: text.length - kept.length, at, bytes, cut }
  }
  const afresh = (/** @type {boolean} */ restart) => now(cut ? note + cleanStart(at) : at, at, { restart, missing: cut })
  if (!seen) return afresh(false)
  if (!cut && at.startsWith(seen.at) && seen.text.endsWith(seen.at)) return now(seen.text + at.slice(seen.at.length), at.slice(seen.at.length))
  // A record may hold all of it again after one that did not: what else a step wrote counts too
  if (!cut && !seen.cut) return afresh(true)

  const grown = bytes - seen.bytes
  const goesOn = (/** @type {number} */ from) => now(seen.text + at.slice(from), at.slice(from))
  const old = grown < 0 ? null : withoutLast(at, grown)
  if (old !== null && (seen.at.endsWith(old) || old.endsWith(seen.at))) return goesOn(old.length)
  // An earlier step: what a preview showed and nobody recorded, or a rewind
  const back = grown < 0 ? withoutLast(seen.text, -grown) : null
  if (back?.endsWith(at)) return now(back, '', { restart: true })
  // Bytes that are no text count for more than they are: then the texts themselves tell
  const same = overlap(seen.at, at)
  if (same > 0 && same >= Math.min(SURE, seen.at.length)) return goesOn(same)
  if (grown >= 0 && old === null) return now(`${seen.text}${note && `\r\n${note}`}${cleanStart(at)}`, at, { missing: true })
  return afresh(true)
}

/** @typedef {Pick<OsApp, 'content'> & Partial<Pick<OsApp, 'genesis'>>} OutputApp a session, or anything that reads content as one does */

/** Whether a domain's content is sealed; an attachment's session does not say, its log does. @param {OutputApp} app @param {string | undefined} domain */
function isSealed(app, domain) {
  if (app.content?.visibilityFor) return app.content.visibilityFor(domain) === 'private'
  const domains = app.genesis?.domains ?? []
  const held = domains.find(d => d.domain === domain) ?? domains.find(d => d.isDefaultDomain) ?? domains[0]
  return (held?.privacy?.content ?? 'public') !== 'public'
}

/** The bytes of a step whose text was cut, or null where they are not at hand. @param {OutputApp} app @param {string} ref @param {{ domain?: string, localOnly?: boolean }} options */
async function stepBytes(app, ref, { domain, localOnly = false }) {
  const hash = ref.slice('cas:sha256-'.length)
  const target = isSealed(app, domain) ? /** @type {string} the types leave this form out */ (/** @type {unknown} */ ({ visibility: 'private', hash })) : hash
  // Unreachable is as good as absent here: the process is still read, and says that some is missing.
  return await app.content?.get(target, { maxBytes: 4 * 1024 * 1024, ...(localOnly && { localOnly }) })
    .catch((/** @type {unknown} */ error) => console.warn('Reading what a process printed', error)) ?? null
}

/**
 * All a process's last cut step printed, from its blob; where that is not at hand, or nothing was
 * cut, what the record says the last write added.
 * @param {OutputApp} app
 * @param {Partial<Pick<import('./shapes.mjs').ProcRecord, 'stdoutDelta' | 'stdoutDeltaRef'>> | null | undefined} proc
 * @param {{ domain?: string }} [options] the domain of the process's topic, where that is not the page's default one
 */
export async function readStepOutput(app, proc, { domain } = {}) {
  const bytes = proc?.stdoutDeltaRef && await stepBytes(app, proc.stdoutDeltaRef, { domain })
  return bytes ? new TextDecoder().decode(bytes) : proc?.stdoutDelta ?? ''
}

/**
 * What a write printed, from `end`, which its record holds, and `text`, all that its last long step
 * printed: what an earlier step printed before it stays, and what a later one printed after it.
 */
function joinCut(/** @type {string} */ end, /** @type {string} */ text) {
  let same = 0
  while (same < end.length && same < text.length && end[end.length - 1 - same] === text[text.length - 1 - same]) same++
  return same > 0 ? end.slice(0, end.length - same) + text : text + '\n' + end
}

/**
 * A reader of process records: it answers `proc` with all its last write printed, where its record
 * holds only the end (`stdoutDeltaRef`), and then without that reference. The same `proc` where
 * nothing was cut or the blob is not at hand. It keeps the last text it read.
 * @param {OutputApp} app
 * @param {{ domain?: string }} [options] as for `readStepOutput`
 */
export function stepOutputReader(app, { domain } = {}) {
  /** @type {{ ref: string, text: string } | null} */
  let printed = null
  /**
   * @template {Partial<import('./shapes.mjs').ProcRecord>} P
   * @param {P | null | undefined} proc @param {{ localOnly?: boolean }} [options]
   * @returns {Promise<P | null | undefined>}
   */
  return async function whole(proc, { localOnly = false } = {}) {
    const ref = proc?.stdoutDeltaRef
    if (!proc || typeof ref !== 'string') return proc
    if (printed?.ref !== ref) {
      const bytes = await stepBytes(app, ref, { domain, localOnly })
      if (!bytes) return proc
      printed = { ref, text: new TextDecoder().decode(bytes) }
    }
    const { stdoutDeltaRef: _ref, stdoutDeltaBytes: _bytes, ...rest } = proc
    const stdoutDelta = joinCut(proc.stdoutDelta ?? '', printed.text)
    // Of a stdout cut to less than this, this is more.
    return /** @type {P} */ (/** @type {unknown} */ ({ ...rest, stdoutDelta, ...(proc.stdoutBytes !== undefined && (proc.stdout ?? '').length < stdoutDelta.length && { stdout: stdoutDelta }) }))
  }
}

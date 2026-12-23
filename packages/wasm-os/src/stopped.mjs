// SPDX-License-Identifier: MIT
// Browser-safe: a page stopped at a command. A device that cannot finish a command decides nothing
// of it, so what follows it in the log waits (Chronolog's `interruptedFolds`). Some of these stops
// pass by themselves: content still on its way, a key another member shares. A `host-fault` stays
// until an update of the page can finish the command, or until somebody who may moderate takes that
// one command back. Here is which command it is, who may take it back, and doing it.
import { ERROR_MESSAGES, passesByItself } from './friendly-errors.mjs'

/** @import { OsApp } from './shapes.mjs' */
/** @import { FoldInterruption, LogOperation } from '@chronolog/peer-session' */
/** @typedef {import('./friendly-errors.mjs').FailureExplanation} FailureExplanation */
/** @typedef {FoldInterruption & { domain: string }} Interruption */
/** @typedef {{ principalHex: string, name: string }} Person */
/**
 * A command the page stopped at. It explains itself like any failure (`title`, `next`, `details`).
 * @typedef {FailureExplanation & {
 *   domain: string,
 *   factId: string | null,
 *   what: string | null,
 *   topics: readonly string[],
 *   author: (Person & { you: boolean }) | null,
 *   atMs: number | null,
 *   takeBack: { allowed: boolean, confirm: string, by: readonly Person[] },
 * }} StoppedCommand `factId`: null when the page stopped at one of its programs, not at a command.
 *   `takeBack.allowed`: this device may take it back; `confirm`: what to ask before; `by`: the members who may.
 */
/** @typedef {{ factId: string, what: string | null, stopped: readonly StoppedCommand[] }} TakenBack `stopped`: where the page stands still now, if a later command stops it too */
/** @typedef {Error & { code: string, stopped?: StoppedCommand, sent?: boolean }} StoppedError */

// How often a waiting write looks for a stop the session announced no change for
const LOOK_MS = 250
const SHOWN = 160
const NAMES = 3

/** Text another member wrote, on one line, without control and direction characters. @param {unknown} value */
function plain(value, max = SHOWN) {
  const text = String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim()
  const chars = [...text]
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text
}

/** @param {Uint8Array} bytes */
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')

/** @param {OsApp} app @returns {Interruption[]} */
function interruptions(app) {
  const folds = app.session?.interruptedFolds
  return folds ? Array.from(folds, ([domain, stop]) => ({ domain, ...stop })) : [...app.status?.interruptedFolds ?? []]
}

/** @param {OsApp} app @param {string} [domain] */
const lasting = (app, domain) => interruptions(app).filter(stop =>
  stop.reason === 'host-fault' && !passesByItself(stop) && (domain === undefined || stop.domain === domain))

/** @param {OsApp} app @param {string} principalHex */
function nameOf(app, principalHex) {
  const name = app.members?.().find(m => m.principalHex === principalHex)?.displayName
  return name ? plain(name, 60) : `the device ${principalHex.slice(0, 8)}`
}

/** Whether a member holds what taking a command back needs, on the whole page. @param {OsApp} app @param {string | undefined} principalHex */
const mayTakeBack = (app, principalHex) => principalHex !== undefined && app.logId !== undefined &&
  app.session?.authority?.can(principalHex, 'moderate', app.logId, Number.MAX_SAFE_INTEGER) === true

/** What a part of a write asks for, as a person would say it. @param {{ topic?: string, command?: string, input?: unknown }} part */
function asked({ topic = '', command = '', input }) {
  const body = /** @type {{ command?: { cmd?: unknown, argv?: unknown }, arguments?: { path?: unknown } } | null | undefined} */ (input)
  const run = body?.command
  if (run && typeof run === 'object') {
    if (typeof run.cmd === 'string') return plain(run.cmd)
    if (Array.isArray(run.argv)) return plain(run.argv.join(' '))
  }
  const path = body?.arguments?.path
  return plain([command, typeof path === 'string' ? path : `on ${topic}`].join(' '))
}

/** @typedef {(ms: number) => string} When says a time in a sentence: `on 2026-12-23 04:41 UTC`, or `today at 5:41` for somebody there */
/** @type {When} */
const exactly = ms => `on ${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
const sentence = (/** @type {readonly string[]} */ names) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`

/** @param {OsApp} app @param {Interruption} stop @returns {StoppedCommand} */
function describe(app, { domain, factId, message }) {
  const words = ERROR_MESSAGES.FOLD_STOPPED
  const base = { code: 'FOLD_STOPPED', codes: ['FOLD_STOPPED'], kind: words.kind, details: message.slice(0, 300), domain }
  if (factId === undefined) {
    return { ...base, title: 'This page stopped: this device cannot load one of its programs.', next: 'An update of the page may fix it. Reload the page to get the current version.',
      factId: null, what: null, topics: [], author: null, atMs: null, takeBack: { allowed: false, confirm: '', by: [] } }
  }
  const fact = app.session?.knownFact?.(domain, factId)
  const commands = /** @type {{ kind: string, topic?: string, command?: string, input?: unknown }[]} */ (fact?.parts ?? []).filter(part => part.kind === 'command')
  const what = commands.length ? asked(commands[0]) : null
  const authorHex = fact ? hex(fact.author) : null
  const author = authorHex === null ? null : { principalHex: authorHex, name: nameOf(app, authorHex), you: authorHex === app.publicKeyHex }
  const atMs = fact?.authorTime ?? null
  const allowed = mayTakeBack(app, app.publicKeyHex)
  // A keyring stands for an account's devices and takes nothing back itself
  const by = (app.members?.() ?? []).filter(m => m.keyringScope === undefined && mayTakeBack(app, m.principalHex))
    .map(({ principalHex }) => ({ principalHex, name: nameOf(app, principalHex) }))
  const names = [...new Set(by.map(person => person.name))]
  const who = allowed ? 'You can take this one command back, which frees the page for everyone and cannot be undone.'
    : names.length ? `${sentence(names.length > NAMES ? [...names.slice(0, NAMES), 'another moderator'] : names)} can take this one command back, which frees the page for everyone.`
      : 'Someone who may moderate this page can take this one command back, which frees the page for everyone.'
  return withTime({
    ...base, title: '',
    next: `It is tried again with every sync, and an update of the page may fix it. ${who}`,
    factId, what, topics: [...new Set(commands.flatMap(part => part.topic ?? []))], author, atMs,
    takeBack: { allowed, by, confirm: '' },
  }, exactly)
}

/**
 * The stop in words that say its time as `when` does: a person reads their own clock, and without
 * this it is an exact time with its zone.
 * @param {StoppedCommand} stop
 * @param {When} when
 * @returns {StoppedCommand}
 */
export function withTime(stop, when) {
  const { factId, what, author, atMs, takeBack } = stop
  if (factId === null) return stop
  const sent = [author && (author.you ? 'you sent' : `${author.name} sent`), atMs !== null && `${author ? '' : 'sent '}${when(atMs)}`].filter(Boolean).join(' ')
  const command = `${what === null ? 'a command' : `the command “${what}”`}${sent ? `, which ${author ? '' : 'was '}${sent}` : ''}`
  return {
    ...stop,
    title: `This page stopped at ${command}: this device cannot finish it. Changes after it wait.`,
    takeBack: { ...takeBack, confirm: `Take back ${command}? It is dropped for everyone, as if it had never been sent, and this cannot be undone. The changes that wait behind it then go on.` },
  }
}

/** As `describe`, from the session `app` is served by where it is an attachment. @param {OsApp} app @param {Interruption} stop */
const described = async (app, stop) =>
  (await app.stoppedCommands?.())?.find(at => at.domain === stop.domain && at.factId === (stop.factId ?? null)) ?? describe(app, stop)

/**
 * The commands this page stands still at, at most one for each of its domains; none while it runs,
 * or while it waits for something that comes by itself. Read it again on `app.onChange`.
 * @param {OsApp} app
 * @returns {StoppedCommand[]}
 */
export function stoppedCommands(app) {
  return lasting(app).map(stop => describe(app, stop))
}

/**
 * The same for a terminal or an agent: names instead of keys, which are thousands of characters long.
 * @param {StoppedCommand} stop
 */
export const stopSummary = ({ factId, what, title, next, author, atMs, takeBack, details }) => ({
  factId, what, title, next,
  author: author && (author.you ? 'you' : author.name),
  at: atMs === null ? null : new Date(atMs).toISOString(),
  takeBack: { allowed: takeBack.allowed, by: takeBack.by.map(person => person.name) },
  details,
})

/** @param {string} code @param {string} [said] @param {{ stopped?: StoppedCommand, sent?: boolean }} [fields] @returns {StoppedError} */
function failure(code, said, fields = {}) {
  const { title, next } = ERROR_MESSAGES[code]
  return Object.assign(new Error(`${code}: ${said ?? `${title} ${next}`}`), { code, ...fields })
}

/** @param {StoppedCommand} at @param {{ sent: boolean, own: boolean }} write */
function stoppedError(at, { sent, own }) {
  const after = own ? '' : sent ? ' Your change is saved and goes on once the page does: do not send it again.' : ' Your command was not sent.'
  const stopped = { ...at, next: at.next + after }
  return failure('FOLD_STOPPED', `${stopped.title} ${stopped.next}`, { stopped, sent })
}

/** The stop of `domain` that is still there once this device tried again, or undefined. @param {OsApp} app @param {string} [domain] */
async function lastingStop(app, domain) {
  if (!lasting(app, domain).length) return undefined
  await app.sync?.()
  return lasting(app, domain)[0]
}

/**
 * Refuse a write that could only wait: the page stands still at a command on one of its topics.
 * A write this device already stored goes through, to be answered as what it is.
 * @param {OsApp} app
 * @param {{ operationId: string, updates: readonly { topic: string }[] }} submission
 */
export async function assertGoesOn(app, { operationId, updates }) {
  if (typeof app.sync !== 'function' || !lasting(app).length) return
  const topics = new Set(updates.map(update => update.topic))
  const stop = await lastingStop(app, app.session?.domainOfTopic?.(updates[0]?.topic))
  if (!stop) return
  const at = await described(app, stop)
  if (at.topics.some(topic => topics.has(topic)) && !await app.operations?.get(operationId)) throw stoppedError(at, { sent: false, own: false })
}

/**
 * A run this device tried before recording it, and could not finish: nothing was sent, so the page
 * goes on. Any other error, and one of a write that is stored, is returned as it is.
 * @param {OsApp} app
 * @param {unknown} error
 * @param {string} operationId
 */
export async function notRecorded(app, error, operationId) {
  const { code, reason, message } = /** @type {Partial<Interruption> & { code?: string }} */ (error ?? {})
  if (code !== 'FOLD_INTERRUPTED' || reason !== 'host-fault' || passesByItself({ reason, message }) || await app.operations?.get(operationId)) return error
  return Object.assign(failure('OS_RUN_FAULT'), { cause: error, reason })
}

/**
 * How a write folded here, or an error (`FOLD_STOPPED`, `error.stopped` says at what) once the page
 * stands still before it. A wait that passes by itself is waited for; finality is not.
 * @template {{ materialized: LogOperation['materialized'] } & Partial<Pick<LogOperation, 'id' | 'inspect'>>} Op
 * @param {OsApp} app
 * @param {Op} op
 * @param {string} [topic] one the write changes; without it, any stop of the page counts
 * @returns {ReturnType<Op['materialized']>}
 */
export function whenFolded(app, op, topic) {
  const domain = topic === undefined ? undefined : app.session?.domainOfTopic?.(topic)
  const waiting = new AbortController()
  return /** @type {ReturnType<Op['materialized']>} */ (new Promise((resolve, reject) => {
    let over = false, checking = false
    /** @type {(() => void) | undefined} */
    let off
    const end = (/** @type {() => void} */ answer) => {
      if (over) return
      over = true
      off?.()
      clearInterval(timer)
      answer()
      waiting.abort()
    }
    const check = async () => {
      if (over || checking) return
      checking = true
      try {
        const stop = await lastingStop(app, domain)
        // What is before the stop has its outcome, and `materialized` brings it
        if (over || !stop || (await op.inspect?.())?.materialized) return
        const at = await described(app, stop)
        end(() => reject(stoppedError(at, { sent: true, own: stop.factId === op.id })))
      } finally {
        checking = false
      }
    }
    const look = () => { check().catch(error => end(() => reject(error))) }
    op.materialized({ signal: waiting.signal }).then(done => end(() => resolve(done)), error => end(() => reject(error)))
    off = app.onChange?.(look)
    const timer = setInterval(look, LOOK_MS)
    look()
  }))
}

/**
 * Take back the command the page stands still at (`stoppedCommands`): it is dropped for everyone, as
 * if it had never been sent, and the page goes on. It cannot be undone, so the caller asks first
 * (`takeBack.confirm`) and passes `confirmed: true`. Only a command the page is stopped at now can be
 * taken back, and only by a member who may moderate. Taking back one that is gone already does nothing.
 * @param {OsApp & Partial<Pick<import('./shapes.mjs').Session, 'withdraw'>>} app
 * @param {string} factId
 * @param {{ confirmed?: boolean }} [options]
 * @returns {Promise<TakenBack>}
 */
export async function takeBackCommand(app, factId, { confirmed = false } = {}) {
  await app.sync?.()
  const at = stoppedCommands(app).find(stop => stop.factId === factId)
  if (!at) {
    if (app.session?.authority?.latest().registers.withdrawn.has(factId)) return { factId, what: null, stopped: stoppedCommands(app) }
    throw failure('OS_TAKE_BACK_NOT_STOPPED')
  }
  if (!at.takeBack.allowed || !app.withdraw) {
    throw failure('OS_TAKE_BACK_DENIED', `${ERROR_MESSAGES.OS_TAKE_BACK_DENIED.title} ${at.next}`, { stopped: at })
  }
  if (confirmed !== true) throw failure('OS_TAKE_BACK_UNCONFIRMED', at.takeBack.confirm, { stopped: at })
  await app.withdraw([factId])
  await app.sync?.()
  return { factId, what: at.what, stopped: stoppedCommands(app) }
}

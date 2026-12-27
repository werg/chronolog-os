// SPDX-License-Identifier: MIT
// Browser-safe: a page stopped at a command. A device that cannot finish a command decides nothing
// of it, so what follows it in the log waits (Chronolog's `interruptedFolds`). Some of these stops
// pass by themselves: content still on its way, a key another member shares. A `host-fault` stays
// until an update of the page can finish the command, or until somebody who may moderate takes that
// one command back. Here is which command it is, who may take it back, and doing it.
import { ERROR_MESSAGES, passesByItself } from './friendly-errors.ts'
import { principalOf } from './principal.ts'

import type { OsApp } from './shapes.ts'
import type { FoldInterruption, LogOperation } from '@chronolog/peer-session'
export type FailureExplanation = import('./friendly-errors.ts').FailureExplanation
export type Interruption = FoldInterruption & { domain: string }
export type Person = { principalHex: string, name: string }
/**
 * A command the page stopped at. It explains itself like any failure (`title`, `next`, `details`).
 * `factId`: null when the page stopped at one of its programs, not at a command.
 *   `takeBack.allowed`: this device may take it back; `confirm`: what to ask before; `by`: the members who may.
 */
export type StoppedCommand = FailureExplanation & {
   domain: string,
   factId: string | null,
   what: string | null,
   topics: readonly string[],
   author: (Person & { you: boolean }) | null,
   atMs: number | null,
   takeBack: { allowed: boolean, confirm: string, by: readonly Person[] },
 }
/** `stopped`: where the page stands still now, if a later command stops it too */
export type TakenBack = { factId: string, what: string | null, stopped: readonly StoppedCommand[] }
export type StoppedError = Error & { code: string, stopped?: StoppedCommand, sent?: boolean }

// How often a waiting write looks for a stop the session announced no change for
const LOOK_MS = 250
const SHOWN = 160
const NAMES = 3

/** Text another member wrote, on one line, without control and direction characters. */
function plain(value: unknown, max = SHOWN) {
  const text = String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim()
  const chars = [...text]
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text
}

function interruptions(app: OsApp): Interruption[] {
  const folds = app.session?.interruptedFolds
  return folds ? Array.from(folds, ([domain, stop]) => ({ domain, ...stop })) : [...app.status?.interruptedFolds ?? []]
}

const lasting = (app: OsApp, domain?: string) => interruptions(app).filter(stop =>
  stop.reason === 'host-fault' && !passesByItself(stop) && (domain === undefined || stop.domain === domain))

function nameOf(app: OsApp, principalHex: string) {
  const name = app.members?.().find(m => m.principalHex === principalHex)?.displayName
  return name ? plain(name, 60) : `the device ${principalHex.slice(0, 8)}`
}

/** Whether a member holds what taking a command back needs, on the whole page. */
const mayTakeBack = (app: OsApp, principalHex: string | undefined) => principalHex !== undefined && app.logId !== undefined &&
  app.session?.authority?.can(principalHex, 'moderate', app.logId, Number.MAX_SAFE_INTEGER) === true

/** What a part of a write asks for, as a person would say it. */
function asked({ topic = '', command = '', input }: { topic?: string, command?: string, input?: unknown }) {
  const body = (input as { command?: { cmd?: unknown, argv?: unknown }, arguments?: { path?: unknown } } | null | undefined)
  const run = body?.command
  if (run && typeof run === 'object') {
    if (typeof run.cmd === 'string') return plain(run.cmd)
    if (Array.isArray(run.argv)) return plain(run.argv.join(' '))
  }
  const path = body?.arguments?.path
  return plain([command, typeof path === 'string' ? path : `on ${topic}`].join(' '))
}

/** says a time in a sentence: `on 2026-12-23 04:41 UTC`, or `today at 5:41` for somebody there */
export type When = (ms: number) => string
const exactly: When = ms => `on ${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
const sentence = (names: readonly string[]) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`

function describe(app: OsApp, { domain, factId, message }: Interruption): StoppedCommand {
  const words = ERROR_MESSAGES.FOLD_STOPPED
  const base = { code: 'FOLD_STOPPED', codes: ['FOLD_STOPPED'], kind: words?.kind ?? 'error', details: message.slice(0, 300), domain }
  if (factId === undefined) {
    return { ...base, title: 'This page stopped: this device cannot load one of its programs.', next: 'An update of the page may fix it. Reload the page to get the current version.',
      factId: null, what: null, topics: [], author: null, atMs: null, takeBack: { allowed: false, confirm: '', by: [] } }
  }
  const fact = app.session?.knownFact?.(domain, factId)
  const commands = fact?.commands ?? []
  const what = commands[0] !== undefined ? asked(commands[0]) : null
  const authorHex = fact?.by ?? null
  const author = authorHex === null ? null : { principalHex: authorHex, name: nameOf(app, authorHex), you: app.publicKeyHex !== undefined && authorHex === principalOf(app.publicKeyHex) }
  const atMs = fact?.head.at ?? null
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
    next: `It is tried again now and then, and at once when the page is reloaded. An update of the page may fix it. ${who}`,
    factId, what, topics: [...new Set(commands.flatMap(part => part.topic ?? []))], author, atMs,
    takeBack: { allowed, by, confirm: '' },
  }, exactly)
}

/**
 * The stop in words that say its time as `when` does: a person reads their own clock, and without
 * this it is an exact time with its zone.
 */
export function withTime(stop: StoppedCommand, when: When): StoppedCommand {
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

/** As `describe`, from the session `app` is served by where it is an attachment. */
const described = async (app: OsApp, stop: Interruption) =>
  (await app.stoppedCommands?.())?.find(at => at.domain === stop.domain && at.factId === (stop.factId ?? null)) ?? describe(app, stop)

/**
 * The commands this page stands still at, at most one for each of its domains; none while it runs,
 * or while it waits for something that comes by itself. Read it again on `app.onChange`.
 */
export function stoppedCommands(app: OsApp): StoppedCommand[] {
  return lasting(app).map(stop => describe(app, stop))
}

/** The same for a terminal or an agent: names instead of keys, which are thousands of characters long. */
export const stopSummary = ({ factId, what, title, next, author, atMs, takeBack, details }: StoppedCommand) => ({
  factId, what, title, next,
  author: author && (author.you ? 'you' : author.name),
  at: atMs === null ? null : new Date(atMs).toISOString(),
  takeBack: { allowed: takeBack.allowed, by: takeBack.by.map(person => person.name) },
  details,
})

function failure(code: string, said?: string, fields: { stopped?: StoppedCommand, sent?: boolean } = {}): StoppedError {
  const entry = ERROR_MESSAGES[code]
  const title = entry?.title ?? code
  const next = entry?.next ?? ''
  return Object.assign(new Error(`${code}: ${said ?? `${title} ${next}`}`), { code, ...fields })
}

function stoppedError(at: StoppedCommand, { sent, own }: { sent: boolean, own: boolean }) {
  const after = own ? '' : sent ? ' Your change is saved and goes on once the page does: do not send it again.' : ' Your command was not sent.'
  const stopped = { ...at, next: at.next + after }
  return failure('FOLD_STOPPED', `${stopped.title} ${stopped.next}`, { stopped, sent })
}

/** The stop of `domain` that is still there once this device tried again, or undefined. */
async function lastingStop(app: OsApp, domain?: string) {
  if (!lasting(app, domain).length) return undefined
  await app.sync?.()
  return lasting(app, domain)[0]
}

/**
 * Refuse a write that could only wait: the page stands still at a command on one of its topics.
 * A write this device already stored goes through, to be answered as what it is: sending it again asks for
 * another try, also where the command it waits for rests after several (`FoldInterruption.resting`).
 */
export async function assertGoesOn(app: OsApp, { operationId, updates }: { operationId: string, updates: readonly { topic: string }[] }) {
  if (typeof app.sync !== 'function' || !lasting(app).length) return
  const topics = new Set(updates.map(update => update.topic))
  const firstTopic = updates[0]?.topic
  const stop = await lastingStop(app, firstTopic !== undefined ? app.session?.domainOfTopic?.(firstTopic) : undefined)
  if (!stop) return
  const at = await described(app, stop)
  if (!at.topics.some(topic => topics.has(topic))) return
  if (!await app.operations?.get(operationId)) throw stoppedError(at, { sent: false, own: false })
  if (app.session?.retryFold) await app.session.retryFold(stop.domain)
  else await app.operations?.retry?.(operationId)
}

/**
 * A run this device tried before recording it, and could not finish: nothing was sent, so the page
 * goes on. Any other error, and one of a write that is stored, is returned as it is.
 */
export async function notRecorded(app: OsApp, error: unknown, operationId: string) {
  const { code, reason, message } = ((error ?? {}) as Partial<Interruption> & { code?: string })
  if (code !== 'FOLD_INTERRUPTED' || reason !== 'host-fault' || passesByItself({ reason, message }) || await app.operations?.get(operationId)) return error
  return Object.assign(failure('OS_RUN_FAULT'), { cause: error, reason })
}

/**
 * How a write folded here, or an error (`FOLD_STOPPED`, `error.stopped` says at what) once the page
 * stands still before it. A wait that passes by itself is waited for; finality is not.
 */
export function whenFolded<Op extends { materialized: LogOperation['materialized'] } & Partial<Pick<LogOperation, 'id' | 'inspect'>>>(app: OsApp, op: Op, topic?: string): ReturnType<Op['materialized']> {
  const domain = topic === undefined ? undefined : app.session?.domainOfTopic?.(topic)
  const waiting = new AbortController()
  return (new Promise((resolve, reject) => {
    let over = false, checking = false
    let off: (() => void) | undefined
    const end = (answer: () => void) => {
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
  }) as ReturnType<Op['materialized']>)
}

/**
 * Take back the command the page stands still at (`stoppedCommands`): it is dropped for everyone, as
 * if it had never been sent, and the page goes on. It cannot be undone, so the caller asks first
 * (`takeBack.confirm`) and passes `confirmed: true`. Only a command the page is stopped at now can be
 * taken back, and only by a member who may moderate. Taking back one that is gone already does nothing.
 */
export async function takeBackCommand(app: OsApp & Partial<Pick<import('./shapes.ts').Session, 'withdraw'>>, factId: string, { confirmed = false }: { confirmed?: boolean } = {}): Promise<TakenBack> {
  await app.sync?.()
  const at = stoppedCommands(app).find(stop => stop.factId === factId)
  if (!at) {
    // the register names each withdrawn fact as `<domain>/<id>`
    const withdrawn = app.session?.authority?.latest().registers.withdrawn
    if (withdrawn && [...withdrawn.keys()].some(name => name.endsWith(`/${factId}`))) return { factId, what: null, stopped: stoppedCommands(app) }
    throw failure('OS_TAKE_BACK_NOT_STOPPED')
  }
  if (!at.takeBack.allowed || !app.withdraw) {
    throw failure('OS_TAKE_BACK_DENIED', `${ERROR_MESSAGES.OS_TAKE_BACK_DENIED?.title ?? 'OS_TAKE_BACK_DENIED'} ${at.next}`, { stopped: at })
  }
  if (confirmed !== true) throw failure('OS_TAKE_BACK_UNCONFIRMED', at.takeBack.confirm, { stopped: at })
  await app.withdraw([factId])
  await app.sync?.()
  return { factId, what: at.what, stopped: stoppedCommands(app) }
}

// Mail, the sudo vote and the requests of programs share the OS account namespace, not its drive.
import { sha256 } from 'chronolog:crypto'
import { componentProgram } from 'chronolog/reducer'
import {
  identityKind, signerPrincipal, sudoGrantCode, sudoView, SUDO_EXECUTE_MS, SUDO_MAX_QUORUM, SUDO_VOTE_MS, USER_RE,
} from './accounts.ts'
import { applySent, fieldsMatch } from './staged-topic.ts'

import type { StagedOutcome } from './staged-topic.ts'
export type ServiceTx = import('./shapes.ts').OsTx<Record<string, unknown> & { action?: string }>
/** `accountsTopic`: the OS whose accounts sign */
export type ServiceConfig = { accountsTopic: string, voters?: string, minQuorum?: number }
export type ServiceContext = import('./shapes.ts').OsContext<ServiceConfig>
/** an OS account, and the write it signed */
export type Signer = import('./shapes.ts').OsAccount & { principal: string, identity: ReturnType<typeof identityKind>, author: string }
/** `bytes` is what it takes as JSON, `readMs` when its recipient said that they read it. A message from before has neither `id` nor `bytes` (`known`). */
export type MailMessage = { to: string, body: string, from: Signer, timeMs: number, id?: string, bytes?: number, readMs?: number }
type KnownMail = MailMessage & { id: string, bytes: number }
export type MailState = { format: string, messages: readonly MailMessage[] }
export type SudoBallot = { approve: boolean, user: string, timeMs: number }
/** A request to run one command as root, with its votes. */
export interface SudoVote {
  id: string
  argv: readonly string[]
  cwd: string
  quorum: number
  requestedBy: Signer
  timeMs: number
  deadlineMs: number
  status: 'voting' | 'approved' | 'denied'
  ballots: Readonly<Record<string, SudoBallot>> // by principal
  yes: number
  no: number
  executed: { opId: string, operationId: string, timeMs: number } | null // its one root run
}
export type SudoState = { format: string, requests: Readonly<Record<string, SudoVote>> }
export type ServiceQuery = Record<string, unknown> & { query?: string, nowMs?: number, limit?: number }
export type NamedEntry = { name: string, description: string, input: object }

const objectInput = { type: 'object', properties: {}, additionalProperties: true }
const nameOf = (name: string, description: string): NamedEntry => ({ name, description, input: objectInput })
const validName = (name: unknown): name is string => typeof name === 'string' && USER_RE.test(name)
const fail = (kind: string, reason: string): import('./shapes.ts').Refusal => ({ ok: false, code: `${kind}:${reason}` })
const RECENT_MAX = 32

function accountOf(tx: ServiceTx, ctx: ServiceContext): Signer | null {
  const accounts = (ctx.topic(ctx.config.accountsTopic) as import('./shapes.ts').OsState | undefined)?.accounts
  const principal = signerPrincipal(tx, sha256)
  const account = accounts && Object.hasOwn(accounts, principal) ? accounts[principal] : null
  return account ? { user: account.user, uid: account.uid, principal, identity: identityKind(tx), author: tx.author } : null
}

// Who may ask for root and vote (`config.voters`): `members` (devices that joined the log),
// `signed-in` (also guests whose facts carry a sign-in) or `anyone` (also anonymous guests).
// Absent: `signed-in`. An anonymous identity costs nothing, so counting its ballots would let one
// person open tabs until root passes. An unknown value admits nobody.
const VOTER_KINDS: Record<string, string[]> = { members: ['member'], 'signed-in': ['member', 'signed-in'], anyone: ['member', 'signed-in', 'anonymous'] }
function mayVote(voter: Signer, ctx: ServiceContext) {
  const policy = ctx.config?.voters ?? 'signed-in'
  const allowed = Object.hasOwn(VOTER_KINDS, policy) ? VOTER_KINDS[policy] : undefined
  return allowed !== undefined && allowed.includes(voter.identity)
}

/** The mail kept for one recipient, and for all. Past that the oldest that was read goes. Unread mail never does: a message that it leaves no room for is refused. */
export const MAILBOX_MAX = { messages: 2_048, bytes: 2 * 1024 * 1024 }, MAIL_MAX = { messages: 8_192, bytes: 8 * 1024 * 1024 }
/** How many messages one `read` may name. */
const READ_MAX = 1_024

function utf8Bytes(text: string): number {
  let bytes = text.length
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code > 0x7f) bytes += code > 0x7ff && (code < 0xd800 || code > 0xdfff) ? 2 : 1 // a surrogate is two bytes of its pair's four
  }
  return bytes
}

function known(message: MailMessage): KnownMail {
  if (message.id !== undefined && message.bytes !== undefined) return message as KnownMail
  const text = JSON.stringify(message)
  return { ...message, id: sha256(text), bytes: utf8Bytes(text) }
}

/** `messages` without the oldest read ones of those that `counts`, as many as must go, or null where unread ones alone are too many. */
function fitted(messages: readonly KnownMail[], max: typeof MAIL_MAX, counts: (message: KnownMail) => boolean): readonly KnownMail[] | null {
  let count = 0, bytes = 0
  for (const message of messages) if (counts(message)) { count++; bytes += message.bytes }
  const over = () => count > max.messages || bytes > max.bytes
  if (!over()) return messages
  const kept = messages.filter(message => {
    if (!over() || message.readMs === undefined || !counts(message)) return true
    count--
    bytes -= message.bytes
    return false
  })
  return over() ? null : kept
}

/** The recipient says which messages they have read, by ID: one that they have not seen is never among them. */
function readMail(state: MailState, input: unknown, tx: ServiceTx, ctx: ServiceContext): StagedOutcome<MailState> {
  if (!fieldsMatch(input, ['ids']) || !Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > READ_MAX ||
      !input.ids.every(id => typeof id === 'string' && id.length <= 256)) return fail('mail', 'invalid_read')
  const reader = accountOf(tx, ctx)
  if (reader === null) return fail('mail', 'no_account')
  const ids = new Set(input.ids), messages = state.messages.map(known)
  if (messages.some(message => ids.has(message.id) && message.to !== reader.user)) return fail('mail', 'not_yours')
  return { ok: true, state: { ...state, messages: messages.map(message =>
    ids.has(message.id) && message.readMs === undefined ? { ...message, readMs: tx.authorTimestampMs } : message) } }
}

function sendMail(state: MailState, input: unknown, tx: ServiceTx, ctx: ServiceContext, index: number): StagedOutcome<MailState> {
  if (!fieldsMatch(input, ['to', 'body']) || !validName(input.to) ||
      typeof input.body !== 'string' || input.body.length > 16_384) return fail('mail', 'invalid_message')
  const from = accountOf(tx, ctx)
  if (from === null) return fail('mail', 'no_account')
  const { to } = input, message = { to, body: input.body, from, timeMs: tx.authorTimestampMs, id: `${tx.opId}:${tx.updateIndex ?? 0}:${index}` }
  const all = [...state.messages.map(known), { ...message, bytes: utf8Bytes(JSON.stringify(message)) }]
  const mailbox = fitted(all, MAILBOX_MAX, other => other.to === to)
  if (mailbox === null) return fail('mail', 'mailbox_full')
  const messages = fitted(mailbox, MAIL_MAX, () => true)
  return messages === null ? fail('mail', 'store_full') : { ok: true, state: { ...state, messages } }
}

const validArgv = (argv: unknown): argv is string[] => Array.isArray(argv) && argv.length > 0 && argv.length <= 128 && !!argv[0] &&
  argv.every(arg => typeof arg === 'string' && arg.length <= 4096 && !arg.includes('\0'))
const validCwd = (cwd: unknown): cwd is string => typeof cwd === 'string' && cwd.startsWith('/') && cwd.length <= 4096 && !cwd.includes('\0')

function tally(request: SudoVote, voter: Signer, approve: boolean, timeMs: number): SudoVote {
  const ballots = { ...request.ballots, [voter.principal]: { approve, user: voter.user, timeMs } }
  const yes = request.yes + (approve ? 1 : 0)
  const no = request.no + (approve ? 0 : 1)
  const status = yes >= request.quorum ? 'approved' : no >= request.quorum ? 'denied' : 'voting'
  return { ...request, ballots, yes, no, status }
}

function requestSudo(state: SudoState, input: unknown, tx: ServiceTx, ctx: ServiceContext, index: number): StagedOutcome<SudoState> {
  if (!fieldsMatch(input, ['argv', 'cwd', 'quorum']) || !validArgv(input.argv) || !validCwd(input.cwd) ||
      typeof input.quorum !== 'number' || !Number.isSafeInteger(input.quorum)) return fail('sudo', 'invalid_request')
  const requestedBy = accountOf(tx, ctx)
  if (requestedBy === null) return fail('sudo', 'no_account')
  if (!mayVote(requestedBy, ctx)) return fail('sudo', 'voter_not_allowed')
  const id = `${tx.opId}:${tx.updateIndex ?? 0}:${index}`
  if (Object.hasOwn(state.requests, id)) return fail('sudo', 'duplicate_request')
  const floor = Number.isSafeInteger(ctx.config.minQuorum) ? (ctx.config.minQuorum as number) : 1
  const quorum = Math.min(SUDO_MAX_QUORUM, Math.max(1, floor, input.quorum))
  const timeMs = tx.authorTimestampMs
  const opened: SudoVote = { id, argv: input.argv, cwd: input.cwd, quorum, requestedBy, timeMs, deadlineMs: ctx.deadline(timeMs + SUDO_VOTE_MS),
    status: 'voting', ballots: {}, yes: 0, no: 0, executed: null }
  ctx.deadline(opened.deadlineMs + SUDO_EXECUTE_MS)   // an approved command runs before this
  // The requester's own ballot counts as yes.
  const request = tally(opened, requestedBy, true, timeMs)
  return { ok: true, state: { ...state, requests: keptSudo({ ...state.requests, [id]: request }, ctx) } }
}

/** Requests kept: past that, the oldest go whose vote or command can come to nothing more. */
const KEPT_SUDO = 256
function keptSudo(requests: SudoState['requests'], ctx: ServiceContext): SudoState['requests'] {
  let over = Object.keys(requests).length - KEPT_SUDO
  if (over <= 0) return requests
  const kept = { ...requests }
  for (const request of Object.values(requests).sort((a, b) => a.timeMs - b.timeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (over === 0) break
    if (request.executed === null && request.status !== 'denied' && ctx.before(request.deadlineMs + SUDO_EXECUTE_MS)) continue
    delete kept[request.id]
    over--
  }
  return kept
}

const requestOf = (state: SudoState, id: unknown) => typeof id === 'string' && Object.hasOwn(state.requests, id) ? state.requests[id] ?? null : null

function voteSudo(state: SudoState, input: unknown, tx: ServiceTx, ctx: ServiceContext): StagedOutcome<SudoState> {
  if (!fieldsMatch(input, ['id', 'approve']) || typeof input.approve !== 'boolean') return fail('sudo', 'invalid_vote')
  const request = requestOf(state, input.id)
  if (request === null) return fail('sudo', 'unknown_request')
  const voter = accountOf(tx, ctx)
  if (voter === null) return fail('sudo', 'no_account')
  if (!mayVote(voter, ctx)) return fail('sudo', 'voter_not_allowed')
  if (request.status !== 'voting') return fail('sudo', 'voting_closed')
  if (!ctx.before(request.deadlineMs)) return fail('sudo', 'expired')
  if (Object.hasOwn(request.ballots, voter.principal)) return fail('sudo', 'already_voted')
  const next = tally(request, voter, input.approve, tx.authorTimestampMs)
  return { ok: true, state: { ...state, requests: { ...state.requests, [request.id]: next } } }
}

// Only as the last update of the fact whose first update is the requester's root run of this request.
function executeSudo(state: SudoState, input: unknown, tx: ServiceTx, ctx: ServiceContext): StagedOutcome<SudoState> {
  const request = fieldsMatch(input, ['id']) ? requestOf(state, input.id) : null
  if (request === null) return fail('sudo', 'unknown_request')
  const updates = tx.updates
  const osTopic = ctx.config.accountsTopic
  if (!Array.isArray(updates) || tx.updateIndex !== updates.length - 1 || tx.updateIndex < 1 ||
      updates[0]?.topic !== osTopic) return fail('sudo', 'execute_outside_run')
  // What that run answered: its record, as the OS's program made it
  const row = (ctx.resultOf(0) as import('./shapes.ts').RunRecord | null)
  if (row?.sudo !== request.id || row.user !== 'root') return fail('sudo', 'execute_outside_run')
  const code = sudoGrantCode(request, signerPrincipal(tx, sha256), row.command, ctx.before)
  if (code !== null) return fail('sudo', code.slice('sudo_'.length))
  // It changed nothing yet: it goes again with the packages it installs (run-write.ts), by the same approval
  if (row.brings !== undefined) return { ok: true, state }
  const executed = { opId: tx.opId, operationId: tx.operationId, timeMs: tx.authorTimestampMs }
  return { ok: true, state: { ...state, requests: { ...state.requests, [request.id]: { ...request, executed } } } }
}

function applySudo(state: SudoState, action: string | undefined, input: unknown, tx: ServiceTx, ctx: ServiceContext, index: number): StagedOutcome<SudoState> {
  if (action === 'request') return requestSudo(state, input, tx, ctx, index)
  if (action === 'vote') return voteSudo(state, input, tx, ctx)
  if (action === 'execute') return executeSudo(state, input, tx, ctx)
  return fail('sudo', 'unknown_command')
}

function querySudo(state: SudoState, req: ServiceQuery) {
  if (req.query === 'get') return sudoView(requestOf(state, req.id), req.nowMs)
  const limit = Number.isSafeInteger(req.limit) ? Math.min(RECENT_MAX, Math.max(1, Number(req.limit))) : RECENT_MAX
  return Object.values(state.requests).sort((a, b) => b.timeMs - a.timeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit).map(request => sudoView(request, req.nowMs))
}

export interface SignedTopicOptions<S> {
  commands: readonly NamedEntry[]
  staged: readonly string[] // the commands a run may leave for this topic
  queries: readonly NamedEntry[]
  query: (state: S, req: ServiceQuery) => unknown
  apply: (state: S, action: string | undefined, input: unknown, tx: ServiceTx, ctx: ServiceContext, index: number) => StagedOutcome<S>
}
function signedTopic<S extends { format: string }>(kind: string, version: string, initialFields: Omit<S, 'format'>, { commands, staged, queries, query, apply }: SignedTopicOptions<S>) {
  const initial = (({ format: `chronolog-${kind}/${version}`, ...initialFields } as unknown) as S)
  const stagedCommands: Set<string | undefined> = new Set(staged)
  return componentProgram({
    reduce(state: S | null, tx: ServiceTx, ctx: ServiceContext): StagedOutcome<S> {
      state ??= initial
      const { action, ...args } = tx.payload
      if (action === 'applyFrom') {
        return applySent(state, tx, (next, command, input, index) => stagedCommands.has(command)
          ? apply(next, command, input, tx, ctx, index) : fail(kind, 'invalid_staged_write'))
      }
      return apply(state, action, args, tx, ctx, 0)
    },
    query(state: S | null, req: ServiceQuery | null) { return req === null ? state ?? initial : query(state ?? initial, req) },
    describe() { return { commands: [...commands, nameOf('applyFrom', 'What a run of the OS sent with this write (only the fold)')], queries } },
  })
}

export const mail = (signedTopic as typeof signedTopic<MailState>)('mail', 'v1', { messages: [] }, {
  commands: [
    nameOf('send', 'Send mail as the signed OS account: { to, body }'),
    nameOf('read', 'Say that you have read mail of yours, which may then make room for new: { ids }'),
  ],
  staged: ['send', 'read'],
  queries: [nameOf('mailbox', 'Read committed mail for a recipient; what has no readMs is unread')],
  query: (state, req) => state.messages.filter(message => message.to === req.to).map(known),
  apply: (state, action, input, tx, ctx, index) => action === 'send' ? sendMail(state, input, tx, ctx, index)
    : action === 'read' ? readMail(state, input, tx, ctx) : fail('mail', 'unknown_command'),
})

export const sudo = (signedTopic as typeof signedTopic<SudoState>)('sudo', 'v2', { requests: {} }, {
  commands: [
    nameOf('request', 'Ask the accounts present to let you run a command as root'),
    nameOf('vote', 'Cast your one ballot on an open request before its deadline'),
    nameOf('execute', 'Record the requester’s single root run of an approved request (last update of that run’s fact)'),
  ],
  staged: ['request', 'vote'],
  queries: [
    nameOf('get', 'Read a request by ID; pass nowMs to see expiry'),
    nameOf('recent', 'Read the newest requests (at most 32); pass nowMs to see expiry'),
  ],
  query: querySudo,
  apply: applySudo,
})

/**
 * What a program asks a person to do with their own key, such as a payment. The program holds no key and
 * does nothing itself: a page shows its person the request, and what they sign is made there.
 */
export interface OsRequest {
  id: string
  kind: string // who carries it out knows what the body of this kind means (`ledger.pay`)
  body: unknown
  requestedBy: Signer
  timeMs: number
  /** Under which whoever carries it out does so once at most (`onceOf`), and only until `untilMs`. */
  once: string
  untilMs: number
  status: 'open' | 'declined' | 'sent'
  /** `sent` says that somebody signed it, not that it went through. That is for the domain it went to to show (shown-rows.ts) */
  answer: { by: Signer, timeMs: number, note: unknown } | null
}
export type RequestsState = { format: string, requests: Readonly<Record<string, OsRequest>> }
const REQUEST_CHARS = 16_384
/** Open ones of one account, and answered ones altogether: the oldest answered go first. */
const MAX_OPEN = 32, KEPT_ANSWERED = 256
const byTime = (a: OsRequest, b: OsRequest) => a.timeMs - b.timeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
const fits = (value: unknown) => JSON.stringify(value).length <= REQUEST_CHARS

/** How long after it was made a request can be carried out. */
const REQUEST_MINUTES = 14 * 24 * 60

/**
 * The id under which a ledger carries a request out once at most, whoever sends it and however often, as
 * hex: the minute it lapses (4 bytes, as chronolog-ledger's `onceId` has it), then 28 bytes of this
 * request's own. Two requests for the same are two, since each has an id of its own.
 */
function onceOf(ctx: ServiceContext, id: string, untilMinute: number): string {
  return untilMinute.toString(16).padStart(8, '0') + sha256(['chronolog-request/v1', ctx.logId, ctx.config.accountsTopic, id].join('\0')).slice(8)
}

function openRequest(state: RequestsState, input: unknown, tx: ServiceTx, ctx: ServiceContext, index: number): StagedOutcome<RequestsState> {
  if (!fieldsMatch(input, ['kind', 'body']) || typeof input.kind !== 'string' || !/^[a-z][a-z0-9.-]{0,63}$/u.test(input.kind) || !fits(input.body)) return fail('requests', 'invalid_request')
  const requestedBy = accountOf(tx, ctx)
  if (requestedBy === null) return fail('requests', 'no_account')
  const timeMs = tx.authorTimestampMs
  // An open one that nobody answered in its time can't be carried out any more
  const kept = Object.fromEntries(Object.entries(state.requests).filter(([, r]) => r.status !== 'open' || timeMs < r.untilMs))
  const open = Object.values(kept).filter(r => r.status === 'open' && r.requestedBy.principal === requestedBy.principal)
  if (open.length >= MAX_OPEN) return fail('requests', 'too_many_open')
  const id = `${tx.opId}:${tx.updateIndex ?? 0}:${index}`
  if (Object.hasOwn(state.requests, id)) return fail('requests', 'duplicate_request')
  const untilMinute = Math.floor(timeMs / 60_000) + REQUEST_MINUTES
  const request: OsRequest = { id, kind: input.kind, body: input.body, requestedBy, timeMs, once: onceOf(ctx, id, untilMinute), untilMs: untilMinute * 60_000, status: 'open', answer: null }
  return { ok: true, state: { ...state, requests: { ...kept, [id]: request } } }
}

/** Whoever asked, or a member, answers once. A program can't: a run may leave requests here and nothing else. */
function answerRequest(state: RequestsState, input: unknown, tx: ServiceTx, ctx: ServiceContext): StagedOutcome<RequestsState> {
  if (!fieldsMatch(input, ['id', 'status', 'note']) || (input.status !== 'declined' && input.status !== 'sent') || !fits(input.note)) return fail('requests', 'invalid_answer')
  const request = typeof input.id === 'string' && Object.hasOwn(state.requests, input.id) ? state.requests[input.id] : undefined
  if (request === undefined) return fail('requests', 'unknown_request')
  const by = accountOf(tx, ctx)
  if (by === null) return fail('requests', 'no_account')
  if (by.identity !== 'member' && by.principal !== request.requestedBy.principal) return fail('requests', 'not_yours')
  if (request.status !== 'open') return fail('requests', 'answered')
  const next = { ...state.requests, [request.id]: { ...request, status: input.status, answer: { by, timeMs: tx.authorTimestampMs, note: input.note } } as OsRequest }
  const answered = Object.values(next).filter(r => r.status !== 'open').sort(byTime)
  for (const old of answered.slice(0, Math.max(0, answered.length - KEPT_ANSWERED))) delete next[old.id]
  return { ok: true, state: { ...state, requests: next } }
}

export const requests = (signedTopic as typeof signedTopic<RequestsState>)('requests', 'v1', { requests: {} }, {
  commands: [
    nameOf('request', 'Ask a person to do something with their own key: { kind, body }'),
    nameOf('answer', 'Say that a request was declined or sent: { id, status, note }'),
  ],
  staged: ['request'],
  queries: [
    nameOf('get', 'Read a request by ID'),
    nameOf('open', 'Read the open requests, oldest first (at most 32)'),
    nameOf('recent', 'Read the newest requests (at most 32)'),
  ],
  query: (state, req) => {
    if (req.query === 'get') return typeof req.id === 'string' && Object.hasOwn(state.requests, req.id) ? state.requests[req.id] : null
    const all = Object.values(state.requests).sort(byTime)
    return req.query === 'open' ? all.filter(r => r.status === 'open').slice(0, RECENT_MAX) : all.reverse().slice(0, RECENT_MAX)
  },
  apply: (state, action, input, tx, ctx, index) => action === 'request' ? openRequest(state, input, tx, ctx, index)
    : action === 'answer' ? answerRequest(state, input, tx, ctx) : fail('requests', 'unknown_command'),
})

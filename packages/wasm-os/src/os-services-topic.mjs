// The mail ledger and the sudo vote share the OS account namespace, not its drive.
import { sha256 } from 'chronolog:crypto'
import { componentProgram } from 'chronolog/reducer'
import {
  identityKind, signerPrincipal, sudoGrantCode, sudoView, SUDO_MAX_QUORUM, SUDO_VOTE_MS, USER_RE,
} from './accounts.mjs'
import { applyStagedTopic, fieldsMatch } from './staged-topic.mjs'

/** @import { StagedOutcome } from './staged-topic.mjs' */
/** @typedef {import('./shapes.mjs').OsTx<Record<string, unknown> & { action?: string }>} ServiceTx */
/** @typedef {{ accountsTopic: string, voters?: string, minQuorum?: number }} ServiceConfig `accountsTopic`: the OS whose accounts sign */
/** @typedef {import('./shapes.mjs').OsContext<ServiceConfig>} ServiceContext */
/** @typedef {import('./shapes.mjs').OsAccount & { principal: string, identity: ReturnType<typeof identityKind>, author: string }} Signer an OS account, and the write it signed */
/** @typedef {{ to: string, body: string, from: Signer, timeMs: number }} MailMessage */
/** @typedef {{ format: string, messages: readonly MailMessage[] }} MailState */
/** @typedef {{ approve: boolean, user: string, timeMs: number }} SudoBallot */
/**
 * A request to run one command as root, with its votes.
 * @typedef {object} SudoVote
 * @property {string} id
 * @property {readonly string[]} argv
 * @property {string} cwd
 * @property {number} quorum
 * @property {Signer} requestedBy
 * @property {number} timeMs
 * @property {number} deadlineMs
 * @property {'voting' | 'approved' | 'denied'} status
 * @property {Readonly<Record<string, SudoBallot>>} ballots by principal
 * @property {number} yes
 * @property {number} no
 * @property {{ opId: string, operationId: string, timeMs: number } | null} executed its one root run
 */
/** @typedef {{ format: string, requests: Readonly<Record<string, SudoVote>> }} SudoState */
/** @typedef {Record<string, unknown> & { query?: string, nowMs?: number, limit?: number }} ServiceQuery */
/** @typedef {{ name: string, description: string, input: object }} NamedEntry */

const objectInput = { type: 'object', properties: {}, additionalProperties: true }
/** @param {string} name @param {string} description @returns {NamedEntry} */
const nameOf = (name, description) => ({ name, description, input: objectInput })
/** @param {unknown} name @returns {name is string} */
const validName = name => typeof name === 'string' && USER_RE.test(name)
/** @param {string} kind @param {string} reason @returns {import('./shapes.mjs').Refusal} */
const fail = (kind, reason) => ({ ok: false, code: `${kind}:${reason}` })
const RECENT_MAX = 32

/** @param {ServiceTx} tx @param {ServiceContext} ctx @returns {Signer | null} */
function accountOf(tx, ctx) {
  const accounts = /** @type {import('./shapes.mjs').OsState | undefined} */ (ctx.topic(ctx.config.accountsTopic))?.accounts
  const principal = signerPrincipal(tx, sha256)
  const account = accounts && Object.hasOwn(accounts, principal) ? accounts[principal] : null
  return account ? { user: account.user, uid: account.uid, principal, identity: identityKind(tx), author: tx.author } : null
}

// Who may ask for root and vote (`config.voters`): `members` (devices that joined the log),
// `signed-in` (also guests whose facts carry a sign-in) or `anyone` (also anonymous guests).
// Absent: `signed-in`. An anonymous identity costs nothing, so counting its ballots would let one
// person open tabs until root passes. An unknown value admits nobody.
/** @type {Record<string, string[]>} */
const VOTER_KINDS = { members: ['member'], 'signed-in': ['member', 'signed-in'], anyone: ['member', 'signed-in', 'anonymous'] }
/** @param {Signer} voter @param {ServiceContext} ctx */
function mayVote(voter, ctx) {
  const policy = ctx.config?.voters ?? 'signed-in'
  return Object.hasOwn(VOTER_KINDS, policy) && VOTER_KINDS[policy].includes(voter.identity)
}

/** @param {MailState} state @param {unknown} input @param {ServiceTx} tx @param {ServiceContext} ctx @returns {StagedOutcome<MailState>} */
function sendMail(state, input, tx, ctx) {
  if (!fieldsMatch(input, ['to', 'body']) || !validName(input.to) ||
      typeof input.body !== 'string' || input.body.length > 16_384) return fail('mail', 'invalid_message')
  const from = accountOf(tx, ctx)
  if (from === null) return fail('mail', 'no_account')
  const message = { to: input.to, body: input.body, from, timeMs: tx.authorTimestampMs }
  return { ok: true, state: { ...state, messages: [...state.messages, message] } }
}

/** @param {unknown} argv @returns {argv is string[]} */
const validArgv = argv => Array.isArray(argv) && argv.length > 0 && argv.length <= 128 && !!argv[0] &&
  argv.every(arg => typeof arg === 'string' && arg.length <= 4096 && !arg.includes('\0'))
/** @param {unknown} cwd @returns {cwd is string} */
const validCwd = cwd => typeof cwd === 'string' && cwd.startsWith('/') && cwd.length <= 4096 && !cwd.includes('\0')

/** @param {SudoVote} request @param {Signer} voter @param {boolean} approve @param {number} timeMs @returns {SudoVote} */
function tally(request, voter, approve, timeMs) {
  const ballots = { ...request.ballots, [voter.principal]: { approve, user: voter.user, timeMs } }
  const yes = request.yes + (approve ? 1 : 0)
  const no = request.no + (approve ? 0 : 1)
  const status = yes >= request.quorum ? 'approved' : no >= request.quorum ? 'denied' : 'voting'
  return { ...request, ballots, yes, no, status }
}

/** @param {SudoState} state @param {unknown} input @param {ServiceTx} tx @param {ServiceContext} ctx @param {number} index @returns {StagedOutcome<SudoState>} */
function requestSudo(state, input, tx, ctx, index) {
  if (!fieldsMatch(input, ['argv', 'cwd', 'quorum']) || !validArgv(input.argv) || !validCwd(input.cwd) ||
      typeof input.quorum !== 'number' || !Number.isSafeInteger(input.quorum)) return fail('sudo', 'invalid_request')
  const requestedBy = accountOf(tx, ctx)
  if (requestedBy === null) return fail('sudo', 'no_account')
  if (!mayVote(requestedBy, ctx)) return fail('sudo', 'voter_not_allowed')
  const id = `${tx.opId}:${tx.updateIndex ?? 0}:${index}`
  if (Object.hasOwn(state.requests, id)) return fail('sudo', 'duplicate_request')
  const floor = Number.isSafeInteger(ctx.config.minQuorum) ? /** @type {number} */ (ctx.config.minQuorum) : 1
  const quorum = Math.min(SUDO_MAX_QUORUM, Math.max(1, floor, input.quorum))
  const timeMs = tx.authorTimestampMs
  /** @type {SudoVote} */
  const opened = { id, argv: input.argv, cwd: input.cwd, quorum, requestedBy, timeMs, deadlineMs: timeMs + SUDO_VOTE_MS,
    status: 'voting', ballots: {}, yes: 0, no: 0, executed: null }
  // The requester's own ballot counts as yes.
  const request = tally(opened, requestedBy, true, timeMs)
  return { ok: true, state: { ...state, requests: { ...state.requests, [id]: request } } }
}

/** @param {SudoState} state @param {unknown} id */
const requestOf = (state, id) => typeof id === 'string' && Object.hasOwn(state.requests, id) ? state.requests[id] : null

/** @param {SudoState} state @param {unknown} input @param {ServiceTx} tx @param {ServiceContext} ctx @returns {StagedOutcome<SudoState>} */
function voteSudo(state, input, tx, ctx) {
  if (!fieldsMatch(input, ['id', 'approve']) || typeof input.approve !== 'boolean') return fail('sudo', 'invalid_vote')
  const request = requestOf(state, input.id)
  if (request === null) return fail('sudo', 'unknown_request')
  const voter = accountOf(tx, ctx)
  if (voter === null) return fail('sudo', 'no_account')
  if (!mayVote(voter, ctx)) return fail('sudo', 'voter_not_allowed')
  if (request.status !== 'voting') return fail('sudo', 'voting_closed')
  if (!(tx.authorTimestampMs < request.deadlineMs)) return fail('sudo', 'expired')
  if (Object.hasOwn(request.ballots, voter.principal)) return fail('sudo', 'already_voted')
  const next = tally(request, voter, input.approve, tx.authorTimestampMs)
  return { ok: true, state: { ...state, requests: { ...state.requests, [request.id]: next } } }
}

// Only as the last update of the fact whose first update is the requester's root run of this request.
/** @param {SudoState} state @param {unknown} input @param {ServiceTx} tx @param {ServiceContext} ctx @returns {StagedOutcome<SudoState>} */
function executeSudo(state, input, tx, ctx) {
  const request = fieldsMatch(input, ['id']) ? requestOf(state, input.id) : null
  if (request === null) return fail('sudo', 'unknown_request')
  const updates = tx.updates
  const osTopic = ctx.config.accountsTopic
  if (!Array.isArray(updates) || tx.updateIndex !== updates.length - 1 || tx.updateIndex < 1 ||
      updates[0]?.topic !== osTopic) return fail('sudo', 'execute_outside_run')
  const os = /** @type {import('./shapes.mjs').OsState | null | undefined} */ (ctx.topic(osTopic))
  const row = os?.root
  if (os?.driveOutput?.opId !== tx.opId || row?.opId !== tx.opId || row.sudo !== request.id ||
      row.user !== 'root') return fail('sudo', 'execute_outside_run')
  const code = sudoGrantCode(request, signerPrincipal(tx, sha256), row.command, tx.authorTimestampMs)
  if (code !== null) return fail('sudo', code.slice('sudo_'.length))
  const executed = { opId: tx.opId, operationId: tx.operationId, timeMs: tx.authorTimestampMs }
  return { ok: true, state: { ...state, requests: { ...state.requests, [request.id]: { ...request, executed } } } }
}

/** @param {SudoState} state @param {string | undefined} action @param {unknown} input @param {ServiceTx} tx @param {ServiceContext} ctx @param {number} index @returns {StagedOutcome<SudoState>} */
function applySudo(state, action, input, tx, ctx, index) {
  if (action === 'request') return requestSudo(state, input, tx, ctx, index)
  if (action === 'vote') return voteSudo(state, input, tx, ctx)
  if (action === 'execute') return executeSudo(state, input, tx, ctx)
  return fail('sudo', 'unknown_command')
}

/** @param {SudoState} state @param {ServiceQuery} req */
function querySudo(state, req) {
  if (req.query === 'get') return sudoView(requestOf(state, req.id), req.nowMs)
  const limit = Number.isSafeInteger(req.limit) ? Math.min(RECENT_MAX, Math.max(1, Number(req.limit))) : RECENT_MAX
  return Object.values(state.requests).sort((a, b) => b.timeMs - a.timeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit).map(request => sudoView(request, req.nowMs))
}

/**
 * @template S
 * @typedef {object} SignedTopicOptions
 * @property {readonly NamedEntry[]} commands
 * @property {readonly string[]} staged the commands a run may leave for this topic
 * @property {readonly NamedEntry[]} queries
 * @property {(state: S, req: ServiceQuery) => unknown} query
 * @property {(state: S, action: string | undefined, input: unknown, tx: ServiceTx, ctx: ServiceContext, index: number) => StagedOutcome<S>} apply
 */
/**
 * @template {{ format: string }} S
 * @param {string} kind
 * @param {string} version
 * @param {Omit<S, 'format'>} initialFields
 * @param {SignedTopicOptions<S>} options
 */
function signedTopic(kind, version, initialFields, { commands, staged, queries, query, apply }) {
  const initial = /** @type {S} */ (/** @type {unknown} */ ({ format: `chronolog-${kind}/${version}`, ...initialFields }))
  /** @type {Set<string | undefined>} */
  const stagedCommands = new Set(staged)
  return componentProgram({
    /** @param {S | null} state @param {ServiceTx} tx @param {ServiceContext} ctx @returns {StagedOutcome<S>} */
    reduce(state, tx, ctx) {
      state ??= initial
      const { action, ...args } = tx.payload
      if (action === 'applyFrom') {
        if (args.topic !== ctx.config.accountsTopic) return fail(kind, 'source_denied')
        return applyStagedTopic(state, tx, ctx, { source: args.topic, code: kind,
          apply: (next, command, input, index) => stagedCommands.has(command)
            ? apply(next, command, input, tx, ctx, index) : fail(kind, 'invalid_staged_write'),
        })
      }
      return apply(state, action, args, tx, ctx, 0)
    },
    /** @param {S | null} state @param {ServiceQuery | null} req */
    query(state, req) { return req === null ? state ?? initial : query(state ?? initial, req) },
    describe() { return { commands: [...commands, nameOf('applyFrom', 'Apply this operation’s signed OS writes')], queries } },
  })
}

export const mail = /** @type {typeof signedTopic<MailState>} */ (signedTopic)('mail', 'v1', { messages: [] }, {
  commands: [nameOf('send', 'Send mail as the signed OS account')],
  staged: ['send'],
  queries: [nameOf('mailbox', 'Read committed mail for a recipient')],
  query: (state, req) => state.messages.filter(message => message.to === req.to),
  apply: (state, _, input, tx, ctx) => sendMail(state, input, tx, ctx),
})

export const sudo = /** @type {typeof signedTopic<SudoState>} */ (signedTopic)('sudo', 'v2', { requests: {} }, {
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

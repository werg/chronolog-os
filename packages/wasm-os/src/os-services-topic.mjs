// The mail and sudo ledgers share the OS account namespace, not its drive.
import { sha256 } from 'chronolog:crypto'
import { componentProgram } from 'chronolog/reducer'
import { identityKind, isAdmin, signerPrincipal, USER_RE } from './accounts.mjs'
import { applyStagedTopic, fieldsMatch } from './staged-topic.mjs'

const objectInput = { type: 'object', properties: {}, additionalProperties: true }
const nameOf = (name, description) => ({ name, description, input: objectInput })
const validName = name => typeof name === 'string' && USER_RE.test(name)
const fail = (kind, reason) => ({ ok: false, code: `${kind}:${reason}` })

function accountOf(tx, ctx) {
  const accounts = ctx.topic(ctx.config.accountsTopic)?.accounts
  const principal = signerPrincipal(tx, sha256)
  const account = accounts && Object.hasOwn(accounts, principal) ? accounts[principal] : null
  return account ? { user: account.user, uid: account.uid, principal, identity: identityKind(tx), author: tx.author } : null
}

function sendMail(state, input, tx, ctx) {
  if (!fieldsMatch(input, ['to', 'body']) || !validName(input.to) ||
      typeof input.body !== 'string' || input.body.length > 16_384) return fail('mail', 'invalid_message')
  const from = accountOf(tx, ctx)
  if (from === null) return fail('mail', 'no_account')
  const message = { to: input.to, body: input.body, from, timeMs: tx.authorTimestampMs }
  return { ok: true, state: { ...state, messages: [...state.messages, message] } }
}

function applySudo(state, action, input, tx, ctx, index) {
  if (action === 'request') {
    if (!fieldsMatch(input, ['argv', 'cwd']) || !Array.isArray(input.argv) || !input.argv.length || input.argv.length > 128 ||
        !input.argv.every(arg => typeof arg === 'string' && arg.length <= 4096 && !arg.includes('\0')) || !input.argv[0] ||
        typeof input.cwd !== 'string' || !input.cwd.startsWith('/') || input.cwd.length > 4096 || input.cwd.includes('\0')) {
      return fail('sudo', 'invalid_request')
    }
    const requestedBy = accountOf(tx, ctx)
    if (requestedBy === null) return fail('sudo', 'no_account')
    const id = `${tx.opId}:${tx.updateIndex ?? 0}:${index}`
    const request = { id, requestedBy, argv: input.argv, cwd: input.cwd, status: 'pending', timeMs: tx.authorTimestampMs }
    return { ok: true, state: { ...state, requests: { ...state.requests, [id]: request } } }
  }
  if (action !== 'approve' && action !== 'deny') return fail('sudo', 'unknown_command')
  if (!isAdmin(tx, ctx)) return fail('sudo', 'admin_only')
  if (!fieldsMatch(input, ['id']) || typeof input.id !== 'string' || !Object.hasOwn(state.requests, input.id)) {
    return fail('sudo', 'unknown_request')
  }
  const old = state.requests[input.id]
  if (old.status !== 'pending') return fail('sudo', 'already_decided')
  const decision = { author: tx.author, principal: signerPrincipal(tx, sha256), timeMs: tx.authorTimestampMs }
  const request = { ...old, status: action === 'approve' ? 'approved' : 'denied', decision }
  return { ok: true, state: { ...state, requests: { ...state.requests, [input.id]: request } } }
}

function signedTopic(kind, initialFields, commands, query, queries, apply) {
  const initial = { format: `chronolog-${kind}/v1`, ...initialFields }
  const allowed = new Set(commands.map(c => c.name))
  return componentProgram({
    reduce(state, tx, ctx) {
      state ??= initial
      const { action, ...args } = tx.payload
      if (action === 'applyFrom') {
        if (args.topic !== ctx.config.accountsTopic) return fail(kind, 'source_denied')
        return applyStagedTopic(state, tx, ctx, { source: args.topic, code: kind,
          apply: (next, command, input, index) => allowed.has(command)
            ? apply(next, command, input, tx, ctx, index) : fail(kind, 'invalid_staged_write'),
        })
      }
      return apply(state, action, args, tx, ctx, 0)
    },
    query(state, req) { return req === null ? state ?? initial : query(state ?? initial, req) },
    describe() { return { commands: [...commands, nameOf('applyFrom', 'Apply this operation’s signed OS writes')], queries } },
  })
}

export const mail = signedTopic('mail', { messages: [] }, [nameOf('send', 'Send mail as the signed OS account')],
  (state, req) => state.messages.filter(message => message.to === req.to), [nameOf('mailbox', 'Read committed mail for a recipient')],
  (state, _, input, tx, ctx) => sendMail(state, input, tx, ctx))

export const sudo = signedTopic('sudo', { requests: {} }, [
  nameOf('request', 'Request an administrative operation without executing it'),
  nameOf('approve', 'Record an administrator approval'),
  nameOf('deny', 'Record an administrator denial'),
], (state, req) => typeof req.id === 'string' && Object.hasOwn(state.requests, req.id) ? state.requests[req.id] : null,
[nameOf('get', 'Read a request by ID')], applySudo)

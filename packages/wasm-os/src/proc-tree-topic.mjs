import { procTreeComponent } from 'chronolog/proc-tree'
import { componentProgram } from 'chronolog/reducer'
import { applyStagedTopic, fieldsMatch } from './staged-topic.mjs'
import { canonicalJson, sha256 } from 'chronolog:crypto'

const denied = action => ({ ok: false, code: `proc:${action}_denied` })
const signalNames = new Set(['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGKILL', 'SIGUSR1', 'SIGUSR2', 'SIGTERM', 'SIGWINCH'])
const hex = /^[a-f0-9]{64}$/u
const anyObj = { type: 'object', properties: {}, additionalProperties: true }
const own = (map, key) => map && Object.hasOwn(map, key) ? map[key] : null
const procOf = (state, pid) => typeof pid === 'string' ? own(state?.procs, pid) : null
const liveProc = proc => proc && proc.status !== 'killed' && proc.status !== 'exited'
const refuse = code => ({ ok: false, code: 'proc:' + code })
const SPAWN_FIELDS = ['pid', 'descriptorRef', 'lifecycle', 'entry', 'wasi', 'argv', 'env', 'cwd', 'tty', 'halt', 'permissions', 'runFirstQuantum', 'packages']
// An exec with `writes` also narrows the process's capabilities (topicWrites).
const SPAWN_WITH_CAPABILITIES = [...SPAWN_FIELDS, 'capabilities']

function watchKey({ pid, subject, prefix }) {
  if ([pid, subject, prefix].some(value => typeof value !== 'string' || value.length === 0 || value.length > 512)) return null
  return sha256(JSON.stringify([pid, subject, prefix]))
}

function watch(state, tx, ctx) {
  if (!ctx.can('administrator', tx.author)) return refuse('watch_denied')
  const { pid, incarnation, digest, sequence, subject, prefix } = tx.payload
  const key = watchKey(tx.payload)
  const proc = procOf(state, pid)
  if (!key || !hex.test(digest ?? '') || !Number.isSafeInteger(sequence) || sequence < -1) return refuse('invalid_watch')
  if (!liveProc(proc) || incarnation !== proc.incarnation) return refuse('watch_incarnation_changed')
  const cursors = state.watchCursors ?? {}
  const retained = own(cursors, key)
  const previous = retained?.incarnation === incarnation ? retained : null
  if (sequence !== (previous?.sequence ?? -1)) return refuse('watch_cursor_changed')
  if (!retained && Object.keys(cursors).length >= 256) return refuse('watch_limit')
  if (previous?.digest === digest) return { ok: true, state }
  const next = { incarnation, sequence: sequence + 1, digest }
  const eventId = sha256(JSON.stringify([key, incarnation, next.sequence, digest]))
  const baseline = { ok: true, state: { ...state, driveOutput: null, staged: null } }
  const result = previous ? reduceProc(state, { ...tx, payload: { action: 'deliver', pid, kind: 'message',
    data: JSON.stringify({ type: 'watch', topic: subject, prefix, eventId, sequence: next.sequence }), step: false } }, ctx) : baseline
  if (!result.ok) return result
  return { ...result, state: { ...result.state, watchCursors: { ...cursors, [key]: next } } }
}

const virtualUrl = 'http://llm.local/v1/chat/completions'
const token = /^[a-f0-9]{32}$/u
const requestId = /^[A-Za-z0-9._-]{1,80}$/u
const limits = { maxBytes: 32 * 1024, maxNodes: 32768, maxDepth: 32 }

function virtualEffect(proc) {
  if (!liveProc(proc) || proc.frame?.format !== 'chronolog-virtual-http/v1') return null
  const request = proc.frame.request
  if (typeof request?.id !== 'string' || !requestId.test(request.id) || request.method !== 'POST' || request.url !== virtualUrl) return null
  try {
    const digest = sha256(canonicalJson(request, limits))
    return { id: sha256(canonicalJson([proc.pid, proc.incarnation, digest])), digest, requestId: request.id, incarnation: proc.incarnation }
  } catch { return null }
}

function permits(rule, proc, tx, ctx) {
  const principal = tx.account || tx.author
  return ctx.can('administrator', tx.author) || rule === 'anyone' ||
    (rule === 'writers' && tx.guest === undefined && ctx.can('writer', tx.author)) ||
    (rule === 'owner' && (proc.owner === principal || proc.ownerKey === tx.author)) ||
    (Array.isArray(rule?.principals) && (rule.principals.includes(principal) || rule.principals.includes(tx.author)))
}

function virtualHttpAction(state, tx, ctx) {
  const { action, pid, effectId, claimToken, response } = tx.payload
  const proc = procOf(state, pid)
  const effect = virtualEffect(proc)
  if (!effect || effect.id !== effectId || typeof claimToken !== 'string' || !token.test(claimToken)) return refuse('virtual_http_fenced')
  if (!permits(proc.permissions?.deliver, proc, tx, ctx) || !permits(proc.permissions?.compute, proc, tx, ctx)) return refuse('virtual_http_denied')
  const records = state.virtualHttp ?? {}
  const record = own(records, pid)
  if (action === 'claimVirtualHttp') {
    if (record?.id === effectId) {
      if (record.author !== tx.author || record.claimToken !== claimToken || record.status !== 'claimed') return refuse('virtual_http_claimed')
      return { ok: true, state }
    }
    return { ok: true, state: { ...state, driveOutput: null, staged: null,
      virtualHttp: { ...records, [pid]: { ...effect, status: 'claimed', author: tx.author, claimToken } } } }
  }
  if (!(record?.id === effectId && record.author === tx.author && record.claimToken === claimToken && record.status === 'claimed')) {
    return refuse('virtual_http_claimed')
  }
  if (response?.type !== 'http_response' || response.id !== effect.requestId || !Number.isSafeInteger(response.status) ||
      response.status < 100 || response.status > 599 || typeof response.body !== 'string' ||
      (response.error !== undefined && typeof response.error !== 'string') ||
      Object.keys(response).some(key => !['type', 'id', 'status', 'body', 'error'].includes(key))) return refuse('virtual_http_invalid_receipt')
  let data
  try { data = canonicalJson(response, limits) } catch { return refuse('virtual_http_invalid_receipt') }
  const result = reduceProc(state, { ...tx, payload: { action: 'deliver', pid, kind: 'message', data, step: true } }, ctx, true)
  if (!result.ok) return result
  return { ...result, state: { ...result.state,
    virtualHttp: { ...records, [pid]: { ...record, status: 'completed', receiptDigest: sha256(data) } } } }
}

// The pinned component's general data-write gate includes admitted guests.
// A process's explicit 'writers' permission is narrower than data admission.
function reduceProc(state, tx, ctx, virtualReceipt = false) {
  const { action, pid, parentPid, step, signal, immediate } = tx.payload
  if (!virtualReceipt && action === 'deliver' && tx.payload.kind === 'message' && virtualEffect(procOf(state, pid))) {
    // Both direct and staged messages must use the same receipt boundary.
    try {
      const data = typeof tx.payload.data === 'string' ? JSON.parse(tx.payload.data) : tx.payload.data
      if (['type', 'action', 'op', 'kind'].some(key => data?.[key] === 'http_response')) return refuse('virtual_http_receipt_required')
    } catch { return refuse('virtual_http_receipt_required') }
  }
  if (!ctx.can('administrator', tx.author) && (tx.guest !== undefined || !ctx.can('writer', tx.author))) {
    const key = action === 'spawn' ? parentPid : pid
    const proc = state?.procs && Object.hasOwn(state.procs, key) ? state.procs[key] : null
    const permissions = proc?.permissions
    if (permissions) {
      if ((action === 'spawn' || action === 'fork') && permissions.fork === 'writers') return denied('fork')
      if (action === 'deliver' && permissions.deliver === 'writers') return denied('deliver')
      if (action === 'signal' && permissions.signal === 'writers') return denied('signal')
      if (action === 'resize' && (permissions.deliver === 'writers' || permissions.signal === 'writers')) {
        const alternate = permissions.deliver === 'writers' ? permissions.signal : permissions.deliver
        const principal = tx.account || tx.author
        const allowed = alternate === 'anyone' ||
          (alternate === 'owner' && (principal === proc.owner || tx.author === proc.ownerKey)) ||
          (Array.isArray(alternate?.principals) && (alternate.principals.includes(principal) || alternate.principals.includes(tx.author)))
        if (!allowed) return denied('resize')
      }
      const steps = action === 'step' || (step === true && (action === 'deliver' || action === 'resize' ||
        (action === 'signal' && signal !== 'SIGKILL' && immediate !== true)))
      if (steps && permissions.compute === 'writers') return denied('compute')
    }
  }
  const result = procTreeComponent.reduce(state, tx, ctx)
  if (!result.ok) return result
  let claims = state?.virtualHttp
  if (action === 'fork') {
    const childPid = result.events?.find(event => event.type === 'proc.forked')?.payload?.childPid
    const inherited = virtualEffect(procOf(result.state, childPid))
    if (inherited) claims = { ...claims, [childPid]: { ...inherited, status: 'inherited' } }
  }
  return { ...result, state: { ...result.state,
    ...(state?.watchCursors ? { watchCursors: state.watchCursors } : {}),
    ...(claims ? { virtualHttp: claims } : {}),
  } }
}

export default componentProgram({
  ...procTreeComponent,
  reduce(state, tx, ctx) {
    if (tx.payload.action === 'watch') return watch(state, tx, ctx)
    if (tx.payload.action === 'claimVirtualHttp' || tx.payload.action === 'completeVirtualHttp') return virtualHttpAction(state, tx, ctx)
    if (tx.payload.action !== 'applyFrom') return reduceProc(state, tx, ctx)
    const source = tx.payload.topic
    return applyStagedTopic(state, tx, ctx, { source, code: 'proc', apply(next, command, input) {
      // An OS topic's exec: its reducer chose the job build, account environment and budget.
      if (command === 'spawn' && typeof source === 'string' && source.startsWith('os/') &&
          (fieldsMatch(input, SPAWN_FIELDS) || fieldsMatch(input, SPAWN_WITH_CAPABILITIES))) {
        return reduceProc(next, { ...tx, payload: { ...input, action: 'spawn' } }, ctx)
      }
      if (command === 'deliver' && fieldsMatch(input, ['pid', 'data']) && typeof input.data === 'string') {
        return reduceProc(next, { ...tx, payload: { ...input, action: 'deliver', kind: 'message' } }, ctx)
      }
      if (command === 'signal' && fieldsMatch(input, ['pid', 'signal']) && signalNames.has(input.signal)) {
        return reduceProc(next, { ...tx, payload: { ...input, action: 'signal' } }, ctx)
      }
      return { ok: false, code: 'proc:invalid_staged_write' }
    } })
  },
  query(state, query, ctx) {
    if (query?.query === 'watchCursor') return own(state?.watchCursors, watchKey(query))
    if (query?.query === 'virtualHttp') return own(state?.virtualHttp, query.pid)
    return procTreeComponent.query(state, query, ctx)
  },
  describe() {
    const desc = procTreeComponent.describe()
    return { ...desc, commands: [...desc.commands,
      { name: 'watch', description: 'Commit a service watch cursor and enqueue its wake atomically', input: anyObj },
      { name: 'claimVirtualHttp', description: 'Claim one active virtual HTTP request before an external call', input: anyObj },
      { name: 'completeVirtualHttp', description: 'Resume one active virtual HTTP request with its claimed response', input: anyObj },
      { name: 'applyFrom', description: 'Apply signed deliveries and signals, and an OS exec\'s spawn',
        input: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'], additionalProperties: false } }],
    queries: [...desc.queries,
      { name: 'watchCursor', description: 'Read one retained service watch cursor', input: anyObj },
      { name: 'virtualHttp', description: 'Read a process virtual HTTP claim or receipt digest', input: anyObj }] }
  },
})

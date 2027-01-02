import { procTreeComponent as component } from 'chronolog/proc-tree'
import { componentProgram } from 'chronolog/reducer'
import { applySent, fieldsMatch } from './staged-topic.ts'
import { noteKernelRuns } from './kernel-runs.ts'
import { sendSignals, SIGNALS_TOPIC, slimProcessRecord, TREE_SIGNALS } from './processes.ts'
import { LIVE_ACTIONS, liveAction, type LiveTree } from './live-tree.ts'
import { get as prollyGet } from 'chronolog:prolly'
import { canonicalJson, sha256 } from 'chronolog:crypto'

export type ProcRecord = import('./shapes.ts').ProcRecord
export type Refusal = import('./shapes.ts').Refusal
export type SentCommands = import('./shapes.ts').SentCommands
export type TopicEvent = import('./shapes.ts').TopicEvent
export type VfsState = import('./shapes.ts').VfsState
/** what a service process last saw of a topic it watches */
export type WatchCursor = { pid?: string, incarnation: number, sequence: number, digest: string }
/** a virtual HTTP request a process waits on */
export type VirtualEffect = { id: string, digest: string, requestId: string, incarnation: number }
export type VirtualHttpClaim = VirtualEffect & { status: 'claimed' | 'completed' | 'inherited', author?: string, claimToken?: string, receiptDigest?: string }
/** The tree's state with what this program adds. It is null before the first command. */
export type TreeState = import('./shapes.ts').ProcTreeState & { watchCursors?: Record<string, WatchCursor>,
   virtualHttp?: Record<string, VirtualHttpClaim>, launches?: Record<string, Launch>, live?: LiveTree }
/** what an OS's `exec` sent, until the `start` of the same write runs it */
export type Launch = { source: string, spawn: JobSpawn }
/** a signed command's fields, each checked before use */
export type ProcCommand = Record<string, unknown> & { action?: string }
export type ProcTx = import('./shapes.ts').OsTx<ProcCommand>
export type ProcContext = import('./shapes.ts').OsContext<{ derive?: { descriptors?: readonly string[] }, capabilities?: unknown, policy?: { at?: string, word?: string } } | null>
export type ProcDone = { ok: true, state: TreeState, events: TopicEvent[], applies?: readonly SentCommands[] }
/** `applies`: what its programs wrote, for the topics that take it right after it */
export type ProcOutcome = { ok: true, state: TreeState, events?: readonly TopicEvent[], applies?: readonly SentCommands[] } | Refusal
export type DeliveryGuards = { expectedProcess?: unknown, inputAfter?: unknown }

/** The component's reducer as this file uses it: the declaration types its state and results `unknown`. */
export type ProcTreeComponent = { reduce(state: TreeState | null, tx: ProcTx, ctx: ProcContext): ProcDone | Refusal,
   query(state: TreeState | null, query: unknown, ctx: ProcContext): unknown,
   describe: import('chronolog/reducer').BuiltReducer['describe'] }
const procTreeComponent = ((component as unknown) as ProcTreeComponent)
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'
const denied = (action: string): Refusal => ({ ok: false, code: `proc:${action}_denied` })
const hex = /^[a-f0-9]{64}$/u
const anyObj = { type: 'object', properties: {}, additionalProperties: true }
const own = <T>(map: Record<string, T> | null | undefined, key: string | null | undefined): T | null => map && key != null && Object.hasOwn(map, key) ? map[key] ?? null : null
const procOf = (state: { procs?: Record<string, ProcRecord> } | null | undefined, pid: unknown) => typeof pid === 'string' ? own(state?.procs, pid) : null
const liveProc = (proc: ProcRecord | null): proc is ProcRecord => proc !== null && proc.status !== 'killed' && proc.status !== 'exited'
const refuse = (code: string): Refusal => ({ ok: false, code: 'proc:' + code })
const SPAWN_FIELDS = ['pid', 'descriptorRef', 'lifecycle', 'entry', 'wasi', 'argv', 'env', 'tty', 'halt', 'permissions', 'runFirstQuantum', 'packages']
// An exec with `writes` or persistent `/tmp` also carries optional fields.
const SPAWN_OPTIONAL_FIELDS = new Set(['capabilities', 'tmpRoot', 'persistTmp'])
const matchesOsSpawn = (input: Record<string, unknown> | undefined): input is Record<string, unknown> => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const keys = Object.keys(input)
  return SPAWN_FIELDS.every(k => Object.hasOwn(input, k)) && keys.every(k => SPAWN_FIELDS.includes(k) || SPAWN_OPTIONAL_FIELDS.has(k))
}

function watchKey({ pid, subject, prefix }: Record<string, unknown>) {
  if ([pid, subject, prefix].some(value => typeof value !== 'string' || value.length === 0 || value.length > 512)) return null
  return sha256(JSON.stringify([pid, subject, prefix]))
}

/** Cursors and virtual HTTP claims a tree keeps: past that, those of processes that are gone make room. */
const KEPT_RECORDS = 256
function withRoom<T extends { pid?: string, incarnation: number }>(records: Record<string, T>, state: TreeState, pidOf = (_: string, record: T) => record.pid): Record<string, T> {
  if (Object.keys(records).length < KEPT_RECORDS) return records
  const procs = Object.values(state.procs)
  return Object.fromEntries(Object.entries(records).filter(([key, record]) => {
    const pid = pidOf(key, record)
    // A cursor from before they named their process may be that of any with its incarnation
    if (pid === undefined) return procs.some(proc => liveProc(proc) && proc.incarnation === record.incarnation)
    const proc = procOf(state, pid)
    return liveProc(proc) && proc.incarnation === record.incarnation
  }))
}

/**
 * Whether the signer stands above the processes' own rules, as the pinned component has it: they may `bind` here or at the config's `policy.at`, or
 * have the word, circle, `agent` or `confirmed` that it names in place of `bind` (`policy.word`), which a guest never has.
 */
function binds(tx: ProcTx, ctx: ProcContext): boolean {
  const { at, word } = ctx.config?.policy ?? {}
  const asking = at === undefined ? {} : { at }
  if (word === undefined) return ctx.can('bind', asking)
  if (tx.guest !== undefined) return false
  if (word === 'agent') return tx.agent === true
  if (word === 'confirmed') return tx.confirmed === true
  return word.startsWith('circle:') ? ctx.inCircle(word) : ctx.can(word as Parameters<ProcContext['can']>[0], asking)
}

function watch(state: TreeState, tx: ProcTx, ctx: ProcContext): ProcOutcome {
  const { pid, digest, subject, prefix } = tx.payload
  const { incarnation, sequence } = (tx.payload as { incarnation: number, sequence: number }) // checked below
  const key = watchKey(tx.payload)
  const proc = procOf(state, pid)
  if (proc === null ? !binds(tx, ctx) : !permits('owner', proc, tx, ctx)) return refuse('watch_denied')
  if (!key || typeof digest !== 'string' || !hex.test(digest) || !Number.isSafeInteger(sequence) || sequence < -1) return refuse('invalid_watch')
  if (!liveProc(proc) || incarnation !== proc.incarnation) return refuse('watch_incarnation_changed')
  const held = state.watchCursors ?? {}, cursors = own(held, key) ? held : withRoom(held, state)
  const retained = own(cursors, key)
  const previous = retained?.incarnation === incarnation ? retained : null
  if (sequence !== (previous?.sequence ?? -1)) return refuse('watch_cursor_changed')
  if (!retained && Object.keys(cursors).length >= KEPT_RECORDS) return refuse('watch_limit')
  if (previous?.digest === digest) return { ok: true, state }
  const next = { pid: proc.pid, incarnation, sequence: sequence + 1, digest }
  const eventId = sha256(JSON.stringify([key, incarnation, next.sequence, digest]))
  const baseline: ProcOutcome = { ok: true, state }
  const result = previous ? reduceProc(state, { ...tx, payload: { action: 'deliver', pid, kind: 'message',
    data: JSON.stringify({ type: 'watch', topic: subject, prefix, eventId, sequence: next.sequence }), step: false } }, ctx) : baseline
  if (!result.ok) return result
  return { ...result, state: { ...result.state, watchCursors: { ...cursors, [key]: next } } }
}

const virtualUrl = 'http://llm.local/v1/chat/completions'
const token = /^[a-f0-9]{32}$/u
const requestId = /^[A-Za-z0-9._-]{1,80}$/u
const limits = { maxBytes: 32 * 1024, maxNodes: 32768, maxDepth: 32 }

function virtualEffect(proc: ProcRecord | null): VirtualEffect | null {
  if (!liveProc(proc) || proc.frame?.format !== 'chronolog-virtual-http/v1') return null
  const request = proc.frame.request
  if (typeof request?.id !== 'string' || !requestId.test(request.id) || request.method !== 'POST' || request.url !== virtualUrl) return null
  try {
    const digest = sha256(canonicalJson(request, limits))
    return { id: sha256(canonicalJson([proc.pid, proc.incarnation, digest])), digest, requestId: request.id, incarnation: proc.incarnation }
  } catch { return null }
}

function permits(rule: import('./shapes.ts').PermissionRule | undefined, proc: ProcRecord, tx: ProcTx, ctx: ProcContext) {
  const principal = tx.account || tx.author
  return binds(tx, ctx) || rule === 'anyone' ||
    ((rule === 'writers' || rule === 'members') && tx.guest === undefined) ||
    (rule === 'owner' && (proc.owner === principal || proc.ownerKey === tx.author)) ||
    (typeof rule === 'object' && Array.isArray(rule?.principals) && (rule.principals.includes(principal) || rule.principals.includes(tx.author)))
}

function virtualHttpAction(state: TreeState, tx: ProcTx, ctx: ProcContext): ProcOutcome {
  const { action, effectId, claimToken } = tx.payload
  const response = isRecord(tx.payload.response) ? tx.payload.response : null
  const pid = (tx.payload.pid as string)
  const proc = procOf(state, pid)
  const effect = virtualEffect(proc)
  if (!proc || !effect || effect.id !== effectId || typeof claimToken !== 'string' || !token.test(claimToken)) return refuse('virtual_http_fenced')
  if (!permits(proc.permissions?.deliver, proc, tx, ctx) || !permits(proc.permissions?.compute, proc, tx, ctx)) return refuse('virtual_http_denied')
  const records = state.virtualHttp ?? {}
  const record = own(records, pid)
  if (action === 'claimVirtualHttp') {
    if (record?.id === effectId) {
      if (record.author !== tx.author || record.claimToken !== claimToken || record.status !== 'claimed') return refuse('virtual_http_claimed')
      return { ok: true, state }
    }
    return { ok: true, state: { ...state,
      virtualHttp: { ...withRoom(records, state, of => of), [pid]: { ...effect, status: 'claimed', author: tx.author, claimToken } } } }
  }
  if (!(record?.id === effectId && record.author === tx.author && record.claimToken === claimToken && record.status === 'claimed')) {
    return refuse('virtual_http_claimed')
  }
  if (response?.type !== 'http_response' || response.id !== effect.requestId || !Number.isSafeInteger(response.status) ||
      Number(response.status) < 100 || Number(response.status) > 599 || typeof response.body !== 'string' ||
      (response.error !== undefined && typeof response.error !== 'string') ||
      Object.keys(response).some(key => !['type', 'id', 'status', 'body', 'error'].includes(key))) return refuse('virtual_http_invalid_receipt')
  let data
  try { data = canonicalJson(response, limits) } catch { return refuse('virtual_http_invalid_receipt') }
  const result = reduceProc(state, { ...tx, payload: { action: 'deliver', pid, kind: 'message', data, step: true } }, ctx, true)
  if (!result.ok) return result
  return { ...result, state: { ...result.state,
    virtualHttp: { ...records, [pid]: { ...record, status: 'completed', receiptDigest: sha256(data) } } } }
}

// To the pinned component whoever may write the topic is one of its 'writers', guests too.
// Here a process's explicit 'writers' permission is for members alone.
function reduceProc(state: TreeState, tx: ProcTx, ctx: ProcContext, virtualReceipt: boolean = false, tick: boolean = false): ProcDone | Refusal {
  const { action, pid, parentPid, step, signal, immediate } = tx.payload
  // What a live process reads is its ticks (live-tree.ts). Anything else would end the game, or make it another one than the players have
  const live = state?.live !== undefined && state.live.pid === pid
  if (action === 'deliver' && !tick && live) return refuse('live_input')
  // So it has no signals to take either: it ends by one at once. A signal that waited for it would refuse every stretch played since
  if (action === 'signal' && live && immediate !== true) {
    return signal === 'SIGWINCH' ? { ok: true, state, events: [] } : reduceProc(state, { ...tx, payload: { ...tx.payload, immediate: true } }, ctx)
  }
  const rootSpawn = action === 'spawn' && !(typeof parentPid === 'string' && parentPid.length > 0)
  // Use the signed target on both direct and staged spawns. Descendants
  // are admitted by the component only when their parent is in this tree.
  if (rootSpawn) {
    const target = tx.updates[tx.updateIndex]?.topic ?? ''
    if (target.startsWith('proc-tree/') && (typeof pid !== 'string' || target !== 'proc-tree/' + pid)) return refuse('wrong_tree')
  }
  if (!virtualReceipt && action === 'deliver' && tx.payload.kind === 'message' && virtualEffect(procOf(state, pid))) {
    // Both direct and staged messages must use the same receipt boundary.
    try {
      const data = typeof tx.payload.data === 'string' ? JSON.parse(tx.payload.data) : tx.payload.data
      if (['type', 'action', 'op', 'kind'].some(key => data?.[key] === 'http_response')) return refuse('virtual_http_receipt_required')
    } catch { return refuse('virtual_http_receipt_required') }
  }
  if (tx.guest !== undefined && !binds(tx, ctx)) {
    const proc = procOf(state, action === 'spawn' ? parentPid : pid)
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
          (typeof alternate === 'object' && Array.isArray(alternate?.principals) && (alternate.principals.includes(principal) || alternate.principals.includes(tx.author)))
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
  let procs = result.state.procs
  // A notebook cell run's fact, author and reply digest (kernel-runs.ts): its provenance is read here
  const target = typeof pid === 'string' ? procOf({ procs }, pid) : null
  const noted = target ? noteKernelRuns(target, tx, tx.payload, sha256) : target
  if (noted && noted !== target) procs = { ...procs, [(pid as string)]: noted }
  if (action === 'fork') {
    const childPid = (result.events?.find(event => event.type === 'proc.forked')?.payload?.childPid as string)
    const inherited = virtualEffect(procOf(result.state, childPid))
    if (inherited) claims = { ...claims, [childPid]: { ...inherited, status: 'inherited' } }
  }
  return { ...result, state: { ...result.state, procs,
    ...(state?.watchCursors ? { watchCursors: state.watchCursors } : {}),
    ...(state?.launches ? { launches: state.launches } : {}),
    ...(claims ? { virtualHttp: claims } : {}),
    ...(state?.live ? { live: state.live } : {}),
  } }
}

/** An OS launch's spawn, as its reducer sent it. */
export interface JobSpawn {
  pid: string
  descriptorRef: string
  argv: string[]
  env: Record<string, string>
  permissions: Partial<import('./shapes.ts').ProcPermissions>
  runFirstQuantum: boolean
  capabilities?: import('./shapes.ts').ProcCapabilities
  tmpRoot?: import('./shapes.ts').CasRef
  persistTmp?: boolean
}
// Capture only the destination and its ancestors, never the drive root. The
// guest still has to produce exactly this write and VFS still authorizes it.
function fileBasis(state: TreeState, ctx: ProcContext, path: string) {
  const root = (ctx.topic(state.drive ?? 'vfs') as VfsState | undefined)?.treeRoot
  const entries: (string | null)[] = []
  for (let p = path; p; p = p.slice(0, p.lastIndexOf('/'))) {
    const raw = root ? prollyGet(root, p) : null
    entries.push(raw === null ? null : sha256(raw))
  }
  return sha256(JSON.stringify(entries))
}

function protectLaunch(result: ProcOutcome, input: JobSpawn, path: unknown, ctx: ProcContext): ProcOutcome {
  if (!result.ok || path === undefined) return result
  const proc = procOf(result.state, input.pid)
  if (!proc || typeof path !== 'string' || path.length > 1024 || !path.startsWith('/') ||
      path.split('/').length > 33 || path.slice(1).split('/').some(part => !part || part === '.' || part === '..')) {
    return refuse('invalid_file_guard')
  }
  const fileGuard = { path, digest: fileBasis(result.state, ctx, path) }
  return { ...result, state: { ...result.state, procs: { ...result.state.procs, [input.pid]: { ...proc, fileGuard } } } }
}

// One reducer invocation per conversation. Keep the individual metered guest
// deliveries and check each fresh prompt before passing on the next answer.
// The drive stays fixed throughout this update, so check the guard once.
/**
 * What the guest must do with one answer: wait for more input, or exit; write exactly one file, or none;
 * and show these lines.
 */
export type StepExpectation = { status: 'stdin' | 'exited', write?: string, lines?: string[], tail?: string }
function interact(state: TreeState, tx: ProcTx, ctx: ProcContext): ProcOutcome {
  const { pid, steps, inputAfter } = tx.payload
  const expectedProcess = (tx.payload.expectedProcess as Partial<import('./shapes.ts').ExpectedProcess> | undefined)
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > 16) return refuse('prompt_changed')
  const before = procOf(state, pid)
  if (!before || expectedProcess?.stateRoot !== before.stateRoot ||
      expectedProcess?.incarnation !== before.incarnation || inputAfter !== (before.lastInput ?? null)) return refuse('state_moved')
  const write = steps[steps.length - 1]?.expect?.write
  if (write !== undefined) {
    const guard = before.fileGuard
    if (!guard || guard.path !== write) return refuse('prompt_changed')
    if (guard.digest !== fileBasis(state, ctx, guard.path)) return refuse('file_changed')
  }
  const events: TopicEvent[] = []
  const sent: (readonly SentCommands[] | undefined)[] = []
  for (let i = 0; i < steps.length; i++) {
    const { data, expect } = steps[i] ?? {}
    if (i < steps.length - 1 && (expect?.status !== 'stdin' || expect.write !== undefined)) return refuse('prompt_changed')
    const result = checkedDelivery(state, tx, ctx, pid, data, expect,
      i === 0 ? { expectedProcess, inputAfter } : {})
    if (!result.ok) return result
    events.push(...result.events)
    sent.push(result.applies)
    state = result.state
  }
  return { ok: true, state, events, ...sentBy(sent) }
}

function checkedDelivery(state: TreeState, tx: ProcTx, ctx: ProcContext, pid: unknown, data: unknown, expect: StepExpectation | undefined, guards: DeliveryGuards) {
  const before = procOf(state, pid)
  if (!before || before.status !== 'waiting' || before.waitReason !== 'stdin' ||
      before.exchanges?.length || before.frame?.request || typeof data !== 'string' || !data ||
      !expect || !['stdin', 'exited'].includes(expect.status)) return refuse('prompt_changed')
  const result = reduceProc(state, { ...tx, payload: { action: 'deliver', pid, data, kind: 'stdin', step: true, ...guards } }, ctx)
  if (!result.ok) return result
  const after = procOf(result.state, pid)
  if (!after || after.incarnation !== before.incarnation || after.exchanges?.length || after.frame?.request ||
      result.applies?.some(({ topic }) => topic !== (state.drive ?? 'vfs')) || (expect.status === 'exited' ? after.status !== 'exited' || after.exitCode !== 0
        : after.status !== 'waiting' || after.waitReason !== 'stdin')) return refuse('prompt_changed')
  const writes = result.applies?.[0]?.commands ?? []
  const firstWrite = writes[0]
  if (expect.write === undefined ? writes.length !== 0 :
    typeof expect.write !== 'string' || writes.length !== 1 || firstWrite?.command !== 'writeFile' ||
    firstWrite.arguments.path !== expect.write) return refuse('prompt_changed')
  if (expect.lines !== undefined || expect.tail !== undefined) {
    const prior = before.deltaFact === tx.factId ? before.stdoutDelta : ''
    if (after.deltaFact !== tx.factId || !after.stdoutDelta?.startsWith(prior)) return refuse('prompt_changed')
    // Compare literal fields. Treat cursor positioning as a field boundary.
    // Unknown terminal protocols must ask the user instead of guessing.
    const fields = after.stdoutDelta.slice(prior.length).replace(/\x1b\[[0-9;]*m|\x1b[()][A-Z0-9]/gu, '')
      .split(/\x1b\[[0-9;?]*[A-Za-z]|[\r\n]/gu).map(s => s.trim()).filter(Boolean)
    const lines = expect.lines ?? []
    if (!Array.isArray(lines) || lines.length > 16 || lines.some((s, i) => typeof s !== 'string' || fields[i] !== s) ||
        (expect.tail !== undefined && (typeof expect.tail !== 'string' || fields.at(-1) !== expect.tail))) return refuse('prompt_changed')
  }
  return result
}

export type TreeQuery = Record<string, unknown> & { query?: string, kind?: string, history?: string, pid?: string, arguments?: { history?: string } }

function sentBy(parts: readonly (readonly SentCommands[] | undefined)[]): { applies?: SentCommands[] } {
  const topics: Map<string, import('./shapes.ts').StagedCommand[]> = new Map()
  for (const { topic, commands } of parts.flatMap(part => part ?? [])) topics.set(topic, [...(topics.get(topic) ?? []), ...commands])
  return topics.size > 0 ? { applies: [...topics].map(([topic, commands]) => ({ topic, commands })) } : {}
}

/**
 * Run what an OS's `exec` sent right before, in the same write. The tree only holds that `spawn` until
 * here: what the program writes at its start goes to other topics, and a topic that is being sent
 * commands can send none on.
 */
function start(state: TreeState, tx: ProcTx, ctx: ProcContext): ProcOutcome {
  const pid = tx.payload.pid
  const launch = typeof pid === 'string' ? own(state?.launches, pid) : null
  if (launch === null) return refuse('nothing_to_start')
  const { launches, ...tree } = state
  const { [(pid as string)]: _, ...others } = (launches as Record<string, Launch>)
  const next = Object.keys(others).length > 0 ? { ...tree, launches: others } : tree
  return protectLaunch(reduceProc(next, { ...tx, payload: { ...launch.spawn, action: 'spawn' } }, ctx), launch.spawn, tx.payload.protectFile, ctx)
}

/** A shell may send signals to the processes of the OS, unless this tree's ceiling says otherwise. */
function withSignals(spawn: JobSpawn, state: TreeState | null, ctx: ProcContext): JobSpawn {
  const ceiling = (ctx.config?.capabilities as import('./shapes.ts').ProcCapabilities | undefined)?.topicWrites
  if (spawn.env.CHRONOLOG_PROCESS === undefined || (ceiling !== undefined && !ceiling.includes(SIGNALS_TOPIC))) return spawn
  const writes = spawn.capabilities?.topicWrites ?? ceiling ?? [state?.drive ?? 'vfs']
  return { ...spawn, capabilities: { ...spawn.capabilities, topicWrites: [...new Set([...writes, SIGNALS_TOPIC])].sort() } }
}

/** What other topics sent this tree. */
function applyFrom(state: TreeState, tx: ProcTx, ctx: ProcContext): ProcOutcome {
  const source = (tx.from as { topic: string }).topic
  return applySent(state, tx, (next, command, input) => {
    // An OS topic's exec: its reducer chose the job build, account environment and budget, and checked that a `start` follows.
    if (command === 'spawn' && source.startsWith('os/') && matchesOsSpawn(input)) {
      const spawn = withSignals((input as unknown) as JobSpawn, next, ctx) // the OS reducer wrote these fields
      if (own(next?.launches, spawn.pid) !== null) return refuse('pid_exists')
      return { ok: true, state: { ...next, launches: { ...next?.launches, [spawn.pid]: { source, spawn } } }, events: [] }
    }
    if (command === 'deliver' && fieldsMatch(input, ['pid', 'data']) && typeof input.data === 'string') {
      return reduceProc(next, { ...tx, payload: { ...input, action: 'deliver', kind: 'message' } }, ctx)
    }
    if (command === 'signal' && fieldsMatch(input, ['pid', 'signal']) && TREE_SIGNALS.includes(input.signal as string)) {
      // It ended since whoever sent this looked, or by an earlier one of the same write
      const proc = procOf(next, input.pid)
      if (proc !== null && !liveProc(proc)) return { ok: true, state: next, events: [] }
      return reduceProc(next, { ...tx, payload: { ...input, action: 'signal' } }, ctx)
    }
    return { ok: false, code: 'proc:invalid_staged_write' }
  })
}

function act(state: TreeState, tx: ProcTx, ctx: ProcContext): ProcOutcome {
  if (tx.payload.action === 'interact') return interact(state, tx, ctx)
  if (tx.payload.action === 'watch') return watch(state, tx, ctx)
  if (LIVE_ACTIONS.has(tx.payload.action)) return liveAction(state, tx, ctx, {
    run: (tree, pid, data) => reduceProc(tree, { ...tx, payload: { action: 'deliver', pid, kind: 'stdin', data, step: true, quantumFuel: Number.MAX_SAFE_INTEGER } }, ctx, false, true),
    may: (tree, pid, what) => { const proc = procOf(tree, pid); return proc !== null && permits(what === 'owner' ? 'owner' : proc.permissions?.deliver, proc, tx, ctx) },
  })
  if (tx.payload.action === 'claimVirtualHttp' || tx.payload.action === 'completeVirtualHttp') return virtualHttpAction(state, tx, ctx)
  if (tx.payload.action === 'start') return start(state, tx, ctx)
  return tx.payload.action === 'applyFrom' ? applyFrom(state, tx, ctx) : reduceProc(state, tx, ctx)
}

/** The signals that a program sent to processes of the OS go to their trees; one for this tree arrives here. */
function passSignals(result: ProcOutcome, tx: ProcTx, ctx: ProcContext): ProcOutcome {
  if (!result.ok || result.applies === undefined) return result
  const sent = sendSignals(result.applies)
  if (sent === null) return refuse('invalid_signal')
  const here = tx.updates[tx.updateIndex]?.topic, own = sent.filter(({ topic }) => topic === here).flatMap(({ commands }) => commands)
  let { state } = result
  const events = [...(result.events ?? [])]
  const extraApplies: (readonly SentCommands[] | undefined)[] = [sent.filter(({ topic }) => topic !== here)]
  for (const { arguments: args } of own) {
    if (!liveProc(procOf(state, args.pid))) continue
    const signalled = reduceProc(state, { ...tx, payload: { ...args, action: 'signal' } }, ctx)
    if (!signalled.ok) return signalled
    ;({ state } = signalled)
    events.push(...(signalled.events ?? []))
    if (signalled.applies?.length) extraApplies.push(signalled.applies)
  }
  const { applies: _, ...rest } = result
  return { ...rest, state, events, ...sentBy(extraApplies) }
}

/** The processes that ran in this part, which wrote files, name the step (`savedStep`). */
function noteSaved(before: TreeState | null, state: TreeState): TreeState {
  const procs = { ...state.procs }
  for (const [pid, proc] of Object.entries(procs)) {
    if (proc.step !== own(before?.procs, pid)?.step) procs[pid] = { ...proc, savedStep: proc.step }
  }
  return { ...state, procs }
}

export default componentProgram({
  ...component,
  reduce(state: TreeState, tx: ProcTx, ctx: ProcContext): ProcOutcome {
    // Whatever runs a process (its start, a step, input, a signal, a resize) can make it write files.
    // They go to the drive right after this part, as its author (`applies`, Chronolog
    // docs/PARALLEL_FOLDS.md). A drive that refuses one refuses the operation, so no program goes on as
    // if its file were there.
    const result = passSignals(act(state, tx, ctx), tx, ctx)
    if (!result.ok || !result.applies?.some(({ topic }) => topic === (result.state.drive ?? 'vfs'))) return result
    return { ...result, state: noteSaved(state, result.state) }
  },
  query(state: TreeState | null, query: TreeQuery | null, ctx: ProcContext) {
    if (query?.query === 'watchCursor') return own(state?.watchCursors, watchKey(query))
    if (query?.query === 'virtualHttp') return own(state?.virtualHttp, query.pid)
    if (query?.query === 'live') return state?.live ?? null
    const result = procTreeComponent.query(state, query, ctx)
    if (query?.query === 'describe') return { ...(result as object), supportsInteraction: true, supportsSlimHistory: true }
    const historyMode = query?.history ?? query?.arguments?.history
    if (historyMode === 'refs' && result && typeof result === 'object') {
      const kind = query?.query ?? query?.kind ?? 'list'
      if (kind === 'get') return slimProcessRecord(result as ProcRecord)
      const list = (result as Partial<TreeState>)
      if (kind === 'list' && list.procs && typeof list.procs === 'object') {
        const procs: TreeState['procs'] = {}
        for (const [pid, proc] of Object.entries(list.procs)) procs[pid] = slimProcessRecord(proc)
        return { ...list, procs }
      }
    }
    return result
  },
  describe() {
    const desc = procTreeComponent.describe()
    return { ...desc, commands: [...desc.commands,
      { name: 'interact', description: 'Deliver stdin and require the expected prompt or exit and declared file write', input: anyObj },
      { name: 'watch', description: 'Commit a service watch cursor and enqueue its wake atomically', input: anyObj },
      { name: 'claimVirtualHttp', description: 'Claim one active virtual HTTP request before an external call', input: anyObj },
      { name: 'completeVirtualHttp', description: 'Resume one active virtual HTTP request with its claimed response', input: anyObj },
      { name: 'openLive', description: 'Let a process that speaks the live protocol run by ticks, with so many seats',
        input: { type: 'object', properties: { pid: { type: 'string' }, seats: { type: 'integer', minimum: 1, maximum: 16 }, tick: { type: 'integer', minimum: 0 } }, required: ['pid', 'seats'], additionalProperties: false } },
      { name: 'seat', description: 'Take a seat of the live process, the first free one unless it is named, or leave it (`of`: only if this key sits there)',
        input: { type: 'object', properties: { slot: { type: 'integer', minimum: 0 }, leave: { type: 'boolean' }, of: { type: 'string' } }, additionalProperties: false } },
      { name: 'live', description: 'Run a stretch of ticks that was played live: refused if the program comes to another digest',
        input: { type: 'object', properties: { from: { type: 'integer', minimum: 0 }, runs: { type: 'array', items: { type: 'array', items: { anyOf: [{ type: 'integer' }, { type: 'array', items: { type: 'string' } }] } } }, digest: { type: 'string' } }, required: ['from', 'runs', 'digest'], additionalProperties: false } },
      { name: 'start', description: 'Run the program that an OS exec earlier in this write chose',
        input: { type: 'object', properties: { pid: { type: 'string' }, protectFile: { type: 'string' } }, required: ['pid'], additionalProperties: false } },
      { name: 'applyFrom', description: 'What other topics sent with this write: deliveries, signals and an OS exec\'s program (only the fold)', input: anyObj }],
    queries: [...desc.queries,
      { name: 'watchCursor', description: 'Read one retained service watch cursor', input: anyObj },
      { name: 'live', description: 'Read the live process: its tick, digest and seats', input: anyObj },
      { name: 'virtualHttp', description: 'Read a process virtual HTTP claim or receipt digest', input: anyObj }] }
  },
})

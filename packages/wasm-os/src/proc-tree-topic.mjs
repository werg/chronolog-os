import { procTreeComponent as component } from 'chronolog/proc-tree'
import { componentProgram } from 'chronolog/reducer'
import { applySent, fieldsMatch } from './staged-topic.mjs'
import { noteKernelRuns } from './kernel-runs.mjs'
import { get as prollyGet } from 'chronolog:prolly'
import { canonicalJson, sha256 } from 'chronolog:crypto'

/** @typedef {import('./shapes.mjs').ProcRecord} ProcRecord */
/** @typedef {import('./shapes.mjs').Refusal} Refusal */
/** @typedef {import('./shapes.mjs').SentCommands} SentCommands */
/** @typedef {import('./shapes.mjs').TopicEvent} TopicEvent */
/** @typedef {import('./shapes.mjs').VfsState} VfsState */
/** @typedef {{ incarnation: number, sequence: number, digest: string }} WatchCursor what a service process last saw of a topic it watches */
/** @typedef {{ pid: string, profile: string, digest: string }} JobTemplate a warm process: which launch it stands for, and its exact state */
/** @typedef {{ id: string, digest: string, requestId: string, incarnation: number }} VirtualEffect a virtual HTTP request a process waits on */
/** @typedef {VirtualEffect & { status: 'claimed' | 'completed' | 'inherited', author?: string, claimToken?: string, receiptDigest?: string }} VirtualHttpClaim */
/**
 * The tree's state with what this program adds. It is null before the first command.
 * @typedef {import('./shapes.mjs').ProcTreeState & { watchCursors?: Record<string, WatchCursor>, jobTemplates?: JobTemplate[],
 *   virtualHttp?: Record<string, VirtualHttpClaim>, launches?: Record<string, Launch> }} TreeState
 */
/** @typedef {{ source: string, spawn: JobSpawn }} Launch what an OS's `exec` sent, until the `start` of the same write runs it */
/** @typedef {Record<string, unknown> & { action?: string }} ProcCommand a signed command's fields, each checked before use */
/** @typedef {import('./shapes.mjs').OsTx<ProcCommand>} ProcTx */
/** @typedef {import('./shapes.mjs').OsContext<{ derive?: { descriptors?: readonly string[] }, capabilities?: unknown } | null>} ProcContext */
/** @typedef {{ ok: true, state: TreeState, events: TopicEvent[], applies?: readonly SentCommands[] }} ProcDone */
/** @typedef {{ ok: true, state: TreeState, events?: readonly TopicEvent[], applies?: readonly SentCommands[] } | Refusal} ProcOutcome `applies`: what its programs wrote, for the topics that take it right after it */
/** @typedef {{ expectedProcess?: unknown, inputAfter?: unknown }} DeliveryGuards */

/**
 * The component's reducer as this file uses it: the declaration types its state and results `unknown`.
 * @typedef {{ reduce(state: TreeState | null, tx: ProcTx, ctx: ProcContext): ProcDone | Refusal,
 *   query(state: TreeState | null, query: unknown, ctx: ProcContext): unknown,
 *   describe: import('chronolog/reducer').BuiltReducer['describe'] }} ProcTreeComponent
 */
const procTreeComponent = /** @type {ProcTreeComponent} */ (/** @type {unknown} */ (component))
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = value => value !== null && typeof value === 'object'
/** @param {string} action @returns {Refusal} */
const denied = action => ({ ok: false, code: `proc:${action}_denied` })
const signalNames = new Set(['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGKILL', 'SIGUSR1', 'SIGUSR2', 'SIGTERM', 'SIGWINCH'])
const hex = /^[a-f0-9]{64}$/u
const anyObj = { type: 'object', properties: {}, additionalProperties: true }
/** @template T @param {Record<string, T> | null | undefined} map @param {string | null | undefined} key @returns {T | null} */
const own = (map, key) => map && key != null && Object.hasOwn(map, key) ? map[key] : null
/** @param {{ procs?: Record<string, ProcRecord> } | null | undefined} state @param {unknown} pid */
const procOf = (state, pid) => typeof pid === 'string' ? own(state?.procs, pid) : null
/** @param {ProcRecord | null} proc @returns {proc is ProcRecord} */
const liveProc = proc => proc !== null && proc.status !== 'killed' && proc.status !== 'exited'
/** @param {string} code @returns {Refusal} */
const refuse = code => ({ ok: false, code: 'proc:' + code })
const SPAWN_FIELDS = ['pid', 'descriptorRef', 'lifecycle', 'entry', 'wasi', 'argv', 'env', 'cwd', 'tty', 'halt', 'permissions', 'runFirstQuantum', 'packages']
// An exec with `writes` also narrows the process's capabilities (topicWrites).
const SPAWN_WITH_CAPABILITIES = [...SPAWN_FIELDS, 'capabilities']

/** @param {Record<string, unknown>} watched */
function watchKey({ pid, subject, prefix }) {
  if ([pid, subject, prefix].some(value => typeof value !== 'string' || value.length === 0 || value.length > 512)) return null
  return sha256(JSON.stringify([pid, subject, prefix]))
}

/** @param {TreeState} state @param {ProcTx} tx @param {ProcContext} ctx @returns {ProcOutcome} */
function watch(state, tx, ctx) {
  if (!ctx.can('administrator', tx.author)) return refuse('watch_denied')
  const { pid, digest, subject, prefix } = tx.payload
  const { incarnation, sequence } = /** @type {{ incarnation: number, sequence: number }} */ (tx.payload) // checked below
  const key = watchKey(tx.payload)
  const proc = procOf(state, pid)
  if (!key || typeof digest !== 'string' || !hex.test(digest) || !Number.isSafeInteger(sequence) || sequence < -1) return refuse('invalid_watch')
  if (!liveProc(proc) || incarnation !== proc.incarnation) return refuse('watch_incarnation_changed')
  const cursors = state.watchCursors ?? {}
  const retained = own(cursors, key)
  const previous = retained?.incarnation === incarnation ? retained : null
  if (sequence !== (previous?.sequence ?? -1)) return refuse('watch_cursor_changed')
  if (!retained && Object.keys(cursors).length >= 256) return refuse('watch_limit')
  if (previous?.digest === digest) return { ok: true, state }
  const next = { incarnation, sequence: sequence + 1, digest }
  const eventId = sha256(JSON.stringify([key, incarnation, next.sequence, digest]))
  /** @type {ProcOutcome} */
  const baseline = { ok: true, state }
  const result = previous ? reduceProc(state, { ...tx, payload: { action: 'deliver', pid, kind: 'message',
    data: JSON.stringify({ type: 'watch', topic: subject, prefix, eventId, sequence: next.sequence }), step: false } }, ctx) : baseline
  if (!result.ok) return result
  return { ...result, state: { ...result.state, watchCursors: { ...cursors, [key]: next } } }
}

const virtualUrl = 'http://llm.local/v1/chat/completions'
const token = /^[a-f0-9]{32}$/u
const requestId = /^[A-Za-z0-9._-]{1,80}$/u
const limits = { maxBytes: 32 * 1024, maxNodes: 32768, maxDepth: 32 }

/** @param {ProcRecord | null} proc @returns {VirtualEffect | null} */
function virtualEffect(proc) {
  if (!liveProc(proc) || proc.frame?.format !== 'chronolog-virtual-http/v1') return null
  const request = proc.frame.request
  if (typeof request?.id !== 'string' || !requestId.test(request.id) || request.method !== 'POST' || request.url !== virtualUrl) return null
  try {
    const digest = sha256(canonicalJson(request, limits))
    return { id: sha256(canonicalJson([proc.pid, proc.incarnation, digest])), digest, requestId: request.id, incarnation: proc.incarnation }
  } catch { return null }
}

/** @param {import('./shapes.mjs').PermissionRule | undefined} rule @param {ProcRecord} proc @param {ProcTx} tx @param {ProcContext} ctx */
function permits(rule, proc, tx, ctx) {
  const principal = tx.account || tx.author
  return ctx.can('administrator', tx.author) || rule === 'anyone' ||
    (rule === 'writers' && tx.guest === undefined && ctx.can('writer', tx.author)) ||
    (rule === 'owner' && (proc.owner === principal || proc.ownerKey === tx.author)) ||
    (typeof rule === 'object' && Array.isArray(rule?.principals) && (rule.principals.includes(principal) || rule.principals.includes(tx.author)))
}

/** @param {TreeState} state @param {ProcTx} tx @param {ProcContext} ctx @returns {ProcOutcome} */
function virtualHttpAction(state, tx, ctx) {
  const { action, effectId, claimToken } = tx.payload
  const response = isRecord(tx.payload.response) ? tx.payload.response : null
  const pid = /** @type {string} */ (tx.payload.pid)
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
      virtualHttp: { ...records, [pid]: { ...effect, status: 'claimed', author: tx.author, claimToken } } } }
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

// A shared warm template is a root process whose PID starts with `tpl-`: every member forks it,
// so only an administrator boots one, and from the program's own start, never from a checkpoint,
// memory or output the caller supplies. Such a process carries `sharedTemplate: true`, which
// nothing else sets and a fork does not inherit; template finders fork only marked processes.
const TEMPLATE_PID_PREFIX = 'tpl-'
const TEMPLATE_SEEDS = ['initialCheckpointRoot', 'initialRamRoot', 'initialStdout', 'initialFrame', 'checkpointRoot', 'ramRoot']

// The pinned component's general data-write gate includes admitted guests.
// A process's explicit 'writers' permission is narrower than data admission.
/** @param {TreeState} state @param {ProcTx} tx @param {ProcContext} ctx @param {boolean} [virtualReceipt] @returns {ProcDone | Refusal} */
function reduceProc(state, tx, ctx, virtualReceipt = false) {
  const { action, pid, parentPid, step, signal, immediate } = tx.payload
  const rootSpawn = action === 'spawn' && !(typeof parentPid === 'string' && parentPid.length > 0)
  // Use the signed target on both direct and staged spawns. Descendants
  // are admitted by the component only when their parent is in this tree.
  if (rootSpawn) {
    const target = tx.updates[tx.updateIndex].topic
    if (target.startsWith('proc-tree/') && (typeof pid !== 'string' || target !== 'proc-tree/' + pid)) return refuse('wrong_tree')
  }
  const templateSpawn = rootSpawn && typeof pid === 'string' && pid.startsWith(TEMPLATE_PID_PREFIX)
  if (templateSpawn) {
    if (!ctx.can('administrator', tx.author)) return refuse('template_admin_required')
    if (TEMPLATE_SEEDS.some(key => tx.payload[key] !== undefined && tx.payload[key] !== null)) return refuse('template_seeded')
  }
  if (!virtualReceipt && action === 'deliver' && tx.payload.kind === 'message' && virtualEffect(procOf(state, pid))) {
    // Both direct and staged messages must use the same receipt boundary.
    try {
      const data = typeof tx.payload.data === 'string' ? JSON.parse(tx.payload.data) : tx.payload.data
      if (['type', 'action', 'op', 'kind'].some(key => data?.[key] === 'http_response')) return refuse('virtual_http_receipt_required')
    } catch { return refuse('virtual_http_receipt_required') }
  }
  if (!ctx.can('administrator', tx.author) && (tx.guest !== undefined || !ctx.can('writer', tx.author))) {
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
  const spawned = templateSpawn ? procOf(result.state, pid) : null
  if (templateSpawn && spawned) {
    procs = { ...procs, [pid]: { ...spawned, sharedTemplate: true } }
  }
  // A notebook cell run's fact, author and reply digest (kernel-runs.mjs): its provenance is read here
  const target = typeof pid === 'string' ? procOf({ procs }, pid) : null
  const noted = target ? noteKernelRuns(target, tx, tx.payload, sha256) : target
  if (noted && noted !== target) procs = { ...procs, [/** @type {string} */ (pid)]: noted }
  if (action === 'fork') {
    const childPid = /** @type {string} */ (result.events?.find(event => event.type === 'proc.forked')?.payload?.childPid)
    const inherited = virtualEffect(procOf(result.state, childPid))
    if (inherited) claims = { ...claims, [childPid]: { ...inherited, status: 'inherited' } }
    const child = procOf(result.state, childPid)
    if (child && Object.hasOwn(child, 'sharedTemplate')) {
      const { sharedTemplate: _, ...unmarked } = child
      procs = { ...procs, [childPid]: unmarked }
    }
  }
  return { ...result, state: { ...result.state, procs,
    ...(state?.watchCursors ? { watchCursors: state.watchCursors } : {}),
    ...(state?.jobTemplates ? { jobTemplates: state.jobTemplates } : {}),
    ...(state?.launches ? { launches: state.launches } : {}),
    ...(claims ? { virtualHttp: claims } : {}),
  } }
}

// A template is a genuine copy-on-write fork of an OS launch, never a PID or
// checkpoint supplied by a caller. The signed tree keeps proof of its exact
// state. Only its list of subsequent forks may grow without invalidating it.
const templatePrograms = ['python', 'python3', 'sqlite3', 'node', 'js', 'ipython', 'pi']
const protectedRules = { compute: 'admins', deliver: 'admins', signal: 'admins', fork: 'owner' }
// The usable templates a tree keeps, most recently used last.
const MAX_TEMPLATES = 8
/** @param {ProcRecord | null} proc */
function templateDigest(proc) {
  try { return sha256(canonicalJson({ ...proc, children: [] })) }
  catch { return null }
}
// A template is usable while its process is live and unchanged since it was taken.
/** @param {TreeState} tree @param {JobTemplate} entry */
function usableTemplate(tree, entry) {
  const proc = procOf(tree, entry?.pid)
  return liveProc(proc) && templateDigest(proc) === entry.digest
}

/**
 * An OS launch's spawn, as its reducer sent it.
 * @typedef {object} JobSpawn
 * @property {string} pid
 * @property {string} descriptorRef
 * @property {string[]} argv
 * @property {Record<string, string>} env
 * @property {Partial<import('./shapes.mjs').ProcPermissions>} permissions
 * @property {boolean} runFirstQuantum
 * @property {import('./shapes.mjs').ProcCapabilities} [capabilities]
 */
/** @param {TreeState} state @param {ProcTx} tx @param {ProcContext} ctx @param {string} source @param {JobSpawn} input @returns {ProcOutcome} */
function applyJob(state, tx, ctx, source, input) {
  const run = (/** @type {TreeState} */ tree, /** @type {string} */ action, /** @type {object} */ args) => reduceProc(tree, { ...tx, payload: { ...args, action } }, ctx)
  const cold = () => run(state, 'spawn', input)
  if (tx.payload.useTemplate !== true || input.argv?.length !== 1 ||
      input.env?.PYTHONSTARTUP || input.env?.CHRONOLOG_PYTHON_LIBDIRS || input.capabilities || !input.runFirstQuantum ||
      !ctx.config?.derive?.descriptors?.includes(input.descriptorRef)) return cold()
  const exec = tx.updates[tx.updateIndex - 1]
  // The source folded this update right before: an exec, whose `command` is what to run
  const execInput = /** @type {{ command?: { argv?: string[], env?: unknown }, pid?: string } | null | undefined} */ (exec?.input)
  const argv = execInput?.command?.argv
  const prog = argv?.[0]
  if (exec?.topic !== source || argv?.length !== 1 || prog === undefined || execInput?.command?.env ||
      !templatePrograms.includes(prog) || execInput?.pid !== input.pid) return cold()
  const isPython = prog === 'python' || prog === 'python3'
  if (isPython && (input.argv[0] !== '/pkg/python3/bin/python3.wasm' || input.env?.PYTHON_BASIC_REPL !== '1')) return cold()

  const drive = /** @type {VfsState | undefined} */ (ctx.topic(state?.drive ?? 'vfs'))
  // A user site can run arbitrary startup code (.pth, sitecustomize), even
  // with no input. Always let such a launch execute its startup hooks.
  if (input.env?.PYTHONUSERBASE && (input.env.PYTHONUSERBASE !== '/mnt/shared/.venv' ||
      (drive?.treeRoot && prollyGet(drive.treeRoot, '/shared/.venv') !== null))) return cold()
  const profile = sha256(canonicalJson({ source, author: tx.author, account: tx.account ?? null,
    spawn: { ...input, pid: null }, drive: drive ?? null, limits: ctx.config?.capabilities ?? null }))
  // An ended or changed template is dropped from the list, so it never holds a place there.
  const entries = (state?.jobTemplates ?? []).filter(entry => usableTemplate(state, entry))
  for (const [i, entry] of entries.entries()) {
    if (entry.profile !== profile) continue
    const fork = run(state, 'fork', { pid: entry.pid, childPid: input.pid })
    if (!fork.ok) return cold()
    const result = run(fork.state, 'setPermissions', { pid: input.pid, permissions: input.permissions })
    if (!result.ok) return cold()
    return { ...result, state: { ...result.state, jobTemplates: [...entries.slice(0, i), ...entries.slice(i + 1), entry] },
      events: [...fork.events, ...result.events] }
  }

  const result = cold()
  const target = tx.updates[tx.updateIndex].topic
  // Per-PID process tree topics (`proc-tree/<prog>-<uuid>`) never host later independent
  // launches; creating a local `tpl-*` child there leaks an unusable orphan template.
  if (!result.ok || result.applies ||
      (target.startsWith('proc-tree/') && !target.startsWith('proc-tree/tpl-'))) return result
  const p = procOf(result.state, input.pid)
  if (p?.step !== 1 || p.status !== 'waiting' || (p.waitReason !== 'stdin' && p.waitReason !== 'input') || !p.checkpointRoot ||
      p.lastInput || p.inbox.length || p.children.length || (isPython && !p.stdout.endsWith('>>> '))) return result
  const pid = `tpl-${prog}-${sha256(tx.opId).slice(0, 40)}`
  const fork = run(result.state, 'fork', { pid: p.pid, childPid: pid })
  if (!fork.ok) return result
  const locked = run(fork.state, 'setPermissions', { pid, permissions: protectedRules })
  if (!locked.ok) return result
  const digest = templateDigest(procOf(locked.state, pid))
  if (!digest) return result
  // A full list forgets its least recently used templates. Their processes stay, protected and
  // waiting: ending one with SIGKILL would end every process forked from it as well.
  const kept = [...entries.slice(Math.max(0, entries.length - (MAX_TEMPLATES - 1))), { pid, profile, digest }]
  return { ...locked, state: { ...locked.state, jobTemplates: kept },
    events: [...result.events, ...fork.events, ...locked.events] }
}

// Capture only the destination and its ancestors, never the drive root. The
// guest still has to produce exactly this write and VFS still authorizes it.
/** @param {TreeState} state @param {ProcContext} ctx @param {string} path */
function fileBasis(state, ctx, path) {
  const root = /** @type {VfsState | undefined} */ (ctx.topic(state.drive ?? 'vfs'))?.treeRoot
  const entries = []
  for (let p = path; p; p = p.slice(0, p.lastIndexOf('/'))) {
    const raw = root ? prollyGet(root, p) : null
    entries.push(raw === null ? null : sha256(raw))
  }
  return sha256(JSON.stringify(entries))
}

/** @param {ProcOutcome} result @param {JobSpawn} input @param {unknown} path @param {ProcContext} ctx @returns {ProcOutcome} */
function protectLaunch(result, input, path, ctx) {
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
 * @typedef {{ status: 'stdin' | 'exited', write?: string, lines?: string[], tail?: string }} StepExpectation
 */
/** @param {TreeState} state @param {ProcTx} tx @param {ProcContext} ctx @returns {ProcOutcome} */
function interact(state, tx, ctx) {
  const { pid, steps, inputAfter } = tx.payload
  const expectedProcess = /** @type {Partial<import('./shapes.mjs').ExpectedProcess> | undefined} */ (tx.payload.expectedProcess)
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
  /** @type {TopicEvent[]} */
  const events = []
  /** @type {(readonly SentCommands[] | undefined)[]} */
  const sent = []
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

/** @param {TreeState} state @param {ProcTx} tx @param {ProcContext} ctx @param {unknown} pid @param {unknown} data @param {StepExpectation | undefined} expect @param {DeliveryGuards} guards */
function checkedDelivery(state, tx, ctx, pid, data, expect, guards) {
  const before = procOf(state, pid)
  if (!before || before.status !== 'waiting' || before.waitReason !== 'stdin' ||
      before.httpRequest || before.frame?.request || typeof data !== 'string' || !data ||
      !expect || !['stdin', 'exited'].includes(expect.status)) return refuse('prompt_changed')
  const result = reduceProc(state, { ...tx, payload: { action: 'deliver', pid, data, kind: 'stdin', step: true, ...guards } }, ctx)
  if (!result.ok) return result
  const after = procOf(result.state, pid)
  if (!after || after.incarnation !== before.incarnation || after.httpRequest || after.frame?.request ||
      result.applies?.some(({ topic }) => topic !== (state.drive ?? 'vfs')) || (expect.status === 'exited' ? after.status !== 'exited' || after.exitCode !== 0
        : after.status !== 'waiting' || after.waitReason !== 'stdin')) return refuse('prompt_changed')
  const writes = result.applies?.[0]?.commands ?? []
  if (expect.write === undefined ? writes.length !== 0 :
    typeof expect.write !== 'string' || writes.length !== 1 || writes[0].command !== 'writeFile' ||
    writes[0].arguments.path !== expect.write) return refuse('prompt_changed')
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

/** @template {Partial<ProcRecord> | null} P @param {P} proc @returns {P} */
function slimProcHistory(proc) {
  if (!proc || typeof proc !== 'object' || !Array.isArray(proc.stepHistory) || proc.stepHistory.length === 0) return proc
  return {
    ...proc,
    stepHistory: proc.stepHistory.map(item => (item && typeof item === 'object'
      ? {
        step: item.step,
        ...(item.stepId !== undefined ? { stepId: item.stepId } : {}),
        ...(item.checkpointRoot !== undefined ? { checkpointRoot: item.checkpointRoot } : {}),
        ...(item.ramRoot !== undefined ? { ramRoot: item.ramRoot } : {}),
        ...(item.timeMs !== undefined ? { timeMs: item.timeMs } : {}),
      }
      : item)),
  }
}

/** @typedef {Record<string, unknown> & { query?: string, kind?: string, history?: string, pid?: string, arguments?: { history?: string } }} TreeQuery */

/** @param {readonly (readonly SentCommands[] | undefined)[]} parts @returns {{ applies?: SentCommands[] }} what several commands in a row sent, topic by topic */
function sentBy(parts) {
  /** @type {Map<string, import('./shapes.mjs').StagedCommand[]>} */
  const topics = new Map()
  for (const { topic, commands } of parts.flatMap(part => part ?? [])) topics.set(topic, [...(topics.get(topic) ?? []), ...commands])
  return topics.size > 0 ? { applies: [...topics].map(([topic, commands]) => ({ topic, commands })) } : {}
}

/**
 * Run what an OS's `exec` sent right before, in the same write. The tree only holds that `spawn` until
 * here: what the program writes at its start goes to other topics, and a topic that is being sent
 * commands can send none on.
 * @param {TreeState} state @param {ProcTx} tx @param {ProcContext} ctx @returns {ProcOutcome}
 */
function start(state, tx, ctx) {
  const pid = tx.payload.pid
  const launch = typeof pid === 'string' ? own(state?.launches, pid) : null
  if (launch === null) return refuse('nothing_to_start')
  const { launches, ...tree } = state
  const { [/** @type {string} */ (pid)]: _, ...others } = /** @type {Record<string, Launch>} */ (launches)
  const next = Object.keys(others).length > 0 ? { ...tree, launches: others } : tree
  return protectLaunch(applyJob(next, tx, ctx, launch.source, launch.spawn), launch.spawn, tx.payload.protectFile, ctx)
}

/** What other topics sent this tree. @param {TreeState} state @param {ProcTx} tx @param {ProcContext} ctx @returns {ProcOutcome} */
function applyFrom(state, tx, ctx) {
  const source = /** @type {{ topic: string }} */ (tx.from).topic
  return applySent(state, tx, (next, command, input) => {
    // An OS topic's exec: its reducer chose the job build, account environment and budget, and checked that a `start` follows.
    if (command === 'spawn' && source.startsWith('os/') &&
        (fieldsMatch(input, SPAWN_FIELDS) || fieldsMatch(input, SPAWN_WITH_CAPABILITIES))) {
      const spawn = /** @type {JobSpawn} */ (/** @type {unknown} */ (input)) // the OS reducer wrote these fields
      if (own(next?.launches, spawn.pid) !== null) return refuse('pid_exists')
      return { ok: true, state: { ...next, launches: { ...next?.launches, [spawn.pid]: { source, spawn } } }, events: [] }
    }
    if (command === 'deliver' && fieldsMatch(input, ['pid', 'data']) && typeof input.data === 'string') {
      return reduceProc(next, { ...tx, payload: { ...input, action: 'deliver', kind: 'message' } }, ctx)
    }
    if (command === 'signal' && fieldsMatch(input, ['pid', 'signal']) && signalNames.has(/** @type {string} */ (input.signal))) {
      return reduceProc(next, { ...tx, payload: { ...input, action: 'signal' } }, ctx)
    }
    return { ok: false, code: 'proc:invalid_staged_write' }
  })
}

/** @param {TreeState} state @param {ProcTx} tx @param {ProcContext} ctx @returns {ProcOutcome} */
function act(state, tx, ctx) {
  if (tx.payload.action === 'interact') return interact(state, tx, ctx)
  if (tx.payload.action === 'watch') return watch(state, tx, ctx)
  if (tx.payload.action === 'claimVirtualHttp' || tx.payload.action === 'completeVirtualHttp') return virtualHttpAction(state, tx, ctx)
  if (tx.payload.action === 'start') return start(state, tx, ctx)
  return tx.payload.action === 'applyFrom' ? applyFrom(state, tx, ctx) : reduceProc(state, tx, ctx)
}

/** The processes that ran in this part, which wrote files, name the step (`savedStep`). @param {TreeState | null} before @param {TreeState} state @returns {TreeState} */
function noteSaved(before, state) {
  const procs = { ...state.procs }
  for (const [pid, proc] of Object.entries(procs)) {
    if (proc.step !== own(before?.procs, pid)?.step) procs[pid] = { ...proc, savedStep: proc.step }
  }
  return { ...state, procs }
}

export default componentProgram({
  ...component,
  /** @param {TreeState} state @param {ProcTx} tx @param {ProcContext} ctx @returns {ProcOutcome} */
  reduce(state, tx, ctx) {
    // Whatever runs a process (its start, a step, input, a signal, a resize) can make it write files.
    // They go to the drive right after this part, as its author (`applies`, Chronolog
    // docs/PARALLEL_FOLDS.md). A drive that refuses one refuses the operation, so no program goes on as
    // if its file were there.
    const result = act(state, tx, ctx)
    if (!result.ok || !result.applies?.some(({ topic }) => topic === (result.state.drive ?? 'vfs'))) return result
    return { ...result, state: noteSaved(state, result.state) }
  },
  /** @param {TreeState | null} state @param {TreeQuery | null} query @param {ProcContext} ctx */
  query(state, query, ctx) {
    if (query?.query === 'watchCursor') return own(state?.watchCursors, watchKey(query))
    if (query?.query === 'virtualHttp') return own(state?.virtualHttp, query.pid)
    const result = procTreeComponent.query(state, query, ctx)
    if (query?.query === 'describe') return { .../** @type {object} */ (result), templatePrograms, supportsInteraction: true, supportsSlimHistory: true }
    const historyMode = query?.history ?? query?.arguments?.history
    if (historyMode === 'refs' && result && typeof result === 'object') {
      const kind = query?.query ?? query?.kind ?? 'list'
      if (kind === 'get') return slimProcHistory(/** @type {ProcRecord} */ (result))
      const list = /** @type {Partial<TreeState>} */ (result)
      if (kind === 'list' && list.procs && typeof list.procs === 'object') {
        /** @type {TreeState['procs']} */
        const procs = {}
        for (const [pid, proc] of Object.entries(list.procs)) procs[pid] = slimProcHistory(proc)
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
      { name: 'start', description: 'Run the program that an OS exec earlier in this write chose',
        input: { type: 'object', properties: { pid: { type: 'string' }, useTemplate: { type: 'boolean' }, protectFile: { type: 'string' } }, required: ['pid'], additionalProperties: false } },
      { name: 'applyFrom', description: 'What other topics sent with this write: deliveries, signals and an OS exec\'s program (only the fold)', input: anyObj }],
    queries: [...desc.queries,
      { name: 'watchCursor', description: 'Read one retained service watch cursor', input: anyObj },
      { name: 'virtualHttp', description: 'Read a process virtual HTTP claim or receipt digest', input: anyObj }] }
  },
})

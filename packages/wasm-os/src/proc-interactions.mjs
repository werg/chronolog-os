// SPDX-License-Identifier: MIT
// Browser-safe OS process interaction protocol: guards, checked multi-step interactions,
// process submission preparation, terminal foreground job updates, and room permission rules.
// Presentation, window managers, and browser retry journals stay in the host application.
import { operation } from './operation.mjs'
import { shouldUseTemplate } from './proc-templates.mjs'

/** @import { CommandUpdate, ExpectedProcess, LogTopicUpdate, ProcPermissions, ProcRecord, ProcStep, ProcTreeState, ProcView, SentCommands, StagedCommand, Tty, VfsEntry } from './shapes.mjs' */
/** @import { StepExpectation } from './proc-tree-topic.mjs' */
/** @typedef {Pick<ProcRecord, 'incarnation' | 'step' | 'checkpointRoot' | 'stateRoot' | 'lastInput'>} BasisFields */
/** @typedef {{ [K in keyof BasisFields]-?: NonNullable<BasisFields[K]> | null }} ProcBasis the process state an input was made for */
/** @typedef {{ data: string, expect: StepExpectation }} InteractionStep an answer, and what the program must do with it */
/** @typedef {{ opKind: 'stdin', data: string } | { opKind: 'interaction', steps: InteractionStep[], data?: undefined }} TerminalOp what a terminal queues for a process */
/** @typedef {Pick<VfsEntry, 'version'> & Partial<VfsEntry>} GuardedEntry */
/** @typedef {Record<string, GuardedEntry | null | undefined>} DriveReads what the drive has at a path; null or absent: nothing */
/** @typedef {{ version: number, opId?: string, pageRoot?: string }} FileGuard */
/** @typedef {{ outcomes?: readonly { outcome?: string, reason?: string | null, applies?: readonly SentCommands[] }[], states?: Readonly<Record<string, unknown>>, operationId?: string, authorTimeMs?: number }} Simulated */
/**
 * A process write ready to sign.
 * @typedef {object} ProcessSubmission
 * @property {readonly CommandUpdate[]} updates
 * @property {string} [operationId]
 * @property {never[]} expects
 * @property {{ operationId: string, authorTimeMs: number }} [from] the trial it follows (`trial.mjs`): what that ran does not run again
 */
/** @typedef {(submission: ProcessSubmission & { selectProcess?: { topic: string, pid: string } }) => Promise<Simulated>} SimulateProcess */

/** @param {Partial<BasisFields> | null | undefined} proc @returns {ProcBasis} */
export const procBasis = proc => ({
  incarnation: proc?.incarnation ?? null,
  step: proc?.step ?? null,
  checkpointRoot: proc?.checkpointRoot ?? null,
  stateRoot: proc?.stateRoot ?? null,
  lastInput: proc?.lastInput ?? null,
})

// Only a draft anchored to the displayed process needs this condition.
// Ordinary stream input stays appendable across other process activity.
export const expectedProcess = (/** @type {Partial<ExpectedProcess>} */ { stateRoot, incarnation }) => ({ stateRoot, incarnation })

/** @param {ProcBasis} left @param {ProcBasis} right */
export function sameProcBasis(left, right) {
  for (const key in left) {
    if (Object.hasOwn(left, key) && left[/** @type {keyof ProcBasis} */ (key)] !== right[/** @type {keyof ProcBasis} */ (key)]) return false
  }
  return true
}
const success = (/** @type {{ outcome?: string } | null | undefined} */ result) => result?.outcome === 'accepted'

/** @param {string} reason @returns {Error & { outcome: 'rejected' }} */
export function processRefusal(reason) {
  return Object.assign(new Error(reason), { outcome: /** @type {const} */ ('rejected') })
}

/** @param {unknown} error */
export function processNotSent(error) {
  return Object.assign(new Error(/** @type {Error | null} */ (error)?.message ?? 'Process input was not sent.', { cause: error }), { unsent: true })
}

/** @param {unknown} path @returns {path is string} */
export function isCanonicalVfsPath(path) {
  if (typeof path !== 'string' || path.length < 2 || path.charCodeAt(0) !== 47) return false
  let segStart = 1
  for (let i = 1; i <= path.length; i += 1) {
    const code = i < path.length ? path.charCodeAt(i) : 47
    if (code === 0 || code === 92) return false
    if (code === 47) {
      const segLen = i - segStart
      if (segLen === 0 || segLen > 255) return false
      if (segLen === 1 && path.charCodeAt(segStart) === 46) return false
      if (segLen === 2 && path.charCodeAt(segStart) === 46 && path.charCodeAt(segStart + 1) === 46) return false
      segStart = i + 1
    }
  }
  return true
}

const GUARDED_VFS_COMMANDS = new Set(['writeFile', 'writeRange', 'truncate', 'append', 'mkdir', 'symlink', 'chmod', 'delete'])

/** @param {GuardedEntry | null | undefined} entry @returns {FileGuard | null} */
export function fileGuard(entry) {
  if (entry == null) return null
  const { version, opId, pageRoot } = entry
  if (!Number.isSafeInteger(version) || version < 1) throw processRefusal('vfs:stale_read')
  return { version, ...(opId != null && { opId }), ...(pageRoot != null && { pageRoot }) }
}

/** @param {FileGuard | null} left @param {FileGuard | null} right */
function sameFileGuard(left, right) {
  if (left === right) return true
  if (left === null || right === null) return false
  return left.version === right.version && left.opId === right.opId && left.pageRoot === right.pageRoot
}

// The drive takes the process's actual writes right after the step, and ignores their own basedOnReads.
// Guard those paths (including missing files) in the same operation, before the step.
/** @param {readonly StagedCommand[]} commands @param {DriveReads | null | undefined} expected @param {DriveReads | null | undefined} reads @returns {CommandUpdate} */
export function guardSave(commands, expected, reads) {
  if (!expected || !reads) throw processRefusal('vfs:stale_read')
  /** @type {Record<string, FileGuard | null>} */
  const basedOnReads = {}
  for (const staged of commands) {
    const { command } = staged, args = staged.arguments
    const paths = /** @type {string[]} */ (command === 'move' ? [args.from, args.to] : command === 'utimes' ? Object.keys(/** @type {object} */ (args.times ?? {})) : GUARDED_VFS_COMMANDS.has(command) ? [args.path] : []) // each checked below
    if (!paths.length) throw processRefusal('vfs:unsupported_draft_write')
    for (let path of paths) {
      if (!isCanonicalVfsPath(path) || ((command === 'delete' || command === 'move') && expected[path]?.kind === 'dir')) {
        throw processRefusal('vfs:unsupported_draft_write')
      }
      for (; path; path = path.slice(0, path.lastIndexOf('/'))) {
        if (Object.hasOwn(basedOnReads, path)) break
        const entry = expected[path]
        const guard = fileGuard(entry)
        if (entry?.kind !== reads[path]?.kind || !sameFileGuard(guard, fileGuard(reads[path]))) {
          throw processRefusal('vfs:stale_read')
        }
        basedOnReads[path] = guard
      }
    }
  }
  return { topic: 'vfs', command: 'assertReads', input: { command: 'assertReads', arguments: { basedOnReads } } }
}

/** @param {readonly CommandUpdate[]} updates @param {{ pid: string, proc: ProcView, topic: string }} process @returns {CommandUpdate[]} */
export function guardProcessInput(updates, { pid, proc, topic }) {
  const first = updates.findIndex(u => u.command === 'deliver' || u.command === 'interact')
  return updates.map((u, i) => {
    const args = u.input.arguments
    if (u.topic !== topic || args.pid !== pid || args.kind === 'http') throw processRefusal('proc:prompt_changed')
    if (i !== first && i !== 0) return u
    const guarded = { ...args }
    if (i === first) guarded.inputAfter = proc.lastInput ?? null
    if (i === 0) guarded.expectedProcess = expectedProcess(proc)
    return { ...u, input: { ...u.input, arguments: guarded } }
  })
}

// A checked interaction declares each input boundary and the only permitted
// final write. The process reducer verifies these predicates while it executes
// the signed fact. No simulation or process-tree round trip between answers.
/** @param {string} pid @param {readonly TerminalOp[]} ops @param {string} [topic] @returns {CommandUpdate[]} */
export function interactionUpdates(pid, ops, topic = 'procs') {
  const end = ops.at(-1)
  if (end?.opKind !== 'interaction' || !Array.isArray(end.steps) || !end.steps.length ||
      ops.slice(0, -1).some(op => op.opKind !== 'stdin')) throw processRefusal('proc:prompt_changed')
  /** @type {{ data?: string, expect?: StepExpectation }[]} */
  const steps = [...ops.slice(0, -1).map(({ data }) => ({ data, expect: { status: /** @type {const} */ ('stdin') } })), ...end.steps]
  if (steps.length > 16) throw processRefusal('proc:prompt_changed')
  steps.forEach(({ data, expect }, i) => {
    if (typeof data !== 'string' || !data || !expect ||
        (i < steps.length - 1 && (expect.status !== 'stdin' || expect.write !== undefined))) {
      throw processRefusal('proc:prompt_changed')
    }
  })
  return [{ topic, command: 'interact', input: { command: 'interact', arguments: { pid, steps } } }]
}

/** @param {string} pid @param {ProcView | null | undefined} proc @param {readonly CommandUpdate[]} updates @param {string} [topic] @returns {CommandUpdate[]} */
export function checkedInteraction(pid, proc, updates, topic = 'procs') {
  if (!proc?.stateRoot || !proc.incarnation || proc.status !== 'waiting' || proc.waitReason !== 'stdin' ||
      updates.length !== 1 || updates.some(u => u.command !== 'interact' || u.topic !== topic || u.input.arguments.pid !== pid)) {
    throw processRefusal('proc:prompt_changed')
  }
  const guarded = guardProcessInput(updates, { pid, proc, topic })
  const { steps } = updates[0].input.arguments
  if (!Array.isArray(steps) || !steps.at(-1)?.expect) throw processRefusal('proc:prompt_changed')
  const { write } = steps.at(-1).expect
  if (write !== undefined) {
    if (!isCanonicalVfsPath(write) || proc.fileGuard?.path !== write) throw processRefusal('proc:file_changed')
  }
  return guarded
}

/** @param {Simulated} result @param {number} count */
function assertPreview(result, count) {
  if (!result?.outcomes || result.outcomes.length !== count) throw new Error('Process simulation did not return an exact result.')
  const rejected = result.outcomes.find(item => !success(item))
  if (rejected) throw processRefusal(rejected.reason ?? 'proc:preview_refused')
}

// All terminal front ends (browser or CLI) prepare the same signed input.
// Presentation and persistence are client concerns. Only the reducer decides whether it lands.
/**
 * @typedef {object} PrepareProcessSubmissionOptions
 * @property {string} pid
 * @property {string} [topic]
 * @property {ProcView} proc
 * @property {readonly CommandUpdate[]} updates
 * @property {string} [operationId]
 * @property {SimulateProcess | null} [simulate]
 * @property {boolean} [effectFree] refuse an input that would write or call out
 * @property {boolean} [selectProcess] ask the simulation for this process alone
 * @property {boolean} [guardInput]
 * @property {boolean} [conditional] refuse it when the process or a file it writes has moved
 * @property {DriveReads} [expectedReads]
 * @property {DriveReads} [reads]
 */
/** @typedef {{ submission: ProcessSubmission, preview: ProcRecord | null, displayable?: boolean }} PreparedSubmission `displayable`: the preview waits on nothing outside it */
/**
 * @param {PrepareProcessSubmissionOptions} options
 * @returns {Promise<PreparedSubmission>}
 */
export async function prepareProcessSubmission({
  pid, topic = 'procs', proc, updates, operationId,
  simulate, effectFree = false, selectProcess = false, guardInput = false,
  conditional = false, expectedReads, reads,
}) {
  /** @type {ProcessSubmission} */
  const submission = { updates, operationId, expects: [] }
  if (updates[0]?.command === 'interact') {
    submission.updates = checkedInteraction(pid, proc, updates, topic)
    return { submission, preview: null }
  }
  // Plain input appends in log order (TerminalInput.tla, AppendsLand). A
  // speculative answer belongs after this PID's last input. Later deliveries
  // in the same atomic operation follow the first, not the original position.
  if (conditional || guardInput) {
    if (!simulate) throw processRefusal('proc:prompt_changed')
    submission.updates = guardProcessInput(updates, { pid, proc, topic })
  }
  if (effectFree && (!simulate || proc.httpRequest || proc.frame?.request)) throw processRefusal('proc:effect_boundary')
  const stateIn = (/** @type {Simulated} */ result) => /** @type {ProcTreeState | undefined} */ (result.states?.[topic])
  // What the trial would write to other topics
  const sentIn = (/** @type {Simulated} */ result) => (result.outcomes ?? []).flatMap(outcome => outcome.applies ?? [])
  let next = null
  let displayable = false
  if (simulate) {
    // Limit replies from the sandbox worker. This option and the display
    // frame are transient, outside the signed submission and retry journal.
    const run = () => simulate(selectProcess ? { ...submission, selectProcess: { topic, pid } } : submission)
    let preview = await run()
    assertPreview(preview, updates.length)
    if (effectFree) {
      const state = stateIn(preview)
      const candidate = state?.procs?.[pid]
      if (!candidate?.checkpointRoot || candidate.incarnation !== proc.incarnation || candidate.httpRequest || candidate.frame?.request ||
          sentIn(preview).length > 0) throw processRefusal('proc:effect_boundary')
    }
    const drive = stateIn(preview)?.drive ?? 'vfs'
    const saved = (/** @type {Simulated} */ result) => sentIn(result).filter(sent => sent.topic === drive).flatMap(sent => sent.commands)
    const commands = saved(preview)
    // A save that lands only on the files the person saw: they are checked before the program writes
    if (conditional && commands.length) {
      submission.updates = [guardSave(commands, expectedReads, reads), ...submission.updates]
      preview = await run()
      assertPreview(preview, submission.updates.length)
      if (JSON.stringify(commands) !== JSON.stringify(saved(preview))) {
        throw processRefusal('vfs:stale_read')
      }
    }
    // A trial of this request; one on a branch has no id, and says nothing of the log
    const { operationId: tried, authorTimeMs } = preview
    if (operationId !== undefined && tried === operationId && authorTimeMs !== undefined) submission.from = { operationId, authorTimeMs }
    const state = stateIn(preview)
    next = state?.procs?.[pid] ?? null
    displayable = sentIn(preview).length === 0 && !next?.httpRequest && !next?.frame?.request
  }
  return { submission, preview: next, displayable }
}

/** @typedef {{ pid: string, ordered: boolean, projection: ProcBasis | null, submission: ProcessSubmission }} ProcIntent */
/** @typedef {Omit<import('./operation.mjs').Operation, 'intent'> & { intent: ProcIntent }} ProcOperation */
/**
 * @typedef {object} PlanProcOperationOptions
 * @property {string} id
 * @property {string} scope
 * @property {string} pid
 * @property {string} [topic]
 * @property {ProcBasis | null} [expected] what the process was when the input was typed
 * @property {readonly CommandUpdate[]} updates
 * @property {boolean} [ordered] land only on `expected`
 * @property {() => Promise<{ proc: ProcView | null | undefined, reads?: DriveReads }>} read
 * @property {SimulateProcess | null} [simulate]
 * @property {readonly string[]} [dependsOn]
 * @property {boolean} [effectFree]
 * @property {boolean} [includePreview]
 * @property {boolean} [conditional]
 * @property {DriveReads} [expectedReads]
 */
/**
 * @overload
 * @param {PlanProcOperationOptions & { includePreview: true }} options
 * @returns {Promise<{ task: ProcOperation, preview: ProcRecord | null }>}
 */
/**
 * @overload
 * @param {PlanProcOperationOptions & { includePreview?: false }} options
 * @returns {Promise<ProcOperation>}
 */
/**
 * @param {PlanProcOperationOptions} options
 * @returns {Promise<ProcOperation | { task: ProcOperation, preview: ProcRecord | null }>}
 */
export async function planProcOperation({
  id, scope, pid, topic = 'procs', expected, updates,
  ordered, read, simulate, dependsOn = [], effectFree = false, includePreview = false,
  conditional = false, expectedReads,
}) {
  const { proc, reads } = await read()
  const basis = procBasis(proc)
  ordered = ordered || updates[0]?.command === 'interact'
  if (!proc || ((ordered || conditional) && (!expected || !sameProcBasis(basis, expected)))) {
    throw processRefusal('proc:prompt_changed')
  }
  const { submission, preview: next } = await prepareProcessSubmission({
    pid, topic, proc, updates, operationId: id, simulate, effectFree,
    selectProcess: includePreview, conditional, expectedReads, reads,
  })
  const projection = next ? procBasis(next) : null
  const task = /** @type {ProcOperation} */ (operation({
    id, scope, basis, dependsOn,
    writes: [...new Set(submission.updates.map(update => update.topic))],
    intent: { pid, ordered, projection, submission },
  }))
  return includePreview ? { task, preview: next } : task
}

/** @param {{ id: string, intent: { pid?: string, submission?: Partial<ProcessSubmission> } }} task as read back from storage @param {string} processTopic */
export function validProcSubmission(task, processTopic) {
  const { pid, submission } = task.intent
  if (submission?.operationId !== task.id ||
      (submission.from !== undefined && (submission.from.operationId !== task.id || !Number.isSafeInteger(submission.from.authorTimeMs))) ||
      !Array.isArray(submission.updates) || submission.updates.length === 0 ||
      !Array.isArray(submission.expects)) return false
  /** @type {readonly CommandUpdate[]} */
  const updates = submission.updates
  return submission.expects.length === 0 &&
    updates.every(({ topic, command, input }, index) => {
      if (input?.command !== command) return false
      if (topic === 'vfs') {
        const basedOnReads = /** @type {Record<string, unknown> | undefined} */ (input.arguments?.basedOnReads)
        if (command !== 'assertReads' || index !== 0 || updates.length < 2 || !basedOnReads) return false
        let count = 0
        for (const path in basedOnReads) {
          if (!Object.hasOwn(basedOnReads, path)) continue
          count += 1
          if (!isCanonicalVfsPath(path)) return false
          for (let parent = path.slice(0, path.lastIndexOf('/')); parent; parent = parent.slice(0, parent.lastIndexOf('/'))) {
            if (!Object.hasOwn(basedOnReads, parent)) return false
          }
        }
        return count > 0
      }
      return topic === processTopic && input.arguments?.pid === pid && ['deliver', 'resize', 'signal', 'interact'].includes(command)
    })
}

// Process permissions apply after the log admits a command. Its "writers"
// rule excludes guests even on a public writable topic. When guests may write
// processes, the admitted audience of a shared window may type into it and fork
// it (a fork is a new process of the forker's own). Ending a process is for its
// owner or an administrator, so guests can end what they started but nothing else.
/** @typedef {{ who?: string, topics?: readonly string[] | null }} GuestPolicy who may write a log without joining it, and to which topics (null: all) */
/** @param {GuestPolicy | null | undefined} guests @param {ProcPermissions} [rules] @returns {ProcPermissions} */
export function roomProcessPermissions(guests, rules = {
  compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers',
}) {
  const permissions = { ...rules }
  if (guests?.who !== undefined && ['anyone', 'signed-in'].includes(guests.who) &&
      (guests.topics === null || (Array.isArray(guests.topics) && guests.topics.includes('procs')))) {
    for (const action of /** @type {const} */ (['compute', 'deliver', 'fork'])) {
      if (permissions[action] === 'writers') permissions[action] = 'anyone'
    }
    if (permissions.signal === 'writers') permissions.signal = 'owner'
  }
  return permissions
}

// Write-protected template permissions derived from the same room policy as interactive
// processes: whoever may launch a process in the room may O(1) fork and finish booting the
// shared template, while writers and guests can never deliver stdin or signals into it.
/** @param {GuestPolicy | null | undefined} guests @param {ProcPermissions} [rules] @returns {ProcPermissions} */
export function roomTemplatePermissions(guests, rules = {
  compute: 'writers', deliver: 'admins', signal: 'admins', fork: 'writers',
}) {
  const permissions = roomProcessPermissions(guests, rules)
  return { ...permissions, deliver: 'admins', signal: 'admins' }
}

// The OS validates template eligibility against the actual executable,
// environment and drive. Launch needs no extra describe request.
/** The arguments of the `start` that follows an `exec` of `argv`. @param {readonly string[]} argv @param {string} pid @param {string} [cwd] @returns {{ pid: string, protectFile?: string, useTemplate?: boolean }} */
export function terminalJobStart(argv, pid, cwd) {
  if (argv.length === 2 && ['nano', 'rnano'].includes(argv[0].split('/').pop() ?? '') &&
      typeof cwd === 'string' && !/^[-+]/u.test(argv[1]) && /^[\w./-]+$/u.test(argv[1])) {
    const parts = []
    for (const part of (argv[1].startsWith('/') ? argv[1] : `${cwd}/${argv[1]}`).split('/')) {
      if (part === '..') parts.pop()
      else if (part && part !== '.') parts.push(part)
    }
    const path = '/' + parts.slice(1).join('/')
    if (parts[0] === 'mnt' && isCanonicalVfsPath(path) && parts.length <= 33 && path.length <= 1024) {
      return { pid, protectFile: path }
    }
  }
  if (argv.length === 1 && shouldUseTemplate(argv[0])) {
    return { pid, useTemplate: true }
  }
  return { pid }
}

/** Whether `tty` is in POSIX canonical cooked line-mode (echo on, raw off). @param {Partial<Tty> | null | undefined} tty */
export function isCookedLineTty(tty) {
  return Boolean(tty?.echo === true && !tty.raw)
}

/** Whether `tty` is in POSIX raw full-screen TUI mode. @param {Partial<Tty> | null | undefined} tty */
export function isRawTuiTty(tty) {
  return Boolean(tty?.raw === true)
}

/**
 * Whether a terminal process should rebase pending line-mode input cleanly across concurrent
 * peer lines/resizes (true for any POSIX cooked line-mode TTY unless staged editor mode is active).
 * @param {Pick<ProcView, 'tty'> | null | undefined} proc
 * @param {{ stagedEditor?: boolean }} [options]
 */
export function shouldRebaseLineInput(proc, { stagedEditor = false } = {}) {
  if (stagedEditor) return false
  if (proc?.tty && typeof proc.tty === 'object') return !proc.tty.raw
  return true
}

/**
 * Whether a viewer should commit a shared `resize` step to the process topic.
 * Shared cooked line-mode REPLs wrap locally in each viewer's xterm, so committing per-viewer
 * resizes creates noisy conflicts without changing output; raw TUIs and local windows do resize.
 * @param {Pick<ProcView, 'tty'> | null | undefined} proc
 * @param {{ isLocal?: boolean }} [options]
 */
export function shouldCommitSharedResize(proc, { isLocal = false } = {}) {
  if (isLocal) return true
  return !isCookedLineTty(proc?.tty)
}

/**
 * Generalized POSIX TTY scheduling hints for terminal input (browser or CLI):
 * - Staged full-screen editors (`stagedEditor: true`) hold drafts until a save/discard prompt.
 * - Canonical cooked line-mode TTYs defer Wasm preview while locally echoing printable text.
 * - Any line submission (`\r`/`\n`) acts as a barrier AND enables automatic VFS flush so ANY
 *   POSIX program writing to `/mnt/shared` saves them with the same write.
 * @param {{ data?: string, tty?: Partial<Tty> | null, prompt?: string, stagedEditor?: boolean }} [input]
 * @returns {{ barrier: boolean, flushVfs: boolean, deferPreview?: boolean }}
 */
export function posixTerminalInputPolicy({ data = '', tty = null, prompt = '', stagedEditor = false } = {}) {
  if (stagedEditor) {
    const save = ['\r', '\n', '\r\n'].includes(data) && /^(?:File Name to Write|Write to File):[^\r\n]*$/u.test(prompt)
    const discard = (data === 'n' || data === 'N') && /^Save modified buffer\?[ \t]*$/u.test(prompt)
    return { barrier: save || discard, flushVfs: save }
  }
  if (isCookedLineTty(tty) && tty?.blockingStdin !== false && /^[\x20-\x7f]+$/u.test(data)) {
    return { barrier: false, flushVfs: false, deferPreview: true }
  }
  const submit = /[\r\n]/u.test(data)
  const interrupt = ['\x03', '\x04', '\x11', '\x1c'].includes(data)
  return { barrier: submit || interrupt, flushVfs: submit }
}

/** True when a local preview reached terminal process exit/kill and should flush staged edits. @param {{ status?: string } | null | undefined} proc */
export function terminalPreviewBarrier(proc) {
  return proc?.status === 'exited' || proc?.status === 'killed'
}

/**
 * @typedef {object} TerminalJobUpdatesOptions
 * @property {string} topic the OS's
 * @property {string} [procTopic]
 * @property {string} pid
 * @property {readonly string[]} argv
 * @property {string} [cwd]
 * @property {Partial<Tty> | null} [tty]
 * @property {Partial<ProcPermissions> | null} [permissions]
 * @property {readonly LogTopicUpdate[]} [extraUpdates]
 */
/**
 * Build the OS updates (`os/<name> exec` + `<procTopic> start`) to spawn a foreground job.
 * Callers with a window manager or other co-committed topics may pass `extraUpdates`.
 * @param {TerminalJobUpdatesOptions} options
 * @returns {LogTopicUpdate[]}
 */
export function terminalJobUpdates({ topic, procTopic = 'procs', pid, argv, cwd, tty, permissions, extraUpdates = [] }) {
  /** @type {{ command: { argv: readonly string[], cwd?: string }, pid: string, tty?: Partial<Tty> | null, permissions?: Partial<ProcPermissions> }} */
  const input = { command: { argv, cwd }, pid, tty }
  if (permissions) input.permissions = permissions
  /** @type {LogTopicUpdate[]} */
  const updates = [
    { topic, command: 'exec', input },
    { topic: procTopic, command: 'start', input: { command: 'start', arguments: terminalJobStart(argv, pid, cwd) } },
  ]
  if (Array.isArray(extraUpdates) && extraUpdates.length > 0) updates.push(...extraUpdates)
  return updates
}

/** True when a `stepHistory` entry already carries renderable historical output (`stdout` or `frame`). @param {Partial<ProcStep> | null | undefined} entry */
export function stepHasContent(entry) {
  if (!entry || typeof entry !== 'object') return false
  return Object.hasOwn(entry, 'stdout') || Object.hasOwn(entry, 'frame')
}

/**
 * Strip bulky historical `stdout`/`frame` payloads from `stepHistory` while keeping all
 * rebase, timeline, and scrubber refs (`step`, `stepId`, `checkpointRoot`, `ramRoot`, `timeMs`).
 * @template {readonly ProcStep[] | null | undefined} H
 * @param {H} history
 * @returns {H | ProcStep[]}
 */
export function slimStepHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return history
  /** @type {ProcStep[] | null} */
  let out = null
  for (let i = 0; i < history.length; i += 1) {
    const item = history[i]
    if (!item || typeof item !== 'object') continue
    if (Object.hasOwn(item, 'stdout') || Object.hasOwn(item, 'frame')) {
      out ??= history.slice()
      /** @type {ProcStep} */
      const next = { step: item.step }
      if (item.stepId !== undefined) next.stepId = item.stepId
      if (item.checkpointRoot !== undefined) next.checkpointRoot = item.checkpointRoot
      if (item.ramRoot !== undefined) next.ramRoot = item.ramRoot
      if (item.timeMs !== undefined) next.timeMs = item.timeMs
      out[i] = next
    }
  }
  return out ?? history
}

/** Project one process record to slim `stepHistory` refs while keeping its live `stdout`/`frame` intact. @template {ProcView | null | undefined} P @param {P} proc @returns {P} */
export function slimProcessRecord(proc) {
  if (!proc || typeof proc !== 'object' || !Array.isArray(proc.stepHistory) || proc.stepHistory.length === 0) {
    return proc
  }
  const slimmed = slimStepHistory(proc.stepHistory)
  return slimmed === proc.stepHistory ? proc : { ...proc, stepHistory: slimmed }
}

/** Project every process in a `proc-tree` map to slim `stepHistory` refs. @template {ProcView} P @param {Record<string, P> | null | undefined} procs @returns {Record<string, P>} */
export function slimProcessTree(procs) {
  if (!procs || typeof procs !== 'object') return {}
  /** @type {Record<string, P> | null} */
  let out = null
  for (const pid in procs) {
    if (!Object.hasOwn(procs, pid)) continue
    const proc = procs[pid]
    const slim = slimProcessRecord(proc)
    if (slim !== proc) {
      out ??= { ...procs }
      out[pid] = slim
    }
  }
  return out ?? procs
}

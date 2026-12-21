// SPDX-License-Identifier: MIT
// Browser-safe OS process interaction protocol: guards, checked multi-step interactions,
// process submission preparation, terminal foreground job updates, and room permission rules.
// Presentation, window managers, and browser retry journals stay in the host application.
import { operation } from './operation.mjs'
import { shouldUseTemplate } from './proc-templates.mjs'

export const procBasis = proc => ({
  incarnation: proc?.incarnation ?? null,
  step: proc?.step ?? null,
  checkpointRoot: proc?.checkpointRoot ?? null,
  stateRoot: proc?.stateRoot ?? null,
  lastInput: proc?.lastInput ?? null,
})

// Only a draft anchored to the displayed process needs this condition.
// Ordinary stream input stays appendable across other process activity.
export const expectedProcess = (/** @type {{ stateRoot?: any, incarnation?: any }} */ { stateRoot, incarnation }) => ({ stateRoot, incarnation })

export const sameProcBasis = (left, right) => Object.keys(left).every(key => left[key] === right[key])
const success = result => result?.outcome === 'accepted'

export function processRefusal(reason) {
  return Object.assign(new Error(reason), { outcome: 'rejected' })
}

export function processNotSent(error) {
  return Object.assign(new Error(error?.message ?? 'Process input was not sent.', { cause: error }), { unsent: true })
}

export function isCanonicalVfsPath(path) {
  return typeof path === 'string' && path.startsWith('/') && !/[\\\0]/u.test(path) &&
    path.slice(1).split('/').every(part => part && part !== '.' && part !== '..' && part.length <= 255)
}

const GUARDED_VFS_COMMANDS = new Set(['writeFile', 'writeRange', 'truncate', 'append', 'mkdir', 'symlink', 'chmod', 'delete'])

export function fileGuard(entry) {
  if (entry == null) return null
  const { version, opId, pageRoot } = entry
  if (!Number.isSafeInteger(version) || version < 1) throw processRefusal('vfs:stale_read')
  return { version, ...(opId != null && { opId }), ...(pageRoot != null && { pageRoot }) }
}

// applyFrom consumes the process's actual writes and ignores its own basedOnReads.
// Guard those paths (including missing files) in the same atomic operation.
export function guardSave(commands, expected, reads) {
  if (!expected || !reads) throw processRefusal('vfs:stale_read')
  const basedOnReads = {}
  for (const { command, arguments: args } of commands) {
    const paths = command === 'move' ? [args.from, args.to] : GUARDED_VFS_COMMANDS.has(command) ? [args.path] : []
    if (!paths.length) throw processRefusal('vfs:unsupported_draft_write')
    for (let path of paths) {
      if (!isCanonicalVfsPath(path) || (['delete', 'move'].includes(command) && expected[path]?.kind === 'dir')) {
        throw processRefusal('vfs:unsupported_draft_write')
      }
      for (; path; path = path.slice(0, path.lastIndexOf('/'))) {
        const entry = expected[path]
        const guard = fileGuard(entry)
        if (entry?.kind !== reads[path]?.kind || JSON.stringify(guard) !== JSON.stringify(fileGuard(reads[path]))) {
          throw processRefusal('vfs:stale_read')
        }
        basedOnReads[path] = guard
      }
    }
  }
  return { topic: 'vfs', command: 'assertReads', input: { command: 'assertReads', arguments: { basedOnReads } } }
}

export function guardProcessInput(updates, /** @type {{ pid?: any, proc?: any, topic?: any }} */ { pid, proc, topic }) {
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
export function interactionUpdates(pid, ops, topic = 'procs') {
  const end = ops.at(-1)
  if (end?.opKind !== 'interaction' || !Array.isArray(end.steps) || !end.steps.length ||
      ops.slice(0, -1).some(op => op.opKind !== 'stdin')) throw processRefusal('proc:prompt_changed')
  const steps = [...ops.slice(0, -1).map(({ data }) => ({ data, expect: { status: 'stdin' } })), ...end.steps]
  if (steps.length > 16) throw processRefusal('proc:prompt_changed')
  steps.forEach(({ data, expect }, i) => {
    if (typeof data !== 'string' || !data || !expect ||
        (i < steps.length - 1 && (expect.status !== 'stdin' || expect.write !== undefined))) {
      throw processRefusal('proc:prompt_changed')
    }
  })
  return [{ topic, command: 'interact', input: { command: 'interact', arguments: { pid, steps } } }]
}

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
    guarded.push({ topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } })
  }
  return guarded
}

function assertPreview(result, count) {
  if (result?.outcomes?.length !== count) throw new Error('Process simulation did not return an exact result.')
  const rejected = result.outcomes.find(item => !success(item))
  if (rejected) throw processRefusal(rejected.reason ?? 'proc:preview_refused')
}

// All terminal front ends (browser or CLI) prepare the same signed input.
// Presentation and persistence are client concerns. Only the reducer decides whether it lands.
/**
 * @typedef {object} PrepareProcessSubmissionOptions
 * @property {any} [pid]
 * @property {string} [topic]
 * @property {any} [proc]
 * @property {any} [updates]
 * @property {any} [operationId]
 * @property {any} [authorTimeMs]
 * @property {any} [simulate]
 * @property {boolean} [effectFree]
 * @property {boolean} [selectProcess]
 * @property {boolean} [guardInput]
 * @property {boolean} [conditional]
 * @property {any} [expectedReads]
 * @property {any} [reads]
 */
export async function prepareProcessSubmission(/** @type {PrepareProcessSubmissionOptions} */ {
  pid, topic = 'procs', proc, updates, operationId, authorTimeMs,
  simulate, effectFree = false, selectProcess = false, guardInput = false,
  conditional = false, expectedReads, reads,
}) {
  const submission = { updates, operationId, authorTimeMs, assumes: [] }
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
  let next = null
  let displayable = false
  if (simulate) {
    // Limit replies from the sandbox worker. This option and the display
    // frame are transient, outside the signed submission and retry journal.
    const run = () => simulate(selectProcess ? { ...submission, selectProcess: { topic, pid } } : submission)
    let preview = await run()
    assertPreview(preview, updates.length)
    if (effectFree) {
      const state = preview.states?.[topic]
      const candidate = state?.procs?.[pid]
      if (!candidate?.checkpointRoot || candidate.incarnation !== proc.incarnation || candidate.httpRequest || candidate.frame?.request ||
          state.staged || state.driveOutput?.commands?.length) throw processRefusal('proc:effect_boundary')
    }
    if (preview.states?.[topic]?.driveOutput?.commands?.length) {
      const apply = { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }
      const commands = preview.states[topic].driveOutput.commands
      const guards = conditional ? [guardSave(commands, expectedReads, reads)] : []
      submission.updates = [...submission.updates, ...guards, apply]
      preview = await run()
      assertPreview(preview, submission.updates.length)
      if (conditional && JSON.stringify(commands) !== JSON.stringify(preview.states?.[topic]?.driveOutput?.commands)) {
        throw processRefusal('vfs:stale_read')
      }
    }
    const state = preview.states?.[topic]
    next = state?.procs?.[pid] ?? null
    displayable = !state?.staged && !state?.driveOutput?.commands?.length && !next?.httpRequest && !next?.frame?.request
  }
  return { submission, preview: next, displayable }
}

/**
 * @typedef {object} PlanProcOperationOptions
 * @property {any} [id]
 * @property {any} [scope]
 * @property {any} [pid]
 * @property {string} [topic]
 * @property {any} [expected]
 * @property {any} [updates]
 * @property {any} [authorTimeMs]
 * @property {any} [ordered]
 * @property {any} [read]
 * @property {any} [simulate]
 * @property {any[]} [dependsOn]
 * @property {boolean} [effectFree]
 * @property {boolean} [includePreview]
 * @property {boolean} [conditional]
 * @property {any} [expectedReads]
 */
export async function planProcOperation(/** @type {PlanProcOperationOptions} */ {
  id, scope, pid, topic = 'procs', expected, updates, authorTimeMs,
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
    pid, topic, proc, updates, operationId: id, authorTimeMs, simulate, effectFree,
    selectProcess: includePreview, conditional, expectedReads, reads,
  })
  const projection = next ? procBasis(next) : null
  const task = operation({
    id, scope, basis, dependsOn,
    writes: [...new Set(submission.updates.map(update => update.topic))],
    intent: { pid, ordered, projection, submission },
  })
  return includePreview ? { task, preview: next } : task
}

export function validProcSubmission(task, processTopic) {
  const { pid, submission } = task.intent
  if (submission?.operationId !== task.id ||
      !Number.isSafeInteger(submission.authorTimeMs) || submission.authorTimeMs < 0 ||
      !Array.isArray(submission.updates) || submission.updates.length === 0 ||
      !Array.isArray(submission.assumes)) return false
  return submission.assumes.length === 0 &&
    submission.updates.every(({ topic, command, input }, index) => {
      if (input?.command !== command) return false
      if (topic === 'vfs') {
        if (command === 'applyFrom') return index === submission.updates.length - 1 && input.arguments?.topic === processTopic
        const { basedOnReads } = input.arguments ?? {}
        if (index < 1 || index !== submission.updates.length - 2 || submission.updates.at(-1)?.command !== 'applyFrom' ||
            !basedOnReads || !Object.keys(basedOnReads).length || !Object.keys(basedOnReads).every(isCanonicalVfsPath)) return false
        return command === 'assertReads' && Object.keys(basedOnReads).every(path => {
          for (let parent = path.slice(0, path.lastIndexOf('/')); parent; parent = parent.slice(0, parent.lastIndexOf('/'))) {
            if (!Object.hasOwn(basedOnReads, parent)) return false
          }
          return true
        })
      }
      return topic === processTopic && input.arguments?.pid === pid && ['deliver', 'resize', 'signal', 'interact'].includes(command)
    })
}

// Process permissions apply after the log admits a command. Its "writers"
// rule excludes guests even on a public writable topic. When guests may write
// processes, the admitted audience of a shared window may type into it and fork
// it (a fork is a new process of the forker's own). Ending a process is for its
// owner or an administrator, so guests can end what they started but nothing else.
export function roomProcessPermissions(guests, rules = {
  compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers',
}) {
  const permissions = { ...rules }
  if (['anyone', 'signed-in'].includes(guests?.who) &&
      (guests.topics === null || (Array.isArray(guests.topics) && guests.topics.includes('procs')))) {
    for (const action of ['compute', 'deliver', 'fork']) {
      if (permissions[action] === 'writers') permissions[action] = 'anyone'
    }
    if (permissions.signal === 'writers') permissions.signal = 'owner'
  }
  return permissions
}

// Write-protected template permissions derived from the same room policy as interactive
// processes: whoever may launch a process in the room may O(1) fork and finish booting the
// shared template, while writers and guests can never deliver stdin or signals into it.
export function roomTemplatePermissions(guests, rules = {
  compute: 'writers', deliver: 'admins', signal: 'admins', fork: 'writers',
}) {
  const permissions = roomProcessPermissions(guests, rules)
  return { ...permissions, deliver: 'admins', signal: 'admins' }
}

// The OS validates template eligibility against the actual executable,
// environment and drive. Launch needs no extra describe request.
export function terminalJobApply(argv, topic, cwd) {
  if (argv.length === 2 && ['nano', 'rnano'].includes(argv[0].split('/').pop()) &&
      typeof cwd === 'string' && !/^[-+]/u.test(argv[1]) && /^[\w./-]+$/u.test(argv[1])) {
    const parts = []
    for (const part of (argv[1].startsWith('/') ? argv[1] : `${cwd}/${argv[1]}`).split('/')) {
      if (part === '..') parts.pop()
      else if (part && part !== '.') parts.push(part)
    }
    const path = '/' + parts.slice(1).join('/')
    if (parts[0] === 'mnt' && isCanonicalVfsPath(path) && parts.length <= 33 && path.length <= 1024) {
      return { topic, protectFile: path }
    }
  }
  if (argv.length === 1 && shouldUseTemplate(argv[0])) {
    return { topic, useTemplate: true }
  }
  return { topic }
}

/** Whether `tty` is in POSIX canonical cooked line-mode (echo on, raw off). */
export function isCookedLineTty(tty) {
  return Boolean(tty?.echo === true && !tty.raw)
}

/** Whether `tty` is in POSIX raw full-screen TUI mode. */
export function isRawTuiTty(tty) {
  return Boolean(tty?.raw === true)
}

/**
 * Whether a terminal process should rebase pending line-mode input cleanly across concurrent
 * peer lines/resizes (true for any POSIX cooked line-mode TTY unless staged editor mode is active).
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
 *   POSIX program writing to `/mnt/shared` commits its staged `driveOutput` atomically.
 */
export function posixTerminalInputPolicy(/** @type {{ data?: string, tty?: any, prompt?: string, stagedEditor?: boolean }} */ { data = '', tty = null, prompt = '', stagedEditor = false } = {}) {
  if (stagedEditor) {
    const save = ['\r', '\n', '\r\n'].includes(data) && /^(?:File Name to Write|Write to File):[^\r\n]*$/u.test(prompt)
    const discard = (data === 'n' || data === 'N') && /^Save modified buffer\?[ \t]*$/u.test(prompt)
    return { barrier: save || discard, flushVfs: save }
  }
  if (isCookedLineTty(tty) && tty.blockingStdin !== false && /^[\x20-\x7f]+$/u.test(data)) {
    return { barrier: false, flushVfs: false, deferPreview: true }
  }
  const submit = /[\r\n]/u.test(data)
  const interrupt = ['\x03', '\x04', '\x11', '\x1c'].includes(data)
  return { barrier: submit || interrupt, flushVfs: submit }
}

/** True when a local preview reached terminal process exit/kill and should flush staged edits. */
export function terminalPreviewBarrier(proc) {
  return proc?.status === 'exited' || proc?.status === 'killed'
}

/**
 * @typedef {object} TerminalJobUpdatesOptions
 * @property {any} [topic]
 * @property {string} [procTopic]
 * @property {any} [pid]
 * @property {any} [argv]
 * @property {any} [cwd]
 * @property {any} [tty]
 * @property {any} [permissions]
 * @property {any[]} [extraUpdates]
 */
/**
 * Build the OS updates (`os/<name> exec` + `<procTopic> applyFrom`) to spawn a foreground job.
 * Callers with a window manager or other co-committed topics may pass `extraUpdates`.
 */
export function terminalJobUpdates(/** @type {TerminalJobUpdatesOptions} */ { topic, procTopic = 'procs', pid, argv, cwd, tty, permissions, extraUpdates = [] }) {
  const input = { command: { argv, cwd }, pid, tty }
  if (permissions) input.permissions = permissions
  const updates = [
    { topic, command: 'exec', input },
    { topic: procTopic, command: 'applyFrom', input: { command: 'applyFrom', arguments: terminalJobApply(argv, topic, cwd) } },
  ]
  if (Array.isArray(extraUpdates) && extraUpdates.length > 0) updates.push(...extraUpdates)
  return updates
}

/** True when a `stepHistory` entry already carries renderable historical output (`stdout` or `frame`). */
export function stepHasContent(entry) {
  if (!entry || typeof entry !== 'object') return false
  return Object.hasOwn(entry, 'stdout') || Object.hasOwn(entry, 'frame')
}

/**
 * Strip bulky historical `stdout`/`frame` payloads from `stepHistory` while keeping all
 * rebase, timeline, and scrubber refs (`step`, `stepId`, `checkpointRoot`, `ramRoot`, `timeMs`).
 */
export function slimStepHistory(history) {
  if (!Array.isArray(history) || history.length === 0) return history
  let out = null
  for (let i = 0; i < history.length; i += 1) {
    const item = history[i]
    if (!item || typeof item !== 'object') continue
    if (Object.hasOwn(item, 'stdout') || Object.hasOwn(item, 'frame')) {
      out ??= history.slice()
      out[i] = {
        step: item.step,
        ...(item.stepId !== undefined ? { stepId: item.stepId } : {}),
        ...(item.checkpointRoot !== undefined ? { checkpointRoot: item.checkpointRoot } : {}),
        ...(item.ramRoot !== undefined ? { ramRoot: item.ramRoot } : {}),
        ...(item.timeMs !== undefined ? { timeMs: item.timeMs } : {}),
      }
    }
  }
  return out ?? history
}

/** Project one process record to slim `stepHistory` refs while keeping its live `stdout`/`frame` intact. */
export function slimProcessRecord(proc) {
  if (!proc || typeof proc !== 'object' || !Array.isArray(proc.stepHistory) || proc.stepHistory.length === 0) {
    return proc
  }
  const slimmed = slimStepHistory(proc.stepHistory)
  return slimmed === proc.stepHistory ? proc : { ...proc, stepHistory: slimmed }
}

/** Project every process in a `proc-tree` map to slim `stepHistory` refs. */
export function slimProcessTree(procs) {
  if (!procs || typeof procs !== 'object') return {}
  let changed = false
  const out = {}
  for (const [pid, proc] of Object.entries(procs)) {
    const slim = slimProcessRecord(proc)
    if (slim !== proc) changed = true
    out[pid] = slim
  }
  return changed ? out : procs
}

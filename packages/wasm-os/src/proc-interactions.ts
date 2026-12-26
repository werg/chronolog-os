// SPDX-License-Identifier: MIT
// Browser-safe OS process interaction protocol: guards, checked multi-step interactions,
// process submission preparation, terminal foreground job updates, and room permission rules.
// Presentation, window managers, and browser retry journals stay in the host application.
import { operation } from './operation.ts'
import { shouldUseTemplate } from './proc-templates.ts'

import type { CommandUpdate, ExpectedProcess, LogTopicUpdate, ProcPermissions, ProcRecord, ProcStep, ProcTreeState, ProcView, SentCommands, StagedCommand, Tty, VfsEntry } from './shapes.ts'
import type { StepExpectation } from './proc-tree-topic.ts'
export type BasisFields = Pick<ProcRecord, 'incarnation' | 'step' | 'checkpointRoot' | 'stateRoot' | 'lastInput'>
/** the process state an input was made for */
export type ProcBasis = { [K in keyof BasisFields]-?: NonNullable<BasisFields[K]> | null }
/** an answer, and what the program must do with it */
export type InteractionStep = { data: string, expect: StepExpectation }
/** what a terminal queues for a process */
export type TerminalOp = { opKind: 'stdin', data: string } | { opKind: 'interaction', steps: InteractionStep[], data?: undefined }
export type GuardedEntry = Pick<VfsEntry, 'version'> & Partial<VfsEntry>
/** what the drive has at a path; null or absent: nothing */
export type DriveReads = Record<string, GuardedEntry | null | undefined>
export type FileGuard = { version: number, opId?: string, pageRoot?: string }
export type Simulated = { outcomes?: readonly { outcome?: string, reason?: string | null, applies?: readonly SentCommands[] }[], states?: Readonly<Record<string, unknown>>, operationId?: string, authorTimeMs?: number }
/** A process write ready to sign. */
export interface ProcessSubmission {
  updates: readonly CommandUpdate[]
  operationId?: string
  expects: never[]
  from?: { operationId: string, authorTimeMs: number } // the trial it follows (`trial.ts`): what that ran does not run again
}
export type SimulateProcess = (submission: ProcessSubmission & { selectProcess?: { topic: string, pid: string } }) => Promise<Simulated>

export const procBasis = (proc: Partial<BasisFields> | null | undefined): ProcBasis => ({
  incarnation: proc?.incarnation ?? null,
  step: proc?.step ?? null,
  checkpointRoot: proc?.checkpointRoot ?? null,
  stateRoot: proc?.stateRoot ?? null,
  lastInput: proc?.lastInput ?? null,
})

// Only a draft anchored to the displayed process needs this condition.
// Ordinary stream input stays appendable across other process activity.
export const expectedProcess = ({ stateRoot, incarnation }: Partial<ExpectedProcess>) => ({ stateRoot, incarnation })

export function sameProcBasis(left: ProcBasis, right: ProcBasis) {
  for (const key in left) {
    if (Object.hasOwn(left, key) && left[(key as keyof ProcBasis)] !== right[(key as keyof ProcBasis)]) return false
  }
  return true
}
const success = (result: { outcome?: string } | null | undefined) => result?.outcome === 'accepted'

export function processRefusal(reason: string): Error & { outcome: 'rejected' } {
  return Object.assign(new Error(reason), { outcome: ('rejected' as const) })
}

export function processNotSent(error: unknown) {
  return Object.assign(new Error((error as Error | null)?.message ?? 'Process input was not sent.', { cause: error }), { unsent: true })
}

export function isCanonicalVfsPath(path: unknown): path is string {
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

export function fileGuard(entry: GuardedEntry | null | undefined): FileGuard | null {
  if (entry == null) return null
  const { version, opId, pageRoot } = entry
  if (!Number.isSafeInteger(version) || version < 1) throw processRefusal('vfs:stale_read')
  return { version, ...(opId != null && { opId }), ...(pageRoot != null && { pageRoot }) }
}

function sameFileGuard(left: FileGuard | null, right: FileGuard | null) {
  if (left === right) return true
  if (left === null || right === null) return false
  return left.version === right.version && left.opId === right.opId && left.pageRoot === right.pageRoot
}

// The drive takes the process's actual writes right after the step, and ignores their own basedOnReads.
// Guard those paths (including missing files) in the same operation, before the step.
export function guardSave(commands: readonly StagedCommand[], expected: DriveReads | null | undefined, reads: DriveReads | null | undefined): CommandUpdate {
  if (!expected || !reads) throw processRefusal('vfs:stale_read')
  const basedOnReads: Record<string, FileGuard | null> = {}
  for (const staged of commands) {
    const { command } = staged, args = staged.arguments
    const paths = ((command === 'move' ? [args.from, args.to] : command === 'utimes' ? Object.keys(((args.times ?? {}) as object)) : GUARDED_VFS_COMMANDS.has(command) ? [args.path] : []) as string[]) // each checked below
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

export function guardProcessInput(updates: readonly CommandUpdate[], { pid, proc, topic }: { pid: string, proc: ProcView, topic: string }): CommandUpdate[] {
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
export function interactionUpdates(pid: string, ops: readonly TerminalOp[], topic: string = 'procs'): CommandUpdate[] {
  const end = ops.at(-1)
  if (end?.opKind !== 'interaction' || !Array.isArray(end.steps) || !end.steps.length ||
      ops.slice(0, -1).some(op => op.opKind !== 'stdin')) throw processRefusal('proc:prompt_changed')
  const steps: { data?: string, expect?: StepExpectation }[] = [...ops.slice(0, -1).map(({ data }) => ({ data, expect: { status: ('stdin' as const) } })), ...end.steps]
  if (steps.length > 16) throw processRefusal('proc:prompt_changed')
  steps.forEach(({ data, expect }, i) => {
    if (typeof data !== 'string' || !data || !expect ||
        (i < steps.length - 1 && (expect.status !== 'stdin' || expect.write !== undefined))) {
      throw processRefusal('proc:prompt_changed')
    }
  })
  return [{ topic, command: 'interact', input: { command: 'interact', arguments: { pid, steps } } }]
}

export function checkedInteraction(pid: string, proc: ProcView | null | undefined, updates: readonly CommandUpdate[], topic: string = 'procs'): CommandUpdate[] {
  if (!proc?.stateRoot || !proc.incarnation || proc.status !== 'waiting' || proc.waitReason !== 'stdin' ||
      updates.length !== 1 || updates.some(u => u.command !== 'interact' || u.topic !== topic || u.input.arguments.pid !== pid)) {
    throw processRefusal('proc:prompt_changed')
  }
  const guarded = guardProcessInput(updates, { pid, proc, topic })
  const first = updates[0]
  if (!first) throw processRefusal('proc:prompt_changed')
  const { steps } = first.input.arguments
  if (!Array.isArray(steps) || !steps.at(-1)?.expect) throw processRefusal('proc:prompt_changed')
  const { write } = steps.at(-1).expect
  if (write !== undefined) {
    if (!isCanonicalVfsPath(write) || proc.fileGuard?.path !== write) throw processRefusal('proc:file_changed')
  }
  return guarded
}

function assertPreview(result: Simulated, count: number) {
  if (!result?.outcomes || result.outcomes.length !== count) throw new Error('Process simulation did not return an exact result.')
  const rejected = result.outcomes.find(item => !success(item))
  if (rejected) throw processRefusal(rejected.reason ?? 'proc:preview_refused')
}

// All terminal front ends (browser or CLI) prepare the same signed input.
// Presentation and persistence are client concerns. Only the reducer decides whether it lands.
export interface PrepareProcessSubmissionOptions {
  pid: string
  topic?: string
  proc: ProcView
  updates: readonly CommandUpdate[]
  operationId?: string
  simulate?: SimulateProcess | null
  effectFree?: boolean // refuse an input that would write or call out
  selectProcess?: boolean // ask the simulation for this process alone
  guardInput?: boolean
  conditional?: boolean // refuse it when the process or a file it writes has moved
  expectedReads?: DriveReads
  reads?: DriveReads
}
/** `displayable`: the preview waits on nothing outside it */
export type PreparedSubmission = { submission: ProcessSubmission, preview: ProcRecord | null, displayable?: boolean }
export async function prepareProcessSubmission({
  pid, topic = 'procs', proc, updates, operationId,
  simulate, effectFree = false, selectProcess = false, guardInput = false,
  conditional = false, expectedReads, reads,
}: PrepareProcessSubmissionOptions): Promise<PreparedSubmission> {
  const submission: ProcessSubmission = { updates, operationId, expects: [] }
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
  const stateIn = (result: Simulated) => (result.states?.[topic] as ProcTreeState | undefined)
  // What the trial would write to other topics
  const sentIn = (result: Simulated) => (result.outcomes ?? []).flatMap(outcome => outcome.applies ?? [])
  let next: ProcRecord | null = null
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
    const saved = (result: Simulated) => sentIn(result).filter(sent => sent.topic === drive).flatMap(sent => sent.commands)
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

export type ProcIntent = { pid: string, ordered: boolean, projection: ProcBasis | null, submission: ProcessSubmission }
export type ProcOperation = Omit<import('./operation.ts').Operation, 'intent'> & { intent: ProcIntent }
export interface PlanProcOperationOptions {
  id: string
  scope: string
  pid: string
  topic?: string
  expected?: ProcBasis | null // what the process was when the input was typed
  updates: readonly CommandUpdate[]
  ordered?: boolean // land only on `expected`
  read: () => Promise<{ proc: ProcView | null | undefined, reads?: DriveReads }>
  simulate?: SimulateProcess | null
  dependsOn?: readonly string[]
  effectFree?: boolean
  includePreview?: boolean
  conditional?: boolean
  expectedReads?: DriveReads
}
export function planProcOperation(options: PlanProcOperationOptions & { includePreview: true }): Promise<{ task: ProcOperation, preview: ProcRecord | null }>
export function planProcOperation(options: PlanProcOperationOptions & { includePreview?: false }): Promise<ProcOperation>
export async function planProcOperation({
  id, scope, pid, topic = 'procs', expected, updates,
  ordered, read, simulate, dependsOn = [], effectFree = false, includePreview = false,
  conditional = false, expectedReads,
}: PlanProcOperationOptions): Promise<ProcOperation | { task: ProcOperation, preview: ProcRecord | null }> {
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
  const task = (operation({
    id, scope, basis, dependsOn,
    writes: [...new Set(submission.updates.map(update => update.topic))],
    intent: { pid, ordered, projection, submission },
  }) as ProcOperation)
  return includePreview ? { task, preview: next } : task
}

export function validProcSubmission(task: { id: string, intent: { pid?: string, submission?: Partial<ProcessSubmission> } }, processTopic: string) {
  const { pid, submission } = task.intent
  if (submission?.operationId !== task.id ||
      (submission.from !== undefined && (submission.from.operationId !== task.id || !Number.isSafeInteger(submission.from.authorTimeMs))) ||
      !Array.isArray(submission.updates) || submission.updates.length === 0 ||
      !Array.isArray(submission.expects)) return false
  const updates: readonly CommandUpdate[] = submission.updates
  return submission.expects.length === 0 &&
    updates.every(({ topic, command, input }, index) => {
      if (input?.command !== command) return false
      if (topic === 'vfs') {
        const basedOnReads = (input.arguments?.basedOnReads as Record<string, unknown> | undefined)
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
/** who may write a log without joining it, and to which topics (null: all) */
export type GuestPolicy = { who?: string, topics?: readonly string[] | null }
export function roomProcessPermissions(guests: GuestPolicy | null | undefined, rules: ProcPermissions = {
  compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers',
}): ProcPermissions {
  const permissions = { ...rules }
  if (guests?.who !== undefined && ['anyone', 'signed-in'].includes(guests.who) &&
      (guests.topics === null || (Array.isArray(guests.topics) && guests.topics.includes('procs')))) {
    for (const action of (['compute', 'deliver', 'fork'] as const)) {
      if (permissions[action] === 'writers') permissions[action] = 'anyone'
    }
    if (permissions.signal === 'writers') permissions.signal = 'owner'
  }
  return permissions
}

// Write-protected template permissions derived from the same room policy as interactive
// processes: whoever may launch a process in the room may O(1) fork and finish booting the
// shared template, while writers and guests can never deliver stdin or signals into it.
export function roomTemplatePermissions(guests: GuestPolicy | null | undefined, rules: ProcPermissions = {
  compute: 'writers', deliver: 'admins', signal: 'admins', fork: 'writers',
}): ProcPermissions {
  const permissions = roomProcessPermissions(guests, rules)
  return { ...permissions, deliver: 'admins', signal: 'admins' }
}

// The OS validates template eligibility against the actual executable,
// environment and drive. Launch needs no extra describe request.
/** The arguments of the `start` that follows an `exec` of `argv`. */
export function terminalJobStart(argv: readonly string[], pid: string, cwd?: string): { pid: string, protectFile?: string, useTemplate?: boolean } {
  const a0 = argv[0]
  const a1 = argv[1]
  if (argv.length === 2 && a0 !== undefined && a1 !== undefined && ['nano', 'rnano'].includes(a0.split('/').pop() ?? '') &&
      typeof cwd === 'string' && !/^[-+]/u.test(a1) && /^[\w./-]+$/u.test(a1)) {
    const parts: string[] = []
    for (const part of (a1.startsWith('/') ? a1 : `${cwd}/${a1}`).split('/')) {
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

/** Whether `tty` is in POSIX canonical cooked line-mode (echo on, raw off). */
export function isCookedLineTty(tty: Partial<Tty> | null | undefined) {
  return Boolean(tty?.echo === true && !tty.raw)
}

/** Whether `tty` is in POSIX raw full-screen TUI mode. */
export function isRawTuiTty(tty: Partial<Tty> | null | undefined) {
  return Boolean(tty?.raw === true)
}

/**
 * Whether a terminal process should rebase pending line-mode input cleanly across concurrent
 * peer lines/resizes (true for any POSIX cooked line-mode TTY unless staged editor mode is active).
 */
export function shouldRebaseLineInput(proc: Pick<ProcView, 'tty'> | null | undefined, { stagedEditor = false }: { stagedEditor?: boolean } = {}) {
  if (stagedEditor) return false
  if (proc?.tty && typeof proc.tty === 'object') return !proc.tty.raw
  return true
}

/**
 * Whether a viewer should commit a shared `resize` step to the process topic.
 * Shared cooked line-mode REPLs wrap locally in each viewer's xterm, so committing per-viewer
 * resizes creates noisy conflicts without changing output; raw TUIs and local windows do resize.
 */
export function shouldCommitSharedResize(proc: Pick<ProcView, 'tty'> | null | undefined, { isLocal = false }: { isLocal?: boolean } = {}) {
  if (isLocal) return true
  return !isCookedLineTty(proc?.tty)
}

/**
 * Generalized POSIX TTY scheduling hints for terminal input (browser or CLI):
 * - Staged full-screen editors (`stagedEditor: true`) hold drafts until a save/discard prompt.
 * - Canonical cooked line-mode TTYs defer Wasm preview while locally echoing printable text.
 * - Any line submission (`\r`/`\n`) acts as a barrier AND enables automatic VFS flush so ANY
 *   POSIX program writing to `/mnt/shared` saves them with the same write.
 */
export function posixTerminalInputPolicy({ data = '', tty = null, prompt = '', stagedEditor = false }: { data?: string, tty?: Partial<Tty> | null, prompt?: string, stagedEditor?: boolean } = {}): { barrier: boolean, flushVfs: boolean, deferPreview?: boolean } {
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

/** True when a local preview reached terminal process exit/kill and should flush staged edits. */
export function terminalPreviewBarrier(proc: { status?: string } | null | undefined) {
  return proc?.status === 'exited' || proc?.status === 'killed'
}

export interface TerminalJobUpdatesOptions {
  topic: string // the OS's
  procTopic?: string
  pid: string
  argv: readonly string[]
  cwd?: string
  tty?: Partial<Tty> | null
  permissions?: Partial<ProcPermissions> | null
  extraUpdates?: readonly LogTopicUpdate[]
}
/**
 * Build the OS updates (`os/<name> exec` + `<procTopic> start`) to spawn a foreground job.
 * Callers with a window manager or other co-committed topics may pass `extraUpdates`.
 */
export function terminalJobUpdates({ topic, procTopic = 'procs', pid, argv, cwd, tty, permissions, extraUpdates = [] }: TerminalJobUpdatesOptions): LogTopicUpdate[] {
  const input: { command: { argv: readonly string[], cwd?: string }, pid: string, tty?: Partial<Tty> | null, permissions?: Partial<ProcPermissions> } = { command: { argv, cwd }, pid, tty }
  if (permissions) input.permissions = permissions
  const updates: LogTopicUpdate[] = [
    { topic, command: 'exec', input },
    { topic: procTopic, command: 'start', input: { command: 'start', arguments: terminalJobStart(argv, pid, cwd) } },
  ]
  if (Array.isArray(extraUpdates) && extraUpdates.length > 0) updates.push(...extraUpdates)
  return updates
}

/** True when a `stepHistory` entry already carries renderable historical output (`stdout` or `frame`). */
export function stepHasContent(entry: Partial<ProcStep> | null | undefined) {
  if (!entry || typeof entry !== 'object') return false
  return Object.hasOwn(entry, 'stdout') || Object.hasOwn(entry, 'frame')
}

/**
 * Strip bulky historical `stdout`/`frame` payloads from `stepHistory` while keeping all
 * rebase, timeline, and scrubber refs (`step`, `stepId`, `checkpointRoot`, `ramRoot`, `timeMs`).
 */
export function slimStepHistory<H extends readonly ProcStep[] | null | undefined>(history: H): H | ProcStep[] {
  if (!Array.isArray(history) || history.length === 0) return history
  let out: ProcStep[] | null = null
  for (let i = 0; i < history.length; i += 1) {
    const item = history[i]
    if (!item || typeof item !== 'object') continue
    if (Object.hasOwn(item, 'stdout') || Object.hasOwn(item, 'frame')) {
      out ??= history.slice()
      const next: ProcStep = { step: item.step }
      if (item.stepId !== undefined) next.stepId = item.stepId
      if (item.checkpointRoot !== undefined) next.checkpointRoot = item.checkpointRoot
      if (item.ramRoot !== undefined) next.ramRoot = item.ramRoot
      if (item.timeMs !== undefined) next.timeMs = item.timeMs
      out[i] = next
    }
  }
  return out ?? history
}

/** Project one process record to slim `stepHistory` refs while keeping its live `stdout`/`frame` intact. */
export function slimProcessRecord<P extends ProcView | null | undefined>(proc: P): P {
  if (!proc || typeof proc !== 'object' || !Array.isArray(proc.stepHistory) || proc.stepHistory.length === 0) {
    return proc
  }
  const slimmed = slimStepHistory(proc.stepHistory)
  return slimmed === proc.stepHistory ? proc : { ...proc, stepHistory: slimmed }
}

/** Project every process in a `proc-tree` map to slim `stepHistory` refs. */
export function slimProcessTree<P extends ProcView>(procs: Record<string, P> | null | undefined): Record<string, P> {
  if (!procs || typeof procs !== 'object') return {}
  let out: Record<string, P> | null = null
  for (const pid in procs) {
    if (!Object.hasOwn(procs, pid)) continue
    const proc = procs[pid]
    if (proc === undefined) continue
    const slim = slimProcessRecord(proc)
    if (slim !== proc) {
      out ??= { ...procs }
      out[pid] = slim
    }
  }
  return out ?? procs
}

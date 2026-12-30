// SPDX-License-Identifier: MIT
// Browser-safe OS process interaction protocol: input guards, checked multi-step
// interactions, terminal foreground policies, stepHistory slimming, and room permission rules.
// Presentation, window managers, and browser retry journals stay in the host application.
import { processRefusal } from './proc-errors.ts'

export { processRefusal }

import type { CommandUpdate, ExpectedProcess, ProcPermissions, ProcStep, ProcView, Tty } from './shapes.ts'
import type { StepExpectation } from './proc-tree-topic.ts'
/** an answer, and what the program must do with it */
export type InteractionStep = { data: string, expect: StepExpectation }
/** what a terminal queues for a process */
export type TerminalOp = { opKind: 'stdin', data: string } | { opKind: 'interaction', steps: InteractionStep[], data?: undefined }

// Only a draft anchored to the displayed process needs this condition.
// Ordinary stream input stays appendable across other process activity.
export const expectedProcess = ({ stateRoot, incarnation }: Partial<ExpectedProcess>) => ({ stateRoot, incarnation })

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

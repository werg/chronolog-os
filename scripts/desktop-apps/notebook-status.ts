// SPDX-License-Identifier: MIT
// The Notebook's words for a cell's downloads and a %pip install, from what the cell reported.

import type { NotebookCellLike, NotebookDocLike, NotebookOutputLike } from './notebook-preview.ts'

export const size = (bytes: number) => bytes < 1024 ? bytes + ' bytes' : bytes < 1024 * 1024 ? (bytes / 1024).toFixed(0) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB'

export interface KernelFetches {
  requests?: number
  bytes?: number
  wheels?: unknown[]
  failed?: { file?: string }[]
  waiting?: string
  waitingForOtherOwner?: boolean
}
export interface KernelProgress extends KernelFetches {
  download?: { text?: string }
  message?: string
  event?: string
  steps?: number
  maxQuanta?: number
}
export interface KernelStatus {
  state?: string
  step?: number
  waiting?: string
  waitingForOtherOwner?: boolean
  canContinue?: boolean
  coprocessing?: { by?: string }
  running?: { mine?: boolean, by?: string, cell?: string, starting?: boolean, at?: number } | null
  trustEpoch?: number
}

// What a running cell reported: pip's downloads, cooperative quantum steps, kernel warm-up, or owner HTTP waits.
export function progressText(progress: KernelProgress | null | undefined) {
  if (!progress || typeof progress !== 'object') return ''
  // What this device is downloading for the cell (the Python image on a cold start), in bytes.
  if (typeof progress.download?.text === 'string') return progress.download.text
  if (typeof progress.message === 'string' && progress.message) return progress.message
  if (progress.event === 'quantum') {
    const step = Number.isSafeInteger(progress.steps) ? progress.steps : null
    const max = Number.isSafeInteger(progress.maxQuanta) ? progress.maxQuanta : null
    return step && max ? `Computing… step ${step} of ${max} (checkpointed for peers)` : 'Computing… (checkpointed for peers)'
  }
  const failed = Array.isArray(progress.failed) ? progress.failed : []
  const wheels = Array.isArray(progress.wheels) ? progress.wheels : []
  if (progress.waitingForOtherOwner) {
    const target = progress.waiting ? ` to fetch ${progress.waiting}` : ' for a network fetch'
    return `Waiting for the kernel owner's browser${target} (if offline, fork onto your own kernel)`
  }
  if (!progress.requests && !failed.length && !progress.waiting) return ''
  const done = wheels.length
  const bytes = progress.bytes ?? 0
  const so = done ? ' · ' + done + (done === 1 ? ' wheel' : ' wheels') + ', ' + size(bytes) + ' so far' : bytes ? ' · ' + size(bytes) + ' so far' : ''
  if (failed.length) return 'Could not fetch ' + failed.at(-1)!.file + so
  if (progress.waiting) return 'Waiting for the owner\'s browser to fetch ' + progress.waiting + so
  return 'Fetched ' + progress.requests + (progress.requests === 1 ? ' file' : ' files') + so
}

/** Plain-language summary of shared peer activity or live kernel state for the status bar. */
export function peerActivityText(status: KernelStatus | null | undefined, cells: readonly { id?: string }[] = []) {
  if (!status || typeof status !== 'object') return ''
  if (status.coprocessing) {
    const by = typeof status.coprocessing.by === 'string' ? status.coprocessing.by : 'peers'
    return Number.isSafeInteger(status.step)
      ? `coprocessing at state ${status.step} (${by})…`
      : `coprocessing (${by})…`
  }
  if (status.running && !status.running.mine && typeof status.running.by === 'string') {
    const running = status.running
    const index = Array.isArray(cells) ? cells.findIndex(c => c.id === running.cell) : -1
    const which = index >= 0 ? `cell ${index + 1}` : 'a cell'
    return running.starting
      ? `${running.by} is starting Python & running ${which}…`
      : `${running.by} is running ${which}…`
  }
  if (status.state === 'yielded') {
    return Number.isSafeInteger(status.step)
      ? `paused mid-computation at state ${status.step} — any peer can continue`
      : 'paused mid-computation — any peer can continue'
  }
  if (status.state === 'waiting_http') {
    const what = status.waiting ? ` (${status.waiting})` : ''
    return status.waitingForOtherOwner
      ? `waiting for kernel owner's browser${what}`
      : `waiting for network fetch${what}`
  }
  return ''
}

// The result line of a %pip install, from pip's own output and the downloads the cell made.
export function installResult(outputs: NotebookOutputLike[] | null | undefined, fetches: KernelFetches | null | undefined) {
  const text = (outputs ?? []).filter(item => item.output_type === 'stream').map(item => item.text).join('')
  const done = /^Successfully installed (.+)$/mu.exec(text)
  const already = /^Requirement already satisfied: (\S+)/mu.exec(text)
  const fetched = fetches?.requests ? ' Downloaded ' + (fetches.wheels?.length ?? 0) + ((fetches.wheels?.length ?? 0) === 1 ? ' wheel' : ' wheels') +
    ' (' + size(fetches.bytes ?? 0) + ') through the owner\'s browser.' : ''
  if (done?.[1]) return 'Installed ' + done[1].trim().split(/\s+/u).join(', ') + '.' + fetched
  if (already && !fetches?.requests) return 'Already installed: ' + already[1] + '.'
  return fetches?.requests ? fetched.trim() : null
}


// What a screen reader hears for a cell and its outputs: its kind, number, run count and state.
export function cellLabel(cell: NotebookCellLike, number: number, { running = false, queued = false } = {}) {
  const kind = cell.cell_type === 'code' ? 'Code cell' : cell.cell_type === 'markdown' ? 'Text cell' : 'Raw cell'
  const state = running ? ', running' : queued ? ', waiting to run' :
    cell.cell_type === 'code' && cell.execution_count != null ? ', run ' + cell.execution_count : ''
  return kind + ' ' + number + state
}
export const outputsLabel = (number: number, count: number) => 'Output of cell ' + number + (count ? '' : ', none yet')

/** The name of a cell's editor (axe: aria-input-field-name), by what it holds: "Cell 3 code", "Cell 3 text". */
export const editorLabel = (cell: NotebookCellLike, number: number) =>
  'Cell ' + number + (cell.cell_type === 'code' ? ' code' : cell.cell_type === 'markdown' ? ' text' : ' raw text')

/**
 * A scrolling box a keyboard can reach (axe: scrollable-region-focusable; WCAG 2.1.1): while its content
 * overflows it takes focus (tabindex 0) and a name, so arrow keys scroll it; while it fits it is neither,
 * so a plain output adds no tab stop. Returns whether it scrolls.
 */
export function keyboardScroll(box: Element, name: string) {
  const scrolls = box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1
  if (scrolls) {
    box.setAttribute('tabindex', '0')
    box.setAttribute('role', 'group')
    box.setAttribute('aria-label', name)
  } else {
    for (const attribute of ['tabindex', 'role', 'aria-label']) box.removeAttribute(attribute)
  }
  return scrolls
}

/** The cell a link names: its id, or its 0-based position. Null when the notebook has no such cell. */
export function linkedCell<T extends { id?: string }>(cells: T[] | null | undefined, ref: unknown): T | null {
  if (!Array.isArray(cells)) return null
  if (typeof ref === 'string') return cells.find(cell => cell.id === ref) ?? null
  return Number.isSafeInteger(ref) && (ref as number) >= 0 ? cells[ref as number] ?? null : null
}

/**
 * When an incoming notebook update contains a freshly run code cell (a new `run.request` or
 * higher `execution_count`), return the next cell id to advance the cursor to — matching
 * `runAndAdvance` across peers without pulling a cursor backward if the user is already further down.
 * Returns `null` when no code cell was freshly run or the cursor is already past it.
 */
export function nextCellAfterFreshRun(prevCells: NotebookCellLike[] | null | undefined, nextCells: NotebookCellLike[] | null | undefined, currentSelected: string | null | undefined) {
  if (!Array.isArray(nextCells) || nextCells.length === 0) return null
  const prevById = new Map((Array.isArray(prevCells) ? prevCells : []).map(cell => [cell.id, cell]))
  let latest: NotebookCellLike | null = null
  let latestIndex = -1
  for (let i = 0; i < nextCells.length; i++) {
    const cell = nextCells[i]
    if (cell?.cell_type !== 'code') continue
    const prev = prevById.get(cell.id)
    const nextOp = cell.run?.request ?? null
    const prevOp = prev?.run?.request ?? null
    const nextCount = typeof cell.execution_count === 'number' && Number.isInteger(cell.execution_count) ? cell.execution_count : 0
    const prevCount = typeof prev?.execution_count === 'number' && Number.isInteger(prev.execution_count) ? prev.execution_count : 0
    const fresh = (nextOp && nextOp !== prevOp) || (nextCount > prevCount)
    if (!fresh) continue
    const at = typeof cell.run?.at === 'number' && Number.isFinite(cell.run.at) ? cell.run.at : 0
    const latestAt = latest?.run?.at
    const bestAt = typeof latestAt === 'number' && Number.isFinite(latestAt) ? latestAt : 0
    const latestCount = latest?.execution_count
    const bestCount = typeof latestCount === 'number' && Number.isInteger(latestCount) ? latestCount : 0
    if (!latest || at > bestAt || (at === bestAt && (nextCount > bestCount || (nextCount === bestCount && i > latestIndex)))) {
      latest = cell
      latestIndex = i
    }
  }
  if (!latest) return null
  const selectedIndex = currentSelected ? nextCells.findIndex(cell => cell.id === currentSelected) : -1
  if (selectedIndex > latestIndex) return null
  const next = nextCells[latestIndex + 1]
  return next ? next.id : latest.id
}

// Ordinary provenance is quiet: a small mark whose tooltip and accessible name carry the badge's words.
// What deserves a look (not checked, overturned, refused, any warning tone) keeps its words on screen.
const QUIET_TRUST: Record<string, string> = { 'ran-here': '✓', checked: '✓', proved: '✓', checking: '…', waiting: '…', pending: '◌' }
/**
 * What a run's badge shows until the Desktop answers: that this window waits for it, never that a
 * check is under way (`checking` is the Desktop's own word for a Verify that is running).
 */
export const TRUST_WAITING = Object.freeze({ state: 'waiting', label: 'Waiting for the Desktop…' })

/**
 * The Desktop's trust epoch after `status` (its pushed kernel status), and whether it moved: it moves when
 * what the Desktop's browser has checked changed, so the badges this window holds are asked for again.
 * It never goes back, and a status without one (an older Desktop) moves nothing.
 */
export function trustEpochOf(status: { trustEpoch?: unknown } | null | undefined, epoch: number): { epoch: number, moved: boolean } {
  const next = status?.trustEpoch
  return typeof next === 'number' && Number.isSafeInteger(next) && next > epoch ? { epoch: next, moved: true } : { epoch, moved: false }
}
/** The mark a run's trust badge shows instead of its words, or null when the words stay visible. */
export function trustMark({ state, tone = null }: { state?: string, tone?: string | null } = {}) {
  return typeof state === 'string' && Object.hasOwn(QUIET_TRUST, state) && tone !== 'warn' && tone !== 'danger' ? QUIET_TRUST[state] : null
}

type KernelInfo = NotebookDocLike['kernel']
const pythonName = (kernel: KernelInfo | null | undefined) => ['Python', typeof kernel?.python === 'string' ? kernel.python.split('.').slice(0, 2).join('.') : '']
  .filter(Boolean).join(' ')

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Where a kernel came from, in plain words: the shared Python template, or another kernel it forked. */
function kernelOrigin(kernel: KernelInfo | null | undefined) {
  const from = kernel?.forkedFrom
  if (!from && !kernel?.forkedFromTemplate) return ''
  return kernel.forkedFromTemplate || String(from?.pid ?? '').startsWith('tpl-') ? 'started from the Python template' : 'forked from another kernel'
}

/**
 * The kernel line: a compact `summary` ("Python 3.13 · idle"), the plain `details` its ⓘ shows
 * (implementation and full version, how many runs, where it came from, who else has it open), the
 * raw `debug` facts (process id, state, fork source) kept for its tooltip and the copy action, and
 * its `state` (none, idle, running, earlier). A `notice` (what the last run did to the kernel, such as
 * "forked for this notebook") stands in for "idle" for a moment, so cell outputs keep only what code produced.
 */
export function kernelLine(kernel: Parameters<typeof pythonName>[0], { running = false, cellNumber = 0, elapsed = '', rewound = false, activity = '', viewers = [], notice = '' }: { running?: boolean, cellNumber?: number, elapsed?: string, rewound?: boolean, activity?: string,
   viewers?: (string | undefined)[], notice?: string } = {}) {
  const name = pythonName(kernel)
  let summary, state
  if (running) {
    state = 'running'
    summary = kernel ? `${name} · running ${cellNumber > 0 ? 'cell ' + cellNumber : 'a cell'}…${elapsed}` : `Starting Python…${elapsed}`
  } else if (!kernel) {
    state = 'none'
    summary = 'No kernel yet · the first run starts one'
  } else {
    state = rewound ? 'earlier' : 'idle'
    summary = name + ' · ' + (rewound ? 'an earlier point: the next run restores it' : activity || notice || 'idle')
  }
  if ((running || !kernel || rewound) && activity) summary += ' · ' + activity
  const details: (string | "started from the Python template" | "forked from another kernel")[] = [], debug: string[] = []
  if (kernel) {
    details.push([kernel.implementation === 'ipython' ? 'IPython' : 'Python', kernel.python].filter(Boolean).join(' '))
    if (typeof kernel.count === 'number' && Number.isSafeInteger(kernel.count) && kernel.count >= 0) details.push(kernel.count ? plural(kernel.count, 'run') : 'no runs yet')
    const origin = kernelOrigin(kernel)
    if (origin) details.push(origin)
    debug.push('process ' + kernel.pid, 'state ' + kernel.step)
    if (kernel.forkedFrom) debug.push('forked from ' + kernel.forkedFrom.pid + ' at state ' + kernel.forkedFrom.step)
  }
  const names = (Array.isArray(viewers) ? viewers : []).filter(name => typeof name === 'string' && name)
  if (names.length) details.push('shared with ' + names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : ''))
  return { summary, details: details.join(' · '), debug: debug.join(' · '), state }
}

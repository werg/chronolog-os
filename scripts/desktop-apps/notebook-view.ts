// SPDX-License-Identifier: MIT
// The Notebook inside a Desktop window. The document is a Jupyter notebook
// shared through the ipynb format lens: cells keyed by id and placed by order
// keys, merged cell by cell (and line by line within a cell) by every peer the
// same way. A same-place edit of one cell keeps both versions; the other one is a
// cell marked `conflict` this view offers to keep or discard. Each run goes to
// the window's kernel process through the Desktop (notebook-host.ts), which
// runs it as one operation of that process. This file is the editor and the
// output renderer: CodeMirror for cells, marked for Markdown, DOMPurify for
// any HTML a notebook carries.
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView, keymap, drawSelection, highlightSpecialChars } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { python } from '@codemirror/lang-python'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { connectNotebook, fromIpynb, ipynbLens, ipynbText, sourceStamp } from 'chronolog-ipynb-lens'
import { EXPLORE_NOTEBOOK } from 'chronolog-notebook-seed'
import { inlineOutputs, outputFiles, sha256Hex } from '../../packages/wasm-os/src/notebook-outputs.ts'
import { replyText } from '../../packages/wasm-os/src/kernel-runs.ts'
import { notebookPageHtml } from './notebook-publish.ts'
import { PREVIEW_HEIGHT, PREVIEW_WIDTH, drawPreview, plotUrl, previewModel } from './notebook-preview.ts'
import type { NotebookCellLike, NotebookDocLike, NotebookOutputLike } from './notebook-preview.ts'
import { cellLabel, editorLabel, installResult, kernelLine, keyboardScroll, linkedCell, nextCellAfterFreshRun, outputsLabel, peerActivityText, progressText, size, trustEpochOf, trustMark, TRUST_WAITING } from './notebook-status.ts'
import type { KernelProgress, KernelStatus } from './notebook-status.ts'
import { highlightSpecs } from './notebook-theme.ts'

interface NotebookCell extends NotebookCellLike {
  id: string
  metadata?: Record<string, unknown>
  outputs?: NotebookOutputLike[]
  conflict?: { of: string }
  order?: unknown
  attachments?: unknown
}
interface NotebookDoc extends NotebookDocLike {
  cells: NotebookCell[]
}
interface NotebookTrust {
  state: string
  label: string
  tone?: string | null
  detail?: string | null
  signer?: string | null
}
interface NotebookCompare {
  label: string
  outputs?: NotebookOutputLike[]
  error?: string
}
interface NotebookCellView {
  el: HTMLElement
  prompt: HTMLElement
  editor: HTMLElement
  rendered: HTMLElement
  outputs: HTMLElement
  note: HTMLElement
  ran: HTMLElement
  compare: HTMLElement
  conflict: HTMLElement
  tool: (name: string) => HTMLElement & { disabled: boolean; value: string }
  editing: boolean
  editorView: EditorView | null
  type: string
  naming?: Compartment
  editorName?: string
  lastMarkdownSource?: string
  lastOutputsKey?: string | null
  lastRunKey?: string
  lastConflictKey?: string
  lastCompareRef?: NotebookCompare | null
}
interface NotebookKernelResult {
  reply: { outputs: NotebookOutputLike[], executionCount: number | null, status: string }
  kernel: NotebookDoc['kernel']
  decision?: string
  requeued?: boolean
  run?: Record<string, unknown>
  fetches?: KernelProgress
  trust?: NotebookTrust
  cell?: string | null
  point?: { timeMs: number, step: number }
  value?: string
}
interface NotebookConnection {
  link: (cellId: string) => void
  kernel: (request: Record<string, unknown>, options?: { signal?: AbortSignal, onProgress?: (progress: KernelProgress & { step?: number, streams?: { name?: string, text?: string }[] }) => void }) => Promise<NotebookKernelResult>
}

const notices = (globalThis as typeof globalThis & { chronologNotebookNotices?: string }).chronologNotebookNotices ?? ''
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector(selector) as T
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('')
const escape = (text: unknown) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const sanitize = (html: string) => DOMPurify.sanitize(html, { FORBID_TAGS: ['style', 'form', 'input', 'button'], FORBID_ATTR: ['action'] })

let doc: NotebookDoc = fromIpynb(EXPLORE_NOTEBOOK)
let selected: string | null = doc.cells.find(cell => cell.cell_type === 'code')?.id ?? doc.cells[0]?.id ?? null
let notify = () => {}
let connection: NotebookConnection | null = null
let running: { id: string, stop: AbortController, startedAt: number, stage: string, progressMsg: string } | null = null // { id, stop }
let rewound = false
let peerStatus: (KernelStatus & { streams?: { name?: string, text?: string }[], activeCell?: string }) | null = null // live shared kernel status from Desktop ({ state, canContinue, waitingForOtherOwner, running, ... })
let peers: { label?: string }[] = [] // active peers in this notebook window from Desktop presence
let statusUnsupported = false
let continuing = false
let peerElapsedTimer: ReturnType<typeof setInterval> | undefined
let peerDrainTimer: ReturnType<typeof setTimeout> | undefined
const docWaiters = new Set<() => void>()
const MULTI_STEP_QUANTA = 8
const queue: string[] = []
const peerQueuedNotes = new Set<string>() // cell ids whose note is a transient peer-queue status
const views = new Map<string, NotebookCellView>()
const notes = new Map<string, { text: string, kind: string }>() // id -> { text, kind } shown under a cell, never saved
const liveStreams = new Map<string, NotebookOutputLike[]>() // id -> [{ output_type: 'stream', name, text }] live streaming output while running
const stored = new Map<string, string>() // sha256 -> a stored output's value, read once from the drive
const trusted = new Map<string, NotebookTrust>() // trustKey(cell) -> { state, label } from the Desktop, asked per run, outputs and source, and again when its trustEpoch moves
const asked = new Map<string, object>() // trust key -> the latest ask for it: only its answer is kept
let trustEpoch = 0 // the Desktop's last trustEpoch (what its browser checked changed when it moves)
let revealed: string | null = null // the cell a link just opened, marked for a moment
const compares = new Map<string, NotebookCompare>() // id -> { label, outputs, error } from a run as of an earlier time, never saved
// Re-run a cell against the kernel as it was this long ago.
const AS_OF_MINUTES = 5

// ANSI SGR colors as used by IPython tracebacks, rendered as escaped HTML.
const palette = ['#000', '#c4302b', '#2f7d32', '#a6750b', '#2f6fd0', '#9c3fb0', '#11808a', '#888',
  '#555', '#e5534b', '#57ab5a', '#c69026', '#539bf5', '#b083f0', '#39c5cf', '#bbb']
export function ansiToHtml(text: unknown) {
  let out = ''
  let style: { bold?: boolean, italic?: boolean, underline?: boolean, color?: string | null, background?: string | null } = {}
  const open = () => {
    const css = [style.color && 'color:' + style.color, style.background && 'background:' + style.background,
      style.bold && 'font-weight:bold', style.italic && 'font-style:italic', style.underline && 'text-decoration:underline'].filter(Boolean)
    return css.length ? '<span style="' + css.join(';') + '">' : ''
  }
  const parts = String(text).split(/\x1b\[([0-9;]*)m/u)
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? ''
    if (i % 2 === 0) {
      if (part) { const tag = open(); out += tag + escape(part.replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')) + (tag ? '</span>' : '') }
      continue
    }
    const codes = part === '' ? [0] : part.split(';').map(Number)
    for (let j = 0; j < codes.length; j++) {
      const code = codes[j]
      if (code === undefined) continue
      if (code === 0) style = {}
      else if (code === 1) style.bold = true
      else if (code === 3) style.italic = true
      else if (code === 4) style.underline = true
      else if (code === 22) style.bold = false
      else if (code === 23) style.italic = false
      else if (code === 24) style.underline = false
      else if (code >= 30 && code <= 37) style.color = palette[code - 30]
      else if (code >= 90 && code <= 97) style.color = palette[code - 82]
      else if (code === 39) style.color = null
      else if (code >= 40 && code <= 47) style.background = palette[code - 40]
      else if (code >= 100 && code <= 107) style.background = palette[code - 92]
      else if (code === 49) style.background = null
      else if (code === 38 || code === 48) j += codes[j + 1] === 5 ? 2 : codes[j + 1] === 2 ? 4 : 0
    }
  }
  return out
}


// A plot stored on the shared drive: read when it scrolls into view, then kept.
const lazy = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver((entries, observer) => { for (const entry of entries) if (entry.isIntersecting) { observer.unobserve(entry.target); void loadStored(entry.target as HTMLElement) } })
  : null
function storedView(output: NotebookOutputLike) {
  const firstFile = outputFiles(output as Parameters<typeof outputFiles>[0])[0]
  if (!firstFile) return document.createElement('div')
  const [mime, ref] = firstFile
  const box = document.createElement('div')
  box.className = 'rich stored'
  box.dataset.mime = mime
  box.dataset.ref = JSON.stringify(ref)
  box.dataset.alt = String(output.data?.['text/plain'] ?? 'Plot')
  if (stored.has(ref.sha256)) showStored(box, stored.get(ref.sha256)!)
  else {
    box.textContent = 'Plot (' + size(ref.bytes) + '), stored on the shared drive' + (connection ? ': loading…' : '. Open this notebook in a Desktop window to see it.')
    if (connection) lazy ? lazy.observe(box) : void loadStored(box)
  }
  return box
}
function showStored(box: HTMLElement, value: string) {
  const image = new Image()
  image.alt = box.dataset.alt ?? 'Plot'
  image.src = box.dataset.mime === 'image/svg+xml' ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(value)
    : 'data:' + box.dataset.mime + ';base64,' + value
  box.replaceChildren(image)
}
async function loadStored(box: HTMLElement) {
  const ref = JSON.parse(box.dataset.ref ?? '{}')
  try {
    const { value } = await connection!.kernel({ op: 'output', mime: box.dataset.mime, ...ref })
    if (typeof value === 'string') {
      stored.set(ref.sha256, value)
      showStored(box, value)
    }
  } catch (error) {
    box.textContent = 'This plot could not be read: ' + ((error as Partial<Error> | undefined)?.message ?? error)
  }
}

// The richest representation of a display or result output, as Jupyter picks it.
function renderData(data: Record<string, unknown>, output: Parameters<typeof outputFiles>[0] | null = null) {
  if (output && outputFiles(output).some(([mime]) => data[mime] === undefined)) return storedView(output)
  const box = document.createElement('div')
  box.className = 'rich'
  if (typeof data['text/html'] === 'string') box.innerHTML = sanitize(data['text/html'])
  else if (typeof data['image/svg+xml'] === 'string') {
    const image = new Image()
    image.alt = String(data['text/plain'] ?? 'SVG output')
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data['image/svg+xml'])
    box.append(image)
  } else if (typeof data['image/png'] === 'string' || typeof data['image/jpeg'] === 'string') {
    const image = new Image()
    const png = typeof data['image/png'] === 'string'
    image.alt = String(data['text/plain'] ?? 'Image output')
    image.src = 'data:image/' + (png ? 'png' : 'jpeg') + ';base64,' + String(png ? data['image/png'] : data['image/jpeg']).replace(/\s/gu, '')
    box.append(image)
  } else if (typeof data['text/markdown'] === 'string') box.innerHTML = sanitize(marked.parse(data['text/markdown'], { async: false }))
  else if (data['application/json'] !== undefined) {
    box.innerHTML = '<pre class="json">' + escape(JSON.stringify(data['application/json'], null, 2)) + '</pre>'
  } else if (typeof data['text/latex'] === 'string') box.innerHTML = '<pre>' + escape(data['text/latex']) + '</pre>'
  else box.innerHTML = '<pre>' + ansiToHtml(data['text/plain'] ?? '') + '</pre>'
  return box
}

function outputNodes(outputs: NotebookOutputLike[]) {
  const box = document.createElement('div')
  renderOutputs({ outputs }, box)
  return box
}

// A run names the source it executed (run.of): outputs of an earlier source are kept and say so.
const staleRun = (cell: NotebookCell) => {
  const of = (cell.run as { of?: unknown } | undefined)?.of
  return cell.cell_type === 'code' && typeof of === 'string' && of !== sourceStamp(String(cell.source ?? ''))
}
// The run record a cell keeps: which run it shows (its kernel and request, the process tree's
// record of it: kernel-runs.ts), when, and the source it ran, when known. Who ran it is never the
// document's word: the Desktop reads it from the run's signed record.
const runRecord = (run: Record<string, unknown> | undefined, source: string | null): NotebookCell['run'] => ({ ...(run ?? {}), ...(typeof source === 'string' && { of: sourceStamp(source) }) })
const namesRun = (run: unknown): run is { pid: string, request: string, at?: number } => {
  const r = run as { pid?: unknown, request?: unknown } | null | undefined
  return typeof r?.pid === 'string' && typeof r?.request === 'string'
}

// The trust answer's key: the run, and what the cell shows now (its outputs and source)
const outputStamps = new WeakMap<object, string>()
function trustKey(cell: NotebookCell | null | undefined): string | null {
  const run = cell?.run
  if (!cell || !namesRun(run)) return null
  const outputs = cell.outputs ?? []
  let stamp = outputStamps.get(outputs)
  if (stamp === undefined) outputStamps.set(outputs, stamp = sourceStamp(JSON.stringify(outputs)))
  return `${run.pid}|${run.request}|${stamp}|${sourceStamp(String(cell.source ?? ''))}`
}

// What the Desktop compares with the run's record: sha256 of the cell's outputs, its stored plots
// read back in (null when one cannot be read), and of its source.
const sha = (text: string) => sha256Hex(new TextEncoder().encode(text))
async function runDigests(cell: NotebookCell) {
  const outputs = await inlineOutputs((cell.outputs ?? []) as Parameters<typeof inlineOutputs>[0], readStored)
  const complete = outputs.every(output => outputFiles(output).length === 0)
  return { outputs: complete ? await sha(replyText(outputs)) : null, source: await sha(String(cell.source ?? '')) }
}

// When the cell ran, with who signed the run and whether its output is what the run printed.
function renderRun(cell: NotebookCell, into: HTMLElement) {
  into.replaceChildren()
  const run = cell.run
  if (cell.cell_type !== 'code' || !run) return
  if (namesRun(run)) {
    const when = typeof run.at === 'number' && Number.isFinite(run.at) ? new Date(run.at) : null
    const text = document.createElement('span')
    text.textContent = 'Ran' + (when ? ' ' + when.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '')
    if (when) text.title = when.toISOString()
    into.append(text, trustBadge(cell))
  }
  if (staleRun(cell)) {
    const stale = document.createElement('span')
    stale.className = 'trust stale'
    stale.dataset.tone = 'warn'
    stale.textContent = 'Output of an earlier version of this cell'
    into.append(stale)
  }
}

// A cell kept beside another because both were edited in the same place at once: keep this one
// (it replaces the other) or discard it.
function renderConflict(cell: NotebookCell, into: HTMLElement) {
  into.replaceChildren()
  into.hidden = !cell.conflict
  if (!cell.conflict) return
  const other = position(cell.conflict.of) + 1
  const text = document.createElement('span')
  text.textContent = other
    ? `Edited at the same time as cell ${other}: both versions are kept.`
    : 'Edited at the same time as a cell since deleted: this version is kept.'
  const keep = document.createElement('button')
  keep.type = 'button'
  keep.textContent = other ? 'Keep this version' : 'Keep'
  keep.onclick = () => resolveConflict(cell.id, true)
  into.append(text, keep)
  if (other) {
    const discard = document.createElement('button')
    discard.type = 'button'
    discard.textContent = 'Discard this version'
    discard.onclick = () => resolveConflict(cell.id, false)
    into.append(discard)
  }
}

function resolveConflict(id: string, keep: boolean) {
  const cell = find(id)
  if (!cell?.conflict || running?.id === id || running?.id === cell.conflict.of) return
  commitAll()
  const { conflict, ...kept } = find(id)!
  const cells = keep
    ? doc.cells.filter(item => item.id !== conflict!.of).map(item => item.id === id ? kept : item)
    : doc.cells.filter(item => item.id !== id)
  selected = keep || !find(conflict!.of) ? id : conflict!.of
  setDoc({ ...doc, cells })
}

function recordTrust(cell: NotebookCell | null | undefined, trust: unknown) {
  const key = trustKey(cell)
  if (!key || !trust || typeof trust !== 'object') return
  const t = trust as Record<string, unknown>
  trusted.set(key, {
    state: String(t.state ?? 'unknown'),
    label: String(t.label ?? 'Not checked'),
    tone: typeof t.tone === 'string' ? t.tone : null,
    detail: typeof t.detail === 'string' ? t.detail : null,
    // who signed the run, as the Desktop read it from the run's record (a published page names them)
    signer: typeof t.signer === 'string' && t.signer ? t.signer : null,
  })
}

// The cells whose run the Desktop read, and whose output is the run's: who signed each.
function runSigners() {
  const signers: Record<string, string> = {}
  for (const cell of doc.cells) {
    const key = trustKey(cell)
    const known = key ? trusted.get(key) : undefined
    if (known?.signer && known.state !== 'differs') signers[cell.id] = known.signer
  }
  return signers
}

// A quiet badge (trustMark) shows a mark; its tooltip and accessible name keep the same words.
function paintTrust(badge: HTMLElement, { state, label, tone = null, detail = null }: NotebookTrust) {
  badge.dataset.state = state
  if (tone) badge.dataset.tone = tone
  badge.title = detail ? label + ' · ' + detail : label
  const symbol = trustMark({ state, tone })
  if (!symbol) { badge.textContent = label; return }
  badge.classList.add('quiet')
  const mark = document.createElement('span')
  mark.setAttribute('aria-hidden', 'true')
  mark.textContent = symbol
  const words = document.createElement('span')
  words.className = 'sr'
  words.textContent = label
  badge.replaceChildren(mark, words)
}

// The Desktop's trust badge for the cell's run (UX2's trustBadge, answered by the host from the
// run's record): who signed it, whether this window ran it, what this browser checked, and whether
// the cell shows what the run printed. Nothing is claimed until it answers.
function trustBadge(cell: NotebookCell) {
  const badge = document.createElement('span')
  badge.className = 'trust'
  const key = trustKey(cell)
  const known = key ? trusted.get(key) : null
  if (known) {
    paintTrust(badge, known)
  } else if (connection && key) {
    paintTrust(badge, TRUST_WAITING)
    askTrust(cell, key)
  } else {
    paintTrust(badge, { state: 'unknown', label: 'Not checked' })
  }
  return badge
}

// Ask the Desktop for the cell's badge (again with `again`, which drops the answer of an ask still out).
function askTrust(cell: NotebookCell, key: string, again = false) {
  if (asked.has(key) && !again) return
  const run = cell.run
  if (!namesRun(run) || !connection) return
  const ask = {}
  asked.set(key, ask)
  const latest = () => asked.get(key) === ask
  runDigests(cell).then(digests => connection!.kernel({ op: 'trust', pid: run.pid, request: run.request, ...digests })).then(
    answer => { if (latest()) recordTrust(cell, answer) },
    () => { if (latest()) trusted.set(key, { state: 'unknown', label: 'Not checked' }) },
  ).finally(() => { if (latest()) asked.delete(key); scheduleRender() })
}

let renderQueued = false
function scheduleRender() {
  if (renderQueued) return
  renderQueued = true
  queueMicrotask(() => { renderQueued = false; render() })
}

const outputArrayIds = new WeakMap<readonly NotebookOutputLike[], number>()
let nextOutputArrayId = 1
function outputsSignature(outputs: readonly NotebookOutputLike[], isLive: boolean): string {
  if (outputs.length === 0) return ''
  let id = outputArrayIds.get(outputs)
  if (id === undefined) outputArrayIds.set(outputs, id = nextOutputArrayId++)
  if (!isLive) return `s:${id}:${outputs.length}`
  const tail = outputs[outputs.length - 1]
  const tailLen = tail?.output_type === 'stream' ? String(tail.text ?? '').length : 0
  return `l:${id}:${outputs.length}:${tailLen}`
}

function renderCompare(cell: NotebookCell, into: HTMLElement) {
  into.replaceChildren()
  const compare = compares.get(cell.id)
  if (!compare) return
  const now = document.createElement('div')
  now.innerHTML = '<h4>Now</h4>'
  now.append(outputNodes(cell.outputs ?? []))
  const then = document.createElement('div')
  then.innerHTML = '<h4></h4>'
  const heading = (then.querySelector('h4') as HTMLElement)
  heading.textContent = compare.label
  if (compare.error) {
    const note = document.createElement('p')
    note.className = 'note warn'
    note.textContent = compare.error
    then.append(note)
  } else then.append(outputNodes(compare.outputs ?? []))
  const close = document.createElement('button')
  close.textContent = 'Close comparison'
  close.onclick = () => closeCompare(cell.id)
  into.append(now, then, close)
}

function renderOutputs(cell: { outputs?: NotebookOutputLike[] }, into: HTMLElement) {
  into.replaceChildren()
  for (const output of cell.outputs ?? []) {
    let node
    if (output.output_type === 'stream') {
      node = document.createElement('pre')
      node.className = 'stream ' + output.name
      node.innerHTML = ansiToHtml(output.text)
    } else if (output.output_type === 'error') {
      node = document.createElement('pre')
      node.className = 'error'
      node.innerHTML = ansiToHtml(output.traceback?.length ? output.traceback.join('\n') : output.ename + ': ' + output.evalue)
    } else {
      node = renderData(output.data ?? {}, output as Parameters<typeof outputFiles>[0])
      if (output.output_type === 'execute_result') node.classList.add('result')
    }
    into.append(node)
  }
}

// Code colours: CSS variables with a light and a dark value, each 4.5:1 on the editor (notebook-theme.ts)
const codeColours = HighlightStyle.define(highlightSpecs(tags) as Parameters<typeof HighlightStyle.define>[0])
// An editor is a text box with a name ("Cell 3 code"), and it is focusable itself: its scroller scrolls
// sideways on a long line, and a scrolling region must be reachable from the keyboard (axe: aria-input-field-name,
// scrollable-region-focusable). The cell's number changes as cells move, so the name sits in a compartment.
const editorNaming = (label: string) => EditorView.contentAttributes.of({ 'aria-label': label, tabindex: '0' })
function nameEditor(cell: NotebookCell, view: NotebookCellView, number: number) {
  const label = editorLabel(cell, number)
  if (!view.editorView || view.editorName === label || !view.naming) return
  view.editorName = label
  view.editorView.dispatch({ effects: view.naming.reconfigure(editorNaming(label)) })
}

// Each cell's editor keeps its text until the cell is left, run or idle;
// only then does the shared document change.
function editorFor(cell: NotebookCell, view: NotebookCellView) {
  let idle: ReturnType<typeof setTimeout> | undefined
  const commitSoon = () => { clearTimeout(idle); idle = setTimeout(() => commit(cell.id), 900) }
  view.naming = new Compartment()
  view.editorName = editorLabel(cell, position(cell.id) + 1)
  return new EditorView({
    parent: view.editor,
    state: EditorState.create({
      doc: String(cell.source ?? ''),
      extensions: [
        view.naming.of(editorNaming(view.editorName)),
        history(), drawSelection(), highlightSpecialChars(), indentOnInput(), bracketMatching(),
        syntaxHighlighting(codeColours),
        ...(cell.cell_type === 'code' ? [python()] : [EditorView.lineWrapping]),
        keymap.of([
          { key: 'Shift-Enter', run: () => { void runAndAdvance(cell.id); return true } },
          { key: 'Mod-Enter', run: () => { void runCell(cell.id); return true } },
          { key: 'Alt-Enter', run: () => { void runCell(cell.id).then(() => insert('code', 1)); return true } },
          { key: 'Escape', run: () => { commit(cell.id); view.editorView?.contentDOM.blur(); return true } },
          indentWithTab, ...defaultKeymap, ...historyKeymap,
        ]),
        EditorView.updateListener.of(update => {
          if (update.docChanged) commitSoon()
          if (update.focusChanged && update.view.hasFocus) select(cell.id, false)
          if (update.focusChanged && !update.view.hasFocus) commit(cell.id)
        }),
        EditorView.theme({ '&': { fontSize: '13px' }, '.cm-content': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' } }),
      ],
    }),
  })
}

const find = (id: string | null | undefined) => doc.cells.find(cell => cell.id === id)
const position = (id: string | null | undefined) => doc.cells.findIndex(cell => cell.id === id)

function setDoc(next: NotebookDoc, { save = true } = {}) {
  doc = ipynbLens.document(next)
  render()
  if (save) notify()
}

function commit(id: string, { save = true } = {}) {
  const view = views.get(id)
  const cell = find(id)
  if (!view?.editorView || !cell) return false
  const text = view.editorView.state.doc.toString()
  if (text === cell.source) return false
  setDoc({ ...doc, cells: doc.cells.map(item => item.id === id ? { ...item, source: text } : item) }, { save })
  return true
}
const commitAll = ({ save = true } = {}) => {
  let changed = false
  for (const id of views.keys()) if (commit(id, { save })) changed = true
  return changed
}

function select(id: string, focus = true) {
  if (!find(id)) return
  selected = id
  for (const [cellId, view] of views) view.el.classList.toggle('selected', cellId === id)
  if (focus) views.get(id)?.el.focus({ preventScroll: false })
}

function markdownView(cell: NotebookCell, view: NotebookCellView) {
  view.rendered.hidden = view.editing
  view.editor.hidden = !view.editing
  if (!view.editing) {
    if (view.lastMarkdownSource !== cell.source) {
      view.lastMarkdownSource = String(cell.source ?? '')
      view.rendered.innerHTML = sanitize(marked.parse(view.lastMarkdownSource || '*Empty text cell. Double-click to write.*', { async: false }))
    }
    view.editorView?.destroy()
    view.editorView = null
  } else if (!view.editorView) {
    view.editorView = editorFor(cell, view)
    view.editorView.focus()
  }
}

function cellView(cell: NotebookCell): NotebookCellView {
  const el = document.createElement('section')
  el.className = 'cell'
  el.tabIndex = -1
  el.dataset.id = cell.id
  el.innerHTML = '<div class="prompt"></div><div class="body"><div class="editor"></div><div class="rendered"></div>' +
    '<div class="conflict" role="status" hidden></div><div class="ran"></div><div class="outputs"></div><div class="note" role="status"></div><div class="compare"></div></div>' +
    '<div class="cell-tools" role="toolbar" aria-label="Cell actions">' +
    '<button type="button" data-cell="up" title="Move cell up" aria-label="Move cell up">↑</button>' +
    '<button type="button" data-cell="down" title="Move cell down" aria-label="Move cell down">↓</button>' +
    '<select data-cell="type" aria-label="Cell type" title="Cell type (M: text, Y: code)"><option value="code">Code</option><option value="markdown">Text</option><option value="raw">Raw</option></select>' +
    '<button type="button" data-cell="link" class="cell-link" title="Copy link to this cell" aria-label="Copy link to this cell">Link</button>' +
    '<button type="button" data-cell="delete" title="Delete cell" aria-label="Delete cell">✕</button></div>'
  const tools = el.querySelector('.cell-tools') as HTMLElement
  const view: NotebookCellView = {
    el,
    prompt: el.querySelector('.prompt') as HTMLElement,
    editor: el.querySelector('.editor') as HTMLElement,
    rendered: el.querySelector('.rendered') as HTMLElement,
    outputs: el.querySelector('.outputs') as HTMLElement,
    note: el.querySelector('.note') as HTMLElement,
    ran: el.querySelector('.ran') as HTMLElement,
    compare: el.querySelector('.compare') as HTMLElement,
    conflict: el.querySelector('.conflict') as HTMLElement,
    tool: name => tools.querySelector(`[data-cell="${name}"]`) as HTMLButtonElement & HTMLSelectElement,
    editing: false,
    editorView: null,
    type: cell.cell_type,
  }
  // The cell's own actions act on it; pressing one does not move focus into its editor
  tools.addEventListener('mousedown', event => event.stopPropagation())
  tools.addEventListener('click', event => {
    const act = (event.target as Element).closest?.('button[data-cell]')?.getAttribute('data-cell')
    if (!act) return
    if (act === 'link') {
      // The Desktop builds the cell's link, copies it and says so.
      try { connection!.link(cell.id) } catch (error) { note(cell.id, 'No link: ' + ((error as Partial<Error> | undefined)?.message ?? error), 'warn') }
      return
    }
    select(cell.id, false)
    if (act === 'up' || act === 'down') {
      move(act === 'up' ? -1 : 1)
      // The cell moved in the page; keep focus on the same control while it still applies
      const again = views.get(cell.id)?.tool(act)
      if (again && !again.disabled) again.focus(); else views.get(cell.id)?.el.focus()
    } else if (act === 'delete') {
      remove()
      if (selected) views.get(selected)?.el.focus()
    }
  })
  view.tool('type').addEventListener('change', event => { select(cell.id, false); changeType((event.target as HTMLSelectElement).value) })
  el.addEventListener('mousedown', () => select(cell.id, false))
  view.rendered.addEventListener('dblclick', () => { view.editing = true; const c = find(cell.id); if (c) markdownView(c, view) })
  return view
}

function remoteRunner() {
  const r = peerStatus?.running
  return r && !r.mine && typeof r.by === 'string' ? r : null
}

function remoteRunningFor(cellId: string) {
  const r = remoteRunner()
  return r && r.cell === cellId && running?.id !== cellId ? r : null
}

function waitForDocUpdate(timeoutMs = 1200) {
  return new Promise(resolve => {
    const onUpdate = () => { clearTimeout(timer); docWaiters.delete(onUpdate); resolve(true) }
    const timer = setTimeout(() => { docWaiters.delete(onUpdate); resolve(false) }, timeoutMs)
    docWaiters.add(onUpdate)
  })
}

function syncPeerElapsedTimer() {
  const r = remoteRunner()
  if (r && !peerElapsedTimer) {
    peerElapsedTimer = setInterval(() => {
      const cur = remoteRunner()
      if (!cur) { clearInterval(peerElapsedTimer); peerElapsedTimer = undefined; return }
      if (cur.cell) {
        const c = find(cur.cell), v = views.get(cur.cell)
        if (c && v) updateView(c, v)
      }
      renderKernel()
    }, 1000)
  } else if (!r && peerElapsedTimer) {
    clearInterval(peerElapsedTimer)
    peerElapsedTimer = undefined
  }
}

function drainQueueIfIdle() {
  if (running || continuing || remoteRunner() || queue.length === 0) return
  clearTimeout(peerDrainTimer)
  peerDrainTimer = undefined
  const next = queue.shift()
  if (!next) return
  if (peerQueuedNotes.delete(next)) notes.delete(next)
  void execute(next, rewound ? 'restore' : 'run')
}

function updateView(cell: NotebookCell, view: NotebookCellView, index = position(cell.id)) {
  if (view.type !== cell.cell_type) {
    view.editorView?.destroy()
    view.editorView = null
    view.type = cell.cell_type
    view.editing = false
  }
  const isLocalRunning = running?.id === cell.id
  const remoteRun = remoteRunningFor(cell.id)
  const isRunning = isLocalRunning || Boolean(remoteRun)
  const isQueued = queue.includes(cell.id)
  view.el.className = 'cell ' + cell.cell_type + (cell.id === selected ? ' selected' : '') + (isRunning ? ' running' : '') +
    (remoteRun ? ' peer-running' : '') + (isQueued ? ' queued' : '') + (cell.id === revealed ? ' revealed' : '')
  // Named for screen readers; the [n]: prompt is visual only
  const number = index + 1
  view.el.dataset.cellNumber = String(number)
  view.tool('up').disabled = number <= 1
  view.tool('down').disabled = number >= doc.cells.length
  view.tool('delete').disabled = isLocalRunning
  view.tool('type').disabled = isLocalRunning
  if (view.tool('type').value !== cell.cell_type) view.tool('type').value = cell.cell_type
  view.tool('link').hidden = typeof connection?.link !== 'function'
  view.el.setAttribute('aria-label', cellLabel(cell, number, { running: isRunning, queued: isQueued }))
  view.el.setAttribute('aria-busy', String(isRunning))
  view.prompt.setAttribute('aria-hidden', 'true')
  view.outputs.setAttribute('role', 'group')
  view.outputs.setAttribute('aria-label', outputsLabel(number, cell.outputs?.length ?? 0))
  if (cell.cell_type === 'markdown') markdownView(cell, view)
  else {
    view.rendered.hidden = true
    view.editor.hidden = false
    if (!view.editorView) view.editorView = editorFor(cell, view)
    else if (view.editorView.state.doc.toString() !== cell.source && !view.editorView.hasFocus) {
      view.editorView.dispatch({ changes: { from: 0, to: view.editorView.state.doc.length, insert: String(cell.source ?? '') } })
    }
  }
  nameEditor(cell, view, number)
  view.prompt.textContent = cell.cell_type !== 'code' ? '' :
    isRunning || isQueued ? '[*]:' : '[' + (cell.execution_count ?? ' ') + ']:'
  if (cell.cell_type === 'code') {
    const live = liveStreams.get(cell.id)
    const activeOutputs = live ?? (cell.outputs ?? [])
    const outputsKey = outputsSignature(activeOutputs, Boolean(live))
    if (view.lastOutputsKey !== outputsKey) {
      view.lastOutputsKey = outputsKey
      renderOutputs({ outputs: activeOutputs }, view.outputs)
      for (const box of view.outputs.querySelectorAll('.rich')) keyboardScroll(box, outputsLabel(number, 1) + ', scrollable')
    }
    if (live) view.outputs.classList.add('streaming')
    else view.outputs.classList.remove('streaming')
  } else {
    view.outputs.classList.remove('streaming')
    if (view.lastOutputsKey !== null) {
      view.lastOutputsKey = null
      view.outputs.replaceChildren()
    }
  }
  const runMeta = cell.run ?? null
  const key = trustKey(cell)
  const trustState = key ? (trusted.get(key) ?? null) : null
  const runKey = runMeta ? `${key ?? ''}|${runMeta.at ?? ''}|${trustState?.state ?? ''}|${trustState?.label ?? ''}|${staleRun(cell)}` : ''
  if (view.lastRunKey !== runKey) {
    view.lastRunKey = runKey
    renderRun(cell, view.ran)
  }
  const conflictKey = cell.conflict ? cell.conflict.of + '|' + position(cell.conflict.of) : ''
  if (view.lastConflictKey !== conflictKey) {
    view.lastConflictKey = conflictKey
    renderConflict(cell, view.conflict)
  }
  const compare = compares.get(cell.id) ?? null
  if (view.lastCompareRef !== compare) {
    view.lastCompareRef = compare
    renderCompare(cell, view.compare)
  }
  const cellNote = notes.get(cell.id)
  if (cellNote) {
    view.note.className = 'note' + (cellNote.kind ? ' ' + cellNote.kind : '')
    if (cellNote.kind === 'running' && cellNote.text) {
      view.note.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>' + escape(cellNote.text) + '</span>'
    } else {
      view.note.textContent = cellNote.text ?? ''
    }
  } else if (remoteRun) {
    const elapsed = typeof remoteRun.at === 'number' && Number.isFinite(remoteRun.at) ? formatElapsed(remoteRun.at) : ''
    const verb = remoteRun.starting ? 'is starting Python & running this cell…' : 'is running this cell…'
    view.note.className = 'note running'
    view.note.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>' + escape(`${remoteRun.by} ${verb}${elapsed}`) + '</span>'
  } else {
    view.note.className = 'note'
    view.note.textContent = ''
  }
}

function render() {
  const container = $('#cells')
  for (const [id, view] of views) {
    if (!find(id)) { view.editorView?.destroy(); view.el.remove(); views.delete(id) }
  }
  doc.cells.forEach((cell, index) => {
    let view = views.get(cell.id)
    if (!view) views.set(cell.id, view = cellView(cell))
    if (container.children[index] !== view.el) container.insertBefore(view.el, container.children[index] ?? null)
    updateView(cell, view, index)
  })
  if (!find(selected)) selected = doc.cells[0]?.id ?? null
  renderKernel()
}

// A rich output wider than its cell (a table) scrolls sideways: a keyboard reaches it only if it can take focus
function scrollableOutputs() {
  doc.cells.forEach((cell, index) => {
    const view = views.get(cell.id)
    if (!view) return
    for (const box of view.outputs.querySelectorAll('.rich')) keyboardScroll(box, outputsLabel(index + 1, 1) + ', scrollable')
  })
}

function formatElapsed(startedAt: number) {
  const secs = Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
  return secs > 0 ? ` (${secs}s)` : ''
}

// What the last run did to the kernel ("forked for this notebook"): said on the kernel line for a
// moment instead of in the cell's outputs, which hold only what the code produced.
let kernelNotice = ''
let kernelNoticeTimer: ReturnType<typeof setTimeout> | undefined
function setKernelNotice(text: string) {
  clearTimeout(kernelNoticeTimer)
  kernelNotice = text
  if (text) kernelNoticeTimer = setTimeout(() => { kernelNotice = ''; renderKernel() }, 8000)
}

// The kernel line says what the kernel is doing in a few words; its ⓘ opens the details in plain
// words (runs, where it came from, who else is here). The raw process id, state and fork source stay
// out of the text: they are the tooltip, the data-pid/-step attributes and the "Copy process id" action.
function renderKernel() {
  const kernel = doc.kernel
  const line = $('#kernel')
  const activity = peerActivityText(peerStatus, doc.cells)
  const remoteBusy = Boolean(remoteRunner() || peerStatus?.coprocessing)
  const isBusy = Boolean(running || continuing || remoteBusy)
  line.classList.toggle('running', isBusy)
  const { summary, details, debug, state } = kernelLine(kernel, {
    running: Boolean(running), cellNumber: running ? position(running.id) + 1 : 0,
    elapsed: running ? formatElapsed(running.startedAt) : '', rewound, activity,
    viewers: peers.map(p => p?.label), notice: kernelNotice,
  })
  line.dataset.state = isBusy ? 'running' : state
  for (const [key, value] of [['pid', kernel?.pid], ['step', kernel?.step], ['forkedFrom', kernel?.forkedFrom?.pid]] as const) {
    if (value != null && value !== '') line.dataset[key] = String(value); else delete line.dataset[key]
  }
  line.title = [details || summary, debug].filter(Boolean).join('\n')
  line.innerHTML = (isBusy ? '<span class="spinner" aria-hidden="true"></span>' : '') + '<span>' + escape(summary) + '</span>' +
    (!isBusy && kernel ? '<span class="dot" aria-hidden="true">●</span>' : '')
  const info = $('#kernel-info'), more = $('#kernel-more'), facts = $('#kernel-facts'), copy = $('#kernel-copy')
  info.hidden = !details
  if (facts.textContent !== details) facts.textContent = details
  facts.title = debug
  copy.hidden = !kernel?.pid
  copy.title = debug ? 'Copy the kernel\'s process id for debugging: ' + debug : ''
  if (!details && !more.hidden) { more.hidden = true; info.setAttribute('aria-expanded', 'false') }
  // ▶ Run becomes ■ Stop while this window runs a cell or has cells waiting to run
  const busyHere = Boolean(running || queue.length > 0)
  const run = $('[data-act="run"]'), stop = $('[data-act="interrupt"]')
  if (run.hidden !== busyHere) {
    const hadFocus = document.activeElement === (busyHere ? run : stop)
    run.hidden = busyHere
    stop.hidden = !busyHere
    if (hadFocus) (busyHere ? stop : run).focus()
  }
}

// Copy the kernel's raw process id (for debugging); a frame without clipboard access falls back to a selection copy.
async function copyProcessId() {
  const pid = doc.kernel?.pid
  const button = $('#kernel-copy')
  if (!pid) return
  let copied = false
  try { await navigator.clipboard.writeText(pid); copied = true } catch {
    const field = document.createElement('textarea')
    field.value = pid
    field.setAttribute('readonly', '')
    field.style.cssText = 'position:fixed;opacity:0'
    document.body.append(field)
    field.select()
    try { copied = document.execCommand('copy') } catch {}
    field.remove()
  }
  button.textContent = copied ? 'Copied' : 'Could not copy'
  setTimeout(() => { button.textContent = 'Copy process id' }, 1500)
}

function banner(text: string, actions: [string, () => void][] = []) {
  const box = $('#banner')
  box.hidden = !text
  box.replaceChildren()
  if (!text) return
  const message = document.createElement('span')
  message.textContent = text
  box.append(message)
  for (const [label, act] of actions) {
    const button = document.createElement('button')
    button.textContent = label
    button.onclick = () => { banner(''); act() }
    box.append(button)
  }
}

function note(id: string, text: string, kind = '') {
  if (text) notes.set(id, { text, kind }); else notes.delete(id)
  const cell = find(id), view = views.get(id)
  if (cell && view) updateView(cell, view)
}

function enqueueCell(id: string): Promise<boolean> {
  if (!queue.includes(id)) queue.push(id)
  return new Promise(resolve => {
    const prev = queued.get(id)
    queued.set(id, ok => { prev?.(ok); resolve(ok) })
  })
}

function clearPeerQueuedNotes() {
  for (const id of peerQueuedNotes) notes.delete(id)
  peerQueuedNotes.clear()
}

async function runCell(id: string, intent = rewound ? 'restore' : 'run', { maxQuanta = 1, unsavedEdits: preDirty = false } = {}): Promise<boolean> {
  const initialCell = find(id)
  if (!initialCell) return false
  if (initialCell.cell_type === 'markdown') {
    commitAll()
    const cell = find(id)
    const view = views.get(id)
    if (cell && view) { view.editing = false; markdownView(cell, view) }
    return true
  }
  if (initialCell.cell_type !== 'code') { commitAll(); return true }
  // Coalesce pending cell edits with the post-run document save so Shift+Enter after typing
  // triggers one Desktop save instead of two back-to-back notebook serializations.
  const unsavedEdits = commitAll({ save: false }) || preDirty
  if (running) {
    if (unsavedEdits) notify()
    const pending = enqueueCell(id)
    render()
    return pending
  }
  // If another peer is visibly running a cell right now, avoid a colliding Wasm execution:
  // wait for the same cell to finish, or queue a different cell to run on the updated kernel.
  const peer = remoteRunner()
  if (peer && intent === 'run') {
    if (unsavedEdits) notify()
    if (peer.cell === id) {
      const view = views.get(id)
      if (view) updateView(initialCell, view)
      renderKernel()
      return true
    }
    const pending = enqueueCell(id)
    peerQueuedNotes.add(id)
    note(id, `Queued — waiting for ${peer.by} to finish…`)
    render()
    return pending
  }
  return execute(id, intent, { maxQuanta, unsavedEdits })
}
const queued = new Map<string, (ok: boolean) => void>()

async function continueSharedKernel() {
  if (!connection || !doc.kernel?.pid || running || continuing) return
  continuing = true
  banner('')
  renderKernel()
  try {
    const result = await connection.kernel({ op: 'continue', pid: doc.kernel.pid, maxQuanta: MULTI_STEP_QUANTA }, {
      onProgress: progress => {
        peerStatus = { ...(peerStatus ?? {}), state: 'yielded', step: progress?.step ?? peerStatus?.step }
        renderKernel()
      },
    })
    if (result?.kernel) {
      const nextKernel = { ...doc.kernel, ...result.kernel }
      const reply = result.reply
      const cellId = result.cell ?? null
      const nextCells = reply && cellId
        ? doc.cells.map(item => item.id === cellId
          ? { ...item, outputs: reply.outputs, execution_count: reply.executionCount, run: runRecord(result.run, null) } : item)
        : doc.cells
      const ran = cellId ? nextCells.find(item => item.id === cellId) : null
      if (ran) recordTrust(ran, result.trust)
      const isEditing = Boolean(document.activeElement?.closest?.('.cm-editor'))
      if (!isEditing) {
        const advanceTo = nextCellAfterFreshRun(doc.cells, nextCells, selected)
        if (advanceTo) selected = advanceTo
      }
      setDoc({
        ...doc,
        kernel: nextKernel,
        ...(reply && cellId ? { cells: nextCells } : {}),
      })
    }
    peerStatus = null
    renderKernel()
  } catch (error) {
    banner('Could not continue the shared kernel: ' + ((error as Partial<Error> | undefined)?.message ?? error))
  } finally {
    continuing = false
    renderKernel()
  }
}

function applyLiveStreams(cellId: string, streams: { name?: string, text?: string }[]) {
  if (!cellId) return
  if (Array.isArray(streams) && streams.length > 0) {
    liveStreams.set(cellId, streams.map(s => ({ output_type: 'stream', name: s.name === 'stderr' ? 'stderr' : 'stdout', text: String(s.text ?? '') })))
  } else {
    liveStreams.delete(cellId)
  }
  const cell = find(cellId), view = views.get(cellId)
  if (cell && view) updateView(cell, view)
}

function applyKernelStatus(status: (KernelStatus & { streams?: { name?: string, text?: string }[], activeCell?: string }) | null | undefined) {
  // What the Desktop's browser checked changed: each badge held is asked for again, and stays as it was until it answers
  const epoch = trustEpochOf(status, trustEpoch)
  trustEpoch = epoch.epoch
  if (epoch.moved && connection) for (const cell of doc.cells) { const key = trustKey(cell); if (key && trusted.has(key)) askTrust(cell, key, true) }
  const prevRemote = remoteRunner()
  const prevRemoteCell = prevRemote?.cell ?? null
  peerStatus = status ?? null
  const nextRemote = remoteRunner()
  const nextRemoteCell = nextRemote?.cell ?? null
  syncPeerElapsedTimer()
  if (status?.streams?.length && status.activeCell) {
    applyLiveStreams(status.activeCell, status.streams)
  } else if (!running && (status?.state === 'idle' || status?.state === 'ended')) {
    if (liveStreams.size > 0) {
      liveStreams.clear()
      render()
    }
  }
  // Update affected cell views immediately when a peer starts, switches, or finishes a cell run.
  for (const cellId of new Set([prevRemoteCell, nextRemoteCell].filter((id): id is string => Boolean(id)))) {
    const cell = find(cellId), view = views.get(cellId)
    if (cell && view) updateView(cell, view)
  }
  renderKernel()
  // When a peer finishes running, wait briefly for their notebook checkpoint to land via load(),
  // then automatically run any cells this user queued behind them.
  if (prevRemote && !nextRemote && !running && !continuing && queue.length > 0) {
    clearTimeout(peerDrainTimer)
    peerDrainTimer = setTimeout(() => { peerDrainTimer = undefined; drainQueueIfIdle() }, 650)
  }
  if (running || continuing) return
  if (status?.coprocessing) {
    banner('')
  } else if (status?.canContinue) {
    banner(`The shared kernel paused mid-computation at state ${status.step ?? '?'}. Any peer can continue it.`, [
      ['Continue computation', () => void continueSharedKernel()],
    ])
  } else if (status?.waitingForOtherOwner) {
    const what = status.waiting ? ` to fetch ${status.waiting}` : ' to approve a network fetch'
    const targetId = selected ?? doc.cells.find(c => c.cell_type === 'code')?.id
    banner(`Waiting for the kernel owner's browser${what}. If they are offline, fork onto your own kernel.`,
      targetId ? [['Fork & run on my kernel', () => void runCell(targetId, 'restore')]] : [])
  }
}

async function refreshKernelStatus() {
  if (!connection || statusUnsupported || running || continuing || !doc.kernel?.pid) return
  if (typeof document !== 'undefined' && document.hidden) return
  try {
    applyKernelStatus(await connection.kernel({ op: 'status', pid: doc.kernel.pid }) as unknown as Parameters<typeof applyKernelStatus>[0])
  } catch (error) {
    if ((error as { code?: string } | undefined)?.code === 'kernel:invalid_request') statusUnsupported = true
  }
}

async function execute(id: string, intent: string, { maxQuanta = 1, unsavedEdits = false, autoRetried = false } = {}): Promise<boolean> {
  const stop = new AbortController()
  const baseStage = doc.kernel ? 'Running cell…' : 'Starting Python kernel…'
  const startCell = find(id)
  const startedKernel = doc.kernel
  const startedSource = startCell?.source ?? ''
  const startedRun = startCell?.run?.request ?? null
  const startedExecCount = startCell?.execution_count ?? null
  const peerRanSameCell = () => {
    const cur = find(id)
    if (!cur || cur.source !== startedSource) return null
    const ran = cur.run?.request ?? null
    if (ran && ran !== startedRun) return cur.run
    if (cur.execution_count !== startedExecCount && cur.execution_count != null) return cur.run ?? {}
    return null
  }
  clearTimeout(peerDrainTimer)
  peerDrainTimer = undefined
  peerQueuedNotes.delete(id)
  setKernelNotice('')
  running = { id, stop, startedAt: Date.now(), stage: baseStage, progressMsg: '' }
  peerStatus = null
  syncPeerElapsedTimer()
  const paintRunning = () => {
    if (!running || running.id !== id) return
    const msg = running.progressMsg || running.stage
    note(id, msg + formatElapsed(running.startedAt), 'running')
    renderKernel()
  }
  note(id, baseStage, 'running')
  banner('')
  render()
  const elapsedTimer = setInterval(paintRunning, 1000)
  let ok = false
  let renderedDone = false
  let retryOnLatest: { intent: string, maxQuanta: number } | null = null // { intent, maxQuanta }
  try {
    if (!connection) throw Object.assign(Error('This notebook is not open in a Desktop window, so it has no kernel.'), { code: 'kernel:none' })
    const cell = find(id)!
    const request = { op: 'execute', cell: id, source: cell.source, named: doc.kernel ?? null, intent, stream: true, ...(maxQuanta > 1 && { maxQuanta }) }
    const result = await connection.kernel(request,
      {
        signal: stop.signal,
        onProgress: progress => {
          const text = progressText(progress)
          if (running && running.id === id) {
            if (text) running.progressMsg = text
            paintRunning()
          }
          if (Array.isArray(progress?.streams) && progress.streams.length > 0) {
            applyLiveStreams(id, progress.streams)
          }
          if (progress?.waitingForOtherOwner) {
            const what = progress.waiting ? ` to fetch ${progress.waiting}` : ' to approve a network fetch'
            banner(`Waiting for the kernel owner's browser${what}. If they are offline, fork this kernel to run on your own.`, [
              ['Fork & run on my kernel', () => { interrupt(); void runCell(id, 'restore') }],
            ])
          }
        },
      })
    const { reply, kernel, decision, requeued, run, fetches, trust } = result
    // Simultaneous first run: another peer initialized the shared kernel while we were starting.
    // Keep the peer's kernel instead of overwriting doc.kernel with a competing PID.
    if (!startedKernel && doc.kernel && kernel?.pid && doc.kernel.pid !== kernel.pid) {
      const already = peerRanSameCell()
      if (already) {
        if (unsavedEdits) notify()
        note(id, 'Another run of this cell came first.')
        ok = true
      } else if (!autoRetried) {
        note(id, 'Another run started the kernel first — running on it…', 'running')
        retryOnLatest = { intent: 'run', maxQuanta }
      } else {
        rewound = false
        const ranCell = (item: NotebookCell): NotebookCell => ({ ...item, outputs: reply.outputs, execution_count: reply.executionCount, run: runRecord(run, String(request.source ?? '')) })
        if (find(id)) recordTrust(ranCell(find(id)!), trust)
        clearInterval(elapsedTimer)
        liveStreams.delete(id)
        running = null
        notes.delete(id)
        setDoc({ ...doc, kernel, cells: doc.cells.map(item => item.id === id ? ranCell(item) : item) })
        renderedDone = true
        ok = reply.status === 'ok'
      }
    } else {
      rewound = false
      // Seed trust badge and final note BEFORE setDoc so everything paints in one DOM pass with zero follow-up trust RPC.
      const ranCell = (item: NotebookCell): NotebookCell => ({ ...item, outputs: reply.outputs, execution_count: reply.executionCount, run: runRecord(run, String(request.source ?? '')) })
      if (find(id)) recordTrust(ranCell(find(id)!), trust)
      clearInterval(elapsedTimer)
      liveStreams.delete(id)
      running = null
      const installed = installResult(reply.outputs, fetches)
      let finalNote = ''
      // Starting, forking or restoring the kernel is news about the kernel, not output of this cell
      setKernelNotice(decision === 'spawn' ? 'started for this notebook'
        : decision === 'fork' ? (intent === 'restore' ? 'restored to this point' : 'forked for this notebook') : '')
      if (stop.signal.aborted) finalNote = 'The cell finished before the interrupt reached the kernel.'
      else if (installed) finalNote = installed
      else if (requeued) finalNote = 'Ran on the current kernel, after the runs accepted before it.'
      if (finalNote) notes.set(id, { text: finalNote, kind: '' }); else notes.delete(id)
      setDoc({ ...doc, kernel, cells: doc.cells.map(item => item.id === id ? ranCell(item) : item) })
      renderedDone = true
      ok = reply.status === 'ok'
    }
  } catch (caught) {
    const error = (caught as Error & { code?: string, head?: { pid?: string, step: number } })
    if (unsavedEdits) notify()
    if (error.code === 'kernel:stale') {
      if (!rewound && intent === 'run' && !stop.signal.aborted) {
        // Wait briefly for the winning peer's notebook checkpoint to arrive so we don't save on a stale doc.
        if (doc.kernel?.step === startedKernel?.step && doc.kernel?.pid === startedKernel?.pid) {
          await waitForDocUpdate(1200)
        }
        const already = peerRanSameCell()
        if (already) {
          note(id, 'Another run of this cell came first.')
          ok = true
        } else if (!autoRetried) {
          const synced = Boolean(doc.kernel && (!error.head || (doc.kernel.pid === error.head.pid && (doc.kernel.step ?? 0) >= error.head.step)))
          note(id, 'Another run finished first — running on the latest kernel…', 'running')
          retryOnLatest = { intent: synced ? 'run' : 'run-anyway', maxQuanta }
        } else {
          note(id, 'Not run: the kernel moved on.', 'warn')
          banner('The kernel has moved on since this notebook\'s outputs: another run was accepted first, or this is an earlier point.', [
            ['Run anyway on the current kernel', () => void runCell(id, 'run-anyway')],
            ['Restore the kernel to this point', () => void runCell(id, 'restore')],
          ])
        }
      } else {
        note(id, 'Not run: the kernel moved on.', 'warn')
        banner('The kernel has moved on since this notebook\'s outputs: another run was accepted first, or this is an earlier point.', [
          ['Run anyway on the current kernel', () => void runCell(id, 'run-anyway')],
          ['Restore the kernel to this point', () => void runCell(id, 'restore')],
        ])
      }
    } else if (error.code === 'kernel:budget') {
      note(id, error.message, 'warn')
      banner('This cell needs more than one fuel step. Run it cooperatively so its progress checkpoints for peers.', [
        [`Run cooperatively (${MULTI_STEP_QUANTA} steps)`, () => void runCell(id, intent, { maxQuanta: MULTI_STEP_QUANTA })],
      ])
    } else if (error.code === 'kernel:no_program') {
      note(id, 'Not run.', 'warn')
      banner(error.message + ' The notebook stays editable and shareable.')
    } else note(id, error.message, error.code === 'kernel:interrupted' ? 'warn' : 'error')
  } finally {
    clearInterval(elapsedTimer)
    liveStreams.delete(id)
    running = null
    if (retryOnLatest && !stop.signal.aborted) {
      ok = await execute(id, retryOnLatest.intent, { maxQuanta: retryOnLatest.maxQuanta, unsavedEdits, autoRetried: true })
    } else {
      if (!renderedDone) render()
      queued.get(id)?.(ok)
      queued.delete(id)
      drainQueueIfIdle()
    }
  }
  return ok
}

// Closing a comparison ends its kernel fork; comparing again forks anew.
async function closeCompare(id: string) {
  compares.delete(id)
  render()
  if (!connection) return
  try {
    await connection.kernel({ op: 'end-as-of', cell: id })
  } catch (error) {
    note(id, 'The comparison\'s kernel could not be ended: ' + ((error as Partial<Error> | undefined)?.message ?? error), 'warn')
  }
}

// Run the cell against a fork of the kernel as it was AS_OF_MINUTES ago, beside the present one,
// which it does not touch. The result is shown, not saved.
async function runAsOf(id: string) {
  commitAll()
  const cell = find(id)
  if (!cell || cell.cell_type !== 'code') return
  if (!connection || !doc.kernel) {
    compares.set(id, { label: AS_OF_MINUTES + ' minutes ago', error: doc.kernel ? 'This notebook is not open in a Desktop window.' : 'This notebook has no kernel yet: run a cell first.' })
    return render()
  }
  compares.set(id, { label: 'As of ' + AS_OF_MINUTES + ' minutes ago', outputs: [{ output_type: 'stream', name: 'stdout', text: 'Forking the kernel…' }] })
  render()
  try {
    const result = await connection.kernel({ op: 'execute-as-of', cell: id, source: cell.source, named: doc.kernel, minutesAgo: AS_OF_MINUTES })
    const at = new Date(result.point!.timeMs)
    compares.set(id, { label: 'As of ' + at.toLocaleTimeString([], { timeStyle: 'short' }) + ' (kernel state ' + result.point!.step + ', a fork)',
      outputs: result.reply.outputs })
  } catch (error) {
    compares.set(id, { label: 'As of ' + AS_OF_MINUTES + ' minutes ago', error: (error as Partial<Error> | undefined)?.message ?? String(error) })
  }
  render()
}

// A stored plot's bytes, read once from the drive (inlineOutputs' `read`), or null.
async function readStored(path: string) {
  const found = doc.cells.flatMap(item => item.outputs ?? []).flatMap(output => outputFiles(output as Parameters<typeof outputFiles>[0])).find(([, ref]) => ref.path === path)
  if (!found) return null
  const [mime, ref] = found
  let value = stored.get(ref.sha256)
  if (value === undefined && connection) value = (await connection.kernel({ op: 'output', mime, ...ref }).catch(() => ({ value: undefined }))).value
  if (typeof value !== 'string') return null
  stored.set(ref.sha256, value)
  return mime === 'image/svg+xml' ? new TextEncoder().encode(value) : Uint8Array.from(atob(value), c => c.charCodeAt(0))
}

// The notebook with its stored plots read back in, for a file that leaves the Desktop.
async function withStoredOutputs() {
  commitAll()
  const cells: typeof doc.cells = []
  for (const cell of doc.cells) cells.push(cell.outputs ? { ...cell, outputs: await inlineOutputs(cell.outputs as Parameters<typeof inlineOutputs>[0], readStored) } : cell)
  return { ...doc, cells }
}

// A static page of the notebook, plots included, downloaded as one HTML file.
async function publish() {
  const html = notebookPageHtml(await withStoredOutputs(), {
    title: 'Explore the notebook', publishedAt: Date.now(), signers: runSigners(),
    markdown: (text: string) => marked.parse(text, { async: false }), sanitize,
  })
  download('explore.html', html, 'text/html')
}

async function runAndAdvance(id: string) {
  const index = position(id)
  const cell = find(id)
  // Coalesce pending source edits before moving focus off the editor so blur does not trigger a separate save.
  const unsavedEdits = cell?.cell_type === 'code' ? commitAll({ save: false }) : false
  const next = doc.cells[index + 1]
  if (next) select(next.id)
  else insert('code', 1)
  return runCell(id, undefined, { unsavedEdits })
}

async function runAll() {
  commitAll()
  for (const cell of doc.cells) {
    if (cell.cell_type !== 'code') continue
    if (!await runCell(cell.id)) break
  }
}

function interrupt() {
  if (!running && queue.length === 0) return
  clearTimeout(peerDrainTimer)
  peerDrainTimer = undefined
  queue.length = 0
  clearPeerQueuedNotes()
  for (const [id, resolve] of queued) { resolve(false); queued.delete(id) }
  if (!running) { render(); return }
  note(running.id, 'Interrupting…', 'warn')
  running.stop.abort()
}

function insert(type: 'code' | 'markdown', offset: number) {
  commitAll()
  const id = newId()
  const cell: NotebookCell = type === 'code'
    ? { id, cell_type: 'code', source: '', metadata: {}, outputs: [], execution_count: null }
    : { id, cell_type: 'markdown', source: '', metadata: {} }
  const cells = [...doc.cells]
  const at = selected ? position(selected) + offset : cells.length
  cells.splice(Math.max(0, at), 0, cell)
  selected = id
  setDoc({ ...doc, cells })
  const view = views.get(id)!
  if (type === 'markdown') { view.editing = true; markdownView(find(id)!, view) } else view.editorView?.focus()
}

function move(delta: number) {
  commitAll()
  const index = position(selected)
  const target = index + delta
  if (index < 0 || target < 0 || target >= doc.cells.length) return
  const cells = [...doc.cells]
  // The moved cell alone takes a new order key, between its new neighbours (the lens places it)
  const [moved] = cells.splice(index, 1)
  if (!moved) return
  const { order, ...cell } = moved
  cells.splice(target, 0, cell)
  setDoc({ ...doc, cells })
}

function remove() {
  if (!selected || running?.id === selected) return
  commitAll()
  const removedId = selected
  const qIndex = queue.indexOf(removedId)
  if (qIndex >= 0) queue.splice(qIndex, 1)
  if (peerQueuedNotes.delete(removedId)) notes.delete(removedId)
  if (queued.has(removedId)) { queued.get(removedId)?.(false); queued.delete(removedId) }
  const index = position(removedId)
  const cells = doc.cells.filter(cell => cell.id !== removedId)
  selected = cells[Math.min(index, cells.length - 1)]?.id ?? null
  setDoc({ ...doc, cells })
}

function changeType(type: string) {
  const cell = find(selected)
  if (!cell || cell.cell_type === type || running?.id === cell.id) return
  commitAll()
  const { outputs, execution_count, attachments, ...rest } = find(selected)!
  setDoc({ ...doc, cells: doc.cells.map(item => item.id === selected
    ? type === 'code' ? { ...rest, cell_type: type, outputs: [], execution_count: null } : { ...rest, cell_type: type } : item) })
}

function download(name: string, text: string, type: string) {
  const link = document.createElement('a')
  link.download = name
  link.href = 'data:' + type + ';charset=utf-8,' + encodeURIComponent(text)
  link.click()
}

function load(next: unknown) {
  const incoming: NotebookDoc = fromIpynb(next)
  const before = doc.kernel, after = incoming.kernel
  // Choosing an earlier point names an older state of the same kernel: the
  // next run restores it. A peer's newer run moves forward and clears this.
  const kernelMoved = Boolean(after && (!before || after.pid !== before.pid || after.step !== before.step))
  if (before && after && before.pid === after.pid) rewound = (after.step ?? 0) < (before.step ?? 0) || (rewound && after.step === before.step)
  else if (after?.pid !== before?.pid) rewound = false
  // Advance the selected cell cursor together when a cell was freshly run, without stealing active editor focus.
  const isEditing = Boolean(document.activeElement?.closest?.('.cm-editor'))
  if (!isEditing) {
    const advanceTo = nextCellAfterFreshRun(doc.cells, incoming.cells, selected)
    if (advanceTo) selected = advanceTo
  }
  if (kernelMoved && peerStatus?.running && !peerStatus.running.mine) {
    peerStatus = { ...peerStatus, running: null }
    syncPeerElapsedTimer()
  }
  doc = incoming
  for (const fn of [...docWaiters]) fn()
  render()
  void refreshKernelStatus()
  if (kernelMoved) drainQueueIfIdle()
}

// The toolbar's two menus (Run's ▾ and ⋯): arrow keys move, Enter runs, Escape or a click outside
// closes, and focus returns to the button that opened it.
let openedMenu: { menu: HTMLElement, trigger: HTMLElement } | null = null
function closeMenu(refocus = true) {
  if (!openedMenu) return
  const { menu, trigger } = openedMenu
  openedMenu = null
  menu.hidden = true
  trigger.setAttribute('aria-expanded', 'false')
  if (refocus) trigger.focus()
}
function openMenu(trigger: HTMLElement) {
  const wasOpen = openedMenu?.trigger === trigger
  closeMenu(false)
  if (wasOpen) return
  const menu = document.getElementById(trigger.dataset.menu ?? '') as HTMLElement
  openedMenu = { menu, trigger }
  menu.hidden = false
  trigger.setAttribute('aria-expanded', 'true')
  const box = trigger.getBoundingClientRect()
  menu.style.top = Math.round(box.bottom + 4) + 'px'
  menu.style.left = Math.round(Math.max(4, Math.min(box.left, document.documentElement.clientWidth - menu.offsetWidth - 4))) + 'px'
  const items = ([...menu.querySelectorAll('[role=menuitem]')] as HTMLElement[])
  items[0]?.focus()
  menu.onkeydown = event => {
    const at = items.indexOf((document.activeElement as HTMLElement))
    if (event.key === 'Escape') { event.preventDefault(); closeMenu() }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus()
    } else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); items[event.key === 'Home' ? 0 : items.length - 1]?.focus() }
    else if (event.key === 'Tab') closeMenu(false)
  }
}

function bind() {
  const actions: Record<string, () => unknown> = {
    run: () => selected && runAndAdvance(selected),
    'run-all': runAll,
    interrupt,
    'add-code': () => insert('code', 1),
    'add-markdown': () => insert('markdown', 1),
    up: () => move(-1),
    down: () => move(1),
    delete: remove,
    export: async () => download('explore.ipynb', ipynbText(await withStoredOutputs()), 'application/x-ipynb+json'),
    'as-of': () => selected && runAsOf(selected),
    publish,
    notices: () => download('Notebook-LICENSES.txt', notices, 'text/plain'),
  }
  for (const button of document.querySelectorAll('[data-act]')) {
    if (button.tagName === 'BUTTON') button.addEventListener('click', () => { closeMenu(); const act = button.getAttribute('data-act'); if (act) void actions[act]?.() })
  }
  for (const trigger of (document.querySelectorAll('[data-menu]') as NodeListOf<HTMLElement>)) {
    trigger.addEventListener('click', event => { event.stopPropagation(); openMenu(trigger) })
    trigger.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'ArrowDown' && openedMenu?.trigger !== trigger) { event.preventDefault(); openMenu(trigger) }
    })
  }
  $('#kernel-info').addEventListener('click', () => {
    const more = $('#kernel-more')
    more.hidden = !more.hidden
    $('#kernel-info').setAttribute('aria-expanded', String(!more.hidden))
  })
  $('#kernel-copy').addEventListener('click', () => void copyProcessId())
  // Links in rendered Markdown would replace the notebook in this frame.
  $('#cells').addEventListener('click', event => {
    const link = (event.target as Element).closest?.('a[href]')
    if (link && !(link.getAttribute('href') ?? '').startsWith('#')) event.preventDefault()
  })
  addEventListener('pointerdown', event => { if (openedMenu && (!(event.target instanceof Node) || !openedMenu.menu.contains(event.target)) && event.target !== openedMenu.trigger) closeMenu(false) }, true)
  addEventListener('keydown', event => {
    // Editors, menus and the cell type keep their own keys, and Enter or Space presses a focused button
    const target = (event.target as Element)
    if (target.closest?.('.cm-editor, select, input, [role=menu]')) return
    if (target.closest?.('button') && (event.key === 'Enter' || event.key === ' ')) return
    const cell = selected && find(selected)
    if (!cell || !selected) return
    const index = position(selected)
    if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); void runAndAdvance(selected) }
    else if (event.key === 'Enter') {
      event.preventDefault()
      const view = views.get(selected)!
      if (cell.cell_type === 'markdown') { view.editing = true; markdownView(cell, view) } else view.editorView?.focus()
    } else if (event.key === 'ArrowUp' && index > 0) { const prev = doc.cells[index - 1]; if (prev) select(prev.id) }
    else if (event.key === 'ArrowDown' && index < doc.cells.length - 1) { const next = doc.cells[index + 1]; if (next) select(next.id) }
    else if (event.key === 'a') insert('code', 0)
    else if (event.key === 'b') insert('code', 1)
    else if (event.key === 'm') changeType('markdown')
    else if (event.key === 'y') changeType('code')
  })
}

bind()
render()
// The picture the Desktop signs into each save: the last cell that ran and its output, or its plot.
async function preview() {
  const model = previewModel(doc, sha256 => stored.get(sha256))
  if (!model) return null
  const canvas = document.createElement('canvas')
  canvas.width = PREVIEW_WIDTH
  canvas.height = PREVIEW_HEIGHT
  let image: HTMLImageElement | null = null
  if (model.kind === 'plot') {
    image = new Image()
    image.src = plotUrl(model)
    await image.decode()
  }
  drawPreview(canvas.getContext('2d')!, model, image)
  return canvas
}

// A link to a cell (the Desktop's c= links): select it, scroll to it and mark it for a moment.
function reveal(ref: string | number) {
  const cell = linkedCell(doc.cells, ref)
  const view = cell && views.get(cell.id)
  if (!view) return false
  selected = cell.id
  render()
  const still = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  view.el.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' })
  revealed = cell.id
  updateView(cell, view)
  view.el.focus?.({ preventScroll: true })
  setTimeout(() => { if (revealed === cell.id) { revealed = null; render() } }, 2400)
  return true
}

connection = connectNotebook({
  serialize: () => doc,
  load,
  subscribe(callback: () => void) { notify = () => callback() },
  preview,
  reveal,
  presence(viewers: { label?: string }[]) {
    peers = Array.isArray(viewers) ? viewers : []
    renderKernel()
  },
  kernelStatus: applyKernelStatus,
}) as unknown as NotebookConnection | null
// A narrower window can make an output scroll, a wider one stop it
if (typeof ResizeObserver === 'function') new ResizeObserver(() => scrollableOutputs()).observe($('#cells'))
if (!connection) banner('This notebook is not open in a Desktop window. You can read and edit it, but not run it.')
// Comparisons a closed tab or a crash left running end now; this window has none open yet.
// Live updates arrive via push `kernelStatus` messages from Desktop (no polling loop).
else {
  void connection.kernel({ op: 'sweep-comparisons' }).catch(() => {})
  void refreshKernelStatus()
}

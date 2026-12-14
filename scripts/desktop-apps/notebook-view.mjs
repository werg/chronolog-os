// SPDX-License-Identifier: MIT
// The Notebook inside a Desktop window. The document is a Jupyter notebook
// shared through the ipynb format lens (cells keyed by id); each run goes to
// the window's kernel process through the Desktop (notebook-host.mjs), which
// runs it as one operation of that process. This file is the editor and the
// output renderer: CodeMirror for cells, marked for Markdown, DOMPurify for
// any HTML a notebook carries.
import { EditorState } from '@codemirror/state'
import { EditorView, keymap, drawSelection, highlightSpecialChars } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, defaultHighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { python } from '@codemirror/lang-python'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { connectNotebook, fromIpynb, ipynbLens, ipynbText } from 'chronolog-ipynb-lens'
import { EXPLORE_NOTEBOOK } from 'chronolog-notebook-seed'

const notices = globalThis.chronologNotebookNotices ?? ''
const $ = selector => document.querySelector(selector)
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('')
const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const sanitize = html => DOMPurify.sanitize(html, { FORBID_TAGS: ['style', 'form', 'input', 'button'], FORBID_ATTR: ['action'] })

let doc = fromIpynb(EXPLORE_NOTEBOOK)
let selected = doc.cells[0]?.id ?? null
let notify = () => {}
let connection = null
let running = null // { id, stop }
let rewound = false
const queue = []
const views = new Map()
const notes = new Map() // id -> { text, kind } shown under a cell, never saved

// ANSI SGR colors as used by IPython tracebacks, rendered as escaped HTML.
const palette = ['#000', '#c4302b', '#2f7d32', '#a6750b', '#2f6fd0', '#9c3fb0', '#11808a', '#888',
  '#555', '#e5534b', '#57ab5a', '#c69026', '#539bf5', '#b083f0', '#39c5cf', '#bbb']
export function ansiToHtml(text) {
  let out = '', style = {}
  const open = () => {
    const css = [style.color && 'color:' + style.color, style.background && 'background:' + style.background,
      style.bold && 'font-weight:bold', style.italic && 'font-style:italic', style.underline && 'text-decoration:underline'].filter(Boolean)
    return css.length ? '<span style="' + css.join(';') + '">' : ''
  }
  const parts = String(text).split(/\x1b\[([0-9;]*)m/u)
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      if (parts[i]) { const tag = open(); out += tag + escape(parts[i].replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')) + (tag ? '</span>' : '') }
      continue
    }
    const codes = parts[i] === '' ? [0] : parts[i].split(';').map(Number)
    for (let j = 0; j < codes.length; j++) {
      const code = codes[j]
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

// The richest representation of a display or result output, as Jupyter picks it.
function renderData(data) {
  const box = document.createElement('div')
  box.className = 'rich'
  if (typeof data['text/html'] === 'string') box.innerHTML = sanitize(data['text/html'])
  else if (typeof data['image/svg+xml'] === 'string') {
    const image = new Image()
    image.alt = data['text/plain'] ?? 'SVG output'
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data['image/svg+xml'])
    box.append(image)
  } else if (typeof data['image/png'] === 'string' || typeof data['image/jpeg'] === 'string') {
    const image = new Image()
    const png = typeof data['image/png'] === 'string'
    image.alt = data['text/plain'] ?? 'Image output'
    image.src = 'data:image/' + (png ? 'png' : 'jpeg') + ';base64,' + (png ? data['image/png'] : data['image/jpeg']).replace(/\s/gu, '')
    box.append(image)
  } else if (typeof data['text/markdown'] === 'string') box.innerHTML = sanitize(marked.parse(data['text/markdown'], { async: false }))
  else if (data['application/json'] !== undefined) {
    box.innerHTML = '<pre class="json">' + escape(JSON.stringify(data['application/json'], null, 2)) + '</pre>'
  } else if (typeof data['text/latex'] === 'string') box.innerHTML = '<pre>' + escape(data['text/latex']) + '</pre>'
  else box.innerHTML = '<pre>' + ansiToHtml(data['text/plain'] ?? '') + '</pre>'
  return box
}

function renderOutputs(cell, into) {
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
      node = renderData(output.data ?? {})
      if (output.output_type === 'execute_result') node.classList.add('result')
    }
    into.append(node)
  }
}

// Each cell's editor keeps its text until the cell is left, run or idle;
// only then does the shared document change.
function editorFor(cell, view) {
  let idle
  const commitSoon = () => { clearTimeout(idle); idle = setTimeout(() => commit(cell.id), 900) }
  return new EditorView({
    parent: view.editor,
    state: EditorState.create({
      doc: cell.source,
      extensions: [
        history(), drawSelection(), highlightSpecialChars(), indentOnInput(), bracketMatching(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        ...(cell.cell_type === 'code' ? [python()] : [EditorView.lineWrapping]),
        keymap.of([
          { key: 'Shift-Enter', run: () => { void runAndAdvance(cell.id); return true } },
          { key: 'Mod-Enter', run: () => { void runCell(cell.id); return true } },
          { key: 'Alt-Enter', run: () => { void runCell(cell.id).then(() => insert('code', 1)); return true } },
          { key: 'Escape', run: () => { commit(cell.id); view.editorView.contentDOM.blur(); return true } },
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

const find = id => doc.cells.find(cell => cell.id === id)
const position = id => doc.cells.findIndex(cell => cell.id === id)

function setDoc(next, { save = true } = {}) {
  doc = ipynbLens.document(next)
  render()
  if (save) notify()
}

function commit(id) {
  const view = views.get(id)
  const cell = find(id)
  if (!view?.editorView || !cell) return
  const text = view.editorView.state.doc.toString()
  if (text === cell.source) return
  setDoc({ ...doc, cells: doc.cells.map(item => item.id === id ? { ...item, source: text } : item) })
}
const commitAll = () => { for (const id of views.keys()) commit(id) }

function select(id, focus = true) {
  if (!find(id)) return
  selected = id
  for (const [cellId, view] of views) view.el.classList.toggle('selected', cellId === id)
  $('#cell-type').value = find(id).cell_type
  if (focus) views.get(id)?.el.focus({ preventScroll: false })
}

function markdownView(cell, view) {
  view.rendered.hidden = view.editing
  view.editor.hidden = !view.editing
  if (!view.editing) {
    view.rendered.innerHTML = sanitize(marked.parse(cell.source || '*Empty text cell. Double-click to write.*', { async: false }))
    view.editorView?.destroy()
    view.editorView = null
  } else if (!view.editorView) {
    view.editorView = editorFor(cell, view)
    view.editorView.focus()
  }
}

function cellView(cell) {
  const el = document.createElement('section')
  el.className = 'cell'
  el.tabIndex = -1
  el.dataset.id = cell.id
  el.innerHTML = '<div class="prompt"></div><div class="body"><div class="editor"></div><div class="rendered"></div>' +
    '<div class="outputs"></div><div class="note" role="status"></div></div>'
  const view = { el, prompt: el.querySelector('.prompt'), editor: el.querySelector('.editor'),
    rendered: el.querySelector('.rendered'), outputs: el.querySelector('.outputs'), note: el.querySelector('.note'),
    editing: false, editorView: null, type: cell.cell_type }
  el.addEventListener('mousedown', () => select(cell.id, false))
  view.rendered.addEventListener('dblclick', () => { view.editing = true; markdownView(find(cell.id), view) })
  return view
}

function updateView(cell, view) {
  if (view.type !== cell.cell_type) {
    view.editorView?.destroy()
    view.editorView = null
    view.type = cell.cell_type
    view.editing = false
  }
  view.el.className = 'cell ' + cell.cell_type + (cell.id === selected ? ' selected' : '') + (running?.id === cell.id ? ' running' : '') +
    (queue.includes(cell.id) ? ' queued' : '')
  view.el.dataset.cellNumber = String(position(cell.id) + 1)
  if (cell.cell_type === 'markdown') markdownView(cell, view)
  else {
    view.rendered.hidden = true
    view.editor.hidden = false
    if (!view.editorView) view.editorView = editorFor(cell, view)
    else if (view.editorView.state.doc.toString() !== cell.source && !view.editorView.hasFocus) {
      view.editorView.dispatch({ changes: { from: 0, to: view.editorView.state.doc.length, insert: cell.source } })
    }
  }
  view.prompt.textContent = cell.cell_type !== 'code' ? '' :
    running?.id === cell.id || queue.includes(cell.id) ? '[*]:' : '[' + (cell.execution_count ?? ' ') + ']:'
  if (cell.cell_type === 'code') renderOutputs(cell, view.outputs)
  else view.outputs.replaceChildren()
  const note = notes.get(cell.id)
  view.note.textContent = note?.text ?? ''
  view.note.className = 'note' + (note?.kind ? ' ' + note.kind : '')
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
    updateView(cell, view)
  })
  if (!find(selected)) selected = doc.cells[0]?.id ?? null
  if (selected) $('#cell-type').value = find(selected).cell_type
  renderKernel()
}

function renderKernel() {
  const kernel = doc.kernel
  const line = $('#kernel')
  if (!kernel) line.textContent = 'Kernel: none yet. The first run starts one in this window.'
  else {
    const what = [kernel.implementation === 'ipython' ? 'IPython' : 'Python', kernel.python].filter(Boolean).join(' ')
    line.textContent = 'Kernel: ' + what + ' · process ' + kernel.pid + ' · state ' + kernel.step +
      (kernel.forkedFrom ? ' · forked from ' + kernel.forkedFrom.pid + ' at state ' + kernel.forkedFrom.step : '') +
      (rewound ? ' · this is an earlier point: the next run restores its kernel' : '')
  }
  $('[data-act="interrupt"]').disabled = !running
}

function banner(text, actions = []) {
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

function note(id, text, kind = '') {
  if (text) notes.set(id, { text, kind }); else notes.delete(id)
  const cell = find(id), view = views.get(id)
  if (cell && view) updateView(cell, view)
}

async function runCell(id, intent = rewound ? 'restore' : 'run') {
  commitAll()
  const cell = find(id)
  if (!cell) return false
  if (cell.cell_type === 'markdown') {
    const view = views.get(id)
    if (view) { view.editing = false; markdownView(cell, view) }
    return true
  }
  if (cell.cell_type !== 'code') return true
  if (running) {
    if (!queue.includes(id)) queue.push(id)
    render()
    return new Promise(resolve => { queued.set(id, resolve) })
  }
  return execute(id, intent)
}
const queued = new Map()

async function execute(id, intent) {
  const stop = new AbortController()
  running = { id, stop }
  note(id, '')
  banner('')
  render()
  let ok = false
  try {
    if (!connection) throw Object.assign(Error('This notebook is not open in a Desktop window, so it has no kernel.'), { code: 'kernel:none' })
    const cell = find(id)
    const result = await connection.kernel({ op: 'execute', cell: id, source: cell.source, named: doc.kernel ?? null, intent },
      { signal: stop.signal })
    const { reply, kernel, decision, requeued } = result
    rewound = false
    setDoc({ ...doc, kernel, cells: doc.cells.map(item => item.id === id
      ? { ...item, outputs: reply.outputs, execution_count: reply.executionCount } : item) })
    if (stop.signal.aborted) note(id, 'The cell finished before the interrupt reached the kernel.')
    else if (decision === 'spawn') note(id, 'Started a kernel for this notebook.')
    else if (decision === 'fork') note(id, intent === 'restore' ? 'Restored the kernel to this point.' : 'Forked the kernel for this notebook.')
    else if (requeued) note(id, 'Ran on the current kernel, after the runs accepted before it.')
    ok = reply.status === 'ok'
  } catch (error) {
    if (error.code === 'kernel:stale') {
      note(id, 'Not run: the kernel moved on.', 'warn')
      banner('The kernel has moved on since this notebook\'s outputs: another run was accepted first, or this is an earlier point.', [
        ['Run anyway on the current kernel', () => void runCell(id, 'run-anyway')],
        ['Restore the kernel to this point', () => void runCell(id, 'restore')],
      ])
    } else if (error.code === 'kernel:no_program') {
      note(id, 'Not run.', 'warn')
      banner(error.message + ' The notebook stays editable and shareable.')
    } else note(id, error.message, error.code === 'kernel:interrupted' ? 'warn' : 'error')
  } finally {
    running = null
    render()
    queued.get(id)?.(ok)
    queued.delete(id)
    const next = queue.shift()
    if (next) void execute(next, rewound ? 'restore' : 'run')
  }
  return ok
}

async function runAndAdvance(id) {
  const index = position(id)
  const next = doc.cells[index + 1]
  if (next) select(next.id)
  else insert('code', 1)
  return runCell(id)
}

async function runAll() {
  commitAll()
  for (const cell of doc.cells) {
    if (cell.cell_type !== 'code') continue
    if (!await runCell(cell.id)) break
  }
}

function interrupt() {
  if (!running) return
  queue.length = 0
  for (const [id, resolve] of queued) { resolve(false); queued.delete(id) }
  note(running.id, 'Interrupting…', 'warn')
  running.stop.abort()
}

function insert(type, offset) {
  commitAll()
  const id = newId()
  const cell = type === 'code'
    ? { id, cell_type: 'code', source: '', metadata: {}, outputs: [], execution_count: null }
    : { id, cell_type: 'markdown', source: '', metadata: {} }
  const cells = [...doc.cells]
  const at = selected ? position(selected) + offset : cells.length
  cells.splice(Math.max(0, at), 0, cell)
  selected = id
  setDoc({ ...doc, cells })
  const view = views.get(id)
  if (type === 'markdown') { view.editing = true; markdownView(find(id), view) } else view.editorView?.focus()
}

function move(delta) {
  commitAll()
  const index = position(selected)
  const target = index + delta
  if (index < 0 || target < 0 || target >= doc.cells.length) return
  const cells = [...doc.cells]
  const [cell] = cells.splice(index, 1)
  cells.splice(target, 0, cell)
  setDoc({ ...doc, cells })
}

function remove() {
  if (!selected || running?.id === selected) return
  commitAll()
  const index = position(selected)
  const cells = doc.cells.filter(cell => cell.id !== selected)
  selected = cells[Math.min(index, cells.length - 1)]?.id ?? null
  setDoc({ ...doc, cells })
}

function changeType(type) {
  const cell = find(selected)
  if (!cell || cell.cell_type === type || running?.id === cell.id) return
  commitAll()
  const { outputs, execution_count, attachments, ...rest } = find(selected)
  setDoc({ ...doc, cells: doc.cells.map(item => item.id === selected
    ? type === 'code' ? { ...rest, cell_type: type, outputs: [], execution_count: null } : { ...rest, cell_type: type } : item) })
}

function download(name, text, type) {
  const link = document.createElement('a')
  link.download = name
  link.href = 'data:' + type + ';charset=utf-8,' + encodeURIComponent(text)
  link.click()
}

function load(next) {
  const incoming = fromIpynb(next)
  const before = doc.kernel, after = incoming.kernel
  // Choosing an earlier point names an older state of the same kernel: the
  // next run restores it. A peer's newer run moves forward and clears this.
  if (before && after && before.pid === after.pid) rewound = after.step < before.step || (rewound && after.step === before.step)
  else if (after?.pid !== before?.pid) rewound = false
  doc = incoming
  render()
}

function bind() {
  const actions = {
    run: () => selected && runAndAdvance(selected),
    'run-all': runAll,
    interrupt,
    'add-code': () => insert('code', 1),
    'add-markdown': () => insert('markdown', 1),
    up: () => move(-1),
    down: () => move(1),
    delete: remove,
    export: () => { commitAll(); download('explore.ipynb', ipynbText(doc), 'application/x-ipynb+json') },
    notices: () => download('Notebook-LICENSES.txt', notices, 'text/plain'),
  }
  for (const button of document.querySelectorAll('[data-act]')) {
    if (button.tagName === 'BUTTON') button.addEventListener('click', () => void actions[button.dataset.act]?.())
  }
  $('#cell-type').addEventListener('change', event => changeType(event.target.value))
  // Links in rendered Markdown would replace the notebook in this frame.
  $('#cells').addEventListener('click', event => {
    const link = event.target.closest?.('a[href]')
    if (link && !link.getAttribute('href').startsWith('#')) event.preventDefault()
  })
  addEventListener('keydown', event => {
    if (event.target.closest?.('.cm-editor') || event.target.tagName === 'SELECT') return
    const cell = selected && find(selected)
    if (!cell) return
    const index = position(selected)
    if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); void runAndAdvance(selected) }
    else if (event.key === 'Enter') {
      event.preventDefault()
      const view = views.get(selected)
      if (cell.cell_type === 'markdown') { view.editing = true; markdownView(cell, view) } else view.editorView?.focus()
    } else if (event.key === 'ArrowUp' && index > 0) select(doc.cells[index - 1].id)
    else if (event.key === 'ArrowDown' && index < doc.cells.length - 1) select(doc.cells[index + 1].id)
    else if (event.key === 'a') insert('code', 0)
    else if (event.key === 'b') insert('code', 1)
    else if (event.key === 'm') changeType('markdown')
    else if (event.key === 'y') changeType('code')
  })
}

bind()
render()
connection = connectNotebook({
  serialize: () => doc,
  load,
  subscribe(callback) { notify = () => callback() },
})
if (!connection) banner('This notebook is not open in a Desktop window. You can read and edit it, but not run it.')

// SPDX-License-Identifier: MIT
// Publish a notebook as a page: one static HTML file of its cells and the outputs they recorded,
// with the plots inside it. Nothing on the page runs; it says when and by whom it was published
// and which kernel state the outputs came from. The live notebook stays in the log.

import type { NotebookDocLike, NotebookOutputLike } from './notebook-preview.ts'

const escape = (text: unknown) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const plain = (text: unknown) => escape(String(text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, ''))
const lines = (value: unknown) => Array.isArray(value) ? value.join('') : String(value ?? '')

// The published page loads nothing and runs nothing.
export const PUBLISHED_POLICY = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"

const style = `:root{color-scheme:light dark}body{max-width:920px;margin:0 auto;padding:18px;font:15px/1.5 system-ui,sans-serif}
header{border-bottom:1px solid #8884;margin-bottom:14px;padding-bottom:8px}header p{margin:2px 0;color:#777;font-size:13px}
.cell{margin:12px 0}.source{margin:0;padding:8px 10px;border-radius:6px;background:#8881;font:13px/1.4 ui-monospace,Menlo,monospace;white-space:pre-wrap}
.prompt{font:12px ui-monospace,monospace;color:#888}.out{margin:4px 0}.out pre{margin:0;font:13px/1.4 ui-monospace,monospace;white-space:pre-wrap}
.stderr,.error{background:#d4433322;border-radius:4px;padding:2px 6px}.out img{max-width:100%;background:#fff;border-radius:4px}
.missing{color:#888;font-style:italic}table{border-collapse:collapse}td,th{border:1px solid #8884;padding:2px 8px}`

function output(item: NotebookOutputLike, { sanitize }: { sanitize: (html: string) => string }) {
  if (item.output_type === 'stream') return `<div class="out"><pre class="${item.name === 'stderr' ? 'stderr' : 'stdout'}">${plain(lines(item.text))}</pre></div>`
  if (item.output_type === 'error') {
    const trace = Array.isArray(item.traceback) && item.traceback.length ? item.traceback.join('\n') : `${item.ename}: ${item.evalue}`
    return `<div class="out"><pre class="error">${plain(trace)}</pre></div>`
  }
  const data = item.data ?? {}
  const alt = escape(lines(data['text/plain'] ?? 'Output'))
  let body
  if (typeof data['text/html'] === 'string' || Array.isArray(data['text/html'])) body = sanitize(lines(data['text/html']))
  else if (data['image/svg+xml'] !== undefined) body = `<img alt="${alt}" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(lines(data['image/svg+xml']))}">`
  else if (data['image/png'] !== undefined) body = `<img alt="${alt}" src="data:image/png;base64,${lines(data['image/png']).replace(/\s/gu, '')}">`
  else if (data['image/jpeg'] !== undefined) body = `<img alt="${alt}" src="data:image/jpeg;base64,${lines(data['image/jpeg']).replace(/\s/gu, '')}">`
  else if (item.metadata?.['chronolog/files']) body = `<p class="missing">A stored plot that was not available when this page was published.</p><pre>${alt}</pre>`
  else if (data['application/json'] !== undefined) body = `<pre>${escape(JSON.stringify(data['application/json'], null, 2))}</pre>`
  else body = `<pre>${plain(lines(data['text/plain']))}</pre>`
  return `<div class="out">${body}</div>`
}

export interface NotebookPageHtmlOptions {
  title?: string
  publishedAt: number | string | Date
  by?: string | null
  signers?: Record<string, string> // who signed each cell's run, by cell id: the names the Desktop read from the runs' records
  markdown: (text: string) => string
  sanitize: (html: string) => string
}
/**
 * The page for `doc` ({ cells, kernel }). Stored plots must be read back into the outputs first
 * (notebook-outputs inlineOutputs). `markdown(text)` renders a text cell and `sanitize(html)`
 * cleans any HTML, both as the notebook itself does; `title`, `publishedAt` (ms) and `by` (a
 * display name) go in the header. A cell names who ran it only from `signers`, never from the
 * document's own word.
 */
export function notebookPageHtml(doc: NotebookDocLike, { title = 'Notebook', publishedAt, by = null, signers = {}, markdown, sanitize }: NotebookPageHtmlOptions) {
  const cells = (doc.cells ?? []).map(cell => {
    if (cell.cell_type === 'markdown') return `<section class="cell text">${sanitize(markdown(lines(cell.source)))}</section>`
    if (cell.cell_type !== 'code') return `<section class="cell"><pre class="source">${plain(lines(cell.source))}</pre></section>`
    const count = cell.execution_count ?? ' '
    const run = cell.run
    const id = cell.id ?? ''
    const signer = id && Object.hasOwn(signers, id) && typeof signers[id] === 'string' ? signers[id] : null
    const ran = signer ? ` · ran by ${escape(signer)}${typeof run?.at === 'number' && Number.isFinite(run.at) ? ' at ' + escape(new Date(run.at).toISOString().slice(0, 16).replace('T', ' ')) + ' UTC' : ''}` : ''
    return `<section class="cell code"><div class="prompt">[${escape(count)}]${ran}</div><pre class="source">${escape(lines(cell.source))}</pre>` +
      (cell.outputs ?? []).map(item => output(item, { sanitize })).join('') + '</section>'
  }).join('\n')
  const when = new Date(publishedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
  const kernel = doc.kernel?.pid ? `<p>Outputs as recorded by kernel process ${escape(doc.kernel.pid)} at state ${escape(doc.kernel.step ?? '?')}.</p>` : ''
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${PUBLISHED_POLICY}">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style>${style}</style></head>
<body><header><h1>${escape(title)}</h1><p>A snapshot published ${escape(when)}${by ? ' by ' + escape(by) : ''}. It shows the cells and the outputs they recorded; nothing on this page runs.</p>${kernel}</header>
<main>
${cells}
</main></body></html>
`
}

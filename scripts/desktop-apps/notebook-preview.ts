// SPDX-License-Identifier: MIT
// The small picture a Notebook hands the Desktop with each save (the bridge's `preview()`), which
// visitors see in the window's summary before they open it: the last cell that ran, with its
// output, or its plot when it drew one. Only what the notebook records; nothing runs for it.

import { outputFiles } from '../../packages/wasm-os/src/notebook-outputs.ts'

export const PREVIEW_WIDTH = 384
export const PREVIEW_HEIGHT = 240
const IMAGES = ['image/png', 'image/jpeg', 'image/gif', 'image/svg+xml']
const text = (value: unknown) => (Array.isArray(value) ? value.join('') : String(value ?? '')).replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '')
const lines = (value: unknown, count: number) => text(value).replace(/\s+$/u, '').split('\n').slice(0, count)

export interface NotebookOutputLike {
  output_type?: string
  name?: string
  text?: string | string[]
  ename?: string
  evalue?: string
  traceback?: string[]
  data?: Record<string, unknown>
  metadata?: Record<string, unknown>
}
export interface NotebookCellLike {
  id?: string
  cell_type: string
  source?: string | string[]
  execution_count?: number | null
  outputs?: NotebookOutputLike[]
  run?: { at?: number, request?: string | null, by?: string, state?: string, of?: string }
}
export interface NotebookDocLike {
  cells?: NotebookCellLike[]
  kernel?: { pid?: string, step?: number, python?: string, implementation?: string, count?: number, forkedFrom?: { pid?: string, step?: number }, forkedFromTemplate?: boolean }
}
export type PreviewModel =
  | { kind: 'plot', count: number, mime: string, value: string }
  | { kind: 'cell', count: number, source: string[], output: string[], error: boolean }

/**
 * What to draw for `doc`: the code cell with the highest execution count. Returns null when no
 * cell has run, `{ kind: 'plot', count, mime, value }` when that cell drew an image (`stored(sha256)`
 * gives a stored plot's value if this window has read it), or `{ kind: 'cell', count, source, output, error }`.
 */
export function previewModel(doc: NotebookDocLike | null | undefined, stored: (sha256: string) => unknown = () => undefined): PreviewModel | null {
  const ran = (doc?.cells ?? []).filter((cell): cell is NotebookCellLike & { execution_count: number } => cell.cell_type === 'code' && Number.isSafeInteger(cell.execution_count))
  if (ran.length === 0) return null
  const cell = ran.reduce((last, item) => item.execution_count > last.execution_count ? item : last)
  const outputs = cell.outputs ?? []
  for (const output of [...outputs].reverse()) {
    for (const mime of IMAGES) {
      const value = output.data?.[mime] ?? outputFiles(output as Parameters<typeof outputFiles>[0]).filter(([name]) => name === mime).map(([, ref]) => stored(ref.sha256))[0]
      if (typeof value === 'string' || Array.isArray(value)) return { kind: 'plot', count: cell.execution_count, mime, value: text(value) }
    }
  }
  const error = outputs.find(output => output.output_type === 'error')
  const shown = outputs.map(output => output.output_type === 'stream' ? text(output.text)
    : output.output_type === 'error' ? `${output.ename}: ${output.evalue}`
      : text(output.data?.['text/plain'] ?? '')).join('')
  return { kind: 'cell', count: cell.execution_count, source: lines(cell.source, 5), output: lines(shown, 6), error: Boolean(error) }
}

/** The data: URL of a plot model's image. */
export const plotUrl = (model: Extract<PreviewModel, { kind: 'plot' }>) => model.mime === 'image/svg+xml'
  ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(model.value)
  : 'data:' + model.mime + ';base64,' + model.value.replace(/\s/gu, '')

/**
 * Draw `model` on a 2D context of PREVIEW_WIDTH x PREVIEW_HEIGHT. A plot model needs `image`, the
 * decoded image (any CanvasImageSource), drawn to fit with its aspect ratio.
 */
export function drawPreview(context: CanvasRenderingContext2D, model: PreviewModel, image: (CanvasImageSource & { width: number, height: number }) | null = null) {
  const W = PREVIEW_WIDTH, H = PREVIEW_HEIGHT
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, W, H)
  context.textBaseline = 'top'
  context.font = '12px ui-monospace, Menlo, monospace'
  context.fillStyle = '#777777'
  context.fillText(`[${model.count}]`, 8, 8)
  if (model.kind === 'plot') {
    if (!image) throw new Error('PREVIEW_PLOT_NEEDS_IMAGE')
    const scale = Math.min((W - 16) / image.width, (H - 32) / image.height)
    const w = Math.max(1, Math.round(image.width * scale)), h = Math.max(1, Math.round(image.height * scale))
    context.drawImage(image, Math.round((W - w) / 2), 26 + Math.round((H - 32 - h) / 2), w, h)
    return
  }
  const clip = (line: string) => line.length > 52 ? line.slice(0, 51) + '…' : line
  let y = 26
  context.fillStyle = '#f2f2f2'
  context.fillRect(6, y - 4, W - 12, model.source.length * 16 + 8)
  context.fillStyle = '#1f1f1f'
  for (const line of model.source) { context.fillText(clip(line), 12, y); y += 16 }
  y += 10
  context.fillStyle = model.error ? '#b3261e' : '#1f1f1f'
  for (const line of model.output) { if (y > H - 18) break; context.fillText(clip(line), 12, y); y += 16 }
}

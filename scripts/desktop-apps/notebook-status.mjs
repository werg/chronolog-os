// SPDX-License-Identifier: MIT
// The Notebook's words for a cell's downloads and a %pip install, from what the cell reported.

export const size = bytes => bytes < 1024 ? bytes + ' bytes' : bytes < 1024 * 1024 ? (bytes / 1024).toFixed(0) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB'

// What a running cell reported: pip's downloads, each one fetched by the owner's browser.
export function progressText(progress) {
  // What this device is downloading for the cell (the Python image on a cold start), in bytes.
  if (typeof progress.download?.text === 'string') return progress.download.text
  if (!progress.requests && !progress.failed.length && !progress.waiting) return ''
  const done = progress.wheels.length
  const so = done ? ' · ' + done + (done === 1 ? ' wheel' : ' wheels') + ', ' + size(progress.bytes) + ' so far' : progress.bytes ? ' · ' + size(progress.bytes) + ' so far' : ''
  if (progress.failed.length) return 'Could not fetch ' + progress.failed.at(-1).file + so
  if (progress.waiting) return 'Waiting for the owner\'s browser to fetch ' + progress.waiting + so
  return 'Fetched ' + progress.requests + (progress.requests === 1 ? ' file' : ' files') + so
}

// The result line of a %pip install, from pip's own output and the downloads the cell made.
export function installResult(outputs, fetches) {
  const text = (outputs ?? []).filter(item => item.output_type === 'stream').map(item => item.text).join('')
  const done = /^Successfully installed (.+)$/mu.exec(text)
  const already = /^Requirement already satisfied: (\S+)/mu.exec(text)
  const fetched = fetches?.requests ? ' Downloaded ' + fetches.wheels.length + (fetches.wheels.length === 1 ? ' wheel' : ' wheels') +
    ' (' + size(fetches.bytes) + ') through the owner\'s browser.' : ''
  if (done) return 'Installed ' + done[1].trim().split(/\s+/u).join(', ') + '.' + fetched
  if (already && !fetches?.requests) return 'Already installed: ' + already[1] + '.'
  return fetches?.requests ? fetched.trim() : null
}


// What a screen reader hears for a cell and its outputs: its kind, number, run count and state.
export function cellLabel(cell, number, { running = false, queued = false } = {}) {
  const kind = cell.cell_type === 'code' ? 'Code cell' : cell.cell_type === 'markdown' ? 'Text cell' : 'Raw cell'
  const state = running ? ', running' : queued ? ', waiting to run' :
    cell.cell_type === 'code' && cell.execution_count != null ? ', run ' + cell.execution_count : ''
  return kind + ' ' + number + state
}
export const outputsLabel = (number, count) => 'Output of cell ' + number + (count ? '' : ', none yet')

/** The cell a link names: its id, or its 0-based position. Null when the notebook has no such cell. */
export function linkedCell(cells, ref) {
  if (!Array.isArray(cells)) return null
  if (typeof ref === 'string') return cells.find(cell => cell.id === ref) ?? null
  return Number.isSafeInteger(ref) && ref >= 0 ? cells[ref] ?? null : null
}

// SPDX-License-Identifier: MIT
// What a screen reader hears for Notebook cells and their outputs (notebook-status.mjs), and
// that the cell view names each cell with it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cellLabel, outputsLabel, peerActivityText } from '../scripts/desktop-apps/notebook-status.mjs'

test('a cell is named by its kind, number, run count and state', () => {
  const code = { cell_type: 'code', execution_count: 4, outputs: [] }
  assert.equal(cellLabel(code, 2), 'Code cell 2, run 4')
  assert.equal(cellLabel({ ...code, execution_count: null }, 1), 'Code cell 1')
  assert.equal(cellLabel(code, 3, { running: true }), 'Code cell 3, running')
  assert.equal(cellLabel(code, 3, { queued: true }), 'Code cell 3, waiting to run')
  // Running wins over queued; a text cell has no run count.
  assert.equal(cellLabel(code, 3, { running: true, queued: true }), 'Code cell 3, running')
  assert.equal(cellLabel({ cell_type: 'markdown', execution_count: 9 }, 1), 'Text cell 1')
  assert.equal(cellLabel({ cell_type: 'raw' }, 5), 'Raw cell 5')
  assert.equal(outputsLabel(2, 3), 'Output of cell 2')
  assert.equal(outputsLabel(2, 0), 'Output of cell 2, none yet')
})

test('peerActivityText distinguishes remote peer runs, Python startup, and self runs', () => {
  const cells = [{ id: 'c1' }, { id: 'c2' }]
  assert.equal(peerActivityText({ running: { by: 'Ada', cell: 'c2' } }, cells), 'Ada is running cell 2…')
  assert.equal(peerActivityText({ running: { by: 'Ada', cell: 'c1', starting: true } }, cells), 'Ada is starting Python & running cell 1…')
  assert.equal(peerActivityText({ running: { by: 'Ada', cell: 'missing' } }, cells), 'Ada is running a cell…')
  // Own run is never reported as remote peer activity.
  assert.equal(peerActivityText({ running: { by: 'Me', cell: 'c1', mine: true } }, cells), '')
  assert.equal(peerActivityText({ coprocessing: { by: 'Bob' }, step: 4 }, cells), 'coprocessing at state 4 (Bob)…')
})

test('the cell view labels cells and outputs, and hides the visual [n]: prompt', () => {
  const view = readFileSync(new URL('../scripts/desktop-apps/notebook-view.mjs', import.meta.url), 'utf8')
  assert.match(view, /view\.el\.setAttribute\('aria-label', cellLabel\(cell, number, \{ running: isRunning, queued: isQueued \}\)\)/)
  assert.match(view, /view\.outputs\.setAttribute\('aria-label', outputsLabel\(number, /)
  assert.match(view, /view\.prompt\.setAttribute\('aria-hidden', 'true'\)/)
})

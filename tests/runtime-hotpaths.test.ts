// SPDX-License-Identifier: MIT
// Slimming and guarding process trees, reading a run's output, and followOutput over UTF-8.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readRunOutput } from '../packages/wasm-os/src/os-browser.ts'
import { present } from './present.ts'
import {
  isCanonicalVfsPath,
  sameProcBasis,
  slimProcessRecord,
  slimProcessTree,
  slimStepHistory,
} from '../packages/wasm-os/src/proc-interactions.ts'
import { followOutput } from '../packages/wasm-os/src/run-output.ts'
import type { OsApp, ProcMap, ProcRecord } from '../packages/wasm-os/src/shapes.ts'

test('slimProcessTree and slimStepHistory preserve references when unchanged and strip bulky payloads cleanly', () => {
  const cleanHistory = [{ step: 1, stepId: 's1', checkpointRoot: 'cas:sha256-' + 'a'.repeat(64) }]
  const cleanProc = { pid: 'p1', stdout: 'live', stepHistory: cleanHistory } as unknown as ProcRecord
  const cleanTree: ProcMap = { p1: cleanProc }
  assert.equal(slimStepHistory(cleanHistory), cleanHistory)
  assert.equal(slimProcessRecord(cleanProc), cleanProc)
  assert.equal(slimProcessTree(cleanTree), cleanTree)

  const dirtyTree = {
    p1: cleanProc,
    p2: {
      pid: 'p2',
      stdout: 'live-2',
      stepHistory: [
        { step: 1, stepId: 's1', stdout: 'huge-1', frame: { rows: [] }, timeMs: 10 },
        { step: 2, checkpointRoot: 'cas:sha256-' + 'b'.repeat(64), ramRoot: 'cas:sha256-' + 'c'.repeat(64) },
      ],
    },
  } as unknown as ProcMap
  const slimmed = slimProcessTree(dirtyTree)
  assert.notEqual(slimmed, dirtyTree)
  assert.equal(slimmed.p1, cleanProc, 'unchanged sibling keeps reference identity')
  assert.deepEqual(present(slimmed.p2).stepHistory, [
    { step: 1, stepId: 's1', timeMs: 10 },
    { step: 2, checkpointRoot: 'cas:sha256-' + 'b'.repeat(64), ramRoot: 'cas:sha256-' + 'c'.repeat(64) },
  ])
  assert.equal(present(slimmed.p2).stdout, 'live-2')
  // Second pass over already-slimmed tree is a zero-copy identity no-op
  assert.equal(slimProcessTree(slimmed), slimmed)
})

test('isCanonicalVfsPath and sameProcBasis match edge cases strictly', () => {
  assert.equal(isCanonicalVfsPath('/a'), true)
  assert.equal(isCanonicalVfsPath('/a/b/c.txt'), true)
  assert.equal(isCanonicalVfsPath('/' + 'x'.repeat(255)), true)
  for (const bad of ['', '/', '//a', '/a/', '/a//b', '/.', '/..', '/a/./b', '/a/../b', '/a\\b', '/a\0b', 'a/b', '/' + 'x'.repeat(256), null, 42]) {
    assert.equal(isCanonicalVfsPath(bad), false, `expected invalid path: ${String(bad)}`)
  }
  const basis = { incarnation: 1, step: 2, checkpointRoot: 'c1', stateRoot: 's1', lastInput: null }
  assert.equal(sameProcBasis(basis, { ...basis }), true)
  assert.equal(sameProcBasis(basis, { ...basis, step: 3 }), false)
})

test('readRunOutput fetches stdoutRef and stderrRef in parallel', async () => {
  const outRef = `cas:sha256-${'1'.repeat(64)}`
  const errRef = `cas:sha256-${'2'.repeat(64)}`
  let inFlight = 0
  let maxInFlight = 0
  const app = {
    content: {
      async get(hash: string) {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, 15))
        inFlight -= 1
        return new TextEncoder().encode(hash.startsWith('1') ? 'OUT' : 'ERR')
      },
    },
  } as unknown as OsApp
  const result = await readRunOutput(app, { stdoutRef: outRef, stderrRef: errRef, stdout: '', stderr: '' })
  assert.equal(maxInFlight, 2, 'stdoutRef and stderrRef must be fetched concurrently')
  assert.equal(result.stdout, 'OUT')
  assert.equal(result.stderr, 'ERR')
})

test('followOutput handles astral emojis and lone surrogates consistently without slicing overhead', () => {
  const base = '😀'.repeat(20) + '\ud800' + 'abc\n'
  const first = followOutput(null, { stdout: base })
  assert.equal(first.bytes, 20 * 4 + 3 + 4)
  const next = followOutput(first, { stdout: base + '🎉\n' })
  assert.equal(next.added, '🎉\n')
  assert.equal(next.bytes, first.bytes + 5)
  assert.equal(next.restart, false)
})

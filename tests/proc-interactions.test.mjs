// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatProcessAddress,
  isProcessTreeTopic,
  parseProcessAddress,
  processGroupRoot,
  processTopicForPid,
  processTreeRoot,
  processTreeTopic,
} from '../packages/wasm-os/src/jobs.mjs'
import {
  checkedInteraction,
  guardSave,
  interactionUpdates,
  isCanonicalVfsPath,
  planProcOperation,
  prepareProcessSubmission,
  roomProcessPermissions,
  terminalJobApply,
  terminalJobUpdates,
  validProcSubmission,
} from '../packages/wasm-os/src/proc-interactions.mjs'
import { ensureWarmNotebookKernel, KERNEL_PROTOCOL } from '../packages/wasm-os/src/notebook-kernel.mjs'

test('process-tree addressing helpers resolve roots, topics, and addresses and reject invalid PIDs', () => {
  assert.equal(processTreeTopic('p-1'), 'proc-tree/p-1')
  assert.equal(isProcessTreeTopic('proc-tree/p-1'), true)
  assert.equal(isProcessTreeTopic('procs'), false)
  assert.equal(isProcessTreeTopic('proc-tree/..'), false)
  assert.equal(processTreeRoot('proc-tree/root_1'), 'root_1')
  assert.equal(processTreeRoot('procs'), null)

  const procs = {
    root: { pid: 'root' },
    child: { pid: 'child', parentPid: 'root' },
    grand: { pid: 'grand', parentPid: 'child' },
  }
  assert.equal(processGroupRoot('grand', procs, 'procs'), 'root')
  assert.equal(processGroupRoot('grand', procs, 'proc-tree/pinned'), 'pinned')
  assert.equal(processTopicForPid('grand', procs), 'proc-tree/root')
  assert.equal(formatProcessAddress('proc-tree/root', 'grand'), 'proc-tree/root:grand')
  assert.equal(formatProcessAddress('procs', 'root'), 'root')
  assert.deepEqual(parseProcessAddress('proc-tree/root:grand'), { topic: 'proc-tree/root', pid: 'grand' })
  assert.deepEqual(parseProcessAddress('root'), { topic: 'procs', pid: 'root' })

  assert.throws(() => processTreeTopic('../bad'), /proc:invalid_pid/u)
  assert.throws(() => parseProcessAddress(''), /proc:invalid_address/u)
  assert.throws(() => processGroupRoot('a', { a: { parentPid: 'b' }, b: { parentPid: 'a' } }), /Cyclic/u)
})

test('checkedInteraction and prepareProcessSubmission guard process basis, file protection, and reject stale or unsafe inputs', async () => {
  const proc = {
    incarnation: 'inc-1',
    step: 3,
    checkpointRoot: 'cas:sha256-' + 'a'.repeat(64),
    stateRoot: 'cas:sha256-' + 'b'.repeat(64),
    lastInput: 'in-1',
    status: 'waiting',
    waitReason: 'stdin',
    fileGuard: { path: '/shared/note.txt' },
  }
  const updates = interactionUpdates('p1', [
    { opKind: 'stdin', data: 'hello' },
    { opKind: 'interaction', steps: [{ data: '\x18y\r', expect: { status: 'exited', write: '/shared/note.txt' } }] },
  ], 'proc-tree/p1')
  const checked = checkedInteraction('p1', proc, updates, 'proc-tree/p1')
  assert.equal(checked.length, 2)
  assert.equal(checked[0].input.arguments.inputAfter, 'in-1')
  assert.deepEqual(checked[0].input.arguments.expectedProcess, { stateRoot: proc.stateRoot, incarnation: 'inc-1' })
  assert.deepEqual(checked[1], { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'proc-tree/p1' } } })

  // Nearest rejected cases: mismatched fileGuard path & non-waiting process
  assert.throws(() => checkedInteraction('p1', { ...proc, fileGuard: { path: '/shared/other.txt' } }, updates, 'proc-tree/p1'), /proc:file_changed/u)
  assert.throws(() => checkedInteraction('p1', { ...proc, status: 'exited' }, updates, 'proc-tree/p1'), /proc:prompt_changed/u)

  // planProcOperation + validProcSubmission round-trip
  const task = await planProcOperation({
    id: 'op-1',
    scope: 'log-1',
    pid: 'p1',
    topic: 'proc-tree/p1',
    expected: { incarnation: proc.incarnation, step: proc.step, checkpointRoot: proc.checkpointRoot, stateRoot: proc.stateRoot, lastInput: proc.lastInput },
    updates,
    authorTimeMs: 1000,
    read: async () => ({ proc, reads: null }),
  })
  assert.equal(validProcSubmission(task, 'proc-tree/p1'), true)
  assert.equal(validProcSubmission(task, 'proc-tree/other'), false)

  // guardSave builds ancestor assertReads and rejects stale reads or directory deletes
  assert.equal(isCanonicalVfsPath('/shared/note.txt'), true)
  assert.equal(isCanonicalVfsPath('/shared/../note.txt'), false)
  const expected = {
    '/shared': { kind: 'dir', version: 1 },
    '/shared/note.txt': { kind: 'file', version: 2, opId: 'op-0' },
  }
  const guard = guardSave([{ command: 'writeFile', arguments: { path: '/shared/note.txt' } }], expected, expected)
  assert.equal(guard.topic, 'vfs')
  assert.equal(guard.command, 'assertReads')
  assert.deepEqual(Object.keys(guard.input.arguments.basedOnReads).sort(), ['/shared', '/shared/note.txt'])
  assert.throws(
    () => guardSave([{ command: 'writeFile', arguments: { path: '/shared/note.txt' } }], expected, { ...expected, '/shared/note.txt': { kind: 'file', version: 3 } }),
    /vfs:stale_read/u,
  )
  assert.throws(
    () => guardSave([{ command: 'delete', arguments: { path: '/shared' } }], expected, expected),
    /vfs:unsupported_draft_write/u,
  )

  // prepareProcessSubmission refuses effect-boundary when process has pending HTTP request
  await assert.rejects(
    () => prepareProcessSubmission({
      pid: 'p1',
      topic: 'proc-tree/p1',
      proc: { ...proc, httpRequest: { id: 'req-1' } },
      updates: [{ topic: 'proc-tree/p1', command: 'deliver', input: { command: 'deliver', arguments: { pid: 'p1', data: 'a' } } }],
      operationId: 'op-2',
      authorTimeMs: 1001,
      simulate: async () => ({ outcomes: [{ outcome: 'accepted' }], states: {} }),
      effectFree: true,
    }),
    /proc:effect_boundary/u,
  )
})

test('terminalJobUpdates and roomProcessPermissions build valid OS updates and guest-safe permissions', () => {
  assert.deepEqual(terminalJobApply(['nano', '/mnt/shared/a.txt'], 'os/desktop', '/mnt/shared'), { topic: 'os/desktop', protectFile: '/shared/a.txt' })
  assert.deepEqual(terminalJobApply(['python3'], 'os/desktop', '/mnt/shared'), { topic: 'os/desktop', useTemplate: true })
  assert.deepEqual(terminalJobApply(['sqlite3', 'db'], 'os/desktop', '/mnt/shared'), { topic: 'os/desktop' })

  const updates = terminalJobUpdates({
    topic: 'os/desktop',
    procTopic: 'proc-tree/j1',
    pid: 'j1',
    argv: ['nano', 'a.txt'],
    cwd: '/mnt/shared',
    tty: { cols: 80, rows: 24 },
    permissions: roomProcessPermissions({ who: 'anyone', topics: null }),
  })
  assert.equal(updates.length, 2)
  assert.equal(updates[0].command, 'exec')
  assert.deepEqual(updates[0].input.permissions, { compute: 'anyone', deliver: 'anyone', signal: 'owner', fork: 'anyone' })
  assert.deepEqual(updates[1].input.arguments, { topic: 'os/desktop', protectFile: '/shared/a.txt' })
})

test('ensureWarmNotebookKernel skips missing program, reuses clean ready template, and refuses dirty template', async () => {
  const noProg = await ensureWarmNotebookKernel({ query: async () => null })
  assert.deepEqual(noProg, { pid: null, skipped: 'no_kernel_program' })

  const ref = 'cas:sha256-' + '1'.repeat(64)
  const cleanProc = {
    status: 'waiting',
    waitReason: 'stdin',
    descriptorRef: ref,
    step: 2,
    stdout: `\x1e${KERNEL_PROTOCOL} ${JSON.stringify({ type: 'ready', implementation: 'cpython', python: '3.13' })}\n`,
  }
  const reused = await ensureWarmNotebookKernel({
    query: async topic => topic === 'wm' ? { apps: { 'python-kernel': { descriptorRef: ref } } } : cleanProc,
  })
  assert.deepEqual(reused, { pid: 'tpl-python-kernel-' + '1'.repeat(12), step: 2, reused: true })

  const dirty = await ensureWarmNotebookKernel({
    query: async topic => topic === 'wm' ? { apps: { 'python-kernel': { descriptorRef: ref } } } : { ...cleanProc, lastInput: 'cell-1' },
  })
  assert.deepEqual(dirty, { pid: 'tpl-python-kernel-' + '1'.repeat(12), step: 2, reused: false, skipped: 'dirty' })
})

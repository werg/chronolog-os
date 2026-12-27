// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  checkedInteraction, guardSave, interactionUpdates, planProcOperation, posixTerminalInputPolicy, prepareProcessSubmission,
  validProcSubmission,
} from '../packages/wasm-os/src/proc-interactions.ts'
import { launchUpdates } from '../packages/wasm-os/src/jobs.ts'
import { createProcessCoprocessor, PROC_ACTIVITY_FORMAT, processLiveStatus } from '../packages/wasm-os/src/proc-coprocessor.ts'
import { createKernelSession, KERNEL_PROTOCOL, procTreeKernelTransport, type KernelTransport, type KernelUpdate } from '../packages/wasm-os/src/notebook-kernel.ts'
import type { OsApp, ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { present } from './present.ts'

test('interactions and saves guard process basis, file protection, and reject stale or unsafe inputs', async () => {
  const proc = {
    incarnation: 'inc-1',
    step: 3,
    checkpointRoot: 'cas:sha256-' + 'a'.repeat(64),
    stateRoot: 'cas:sha256-' + 'b'.repeat(64),
    lastInput: 'in-1',
    status: 'waiting',
    waitReason: 'stdin',
    fileGuard: { path: '/shared/note.txt' },
  } as unknown as ProcRecord
  const updates = interactionUpdates('p1', [
    { opKind: 'stdin', data: 'hello' },
    { opKind: 'interaction', steps: [{ data: '\x18y\r', expect: { status: 'exited', write: '/shared/note.txt' } }] },
  ], 'proc-tree/p1')
  const checked = checkedInteraction('p1', proc, updates, 'proc-tree/p1')
  assert.equal(checked.length, 1, 'the tree names the drive that takes the file')
  assert.equal(present(checked[0]).input.arguments.inputAfter, 'in-1')
  assert.deepEqual(present(checked[0]).input.arguments.expectedProcess, { stateRoot: proc.stateRoot, incarnation: 'inc-1' })

  // Nearest rejected cases: mismatched fileGuard path & non-waiting process
  assert.throws(() => checkedInteraction('p1', { ...proc, fileGuard: { path: '/shared/other.txt', digest: '' } }, updates, 'proc-tree/p1'), /proc:file_changed/u)
  assert.throws(() => checkedInteraction('p1', { ...proc, status: 'exited' }, updates, 'proc-tree/p1'), /proc:prompt_changed/u)

  // A saved submission is replayed only on the process tree it was planned for
  const task = await planProcOperation({ id: 'op-1', scope: 'log-1', pid: 'p1', topic: 'proc-tree/p1', updates, read: async () => ({ proc }),
    expected: { incarnation: proc.incarnation, step: proc.step, checkpointRoot: proc.checkpointRoot, stateRoot: proc.stateRoot, lastInput: proc.lastInput ?? null } })
  assert.equal(validProcSubmission(task, 'proc-tree/p1'), true)
  assert.equal(validProcSubmission(task, 'proc-tree/other'), false)

  // nano's file is protected from concurrent changes, and Enter in a line program saves to the drive
  const started = (argv: string[], cwd?: string) => launchUpdates({ name: 'dev', argv, pid: 'nano-1', tty: { cols: 80, rows: 24 }, cwd })[1]?.input
  assert.deepEqual(started(['nano', '../a.txt'], '/mnt/shared/x'), { command: 'start', arguments: { pid: 'nano-1', protectFile: '/shared/a.txt' } })
  for (const [argv, cwd] of [[['nano', '/tmp/a.txt'], '/mnt'], [['nano', '-v'], '/mnt'], [['nano', 'a.txt']], [['cat', 'a.txt'], '/mnt']] as [string[], string?][])
    assert.deepEqual(started(argv, cwd), { command: 'start', arguments: { pid: 'nano-1' } })
  assert.equal(posixTerminalInputPolicy({ data: '\r', tty: { cols: 80, rows: 24, raw: false, echo: true, blockingStdin: true } }).flushVfs, true)

  // guardSave builds ancestor assertReads and rejects stale reads or directory deletes
  const expected = ({
    '/shared': { kind: 'dir', version: 1 },
    '/shared/note.txt': { kind: 'file', version: 2, opId: 'op-0' },
  } as import('../packages/wasm-os/src/proc-interactions.ts').DriveReads)
  const guard = guardSave([{ command: 'writeFile', arguments: { path: '/shared/note.txt' } }], expected, expected)
  assert.equal(guard.topic, 'vfs')
  assert.equal(guard.command, 'assertReads')
  assert.deepEqual(Object.keys((guard.input.arguments.basedOnReads as object)).sort(), ['/shared', '/shared/note.txt'])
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
      simulate: async () => ({ outcomes: [{ outcome: 'accepted' }], states: {} }),
      effectFree: true,
    }),
    /proc:effect_boundary/u,
  )
})

test('incomplete notebook preview cannot authorize a multi-update fork', async () => {
  let signed = false
  const transport = procTreeKernelTransport({
    async submit() { signed = true; throw Error('unexpected submit') },
  } as unknown as OsApp, { simulate: async () => ({ outcomes: [{ outcome: 'accepted' }] }) })
  const updates: KernelUpdate[] = ['fork', 'setPermissions'].map(command => ({ topic: 'procs', command, input: { command, arguments: {} } }))
  const error = await transport.apply(updates, { check() {} }).catch(error => error)
  assert.equal(signed, false, 'a partial preview must not be signed')
  assert.equal(error.code, 'kernel:refused')
})

test('createProcessCoprocessor coordinates multi-quantum stepping with baton leases for any POSIX proc-tree process', async () => {
  let step = 1
  let status = 'yielded'
  let t = 1000
  const events: ("refused" | "settled" | "budget" | "stepped" | "peer-stepping")[] = []
  assert.deepEqual(processLiveStatus({ status: 'waiting', waitReason: 'http', owner: 'peer-a', step: 2 }, { deviceKey: 'peer-b' }), {
    state: 'waiting-http', step: 2, incarnation: null, cooperative: false, waitingForOtherOwner: true, owner: 'peer-a', httpRequest: null,
  })
  const coproc = createProcessCoprocessor({
    pid: 'py-1',
    peerId: 'peer-b',
    now: () => t,
    getProc: async () => ({ pid: 'py-1', status, step }),
    stepProc: async () => { step += 1; status = 'waiting'; return { stepped: true, yielded: false, proc: { pid: 'py-1', status, step } } },
    onStatus: ev => events.push(ev.event),
  })
  // Remote baton lease defers duplicate stepping on step 1
  coproc.notifyRemote({ format: PROC_ACTIVITY_FORMAT, pid: 'py-1', peerId: 'peer-a', by: 'Alice', status: 'stepping', step: 1, leaseUntil: 3000 })
  const deferred = await coproc.tick()
  assert.equal(deferred.action, 'deferred')
  assert.equal(step, 1)
  // Lease expires -> peer-b takes over deterministically and finishes the process
  t = 4000
  const stepped = await coproc.tick()
  assert.equal(stepped.action, 'stepped')
  assert.equal(step, 2)
  assert.equal(coproc.stepsTaken, 1)
  coproc.stop()
})

test('relay ignores leases for a replaced process', async () => {
  const runner = createProcessCoprocessor({
    pid: 'editor', peerId: 'local', mode: 'relay', now: () => 100, leaseMs: 200,
    getProc: async () => ({ pid: 'editor', status: 'yielded', step: 0, incarnation: 2 }),
    stepProc: async () => ({ stepped: true, yielded: false }),
  })
  try {
    runner.notifyRemote({ format: PROC_ACTIVITY_FORMAT, pid: 'editor', peerId: 'remote',
      status: 'stepping', step: 0, incarnation: 1, leaseUntil: Number.MAX_SAFE_INTEGER })
    assert.ok(runner.activeLease)
    assert.equal(runner.activeLease.leaseUntil, 300)
    assert.equal((await runner.tick()).action, 'stepped', 'a previous incarnation cannot defer step zero')
  } finally { runner.stop() }
})

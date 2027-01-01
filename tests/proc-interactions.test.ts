// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  guardProcessInput, interactionUpdates, posixTerminalInputPolicy,
} from '../packages/wasm-os/src/proc-interactions.ts'
import { launchUpdates } from '../packages/wasm-os/src/jobs.ts'
import { createProcessCoprocessor, PROC_ACTIVITY_FORMAT, processLiveStatus } from '../packages/wasm-os/src/proc-coprocessor.ts'
import { createKernelSession, KERNEL_PROTOCOL, procTreeKernelTransport, type KernelTransport, type KernelUpdate } from '../packages/wasm-os/src/notebook-kernel.ts'
import type { OsApp, ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { present } from './present.ts'

test('interactions guard process basis, reject unsafe inputs, and launch nano file protection', async () => {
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
  const guarded = guardProcessInput(updates, { pid: 'p1', proc, topic: 'proc-tree/p1' })
  assert.equal(guarded.length, 1, 'the tree names the drive that takes the file')
  assert.equal(present(guarded[0]).input.arguments.inputAfter, 'in-1')
  assert.deepEqual(present(guarded[0]).input.arguments.expectedProcess, { stateRoot: proc.stateRoot, incarnation: 'inc-1' })

  // Nearest rejected cases: wrong topic/pid or http delivery
  assert.throws(() => guardProcessInput(updates, { pid: 'p2', proc, topic: 'proc-tree/p1' }), /proc:prompt_changed/u)
  assert.throws(() => guardProcessInput(updates, { pid: 'p1', proc, topic: 'proc-tree/other' }), /proc:prompt_changed/u)

  // nano's file is protected from concurrent changes, and Enter in a line program saves to the drive
  const started = (argv: string[], cwd?: string) => launchUpdates({ name: 'dev', argv, pid: 'nano-1', tty: { cols: 80, rows: 24 }, cwd })[1]?.input
  assert.deepEqual(started(['nano', '../a.txt'], '/mnt/shared/x'), { command: 'start', arguments: { pid: 'nano-1', protectFile: '/shared/a.txt' } })
  for (const [argv, cwd] of [[['nano', '/tmp/a.txt'], '/mnt'], [['nano', '-v'], '/mnt'], [['nano', 'a.txt']], [['cat', 'a.txt'], '/mnt']] as [string[], string?][])
    assert.deepEqual(started(argv, cwd), { command: 'start', arguments: { pid: 'nano-1' } })
  assert.equal(posixTerminalInputPolicy({ data: '\r', tty: { cols: 80, rows: 24, raw: false, echo: true, blockingStdin: true } }).flushVfs, true)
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
  assert.deepEqual(processLiveStatus({
    status: 'waiting', waitReason: 'input', owner: 'peer-a', step: 2,
    exchanges: [{ id: 1, digest: '0'.repeat(64), method: 'GET', url: 'https://example.org/', headers: [], body: null, n: 0, got: 0, taken: 0 }],
  }, { deviceKey: 'peer-b' }), {
    state: 'waiting-http', step: 2, incarnation: null, cooperative: false, waitingForOtherOwner: true, owner: 'peer-a',
    httpRequest: { id: '1', url: 'https://example.org/', method: 'GET' },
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

test('a step that settles after what interrupted it is done is taken up again', async () => {
  let attempts = 0, finish = () => {}
  const settled = new Promise<void>(resolve => { finish = resolve })
  let release = () => {}
  const late = new Promise<void>(resolve => { release = resolve })
  const runner = createProcessCoprocessor({
    pid: 'sh-1', peerId: 'local',
    getProc: async () => ({ pid: 'sh-1', status: attempts > 1 ? 'waiting' : 'yielded', step: 1 }),
    stepProc: async () => {
      if (++attempts === 1) { await late; throw new Error('the step was interrupted') }
      finish()
      return { stepped: true, yielded: false, proc: { pid: 'sh-1', status: 'waiting', step: 2 } }
    },
  })
  try {
    const first = runner.tick()
    await new Promise(resolve => setTimeout(resolve, 10))
    await runner.interrupt(async () => {})
    await new Promise(resolve => setTimeout(resolve, 20)) // the wake of the interrupt finds the step still under way
    assert.equal(attempts, 1)
    release()
    assert.equal((await first).action, 'interrupted')
    await settled
    assert.equal(attempts, 2)
  } finally { runner.stop() }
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

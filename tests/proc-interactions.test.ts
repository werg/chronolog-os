// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  checkedInteraction, guardSave, interactionUpdates, planProcOperation, posixTerminalInputPolicy, prepareProcessSubmission,
  roomTemplatePermissions, terminalJobStart, validProcSubmission,
} from '../packages/wasm-os/src/proc-interactions.ts'
import { createProcessCoprocessor, PROC_ACTIVITY_FORMAT, processLiveStatus } from '../packages/wasm-os/src/proc-coprocessor.ts'
import { createKernelSession, ensureWarmNotebookKernel, KERNEL_PROTOCOL, kernelTemplateProfile, procTreeKernelTransport, type KernelTransport, type KernelUpdate } from '../packages/wasm-os/src/notebook-kernel.ts'
import { ensureWarmProcessTemplate, ensureWarmPythonRepl, findWarmProcessTemplate } from '../packages/wasm-os/src/proc-templates.ts'
import type { OsApp, ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { present } from './present.ts'

// What the proc-tree reducer records for an administrator's root `tpl-*` spawn with these arguments.
const templateSpawned = (args: Record<string, unknown>) => ({ argv: args.argv, env: args.env, cwd: args.cwd, ...(String(args.pid).startsWith('tpl-') ? { sharedTemplate: true } : {}) })
const kernelTemplate = { ...kernelTemplateProfile(), sharedTemplate: true }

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
  assert.deepEqual(terminalJobStart(['nano', '/mnt/shared/a.txt'], 'nano-1', '/mnt/shared'), { pid: 'nano-1', protectFile: '/shared/a.txt' })
  assert.equal(posixTerminalInputPolicy({ data: '\r', tty: { cols: 80, rows: 24, raw: false, echo: true, blockingStdin: true } }).flushVfs, true)
  // A room closed to guests lets only writers fork its templates, and nobody but administrators type into them
  assert.deepEqual(roomTemplatePermissions({ who: 'none', topics: null }), { compute: 'writers', deliver: 'admins', signal: 'admins', fork: 'writers' })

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

test('an input goes out as the trial it follows, so its program does not run again; a trial on a branch is not the log\'s', async () => {
  const proc = (({ incarnation: 'inc-1', step: 1, checkpointRoot: 'cp', stateRoot: 'st', status: 'waiting', waitReason: 'stdin' } as unknown) as import('../packages/wasm-os/src/shapes.ts').ProcRecord)
  const updates = [{ topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: { pid: 'p1', kind: 'stdin', data: 'x' } } }]
  const planned = (named: { operationId?: string, authorTimeMs?: number }) => planProcOperation({ id: 'op-1', scope: 'log-1', pid: 'p1', updates, read: async () => ({ proc }),
    simulate: async submission => {
      assert.equal('from' in submission, false)
      return { outcomes: [{ outcome: 'accepted' }], states: { procs: { procs: { p1: proc } } }, ...named }
    } })
  const task = await planned({ operationId: 'op-1', authorTimeMs: 5 })
  assert.deepEqual(task.intent.submission.from, { operationId: 'op-1', authorTimeMs: 5 })
  assert.equal(validProcSubmission(task, 'procs'), true)
  assert.equal(validProcSubmission({ ...task, intent: { ...task.intent, submission: { ...task.intent.submission, from: { operationId: 'op-2', authorTimeMs: 5 } } } }, 'procs'), false)
  for (const other of [{}, { operationId: 'sim.1', authorTimeMs: 5 }]) assert.equal((await planned(other)).intent.submission.from, undefined)
})

test('only a refused template fork can trigger a cold notebook launch', async () => {
  const descriptorRef = 'cas:sha256-' + 'a'.repeat(64)
  const templatePid = 'tpl-python-kernel-aaaaaaaaaaaa'
  const ready = { ...kernelTemplate, status: 'waiting', waitReason: 'stdin', descriptorRef, step: 1,
    stdout: `\x1e${KERNEL_PROTOCOL} {"type":"ready"}\n` }
  for (const stage of ['preview', 'submit', 'resume', 'interrupted', 'readback']) {
    const commands: string[] = []
    const stop = new AbortController()
    // a stand-in session; some stages swap its `query`
    const app: {
      query: (topic: string, input?: unknown) => Promise<unknown>
      submit: (submission: { updates: KernelUpdate[] }) => Promise<{ materialized: () => Promise<{ outcome: string, rejectionCode?: string | null }> }>
    } = {
      query: async (_, input) => ({ ...ready, pid: (input as { arguments: { pid: string } }).arguments.pid }),
      async submit({ updates }) {
        const command = present(updates[0]).command
        commands.push(command)
        if (command === 'fork' && stage === 'interrupted') stop.abort()
        const rejectionCode = command === 'fork' && !['resume', 'readback'].includes(stage) ? 'proc:unknown_pid' :
          command === 'step' ? 'proc:compute_denied' : null
        return { materialized: async () => rejectionCode ? { outcome: 'rejected', rejectionCode } : { outcome: 'accepted' } }
      },
    }
    const simulate = stage === 'preview' ? async ({ updates }: { updates: KernelUpdate[] }) => ({
      outcomes: updates.map(u => u.command === 'fork' ? { outcome: 'rejected', reason: 'proc:fork_denied' } : { outcome: 'accepted' }),
    }) : null
    const lost = Object.assign(Error('child read unavailable'), { code: 'proc:unknown_pid' })
    if (stage === 'readback') app.query = async (_, input) => {
      const pid = (input as { arguments: { pid: string } }).arguments.pid
      if (pid !== templatePid) throw lost
      return { ...ready, pid }
    }
    if (stage === 'resume') app.query = async (_, input) => {
      const pid = (input as { arguments: { pid: string } }).arguments.pid
      return pid === templatePid ? { ...ready, pid } : { pid, status: 'yielded' }
    }
    const session = createKernelSession({ transport: procTreeKernelTransport(app as unknown as OsApp, { simulate }),
      descriptorRef, templatePid, window: 'nb-test', newId: () => 'child' })
    const pending = session.spawn(stop.signal)
    if (stage === 'readback') {
      const error = await pending.catch(cause => cause)
      assert.equal(error, lost, 'a failed child read must not retry a committed fork')
      assert.deepEqual(commands, ['fork'], 'a failed child read must not retry a committed fork')
    } else if (stage === 'resume') {
      await assert.rejects(pending, { code: 'kernel:refused', reason: 'proc:compute_denied' })
      assert.deepEqual(commands, ['fork', 'step'])
    } else if (stage === 'interrupted') {
      await assert.rejects(pending, { code: 'kernel:interrupted' })
      assert.deepEqual(commands, ['fork'], 'interruption must prevent a cold retry')
    } else {
      const result = await pending.catch(() => null)
      assert.ok(result, 'a refused template fork must cold start')
      assert.deepEqual(commands, stage === 'preview' ? ['spawn'] : ['fork', 'spawn'], 'a refused template fork must cold start')
    }
  }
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

test('template discovery only treats an absent binding as a cold start', async () => {
  const descriptorRef = 'cas:sha256-' + '7'.repeat(64)
  for (const ensure of [ensureWarmNotebookKernel, ensureWarmPythonRepl]) {
    const failure = new Error('CAS read failed')
    let submissions = 0
    const app: { query: (topic?: string) => Promise<never>, submit: () => Promise<never> } = {
      query: async () => { throw failure },
      submit: async () => { submissions++; throw Error('unexpected launch') },
    }
    const error = await ensure(app, { descriptorRef }).catch(error => error)
    assert.equal(submissions, 0, 'a failed read must not launch a duplicate template')
    assert.equal(error, failure)
    app.query = async topic => { throw Error('SESSION_TOPIC_NOT_QUERYABLE:' + topic) }
    await assert.rejects(ensure(app, { descriptorRef }), /unexpected launch/u)
    assert.equal(submissions, 1)
    app.query = async topic => { throw Error('UNKNOWN_TOPIC:' + topic) }
    await assert.rejects(ensure(app, { descriptorRef }), /unexpected launch/u)
    assert.equal(submissions, 2)
  }
})

test('template warm-up never approves a process it did not boot, and a refused seed launches cold', async () => {
  const ref = 'cas:sha256-' + 'c'.repeat(64)
  const bindings = new Map([['os/desktop', { config: { jobs: { sqlite3: { descriptor: ref, argv: ['sqlite3'] } } } }]])
  const lookalike = { pid: 'x', status: 'waiting', waitReason: 'stdin', descriptorRef: ref, step: 1, stdout: 'sqlite> ',
    argv: ['sqlite3'], env: {}, cwd: '/mnt/shared', permissions: { compute: 'writers', deliver: 'writers', signal: 'owner', fork: 'writers' } }
  const submitted: unknown[] = []
  const app = {
    session: { authority: { latest: () => ({ registers: { bindings } }) } },
    query: async () => lookalike,
    submit: async (op: unknown) => { submitted.push(op); return { materialized: async () => ({ outcome: 'accepted' }) } },
  }
  const warm = await ensureWarmProcessTemplate(app as unknown as OsApp, { jobName: 'sqlite3', permissions: roomTemplatePermissions({ who: 'anyone', topics: null }) })
  assert.equal(warm.skipped, 'foreign', 'a writer\'s look-alike at the template PID must not be approved')
  assert.equal(warm.reused, false)
  assert.deepEqual(submitted, [], 'a foreign template must not have its permissions reconciled')

  // The notebook's kernel is booted by the same rule.
  const readyFrame = `\x1e${KERNEL_PROTOCOL} ${JSON.stringify({ type: 'ready', implementation: 'cpython', python: '3.13' })}\n`
  const kernelLookalike = { ...lookalike, ...kernelTemplateProfile(), stdout: readyFrame }
  const warmKernel = await ensureWarmNotebookKernel({ ...app, query: async () => kernelLookalike } as unknown as OsApp, { descriptorRef: ref })
  assert.deepEqual([warmKernel.skipped, warmKernel.reused, submitted.length], ['foreign', false, 0])

  // Nor is one found for a fork: it needs the administrator's mark and the same launch
  const booted = { ...lookalike, sharedTemplate: true, checkpointRoot: ref, permissions: { fork: 'anyone' } }
  const find = (proc: Record<string, unknown>) => findWarmProcessTemplate({ program: 'sqlite3', descriptorRef: ref, argv: ['sqlite3'], member: { role: 'guest' },
    session: { query: async () => proc } as unknown as OsApp })
  assert.ok(await find(booted))
  assert.equal(await find({ ...booted, sharedTemplate: undefined }), null)
  assert.equal(await find({ ...booted, argv: ['sqlite3', '-init', '/mnt/shared/evil.sql'] }), null)

  // A member who is not an administrator cannot boot the shared kernel template: the notebook starts cold.
  const descriptorRef = 'cas:sha256-' + 'd'.repeat(64)
  const readyLine = `\x1e${KERNEL_PROTOCOL} ${JSON.stringify({ type: 'ready', implementation: 'cpython', python: '3.13' })}\n`
  const procs = new Map<string, Record<string, unknown>>()
  const commands: string[] = []
  const transport: KernelTransport = {
    async get(pid: string) { return procs.get(pid) ?? null },
    async apply(updates: KernelUpdate[]) {
      const { command, input: { arguments: args } } = present(updates[0])
      const pid = args.pid as string
      commands.push(command + ':' + pid)
      if (pid.startsWith('tpl-')) {
        throw Object.assign(new Error('Only an administrator can do this. (proc:template_admin_required)'),
          { code: 'kernel:refused', reason: 'proc:template_admin_required' })
      }
      const spawned = { ...templateSpawned(args), pid, status: 'waiting', waitReason: 'stdin', descriptorRef, step: 1,
        checkpointRoot: 'cas:sha256-' + 'e'.repeat(64), incarnation: 1, stdout: readyLine }
      procs.set(pid, spawned)
      return { [pid]: spawned } as unknown as import('../packages/wasm-os/src/notebook-kernel.ts').KernelProcs
    },
  }
  const session = createKernelSession({ transport, window: 'nb-member', descriptorRef, templatePid: 'tpl-python-kernel-' + 'd'.repeat(12),
    autoSeedTemplate: true, newId: () => 'm1' })
  const kernel = await session.spawn().catch(() => null)
  assert.ok(kernel && kernel.forkedFromTemplate === undefined, 'a refused template seed must launch the kernel cold')
  assert.equal(commands.length, 2)
  assert.match(present(commands[0]), /^spawn:tpl-python-kernel-/u)
  assert.match(present(commands[1]), /^spawn:(?!tpl-)/u)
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

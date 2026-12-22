// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  describeOsProgram,
  formatProcessAddress,
  isProcessTreeTopic,
  parseProcessAddress,
  processGroupRoot,
  processTopicForPid,
  processTreeRoot,
  processTreeTopic,
  PROGRAM_INTERACTION_PROFILES,
} from '../packages/wasm-os/src/jobs.mjs'
import {
  checkedInteraction,
  guardSave,
  interactionUpdates,
  isCanonicalVfsPath,
  isCookedLineTty,
  isRawTuiTty,
  planProcOperation,
  posixTerminalInputPolicy,
  prepareProcessSubmission,
  roomProcessPermissions,
  roomTemplatePermissions,
  shouldCommitSharedResize,
  shouldRebaseLineInput,
  slimProcessRecord,
  slimProcessTree,
  slimStepHistory,
  stepHasContent,
  terminalJobApply,
  terminalJobUpdates,
  terminalPreviewBarrier,
  validProcSubmission,
} from '../packages/wasm-os/src/proc-interactions.mjs'
import { createProcessCoprocessor, PROC_ACTIVITY_FORMAT, processLiveStatus } from '../packages/wasm-os/src/proc-coprocessor.mjs'
import { createKernelSession, ensureWarmNotebookKernel, KERNEL_PROTOCOL, kernelTemplateProfile, procTreeKernelTransport } from '../packages/wasm-os/src/notebook-kernel.mjs'
import {
  collectJobContentHashes,
  ensureWarmProcessTemplate,
  ensureWarmProgramTemplates,
  ensureWarmPythonRepl,
  findWarmProcessTemplate,
  pythonReplProfile,
  pythonReplTemplatePid,
  templatePidFor,
  warmTemplateForkUpdates,
} from '../packages/wasm-os/src/proc-templates.mjs'

// What the proc-tree reducer records for an administrator's root `tpl-*` spawn with these arguments.
const templateSpawned = args => ({ argv: args.argv, env: args.env, cwd: args.cwd, ...(args.pid.startsWith('tpl-') ? { sharedTemplate: true } : {}) })
const kernelTemplate = { ...kernelTemplateProfile(), sharedTemplate: true }
const pythonTemplate = { ...pythonReplProfile(), cwd: '/mnt/shared', sharedTemplate: true }
import { prefetchOsProcess, prefetchOsShell } from '../packages/wasm-os/src/os-browser.mjs'

test('process-tree addressing helpers resolve roots, topics, and addresses and reject invalid PIDs', () => {
  assert.equal(processTreeTopic('p-1'), 'proc-tree/p-1')
  assert.equal(isProcessTreeTopic('proc-tree/p-1'), true)
  assert.equal(isProcessTreeTopic('procs'), false)
  assert.equal(isProcessTreeTopic('proc-tree/..'), false)
  assert.equal(processTreeRoot('proc-tree/root_1'), 'root_1')
  assert.equal(processTreeRoot('procs'), null)

  const procs = /** @type {Record<string, { pid: string, parentPid?: string }>} */ ({
    root: { pid: 'root' },
    child: { pid: 'child', parentPid: 'root' },
    grand: { pid: 'grand', parentPid: 'child' },
  })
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
  const proc = /** @type {any} a partial process record */ ({
    incarnation: 'inc-1',
    step: 3,
    checkpointRoot: 'cas:sha256-' + 'a'.repeat(64),
    stateRoot: 'cas:sha256-' + 'b'.repeat(64),
    lastInput: 'in-1',
    status: 'waiting',
    waitReason: 'stdin',
    fileGuard: { path: '/shared/note.txt' },
  })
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
    read: async () => ({ proc }),
  })
  assert.equal(validProcSubmission(task, 'proc-tree/p1'), true)
  assert.equal(validProcSubmission(task, 'proc-tree/other'), false)

  // guardSave builds ancestor assertReads and rejects stale reads or directory deletes
  assert.equal(isCanonicalVfsPath('/shared/note.txt'), true)
  assert.equal(isCanonicalVfsPath('/shared/../note.txt'), false)
  const expected = /** @type {import('../packages/wasm-os/src/proc-interactions.mjs').DriveReads} */ ({
    '/shared': { kind: 'dir', version: 1 },
    '/shared/note.txt': { kind: 'file', version: 2, opId: 'op-0' },
  })
  const guard = guardSave([{ command: 'writeFile', arguments: { path: '/shared/note.txt' } }], expected, expected)
  assert.equal(guard.topic, 'vfs')
  assert.equal(guard.command, 'assertReads')
  assert.deepEqual(Object.keys(/** @type {object} */ (guard.input.arguments.basedOnReads)).sort(), ['/shared', '/shared/note.txt'])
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
  assert.deepEqual(/** @type {any} the command's input */ (updates[0].input).permissions, { compute: 'anyone', deliver: 'anyone', signal: 'owner', fork: 'anyone' })
  assert.deepEqual(/** @type {any} the command's input */ (updates[1].input).arguments, { topic: 'os/desktop', protectFile: '/shared/a.txt' })
})

test('ensureWarmNotebookKernel skips missing program, reuses clean ready template, and refuses dirty template', async () => {
  const noProg = await ensureWarmNotebookKernel(/** @type {any} a partial fake */ ({ query: async () => null }))
  assert.deepEqual(noProg, { pid: null, skipped: 'no_kernel_program' })

  const ref = 'cas:sha256-' + '1'.repeat(64)
  const cleanProc = {
    ...kernelTemplate,
    status: 'waiting',
    waitReason: 'stdin',
    descriptorRef: ref,
    step: 2,
    stdout: `\x1e${KERNEL_PROTOCOL} ${JSON.stringify({ type: 'ready', implementation: 'cpython', python: '3.13' })}\n`,
  }
  const reused = await ensureWarmNotebookKernel(/** @type {any} a partial fake */ ({
    query: async topic => topic === 'wm' ? { apps: { 'python-kernel': { descriptorRef: ref } } } : cleanProc,
  }))
  assert.deepEqual(reused, { pid: 'tpl-python-kernel-' + '1'.repeat(12), step: 2, reused: true })

  const dirty = await ensureWarmNotebookKernel(/** @type {any} a partial fake */ ({
    query: async topic => topic === 'wm' ? { apps: { 'python-kernel': { descriptorRef: ref } } } : { ...cleanProc, lastInput: 'cell-1' },
  }))
  assert.deepEqual(dirty, { pid: 'tpl-python-kernel-' + '1'.repeat(12), step: 2, reused: false, skipped: 'dirty' })
})

test('roomTemplatePermissions derives guest-forkable write-protected permissions and reconciles stale templates', async () => {
  assert.deepEqual(
    roomTemplatePermissions({ who: 'anyone', topics: null }),
    { compute: 'anyone', deliver: 'admins', signal: 'admins', fork: 'anyone' },
  )
  assert.deepEqual(
    roomTemplatePermissions({ who: 'none', topics: null }),
    { compute: 'writers', deliver: 'admins', signal: 'admins', fork: 'writers' },
  )

  const ref = 'cas:sha256-' + '2'.repeat(64)
  const submitted = []
  const staleProc = {
    ...kernelTemplate,
    status: 'waiting',
    waitReason: 'stdin',
    descriptorRef: ref,
    step: 1,
    stdout: `\x1e${KERNEL_PROTOCOL} ${JSON.stringify({ type: 'ready', implementation: 'cpython', python: '3.13' })}\n`,
    permissions: { compute: 'writers', deliver: 'admins', signal: 'admins', fork: 'writers' },
  }
  const reconciled = await ensureWarmNotebookKernel(/** @type {any} a partial fake */ ({
    query: async topic => topic === 'wm' ? { apps: { 'python-kernel': { descriptorRef: ref } } } : staleProc,
    submit: async op => {
      submitted.push(op)
      staleProc.permissions = /** @type {any} the command's arguments */ (op.updates[0].input).arguments.permissions
      return { materialized: async () => ({ outcome: 'accepted' }) }
    },
  }), { permissions: roomTemplatePermissions({ who: 'anyone', topics: null }) })
  assert.equal(reconciled.reused, true)
  assert.equal(reconciled.permissionsUpdated, true)
  assert.equal(submitted.length, 1)
  assert.equal(submitted[0].updates[0].command, 'setPermissions')
  assert.deepEqual(submitted[0].updates[0].input.arguments.permissions, {
    compute: 'anyone', deliver: 'admins', signal: 'admins', fork: 'anyone',
  })
})

test('createKernelSession falls back to cold spawn when template fork returns proc:fork_denied', async () => {
  const ref = 'cas:sha256-' + '3'.repeat(64)
  const tplPid = 'tpl-python-kernel-' + '3'.repeat(12)
  const seen = []
  const readyLine = `\x1e${KERNEL_PROTOCOL} ${JSON.stringify({ type: 'ready', implementation: 'cpython', python: '3.13' })}\n`
  const replyLine = id => `\x1e${KERNEL_PROTOCOL} ${JSON.stringify({ type: 'execute_reply', id, status: 'ok', execution_count: 1, outputs: [] })}\n`
  /** @type {Map<string, any>} */
  const procs = new Map([[tplPid, {
    ...kernelTemplate, pid: tplPid, status: 'waiting', waitReason: 'stdin', descriptorRef: ref,
    step: 1, checkpointRoot: 'cas:sha256-' + 'a'.repeat(64), incarnation: 1, stdout: readyLine,
  }]])
  const transport = {
    async get(pid) { return procs.get(pid) ?? null },
    async apply(updates) {
      seen.push(updates.map(u => u.command))
      const first = updates[0]
      if (first.command === 'fork') {
        throw Object.assign(new Error('You cannot copy this program. (proc:fork_denied)'), { code: 'kernel:refused', reason: 'proc:fork_denied' })
      }
      if (first.command === 'spawn') {
        const pid = first.input.arguments.pid
        const spawned = { pid, status: 'waiting', waitReason: 'stdin', descriptorRef: ref, step: 1, checkpointRoot: 'cas:sha256-' + 'b'.repeat(64), incarnation: 1, stdout: readyLine }
        procs.set(pid, spawned)
        return { [pid]: spawned }
      }
      if (first.command === 'deliver') {
        const pid = first.input.arguments.pid
        const req = JSON.parse(first.input.arguments.data)
        const reply = replyLine(req.id)
        const next = { ...procs.get(pid), step: 2, stdout: readyLine + reply, stdoutDelta: reply }
        procs.set(pid, next)
        return { [pid]: next }
      }
      return {}
    },
  }
  const session = createKernelSession({ transport, window: 'nb-win', descriptorRef: ref, templatePid: tplPid, newId: () => 'c1' })
  const res = await session.execute({ cell: 'cell-1', source: '1 + 1' })
  assert.ok(res.reply)
  assert.equal(res.reply.status, 'ok')
  assert.equal(res.kernel.forkedFromTemplate ?? false, false)
  assert.deepEqual(seen.slice(0, 2), [['fork', 'setPermissions', 'deliver'], ['spawn']])
})

test('prewarm reports only the process observed after permission reconciliation', async () => {
  const descriptorRef = 'cas:sha256-' + '6'.repeat(64)
  const permissions = roomTemplatePermissions({ who: 'anyone', topics: null })
  for (const ensure of [ensureWarmNotebookKernel, ensureWarmPythonRepl]) {
    const stdout = ensure === ensureWarmPythonRepl ? '>>> ' : `\x1e${KERNEL_PROTOCOL} {"type":"ready"}\n`
    const initial = { ...(ensure === ensureWarmPythonRepl ? pythonTemplate : kernelTemplate), descriptorRef, stdout, step: 1, status: 'waiting', waitReason: 'stdin',
      permissions: roomTemplatePermissions({ who: 'none', topics: null }) }
    for (const successor of [
      { ...initial, step: 2, permissions, lastInput: 'cell' },
      { ...initial, step: 2 },
      null,
    ]) {
      let state = /** @type {typeof initial | null} */ (initial)
      const histories = []
      const result = await ensure(/** @type {any} a partial fake */ ({
        query: async (_, request) => { histories.push(request.arguments.history); return state },
        submit: async () => ({ materialized: async () => ({ outcome: 'accepted' }) }),
        caughtUp: async () => { state = successor },
      }), { descriptorRef, permissions })
      assert.equal(result.reused, false, 'a stale template must not be reported as reused')
      assert.equal(result.step, successor?.step ?? null)
      assert.equal(result.skipped, 'stale')
      assert.deepEqual(histories, ['refs', 'refs'])
    }
  }
})

test('ensureWarmPythonRepl pre-warms and reconciles permissions on shared proc-tree/tpl-python-repl-<hash>', async () => {
  const ref = 'cas:sha256-' + '4'.repeat(64)
  const expectedPid = pythonReplTemplatePid(ref)
  assert.equal(expectedPid, 'tpl-python-repl-' + '4'.repeat(12))
  const submitted = []
  /** @type {any} */
  let state = null
  const app = {
    session: { authority: { latest: () => ({ registers: { bindings: new Map([['os/desktop', { config: { jobs: { python3: { descriptor: ref } } } }]]) } }) } },
    query: async () => state,
    submit: async op => {
      submitted.push(op)
      const u = op.updates[0]
      if (u.command === 'spawn') {
        state = {
          ...templateSpawned(u.input.arguments),
          pid: expectedPid, status: 'waiting', waitReason: 'stdin', descriptorRef: ref, step: 1,
          stdout: 'Python 3.13.18\r\n>>> ', permissions: u.input.arguments.permissions,
        }
      } else if (u.command === 'setPermissions') {
        state = { ...state, permissions: u.input.arguments.permissions }
      }
      return { materialized: async () => ({ outcome: 'accepted' }) }
    },
  }
  const warm = await ensureWarmPythonRepl(/** @type {any} a partial fake */ (app), { permissions: roomTemplatePermissions({ who: 'none', topics: null }) })
  assert.equal(warm.pid, expectedPid)
  assert.equal(warm.topic, `proc-tree/${expectedPid}`)
  assert.equal(warm.reused, false)
  assert.equal(warm.ready, true)
  assert.deepEqual(state.permissions, { compute: 'writers', deliver: 'admins', signal: 'admins', fork: 'writers' })

  // Widening room to write-anonymous reconciles permissions in place without re-spawning
  const upgraded = await ensureWarmPythonRepl(/** @type {any} a partial fake */ (app), { permissions: roomTemplatePermissions({ who: 'anyone', topics: null }) })
  assert.equal(upgraded.reused, true)
  assert.equal(upgraded.permissionsUpdated, true)
  assert.deepEqual(state.permissions, { compute: 'anyone', deliver: 'admins', signal: 'admins', fork: 'anyone' })
  assert.equal(submitted.length, 2)
})

test('ensureWarmProcessTemplate pre-warms any slow runtime job with write-protected permissions', async () => {
  const ref = 'cas:sha256-' + '5'.repeat(64)
  /** @type {any} */
  let state = null
  const app = {
    session: { authority: { latest: () => ({ registers: { bindings: new Map([['os/desktop', { config: { jobs: { sqlite3: { descriptor: ref, argv: ['sqlite3', ':memory:'] } } } }]]) } }) } },
    query: async () => state,
    submit: async op => {
      const u = op.updates[0]
      if (u.command === 'spawn') {
        state = {
          ...templateSpawned(u.input.arguments),
          pid: u.input.arguments.pid, status: 'waiting', waitReason: 'stdin', descriptorRef: ref, step: 1,
          stdout: 'sqlite> ', permissions: u.input.arguments.permissions,
        }
      }
      return { materialized: async () => ({ outcome: 'accepted' }) }
    },
  }
  const warm = await ensureWarmProcessTemplate(/** @type {any} a partial fake */ (app), {
    jobName: 'sqlite3',
    permissions: roomTemplatePermissions({ who: 'anyone', topics: null }),
    readyCheck: p => typeof p?.stdout === 'string' && p.stdout.includes('sqlite>'),
  })
  assert.ok(warm.pid)
  assert.match(warm.pid, /^tpl-sqlite3-5{12}-[0-9a-f]{8}$/u)
  assert.equal(warm.topic, `proc-tree/${warm.pid}`)
  assert.equal(warm.reused, false)
  assert.equal(warm.ready, true)
  assert.deepEqual(state.permissions, { compute: 'anyone', deliver: 'admins', signal: 'admins', fork: 'anyone' })
})

test('only a refused template fork can trigger a cold notebook launch', async () => {
  const descriptorRef = 'cas:sha256-' + 'a'.repeat(64)
  const templatePid = 'tpl-python-kernel-aaaaaaaaaaaa'
  const ready = { ...kernelTemplate, status: 'waiting', waitReason: 'stdin', descriptorRef, step: 1,
    stdout: `\x1e${KERNEL_PROTOCOL} {"type":"ready"}\n` }
  for (const stage of ['preview', 'submit', 'resume', 'interrupted', 'readback']) {
    const commands = []
    const stop = new AbortController()
    // a stand-in session; some stages swap its `query`
    /** @type {any} */
    const app = {
      query: async (_, /** @type {{ arguments?: any }} */ { arguments: { pid } }) => ({ ...ready, pid }),
      async submit(/** @type {{ updates?: any }} */ { updates }) {
        const command = updates[0].command
        commands.push(command)
        if (command === 'fork' && stage === 'interrupted') stop.abort()
        const rejectionCode = command === 'fork' && !['resume', 'readback'].includes(stage) ? 'proc:unknown_pid' :
          command === 'step' ? 'proc:compute_denied' : null
        return { materialized: async () => rejectionCode ? { outcome: 'rejected', rejectionCode } : { outcome: 'accepted' } }
      },
    }
    const simulate = stage === 'preview' ? async (/** @type {{ updates?: any }} */ { updates }) => ({
      outcomes: updates.map(u => u.command === 'fork' ? { outcome: 'rejected', reason: 'proc:fork_denied' } : { outcome: 'accepted' }),
    }) : null
    const lost = Object.assign(Error('child read unavailable'), { code: 'proc:unknown_pid' })
    if (stage === 'readback') app.query = async (_, /** @type {{ arguments?: any }} */ { arguments: { pid } }) => {
      if (pid !== templatePid) throw lost
      return { ...ready, pid }
    }
    if (stage === 'resume') app.query = async (_, /** @type {{ arguments?: any }} */ { arguments: { pid } }) =>
      pid === templatePid ? { ...ready, pid } : { pid, status: 'yielded' }
    const session = createKernelSession({ transport: procTreeKernelTransport(app, { simulate }),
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

test('an aborted kernel launch does not touch the template or submit a preview', async () => {
  const calls = []
  const session = createKernelSession({
    window: 'nb-test', templatePid: 'tpl-test', descriptorRef: 'cas:sha256-' + 'a'.repeat(64),
    transport: /** @type {any} a partial fake */ ({ get: async () => { calls.push('get'); return null }, apply: async () => { calls.push('apply') } }),
  })
  const error = await session.spawn(AbortSignal.abort()).catch(error => error)
  assert.deepEqual(calls, [], 'an abandoned launch must skip template reads')
  assert.equal(error.code, 'kernel:interrupted')
})

test('incomplete notebook preview cannot authorize a multi-update fork', async () => {
  let signed = false
  const transport = procTreeKernelTransport(/** @type {any} a partial fake */ ({
    async submit() { signed = true; throw Error('unexpected submit') },
  }), { simulate: async () => ({ outcomes: [{ outcome: 'accepted' }] }) })
  const updates = ['fork', 'setPermissions'].map(command => ({ topic: 'procs', command }))
  const error = await transport.apply(/** @type {any} refused updates */ (updates), { check() {} }).catch(error => error)
  assert.equal(signed, false, 'a partial preview must not be signed')
  assert.equal(error.code, 'kernel:refused')
})

test('template discovery only treats an absent binding as a cold start', async () => {
  const descriptorRef = 'cas:sha256-' + '7'.repeat(64)
  for (const ensure of [ensureWarmNotebookKernel, ensureWarmPythonRepl]) {
    const failure = new Error('CAS read failed')
    let submissions = 0
    const app = {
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
  const submitted = []
  const app = {
    session: { authority: { latest: () => ({ registers: { bindings } }) } },
    query: async () => lookalike,
    submit: async op => { submitted.push(op); return { materialized: async () => ({ outcome: 'accepted' }) } },
  }
  const warm = await ensureWarmProcessTemplate(/** @type {any} a partial fake */ (app), { jobName: 'sqlite3', permissions: roomTemplatePermissions({ who: 'anyone', topics: null }) })
  assert.equal(warm.skipped, 'foreign', 'a writer\'s look-alike at the template PID must not be approved')
  assert.equal(warm.reused, false)
  assert.deepEqual(submitted, [], 'a foreign template must not have its permissions reconciled')

  // A member who is not an administrator cannot boot the shared kernel template: the notebook starts cold.
  const descriptorRef = 'cas:sha256-' + 'd'.repeat(64)
  const readyLine = `\x1e${KERNEL_PROTOCOL} ${JSON.stringify({ type: 'ready', implementation: 'cpython', python: '3.13' })}\n`
  const procs = new Map()
  const commands = []
  const transport = {
    async get(pid) { return procs.get(pid) ?? null },
    async apply(updates) {
      const { command, input: { arguments: args } } = updates[0]
      commands.push(command + ':' + args.pid)
      if (args.pid.startsWith('tpl-')) {
        throw Object.assign(new Error('Only an administrator can do this. (proc:template_admin_required)'),
          { code: 'kernel:refused', reason: 'proc:template_admin_required' })
      }
      const spawned = { ...templateSpawned(args), pid: args.pid, status: 'waiting', waitReason: 'stdin', descriptorRef, step: 1,
        checkpointRoot: 'cas:sha256-' + 'e'.repeat(64), incarnation: 1, stdout: readyLine }
      procs.set(args.pid, spawned)
      return { [args.pid]: spawned }
    },
  }
  const session = createKernelSession({ transport: /** @type {any} a partial fake */ (transport), window: 'nb-member', descriptorRef, templatePid: 'tpl-python-kernel-' + 'd'.repeat(12),
    autoSeedTemplate: true, newId: () => 'm1' })
  const kernel = await session.spawn().catch(() => null)
  assert.ok(kernel && kernel.forkedFromTemplate === undefined, 'a refused template seed must launch the kernel cold')
  assert.equal(commands.length, 2)
  assert.match(commands[0], /^spawn:tpl-python-kernel-/u)
  assert.match(commands[1], /^spawn:(?!tpl-)/u)
})

test('slimProcessTree strips historical stdout/frame payloads while preserving refs and live output', () => {
  const proc = {
    pid: 'p1',
    stdout: 'live-out',
    stepHistory: [
      { step: 1, stepId: 's1', checkpointRoot: 'cas:sha256-' + 'a'.repeat(64), stdout: 'big-1', frame: 'frame-1', timeMs: 10 },
      { step: 2, stepId: 's2', checkpointRoot: 'cas:sha256-' + 'b'.repeat(64), ramRoot: 'cas:sha256-' + 'c'.repeat(64) },
    ],
  }
  assert.equal(stepHasContent(/** @type {any} a partial step */ (proc.stepHistory[0])), true)
  assert.equal(stepHasContent(/** @type {any} a partial step */ (proc.stepHistory[1])), false)
  const slim = slimProcessTree(/** @type {any} partial records */ ({ p1: proc }))
  assert.ok(slim.p1.stepHistory)
  assert.equal(slim.p1.stdout, 'live-out')
  assert.equal(stepHasContent(slim.p1.stepHistory[0]), false)
  assert.deepEqual(slim.p1.stepHistory[0], { step: 1, stepId: 's1', checkpointRoot: 'cas:sha256-' + 'a'.repeat(64), timeMs: 10 })
  assert.equal(slimStepHistory(slim.p1.stepHistory), slim.p1.stepHistory)
  assert.equal(slimProcessRecord(slim.p1), slim.p1)
})

test('findWarmProcessTemplate discovers warm templates for any program on demand and warmTemplateForkUpdates appends caller updates', async () => {
  const sqliteDesc = 'cas:sha256-' + '8'.repeat(64)
  const ckpt = 'cas:sha256-' + '9'.repeat(64)
  const tplPid = templatePidFor({ program: 'sqlite3', descriptorRef: sqliteDesc, argv: ['sqlite3'], env: {}, cwd: '/mnt/shared' })
  const tplTopic = processTreeTopic(tplPid)
  const queried = []
  const booted = { argv: ['sqlite3'], env: {}, cwd: '/mnt/shared', sharedTemplate: true }
  // a squatter's look-alike is served in its place below
  /** @type {any} */
  let served = booted
  const session = {
    async query(topic, req) {
      queried.push([topic, req.arguments.pid])
      if (topic === tplTopic) {
        return {
          ...served,
          pid: tplPid, status: 'waiting', waitReason: 'stdin', descriptorRef: sqliteDesc,
          step: 1, checkpointRoot: ckpt, stdout: 'sqlite> ',
          permissions: { compute: 'anyone', deliver: 'admins', signal: 'admins', fork: 'anyone' },
        }
      }
      throw new Error('UNKNOWN_TOPIC:' + topic)
    },
  }
  const found = await findWarmProcessTemplate({
    program: 'sqlite3', descriptorRef: sqliteDesc, argv: ['sqlite3'], cwd: '/mnt/shared',
    session, member: { role: 'guest' },
  })
  assert.equal(found?.pid, tplPid)
  assert.equal(found?.topic, tplTopic)
  assert.deepEqual(queried, [[tplTopic, tplPid]])
  // A writer's look-alike at the template PID (no reducer mark), or a template booted with other
  // argv, env or cwd, is never offered for a fork.
  const { sharedTemplate: _, ...unmarked } = booted
  for (const [what, variant] of [['unmarked', unmarked], ['argv', { ...booted, argv: ['sqlite3', '-init', '/mnt/shared/evil.sql'] }],
    ['env', { ...booted, env: { SQLITE_HISTORY: '/mnt/shared/x' } }], ['cwd', { ...booted, cwd: '/tmp' }]]) {
    served = variant
    const squatted = await findWarmProcessTemplate({
      program: 'sqlite3', descriptorRef: sqliteDesc, argv: ['sqlite3'], cwd: '/mnt/shared', session, member: { role: 'guest' },
    })
    assert.equal(squatted, null, `a template that is not the one booted for this launch must not be forked (${what})`)
  }
  served = booted

  const updates = warmTemplateForkUpdates({
    topic: found.topic, templatePid: found.pid, childPid: 'sq-1',
    fromStep: 1, fromCheckpointRoot: ckpt,
    permissions: { compute: 'anyone', deliver: 'anyone', signal: 'owner', fork: 'anyone' },
    tty: { cols: 120, rows: 36 },
    extraUpdates: [{ topic: 'wm', command: 'openWindow', input: { command: 'openWindow', arguments: { id: 'w1' } } }],
  })
  assert.deepEqual(updates.map(u => `${u.topic}:${u.command}`), [
    `${tplTopic}:fork`, `${tplTopic}:setPermissions`, `${tplTopic}:resize`, 'wm:openWindow',
  ])
})

test('ensureWarmProgramTemplates prefetches job CAS trees and isolates independent program failures', async () => {
  const pyRef = 'cas:sha256-' + 'a'.repeat(64)
  const pkgRef = 'cas:sha256-' + 'b'.repeat(64)
  const sqRef = 'cas:sha256-' + 'c'.repeat(64)
  assert.deepEqual(collectJobContentHashes({ descriptor: pyRef, packages: { stdlib: pkgRef } }), ['a'.repeat(64), 'b'.repeat(64)])
  const fetched = []
  const errors = []
  const app = {
    session: {
      authority: { latest: () => ({ registers: { bindings: new Map([['os/desktop', {
        config: { jobs: { python3: { descriptor: pyRef, packages: { stdlib: pkgRef } }, sqlite3: { descriptor: sqRef } } },
      }]]) } }) },
      async fetchContent(hashes) { fetched.push(...hashes) },
    },
    async query(topic) { throw new Error('UNKNOWN_TOPIC:' + topic) },
    async submit(op) {
      const u = op.updates[0]
      if (u.input.arguments.pid.startsWith('tpl-sqlite3')) throw new Error('sqlite boom')
      return { materialized: async () => ({ outcome: 'accepted' }) }
    },
    async caughtUp() {},
  }
  // python3 query after submit will throw UNKNOWN_TOPIC too, testing error isolation cleanly
  const res = await ensureWarmProgramTemplates(/** @type {any} a partial fake */ (app), {
    jobs: ['sqlite3', 'python3'],
    onError: (name, err) => errors.push([name, /** @type {Error} */ (err).message]),
  })
  assert.deepEqual(fetched.sort(), ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)])
  assert.equal(/** @type {Error} */ (res.sqlite3.error).message, 'sqlite boom')
  assert.equal(errors[0][0], 'sqlite3')
})

test('describeOsProgram, prefetchOsProcess, and prefetchOsShell generalize OS program hints and cold-start prefetch', async () => {
  assert.equal(PROGRAM_INTERACTION_PROFILES.python.warmTemplate, 'python3')
  assert.equal(describeOsProgram('/pkg/nano/bin/nano').stagedEditor, true)
  assert.equal(describeOsProgram('sqlite3').rebaseLineMode, true)
  assert.equal(describeOsProgram('unknown-cli').inputModel, 'line-repl')

  const calls = []
  const shellDesc = 'cas:sha256-' + '1'.repeat(64)
  const modRef = 'cas:sha256-' + '2'.repeat(64)
  const driveRoot = 'cas:sha256-' + '3'.repeat(64)
  const ckpt = 'cas:sha256-' + '4'.repeat(64)
  const app = {
    session: { authority: { latest: () => ({ registers: { bindings: new Map([['os/desktop', {
      module: modRef, config: { derive: { descriptors: [shellDesc] } },
    }]]) } }) } },
    warmCompute: async () => { calls.push('warmCompute'); return true },
    query: async (topic, req) => { calls.push(['query', topic, req.query]); return driveRoot },
    prefetch: (refs, opts) => { calls.push(['prefetch', refs, opts]) },
    prefetchWasiDescriptor: target => { calls.push(['prefetchWasi', target]) },
  }
  const shellRes = await prefetchOsShell(/** @type {any} a partial fake */ (app), { warmCompute: true, driveDirs: ['/', '/shared'] })
  assert.deepEqual(shellRes, { queued: 2, workerWarmed: true, hasDriveRoot: true })
  assert.equal(calls[0], 'warmCompute')
  assert.deepEqual(calls[3], ['prefetchWasi', { descriptorRef: shellDesc, driveRoot, driveDirs: ['/', '/shared'], priority: 'explicit' }])

  const procRes = prefetchOsProcess(/** @type {any} a partial fake */ (app), { descriptorRef: shellDesc, checkpointRoot: ckpt, priority: 'high' })
  assert.equal(procRes.queued, 2)
  assert.deepEqual(calls[4], ['prefetchWasi', { descriptorRef: shellDesc, checkpointRoot: ckpt, priority: 'active' }])
  assert.equal(calls.length, 5)
})

test('generalized POSIX TTY discipline and VFS flush apply uniformly across all REPLs and raw TUIs', () => {
  const cookedTty = { cols: 80, rows: 24, raw: false, echo: true, blockingStdin: true }
  const rawTty = { cols: 80, rows: 24, raw: true, echo: false }
  assert.equal(isCookedLineTty(cookedTty), true)
  assert.equal(isRawTuiTty(rawTty), true)
  assert.equal(shouldRebaseLineInput({ tty: cookedTty }), true)
  assert.equal(shouldRebaseLineInput({ tty: rawTty }), false)
  assert.equal(shouldRebaseLineInput({ tty: cookedTty }, { stagedEditor: true }), false)
  assert.equal(shouldCommitSharedResize({ tty: cookedTty }, { isLocal: false }), false)
  assert.equal(shouldCommitSharedResize({ tty: cookedTty }, { isLocal: true }), true)
  assert.equal(shouldCommitSharedResize({ tty: rawTty }, { isLocal: false }), true)

  // Printable chars in cooked line-mode defer Wasm previews; Enter submits AND enables automatic VFS flush for ANY POSIX program
  assert.deepEqual(posixTerminalInputPolicy({ data: 'abc', tty: cookedTty }), { barrier: false, flushVfs: false, deferPreview: true })
  assert.deepEqual(
    posixTerminalInputPolicy({ data: '\r', tty: cookedTty }),
    { barrier: true, flushVfs: true },
    'Enter submit must enable automatic VFS flush for all POSIX programs',
  )
  assert.deepEqual(posixTerminalInputPolicy({ data: '\x03', tty: cookedTty }), { barrier: true, flushVfs: false })
  assert.deepEqual(posixTerminalInputPolicy({ data: '\r', tty: rawTty, prompt: 'File Name to Write: a.txt', stagedEditor: true }), { barrier: true, flushVfs: true })
  assert.equal(terminalPreviewBarrier({ status: 'exited' }), true)
  assert.equal(terminalPreviewBarrier({ status: 'waiting' }), false)

  // terminalJobApply enables automatic POSIX zygote templates for sqlite3, js, python3, pi
  for (const prog of ['python3', 'sqlite3', 'js', 'pi']) {
    assert.deepEqual(terminalJobApply([prog], 'os/desktop', '/mnt/shared'), { topic: 'os/desktop', useTemplate: true })
  }
  assert.deepEqual(terminalJobApply(['bc'], 'os/desktop', '/mnt/shared'), { topic: 'os/desktop' })
})

test('createProcessCoprocessor coordinates multi-quantum stepping with baton leases for any POSIX proc-tree process', async () => {
  let step = 1
  let status = 'yielded'
  let t = 1000
  const events = []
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

test('process prefetch deduplicates roots and cancels queued prefetch handles', () => {
  const signal = new AbortController()
  const ref = digit => 'cas:sha256-' + digit.repeat(64)
  let cancelled = 0
  const queue = () => ({ cancel: () => { cancelled++ } })
  const options = { descriptorRef: ref('a'), ramRoot: ref('b'), checkpointRoot: ref('b'), signal: signal.signal }
  assert.equal(prefetchOsProcess(/** @type {any} a partial fake */ ({}), options).queued, 0)
  const app = { prefetch: queue, prefetchWasiDescriptor: queue }
  assert.equal(prefetchOsProcess(/** @type {any} a partial fake */ (app), options).queued, 2)
  signal.abort()
  assert.equal(cancelled, 1)
  assert.throws(() => prefetchOsProcess(/** @type {any} a partial fake */ (app), options), { name: 'AbortError' })
})

// SPDX-License-Identifier: MIT
// The notebook kernel's protocol and run decisions. CPython cannot start in a
// proc-tree process yet (no /pkg mounts there, docs/notes/ipython-feasibility.md),
// so the session runs against a stub interpreter behind the same transport and
// the same reply frames. tests/notebook-kernel-cpython.test.mjs runs the real
// driver on the pinned CPython.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  KERNEL_ARGS, KERNEL_PROTOCOL, KERNEL_TEMPLATE_PID, coprocessBackupDelayMs, createKernelCoprocessor, createKernelSession, decideKernelRun, encodeKernelRequest, isCleanKernelTemplate, kernelBasis,
  kernelLiveStatus, kernelProgress, kernelReady, kernelReply, kernelUpdates, parseKernelFrames, procTreeKernelTransport, summarizeProgress,
} from '../packages/wasm-os/src/notebook-kernel.mjs'
import { present } from './present.mjs'

const MARK = '\x1e' + KERNEL_PROTOCOL + ' '
const frame = value => MARK + JSON.stringify(value) + '\n'
const root = value => 'cas:sha256-' + createHash('sha256').update(JSON.stringify(value)).digest('hex')

// A tiny interpreter with the driver's reply shape: `name = expr`, `print(expr)`,
// a final expression as the result, `loop` never finishes, `exit` ends the process.
function runCell(vars, count, source) {
  const outputs = []
  const value = expr => expr.split('+').map(term => {
    term = term.trim()
    if (/^-?\d+$/u.test(term)) return Number(term)
    if (!Object.hasOwn(vars, term)) throw Object.assign(Error(`name '${term}' is not defined`), { ename: 'NameError' })
    return vars[term]
  }).reduce((a, b) => a + b)
  const lines = source.split('\n').filter(Boolean)
  try {
    for (const [i, line] of lines.entries()) {
      const assign = line.match(/^(\w+)\s*=\s*(.+)$/u), print = line.match(/^print\((.+)\)$/u)
      if (assign) vars[assign[1]] = value(assign[2])
      else if (print) outputs.push({ output_type: 'stream', name: 'stdout', text: value(print[1]) + '\n' })
      else if (i === lines.length - 1)
        outputs.push({ output_type: 'execute_result', execution_count: count, data: { 'text/plain': String(value(line)) }, metadata: {} })
    }
    return { status: 'ok', outputs }
  } catch (thrown) {
    const error = /** @type {Error & { ename: string }} */ (thrown)
    outputs.push({ output_type: 'error', ename: error.ename, evalue: error.message, traceback: [error.ename + ': ' + error.message] })
    return { status: 'error', outputs, ename: error.ename, evalue: error.message }
  }
}

// The process tree, as the kernel sees it: spawn, deliver+step, step, fork from
// a retained step, and a commit that only happens when `check` accepts.
function stubTree() {
  const procs = new Map()
  const commits = []
  const snapshot = proc => ({ ...proc, vars: { ...proc.vars }, history: proc.history })
  const settle = (proc, stdoutDelta, status = 'waiting') => {
    proc.step += 1
    proc.status = status
    proc.waitReason = status === 'waiting' ? 'stdin' : null
    proc.stdoutDelta = stdoutDelta
    proc.stdout = (proc.stdout + stdoutDelta).slice(-8192)
    proc.checkpointRoot = root([proc.pid, proc.step, proc.vars, proc.count])
    proc.history = [...proc.history, { step: proc.step, checkpointRoot: proc.checkpointRoot, vars: { ...proc.vars }, count: proc.count }].slice(-64)
  }
  function apply(state, /** @type {{ command?: any, input?: any }} */ { command, input: { arguments: args } }) {
    const proc = state.get(args.pid)
    if (command === 'spawn') {
      assert.deepEqual(args.args, KERNEL_ARGS)
      const fresh = { pid: args.pid, permissions: args.permissions, descriptorRef: args.descriptorRef, argv: args.argv, env: args.env, cwd: args.cwd,
        // As the proc-tree reducer does for an administrator's root `tpl-*` spawn.
        ...(args.pid.startsWith('tpl-') ? { sharedTemplate: true } : {}),
        incarnation: 1, step: -1, stdout: '', vars: {}, count: 0, history: [], halt: args.halt }
      settle(fresh, frame({ type: 'ready', implementation: 'stub', python: '3.13.17', execution_count: 0 }))
      state.set(args.pid, fresh)
    } else if (command === 'deliver') {
      const next = snapshot(proc)
      const request = JSON.parse(args.data)
      // A step that uses its whole quantum yields, as Chronolog's proc tree records it
      if (request.source === 'loop') { Object.assign(next, { status: 'yielded', waitReason: 'quantum', step: next.step + 1, stdoutDelta: '', fuelUsed: String(next.halt.quantumFuel) }); state.set(next.pid, next); return }
      if (request.source === 'exit') { next.status = 'exited'; next.exitCode = 3; next.step += 1; state.set(next.pid, next); return }
      // `fetch: <cell>` waits for an HTTP receipt mid-cell; the delivery (`receipt`) runs the rest.
      if (request.source.startsWith('fetch:')) {
        Object.assign(next, { status: 'waiting', waitReason: 'http:r' + next.step, step: next.step + 1, stdoutDelta: '', fetching: request })
        state.set(next.pid, next)
        return
      }
      // `work:<quanta>:<source>` runs across multiple fuel quanta: each quantum yields a checkpoint
      // until `remaining === 0`, so any peer with `compute` permission can step it to completion.
      const work = request.source.match(/^work:(\d+):([\s\S]+)$/u)
      if (work && Number(work[1]) > 1) {
        const remaining = Number(work[1]) - 1
        next.step += 1
        next.status = 'yielded'
        next.waitReason = 'quantum'
        next.stdoutDelta = ''
        next.fuelUsed = String(next.halt.quantumFuel)
        next.pendingWork = { request: { ...request, source: work[2] }, remaining }
        next.checkpointRoot = root([next.pid, next.step, next.vars, next.count, remaining])
        state.set(next.pid, next)
        return
      }
      next.count += 1
      const ran = runCell(next.vars, next.count, request.source)
      settle(next, frame({ type: 'execute_reply', id: request.id, cell: request.cell, execution_count: next.count, ...ran }))
      state.set(next.pid, next)
    } else if (command === 'step') {
      if (proc.status === 'waiting') return
      const next = snapshot(proc)
      if (next.pendingWork) {
        const { request, remaining } = next.pendingWork
        if (remaining > 1) {
          next.step += 1
          next.status = 'yielded'
          next.waitReason = 'quantum'
          next.stdoutDelta = ''
          next.fuelUsed = String(next.halt.quantumFuel)
          next.pendingWork = { request, remaining: remaining - 1 }
          next.checkpointRoot = root([next.pid, next.step, next.vars, next.count, remaining - 1])
          state.set(next.pid, next)
          return
        }
        delete next.pendingWork
        next.count += 1
        const ran = runCell(next.vars, next.count, request.source)
        settle(next, frame({ type: 'execute_reply', id: request.id, cell: request.cell, execution_count: next.count, ...ran }))
        state.set(next.pid, next)
        return
      }
      settle(next, '')
      state.set(next.pid, next)
    } else if (command === 'setPermissions') {
      state.set(args.pid, { ...proc, permissions: { ...proc.permissions, ...args.permissions } })
    } else if (command === 'fork') {
      const from = proc.history.findLast(item => item.step === args.fromStep && item.checkpointRoot === args.fromCheckpointRoot)
      if (!from) throw Error('proc:unknown_checkpoint')
      const { sharedTemplate: _, ...inherited } = proc
      const child = { ...inherited, pid: args.childPid, vars: { ...from.vars }, count: from.count, step: from.step,
        checkpointRoot: from.checkpointRoot, history: [from], stdoutDelta: '',
        status: from.step === proc.step ? proc.status : 'yielded', waitReason: from.step === proc.step ? proc.waitReason : null }
      state.set(args.childPid, child)
    } else throw Error('unknown command ' + command)
  }
  // The owner's device delivering a receipt: the waiting cell finishes in that step.
  const receipt = pid => {
    const next = snapshot(procs.get(pid))
    const request = next.fetching
    delete next.fetching
    next.count += 1
    const ran = runCell(next.vars, next.count, request.source.slice(6))
    settle(next, frame({ type: 'execute_reply', id: request.id, cell: request.cell, execution_count: next.count, ...ran }))
    procs.set(pid, next)
    commits.push(['deliver http'])
    return snapshot(next)
  }
  const transport = {
    async get(pid) { return procs.has(pid) ? snapshot(procs.get(pid)) : null },
    async apply(updates, /** @type {{ check?: any, expected?: any, signal?: any }} */ { check, expected, signal }) {
      if (signal?.aborted) throw Object.assign(Error('interrupted'), { code: 'kernel:interrupted' })
      const draft = new Map(procs)
      if (expected && root([expected.step, expected.checkpointRoot]) !== root([draft.get(expected.pid)?.step, draft.get(expected.pid)?.checkpointRoot]))
        throw Object.assign(Error('proc:prompt_changed'), { code: 'kernel:stale' })
      for (const update of updates) apply(draft, update)
      const projected = Object.fromEntries([...draft].map(([pid, proc]) => [pid, snapshot(proc)]))
      check(projected)
      for (const [pid, proc] of draft) procs.set(pid, proc)
      commits.push(updates.map(update => update.command))
      return projected
    },
  }
  return { transport, procs, commits, receipt }
}

let ids = 0
const session = (tree, window) => createKernelSession({
  transport: tree.transport, window, descriptorRef: 'cas:sha256-' + 'd'.repeat(64), newId: () => 'id' + ++ids,
})
const text = reply => reply.outputs.map(out => out.text ?? out.data?.['text/plain'] ?? out.evalue).join('')

test('requests are one JSON line and replies are framed lines found among other output', () => {
  const line = encodeKernelRequest({ id: 'r1', cell: 'c1', source: 'x = 1\nx' })
  assert.equal(line, '{"id":"r1","op":"execute","cell":"c1","source":"x = 1\\nx"}\n')
  assert.throws(() => encodeKernelRequest({ id: 'r1', cell: 'c1', source: 'x'.repeat(32 * 1024 + 1) }), /32 KiB/u)
  assert.throws(() => encodeKernelRequest({ id: '', cell: 'c1', source: '' }), /needs an id/u)
  const stdout = 'noise\n' + frame({ type: 'ready', implementation: 'python' }) + MARK + '{broken\n' +
    frame({ type: 'execute_reply', id: 'r1' })
  assert.deepEqual(parseKernelFrames(stdout).map(item => item.type), ['ready', 'execute_reply'])
  assert.deepEqual(kernelReady({ status: 'waiting', waitReason: 'stdin', stdout }), { implementation: 'python', python: '' })
  assert.equal(kernelReady({ status: 'yielded', stdout }), null)
})

test('a reply is accepted only from a kernel that finished the cell and waits again', () => {
  const ok = frame({ type: 'execute_reply', id: 'r', status: 'ok', execution_count: 2,
    outputs: [{ output_type: 'stream', name: 'stdout', text: 'hi\n' },
      { output_type: 'display_data', data: { 'image/png': 'iVBO', 'application/json': { a: 1 } }, metadata: {} }] })
  const waiting = /** @type {any} a partial process */ ({ status: 'waiting', waitReason: 'stdin', stdoutDelta: ok })
  assert.deepEqual(kernelReply(waiting, 'r').executionCount, 2)
  assert.throws(() => kernelReply({ ...waiting, status: 'yielded', waitReason: null }, 'r', { cellFuel: 1000, cell: 'c' }),
    (/** @type {any} */ error) => error.code === 'kernel:budget' && /did not finish within its budget of 1,000 fuel. The kernel keeps its state/u.test(error.message))
  assert.throws(() => kernelReply({ ...waiting, status: 'exited', exitCode: 3 }, 'r'), (/** @type {any} */ error) => error.code === 'kernel:exited' && /exit code 3/u.test(error.message))
  assert.throws(() => kernelReply(waiting, 'other'), (/** @type {any} */ error) => error.code === 'kernel:no_reply')
  assert.throws(() => kernelReply({ ...waiting, stdoutDelta: frame({ type: 'refused', id: 'r', message: 'Unknown kernel operation.' }) }, 'r'),
    (/** @type {any} */ error) => error.code === 'kernel:kernel_refused')
  const invalid = frame({ type: 'execute_reply', id: 'r', status: 'ok', execution_count: 1, outputs: [{ output_type: 'stream', name: 'tty', text: '' }] })
  assert.throws(() => kernelReply({ ...waiting, stdoutDelta: invalid }, 'r'), (/** @type {any} */ error) => error.code === 'kernel:invalid_reply')
})

test('run decisions: spawn, run at the named state, refuse stale runs unless the user chooses', () => {
  const head = { pid: 'k', step: 4, checkpointRoot: root(4), incarnation: 1 }
  const named = { ...head, window: 'w1' }
  assert.equal(decideKernelRun({ window: 'w1' }).decision, 'spawn')
  assert.equal(decideKernelRun({ named, head, window: 'w1' }).decision, 'run')
  const behind = { ...named, step: 3, checkpointRoot: root(3) }
  assert.equal(decideKernelRun({ named: behind, head, window: 'w1' }).decision, 'stale')
  assert.deepEqual(decideKernelRun({ named: behind, head, window: 'w1', intent: 'run-anyway' }), { decision: 'run', basis: head, requeued: true })
  assert.deepEqual(decideKernelRun({ named: behind, head, window: 'w1', intent: 'restore' }).from, behind)
  assert.equal(decideKernelRun({ named, head, window: 'w2' }).decision, 'fork', 'a forked notebook forks its kernel')
  assert.equal(decideKernelRun({ named, head: null, window: 'w1' }).decision, 'spawn', 'an ended kernel starts again')
  assert.throws(() => decideKernelRun({ named, head, window: 'w1', intent: 'later' }), /Unknown run intent/u)
})

test('kernel operations are ordinary procs updates', () => {
  const [spawn] = kernelUpdates.spawn({ pid: 'nb-w-1', descriptorRef: 'cas:sha256-' + 'a'.repeat(64), cellFuel: 5000 })
  assert.deepEqual([spawn.topic, spawn.command, spawn.input.arguments.args, spawn.input.arguments.halt],
    ['procs', 'spawn', KERNEL_ARGS, { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 5000, quantumFuel: 5000 }])
  assert.throws(() => kernelUpdates.spawn({ pid: 'nb-w-1', descriptorRef: undefined }), /no CPython kernel program/u)
  assert.deepEqual(kernelUpdates.execute({ pid: 'p', line: 'L\n' })[0].input,
    { command: 'deliver', arguments: { pid: 'p', kind: 'stdin', data: 'L\n', step: true } })
  assert.deepEqual(kernelUpdates.fork({ from: /** @type {any} a state without an incarnation */ ({ pid: 'p', step: 3, checkpointRoot: root(3) }), childPid: 'c' })[0].input.arguments,
    { pid: 'p', childPid: 'c', fromStep: 3, fromCheckpointRoot: root(3) })
})

test('cells run in one kernel in order; a stale run is refused and run anyway requeues it at the head', async () => {
  const tree = stubTree()
  const ada = session(tree, 'win-1'), bo = session(tree, 'win-1')
  const first = await ada.execute({ cell: 'c1', source: 'x = 41\nx + 1' })
  assert.equal(first.decision, 'spawn')
  assert.equal(text(first.reply), '42')
  assert.equal(first.kernel.count, 1)
  assert.equal(first.kernel.implementation, 'stub')
  // Both browsers name the same kernel state. Ada's run is accepted first.
  const named = first.kernel
  const second = await ada.execute({ named, cell: 'c2', source: 'x = x + 1\nx' })
  assert.equal(text(second.reply), '42')
  const stale = await bo.execute({ named, cell: 'c3', source: 'x' }).then(() => null, error => error)
  assert.equal(stale?.code, 'kernel:stale', 'a run naming an older kernel state is refused')
  assert.equal(stale.head.step, second.kernel.step)
  assert.equal(tree.procs.get(named.pid).step, second.kernel.step, 'the stale run changed nothing')
  const anyway = await bo.execute({ named, cell: 'c3', source: 'x', intent: 'run-anyway' })
  assert.equal(anyway.requeued, true)
  assert.equal(text(anyway.reply), '42', 'requeued at the head, after Ada\'s cell')
  assert.equal(anyway.kernel.count, 3)
  const failed = await ada.execute({ named: anyway.kernel, cell: 'c4', source: 'y' })
  assert.ok(failed.reply)
  assert.equal(failed.reply.status, 'error')
  assert.equal(failed.reply.ename, 'NameError')
  assert.equal(text((await ada.execute({ named: failed.kernel, cell: 'c5', source: 'x' })).reply), '42', 'a failed cell keeps the kernel')
})

test('a cell over budget or ending the process commits nothing; the kernel keeps its checkpoint', async () => {
  const tree = stubTree()
  const nb = session(tree, 'win-1')
  const { kernel } = await nb.execute({ cell: 'c1', source: 'x = 7' })
  const commits = tree.commits.length
  for (const [source, code] of [['loop', 'kernel:budget'], ['exit', 'kernel:exited']]) {
    const refused = await nb.execute({ named: kernel, cell: 'c2', source }).then(() => null, error => error)
    assert.equal(refused?.code, code, 'a cell that does not finish is refused and commits nothing')
    assert.equal(tree.commits.length, commits)
    assert.equal(tree.procs.get(kernel.pid).checkpointRoot, kernel.checkpointRoot)
  }
  const stop = new AbortController()
  stop.abort()
  const interrupted = await nb.execute({ named: kernel, cell: 'c2', source: 'x = 8', signal: stop.signal }).then(() => null, error => error)
  assert.equal(interrupted?.code, 'kernel:interrupted')
  assert.equal(tree.commits.length, commits)
  assert.equal(text((await nb.execute({ named: kernel, cell: 'c3', source: 'x' })).reply), '7')
})

test('a forked notebook forks its kernel: two notebooks, two diverging kernels', async () => {
  const tree = stubTree()
  const original = session(tree, 'win-1'), copy = session(tree, 'win-2')
  const setup = await original.execute({ cell: 'c1', source: 'walk = 10' })
  // The fork's document names the original window's kernel state.
  const forked = await copy.execute({ named: setup.kernel, cell: 'c2', source: 'walk = walk + 5\nwalk' })
  assert.equal(forked.decision, 'fork', 'a forked notebook forks its kernel')
  assert.notEqual(forked.kernel.pid, setup.kernel.pid)
  assert.equal(forked.kernel.window, 'win-2')
  assert.deepEqual(forked.kernel.forkedFrom, { pid: setup.kernel.pid, step: setup.kernel.step })
  assert.equal(text(forked.reply), '15')
  const kept = await original.execute({ named: setup.kernel, cell: 'c2', source: 'walk = walk + -3\nwalk' })
  assert.equal(text(kept.reply), '7')
  assert.equal(text((await copy.execute({ named: forked.kernel, cell: 'c3', source: 'walk' })).reply), '15')
  assert.equal(text((await original.execute({ named: kept.kernel, cell: 'c3', source: 'walk' })).reply), '7')
  assert.equal(forked.kernel.count, 2, 'execution counts continue from the fork point')
})

test('restoring an earlier notebook point forks the kernel state it names', async () => {
  const tree = stubTree()
  const nb = session(tree, 'win-1')
  const a = await nb.execute({ cell: 'c1', source: 'n = 1' })
  const b = await nb.execute({ named: a.kernel, cell: 'c2', source: 'n = n + 100' })
  await assert.rejects(nb.execute({ named: a.kernel, cell: 'c3', source: 'n' }), (/** @type {any} */ error) => error.code === 'kernel:stale')
  const restored = await nb.execute({ named: a.kernel, cell: 'c3', source: 'n', intent: 'restore' })
  assert.equal(restored.decision, 'fork')
  assert.equal(text(restored.reply), '1', 'the rewound kernel has the variables of that point')
  assert.equal(text((await nb.execute({ named: b.kernel, cell: 'c3', source: 'n' })).reply), '101', 'the later kernel is untouched')
})

test('the process tree transport previews first and signs only an accepted run', async () => {
  const submitted = []
  const proc = /** @type {any} a partial process */ ({ status: 'waiting', waitReason: 'stdin', step: 2, checkpointRoot: root(2), incarnation: 1 })
  const app = {
    async query(topic, /** @type {{ arguments?: any }} */ { arguments: { pid } }) { return { ...proc, pid } },
    async submit(op) { submitted.push(op); return { materialized: async () => ({ outcome: 'accepted' }) } },
  }
  const simulate = async () => ({ outcomes: [{ outcome: 'accepted' }], states: { procs: { procs: { k: { ...proc, status: 'yielded' } } } } })
  const transport = procTreeKernelTransport(/** @type {any} a partial fake */ (app), { simulate })
  const updates = kernelUpdates.execute({ pid: 'k', line: 'x\n' })
  const refused = Error('over budget')
  const outcome = await transport.apply(updates, { check: () => { throw refused } }).then(() => null, error => error)
  assert.equal(submitted.length, 0, 'nothing is signed after a refused preview')
  assert.equal(outcome, refused)
  await assert.rejects(transport.apply(updates, { check() {}, expected: { pid: 'k', step: 1, checkpointRoot: root(1), incarnation: 1 } }),
    (/** @type {any} */ error) => error.code === 'kernel:stale')
  const stop = new AbortController()
  stop.abort()
  const abandoned = await transport.apply(updates, { check() {}, signal: stop.signal }).then(() => null, error => error)
  assert.equal(abandoned?.code, 'kernel:interrupted', 'an interrupted run is not signed')
  assert.equal(submitted.length, 0)
  await transport.apply(updates, { check() {}, expected: kernelBasis(proc, 'k') })
  assert.deepEqual(submitted.map(op => [op.domain, op.attest, op.updates[0].command]), [['os', true, 'deliver']])
})

test('a cell that waits for its owner\'s HTTP receipt is committed, and the delivery\'s step answers it', async () => {
  const tree = stubTree()
  const waiting = []
  const kernel = createKernelSession({
    transport: { ...tree.transport, async settled(pid) { waiting.push((await tree.transport.get(pid)).waitReason); return tree.receipt(pid) } },
    window: 'w-http', descriptorRef: 'cas:sha256-' + 'd'.repeat(64), newId: () => 'id' + ++ids,
  })
  const first = await kernel.execute({ cell: 'c1', source: 'n = 40' })
  const fetched = await kernel.execute({ named: first.kernel, cell: 'c2', source: 'fetch:n = n + 2\nn' }).catch(error => /** @type {any} */ ({ error }))
  assert.deepEqual(waiting, ['http:r1'], 'the cell waits at its HTTP request, after it was committed')
  assert.equal(fetched.error, undefined)
  assert.equal(text(fetched.reply), '42', 'the reply comes from the step that delivered the receipt')
  assert.deepEqual(tree.commits.slice(-2), [['deliver'], ['deliver http']])
  assert.equal(text((await kernel.execute({ named: fetched.kernel, cell: 'c3', source: 'n' })).reply), '42', 'the next cell runs after it')
  // A transport that cannot wait for the receipt says so; the committed cell waits for its delivery.
  const plain = session(stubTree(), 'w-plain')
  const ready = await plain.execute({ cell: 'c1', source: 'n = 1' })
  await assert.rejects(plain.execute({ named: ready.kernel, cell: 'c2', source: 'fetch:n' }), (/** @type {any} */ error) => error.code === 'kernel:http')
})

test('the process tree transport applies the files a cell writes in the cell\'s own fact', async () => {
  const submitted = []
  const proc = /** @type {any} a partial process */ ({ status: 'waiting', waitReason: 'stdin', step: 2, checkpointRoot: root(2), incarnation: 1 })
  const app = {
    async query(topic, /** @type {{ arguments?: any }} */ { arguments: { pid } }) { return { ...proc, pid } },
    async submit(op) { submitted.push(op); return { materialized: async () => ({ outcome: 'accepted' }) } },
  }
  const staged = { procs: { k: proc }, drive: 'files', driveOutput: { opId: 'o', commands: [{ command: 'writeFile', arguments: { path: '/shared/x' } }] } }
  const transport = procTreeKernelTransport(/** @type {any} a partial fake */ (app), { simulate: async () => ({ operationId: 'kernel.file', authorTimeMs: 12345, outcomes: [{ outcome: 'accepted' }], states: { procs: staged } }) })
  const procs = await transport.apply(kernelUpdates.execute({ pid: 'k', line: 'x\n' }), { check() {} })
  assert.deepEqual(submitted[0].updates.map(u => [u.topic, u.command]), [['procs', 'deliver'], ['files', 'applyFrom']],
    'the drive the process tree names applies the staged files')
  assert.equal(submitted[0].operationId, 'kernel.file')
  assert.equal(submitted[0].authorTimeMs, 12345)
  assert.deepEqual(Object.keys(present(procs)), ['k'])
  const quiet = procTreeKernelTransport(/** @type {any} a partial fake */ (app), { simulate: async () => ({ outcomes: [{ outcome: 'accepted' }], states: { procs: { procs: { k: proc } } } }) })
  await quiet.apply(kernelUpdates.execute({ pid: 'k', line: 'x\n' }), { check() {} })
  assert.deepEqual(submitted[1].updates.map(u => u.command), ['deliver'], 'a cell without files applies none')
})

test('the CPython driver speaks the same protocol and ships in the CPython package', async () => {
  const driver = await readFile(new URL('../packages/wasm-os/src/chronolog_kernel.py', import.meta.url), 'utf8')
  assert.match(driver, new RegExp(`^PROTOCOL = '${KERNEL_PROTOCOL}'$`, 'mu'))
  assert.match(driver, /^def boot\(\):$/mu)
  assert.match(driver, /^def step\(\):$/mu)
  const { PYTHON_DRIVERS } = await import('../packages/wasm-os/src/cpython.mjs')
  assert.equal(String(PYTHON_DRIVERS['python3.13/chronolog_kernel.py']), driver, 'every /pkg/python3 ships the driver')
})

test('a pending cell waits for delivery without polling and releases its listener on completion or abort', async () => {
  const listeners = new Set()
  let proc = { status: 'waiting', waitReason: 'http:r', step: 1 }
  const transport = procTreeKernelTransport(/** @type {any} a partial fake */ ({
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async query() { return proc },
    async sync() { assert.fail('a wait must not drive another sync') },
  }))
  assert.ok(transport.settled)
  const controller = new AbortController()
  const pending = transport.settled('k', { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, /interrupt/iu)
  assert.equal(listeners.size, 0, 'abort releases the pending subscription')
  const completed = transport.settled('k')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(listeners.size, 1)
  proc = { status: 'waiting', waitReason: 'stdin', step: 2 }
  for (const listener of [...listeners]) listener()
  assert.equal(await completed, proc)
  assert.equal(listeners.size, 0)
})

test('a multi-quantum cell yields checkpointed steps that another peer cooperatively continues to completion', async () => {
  const tree = stubTree()
  const peerA = session(tree, 'win-shared')
  const peerB = session(tree, 'win-shared')

  // Reject invalid maxQuanta before touching the kernel
  await assert.rejects(
    peerA.execute({ cell: 'bad', source: 'x = 1', maxQuanta: 0 }),
    (/** @type {any} */ error) => error.code === 'kernel:invalid_budget',
    'maxQuanta must be a positive integer',
  )

  // Peer A starts the shared kernel and kicks off a 3-quantum computation, yielding after quantum 1
  const init = await peerA.execute({ cell: 'c1', source: 'base = 40' })
  const kicked = await peerA.execute({
    named: init.kernel,
    cell: 'c2',
    source: 'work:3:base = base + 2\nbase',
    maxQuanta: 4,
    yieldAfterFirst: true,
  })
  assert.equal(kicked.yielded, true)
  assert.equal(kicked.reply, null)
  assert.equal(tree.procs.get(kicked.kernel.pid).status, 'yielded')

  // Peer B attaches to the same live shared kernel PID and cooperatively finishes quanta 2 & 3
  const progress = []
  let checkpointReads = 0
  const get = tree.transport.get
  tree.transport.get = pid => { checkpointReads++; return get(pid) }
  const finished = await peerB.continueRun({
    pid: kicked.kernel.pid,
    requestId: kicked.requestId,
    cell: 'c2',
    maxQuanta: 4,
    onProgress: p => progress.push(p),
  })
  assert.ok(finished.reply)
  tree.transport.get = get
  assert.equal(checkpointReads, 1, 'one initial read per continuation, with every step still fenced')
  assert.equal(finished.steps, 2)
  assert.equal(progress.length, 2)
  assert.equal(finished.reply.status, 'ok')
  assert.equal(text(finished.reply), '42')

  // Peer A can now run the next cell on top of Peer B's finished checkpoint seamlessly
  const next = await peerA.execute({ named: /** @type {import('../packages/wasm-os/src/notebook-kernel.mjs').KernelName} */ (finished.kernel), cell: 'c3', source: 'base + 8' })
  assert.equal(text(next.reply), '50')

  // Single-call multi-quantum execution also works end-to-end when yieldAfterFirst is false
  const auto = await peerB.execute({
    named: next.kernel,
    cell: 'c4',
    source: 'work:3:base + 100',
    maxQuanta: 5,
  })
  assert.equal(auto.steps, 3)
  assert.equal(text(auto.reply), '142')
})

test('kernelLiveStatus detects yielded cooperative kernels and cross-owner HTTP waits without execution', () => {
  assert.equal(kernelLiveStatus(null, { pid: 'k1' }).state, 'missing')

  const yielded = /** @type {any} a partial process */ ({ pid: 'k1', status: 'yielded', step: 5, checkpointRoot: root(5), incarnation: 1, ownerKey: 'peer-a' })
  const yStatus = kernelLiveStatus(yielded, { deviceKey: 'peer-b' })
  assert.equal(yStatus.state, 'yielded')
  assert.equal(yStatus.canContinue, true)
  assert.equal(yStatus.waitingForOtherOwner, false)

  const httpWait = /** @type {any} a partial process */ ({
    pid: 'k1', status: 'waiting', waitReason: 'http:r2', step: 6, checkpointRoot: root(6), incarnation: 1, ownerKey: 'peer-a',
    stdout: frame({ type: 'progress', id: 'r2', event: 'fetch', url: 'https://files.pythonhosted.org/packages/numpy-2.0.whl' }),
  })
  const otherPeer = kernelLiveStatus(httpWait, { deviceKey: 'peer-b' })
  assert.equal(otherPeer.state, 'waiting_http')
  assert.equal(otherPeer.waitingForOtherOwner, true, 'peer-b sees that peer-a owns the pending HTTP fetch')
  assert.equal(otherPeer.waiting, 'numpy-2.0.whl')
  assert.equal(otherPeer.canContinue, false)

  const samePeer = kernelLiveStatus(httpWait, { deviceKey: 'peer-a' })
  assert.equal(samePeer.waitingForOtherOwner, false, 'the owner itself is not waiting on another owner')
})

test('createKernelCoprocessor avoids duplicate work via baton leases, takes over on lease expiry, and supports relay mode & attach', async () => {
  // intent: 'attach' continues a shared kernel from a different window/client without forking
  const head = { pid: 'k-shared', step: 2, checkpointRoot: root(2), incarnation: 1 }
  assert.equal(decideKernelRun({ named: { ...head, window: 'win-1' }, head, window: 'mcp-agent', intent: 'attach' }).decision, 'run')

  // Deterministic backup delay is bounded in [40, 200] ms
  const d1 = coprocessBackupDelayMs('peer-b', 3)
  assert.ok(d1 >= 40 && d1 <= 200)
  assert.equal(d1, coprocessBackupDelayMs('peer-b', 3))

  // Two peers coprocessing a 4-quantum shared computation with virtual clock
  const tree = stubTree()
  const peerA = session(tree, 'win-shared')
  const peerB = session(tree, 'win-shared')
  const init = await peerA.execute({ cell: 'c1', source: 'x = 10' })
  const kicked = await peerA.execute({ named: init.kernel, cell: 'c2', source: 'work:4:x = x + 5\nx', maxQuanta: 8, yieldAfterFirst: true })
  assert.ok(kicked.requestId)
  assert.equal(kicked.yielded, true)

  let clock = 10_000
  const eventsB = []
  const cpB = createKernelCoprocessor({
    session: peerB, transport: tree.transport, pid: kicked.kernel.pid,
    peerId: 'peer-b', by: 'Bo', now: () => clock, leaseMs: 2500, onStatus: e => eventsB.push(e),
  })

  // While Peer A holds a live baton lease for this exact step, Peer B defers with ZERO duplicate CPU
  cpB.notifyRemote({
    format: 'chronolog-notebook-activity/v1',
    pid: kicked.kernel.pid,
    peerId: 'peer-a',
    by: 'Ada',
    status: 'stepping',
    step: kicked.kernel.step,
    leaseUntil: clock + 2500,
  })
  const deferred = await cpB.tick()
  assert.equal(deferred.action, 'deferred', 'Peer B defers while Peer A holds a live step lease')
  assert.equal(cpB.stepsTaken, 0, 'zero duplicate CPU while leased')
  cpB.stop()

  // Once Peer A's lease expires (tab closed / offline), Peer B takes over and finishes all remaining steps cleanly
  clock += 3000
  const cpB2 = createKernelCoprocessor({
    session: peerB, transport: tree.transport, pid: kicked.kernel.pid,
    peerId: 'peer-b', by: 'Bo', now: () => clock, leaseMs: 2500,
  })
  while (true) {
    const r = await cpB2.tick()
    if (r.action === 'settled') break
  }
  cpB2.stop()
  assert.equal(cpB2.stepsTaken, 3, 'Peer B deterministically finished all 3 remaining quanta')
  const proc = await tree.transport.get(kicked.kernel.pid)
  assert.equal(proc.status, 'waiting')
  assert.equal(text(kernelReply(proc, kicked.requestId)), '15')

  // Relay mode hands off baton after each step
  const kicked2 = await peerA.execute({ named: /** @type {import('../packages/wasm-os/src/notebook-kernel.mjs').KernelName} */ ({ ...kernelBasis(proc, kicked.kernel.pid), window: 'win-shared' }), cell: 'c3', source: 'work:3:x + 1', maxQuanta: 8, yieldAfterFirst: true })
  const relayA = createKernelCoprocessor({
    session: peerA, transport: tree.transport, pid: kicked2.kernel.pid,
    peerId: 'peer-a', by: 'Ada', mode: 'relay', relayHandOffMs: 50, now: () => clock,
  })
  const rStep = await relayA.tick()
  assert.equal(rStep.action, 'stepped')
  const rHandoff = await relayA.tick()
  assert.equal(rHandoff.action, 'handoff', 'relay mode yields baton to other caring peers after stepping')
  relayA.stop()
})

// Signals with a page's signature, `send(topic, payload)` and `subscribe({ topics, signal })`,
// heard by every subscriber of the topic.
function signalBus() {
  const listeners = new Set()
  return {
    available: true,
    async send(/** @type {string} */ topic, /** @type {unknown} */ payload) {
      for (const hear of listeners) hear(topic, structuredClone(payload))
    },
    async *subscribe(/** @type {{ topics: readonly string[], signal: AbortSignal }} */ { topics, signal }) {
      const queue = []
      let wake = () => {}
      const hear = (topic, payload) => { if (topics.includes(topic)) { queue.push({ topic, payload }); wake() } }
      const stop = () => wake()
      listeners.add(hear)
      signal.addEventListener('abort', stop)
      try {
        while (!signal.aborted) {
          if (queue.length) yield queue.shift()
          else await new Promise(resolve => { wake = () => resolve(undefined) })
        }
      } finally {
        listeners.delete(hear)
        signal.removeEventListener('abort', stop)
      }
    },
  }
}

test('a coprocessor sees another participant\'s lease over signals and does not repeat the step', async () => {
  const tree = stubTree()
  const signals = signalBus()
  const ada = session(tree, 'win-shared')
  const bo = session(tree, 'win-shared')
  const init = await ada.execute({ cell: 'c1', source: 'x = 10' })
  const kicked = await ada.execute({ named: init.kernel, cell: 'c2', source: 'work:4:x = x + 5\nx', maxQuanta: 8, yieldAfterFirst: true })
  let release = () => {}
  const held = new Promise(resolve => { release = () => resolve(undefined) })
  const steps = { ada: 0, bo: 0 }
  const events = []
  const peer = (name, kernel, wait, onStatus) => createKernelCoprocessor({
    session: { stepOnce: async (pid, options) => { steps[name] += 1; await wait; return kernel.stepOnce(pid, options) } },
    transport: tree.transport, pid: kicked.kernel.pid, peerId: name, by: name, signals, now: () => 10_000, onStatus,
  })
  let heard = () => {}
  const lease = new Promise(resolve => { heard = () => resolve(undefined) })
  const second = peer('bo', bo, undefined, event => { events.push(event); if (event.event === 'peer-stepping') heard() })
  // Bo listens before Ada claims; its first look is at a kernel with nothing to step.
  const process = tree.procs.get(kicked.kernel.pid)
  const yielded = process.status
  process.status = 'waiting'
  second.start()
  await new Promise(resolve => setImmediate(resolve))
  process.status = yielded
  const first = peer('ada', ada, held, undefined)
  const working = first.tick()
  // The claim is sent before Ada's step runs.
  await Promise.race([lease, new Promise(resolve => setImmediate(resolve))])
  const tick = await second.tick()
  assert.equal(tick.action, 'deferred')
  assert.equal(tick.by, 'ada')
  assert.deepEqual(steps, { ada: 1, bo: 0 })
  second.stop()
  first.stop()
  release()
  await working
})

test('warm kernel ready-checkpoint template forks in O(1) and rejects mismatched or dirty templates', async () => {
  const tree = stubTree()
  const descA = root('program-a')
  const descB = root('program-b')
  let spawns = 0
  let forks = 0
  const countingTransport = {
    ...tree.transport,
    apply(updates, opts) {
      for (const u of updates) {
        if (u.command === 'spawn') spawns += 1
        if (u.command === 'fork') forks += 1
      }
      return tree.transport.apply(updates, opts)
    },
  }

  // autoSeedTemplate spawns the clean ready template once, then forks O(1) for every notebook
  let idCounter = 0
  const s1 = createKernelSession({
    transport: countingTransport, window: 'win-1', descriptorRef: descA,
    templatePid: KERNEL_TEMPLATE_PID, autoSeedTemplate: true, newId: () => `id${++idCounter}`,
  })
  const first = await s1.execute({ cell: 'c1', source: 'x = 10\nx' })
  assert.equal(spawns, 1, 'template booted exactly once')
  assert.equal(forks, 1, 'first notebook forked from template in O(1)')
  assert.equal(first.kernel.forkedFromTemplate, true)
  assert.equal(tree.procs.get(KERNEL_TEMPLATE_PID).permissions.deliver, 'admins', 'explicit template must stay protected')
  assert.deepEqual(tree.commits.find(c => c.includes('fork')), ['fork', 'setPermissions', 'deliver'], 'child permissions and initial cell execute atomically in one fact')
  assert.equal(tree.procs.get(first.kernel.pid).permissions.deliver, 'writers', 'fork must accept the same input as a fresh kernel')
  assert.equal(text(first.reply), '10')

  // Second notebook in another window reuses the exact same template with ZERO spawns
  const s2 = createKernelSession({
    transport: countingTransport, window: 'win-2', descriptorRef: descA,
    templatePid: KERNEL_TEMPLATE_PID, newId: () => `id${++idCounter}`,
  })
  const second = await s2.execute({ cell: 'c1', source: 'x = 99\nx' })
  assert.equal(spawns, 1, 'zero extra cold spawns for subsequent notebooks')
  assert.equal(forks, 2)
  assert.equal(second.kernel.forkedFromTemplate, true)
  assert.equal(text(second.reply), '99')

  // Re-warming the clean template is idempotent (reused: true, zero extra spawns)
  const warmed = await s2.warmTemplate(KERNEL_TEMPLATE_PID)
  assert.equal(warmed.reused, true)
  assert.equal(spawns, 1)

  // A kernel started without a cell forks the same template and gets its own permissions in that fact.
  const spawned = await s2.spawn()
  assert.equal(spawned.forkedFromTemplate, true)
  assert.deepEqual(tree.commits.at(-1), ['fork', 'setPermissions'], 'child permissions must be restored atomically')
  assert.equal(tree.procs.get(spawned.pid).permissions.deliver, 'writers', 'fork must accept the same input as a fresh kernel')

  // Guard 1: a template with a DIFFERENT descriptorRef (e.g. after Python upgrade) is rejected
  const tplProc = await countingTransport.get(KERNEL_TEMPLATE_PID)
  assert.equal(isCleanKernelTemplate(tplProc, descA), true)
  assert.equal(isCleanKernelTemplate(tplProc, descB), false, 'mismatched descriptorRef must not fork')
  const sUpgraded = createKernelSession({
    transport: countingTransport, window: 'win-3', descriptorRef: descB,
    templatePid: KERNEL_TEMPLATE_PID, newId: () => `id${++idCounter}`,
  })
  await assert.rejects(
    sUpgraded.warmTemplate(KERNEL_TEMPLATE_PID),
    (/** @type {any} */ err) => err.code === 'kernel:template_dirty',
    'warmTemplate refuses an existing mismatched template',
  )
  // spawn() falls back cleanly to a cold spawn on mismatch
  const upgraded = await sUpgraded.spawn()
  assert.equal(upgraded.forkedFromTemplate, undefined)
  assert.equal(spawns, 2)

  // Guard 2: a template that already ran a cell (even if a fake ready frame followed) is rejected
  const dirty = {
    ...tplProc,
    stdout: tplProc.stdout +
      frame({ type: 'execute_reply', id: 'r1', cell: 'c1', status: 'ok', execution_count: 1, outputs: [] }) +
      frame({ type: 'ready', implementation: 'stub', python: '3.13.17', execution_count: 1 }),
  }
  assert.equal(isCleanKernelTemplate(dirty, descA), false, 'dirty template with prior cell outputs must be rejected')
})

test('live streaming cell output emits incremental stream progress frames when requested and preserves exact replies', async () => {
  const driver = await readFile(new URL('../packages/wasm-os/src/chronolog_kernel.py', import.meta.url), 'utf8')
  const harness = String.raw`
import io, json, sys, types
driver = types.ModuleType('chronolog_kernel')
exec(sys.stdin.read(), driver.__dict__)
out = io.StringIO()
sys.__stdout__ = out
kernel = driver.Kernel()
req_stream = {'id': 's1', 'op': 'execute', 'cell': 'c1', 'stream': True, 'source': 'print("line 1")\nimport sys\nprint("warn 1", file=sys.stderr)\nprint("line 2")'}
reply_stream = driver.handle(kernel, json.dumps(req_stream))
streamed_raw = out.getvalue()
out2 = io.StringIO()
sys.__stdout__ = out2
req_plain = {'id': 's2', 'op': 'execute', 'cell': 'c2', 'source': 'print("quiet")'}
reply_plain = driver.handle(kernel, json.dumps(req_plain))
plain_raw = out2.getvalue()
print(json.dumps({'streamed_raw': streamed_raw, 'reply_stream': reply_stream, 'plain_raw': plain_raw, 'reply_plain': reply_plain}))
`
  const run = spawnSync('python3', ['-I', '-c', harness], { input: driver, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  const parsed = JSON.parse(present(run.stdout.trim().split('\n').at(-1)))

  // Without stream: true, zero progress frames are written
  assert.equal(parsed.plain_raw, '', 'non-streaming request emits no extra progress frames')
  assert.deepEqual(parsed.reply_plain.outputs, [{ output_type: 'stream', name: 'stdout', text: 'quiet\n' }])

  // With stream: true, incremental progress frames arrive in order and summarize cleanly
  const fakeProc = /** @type {any} a partial process */ ({ status: 'yielded', step: 2, checkpointRoot: root(2), stdout: parsed.streamed_raw })
  const events = kernelProgress(fakeProc, 's1')
  assert.equal(events.length, 3)
  const summary = summarizeProgress(events)
  assert.deepEqual(summary.streams, [
    { name: 'stdout', text: 'line 1\n' },
    { name: 'stderr', text: 'warn 1\n' },
    { name: 'stdout', text: 'line 2\n' },
  ])
  // kernelLiveStatus exposes live streams and activeCell for remote peers while yielded
  const status = kernelLiveStatus(fakeProc, { pid: 'k-stream' })
  assert.equal(status.activeCell, 'c1')
  assert.deepEqual(status.streams, summary.streams)

  // Final execute_reply outputs remain 100% intact and identical
  assert.deepEqual(parsed.reply_stream.outputs, [
    { output_type: 'stream', name: 'stdout', text: 'line 1\n' },
    { output_type: 'stream', name: 'stderr', text: 'warn 1\n' },
    { output_type: 'stream', name: 'stdout', text: 'line 2\n' },
  ])
})

test('kernel callers receive the failing update reason when earlier updates rolled back', async () => {
  const transport = procTreeKernelTransport(/** @type {any} a partial fake */ ({}), { simulate: async () => ({ outcomes: [
    { outcome: 'rejected', reason: 'ATOMIC_FACT_ROLLED_BACK' },
    { outcome: 'rejected', reason: 'proc:compute_denied' },
  ] }) })
  await assert.rejects(transport.apply(/** @type {any} refused updates */ ([{}, {}]), { check() {} }),
    (/** @type {any} */ error) => error.code === 'kernel:refused' && error.reason === 'proc:compute_denied')
})

test('coprocessor reserves the read and stops before stepping a late checkpoint', async () => {
  /** @type {PromiseWithResolvers<unknown>} */
  const { promise: checkpoint, resolve: release } = Promise.withResolvers()
  let reads = 0
  let steps = 0
  const runner = createKernelCoprocessor({
    pid: 'late', peerId: 'reader',
    transport: /** @type {any} a partial fake */ ({ get() { reads++; return checkpoint } }),
    session: /** @type {any} a partial fake */ ({ stepOnce() { steps++; return { stepped: true } } }),
  })
  const pending = runner.tick()
  const overlap = runner.tick()
  runner.stop()
  release({ status: 'yielded', step: 4 })
  assert.equal((await overlap).action, 'busy', 'a second tick must not repeat the checkpoint read')
  assert.equal(reads, 1)
  assert.equal((await pending).action, 'stopped')
  // A stop during the read prevents the step itself (a later check alone would still answer 'stopped')
  assert.equal(steps, 0, 'stop during get prevents a late step')
})

// SPDX-License-Identifier: MIT
// The notebook kernel's protocol and run decisions. CPython cannot start in a
// proc-tree process yet (no /pkg mounts there, docs/notes/ipython-feasibility.md),
// so the session runs against a stub interpreter behind the same transport and
// the same reply frames. tests/notebook-kernel-cpython.test.ts runs the real
// driver on the pinned CPython.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  KERNEL_ARGS, KERNEL_PROTOCOL, KERNEL_TEMPLATE_PID, createKernelCoprocessor, createKernelSession, isCleanKernelTemplate, kernelBasis,
  kernelLiveStatus, kernelProgress, kernelUpdates, kernelReply, procTreeKernelTransport, summarizeProgress,
  type KernelError, type KernelFetches, type KernelName, type KernelProc, type KernelProcs, type KernelQuantum, type KernelReply,
  type KernelState, type KernelTransport, type KernelUpdate,
} from '../packages/wasm-os/src/notebook-kernel.ts'
import type { NotebookOutput } from '../packages/wasm-os/src/notebook-outputs.ts'
import type { CoprocessorEvent } from '../packages/wasm-os/src/proc-coprocessor.ts'
import type { OsApp, OsSubmission, ProcPermissions, ProcWaitReason } from '../packages/wasm-os/src/shapes.ts'
import { imagePython } from './image-python.ts'
import { present } from './present.ts'

const MARK = '\x1e' + KERNEL_PROTOCOL + ' '
const frame = (value: unknown) => MARK + JSON.stringify(value) + '\n'
const root = (value: unknown) => 'cas:sha256-' + createHash('sha256').update(JSON.stringify(value)).digest('hex')

// A tiny interpreter with the driver's reply shape: `name = expr`, `print(expr)`,
// a final expression as the result, `loop` never finishes, `exit` ends the process.
function runCell(vars: Record<string, number>, count: number, source: string) {
  const outputs: NotebookOutput[] = []
  const value = (expr: string) => expr.split('+').map((term: string) => {
    term = term.trim()
    if (/^-?\d+$/u.test(term)) return Number(term)
    if (!Object.hasOwn(vars, term)) throw Object.assign(Error(`name '${term}' is not defined`), { ename: 'NameError' })
    return present(vars[term])
  }).reduce((a: number, b: number) => a + b)
  const lines = source.split('\n').filter(Boolean)
  try {
    for (const [i, line] of lines.entries()) {
      const assign = line.match(/^(\w+)\s*=\s*(.+)$/u), print = line.match(/^print\((.+)\)$/u)
      if (assign) vars[present(assign[1])] = value(present(assign[2]))
      else if (print) outputs.push({ output_type: 'stream', name: 'stdout', text: value(present(print[1])) + '\n' })
      else if (i === lines.length - 1)
        outputs.push({ output_type: 'execute_result', execution_count: count, data: { 'text/plain': String(value(line)) }, metadata: {} })
    }
    return { status: 'ok', outputs }
  } catch (thrown) {
    const error = (thrown as Error & { ename: string })
    outputs.push({ output_type: 'error', ename: error.ename, evalue: error.message, traceback: [error.ename + ': ' + error.message] })
    return { status: 'error', outputs, ename: error.ename, evalue: error.message }
  }
}

// The process tree, as the kernel sees it: spawn, deliver+step, step, fork from
// a retained step, and a commit that only happens when `check` accepts.
type StubHistoryEntry = { step: number, checkpointRoot: string, vars: Record<string, number>, count: number }
type StubProc = KernelProc & {
  pid: string
  permissions: ProcPermissions
  step: number
  stdout: string
  stdoutDelta: string
  vars: Record<string, number>
  count: number
  history: StubHistoryEntry[]
  halt: { quantumFuel: number, [key: string]: unknown }
  fetching?: { id: string, cell: string, source: string }
  pendingWork?: { request: { id: string, cell: string, source: string }, remaining: number }
}
function stubTree() {
  const procs = new Map<string, StubProc>()
  const commits: string[][] = []
  const snapshot = (proc: StubProc): StubProc => ({ ...proc, vars: { ...proc.vars }, history: proc.history })
  const settle = (proc: StubProc, stdoutDelta: string, status: KernelProc['status'] = 'waiting') => {
    proc.step += 1
    proc.status = status
    proc.waitReason = status === 'waiting' ? 'stdin' : null
    proc.stdoutDelta = stdoutDelta
    proc.stdout = (proc.stdout + stdoutDelta).slice(-8192)
    proc.checkpointRoot = root([proc.pid, proc.step, proc.vars, proc.count])
    proc.history = [...proc.history, { step: proc.step, checkpointRoot: proc.checkpointRoot, vars: { ...proc.vars }, count: proc.count }].slice(-64)
  }
  function apply(state: Map<string, StubProc>, { command, input: { arguments: args } }: KernelUpdate) {
    const pid = args.pid as string
    const proc = state.get(pid)
    if (command === 'spawn') {
      assert.deepEqual(args.args, KERNEL_ARGS)
      const fresh: StubProc = {
        pid,
        permissions: args.permissions as ProcPermissions,
        descriptorRef: args.descriptorRef as string,
        argv: args.argv as string[],
        env: args.env as Record<string, string>,
        cwd: args.cwd as string,
        // As the proc-tree reducer does for an administrator's root `tpl-*` spawn.
        ...(pid.startsWith('tpl-') ? { sharedTemplate: true } : {}),
        incarnation: 1, step: -1, stdout: '', stdoutDelta: '', vars: {}, count: 0, history: [],
        halt: args.halt as StubProc['halt'],
      }
      settle(fresh, frame({ type: 'ready', implementation: 'stub', python: '3.13.17', execution_count: 0 }))
      state.set(pid, fresh)
    } else if (command === 'deliver') {
      const next = snapshot(present(proc))
      const request = JSON.parse(args.data as string) as { id: string, cell: string, source: string }
      // A step that uses its whole quantum yields, as Chronolog's proc tree records it
      if (request.source === 'loop') { Object.assign(next, { status: 'yielded', waitReason: 'quantum', step: next.step + 1, stdoutDelta: '', fuelUsed: String(next.halt.quantumFuel) }); state.set(next.pid, next); return }
      if (request.source === 'exit') { next.status = 'exited'; next.exitCode = 3; next.step += 1; state.set(next.pid, next); return }
      // `fetch: <cell>` waits for an HTTP receipt mid-cell; the delivery (`receipt`) runs the rest.
      if (request.source.startsWith('fetch:')) {
        Object.assign(next, { status: 'waiting', waitReason: ('http:r' + next.step) as ProcWaitReason, step: next.step + 1, stdoutDelta: '', fetching: request })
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
        next.pendingWork = { request: { ...request, source: present(work[2]) }, remaining }
        next.checkpointRoot = root([next.pid, next.step, next.vars, next.count, remaining])
        state.set(next.pid, next)
        return
      }
      next.count += 1
      const ran = runCell(next.vars, next.count, request.source)
      settle(next, frame({ type: 'execute_reply', id: request.id, cell: request.cell, execution_count: next.count, ...ran }))
      state.set(next.pid, next)
    } else if (command === 'step') {
      if (present(proc).status === 'waiting') return
      const next = snapshot(present(proc))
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
      const cur = present(proc)
      state.set(pid, { ...cur, permissions: { ...cur.permissions, ...(args.permissions as Partial<ProcPermissions>) } })
    } else if (command === 'fork') {
      const cur = present(proc)
      const from = cur.history.findLast((item: StubHistoryEntry) => item.step === args.fromStep && item.checkpointRoot === args.fromCheckpointRoot)
      if (!from) throw Error('proc:unknown_checkpoint')
      const { sharedTemplate: _, ...inherited } = cur
      const childPid = args.childPid as string
      const child: StubProc = { ...inherited, pid: childPid, vars: { ...from.vars }, count: from.count, step: from.step,
        checkpointRoot: from.checkpointRoot, history: [from], stdoutDelta: '',
        status: from.step === cur.step ? cur.status : 'yielded', waitReason: from.step === cur.step ? cur.waitReason : null }
      state.set(childPid, child)
    } else throw Error('unknown command ' + command)
  }
  // The owner's device delivering a receipt: the waiting cell finishes in that step.
  const receipt = (pid: string) => {
    const next = snapshot(present(procs.get(pid)))
    const request = present(next.fetching)
    delete next.fetching
    next.count += 1
    const ran = runCell(next.vars, next.count, request.source.slice(6))
    settle(next, frame({ type: 'execute_reply', id: request.id, cell: request.cell, execution_count: next.count, ...ran }))
    procs.set(pid, next)
    commits.push(['deliver http'])
    return snapshot(next)
  }
  const transport: KernelTransport = {
    async get(pid: string) { return procs.has(pid) ? snapshot(present(procs.get(pid))) : null },
    async apply(updates: KernelUpdate[], { check, expected, signal }) {
      if (signal?.aborted) throw Object.assign(Error('interrupted'), { code: 'kernel:interrupted' })
      const draft = new Map(procs)
      if (expected && root([expected.step, expected.checkpointRoot]) !== root([draft.get(expected.pid)?.step, draft.get(expected.pid)?.checkpointRoot]))
        throw Object.assign(Error('proc:prompt_changed'), { code: 'kernel:stale' })
      for (const update of updates) apply(draft, update)
      const projected = Object.fromEntries([...draft].map(([pid, proc]) => [pid, snapshot(proc)]))
      check(projected)
      for (const [pid, proc] of draft) procs.set(pid, proc)
      commits.push(updates.map((update: KernelUpdate) => update.command))
      return projected
    },
  }
  return { transport, procs, commits, receipt }
}

let ids = 0
const session = (tree: Pick<ReturnType<typeof stubTree>, 'transport'>, window: string) => createKernelSession({
  transport: tree.transport, window, descriptorRef: 'cas:sha256-' + 'd'.repeat(64), newId: () => 'id' + ++ids,
})
const text = (reply: KernelReply | null | undefined) => (reply?.outputs ?? []).map(out => {
  if (out.output_type === 'stream') return out.text
  if (out.output_type === 'error') return out.evalue
  return String(out.data?.['text/plain'] ?? '')
}).join('')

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
  assert.equal(present(tree.procs.get(named.pid)).step, second.kernel.step, 'the stale run changed nothing')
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
  const [spawnRaw] = kernelUpdates.spawn({ pid: 'p', descriptorRef: 'cas:sha256-' + 'a'.repeat(64), cellFuel: 5000 })
  const spawn = present(spawnRaw)
  assert.deepEqual(spawn.input.arguments.halt, { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 5000, quantumFuel: 5000 }, 'a cell\'s budget is the process\'s fuel limit')
  const commits = tree.commits.length
  for (const [source, code] of [['loop', 'kernel:budget'], ['exit', 'kernel:exited']] as const) {
    const refused = await nb.execute({ named: kernel, cell: 'c2', source }).then(() => null, error => error)
    assert.equal(refused?.code, code, 'a cell that does not finish is refused and commits nothing')
    assert.equal(tree.commits.length, commits)
    assert.equal(present(tree.procs.get(kernel.pid)).checkpointRoot, kernel.checkpointRoot)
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
  await assert.rejects(nb.execute({ named: a.kernel, cell: 'c3', source: 'n' }), (error: KernelError) => error.code === 'kernel:stale')
  const restored = await nb.execute({ named: a.kernel, cell: 'c3', source: 'n', intent: 'restore' })
  assert.equal(restored.decision, 'fork')
  assert.equal(text(restored.reply), '1', 'the rewound kernel has the variables of that point')
  assert.equal(text((await nb.execute({ named: b.kernel, cell: 'c3', source: 'n' })).reply), '101', 'the later kernel is untouched')
})

test('the process tree transport previews first and signs only an accepted run', async () => {
  const submitted: OsSubmission[] = []
  const proc: KernelProc = { status: 'waiting', waitReason: 'stdin', step: 2, checkpointRoot: root(2), incarnation: 1 }
  const app = {
    async query(_topic: string, input?: unknown) {
      const { arguments: { pid } } = input as { arguments: { pid: string } }
      return { ...proc, pid }
    },
    async submit(op: OsSubmission) { submitted.push(op); return { materialized: async () => ({ outcome: 'accepted' }) } },
  }
  const simulate = async () => ({ outcomes: [{ outcome: 'accepted' }], states: { procs: { procs: { k: { ...proc, status: 'yielded' } } } } })
  const transport = procTreeKernelTransport(app as unknown as OsApp, { simulate })
  const updates = kernelUpdates.execute({ pid: 'k', line: 'x\n' })
  const refused = Error('over budget')
  const outcome = await transport.apply(updates, { check: () => { throw refused } }).then(() => null, error => error)
  assert.equal(submitted.length, 0, 'nothing is signed after a refused preview')
  assert.equal(outcome, refused)
  await assert.rejects(transport.apply(updates, { check() {}, expected: { pid: 'k', step: 1, checkpointRoot: root(1), incarnation: 1 } }),
    (error: KernelError) => error.code === 'kernel:stale')
  const stop = new AbortController()
  stop.abort()
  const abandoned = await transport.apply(updates, { check() {}, signal: stop.signal }).then(() => null, error => error)
  assert.equal(abandoned?.code, 'kernel:interrupted', 'an interrupted run is not signed')
  assert.equal(submitted.length, 0)
  await transport.apply(updates, { check() {}, expected: kernelBasis(proc, 'k') })
  assert.deepEqual(submitted.map(op => [op.domain, op.attest, present(op.updates[0]).command]), [['app', true, 'deliver']])
})

test('a cell that waits for its owner\'s HTTP receipt is committed, and the delivery\'s step answers it', async () => {
  const tree = stubTree()
  const waiting: (string | null | undefined)[] = []
  const kernel = createKernelSession({
    transport: { ...tree.transport, async settled(pid) { waiting.push((await tree.transport.get(pid))?.waitReason); return tree.receipt(pid) } },
    window: 'w-http', descriptorRef: 'cas:sha256-' + 'd'.repeat(64), newId: () => 'id' + ++ids,
  })
  const first = await kernel.execute({ cell: 'c1', source: 'n = 40' })
  const fetched = await kernel.execute({ named: first.kernel, cell: 'c2', source: 'fetch:n = n + 2\nn' })
  assert.deepEqual(waiting, ['http:r1'], 'the cell waits at its HTTP request, after it was committed')
  assert.equal(text(fetched.reply), '42', 'the reply comes from the step that delivered the receipt')
  assert.deepEqual(tree.commits.slice(-2), [['deliver'], ['deliver http']])
  assert.equal(text((await kernel.execute({ named: fetched.kernel, cell: 'c3', source: 'n' })).reply), '42', 'the next cell runs after it')
  // A transport that cannot wait for the receipt says so; the committed cell waits for its delivery.
  const plain = session(stubTree(), 'w-plain')
  const ready = await plain.execute({ cell: 'c1', source: 'n = 1' })
  await assert.rejects(plain.execute({ named: ready.kernel, cell: 'c2', source: 'fetch:n' }), (error: KernelError) => error.code === 'kernel:http')
})

test('the process tree transport submits a cell under the identity of its preview', async () => {
  const submitted: OsSubmission[] = []
  const proc: KernelProc = { status: 'waiting', waitReason: 'stdin', step: 2, checkpointRoot: root(2), incarnation: 1 }
  const app = {
    async query(_topic: string, input?: unknown) {
      const { arguments: { pid } } = input as { arguments: { pid: string } }
      return { ...proc, pid }
    },
    async submit(op: OsSubmission) { submitted.push(op); return { materialized: async () => ({ outcome: 'accepted' }) } },
  }
  const staged = { procs: { k: proc } }
  const transport = procTreeKernelTransport(app as unknown as OsApp, { simulate: async () => ({ operationId: 'kernel.file', authorTimeMs: 12345, outcomes: [{ outcome: 'accepted' }], states: { procs: staged } }) })
  const procs = await transport.apply(kernelUpdates.execute({ pid: 'k', line: 'x\n' }), { check() {} })
  assert.deepEqual(present(submitted[0]).updates.map(u => [u.topic, u.command]), [['procs', 'deliver']], 'the process tree names the drive that takes its files')
  assert.equal(present(submitted[0]).operationId, 'kernel.file')
  assert.equal('authorTimeMs' in present(submitted[0]), false, 'the session dates it')
  assert.deepEqual(Object.keys(present(procs)), ['k'])
})

test('a cell whose run the log refuses after this device accepted it fails with the log\'s reason', async () => {
  const proc: KernelProc = { status: 'waiting', waitReason: 'stdin', step: 2, checkpointRoot: root(2), incarnation: 1 }
  /** An app that accepts a write at once; its sync brings what the log decided. */
  const appWith = (decided: object) => {
    let outcome: object = { outcome: 'accepted' }
    return {
      async query(_topic: string, input?: unknown) {
        const { arguments: { pid } } = input as { arguments: { pid: string } }
        return { ...proc, pid }
      },
      async submit() { return { materialized: async () => outcome } },
      async sync() { outcome = decided },
    } as unknown as OsApp
  }
  const run = (decided: object) => procTreeKernelTransport(appWith(decided)).apply(kernelUpdates.execute({ pid: 'k', line: 'x\n' }), { check() {} })
  await assert.rejects(run({ outcome: 'rejected', rejectionCode: 'late' }), (error: KernelError) => error.code === 'kernel:refused' && error.reason === 'late')
  assert.deepEqual(Object.keys(present(await run({ outcome: 'accepted' }))), ['k'])
})

test('a preview answers for a kernel that went on past the run, never for one that does not have it', async () => {
  const at = (step: number) => (proc: KernelProc) => ({ ...proc, step, checkpointRoot: root(step), stdoutDelta: '' })
  /** Run `n` where the committed kernel reads back as `seen` leaves it, though the preview had the reply. */
  const runSeenAs = async (seen: (proc: KernelProc, before: KernelProc) => KernelProc) => {
    const tree = stubTree(), first = await session(tree, 'w-kept').execute({ cell: 'c1', source: 'n = 7' })
    const before = present(await tree.transport.get(first.kernel.pid))
    const transport: KernelTransport = { ...tree.transport, apply: async (updates, options) => {
      const procs = present(await tree.transport.apply(updates, options)), pid = first.kernel.pid
      return { ...procs, [pid]: seen(present(procs[pid]), before) }
    } }
    return session({ transport }, 'w-kept').execute({ named: first.kernel, cell: 'c2', source: 'n' })
  }
  await assert.rejects(runSeenAs((_, before) => before), (error: KernelError) => error.code === 'kernel:not_kept')
  assert.equal(text((await runSeenAs(at(90))).reply), '7', 'someone else ran a cell meanwhile: this one ran, and says what it said')
})

test('a pending cell waits for delivery without polling and releases its listener on completion or abort', async () => {
  const listeners = new Set<() => void>()
  let proc: KernelProc = { status: 'waiting', waitReason: 'http:r', step: 1 }
  const transport = procTreeKernelTransport({
    onChange(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn) },
    async query() { return proc },
    async sync() { assert.fail('a wait must not drive another sync') },
  } as unknown as OsApp)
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
  assert.equal(present(tree.procs.get(kicked.kernel.pid)).status, 'yielded')

  // Peer B attaches to the same live shared kernel PID and cooperatively finishes quanta 2 & 3
  const progress: (KernelFetches | KernelQuantum)[] = []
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
  const next = await peerA.execute({ named: finished.kernel as KernelName, cell: 'c3', source: 'base + 8' })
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

test('createKernelCoprocessor avoids duplicate work via baton leases and takes over on lease expiry', async () => {
  // Two peers coprocessing a 4-quantum shared computation with virtual clock
  const tree = stubTree()
  const peerA = session(tree, 'win-shared')
  const peerB = session(tree, 'win-shared')
  const init = await peerA.execute({ cell: 'c1', source: 'x = 10' })
  const kicked = await peerA.execute({ named: init.kernel, cell: 'c2', source: 'work:4:x = x + 5\nx', maxQuanta: 8, yieldAfterFirst: true })
  assert.ok(kicked.requestId)
  assert.equal(kicked.yielded, true)

  let clock = 10_000
  const eventsB: CoprocessorEvent[] = []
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
  assert.equal(present(proc).status, 'waiting')
  assert.equal(text(kernelReply(proc, kicked.requestId)), '15')
})

// Signals with a page's signature, `send(topic, payload)` and `subscribe({ topics, signal })`,
// heard by every subscriber of the topic.
function signalBus() {
  const listeners = new Set<(topic: string, payload: unknown) => void>()
  return {
    available: true,
    async send(topic: string, payload: unknown) {
      for (const hear of listeners) hear(topic, structuredClone(payload))
    },
    async *subscribe({ topics, signal }: { topics: readonly string[], signal: AbortSignal }) {
      const queue: { topic: string, payload: unknown }[] = []
      let wake = () => {}
      const hear = (topic: string, payload: unknown) => { if (topics.includes(topic)) { queue.push({ topic, payload }); wake() } }
      const stop = () => wake()
      listeners.add(hear)
      signal.addEventListener('abort', stop)
      try {
        while (!signal.aborted) {
          const next = queue.shift()
          if (next) yield next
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
  const events: CoprocessorEvent[] = []
  const peer = (name: 'ada' | 'bo', kernel: ReturnType<typeof session>, wait: Promise<unknown> | undefined, onStatus: ((event: CoprocessorEvent) => void) | undefined) => createKernelCoprocessor({
    session: { stepOnce: async (pid, options) => { steps[name] += 1; await wait; return kernel.stepOnce(pid, options) } },
    transport: tree.transport, pid: kicked.kernel.pid, peerId: name, by: name, signals, now: () => 10_000, onStatus,
  })
  let heard = () => {}
  const lease = new Promise(resolve => { heard = () => resolve(undefined) })
  const second = peer('bo', bo, undefined, (event: CoprocessorEvent) => { events.push(event); if (event.event === 'peer-stepping') heard() })
  // Bo listens before Ada claims; its first look is at a kernel with nothing to step.
  const process = present(tree.procs.get(kicked.kernel.pid))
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
  const countingTransport: KernelTransport = {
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
  assert.equal(present(tree.procs.get(KERNEL_TEMPLATE_PID)).permissions.deliver, 'admins', 'explicit template must stay protected')
  assert.deepEqual(tree.commits.find(c => c.includes('fork')), ['fork', 'setPermissions', 'deliver'], 'child permissions and initial cell execute atomically in one fact')
  assert.equal(present(tree.procs.get(first.kernel.pid)).permissions.deliver, 'writers', 'fork must accept the same input as a fresh kernel')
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
  assert.equal(present(tree.procs.get(spawned.pid)).permissions.deliver, 'writers', 'fork must accept the same input as a fresh kernel')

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
    (err: KernelError) => err.code === 'kernel:template_dirty',
    'warmTemplate refuses an existing mismatched template',
  )
  // spawn() falls back cleanly to a cold spawn on mismatch
  const upgraded = await sUpgraded.spawn()
  assert.equal(upgraded.forkedFromTemplate, undefined)
  assert.equal(spawns, 2)

  // Guard 2: a template that already ran a cell (even if a fake ready frame followed) is rejected
  const dirty = {
    ...tplProc,
    stdout: present(tplProc).stdout +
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
  const stdout = await imagePython(harness, { stdin: driver })
  const parsed = JSON.parse(present(stdout.trim().split('\n').at(-1)))

  // Without stream: true, zero progress frames are written
  assert.equal(parsed.plain_raw, '', 'non-streaming request emits no extra progress frames')
  assert.deepEqual(parsed.reply_plain.outputs, [{ output_type: 'stream', name: 'stdout', text: 'quiet\n' }])

  // With stream: true, incremental progress frames arrive in order and summarize cleanly
  const fakeProc: KernelProc = { status: 'yielded', step: 2, checkpointRoot: root(2), stdout: parsed.streamed_raw }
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
  const transport = procTreeKernelTransport({} as unknown as OsApp, { simulate: async () => ({ outcomes: [
    { outcome: 'rejected', reason: 'ATOMIC_FACT_ROLLED_BACK' },
    { outcome: 'rejected', reason: 'proc:compute_denied' },
  ] }) })
  await assert.rejects(transport.apply([
    { topic: 'procs', command: 'step', input: { command: 'step', arguments: {} } },
    { topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: {} } },
  ], { check() {} }),
    (error: KernelError) => error.code === 'kernel:refused' && error.reason === 'proc:compute_denied')
})

test('coprocessor reserves the read and stops before stepping a late checkpoint', async () => {
  const { promise: checkpoint, resolve: release }: PromiseWithResolvers<KernelProc> = Promise.withResolvers()
  let reads = 0
  let steps = 0
  const runner = createKernelCoprocessor({
    pid: 'late', peerId: 'reader',
    transport: { get() { reads++; return checkpoint } } as unknown as KernelTransport,
    session: { async stepOnce() { steps++; return { proc: null, basis: null, stepped: true, waiting: false, yielded: false } } },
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

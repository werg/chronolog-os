// SPDX-License-Identifier: MIT
// Interactive WASI TUI (`pi`) and Canvas2D (tests/canvas-fixture.ts) programs on `chronolog/proc-tree`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  canonicalJson,
  LogApplicationSession,
  LogService,
  createLog,
  createLogIdentity,
} from '@chronolog/peer-session'
import {
  MemoryBytesStore,
  putWasiProcV3Descriptor,
  putWasmContinuationProgram,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'
import {
  bindProcTree,
  deliverToProc,
  forkProc,
  resizeProc,
  signalProc,
  stepProc,
  spawnProc,
} from '../packages/wasm-os/src/proc-tree.ts'
import { readInteractiveAppProgram } from '../packages/wasm-os/src/interactive-apps.ts'
import { canvasFixtureProgram } from './canvas-fixture.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

test('a Canvas2D program suspends, resumes and forks', { timeout: 120_000 }, async t => {
  const canvasProg = await canvasFixtureProgram()

  const alice = createLogIdentity()
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: alice, creatorAccountId: 'alice-wm',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'procs'] }],
  })
  const app = await LogApplicationSession.open({
    genesis,
    identity: alice,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: 'all' },
  })
  t.after(() => app.close())
  await app.sync()

  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)

  const canvasRef = await putWasmContinuationProgram(app.cas, canvasProg, 'public')
  const canvasDesc = await putWasiProcV3Descriptor(app.cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: canvasRef,
    maxMemoryBytes: canvasProg.maxMemoryBytes,
    maxFuel: 5_000_000,
  })
  const bound = await app.session.bindTopic({
    domain: 'os',
    topic: 'procs',
    module: present(std['chronolog/proc-tree']),
    imports: std,
    config: { derive: { descriptors: [canvasDesc] } },
  })
  assert.equal(bound.ok, true)
  await app.sync()
  const permissions = ({ compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' } as import('../packages/wasm-os/src/shapes.ts').ProcPermissions)

  // Spawn the Canvas2D program -> emits its initial display list
  const c1 = present(await spawnProc(app, {
    pid: 'canvas-1',
    descriptorRef: canvasDesc,
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 500_000 },
    permissions,
  }))
  assert.equal(c1.status, 'waiting')
  assert.equal(c1.frame?.format, 'chronolog-canvas/v1')
  assert.equal(c1.frame?.step, 0)
  assert.equal(c1.frame?.count, 0)

  // Deliver semantic actions -> Canvas2D frame updates deterministically
  const c2 = present(await deliverToProc(app, { pid: 'canvas-1', kind: 'message', data: JSON.stringify({ type: 'add' }), step: true }))
  assert.equal(c2.frame?.count, 1)
  assert.equal((c2.frame as { ops: { op: string, x: number, y: number }[] } | null)?.ops.some(op => op.op === 'rect' && op.x === 1 && op.y === 0), true)
  const c3 = present(await deliverToProc(app, { pid: 'canvas-1', kind: 'message', data: JSON.stringify({ type: 'step' }), step: true }))
  assert.equal(c3.frame?.step, 1)

  // O(1) CoW fork the live Canvas2D program -> the fork adds shapes independently
  await forkProc(app, { pid: 'canvas-1', childPid: 'canvas-fork' })
  const cf = present(await deliverToProc(app, { pid: 'canvas-fork', kind: 'message', data: JSON.stringify({ type: 'burst' }), step: true }))
  assert.equal(cf.frame?.step, 1)
  assert.equal((cf.frame as { count: number } | null)?.count, (c3.frame as { count: number }).count + 8)
  const origCanvas = await app.query('procs', { query: 'get', arguments: { pid: 'canvas-1' } })
  assert.equal((origCanvas.frame as { count?: number } | null)?.count, (c3.frame as { count: number }).count, 'original canvas must be unaffected by forked canvas edits')
  assert.equal(present((await signalProc(app, { pid: 'canvas-fork', signal: 'SIGTERM', step: true }))).status, 'exited')
  assert.equal((await app.query('procs', { query: 'get', arguments: { pid: 'canvas-1' } })).status, 'waiting')
})

async function openGuests(t: { after(run: () => unknown): void }, programs: [string, NonNullable<ReturnType<typeof readInteractiveAppProgram>>][]) {
  const identity = createLogIdentity()
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'interactive-guests',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'procs'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: 'all' },
  })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  const { programs: descriptors } = await bindProcTree(app, {
    programs: [...programs].map(([name, compiledProgram]) => {
      assert.ok(compiledProgram, `${name} artifact is required`)
      return { name, compiledProgram, maxMemoryBytes: compiledProgram.maxMemoryBytes, maxFuel: 30_000_000 }
    }),
  })
  const readFile = (session: LogApplicationSession, path: string) => session.query<import('../packages/wasm-os/src/shapes.ts').VfsRange>('vfs', {
    query: 'readRange', arguments: { path, encoding: 'utf8' },
  })
  const proc = (pid: string) => app.query<import('../packages/wasm-os/src/shapes.ts').ProcRecord>('procs', { query: 'get', arguments: { pid } })
  const settle = async (next: import('../packages/wasm-os/src/shapes.ts').ProcRecord) => {
    for (let steps = 0; next.status === 'yielded' && steps < 20; steps++) {
      next = present(await stepProc(app, { pid: next.pid, attest: true }))
    }
    assert.ok(['waiting', 'exited'].includes(next.status), JSON.stringify({
      status: next.status, stderr: next.stderr, waitReason: next.waitReason,
    }))
    return next
  }
  const reopen = async <T>(read: (replica: LogApplicationSession) => Promise<T>, trust = true): Promise<T> => {
    const replica = await LogApplicationSession.open({
      genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
      derive: { policy: trust ? { mode: 'trust', trustedSigners: new Set([identity.id]), threshold: 1 } : { mode: 'execute' } },
    })
    try { await replica.caughtUp(); return await read(replica) }
    finally { await replica.close() }
  }
  return {
    proc,
    reopen,
    async command(command: string, args: Record<string, unknown>) {
      const op = await app.submit({ updates: [{ topic: 'procs', input: { command, arguments: args } }] })
      await app.sync()
      return op.materialized()
    },
    spawn: (pid: string, name = pid, argv = [name], tty: { cols: number, rows: number, raw?: boolean } | null = null, stdin = '') => spawnProc(app, {
      pid, descriptorRef: present(descriptors[name]).descriptorRef, argv, tty, stdin,
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 30_000_000, quantumFuel: 20_000_000 },
    }).then(p => settle(present(p))),
    send: (pid: string, kind: 'stdin' | 'message', data: unknown) => deliverToProc(app, { pid, kind, data, step: true }).then(p => settle(present(p))),
    signal: (pid: string, signal: string) => signalProc(app, { pid, signal, step: true }).then(p => settle(present(p))),
    resize: (pid: string, cols: number, rows: number) => resizeProc(app, { pid, cols, rows }).then(p => settle(present(p))),
    file: (path: string) => readFile(app, path),
    reopenFile: (path: string) => reopen(replica => readFile(replica, path)),
    fork: async (pid: string, childPid: string) => {
      const parent = await proc(pid)
      assert.equal(parent.status, 'waiting')
      assert.ok(parent.checkpointRoot)
      assert.ok(parent.ramRoot)
      const child = present(await forkProc(app, { pid, childPid }))
      assert.equal(child.checkpointRoot, parent.checkpointRoot)
      assert.equal(child.ramRoot, parent.ramRoot)
      return child
    },
  }
}

const tty = { cols: 80, rows: 24, raw: true }
const plain = (text: string) => text.replace(/\x1b\[[?\d;]*[A-Za-z]/gu, '')

test('pi edits UTF-8 input with raw keys, resizes, saves its session to /mnt and forks', { timeout: 120_000 }, async t => {
  const g = await openGuests(t, [['pi', present(readInteractiveAppProgram('pi'))]])
  await g.spawn('pi', 'pi', ['pi', '/mnt/shared'], tty)
  const keys = (pid: string, data: string) => g.send(pid, 'stdin', data)
  // Left arrow, backspace and a multi-byte character edit the line before Enter.
  const edited = await keys('pi', '/model caf\x1b[D\x7fXé\r')
  assert.match(plain(edited.stdoutDelta), /Switched model to cXéf/u)
  const recalled = await keys('pi', '\x1b[A')
  assert.match(plain(recalled.stdoutDelta), /\/model cXéf/u)
  await keys('pi', '\x15')
  assert.match(plain((await g.resize('pi', 108, 36)).stdoutDelta), /108x36/u)
  await g.fork('pi', 'pi-child')
  assert.equal((await keys('pi-child', '\x11')).status, 'exited')
  const saved = await keys('pi', 'remember café\r')
  assert.equal(saved.status, 'waiting', 'a prompt must flush the session to /mnt while pi stays suspended')
  assert.equal(saved.frame?.format, 'chronolog-virtual-http/v1')
  const session = (await g.file('/shared/.pi/session.jsonl')).text ?? ''
  assert.match(session, /"role":"user"[^\n]*remember café/u)
  assert.match(session, /"model":"cXéf"/u)
  assert.equal((await g.reopenFile('/shared/.pi/session.jsonl')).text, session)
  // Spawn a second pi reading the already-committed session directly from VFS
  await g.spawn('pi-read', 'pi', ['pi', '/mnt/shared'], tty)
  const reopened = await keys('pi-read', '/read /mnt/shared/.pi/session.jsonl\r')
  assert.equal(reopened.status, 'waiting')
  assert.match(plain(reopened.stdoutDelta), /"role":"user","model":"cXéf"/u)
  assert.equal((await keys('pi', '\x11')).status, 'exited')
  assert.equal((await keys('pi-read', '\x11')).status, 'exited')
})

test('pi coding agent runs OpenAI virtual HTTP tool loop over /mnt VFS', { timeout: 120_000 }, async t => {
  const g = await openGuests(t, [['pi', present(readInteractiveAppProgram('pi'))]])
  const started = await g.spawn('pi', 'pi', ['pi', '/mnt/shared'], tty)
  assert.equal(started.status, 'waiting')
  assert.match(plain(started.stdout), /pi\s+model:lfm3-1\.7b/u)

  // Prompt emits a standard OpenAI Chat Completions virtual HTTP frame
  const asked = await g.send('pi', 'stdin', 'create /mnt/shared/hello.txt\r')
  assert.equal(asked.frame?.format, 'chronolog-virtual-http/v1')
  assert.equal(asked.frame?.request?.method, 'POST')
  assert.equal(asked.frame?.request?.url, 'http://llm.local/v1/chat/completions')
  assert.equal((asked.frame?.request?.body as { model?: string } | undefined)?.model, 'lfm3-1.7b')
  assert.ok(Array.isArray((asked.frame?.request?.body as { tools?: unknown[] } | undefined)?.tools))
  const reqId1 = asked.frame.request.id
  const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')
  const claim = (proc: import('../packages/wasm-os/src/shapes.ts').ProcRecord) => ({ pid: proc.pid,
    effectId: hash([proc.pid, proc.incarnation, hash(proc.frame?.request)]), claimToken: '1'.repeat(32) })
  const firstClaim = claim(asked)
  const watch = { pid: asked.pid, incarnation: asked.incarnation, subject: 'vfs', prefix: '/shared', digest: 'a'.repeat(64), sequence: -1 }
  assert.equal((await g.command('watch', watch)).outcome, 'accepted')
  const changed = { ...watch, digest: 'b'.repeat(64), sequence: 0 }
  assert.equal((await g.command('watch', changed)).outcome, 'accepted')
  assert.equal((await g.command('watch', changed)).rejectionCode, 'proc:watch_cursor_changed', 'a cursor can consume each observation only once')
  const observed = (await g.proc('pi')).inbox
  assert.equal(observed.length, 1)
  assert.equal(JSON.parse(present(observed[0]).data as string).sequence, 1)
  assert.equal((await g.command('claimVirtualHttp', firstClaim)).outcome, 'accepted')
  const otherClaim = { ...firstClaim, claimToken: '2'.repeat(32) }
  assert.equal((await g.command('claimVirtualHttp', otherClaim)).rejectionCode,
    'proc:virtual_http_claimed', 'only one tab can claim an effect')
  const fork = present(await g.fork('pi', 'pi-pending'))
  assert.ok(fork.frame)
  assert.ok(fork.frame)
  assert.ok(fork.frame.request)
  assert.equal(fork.frame.request.id, reqId1)
  assert.equal((await g.command('claimVirtualHttp', claim(fork))).rejectionCode,
    'proc:virtual_http_claimed', 'forks cannot dispatch inherited effects')

  // Deliver an OpenAI tool_call response -> pi writes /mnt/shared/hello.txt and emits turn 2!
  const toolResp = {
    type: 'http_response',
    id: reqId1,
    status: 200,
    body: JSON.stringify({
      id: 'chatcmpl-1',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_write_1',
            type: 'function',
            function: { name: 'write', arguments: JSON.stringify({ path: '/mnt/shared/hello.txt', content: 'Hello from pi.rs!\n' }) },
          }],
        },
      }],
    }),
  }
  assert.equal((await g.command('deliver', { pid: 'pi', kind: 'message', data: { ...toolResp, type: '', action: 'http_response' }, step: true })).rejectionCode,
    'proc:virtual_http_receipt_required', 'a raw message cannot bypass the receipt boundary')
  assert.equal((await g.command('completeVirtualHttp', { ...otherClaim, response: toolResp })).rejectionCode,
    'proc:virtual_http_claimed', 'only the winning claim can complete')
  assert.equal((await g.command('completeVirtualHttp', { ...firstClaim, response: toolResp })).outcome, 'accepted')
  const afterTool = await g.proc('pi')
  assert.equal((await g.file('/shared/hello.txt')).text, 'Hello from pi.rs!\n')
  assert.equal(afterTool.frame?.format, 'chronolog-virtual-http/v1')
  assert.ok(afterTool.frame?.request?.id && afterTool.frame.request.id !== reqId1)
  const msgs2 = (afterTool.frame.request.body as unknown as { messages: { role: string, content: string }[] }).messages
  assert.equal(msgs2.at(-1)?.role, 'tool')
  assert.match(msgs2.at(-1)?.content ?? '', /wrote 18 bytes/u)

  // Deliver final assistant message -> pi clears pending request and logs session JSONL
  const finalResp = {
    type: 'http_response',
    id: afterTool.frame.request.id,
    status: 200,
    body: JSON.stringify({
      id: 'chatcmpl-2',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Created /mnt/shared/hello.txt.' } }],
    }),
  }
  assert.equal((await g.command('completeVirtualHttp', { ...firstClaim, response: toolResp })).rejectionCode,
    'proc:virtual_http_fenced', 'a stale response cannot complete a later request')
  const nextClaim = claim(afterTool)
  assert.equal((await g.command('claimVirtualHttp', nextClaim)).outcome, 'accepted')
  assert.equal((await g.command('completeVirtualHttp', { ...nextClaim, response: finalResp })).outcome, 'accepted')
  const done = await g.proc('pi')
  assert.equal(done.frame?.request, null)
  assert.match(plain(done.stdoutDelta), /Created \/mnt\/shared\/hello\.txt\./u)
  assert.match((await g.file('/shared/.pi/session.jsonl')).text ?? '', /Created \/mnt\/shared\/hello\.txt/u)
  for (const trust of [true, false]) {
    const copied = await g.reopen(async (replica: LogApplicationSession) => ({
      receipt: await replica.query<{ receiptDigest?: string }>('procs', { query: 'virtualHttp', arguments: { pid: 'pi' } }),
      cursor: await replica.query<{ sequence?: number }>('procs', { query: 'watchCursor', arguments: watch }),
      proc: await replica.query<import('../packages/wasm-os/src/shapes.ts').ProcRecord>('procs', { query: 'get', arguments: { pid: 'pi' } }),
    }), trust)
    assert.equal(copied.receipt.receiptDigest, hash(finalResp))
    assert.equal(copied.cursor.sequence, 1)
    assert.equal(copied.proc.stateRoot, done.stateRoot)
    assert.equal(copied.proc.ramRoot, done.ramRoot)
    assert.equal(copied.proc.fuelUsed, done.fuelUsed)
  }
  assert.equal((await g.send('pi', 'stdin', '\x11')).exitCode, 0)
})

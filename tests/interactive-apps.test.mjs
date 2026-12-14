// SPDX-License-Identifier: MIT
// Interactive Asyncify WASI TUI (`pi`) and Canvas2D (`life-sim`) apps on `chronolog/proc-tree`.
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
  executeWasiProcV3,
  putBlobDag,
  putWasiProcV3Descriptor,
  putWasmContinuationProgram,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
  casRef,
} from '@chronolog/peer-session/kernel'
import { readStarterPackageBytes } from '../packages/wasm-os/src/packages.mjs'
import {
  bindProcTree,
  compileReplProgram,
  deliverToProc,
  forkProc,
  readInteractiveAppProgram,
  resizeProc,
  signalProc,
  stepProc,
  spawnProc,
} from '../packages/wasm-os/src/proc-tree.mjs'
import { quickSettlement } from './helpers.mjs'

test('interactive Asyncify WASI TUI (pi) and Canvas2D app (life-sim) suspend, resume, resize, and O(1) CoW fork', { timeout: 120_000 }, async t => {
  const tuiProg = readInteractiveAppProgram('pi')
  const canvasProg = readInteractiveAppProgram('life-sim')
  assert.ok(tuiProg, 'pi pre-compiled continuation artifact must exist')
  assert.ok(canvasProg, 'life-sim pre-compiled continuation artifact must exist')

  const alice = createLogIdentity({ accountId: 'alice-wm' })
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const genesis = await createLog(host, { settlement: quickSettlement(host),
    creator: alice,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'procs'] }],
  })
  const app = await LogApplicationSession.open({
    genesis,
    identity: alice,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
  })
  t.after(() => app.close())
  await app.sync()

  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true)

  const tuiRef = await putWasmContinuationProgram(app.cas, tuiProg, 'public')
  const canvasRef = await putWasmContinuationProgram(app.cas, canvasProg, 'public')
  const tuiDesc = await putWasiProcV3Descriptor(app.cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: tuiRef,
    maxMemoryBytes: tuiProg.maxMemoryBytes,
    maxFuel: 30_000_000,
  })
  const canvasDesc = await putWasiProcV3Descriptor(app.cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: canvasRef,
    maxMemoryBytes: 4 * 1024 * 1024,
    maxFuel: 5_000_000,
  })
  const bound = await app.session.bindTopic({
    domain: 'os',
    topic: 'procs',
    module: std['chronolog/proc-tree'],
    imports: std,
    config: { derive: { descriptors: [tuiDesc, canvasDesc] } },
  })
  assert.equal(bound.ok, true)
  await app.sync()
  const permissions = { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' }

  // 1. Spawn the full-screen raw TUI (`pi`) -> draws its 80x24 screen and auto-suspends on input
  const p1 = await spawnProc(app, {
    pid: 'tui-main',
    descriptorRef: tuiDesc,
    argv: ['pi', '/mnt/shared'],
    tty: { cols: 80, rows: 24, raw: true },
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 30_000_000, quantumFuel: 20_000_000 },
    permissions,
  })
  assert.equal(p1.status, 'waiting')
  assert.match(plain(p1.stdout), /80x24/u)

  // 2. Interactive session across multiple facts: switch model + help
  const p2 = await deliverToProc(app, { pid: 'tui-main', kind: 'stdin', data: '/model alpha\r/help\r', step: true })
  assert.equal(p2.status, 'waiting')
  assert.match(plain(p2.stdoutDelta), /Switched model to alpha/u)
  assert.match(plain(p2.stdoutDelta), /Commands: \/help/u)

  // 3. Resize virtual TTY + SIGWINCH -> TUI redraws at 120x40
  const p3 = await resizeProc(app, { pid: 'tui-main', cols: 120, rows: 40, step: true })
  assert.match(plain(p3.stdoutDelta), /120x40/u)

  // 4. O(1) CoW fork the running TUI -> child inherits model `alpha`, mutates independently
  await forkProc(app, { pid: 'tui-main', childPid: 'tui-branch' })
  const f1 = await deliverToProc(app, { pid: 'tui-branch', kind: 'stdin', data: '/model\r/model beta\r/model\r', step: true })
  assert.match(plain(f1.stdoutDelta), /Current model: alpha/u)
  assert.match(plain(f1.stdoutDelta), /Current model: beta/u)
  const origCheck = await deliverToProc(app, { pid: 'tui-main', kind: 'stdin', data: '/model\r', step: true })
  assert.match(plain(origCheck.stdoutDelta), /Current model: alpha/u)
  assert.doesNotMatch(plain(origCheck.stdoutDelta), /beta/u)

  // 5. Spawn the multiplayer Canvas2D app (`life-sim`) -> emits its initial display list (two gliders)
  const c1 = await spawnProc(app, {
    pid: 'canvas-1',
    descriptorRef: canvasDesc,
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 500_000 },
    permissions,
  })
  assert.equal(c1.status, 'waiting')
  assert.equal(c1.frame?.format, 'chronolog-canvas/v1')
  assert.equal(c1.frame?.step, 0)
  assert.equal(c1.frame?.count, 10)

  // 6. Deliver semantic actions -> Canvas2D frame updates deterministically
  const c2 = await deliverToProc(app, { pid: 'canvas-1', kind: 'message', data: JSON.stringify({ type: 'toggle', x: 5, y: 5 }), step: true })
  assert.equal(c2.frame?.count, 11)
  assert.equal(c2.frame?.ops.some(op => op.op === 'rect' && op.x === 2 && op.y === 2), true)
  const c3 = await deliverToProc(app, { pid: 'canvas-1', kind: 'message', data: JSON.stringify({ type: 'step' }), step: true })
  assert.equal(c3.frame?.step, 1)

  // 7. O(1) CoW fork the live Canvas2D app -> forked universe stamps a pulsar independently
  await forkProc(app, { pid: 'canvas-1', childPid: 'canvas-fork' })
  const cf = await deliverToProc(app, { pid: 'canvas-fork', kind: 'message', data: JSON.stringify({ type: 'pulsar' }), step: true })
  assert.equal(cf.frame?.step, 1)
  assert.ok(cf.frame?.count > c3.frame.count)
  const origCanvas = await app.query('procs', { query: 'get', arguments: { pid: 'canvas-1' } })
  assert.equal(origCanvas.frame?.count, c3.frame.count, 'original canvas must be unaffected by forked canvas edits')
  assert.equal((await signalProc(app, { pid: 'canvas-fork', signal: 'SIGTERM', step: true })).status, 'exited')
  assert.equal((await app.query('procs', { query: 'get', arguments: { pid: 'canvas-1' } })).status, 'waiting')
})

async function openGuests(t, programs) {
  const identity = createLogIdentity({ accountId: 'interactive-guests' })
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const genesis = await createLog(host, { settlement: quickSettlement(host),
    creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'procs'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
  })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true)
  const { programs: descriptors } = await bindProcTree(app, {
    programs: [...programs].map(([name, compiledProgram]) => {
      assert.ok(compiledProgram, `${name} artifact is required`)
      return { name, compiledProgram, maxMemoryBytes: compiledProgram.maxMemoryBytes, maxFuel: 30_000_000 }
    }),
  })
  const readFile = (session, path) => session.query('vfs', {
    query: 'readRange', arguments: { path, encoding: 'utf8' },
  })
  const proc = pid => app.query('procs', { query: 'get', arguments: { pid } })
  const settle = async next => {
    for (let steps = 0; next.status === 'yielded' && steps < 20; steps++) {
      next = await stepProc(app, { pid: next.pid, attest: true })
    }
    assert.ok(['waiting', 'exited'].includes(next.status), JSON.stringify({
      status: next.status, stderr: next.stderr, waitReason: next.waitReason,
    }))
    return next
  }
  const reopen = async (read, trust = true) => {
    const replica = await LogApplicationSession.open({
      genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
      derive: { policy: trust ? { mode: 'trust', trustedSigners: new Set([identity.publicKeyHex]), threshold: 1 } : { mode: 'execute' } },
    })
    try { await replica.sync(); return await read(replica) }
    finally { await replica.close() }
  }
  return {
    proc,
    reopen,
    async command(command, args, drive = null) {
      const updates = [{ topic: 'procs', input: { command, arguments: args } }]
      if (drive) updates.push({ topic: drive, input: { command: 'applyFrom', arguments: { topic: 'procs' } } })
      const op = await app.submit({ updates })
      await app.sync()
      return op.materialized()
    },
    spawn: (pid, name = pid, argv = [name], tty = null, stdin = '') => spawnProc(app, {
      pid, descriptorRef: descriptors[name].descriptorRef, argv, tty, stdin,
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 30_000_000, quantumFuel: 20_000_000 },
    }).then(settle),
    send: (pid, kind, data, drive) => deliverToProc(app, { pid, kind, data, drive, step: true }).then(settle),
    signal: (pid, signal, drive) => signalProc(app, { pid, signal, drive, step: true }).then(settle),
    resize: (pid, cols, rows) => resizeProc(app, { pid, cols, rows }).then(settle),
    file: path => readFile(app, path),
    reopenFile: path => reopen(replica => readFile(replica, path)),
    fork: async (pid, childPid) => {
      const parent = await proc(pid)
      assert.equal(parent.status, 'waiting')
      assert.ok(parent.checkpointRoot)
      assert.ok(parent.ramRoot)
      const child = await forkProc(app, { pid, childPid })
      assert.equal(child.checkpointRoot, parent.checkpointRoot)
      assert.equal(child.ramRoot, parent.ramRoot)
      return child
    },
  }
}

const tty = { cols: 80, rows: 24, raw: true }
const plain = text => text.replace(/\x1b\[[?\d;]*[A-Za-z]/gu, '')

test('pi edits UTF-8 input with raw keys, resizes, saves its session to /mnt and forks', { timeout: 120_000 }, async t => {
  const g = await openGuests(t, [['pi', readInteractiveAppProgram('pi')]])
  await g.spawn('pi', 'pi', ['pi', '/mnt/shared'], tty)
  const keys = (pid, data, drive) => g.send(pid, 'stdin', data, drive)
  // Left arrow, backspace and a multi-byte character edit the line before Enter.
  const edited = await keys('pi', '/model caf\x1b[D\x7fXé\r')
  assert.match(plain(edited.stdoutDelta), /Switched model to cXéf/u)
  const recalled = await keys('pi', '\x1b[A')
  assert.match(plain(recalled.stdoutDelta), /\/model cXéf/u)
  await keys('pi', '\x15')
  assert.match(plain((await g.resize('pi', 108, 36)).stdoutDelta), /108x36/u)
  await g.fork('pi', 'pi-child')
  assert.equal((await keys('pi-child', '\x11')).status, 'exited')
  const saved = await keys('pi', 'remember café\r', 'vfs')
  assert.equal(saved.status, 'waiting', 'a prompt must flush the session to /mnt while pi stays suspended')
  assert.equal(saved.frame?.format, 'chronolog-virtual-http/v1')
  const session = (await g.file('/shared/.pi/session.jsonl')).text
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

for (const { name, setup, query, mutate, original, changed, recovery, error, exit, prompt } of [
  { name: 'js', setup: 'let x = 41\n', query: 'x + 1\n', mutate: 'x = 99\n',
    original: /42/u, changed: /100/u, recovery: 'throw new Error("repl error")\n', error: /repl error/u, exit: '.exit\n', prompt: /js> /u },
  { name: 'sqlite3', setup: 'CREATE TABLE valueset(x);\nINSERT INTO valueset\nVALUES (41);\n',
    query: 'SELECT x + 1 FROM valueset;\n', mutate: 'UPDATE valueset SET x=99;\n',
    original: /42/u, changed: /100/u, recovery: 'SELECT * FROM missing;\n', error: /no such table/u, exit: '.quit\n', prompt: /sqlite> /u },
]) {
  test(`${name} interactive REPL preserves state, recovers from errors and forks`, { timeout: 240_000 }, async t => {
    const program = await compileReplProgram(name)
    const g = await openGuests(t, [[name, program]])
    const sqlite = name === 'sqlite3'
    const started = await g.spawn(name, name, sqlite ? [name, '-i', '/mnt/repl.sqlite'] : [name, '-i'], tty)
    assert.equal(started.waitReason, 'stdin')
    assert.match(started.stdout, prompt)
    const send = (text, pid = name, drive) => g.send(pid, 'stdin', text, drive)
    await send(setup)
    assert.match((await send(query)).stdoutDelta, original)
    if (sqlite) {
      assert.match((await send('.tables\n')).stdoutDelta, /valueset/u)
      assert.match((await send('.schema\n')).stdoutDelta, /CREATE TABLE valueset/u)
      assert.match((await send('.mode json\n' + query)).stdoutDelta, /\[\{"x \+ 1":42\}\]/u)
      await send('.mode list\n.save /mnt/repl-copy.sqlite\n', name, 'vfs')
      assert.match((await g.file('/repl-copy.sqlite')).text, /^SQLite format 3/u)
    }
    const failed = await send(recovery)
    assert.equal(failed.status, 'waiting')
    assert.match(failed.stderr, error)
    await g.fork(name, 'repl-fork')
    await send(mutate, 'repl-fork')
    assert.match((await send(query, 'repl-fork')).stdoutDelta, changed)
    assert.match((await send(query)).stdoutDelta, original)
    assert.equal((await g.send(name, 'stdin', exit, sqlite ? 'vfs' : undefined)).exitCode, 0)
    if (sqlite) {
      for (const path of ['/repl.sqlite', '/repl-copy.sqlite']) {
        assert.match((await g.file(path)).text, /^SQLite format 3/u)
      }
    }
    assert.equal((await send(exit, 'repl-fork')).exitCode, 0)
  })
}

test('python3 -i interactive REPL preserves scope, recovers from errors and exits cleanly', { timeout: 60_000 }, async () => {
  await assert.rejects(() => compileReplProgram('nonexistent-repl'), /Unknown REPL program/u)
  const cas = new (await import('@chronolog/peer-session/kernel')).ContentAddressedStore({ store: new MemoryBytesStore() })
  const { hash } = await putBlobDag(cas, readStarterPackageBytes('py'), 'public')
  const descriptor = {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: casRef(hash),
    maxMemoryBytes: 64 * 1024 * 1024,
    maxFuel: 500_000_000,
  }
  const { output } = await executeWasiProcV3({
    cas,
    descriptor,
    inputs: {
      args: ['python3', '-i'],
      stdin: 'x = 41\nx + 1\n1 / 0\nx = 99\nx + 1\nquit()\n',
      maxFuel: 500_000_000,
    },
    context: {},
    partition: 'public',
  })
  assert.equal(output.exitCode, 0, JSON.stringify(output))
  assert.match(output.stdout, />>> /u)
  assert.match(output.stdout, /42/u)
  assert.match(output.stdout, /100/u)
  assert.match(output.stderr, /ZeroDivisionError/u)
})

test('pi coding agent runs OpenAI virtual HTTP tool loop over /mnt VFS, resizes, and forks', { timeout: 120_000 }, async t => {
  const g = await openGuests(t, [['pi', readInteractiveAppProgram('pi')]])
  const started = await g.spawn('pi', 'pi', ['pi', '/mnt/shared'], tty)
  assert.equal(started.status, 'waiting')
  assert.match(plain(started.stdout), /pi\s+model:lfm3-1\.7b/u)

  // Prompt emits a standard OpenAI Chat Completions virtual HTTP frame
  const asked = await g.send('pi', 'stdin', 'create /mnt/shared/hello.txt\r')
  assert.equal(asked.frame?.format, 'chronolog-virtual-http/v1')
  assert.equal(asked.frame?.request?.method, 'POST')
  assert.equal(asked.frame?.request?.url, 'http://llm.local/v1/chat/completions')
  assert.equal(asked.frame?.request?.body?.model, 'lfm3-1.7b')
  assert.ok(Array.isArray(asked.frame?.request?.body?.tools))
  const reqId1 = asked.frame.request.id
  const hash = value => createHash('sha256').update(canonicalJson(value)).digest('hex')
  const claim = proc => ({ pid: proc.pid,
    effectId: hash([proc.pid, proc.incarnation, hash(proc.frame.request)]), claimToken: '1'.repeat(32) })
  const firstClaim = claim(asked)
  const watch = { pid: asked.pid, incarnation: asked.incarnation, subject: 'vfs', prefix: '/shared', digest: 'a'.repeat(64), sequence: -1 }
  assert.equal((await g.command('watch', watch)).outcome, 'accepted')
  const changed = { ...watch, digest: 'b'.repeat(64), sequence: 0 }
  assert.equal((await g.command('watch', changed)).outcome, 'accepted')
  assert.equal((await g.command('watch', changed)).rejectionCode, 'proc:watch_cursor_changed', 'a cursor can consume each observation only once')
  const observed = (await g.proc('pi')).inbox
  assert.equal(observed.length, 1)
  assert.equal(JSON.parse(observed[0].data).sequence, 1)
  assert.equal((await g.command('claimVirtualHttp', firstClaim)).outcome, 'accepted')
  const otherClaim = { ...firstClaim, claimToken: '2'.repeat(32) }
  assert.equal((await g.command('claimVirtualHttp', otherClaim)).rejectionCode,
    'proc:virtual_http_claimed', 'only one tab can claim an effect')
  const fork = await g.fork('pi', 'pi-pending')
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
  assert.equal((await g.command('completeVirtualHttp', { ...firstClaim, response: toolResp }, 'vfs')).outcome, 'accepted')
  const afterTool = await g.proc('pi')
  assert.equal((await g.file('/shared/hello.txt')).text, 'Hello from pi.rs!\n')
  assert.equal(afterTool.frame?.format, 'chronolog-virtual-http/v1')
  assert.ok(afterTool.frame?.request?.id && afterTool.frame.request.id !== reqId1)
  const msgs2 = afterTool.frame.request.body.messages
  assert.equal(msgs2.at(-1)?.role, 'tool')
  assert.match(msgs2.at(-1)?.content, /wrote 18 bytes/u)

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
  assert.equal((await g.command('completeVirtualHttp', { ...nextClaim, response: finalResp }, 'vfs')).outcome, 'accepted')
  const done = await g.proc('pi')
  assert.equal(done.frame?.request, null)
  assert.match(plain(done.stdoutDelta), /Created \/mnt\/shared\/hello\.txt\./u)
  assert.match((await g.file('/shared/.pi/session.jsonl')).text, /Created \/mnt\/shared\/hello\.txt/u)
  for (const trust of [true, false]) {
    const copied = await g.reopen(async replica => ({
      receipt: await replica.query('procs', { query: 'virtualHttp', arguments: { pid: 'pi' } }),
      cursor: await replica.query('procs', { query: 'watchCursor', arguments: watch }),
      proc: await replica.query('procs', { query: 'get', arguments: { pid: 'pi' } }),
    }), trust)
    assert.equal(copied.receipt.receiptDigest, hash(finalResp))
    assert.equal(copied.cursor.sequence, 1)
    assert.equal(copied.proc.stateRoot, done.stateRoot)
    assert.equal(copied.proc.ramRoot, done.ramRoot)
    assert.equal(copied.proc.fuelUsed, done.fuelUsed)
  }

  // Resize + O(1) CoW fork + clean Ctrl+Q exit
  assert.match(plain((await g.resize('pi', 110, 32)).stdoutDelta), /110x32/u)
  await g.fork('pi', 'pi-branch')
  assert.equal((await g.send('pi-branch', 'stdin', '\x11')).exitCode, 0)
  assert.equal((await g.send('pi', 'stdin', '\x11')).exitCode, 0)
})

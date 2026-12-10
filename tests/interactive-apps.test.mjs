// SPDX-License-Identifier: MIT
// Interactive Asyncify WASI TUI (`tui-repl`) and Canvas2D (`canvas-paint`) apps on `chronolog/proc-tree`.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  LogApplicationSession,
  LogService,
  createLog,
  createLogIdentity,
} from '@chronolog/peer-session'
import { MemoryBytesStore, putWasiProcV3Descriptor, putWasmContinuationProgram, seedStandardModules, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/peer-session/kernel'
import {
  deliverToProc,
  forkProc,
  readInteractiveAppProgram,
  resizeProc,
  spawnProc,
} from '../packages/wasm-os/src/proc-tree.mjs'

test('interactive Asyncify WASI TUI (tui-repl) and Canvas2D app (canvas-paint) suspend, resume, resize, and O(1) CoW fork', { timeout: 60_000 }, async t => {
  const tuiProg = readInteractiveAppProgram('tui-repl')
  const canvasProg = readInteractiveAppProgram('canvas-paint')
  assert.ok(tuiProg, 'tui-repl pre-compiled continuation artifact must exist')
  assert.ok(canvasProg, 'canvas-paint pre-compiled continuation artifact must exist')

  const alice = createLogIdentity({ accountId: 'alice-wm' })
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const genesis = await createLog(host, {
    creator: alice,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'procs'], order: 'arrival' }],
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
    maxMemoryBytes: 4 * 1024 * 1024,
    maxFuel: 5_000_000,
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

  // 1. Spawn interactive ANSI TUI (`tui-repl`) -> prints banner + prompt and auto-suspends on fd_read(0)
  const p1 = await spawnProc(app, {
    pid: 'tui-main',
    descriptorRef: tuiDesc,
    tty: { cols: 80, rows: 24, raw: true },
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 500_000 },
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
  })
  assert.equal(p1.status, 'waiting')
  assert.equal(p1.waitReason, 'stdin')
  assert.match(p1.stdout, /Chronolog Interactive TUI \(80x24\)/u)

  // 2. Interactive session across multiple facts: set variable + calc + count
  const p2 = await deliverToProc(app, { pid: 'tui-main', kind: 'stdin', data: 'set city Paris\ncalc 6 * 7\ncount\n', step: true })
  assert.equal(p2.status, 'waiting')
  assert.equal(p2.waitReason, 'stdin')
  assert.match(p2.stdoutDelta, /city.*= Paris/u)
  assert.match(p2.stdoutDelta, /= 42/u)
  assert.match(p2.stdoutDelta, /counter = .*1/u)

  // 3. Resize virtual TTY + SIGWINCH -> TUI reacts and reports 120x40
  const p3 = await resizeProc(app, { pid: 'tui-main', cols: 120, rows: 40, step: true })
  assert.match(p3.stdoutDelta, /\[resized -> 120x40\]/u)

  // 4. O(1) CoW fork the running TUI -> child inherits `city=Paris` and `counter=1`, mutates independently!
  await forkProc(app, { pid: 'tui-main', childPid: 'tui-branch' })
  const f1 = await deliverToProc(app, { pid: 'tui-branch', kind: 'stdin', data: 'get city\nset city Tokyo\ncount\n', step: true })
  assert.match(f1.stdoutDelta, /Paris/u)
  assert.match(f1.stdoutDelta, /Tokyo/u)
  assert.match(f1.stdoutDelta, /counter = .*2/u)
  const origCheck = await deliverToProc(app, { pid: 'tui-main', kind: 'stdin', data: 'get city\n', step: true })
  assert.match(origCheck.stdoutDelta, /Paris/u)
  assert.doesNotMatch(origCheck.stdoutDelta, /Tokyo/u)

  // 5. Spawn multiplayer Canvas2D app (`canvas-paint`) -> emits initial display list
  const c1 = await spawnProc(app, {
    pid: 'canvas-1',
    descriptorRef: canvasDesc,
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 500_000 },
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
  })
  assert.equal(c1.status, 'waiting')
  assert.equal(c1.frame?.format, 'chronolog-canvas/v1')
  assert.equal(c1.frame?.count, 0)

  // 6. Deliver coalesced semantic drawing actions -> Canvas2D frame updates deterministically
  const c2 = await deliverToProc(app, {
    pid: 'canvas-1',
    kind: 'message',
    data: JSON.stringify({ type: 'line', x1: 20, y1: 30, x2: 180, y2: 110, color: '#f59e0b', width: 4 }),
    step: true,
  })
  assert.equal(c2.frame?.count, 1)
  assert.equal(c2.frame?.ops.some(op => op.op === 'line' && op.x2 === 180), true)

  // 7. O(1) CoW fork the live Canvas2D app -> forked canvas starts with line #1, adds a circle independently!
  await forkProc(app, { pid: 'canvas-1', childPid: 'canvas-fork' })
  const cf = await deliverToProc(app, {
    pid: 'canvas-fork',
    kind: 'message',
    data: JSON.stringify({ type: 'circle', x: 300, y: 150, r: 24, color: '#34d399', label: 'fork' }),
    step: true,
  })
  assert.equal(cf.frame?.count, 2)
  assert.equal(cf.frame?.ops.some(op => op.op === 'circle' && op.label === 'fork'), true)
  const origCanvas = await app.query('procs', { query: 'get', arguments: { pid: 'canvas-1' } })
  assert.equal(origCanvas.frame?.count, 1, 'original canvas must be unaffected by forked canvas draws')
})

test('interactive Wasm ecosystem: data-explorer (chronolog-view/v1 + SVG), tui-edit (VT100 + VFS), and life-sim (Canvas2D)', { timeout: 60_000 }, async t => {
  const dataProg = readInteractiveAppProgram('data-explorer')
  const editProg = readInteractiveAppProgram('tui-edit')
  const lifeProg = readInteractiveAppProgram('life-sim')
  assert.ok(dataProg && editProg && lifeProg, 'all three new interactive continuation artifacts must exist')

  const alice = createLogIdentity({ accountId: 'alice-eco' })
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const genesis = await createLog(host, {
    creator: alice,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'procs'], order: 'arrival' }],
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

  const makeDesc = async prog => putWasiProcV3Descriptor(app.cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: await putWasmContinuationProgram(app.cas, prog, 'public'),
    maxMemoryBytes: 4 * 1024 * 1024,
    maxFuel: 5_000_000,
  })
  const [dataDesc, editDesc, lifeDesc] = await Promise.all([makeDesc(dataProg), makeDesc(editProg), makeDesc(lifeProg)])
  assert.equal((await app.session.bindTopic({
    domain: 'os',
    topic: 'procs',
    module: std['chronolog/proc-tree'],
    imports: std,
    config: { derive: { descriptors: [dataDesc, editDesc, lifeDesc] } },
  })).ok, true)
  await app.sync()

  // 1. data-explorer emits chronolog-view/v1 + SVG chart, handles add_row + filter, and O(1) CoW forks
  const d1 = await spawnProc(app, {
    pid: 'data-1',
    descriptorRef: dataDesc,
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 500_000 },
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
  })
  assert.equal(d1.frame?.format, 'chronolog-view/v1')
  assert.equal(d1.frame?.count, 6)
  assert.ok(JSON.stringify(d1.frame).includes('<svg'), 'data-explorer must render an SVG bar chart')

  await forkProc(app, { pid: 'data-1', childPid: 'data-whatif' })
  const d2 = await deliverToProc(app, {
    pid: 'data-whatif',
    kind: 'message',
    data: JSON.stringify({ action: 'add_row', region: 'NA', product: 'Quantum', revenue: 9000, units: 10 }),
    step: true,
  })
  assert.equal(d2.frame?.count, 7)
  const dOrig = await app.query('procs', { query: 'get', arguments: { pid: 'data-1' } })
  assert.equal(dOrig.frame?.count, 6, 'original data-explorer must remain at 6 rows')

  // 2. tui-edit renders VT100 screen and edits lines across quanta
  const e1 = await spawnProc(app, {
    pid: 'edit-1',
    descriptorRef: editDesc,
    tty: { cols: 90, rows: 28, raw: true },
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 500_000 },
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
  })
  assert.match(e1.stdout, /CHRONOLOG TUI-EDIT.*\(90x28\)/u)
  const e2 = await deliverToProc(app, { pid: 'edit-1', kind: 'stdin', data: 'a Hello from xterm\n', step: true })
  assert.match(e2.stdoutDelta, /Hello from xterm/u)

  // 3. life-sim advances generations deterministically and forks cleanly
  const l1 = await spawnProc(app, {
    pid: 'life-1',
    descriptorRef: lifeDesc,
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 500_000 },
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
  })
  assert.equal(l1.frame?.format, 'chronolog-canvas/v1')
  assert.equal(l1.frame?.step, 0)
  const l2 = await deliverToProc(app, { pid: 'life-1', kind: 'message', data: JSON.stringify({ type: 'step' }), step: true })
  assert.equal(l2.frame?.step, 1)
})

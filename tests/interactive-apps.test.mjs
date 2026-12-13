// SPDX-License-Identifier: MIT
// Interactive Asyncify WASI TUI (`tui-repl`) and Canvas2D (`canvas-paint`) apps on `chronolog/proc-tree`.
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

test('interactive Asyncify WASI TUI (tui-repl) and Canvas2D app (canvas-paint) suspend, resume, resize, and O(1) CoW fork', { timeout: 60_000 }, async t => {
  const tuiProg = readInteractiveAppProgram('tui-repl')
  const canvasProg = readInteractiveAppProgram('canvas-paint')
  assert.ok(tuiProg, 'tui-repl pre-compiled continuation artifact must exist')
  assert.ok(canvasProg, 'canvas-paint pre-compiled continuation artifact must exist')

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
const canvasEvent = (guests, pid, type, fields, drive) => guests.send(pid, 'message', JSON.stringify({ type, ...fields }), drive)

test('kilo edits UTF-8 bytes with raw keys, finds text, resizes, saves and forks', { timeout: 120_000 }, async t => {
  const g = await openGuests(t, [['kilo', readInteractiveAppProgram('kilo')]])
  await g.spawn('kilo', 'kilo', ['kilo', '/mnt/code.rs'], tty)
  const keys = (pid, data, drive) => g.send(pid, 'stdin', data, drive)
  const edited = await keys('kilo', 'let x = 42;\r// café\x1b[D\x7fX')
  assert.match(edited.stdoutDelta, /\x1b\[36m/u)
  assert.match(edited.stdoutDelta, /\x1b\[90m/u)
  assert.match(plain(edited.stdoutDelta), /let x = 42;\r\n\/\/ caXé/u)
  await keys('kilo', '\x1b[H\x06')
  const search = await keys('kilo', 'x =')
  assert.match(plain(search.stdoutDelta), /Search: x =/u)
  assert.match(plain(search.stdoutDelta), /Ln 1, Col 5/u)
  await keys('kilo', '\x1b')
  assert.match(plain((await g.resize('kilo', 108, 36)).stdoutDelta), /108x36/u)
  await g.fork('kilo', 'kilo-child')
  const warning = await keys('kilo-child', '\x11')
  assert.equal(warning.status, 'waiting')
  assert.match(plain(warning.stdoutDelta), /Unsaved changes/u)
  assert.equal((await keys('kilo-child', '\x11')).status, 'exited')
  const saved = await keys('kilo', '\x13', 'vfs')
  const body = 'let x = 42;\n// caXé'
  assert.equal(saved.status, 'waiting', 'Ctrl+S must flush to /mnt while kilo stays suspended')
  assert.match(plain(saved.stdoutDelta), new RegExp(`Saved ${Buffer.byteLength(body)} bytes`, 'u'))
  assert.equal((await g.file('/code.rs')).text, body)
  assert.equal((await g.reopenFile('/code.rs')).text, body)
  // Spawn a second kilo reading the already-committed /mnt/code.rs directly from VFS
  const reopened = await g.spawn('kilo-read', 'kilo', ['kilo', '/mnt/code.rs'], tty)
  assert.equal(reopened.status, 'waiting')
  assert.match(plain(reopened.stdout), /let x = 42;/u)
  assert.match(plain(reopened.stdout), /\/\/ caXé/u)
  assert.equal((await keys('kilo', '\x11')).status, 'exited')
  assert.equal((await keys('kilo-read', '\x11')).status, 'exited')
})

test('calc-grid evaluates formulas, rejects invalid cells, exports and forks', { timeout: 120_000 }, async t => {
  const g = await openGuests(t, [['calc-grid', readInteractiveAppProgram('calc-grid')]])
  const initial = await g.spawn('calc-grid')
  assert.equal(initial.frame.format, 'chronolog-canvas/v2')
  assert.equal(initial.frame.values.B5, 1140)
  const event = (type, fields, pid = 'calc-grid', drive) => canvasEvent(g, pid, type, fields, drive)
  const set = (cell, expr, pid) => event('set_cell', { cell, expr }, pid)
  await set('B2', '300')
  await set('E1', '=AVG(B2:B4)')
  await set('E2', '=IF(SUM(B2:B4)>=1200,42,1/0)')
  assert.equal((await event('select', { cell: 'E2' })).frame.selectedExpr, '=IF(SUM(B2:B4)>=1200,42,1/0)')
  await set('E3', '=E4')
  await set('E4', '=E3')
  await set('E5', '=5/0')
  await set('E6', '=SUM(')
  const rejected = await set('J2', '1')
  assert.equal(rejected.frame.status, 'Invalid cell')
  assert.equal(rejected.frame.values.E1, 400)
  assert.equal(rejected.frame.values.E2, 42)
  assert.equal(rejected.frame.values.E3, '#CYCLE!')
  assert.equal(rejected.frame.values.E5, '#DIV/0!')
  assert.equal(rejected.frame.values.E6, '#ERR!')
  await g.fork('calc-grid', 'calc-fork')
  assert.equal((await set('B2', '600', 'calc-fork')).frame.values.B5, 1500)
  assert.equal((await g.proc('calc-grid')).frame.values.B5, 1200)
  await set('H16', 'quote,"\nline')
  assert.equal((await event('export_csv', { path: '/mnt/budget.csv' }, 'calc-grid', 'vfs')).status, 'waiting')
  const csv = (await g.file('/budget.csv')).text
  assert.equal((await g.reopenFile('/budget.csv')).text, csv)
  assert.match(csv, /"=IF\(SUM\(B2:B4\)>=1200,42,1\/0\)"/u)
  assert.equal((await event('clear')).frame.count, 0)
  const imported = await event('import_csv', { path: '/mnt/budget.csv' })
  assert.equal(imported.frame.values.H16, 'quote,"\nline')
  assert.equal(imported.frame.values.E2, 42)
  assert.equal((await g.signal('calc-grid', 'SIGTERM')).status, 'exited')
})

test('canvas-diagram lays out, draws and exports escaped SVG across a CoW fork', { timeout: 120_000 }, async t => {
  const g = await openGuests(t, [['canvas-diagram', readInteractiveAppProgram('canvas-diagram')]])
  await g.spawn('canvas-diagram')
  const event = (type, fields, pid = 'canvas-diagram', drive) => canvasEvent(g, pid, type, fields, drive)
  await event('add_node', { id: 'api', kind: 'box', label: 'API <&>', x: 120, y: 80 })
  await event('add_node', { id: 'db', kind: 'database', label: 'Database', x: 60, y: 100 })
  const rejected = await event('add_edge', { from: 'api', to: 'missing' })
  assert.match(rejected.frame.status, /existing nodes/u)
  const connected = await event('add_edge', { from: 'api', to: 'db', curved: true, label: 'SQL' })
  assert.ok(connected.frame.ops.some(op => op.op === 'arrow' && op.curved))
  assert.ok(connected.frame.ops.some(op => op.op === 'path'))
  const layout = await event('auto_layout')
  assert.equal(layout.frame.nodes[0].x, 48)
  assert.equal(layout.frame.nodes[1].y, 64)
  await g.fork('canvas-diagram', 'diagram-fork')
  assert.equal((await event('delete_node', { id: 'db' }, 'diagram-fork')).frame.count, 1)
  assert.equal((await event('undo', {}, 'diagram-fork')).frame.count, 2)
  assert.deepEqual((await g.proc('canvas-diagram')).frame.nodes, layout.frame.nodes)
  assert.equal((await event('export_svg', { path: '/mnt/architecture.svg' }, 'canvas-diagram', 'vfs')).status, 'waiting')
  const svg = (await g.file('/architecture.svg')).text
  assert.match(svg, /^<svg [\s\S]*API &lt;&amp;&gt;[\s\S]*<\/svg>$/u)
  assert.match(svg, /marker-end="url\(#arrow\)"/u)
  assert.equal((await g.signal('canvas-diagram', 'SIGTERM')).status, 'exited')
})

function decodeChip8(frame) {
  assert.equal(frame.format, 'chronolog-canvas/v2')
  const [op] = frame.ops
  const { data, ...metadata } = op
  assert.deepEqual(metadata, { op: 'bitmap', x: 0, y: 0, w: 64, h: 32, scale: 10, palette: ['#0b1020', '#34d399'], encoding: 'rle1' })
  const bytes = Buffer.from(data, 'base64')
  assert.equal(bytes.length % 2, 0)
  const pixels = []
  for (let i = 0; i < bytes.length; i += 2) {
    assert.ok(bytes[i] > 0)
    assert.ok(bytes[i + 1] <= 1)
    pixels.push(...Array(bytes[i]).fill(bytes[i + 1]))
  }
  assert.equal(pixels.length, 2048)
  return pixels
}

test('chip8 produces complete RLE1 frames and deterministic keyed fork timelines', { timeout: 120_000 }, async t => {
  const g = await openGuests(t, [['chip8', readInteractiveAppProgram('chip8')]])
  const initial = await g.spawn('chip8')
  assert.equal(initial.frame.rom, 'bouncer')
  assert.ok(decodeChip8(initial.frame).every(pixel => pixel === 0))
  const event = (type, fields, pid = 'chip8') => canvasEvent(g, pid, type, fields)
  const drawn = await event('step', { cycles: 10 })
  assert.equal(drawn.frame.cycles, 10)
  const expected = Array(2048).fill(0)
  for (const index of [16 * 64 + 4, 16 * 64 + 5, 17 * 64 + 4, 17 * 64 + 5]) expected[index] = 1
  assert.deepEqual(decodeChip8(drawn.frame), expected)
  await g.fork('chip8', 'chip8-fork')
  assert.deepEqual((await event('key_down', { key: 2 }, 'chip8-fork')).frame.keys, [2])
  const parent = await event('step', { cycles: 15 })
  const fork = await event('step', { cycles: 15 }, 'chip8-fork')
  assert.equal(fork.frame.cycles, parent.frame.cycles)
  assert.notDeepEqual(decodeChip8(fork.frame), decodeChip8(parent.frame))
  assert.deepEqual((await event('key_up', { key: 2 }, 'chip8-fork')).frame.keys, [])
  assert.match((await event('key_down', { key: 16 })).frame.status, /Invalid CHIP-8 key/u)
  for (const name of ['maze', 'pong']) {
    await event('load_rom', { name })
    const stepped = await event('step', { cycles: 300 })
    assert.equal(stepped.frame.rom, name)
    assert.equal(stepped.frame.cycles, 300, stepped.frame.status)
    assert.ok(decodeChip8(stepped.frame).some(pixel => pixel === 1))
  }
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

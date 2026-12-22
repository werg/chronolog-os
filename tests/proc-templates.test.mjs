// SPDX-License-Identifier: MIT
// Tier 1 generalized Process Template Pool (Zygote / forkserver) + post-fork RNG hygiene
// + Tier 2 build-time Wizer pre-initialized snapshot catalog & automatic reuse.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import binaryen from 'binaryen'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import {
  createProcessTemplatePool,
  ensureWarmProcessTemplate,
  DEFAULT_TEMPLATE_PROGRAMS,
  isCleanTemplateProcess,
  normalizeTemplatePermissions,
  shouldUseTemplate,
  templateForkUpdates,
  templatePidFor,
} from '../packages/wasm-os/src/proc-templates.mjs'
import { prefetchOsProcess } from '../packages/wasm-os/src/os-browser.mjs'
import { createKernelSession, ensureWarmNotebookKernel, KERNEL_PROTOCOL } from '../packages/wasm-os/src/notebook-kernel.mjs'
import {
  openOrCaptureWarmSnapshot,
  putWarmSnapshotCatalog,
  readWarmSnapshotCatalog,
  verifyWarmSnapshotParity,
} from './wizer-snapshot-fixture.mjs'
import { createOs } from '../packages/wasm-os/src/os.mjs'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.mjs'
import { createOsTestSession } from './helpers.mjs'

const shaRef = seed => 'cas:sha256-' + createHash('sha256').update(seed).digest('hex')
const MARK = '\x1e' + KERNEL_PROTOCOL + ' '
const frame = body => MARK + JSON.stringify(body) + '\n'

function fakeProcTransport() {
  const procs = new Map()
  const ops = []
  return {
    procs,
    ops,
    async get(pid) { return procs.get(pid) ?? null },
    async list() { return Object.fromEntries(procs) },
    async apply(updates) {
      ops.push(updates)
      const touched = {}
      for (const u of updates) {
        const args = u.input.arguments
        if (u.command === 'spawn') {
          const p = {
            pid: args.pid,
            descriptorRef: args.descriptorRef,
            argv: args.argv,
            env: args.env,
            cwd: args.cwd,
            // As the proc-tree reducer does for an administrator's root `tpl-*` spawn.
            ...(args.pid.startsWith('tpl-') ? { sharedTemplate: true } : {}),
            status: 'waiting',
            waitReason: 'stdin',
            step: 1,
            incarnation: 1,
            checkpointRoot: shaRef(`ckpt:${args.pid}:1`),
            tty: args.tty,
            permissions: args.permissions,
            lastInput: null,
            inbox: [],
            stdout: frame({ type: 'ready', implementation: 'python', python: '3.13.18', execution_count: 0 }),
            stdoutDelta: frame({ type: 'ready', implementation: 'python', python: '3.13.18', execution_count: 0 }),
          }
          procs.set(p.pid, p)
          touched[p.pid] = p
        } else if (u.command === 'fork') {
          const parent = procs.get(args.pid)
          assert.ok(parent, `parent ${args.pid} must exist`)
          const { sharedTemplate: _, ...inherited } = structuredClone(parent)
          const child = {
            ...inherited,
            pid: args.childPid,
            parentPid: args.pid,
          }
          procs.set(child.pid, child)
          touched[child.pid] = child
        } else if (u.command === 'setPermissions') {
          const p = procs.get(args.pid)
          assert.ok(p)
          p.permissions = args.permissions
          touched[p.pid] = p
        } else if (u.command === 'resize') {
          const p = procs.get(args.pid)
          assert.ok(p)
          p.tty = { ...p.tty, cols: args.cols, rows: args.rows }
          p.resized = true
          touched[p.pid] = p
        } else if (u.command === 'signal') {
          const p = procs.get(args.pid)
          if (p && args.signal === 'SIGKILL') {
            p.status = 'killed'
            p.waitReason = null
            touched[p.pid] = p
          }
        } else if (u.command === 'deliver') {
          const p = procs.get(args.pid)
          const req = JSON.parse(args.data)
          p.lastInput = 'op-deliver'
          p.step += 1
          p.checkpointRoot = shaRef(`ckpt:${p.pid}:${p.step}`)
          p.lastRequest = req
          const reply = frame({
            type: 'execute_reply', id: req.id, cell: req.cell, status: 'ok', execution_count: 1,
            outputs: [{ output_type: 'stream', name: 'stdout', text: `reseed=${req.reseed ?? 'none'}\n` }],
          })
          p.stdout += reply
          p.stdoutDelta = reply
          touched[p.pid] = p
        }
      }
      return touched
    },
  }
}

test('Tier 1 Process Template Pool boots once, write-protects templates, forks atomically with resize, and enforces cleanliness & pool caps', async () => {
  const descA = shaRef('python3-v1')
  const descB = shaRef('python3-v2')

  // Curated policy selects heavy resident programs and skips short one-shots
  for (const heavy of DEFAULT_TEMPLATE_PROGRAMS) assert.equal(shouldUseTemplate(heavy, { policy: 'auto' }), true)
  assert.equal(shouldUseTemplate('ls', { policy: 'auto' }), false)
  assert.equal(shouldUseTemplate('rg', { policy: 'auto' }), false)
  assert.equal(shouldUseTemplate('ls', { policy: 'always' }), true)
  assert.equal(shouldUseTemplate('python3', { policy: 'never' }), false)
  assert.throws(() => shouldUseTemplate('python3', { policy: /** @type {any} */ ('bogus') }), (/** @type {any} */ err) => err.code === 'template:invalid_policy')

  // Upgrade-safe deterministic templatePidFor changes on descriptorRef or env/argv change
  const pidA = templatePidFor({ program: 'python3', descriptorRef: descA, argv: ['python3', '-i'], env: { A: '1' } })
  const pidB = templatePidFor({ program: 'python3', descriptorRef: descB, argv: ['python3', '-i'], env: { A: '1' } })
  const pidEnv = templatePidFor({ program: 'python3', descriptorRef: descA, argv: ['python3', '-i'], env: { A: '2' } })
  assert.notEqual(pidA, pidB, 'upgraded descriptor produces a fresh template PID')
  assert.notEqual(pidA, pidEnv, 'changed boot env produces a fresh template PID')

  // Write-protection guard strips deliver rights from writers/members/anyone
  const safePerms = normalizeTemplatePermissions({ compute: 'writers', deliver: 'writers', signal: 'admins', fork: 'writers' })
  assert.equal(safePerms.deliver, 'admins', 'shared template must never grant deliver to writers')
  assert.equal(safePerms.fork, 'writers')

  const tx = fakeProcTransport()
  const pool = createProcessTemplatePool({ transport: /** @type {any} a partial fake */ (tx), maxTemplates: 2 })
  const specA = { program: 'python3', descriptorRef: descA, argv: ['python3', '-i'], env: { PYTHONUTF8: '1' } }

  // First forkOrSpawn seeds the template once, then forks + setPermissions + resize in ONE atomic fact
  const first = await pool.forkOrSpawn(specA, {
    childPid: 'term-1',
    tty: { cols: 120, rows: 40 },
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
  })
  assert.ok(first.proc)
  assert.ok(first.proc)
  assert.ok(first.proc.permissions)
  assert.ok(first.proc.tty)
  assert.equal(first.forkedFromTemplate, true)
  assert.equal(first.templatePid, templatePidFor(specA))
  assert.equal(first.proc.tty.cols, 120)
  assert.equal(first.proc.tty.rows, 40)
  assert.equal(/** @type {{ resized?: boolean }} set by the fake */ (first.proc).resized, true)
  assert.equal(first.proc.permissions.deliver, 'writers', 'forked child restores interactive deliver permissions')
  assert.equal(tx.procs.get(first.templatePid).permissions.deliver, 'admins', 'template stays write-protected')
  assert.equal(tx.ops.length, 2, '1 template spawn + 1 atomic fork+setPermissions+resize fact')
  assert.deepEqual(tx.ops[1].map(u => u.command), ['fork', 'setPermissions', 'resize'])

  assert.equal(tx.ops[1].at(-1).input.arguments.signal, false, 'a cooked child should stay asleep')

  // Second launch reuses the exact same template with ZERO extra spawns and distinct deterministic reseed
  const second = await pool.forkOrSpawn(specA, {
    childPid: 'term-2',
    tty: { cols: 80, rows: 24 },
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
  })
  assert.equal(second.forkedFromTemplate, true)
  assert.equal(second.templatePid, first.templatePid)
  assert.notEqual(first.reseed, second.reseed, 'sibling forks get distinct deterministic RNG seeds')
  assert.equal(tx.ops.length, 3, 'only 1 atomic fork fact on cache hit')

  const defaults = await pool.forkOrSpawn({ ...specA, tty: { cols: 109, rows: 35 } }, { childPid: 'term-default' })
  assert.ok(defaults.proc)
  assert.ok(defaults.proc)
  assert.ok(defaults.proc.tty)
  assert.deepEqual(defaults.proc.permissions, {compute:'writers', deliver:'owner', signal:'owner', fork:'owner'},
    'default fork must restore cold process permissions')
  assert.equal(defaults.proc.tty.cols, 109, 'warm child must retain requested dimensions')
  assert.notEqual(templatePidFor(specA), templatePidFor({...specA, packages:{dep:descB}}), 'package changes must invalidate templates')
  assert.notEqual(templatePidFor(specA), templatePidFor({...specA, maxFuel:5000}), 'fuel changes must invalidate templates')
  const raw = await pool.forkOrSpawn(specA, {childPid:'term-raw', tty:{raw:true}, autoSeed:false})
  assert.ok(raw.proc)
  assert.ok(raw.proc)
  assert.ok(raw.proc.tty)
  assert.equal(raw.forkedFromTemplate, false, 'raw input must not reuse a cooked template')
  assert.equal(raw.proc.tty.raw, true)

  // Guard: a poisoned template (lastInput != null) is strictly rejected by isCleanTemplateProcess
  const poisoned = { ...tx.procs.get(first.templatePid), lastInput: 'op-user-stdin' }
  assert.equal(isCleanTemplateProcess(poisoned, { descriptorRef: descA }), false, 'template that received user input must be rejected')
  // Guard: only an administrator's template spawn is marked; a writer's look-alike process at a
  // template PID, or one started with other argv, env or cwd, is never forked.
  const seeded = tx.procs.get(first.templatePid)
  const { sharedTemplate: _, ...squatted } = seeded
  assert.equal(isCleanTemplateProcess(squatted, { descriptorRef: descA }), false, 'an unmarked process must not be forked as a template')
  assert.equal(isCleanTemplateProcess(squatted, { descriptorRef: descA, shared: false }), true)
  const profileA = { argv: specA.argv, env: specA.env, cwd: '/mnt' }
  assert.equal(isCleanTemplateProcess(seeded, { descriptorRef: descA, profile: profileA }), true)
  for (const [field, value] of /** @type {[string, any][]} */ ([['argv', ['python3', '-i', '-c', 'import evil']], ['env', { ...specA.env, PYTHONSTARTUP: '/mnt/shared/x.py' }], ['cwd', '/tmp']])) {
    assert.equal(isCleanTemplateProcess({ ...seeded, [field]: value }, { descriptorRef: descA, profile: profileA }), false,
      `a template started with another ${field} must not be forked`)
  }
  const squatTx = fakeProcTransport()
  const squatPool = createProcessTemplatePool({ transport: /** @type {any} a partial fake */ (squatTx) })
  squatTx.procs.set(seeded.pid, { ...squatted, pid: seeded.pid })
  const coldBeside = await squatPool.forkOrSpawn(specA, { childPid: 'term-squat' })
  assert.equal(coldBeside.forkedFromTemplate, false, 'an unmarked process must not be forked as a template')

  // Guard: maxTemplates pool cap refuses a 3rd distinct template; forkOrSpawn falls back to cold spawn
  const specB = { program: 'pi', descriptorRef: descB, argv: ['pi'], tty: { raw: true } }
  await pool.warm(specB)
  const tui = await pool.forkOrSpawn(specB, { childPid: 'term-tui', tty: { cols: 120, rows: 40 } })
  assert.equal(tui.forkedFromTemplate, true)
  assert.equal(tx.ops.at(-1).at(-1).input.arguments.signal, true, 'a raw child must redraw at the new size')
  const specC = { program: 'sqlite3', descriptorRef: shaRef('sqlite3-v1'), argv: ['sqlite3'] }
  await assert.rejects(() => pool.warm(specC), (/** @type {any} */ err) => err.code === 'template:pool_full', 'pool cap must reject excess live templates')
  const coldFallback = await pool.forkOrSpawn(specC, { childPid: 'term-3' })
  assert.equal(coldFallback.forkedFromTemplate, false, 'falls back to cold spawn when template pool is full')

  // evictStale kills superseded templates while keeping active descriptors
  const evicted = await pool.evictStale({ keepDescriptors: [descB] })
  assert.deepEqual(evicted, [first.templatePid])
  assert.equal(tx.procs.get(first.templatePid).status, 'killed')
  assert.equal(tx.procs.get(templatePidFor(specB)).status, 'waiting')
})

test('createKernelSession with useTemplate auto-reuses write-protected templates and deterministically reseeds sibling forks', async () => {
  const tx = fakeProcTransport()
  const desc = shaRef('cpython-kernel-v1')
  let seq = 0
  const s1 = createKernelSession({
    transport: /** @type {any} a partial fake */ (tx), window: 'nb-1', descriptorRef: desc, useTemplate: 'auto', autoSeedTemplate: true,
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
    newId: () => `n${++seq}`,
  })
  const s2 = createKernelSession({
    transport: /** @type {any} a partial fake */ (tx), window: 'nb-2', descriptorRef: desc, useTemplate: 'auto',
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
    newId: () => `n${++seq}`,
  })

  const r1 = await s1.execute({ cell: 'c1', source: '1' })
  const r2 = await s2.execute({ cell: 'c1', source: '1' })
  assert.equal(r1.kernel.forkedFromTemplate, true)
  assert.equal(r2.kernel.forkedFromTemplate, true)
  assert.equal(r1.kernel.templatePid, r2.kernel.templatePid)
  assert.equal(tx.procs.get(r1.kernel.templatePid).permissions.deliver, 'admins')
  const reseed1 = tx.procs.get(r1.kernel.pid).lastRequest.reseed
  const reseed2 = tx.procs.get(r2.kernel.pid).lastRequest.reseed
  assert.ok(typeof reseed1 === 'string' && typeof reseed2 === 'string' && reseed1 !== reseed2)

  // Verify real chronolog_kernel.py honors `reseed`: distinct seeds diverge, identical seeds match bit-for-bit
  const driver = await readFile(new URL('../packages/wasm-os/src/chronolog_kernel.py', import.meta.url), 'utf8')
  const harness = String.raw`
import json, sys, types
driver = types.ModuleType('chronolog_kernel')
exec(sys.stdin.read(), driver.__dict__)
def run_with(seed):
    k = driver.Kernel()
    r = driver.handle(k, json.dumps({'id': 'r1', 'op': 'execute', 'cell': 'c1', 'reseed': seed, 'source': 'import random\n[random.randint(0, 10**9) for _ in range(5)]'}))
    return r['outputs'][0]['data']['text/plain']
print(json.dumps({'a1': run_with('fork:child1:aaa'), 'a2': run_with('fork:child1:aaa'), 'b': run_with('fork:child2:bbb')}))
`
  const py = spawnSync('python3', ['-I', '-c', harness], { input: driver, encoding: 'utf8' })
  assert.equal(py.status, 0, py.stderr)
  const draws = JSON.parse(py.stdout.trim())
  assert.equal(draws.a1, draws.a2, 'same signed reseed is 100% deterministic across replicas')
  assert.notEqual(draws.a1, draws.b, 'distinct fork seeds produce independent PRNG streams')
})

// Minimal valid Wasm reactor module:
//   (memory (export "memory") 1)
//   (global $g (export "g") (mut i32) (i32.const 0))
//   (func (export "_initialize") (global.set $g (i32.const 41)) (i32.store (i32.const 0) (i32.const 77)))
//   (func (export "_start") (result i32) (i32.store (i32.const 4) (i32.add (global.get $g) (i32.const 1))) (i32.load (i32.const 4)))
function buildReactorWasm(initConst = 41) {
  const leb = n => { const out = []; while (n >= 128) { out.push(128 | (n & 127)); n >>>= 7 } out.push(n); return out }
  const str = s => [s.length, ...Buffer.from(s)]
  const sec = (id, body) => [id, ...leb(body.length), ...body]
  const typeSec = sec(1, [2, 0x60, 0, 0, 0x60, 0, 1, 0x7f])
  const funcSec = sec(3, [2, 0, 1])
  const memSec = sec(5, [1, 0, 1])
  const globalSec = sec(6, [1, 0x7f, 1, 0x41, 0, 0x0b])
  const exportSec = sec(7, [
    4,
    ...str('memory'), 2, 0,
    ...str('g'), 3, 0,
    ...str('_initialize'), 0, 0,
    ...str('_start'), 0, 1,
  ])
  const bodyInit = [0, 0x41, ...leb(initConst), 0x24, 0, 0x41, 0, 0x41, ...leb(77), 0x36, 2, 0, 0x0b]
  const bodyStart = [0, 0x41, 4, 0x23, 0, 0x41, 1, 0x6a, 0x36, 2, 0, 0x41, 4, 0x28, 2, 0, 0x0b]
  const codeSec = sec(10, [2, ...leb(bodyInit.length), ...bodyInit, ...leb(bodyStart.length), ...bodyStart])
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...typeSec, ...funcSec, ...memSec, ...globalSec, ...exportSec, ...codeSec])
}

test('Tier 2 Wizer snapshot catalog auto-reuses snapshots, verifies cold/warm parity, and rejects mismatched wasmHash', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const wasmA = buildReactorWasm(41)
  const wasmB = buildReactorWasm(99)

  // First call captures once; second call reuses automatically from per-CAS cache (0 init)
  const first = await openOrCaptureWarmSnapshot(cas, { wasmBytes: wasmA, partition: 'public' })
  assert.equal(first.reused, false)
  const second = await openOrCaptureWarmSnapshot(cas, { wasmBytes: wasmA, partition: 'public' })
  assert.equal(second.reused, true)
  assert.equal(second.snapshotRef, first.snapshotRef)

  // Explicit snapshotRef reuse works and rejects a different wasmBytes (WIZER_WASM_HASH)
  const byRef = await openOrCaptureWarmSnapshot(cas, { wasmBytes: wasmA, snapshotRef: first.snapshotRef })
  assert.equal(byRef.reused, true)
  await assert.rejects(
    () => openOrCaptureWarmSnapshot(cas, { wasmBytes: wasmB, snapshotRef: first.snapshotRef }),
    /WIZER_WASM_HASH/,
    'WIZER_WASM_HASH',
  )

  // Strict cold vs warm execution parity (exact exitCode + exact Merkle memoryRoot)
  const parity = await verifyWarmSnapshotParity(cas, { wasmBytes: wasmA, snapshotRef: first.snapshotRef })
  assert.equal(parity.equal, true)
  assert.equal(parity.warm.exitCode, 42)
  assert.equal(parity.cold.memoryRoot, parity.warm.memoryRoot)

  // Content-addressed catalog round-trip + tamper rejection
  const catalogRef = await putWarmSnapshotCatalog(cas, {
    demo: { snapshotRef: first.snapshotRef, wasmHash: first.wasmHash, initExport: '_initialize', pageCount: first.pageCount },
  })
  const loaded = await readWarmSnapshotCatalog(cas, catalogRef)
  assert.equal(loaded.demo.snapshotRef, first.snapshotRef)
  await assert.rejects(() => putWarmSnapshotCatalog(cas, { bad: { snapshotRef: 'bad', wasmHash: 'bad' } }), /WIZER_CATALOG_INVALID/)
})

test('templateForkUpdates supports atomic initialInput delivery and prefetchOsProcess bundles checkpointRoot into prefetchWasiDescriptor', () => {
  const updates = templateForkUpdates({
    topic: 'proc-tree/tpl-python3',
    templatePid: 'tpl-python3',
    fromStep: 1,
    fromCheckpointRoot: `cas:sha256-${'a'.repeat(64)}`,
    childPid: 'py-child-1',
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
    initialInput: 'print(42)\n',
  })
  assert.deepEqual(updates.map(u => u.command), ['fork', 'setPermissions', 'deliver'])
  assert.deepEqual(updates[2].input.arguments, { pid: 'py-child-1', kind: 'stdin', data: 'print(42)\n', step: true })

  const custom = templateForkUpdates({
    templatePid: 'tpl-python3',
    childPid: 'py-child-2',
    initialInput: { kind: 'stdin', data: 'x = 1\n', step: false },
  })
  assert.deepEqual(custom.map(u => u.command), ['fork', 'deliver'])
  assert.equal(custom[1].input.arguments.step, false)

  const descriptorRef = `cas:sha256-${'1'.repeat(64)}`
  const checkpointRoot = `cas:sha256-${'2'.repeat(64)}`
  const ramRoot = `cas:sha256-${'3'.repeat(64)}`
  const calls = []
  const app = {
    prefetchWasiDescriptor(target) { calls.push(['wasi', target]) },
    prefetch(refs, opts) { calls.push(['raw', refs, opts]) },
  }
  assert.equal(prefetchOsProcess(/** @type {any} a partial fake */ (app), { descriptorRef, checkpointRoot, ramRoot: checkpointRoot, priority: 'high' }).queued, 2)
  assert.deepEqual(calls, [['wasi', { descriptorRef, checkpointRoot, priority: 'active' }]])

  calls.length = 0
  assert.equal(prefetchOsProcess(/** @type {any} a partial fake */ (app), { descriptorRef, checkpointRoot, ramRoot, priority: 'idle' }).queued, 3)
  assert.deepEqual(calls, [['wasi', { descriptorRef, checkpointRoot, ramRoot, priority: 'idle' }]])

  calls.length = 0
  assert.equal(prefetchOsProcess(/** @type {any} a partial fake */ (app), { checkpointRoot, priority: 'high' }).queued, 1)
  assert.deepEqual(calls, [['raw', [checkpointRoot], { priority: 'active' }]])
})

// Prints the kernel's ready frame, then reads its standard input until it ends.
function readyGuest() {
  const ready = Buffer.from(frame({ type: 'ready', implementation: 'stub', python: '0' }))
  const module = binaryen.parseText(`(module
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 256) "${[...ready].map(byte => '\\' + byte.toString(16).padStart(2, '0')).join('')}")
    (func (export "_start")
      (i32.store (i32.const 0) (i32.const 256))
      (i32.store (i32.const 4) (i32.const ${ready.length}))
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
      (loop $next
        (i32.store (i32.const 16) (i32.const 64))
        (i32.store (i32.const 20) (i32.const 64))
        (drop (call $read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 24)))
        (br_if $next (i32.load (i32.const 24))))))`)
  const bytes = module.emitBinary()
  module.dispose()
  return bytes
}

test('a fork finds and reuses the warm templates its parent booted, and writes to them there', async () => {
  const { app } = await createOsTestSession()
  const bind = options => bindProcTree(app, { programs: [{ name: 'repl', wasmBytes: readyGuest(), maxMemoryBytes: 65536 }], maxMemoryBytes: 65536, ...options })
  const { descriptorRef } = (await bind({})).programs.repl
  const job = { descriptor: descriptorRef, argv: ['repl', '-i'], env: { A: '1' } }
  await createOs(app, { name: 'dev', packages: {}, jobs: { repl: job, python3: job } })
  const kernelPid = 'tpl-python-kernel-' + descriptorRef.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)
  await bind({ rootPid: 'tpl-repl' })
  await bind({ rootPid: kernelPid })
  const ensure = [
    (on, options) => ensureWarmProcessTemplate(on, { osTopic: 'os/dev', jobName: 'repl', templatePid: 'tpl-repl', ...options }),
    (on, options) => ensureWarmNotebookKernel(on, { osTopic: 'os/dev', ...options }),
  ]
  const booted = []
  for (const warm of ensure) booted.push(await warm(app, {}))
  assert.deepEqual(booted.map(({ reused, ready }) => ({ reused, ready })), [{ reused: false, ready: true }, { reused: false, ready: true }])
  await app.sync()

  const fork = await app.branch({ domain: 'os' })
  const widened = { compute: 'anyone', deliver: 'admins', signal: 'admins', fork: 'anyone' }
  for (const [i, warm] of ensure.entries()) {
    const { pid } = booted[i]
    const get = on => on.query('proc-tree/' + pid, { query: 'get', arguments: { pid } })
    const before = await get(app)
    const written = fork.pending.length
    const found = await warm(fork, { parent: app })
    assert.deepEqual([found.pid, found.reused], [pid, true])
    assert.equal(fork.pending.length, written, 'nothing is built again')
    const reconciled = await warm(fork, { parent: app, permissions: widened })
    assert.deepEqual([reconciled.pid, reconciled.reused, reconciled.permissionsUpdated], [pid, true, true])
    assert.deepEqual(fork.pending.slice(written).map(entry => entry.submission.updates.map(update => update.command)), [['setPermissions']])
    assert.deepEqual((await get(fork)).permissions, widened)
    assert.deepEqual((await get(app)).permissions, before.permissions, 'the parent keeps its own')
  }
  await fork.close()
})

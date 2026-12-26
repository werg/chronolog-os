// SPDX-License-Identifier: MIT
// Process templates: a booted program kept write-protected and forked for each launch.
import assert from 'node:assert/strict'
import { imagePython } from './image-python.ts'
import { present } from './present.ts'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import binaryen from 'binaryen'
import {
  createProcessTemplatePool,
  ensureWarmProcessTemplate,
  isCleanTemplateProcess,
  templatePidFor,
} from '../packages/wasm-os/src/proc-templates.ts'
import { createKernelSession, ensureWarmNotebookKernel, KERNEL_PROTOCOL, type KernelError, type KernelProc, type KernelTransport, type KernelUpdate } from '../packages/wasm-os/src/notebook-kernel.ts'
import { createOs } from '../packages/wasm-os/src/os.ts'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.ts'
import type { OsApp, ProcPermissions, Tty } from '../packages/wasm-os/src/shapes.ts'
import { createOsTestSession } from './helpers.ts'

const shaRef = (seed: string) => 'cas:sha256-' + createHash('sha256').update(seed).digest('hex')
const MARK = '\x1e' + KERNEL_PROTOCOL + ' '
const frame = (body: unknown) => MARK + JSON.stringify(body) + '\n'

type FakeProc = KernelProc & { pid: string, permissions: ProcPermissions, step: number, tty?: Tty, resized?: boolean, stdout: string, stdoutDelta: string, lastRequest?: { reseed?: string } }
function fakeProcTransport() {
  const procs = new Map<string, FakeProc>()
  const ops: KernelUpdate[][] = []
  const transport: KernelTransport = {
    async get(pid: string) { return procs.get(pid) ?? null },
    async apply(updates: KernelUpdate[]) {
      ops.push(updates)
      const touched: Record<string, FakeProc> = {}
      for (const u of updates) {
        const args = u.input.arguments
        if (u.command === 'spawn') {
          const pid = args.pid as string
          const p: FakeProc = {
            pid,
            descriptorRef: args.descriptorRef as string,
            argv: args.argv as string[],
            env: args.env as Record<string, string>,
            cwd: args.cwd as string,
            // As the proc-tree reducer does for an administrator's root `tpl-*` spawn.
            ...(pid.startsWith('tpl-') ? { sharedTemplate: true } : {}),
            status: 'waiting',
            waitReason: 'stdin',
            step: 1,
            incarnation: 1,
            checkpointRoot: shaRef(`ckpt:${pid}:1`),
            tty: args.tty as Tty | undefined,
            permissions: args.permissions as ProcPermissions,
            lastInput: undefined,
            inbox: [],
            stdout: frame({ type: 'ready', implementation: 'python', python: '3.13.18', execution_count: 0 }),
            stdoutDelta: frame({ type: 'ready', implementation: 'python', python: '3.13.18', execution_count: 0 }),
          }
          procs.set(p.pid, p)
          touched[p.pid] = p
        } else if (u.command === 'fork') {
          const parent = procs.get(args.pid as string)
          assert.ok(parent, `parent ${args.pid} must exist`)
          const { sharedTemplate: _, ...inherited } = structuredClone(parent)
          const child: FakeProc = {
            ...inherited,
            pid: args.childPid as string,
            parentPid: args.pid as string,
          }
          procs.set(child.pid, child)
          touched[child.pid] = child
        } else if (u.command === 'setPermissions') {
          const p = procs.get(args.pid as string)
          assert.ok(p)
          p.permissions = args.permissions as ProcPermissions
          touched[p.pid] = p
        } else if (u.command === 'resize') {
          const p = procs.get(args.pid as string)
          assert.ok(p)
          p.tty = { ...p.tty, cols: args.cols as number, rows: args.rows as number }
          p.resized = true
          touched[p.pid] = p
        } else if (u.command === 'signal') {
          const p = procs.get(args.pid as string)
          if (p && args.signal === 'SIGKILL') {
            p.status = 'killed'
            p.waitReason = null
            touched[p.pid] = p
          }
        } else if (u.command === 'deliver') {
          const p = procs.get(args.pid as string)!
          const req = JSON.parse(args.data as string) as { id: string, cell: string, reseed?: string }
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
  return {
    procs,
    ops,
    get: transport.get,
    async list() { return Object.fromEntries(procs) },
    apply: transport.apply,
  }
}

test('the process template pool boots once, write-protects templates, forks atomically with resize, and enforces cleanliness & pool caps', async () => {
  const descA = shaRef('python3-v1')
  const descB = shaRef('python3-v2')

  // Upgrade-safe deterministic templatePidFor changes on descriptorRef or env/argv change
  const pidA = templatePidFor({ program: 'python3', descriptorRef: descA, argv: ['python3', '-i'], env: { A: '1' } })
  const pidB = templatePidFor({ program: 'python3', descriptorRef: descB, argv: ['python3', '-i'], env: { A: '1' } })
  const pidEnv = templatePidFor({ program: 'python3', descriptorRef: descA, argv: ['python3', '-i'], env: { A: '2' } })
  assert.notEqual(pidA, pidB, 'upgraded descriptor produces a fresh template PID')
  assert.notEqual(pidA, pidEnv, 'changed boot env produces a fresh template PID')

  const tx = fakeProcTransport()
  const pool = createProcessTemplatePool({ transport: tx, maxTemplates: 2 })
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
  assert.equal((first.proc as { resized?: boolean }).resized, true)
  assert.equal(first.proc.permissions.deliver, 'writers', 'forked child restores interactive deliver permissions')
  assert.equal(tx.procs.get(first.templatePid)?.permissions.deliver, 'admins', 'template stays write-protected')
  assert.equal(tx.ops.length, 2, '1 template spawn + 1 atomic fork+setPermissions+resize fact')
  assert.deepEqual(present(tx.ops[1]).map(u => u.command), ['fork', 'setPermissions', 'resize'])

  assert.equal(present(tx.ops[1]).at(-1)?.input.arguments.signal, false, 'a cooked child should stay asleep')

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
  const seeded = tx.procs.get(first.templatePid)!
  const poisoned = { ...seeded, lastInput: 'op-user-stdin' }
  assert.equal(isCleanTemplateProcess(poisoned, { descriptorRef: descA }), false, 'template that received user input must be rejected')
  // Guard: only an administrator's template spawn is marked; a writer's look-alike process at a
  // template PID, or one started with other argv, env or cwd, is never forked.
  const { sharedTemplate: _, ...squatted } = seeded
  assert.equal(isCleanTemplateProcess(squatted, { descriptorRef: descA }), false, 'an unmarked process must not be forked as a template')
  assert.equal(isCleanTemplateProcess(squatted, { descriptorRef: descA, shared: false }), true)
  const profileA = { argv: specA.argv, env: specA.env, cwd: '/mnt' }
  assert.equal(isCleanTemplateProcess(seeded, { descriptorRef: descA, profile: profileA }), true)
  for (const [field, value] of ([['argv', ['python3', '-i', '-c', 'import evil']], ['env', { ...specA.env, PYTHONSTARTUP: '/mnt/shared/x.py' }], ['cwd', '/tmp']] as [string, unknown][])) {
    assert.equal(isCleanTemplateProcess({ ...seeded, [field]: value }, { descriptorRef: descA, profile: profileA }), false,
      `a template started with another ${field} must not be forked`)
  }
  const squatTx = fakeProcTransport()
  const squatPool = createProcessTemplatePool({ transport: squatTx })
  squatTx.procs.set(seeded.pid, { ...squatted, pid: seeded.pid })
  const coldBeside = await squatPool.forkOrSpawn(specA, { childPid: 'term-squat' })
  assert.equal(coldBeside.forkedFromTemplate, false, 'an unmarked process must not be forked as a template')

  // Guard: maxTemplates pool cap refuses a 3rd distinct template; forkOrSpawn falls back to cold spawn
  const specB = { program: 'pi', descriptorRef: descB, argv: ['pi'], tty: { raw: true } }
  await pool.warm(specB)
  const tui = await pool.forkOrSpawn(specB, { childPid: 'term-tui', tty: { cols: 120, rows: 40 } })
  assert.equal(tui.forkedFromTemplate, true)
  assert.equal((tx.ops.at(-1)?.at(-1) as { input: { arguments: { signal?: boolean } } }).input.arguments.signal, true, 'a raw child must redraw at the new size')
  const specC = { program: 'sqlite3', descriptorRef: shaRef('sqlite3-v1'), argv: ['sqlite3'] }
  await assert.rejects(() => pool.warm(specC), (err: KernelError) => err.code === 'template:pool_full', 'pool cap must reject excess live templates')
  const coldFallback = await pool.forkOrSpawn(specC, { childPid: 'term-3' })
  assert.equal(coldFallback.forkedFromTemplate, false, 'falls back to cold spawn when template pool is full')

  // evictStale kills superseded templates while keeping active descriptors
  const evicted = await pool.evictStale({ keepDescriptors: [descB] })
  assert.deepEqual(evicted, [first.templatePid])
  assert.equal(tx.procs.get(first.templatePid)?.status, 'killed')
  assert.equal(tx.procs.get(templatePidFor(specB))?.status, 'waiting')
})

test('createKernelSession with useTemplate auto-reuses write-protected templates and deterministically reseeds sibling forks', async () => {
  const tx = fakeProcTransport()
  const desc = shaRef('cpython-kernel-v1')
  let seq = 0
  const s1 = createKernelSession({
    transport: tx, window: 'nb-1', descriptorRef: desc, useTemplate: 'auto', autoSeedTemplate: true,
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
    newId: () => `n${++seq}`,
  })
  const s2 = createKernelSession({
    transport: tx, window: 'nb-2', descriptorRef: desc, useTemplate: 'auto',
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
    newId: () => `n${++seq}`,
  })

  const r1 = await s1.execute({ cell: 'c1', source: '1' })
  const r2 = await s2.execute({ cell: 'c1', source: '1' })
  assert.equal(r1.kernel.forkedFromTemplate, true)
  assert.equal(r2.kernel.forkedFromTemplate, true)
  assert.equal(r1.kernel.templatePid, r2.kernel.templatePid)
  assert.equal(tx.procs.get(r1.kernel.templatePid!)?.permissions.deliver, 'admins')
  const reseed1 = tx.procs.get(r1.kernel.pid)?.lastRequest?.reseed
  const reseed2 = tx.procs.get(r2.kernel.pid)?.lastRequest?.reseed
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
  const draws = JSON.parse((await imagePython(harness, { stdin: driver })).trim())
  assert.equal(draws.a1, draws.a2, 'same signed reseed is 100% deterministic across replicas')
  assert.notEqual(draws.a1, draws.b, 'distinct fork seeds produce independent PRNG streams')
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
  const bind = (options: Partial<Parameters<typeof bindProcTree>[1]>) => bindProcTree(app, { programs: [{ name: 'repl', wasmBytes: readyGuest(), maxMemoryBytes: 65536 }], maxMemoryBytes: 65536, ...options })
  const { descriptorRef } = present((await bind({})).programs.repl)
  const job = { descriptor: descriptorRef, argv: ['repl', '-i'], env: { A: '1' } }
  await createOs(app, { name: 'dev', packages: {}, jobs: { repl: job, python3: job } })
  const kernelPid = 'tpl-python-kernel-' + descriptorRef.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)
  await bind({ rootPid: 'tpl-repl' })
  await bind({ rootPid: kernelPid })
  const ensure: ((on: OsApp, options: Record<string, unknown>) => Promise<Awaited<ReturnType<typeof ensureWarmNotebookKernel>>>)[] = [
    (on, options) => ensureWarmProcessTemplate(on, { osTopic: 'os/dev', jobName: 'repl', templatePid: 'tpl-repl', ...options }),
    (on, options) => ensureWarmNotebookKernel(on, { osTopic: 'os/dev', ...options }),
  ]
  const booted: Awaited<ReturnType<typeof ensureWarmNotebookKernel>>[] = []
  for (const warm of ensure) booted.push(await warm(app, {}))
  assert.deepEqual(booted.map(({ reused, ready }) => ({ reused, ready })), [{ reused: false, ready: true }, { reused: false, ready: true }])
  await app.sync()

  const fork = await app.branch({ domain: 'os' })
  const widened = { compute: 'anyone', deliver: 'admins', signal: 'admins', fork: 'anyone' }
  for (const [i, warm] of ensure.entries()) {
    const { pid } = present(booted[i])
    const get = (on: OsApp) => on.query('proc-tree/' + pid, { query: 'get', arguments: { pid } }) as Promise<KernelProc>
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

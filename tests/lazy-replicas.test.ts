// SPDX-License-Identifier: MIT
// Lazy by default: a visitor pays only for what it looks at or touches. Peer A runs notebook cells
// on a kernel process, a Shared Terminal command and a terminal job. Peer B, a trusting replica
// with no window open, folds the log: it checks the signed facts and their claims, shows the
// operations, and runs nothing: no guest Wasm instance, and none of the processes' checkpoints,
// memory or program images. Opening the notebook renders the latest outputs from the folded
// process state alone. Only when B runs a cell does it fetch the program and the memory pages the
// run touches. Every replica, retained, restored or executing, ends in the same state.
import test from 'node:test'
import assert from 'node:assert/strict'
import binaryen from 'binaryen'
import { LogApplicationSession, LogService, admitPrincipal, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { osBuiltins } from '../packages/wasm-os/src/sql.ts'
import { bindOsTopic, runOnOs } from '../packages/wasm-os/src/os-browser.ts'
import { createOs, jobDescriptors } from '../packages/wasm-os/src/os.ts'
import { execOnOs, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.ts'
import { createKernelSession, kernelOutputs, procTreeKernelTransport } from '../packages/wasm-os/src/notebook-kernel.ts'
import { buildJobProgram } from '../scripts/build-job-programs.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'

const TTY = Object.freeze({ cols: 80, rows: 24 })
// The Desktop's derive policy (Tendriller `derive: 'submitters'`): take any signer's claim, attest
// what this device runs itself.
const DESKTOP = Object.freeze({ policy: { mode: ('trust' as const), trustedSigners: ('*' as const), threshold: 1 }, attest: 'all',
  claimAnySize: true }) // the stub computes little and writes a megabyte: running it again would be cheaper than sending that
const MARK = '\x1echronolog-kernel/1 '
const FILLER = { from: 4 * 65536, to: 20 * 65536 }

const hex = (bytes: Uint8Array) => [...bytes].map(b => '\\' + b.toString(16).padStart(2, '0')).join('')
const utf8 = (text: string) => new TextEncoder().encode(text)

/**
 * A kernel with chronolog_kernel's protocol and none of Python: it prints its ready frame, fills a
 * megabyte of memory no cell reads again, then answers each request line with an execute_reply
 * that carries the request's own fields (id, cell, source) and a running execution count.
 */
function stubKernelWasm() {
  const ready = utf8(MARK + JSON.stringify({ type: 'ready', implementation: 'stub', python: '0' }) + '\n')
  const reply = MARK + '{"type":"execute_reply","status":"ok","execution_count":0,' +
    '"outputs":[{"output_type":"stream","name":"stdout","text":"ran\\n"}],'
  const prefix = utf8(reply)
  // The count's one digit: the text is ASCII, so its string index is its byte offset.
  const digit = 2048 + reply.indexOf('"execution_count":0') + '"execution_count":'.length
  const wat = `(module
    (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
    (memory (export "memory") 24)
    (data (i32.const 1024) "${hex(ready)}")
    (data (i32.const 2048) "${hex(prefix)}")
    (func $write (param $ptr i32) (param $len i32)
      (i32.store (i32.const 0) (local.get $ptr))
      (i32.store (i32.const 4) (local.get $len))
      (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8))))
    (func (export "_start") (local $i i32) (local $n i32)
      (local.set $i (i32.const ${FILLER.from}))
      (block $filled (loop $fill
        (br_if $filled (i32.ge_u (local.get $i) (i32.const ${FILLER.to})))
        (i32.store (local.get $i) (i32.xor (local.get $i) (i32.const 0x5a5a5a5a)))
        (local.set $i (i32.add (local.get $i) (i32.const 4)))
        (br $fill)))
      (call $write (i32.const 1024) (i32.const ${ready.length}))
      (loop $next
        (i32.store (i32.const 16) (i32.const 8192))
        (i32.store (i32.const 20) (i32.const 16384))
        (drop (call $fd_read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 24)))
        (local.set $n (i32.load (i32.const 24)))
        (if (i32.le_u (local.get $n) (i32.const 1)) (then (call $proc_exit (i32.const 0))))
        (i32.store (i32.const 4096) (i32.add (i32.load (i32.const 4096)) (i32.const 1)))
        (i32.store8 (i32.const ${digit}) (i32.add (i32.const 48) (i32.rem_u (i32.load (i32.const 4096)) (i32.const 10))))
        (call $write (i32.const 2048) (i32.const ${prefix.length}))
        (call $write (i32.const 8193) (i32.sub (local.get $n) (i32.const 1)))
        (br $next)))
  )`
  const module = binaryen.parseText(wat)
  assert.ok(module.validate(), 'the stub kernel is valid Wasm')
  const bytes = module.emitBinary()
  module.dispose()
  return bytes
}

/** Every Wasm instance this process creates while `fn` runs, as the imports and exports it has. */
async function countInstances<T>(fn: () => Promise<T>) {
  const made: { imports: string[], start: boolean }[] = []
  const record = (module: unknown) => {
    try {
      const m = module as WebAssembly.Module
      made.push({ imports: [...new Set(WebAssembly.Module.imports(m).map(i => i.module))].sort(),
        start: WebAssembly.Module.exports(m).some(e => e.name === '_start') })
    } catch { made.push({ imports: [], start: false }) }
  }
  const { Instance, instantiate } = WebAssembly
  WebAssembly.Instance = new Proxy(Instance, { construct(target, args, newTarget) {
    record(args[0])
    return Reflect.construct(target, args, newTarget)
  } })
  WebAssembly.instantiate = ((async function (this: unknown, source: BufferSource | WebAssembly.Module, imports?: WebAssembly.Imports) {
    const result = await instantiate.call(this, source as WebAssembly.Module, imports)
    record((result as { module?: unknown }).module ?? source)
    return result
  } as unknown) as typeof WebAssembly.instantiate)
  try { return { value: await fn(), made } } finally {
    WebAssembly.Instance = Instance
    WebAssembly.instantiate = instantiate
  }
}
/** A guest program: one that starts at `_start` (a command, a job or a kernel), not a reducer sandbox. */
const guests = (made: { imports: string[], start: boolean }[]) => made.filter(m => m.start)

/** The content `ref` names and everything it links, as `cas` holds it. */
async function closure(cas: LogApplicationSession['cas'], refs: readonly (string | null | undefined)[]) {
  const seen = new Set<string>()
  const queue = refs.filter((r): r is string => Boolean(r)).map(ref => String(ref).replace(/^cas:sha256-/u, ''))
  while (queue.length) {
    const hash = queue.pop()
    if (!hash || seen.has(hash)) continue
    seen.add(hash)
    const node = await cas.get(hash, 'public')
    if (node) queue.push(...node.links)
  }
  return seen
}
const held = async (cas: LogApplicationSession['cas'], hashes: Set<string>) => {
  const out = new Set<string>()
  for (const hash of hashes) if (await cas.get(hash, 'public')) out.add(hash)
  return out
}

/** A log service that counts the content each replica asks it for. */
function countingHost(host: LogService) {
  const fetched = { nodes: new Set<string>(), bytes: 0 }
  const proxy = new Proxy(host, { get(target, key) {
    const value = Reflect.get(target, key, target)
    if (typeof value !== 'function') return value
    if (key !== 'getContent') return value.bind(target)
    return async (...args: unknown[]) => {
      const answer = await value.apply(target, args) as { nodes?: { hash: string, encoded?: Uint8Array }[] } | undefined
      for (const node of answer?.nodes ?? []) {
        fetched.nodes.add(node.hash)
        fetched.bytes += node.encoded?.byteLength ?? 0
      }
      return answer
    }
  } })
  return { host: proxy, fetched }
}

test('a replica with no window open folds notebook runs, a terminal command and a job without running or fetching them, and runs a cell only when it acts', { timeout: 110_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const bob = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev', 'procs'] }] })
  await admitPrincipal(host, genesis.logId, { admitter: alice, principalHex: bob.publicKeyHex, role: 'writer', accountId: 'bob' })
  const open = (identity: ReturnType<typeof createLogIdentity>, { via = host, store = new MemoryBytesStore(), derive = DESKTOP }: { via?: typeof host, store?: MemoryBytesStore, derive?: Parameters<typeof LogApplicationSession.open>[0]['derive'] } = {}) => LogApplicationSession.open({
    genesis, identity, host: via, store, syncIntervalMs: 0, builtins: osBuiltins(), derive })
  const sessions: LogApplicationSession[] = []
  t.after(() => Promise.all(sessions.map(s => s.close().catch(() => {}))))
  const opened = async (...args: Parameters<typeof open>) => { const s = await open(...args); sessions.push(s); await s.caughtUp(); return s }

  // Peer A: an OS whose terminal job and notebook kernel are the stub kernel.
  const aliceStore = new MemoryBytesStore()
  const a = await opened(alice, { store: aliceStore })
  assert.ok(a.session.authority)
  await bindOsTopic(a, 'vfs', { accountsTopic: 'os/dev' })
  const kernelRef = await putJobProgram(a.cas, await buildJobProgram(stubKernelWasm()))
  await createOs(a, { name: 'dev', packages: {}, jobs: { kern: kernelRef } })
  // A binding's config is JSON
  const osConfig = present(a.session.authority.latest().registers.bindings.get('os/dev')).config as import('../packages/wasm-os/src/shapes.ts').OsConfig
  await bindProcTree(a, { descriptors: jobDescriptors(osConfig) })
  await a.sync()

  // A runs a Shared Terminal command, starts a terminal job and types a line into it.
  const ran = await runOnOs(a, { name: 'dev', cmd: 'echo from-alice > /mnt/note.txt && echo ran', attest: true })
  assert.equal(ran.result?.exitCode, 0, ran.result?.stderr ?? ran.code)
  await execOnOs(a, { name: 'dev', argv: ['kern'], pid: 'job-1', tty: TTY, permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' } })
  const typed = await (await a.submit({ attest: true, updates: [{ topic: 'procs', command: 'deliver',
    input: { command: 'deliver', arguments: { pid: 'job-1', kind: 'stdin', data: '{"id":"j1","op":"execute","cell":"term","source":"x"}\r', step: true } } }] })).materialized()
  assert.equal(typed.outcome, 'accepted', typed.rejectionCode ?? undefined)

  // A runs three notebook cells on one kernel process.
  const kernelOf = (app: LogApplicationSession) => createKernelSession({ transport: procTreeKernelTransport(app, { simulate: s => app.simulate(s) }),
    window: 'win-nb', descriptorRef: kernelRef })
  let named: import('../packages/wasm-os/src/notebook-kernel.ts').KernelName | null = null
  for (const cell of ['load', 'regions', 'walk', 'walk']) {
    const result = await kernelOf(a).execute({ named, cell, source: `print(${cell})` })
    assert.ok(result.reply)
    assert.equal(result.reply.status, 'ok')
    named = result.kernel
  }
  assert.equal(present(named).count, 4)
  await a.sync()
  const job = await a.query('procs', { query: 'get', arguments: { pid: 'job-1' } })
  const kernel = await a.query('procs', { query: 'get', arguments: { pid: present(named).pid } })
  assert.equal(job.status, 'waiting')
  assert.equal(kernel.status, 'waiting')

  // What a background visitor must not fetch: the processes' checkpoints and memory, and the
  // programs (the kernel's and the shell's), as A holds them. The drive is everyone's to read.
  const driveState = await a.query('vfs', null)
  const shared = await closure(a.cas, JSON.stringify(driveState).match(/cas:sha256-[0-9a-f]{64}/gu) ?? [])
  const minus = (set: Set<string>) => new Set([...set].filter(h => !shared.has(h)))
  const linksOf = async (ref: string) => (await a.cas.get(ref.slice('cas:sha256-'.length), 'public'))?.links ?? []
  const heavy = {
    checkpoints: minus(await closure(a.cas, [job, kernel].flatMap(p => [p.checkpointRoot as string | null | undefined, ...((p.stepHistory ?? []) as { checkpointRoot?: string | null }[]).map(s => s.checkpointRoot)]))),
    memory: minus(await closure(a.cas, [job.ramRoot as string | null | undefined, kernel.ramRoot as string | null | undefined])),
    programs: minus(await closure(a.cas, [...await linksOf(kernelRef), ...await linksOf(present(present(osConfig.derive).descriptors[0]))])),
  }
  for (const [name, set] of Object.entries(heavy)) assert.ok(set.size > 0, `A holds the ${name} it ran`)

  // Peer B: the Desktop's replica, nothing open. It folds and shows the operations.
  const counted = countingHost(host)
  const bobStore = new MemoryBytesStore()
  const folded = await countInstances(async () => opened(bob, { via: counted.host, store: bobStore }))
  const b = folded.value
  assert.deepEqual(guests(folded.made), [], 'a background replica instantiates no guest program')
  for (const [name, set] of Object.entries(heavy)) {
    assert.deepEqual([...await held(b.cas, set)], [], `a background replica fetches none of the ${name}`)
  }
  const activity = (await b.query('os/dev', null)).results as { principal: string, command: { cmd?: string }, result: { exitCode: number | null, job?: { pid: string } } }[]
  assert.ok(activity.some(r => r.principal === 'alice' && r.command.cmd?.includes('from-alice') && r.result.exitCode === 0),
    'the visitor sees the command A ran and its result')
  assert.ok(activity.some(r => r.principal === 'alice' && r.result.job?.pid === 'job-1'), 'the visitor sees the job A started')
  assert.equal((await b.query('vfs', { query: 'readRange', arguments: { path: '/note.txt', encoding: 'utf8' } }))?.text, 'from-alice\n')
  const seenJob = await b.query('procs', { query: 'get', arguments: { pid: 'job-1' } })
  const seenKernel = await b.query('procs', { query: 'get', arguments: { pid: present(named).pid } })
  assert.equal(seenJob.stateRoot, job.stateRoot, 'the visitor folds the job to A\'s state')
  assert.equal(seenKernel.stateRoot, kernel.stateRoot, 'the visitor folds the kernel to A\'s state')
  console.log(`# background fold: ${counted.fetched.nodes.size} nodes, ${counted.fetched.bytes} bytes fetched; ` +
    `withheld ${heavy.checkpoints.size} checkpoint, ${heavy.memory.size} memory and ${heavy.programs.size} program nodes`)

  // B opens the notebook: the latest outputs come from the folded kernel state.
  const beforeOpen = counted.fetched.nodes.size
  const opening = await countInstances(async () => kernelOutputs(await b.query('procs', { query: 'get', arguments: { pid: present(named).pid } })))
  const view = opening.value as { runs: { cell: string, executionCount: number }[], cells: Record<string, { executionCount: number, outputs: unknown[] }> }
  assert.deepEqual(view.runs.map(r => [r.cell, r.executionCount]), [['load', 1], ['regions', 2], ['walk', 3], ['walk', 4]],
    'the notebook shows which cell ran, in order')
  assert.equal(present(view.cells.walk).executionCount, 4, 'the notebook shows each cell\'s latest run')
  assert.deepEqual(present(view.cells.walk).outputs, [{ output_type: 'stream', name: 'stdout', text: 'ran\n' }])
  assert.deepEqual(guests(opening.made), [], 'opening the notebook runs no kernel')
  assert.equal(counted.fetched.nodes.size, beforeOpen, 'opening the notebook fetches nothing')

  // The nearest refusal: a run against a kernel state that moved on is refused before B runs or
  // fetches anything.
  const stale = await countInstances(() => assert.rejects(kernelOf(b).execute({ named: ({ ...named, step: present(present(named).step) - 1 } as import('../packages/wasm-os/src/notebook-kernel.ts').KernelName), cell: 'walk', source: 'walk' }),
    (error: unknown) => (error as { code?: string })?.code === 'kernel:stale'))
  assert.deepEqual(guests(stale.made), [], 'a stale run executes nothing')
  assert.equal(counted.fetched.nodes.size, beforeOpen, 'a stale run fetches nothing')

  // B runs a cell: only now does it fetch the kernel program and the memory pages the run touches.
  // Close A first so its process-wide warm continuation instances are cleared (B is a separate device).
  await a.close()
  const acted = await countInstances(() => kernelOf(b).execute({ named, cell: 'next', source: 'next' }))
  assert.equal(present(acted.value.reply).executionCount, 5, 'B continues the kernel A left')
  assert.ok(guests(acted.made).length > 0, 'running a cell instantiates the kernel')
  const programs = await held(b.cas, heavy.programs)
  const pages = await held(b.cas, heavy.memory)
  assert.ok(programs.size > 0, 'running a cell fetches the kernel program')
  assert.ok(pages.size > 0, 'running a cell reads the kernel memory')
  // Not yet page by page: the session fetches a missing checkpoint with everything it links
  // (docs/notes/lazy-replicas-audit.md, U2), so the cell brings the whole memory image.
  console.log(`# acting: ${pages.size} of ${heavy.memory.size} memory nodes, ${programs.size} of ${heavy.programs.size} program nodes fetched`)

  // Every replica ends in one state: the author, the visitor, a replica that executes everything,
  // and the visitor restored from its own store.
  const a2 = await opened(alice, { store: aliceStore })
  const final = await a2.query('procs', { query: 'get', arguments: { pid: present(named).pid } })
  assert.equal((await b.query('procs', { query: 'get', arguments: { pid: present(named).pid } })).stateRoot, final.stateRoot)
  const executing = await opened(createLogIdentity(), { derive: { policy: { mode: 'execute' } } })
  const replayed = await executing.query('procs', { query: 'get', arguments: { pid: present(named).pid } })
  assert.equal(replayed.stateRoot, final.stateRoot, 'an executing replica agrees with the claims it never took')
  assert.equal(replayed.stdout, final.stdout)
  assert.equal((await executing.query('procs', { query: 'get', arguments: { pid: 'job-1' } })).stateRoot, job.stateRoot)
  await b.close()
  const reopened = await opened(bob, { store: bobStore })
  assert.equal((await reopened.query('procs', { query: 'get', arguments: { pid: present(named).pid } })).stateRoot, final.stateRoot,
    'the visitor reopened from its own store agrees')
  assert.deepEqual(kernelOutputs(await reopened.query('procs', { query: 'get', arguments: { pid: present(named).pid } })).runs.map(r => r.cell),
    ['load', 'regions', 'walk', 'walk', 'next'])
})

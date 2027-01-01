// SPDX-License-Identifier: MIT
// The work of a run request and the process that runs a stranger's. The same work has to come to the same 40 bytes wherever it
// is run, and a program, or even somebody who got out of V8, must not get at this device.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { saidOf, unitsOf, type RunWork } from '@chronolog/derivations/runs'
import { casRef, ContentAddressedStore, MemoryBytesStore, parseCasRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { resultOfRun, RUN_BUNDLE_FORMAT, type RunBundle, type RunCheck, type RunRecord } from '../packages/wasm-os/src/run-record.ts'
import { runSandbox } from '../packages/wasm-os/src/run-sandbox.ts'
import { publicContent, runWork, workOf, type RunFailure, type RunOutcome } from '../packages/wasm-os/src/run-work.ts'
import { checkRunProof, proveProcess } from '../packages/wasm-os/src/zk.ts'
import { assemble, SHOUT } from './zk-fixture.ts'
import { present } from './present.ts'
import { tempDir } from './temp-dir.ts'

const wasi = (body: string, imports = '') => assemble(`(module
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  ${imports}
  (memory (export "memory") 1)
  (data (i32.const 64) "etc/shadow")
  (func (export "_start") ${body}))`)
const FAILS = wasi('(call $exit (i32.const 3))')
const TRAPS = wasi('(unreachable)')
const SPINS = wasi('(loop $on (br $on))')
/** Ends with 0 where it got 4 MiB, and with 1 where it was told that there are none. */
const GROWS = wasi('(call $exit (i32.eq (memory.grow (i32.const 64)) (i32.const -1)))')
/** Opens /etc/shadow under each folder it could have been given. It ends with how many files it got. */
const SNOOPS = wasi(`(local $fd i32) (local $got i32)
  (local.set $fd (i32.const 3))
  (loop $next
    (if (i32.eqz (call $open (local.get $fd) (i32.const 0) (i32.const 64) (i32.const 10) (i32.const 0) (i64.const 2) (i64.const 0) (i32.const 0) (i32.const 32)))
      (then (local.set $got (i32.add (local.get $got) (i32.const 1)))))
    (local.set $fd (i32.add (local.get $fd) (i32.const 1)))
    (br_if $next (i32.lt_u (local.get $fd) (i32.const 16))))
  (call $exit (local.get $got))`,
  '(import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))')

const MAX_FUEL = 1_000_000, MEMORY = 1024 * 1024, TIME = 1_765_584_000_000
const limits = { maxFuel: MAX_FUEL, maxMemoryBytes: MEMORY, timeMs: TIME, intentId: '5f'.repeat(32) }
const work = async (program: Uint8Array, input = '', more = {}) => (await workOf(program, ['program'], Buffer.from(input), { ...limits, ...more })).work
const outcome = (ran: RunOutcome | RunFailure): RunOutcome => { assert.ok(!('failed' in ran), JSON.stringify(ran)); return ran }
const said = (ran: Pick<RunOutcome, 'output' | 'outputRoot'>) => Buffer.from(saidOf(new Uint8Array(32), resultOfRun(ran), unitsOf(ran.output, MAX_FUEL))).toString('hex')

let sandbox: Awaited<ReturnType<typeof runSandbox>>
test.before(async () => { sandbox = await runSandbox() })

test('a program comes to the same 40 bytes here, in the sandbox, in a worker and by a proof', async t => {
  t.diagnostic(`isolation: ${sandbox.isolation}`)
  const asked = await workOf(SHOUT, ['shout'], Buffer.from('alpha\n'), limits)
  const here = outcome(await runWork(asked.work, { maxFuel: MAX_FUEL }))
  assert.equal((here.output as { stdout: string }).stdout, 'ALPHA\n')
  assert.deepEqual(outcome(await sandbox.run(asked.work, { maxFuel: MAX_FUEL })), here)

  const bundle: RunBundle = { format: RUN_BUNDLE_FORMAT, runId: asked.runId, record: asked.work.record as unknown as RunRecord, outputRoot: here.outputRoot, nodes: asked.work.nodes }
  const checked = await new Promise<RunCheck>((resolve, reject) => {
    const worker = new Worker(new URL('./run-record-worker.ts', import.meta.url), { workerData: bundle })
    worker.once('message', resolve)
    worker.once('error', reject)
  })
  assert.ok('output' in checked)
  assert.equal(said(checked), said(here))

  const proved = await checkRunProof(bundle, (await proveProcess({ run: bundle })).bundle)
  assert.ok('output' in proved)
  assert.equal(said(proved), said(here))
})

test('how a program ends by itself is an outcome, and the sandbox gives the same one', async () => {
  const exits = async (program: Uint8Array, more = {}) => {
    const asked = await work(program, '', more), here = outcome(await runWork(asked, { maxFuel: MAX_FUEL }))
    assert.equal(said(outcome(await sandbox.run(asked, { maxFuel: MAX_FUEL }))), said(here))
    const { exitCode, rejected } = here.output as { exitCode?: number, rejected?: string }
    return { end: exitCode ?? rejected, units: unitsOf(here.output, MAX_FUEL) }
  }
  assert.equal((await exits(FAILS)).end, 3)
  assert.equal((await exits(TRAPS)).end, 'wasi:trapped')
  assert.deepEqual(await exits(SPINS), { end: 'wasi:fuel_exhausted', units: MAX_FUEL }, 'fuel that ran out counts whole')
  assert.match(String((await exits(new Uint8Array([1, 2, 3]))).end), /^wasi:module_rejected/u)
  assert.equal((await exits(GROWS)).end, 1, 'more than its descriptor allows is refused to the program')
  assert.equal((await exits(GROWS, { maxMemoryBytes: 16 * 1024 * 1024 })).end, 0)
  assert.equal((await exits(SNOOPS)).end, 0, 'it found no file')
})

test('a work that asks for too much, or lacks content, is no outcome', async () => {
  const asked = await work(SHOUT, 'alpha\n')
  const failed = async (of: RunWork, more = {}) => {
    const here = await runWork(of, { maxFuel: MAX_FUEL, maxMemoryBytes: 1024 ** 3, ...more }), there = await sandbox.run(of, { maxFuel: MAX_FUEL, ...more })
    assert.ok('failed' in here && 'failed' in there)
    assert.equal(there.failed, here.failed)
    return here.failed
  }
  assert.equal(await failed(asked, { maxFuel: MAX_FUEL - 1 }), 'too_much')
  assert.equal(await failed(await work(SHOUT, '', { maxMemoryBytes: 2 * 1024 ** 3 })), 'too_much')
  for (const node of asked.nodes) assert.equal(await failed({ ...asked, nodes: asked.nodes.filter(other => other !== node) }), 'incomplete', node.hash)
  const [first, ...rest] = asked.nodes
  assert.equal(await failed({ ...asked, nodes: [{ ...present(first), base64: btoa('else') }, ...rest] }), 'unreadable')
  assert.equal(await failed({ ...asked, record: { ...asked.record, answers: [1] } }), 'unreadable')
})

test('what the other side has is left out of a work and brought in by it, and private content never is', async () => {
  const image = new ContentAddressedStore({ store: new MemoryBytesStore() }), ref = casRef((await putBlobDag(image, SHOUT, 'public')).hash)
  const known = publicContent(image)
  const small = await workOf({ ref, content: known, known }, ['shout'], Buffer.from('alpha\n'), limits)
  assert.ok(!small.work.nodes.some(({ hash }) => hash === parseCasRef(ref)))
  const whole = outcome(await runWork(await work(SHOUT, 'alpha\n'), { maxFuel: MAX_FUEL }))
  for (const ran of [await runWork(small.work, { maxFuel: MAX_FUEL, known }), await sandbox.run(small.work, { maxFuel: MAX_FUEL, known })]) {
    assert.equal((outcome(ran).output as { stdout: string }).stdout, (whole.output as { stdout: string }).stdout)
  }
  assert.deepEqual(await sandbox.run(small.work, { maxFuel: MAX_FUEL }), { failed: 'incomplete', detail: parseCasRef(ref) })
  // A device's own store has private content too. Who knows its hash can name it, and gets nothing
  const own = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const secret = await own.put(new TextEncoder().encode('private'), [], 'private')
  assert.equal(await publicContent(own)(secret), null)
  // A store that can't be read is a fault of this device, and no word about the work
  const broken = () => Promise.reject(new Error('disk'))
  await assert.rejects(runWork(small.work, { maxFuel: MAX_FUEL, known: broken }), /RUN_CONTENT_UNREACHABLE/u)
  await assert.rejects(sandbox.run(small.work, { maxFuel: MAX_FUEL, known: broken }), { code: 'RUN_SANDBOX_FAILED' })
})

test('a run that takes too long is stopped, and so is one that nobody waits for any more', async () => {
  const asked = await work(SPINS, '', { maxFuel: 1e15 })
  assert.deepEqual(await sandbox.run(asked, { maxFuel: 1e15, timeoutMs: 1500 }), { failed: 'too_much', detail: 'time' })
  const stop = new AbortController(), running = sandbox.run(asked, { maxFuel: 1e15, signal: stop.signal })
  setTimeout(() => { stop.abort(new Error('enough')) }, 300)
  await assert.rejects(running, /enough/u)
})

/** In the place of the child: what a program could do that got out of V8 into Node. It says what it could. */
const ESCAPED = `
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { connect } from 'node:net'
import { Worker } from 'node:worker_threads'
const { secret, port } = JSON.parse(readFileSync(process.argv[1] + '.json', 'utf8'))
const could = []
const attempt = async (name, doing) => { try { await doing(); could.push(name) } catch { /* as it should be */ } }
await attempt('read', () => readFileSync(secret))
await attempt('list', () => readdirSync(process.env.HOME ?? '/home'))
await attempt('parent', () => readFileSync('/proc/' + process.ppid + '/environ'))
await attempt('environment', () => { if (!('RUN_SANDBOX_SECRET' in process.env)) throw new Error() })
await attempt('write', () => writeFileSync(secret + '.new', 'x'))
await attempt('write tmp', () => writeFileSync('/tmp/run-sandbox-escape', 'x'))
await attempt('start', () => { const { error, status } = spawnSync(process.execPath, ['-e', '0']); if (error || status !== 0) throw new Error() })
await attempt('thread', () => new Worker('0', { eval: true }))
await attempt('eval', () => new Function('return 1')())
await attempt('network', () => new Promise((resolve, reject) => { connect(port, '127.0.0.1').once('connect', resolve).once('error', reject) }))
const text = Buffer.from(JSON.stringify({ fault: JSON.stringify(could) })), length = Buffer.alloc(4)
length.writeUInt32BE(text.length)
process.stdout.write(Buffer.concat([length, text]))
`

test('whoever gets out of V8 finds no file, no environment and no process, and no network where bubblewrap works', async t => {
  const dir = tempDir(t, 'run-sandbox-'), secret = join(dir, 'secret'), child = join(dir, 'escaped.mjs')
  const server = createServer().listen(0, '127.0.0.1')
  t.after(() => server.close())
  await new Promise(resolve => server.once('listening', resolve))
  writeFileSync(secret, 'x')
  writeFileSync(child, ESCAPED)
  writeFileSync(child + '.json', JSON.stringify({ secret, port: (server.address() as AddressInfo).port }))
  process.env.RUN_SANDBOX_SECRET = 'x'
  t.after(() => { delete process.env.RUN_SANDBOX_SECRET })
  const asked = await work(FAILS)
  const could = async (isolation: 'process' | 'bubblewrap') => {
    // The list of what it is to try lies beside it, and may be read as it may
    const escaped = await runSandbox({ isolation, child, reads: [child + '.json'] })
    const error = await escaped.run(asked, { maxFuel: MAX_FUEL }).then(() => assert.fail('it answered'), (e: Error) => e)
    return JSON.parse(present(/\[.*\]/u.exec(error.message), error.message)[0]) as string[]
  }
  // Node 24 has no permission for the network. Should it ever be closed, this may become []
  assert.deepEqual(await could('process'), ['network'])
  if (sandbox.isolation === 'bubblewrap') assert.deepEqual(await could('bubblewrap'), [])
  else await assert.rejects(runSandbox({ isolation: 'bubblewrap' }), { code: 'RUN_SANDBOX_UNAVAILABLE' })
})

test('a child that lies about its form, says nothing or takes too much memory gives no outcome', async t => {
  const dir = tempDir(t, 'run-sandbox-'), asked = await work(FAILS)
  const answers = async (name: string, script: string) => {
    const child = join(dir, name + '.mjs')
    writeFileSync(child, `const say = value => { const text = Buffer.from(JSON.stringify(value)), length = Buffer.alloc(4); length.writeUInt32BE(text.length); process.stdout.write(Buffer.concat([length, text])) }\n${script}`)
    return (await runSandbox({ child, memoryBytes: 64 * 1024 * 1024 })).run(asked, { maxFuel: MAX_FUEL, timeoutMs: 30_000 })
  }
  const refused = { code: 'RUN_SANDBOX_FAILED' }
  await assert.rejects(answers('root', `say({ done: { output: 1, outputRoot: 'cas:sha256-${'0'.repeat(64)}', nodes: [] } })`), refused)
  await assert.rejects(answers('code', `say({ done: { failed: 'busy', detail: '' } })`), refused)
  await assert.rejects(answers('need', `say({ need: '${'0'.repeat(64)}' })`), refused)
  await assert.rejects(answers('long', `process.stdout.write(Buffer.from([255, 255, 255, 255]))`), refused)
  await assert.rejects(answers('silent', ''), refused)
  // 64 MiB for the program and 512 MiB for the engine
  const full = await answers('memory', `const held = []; setInterval(() => { held.push(Buffer.alloc(64 * 1024 * 1024, 1)) }, 50)`)
  assert.ok('failed' in full && full.failed === 'too_much')
})

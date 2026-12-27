// SPDX-License-Identifier: MIT
// Run records: what a command in an OS depended on, taken from the log by any of its devices, and run
// again by somebody who has only the bundle. A changed outcome is refuted, and whatever is missing
// from a bundle leaves the check undecided. It is never taken for a refutation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import {
  casRef, ContentAddressedStore, MemoryBytesStore, putBlobDag, putWasiProcV3Descriptor, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import { claimOsAccount, createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { checkRun, exportRun, readRunBundle, recordsOf, rerun, runIdOf, type RunBundle, type RunCheck, type RunRecord } from '../packages/wasm-os/src/run-record.ts'
import { checkRunProof } from '../packages/wasm-os/src/zk.ts'
import { quickSettlement, type DeriveOptions } from './helpers.ts'
import { present } from './present.ts'
import { tempDir } from './temp-dir.ts'

/** One OS for all tests here: each gives its own commands. */
async function openRoom() {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }] })
  const opened: LogApplicationSession[] = []
  const open = async (identity = creator, derive: DeriveOptions = { policy: { mode: 'execute' }, attest: 'all' }, store = new MemoryBytesStore()) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store, syncIntervalMs: 0, prefetch: false, derive })
    opened.push(app)
    await app.sync()
    return app
  }
  const ada = await open()
  await createOs(ada, { name: 'dev' })
  await claimOsAccount(ada, { name: 'dev', accountName: 'ada' })
  let runs = 0
  // A command that writes to the drive: one that changes nothing leaves no run in the log
  const run = async (cmd: string) => {
    const operationId = `run-${++runs}`
    const done = await runOnOs(ada, { name: 'dev', cmd, operationId })
    assert.equal(done.result?.exitCode, 0, done.code ?? done.result?.stderr)
    const row = await ada.query<import('../packages/wasm-os/src/shapes.ts').KeptRun>('os/dev', { query: 'result', operationId })
    return { operationId, stdout: done.result.stdout, of: { factId: present(row.factId), intentId: row.opId } }
  }
  return { ada, run, open, close: () => Promise.all(opened.map(app => app.close())) }
}

let room: ReturnType<typeof openRoom>
test.before(async () => { room = openRoom(); await room })
test.after(async () => { await (await room).close() })

/** Checks a bundle as another program would: with nothing that ran here before. */
const inNewThread = (bundle: RunBundle) => new Promise<RunCheck>((resolve, reject) => {
  const worker = new Worker(new URL('./run-record-worker.ts', import.meta.url), { workerData: bundle })
  worker.once('message', resolve)
  worker.once('error', reject)
})

const outputOf = (output: unknown) => output as { exitCode?: number, stdout?: string, commands?: unknown[] }

test('somebody with only the bundle comes to what the log recorded, and to nothing else', async () => {
  const { ada, run } = await room
  await run('mkdir -p /mnt/shared && seq 3000 -1 1 > /mnt/shared/in.txt && seq 4000 -1 1 > /mnt/shared/other.txt')
  const sorted = await run('sort -n /mnt/shared/in.txt | tee /mnt/shared/out.txt | head -n 2')
  assert.equal(sorted.stdout, '1\n2\n')
  // Later writes change nothing about the run
  await run('echo z > /mnt/shared/in.txt')

  const [recorded, ...rest] = await recordsOf(ada, sorted.of)
  assert.equal(rest.length, 0)
  const bundle = JSON.parse(JSON.stringify(await exportRun(present(recorded), ada.cas))) as RunBundle
  assert.equal(bundle.runId, runIdOf(bundle.record))
  assert.equal(bundle.outputRoot, present(recorded).outputRoot)
  assert.ok(!bundle.nodes.some(n => atob(n.base64).includes('4000\n3999\n')), 'a file beside it that the run never opened stays out')

  const checked = await checkRun(bundle)
  assert.equal(checked.verdict, 'confirmed', JSON.stringify(checked).slice(0, 300))
  assert.ok('output' in checked)
  assert.equal(outputOf(checked.output).stdout, '1\n2\n')
  assert.ok(outputOf(checked.output).commands?.length, 'what it wrote to the drive is part of the outcome')

  // Another outcome claimed for the same run
  const [first] = await recordsOf(ada, (await run('echo else > /mnt/shared/else.txt')).of)
  const claimed = present(first).outputRoot
  const refuted = await checkRun({ ...bundle, outputRoot: claimed })
  assert.deepEqual([refuted.verdict, refuted.claimed, 'outputRoot' in refuted && refuted.outputRoot], ['refuted', claimed, bundle.outputRoot])

  // Another record under the same id, content that isn't what it is named, and a store without the content
  const inputs = { ...(bundle.record.inputs as object), args: ['sh', '-c', 'echo else'] }
  await assert.rejects(checkRun({ ...bundle, record: { ...bundle.record, inputs } }), { code: 'RUN_BUNDLE_INVALID' })
  const node = present(bundle.nodes[0])
  await assert.rejects(checkRun({ ...bundle, nodes: [{ ...node, base64: btoa('else') }, ...bundle.nodes.slice(1)] }), { code: 'RUN_BUNDLE_INVALID' })
  // A file it reads, and a part of its program: a thread that has compiled nothing yet needs both
  const parts = [present(bundle.nodes.find(n => atob(n.base64).includes('2999\n2998\n'))), present(bundle.nodes.find(n => n.base64.length > 80_000))]
  for (const part of parts) {
    const less = await inNewThread({ ...bundle, nodes: bundle.nodes.filter(n => n !== part) })
    assert.deepEqual([less.verdict, 'missing' in less && less.missing], ['incomplete', part.hash])
  }
  await assert.rejects(checkRun(bundle, { maxFuel: 1 }), { code: 'RUN_RECORD_TOO_LARGE' })
})

test('what the log answered to a program is in the record, and an answer that is missing leaves the check undecided', async () => {
  const { ada, run } = await room
  await run('mkdir -p /mnt/shared && echo one > /mnt/shared/a.txt')
  const asked = await run(`chronolog query vfs '{"query":"stat","arguments":{"path":"/shared/a.txt"}}' | tee /mnt/shared/stat.json`)
  // The answer today is another one
  await run('echo two, and longer > /mnt/shared/a.txt')

  const recorded = present((await recordsOf(ada, asked.of))[0])
  assert.deepEqual(recorded.record.answers.map(a => a.topic), ['vfs'])
  const bundle = await exportRun(recorded, ada.cas)
  const checked = await checkRun(bundle)
  assert.equal(checked.verdict, 'confirmed')
  assert.ok('output' in checked)
  assert.equal(outputOf(checked.output).stdout, asked.stdout)

  const without = (answers: RunRecord['answers']) => {
    const record = { ...bundle.record, answers }
    return { ...bundle, record, runId: runIdOf(record) }
  }
  assert.deepEqual(await checkRun(without([])), { verdict: 'incomplete', runId: runIdOf({ ...bundle.record, answers: [] }), claimed: bundle.outputRoot, missing: 'vfs' })
  // One more than the run asked for would give the same run a second id
  const more = [...bundle.record.answers, { topic: 'zz', query: null, value: 1 }]
  await assert.rejects(checkRun(without(more)), { code: 'RUN_RECORD_INVALID' })
  assert.throws(() => readRunBundle(without([...more].reverse())), { code: 'RUN_RECORD_INVALID' })
  // Another answer: another run, which comes to something else
  const other = await checkRun(without([{ topic: 'vfs', query: present(bundle.record.answers[0]).query, value: null }]))
  assert.equal(other.verdict, 'refuted')
})

test('a device that believed the answer gives the same record, also after it reopened, and an image both have stays out of the bundle', async () => {
  const { ada, run, open } = await room
  const { of } = await run('mkdir -p /mnt/shared && echo hello > /mnt/shared/a.txt && cat /mnt/shared/a.txt')
  const mine = present((await recordsOf(ada, of))[0])
  await ada.sync()
  const store = new MemoryBytesStore()
  const trusting: DeriveOptions = { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 } }
  const reader = await open(createLogIdentity(), trusting, store)
  assert.deepEqual(await recordsOf(reader, of), [mine])
  await reader.close()
  const reopened = await open(createLogIdentity(), trusting, store)
  assert.deepEqual(await recordsOf(reopened, of), [mine])

  // Also from a process that has long compiled the program, a bundle has all that a new one needs
  const whole = await exportRun(mine, ada.cas)
  assert.equal((await inNewThread(whole)).verdict, 'confirmed')
  const known = new ContentAddressedStore({ store: new MemoryBytesStore() })
  for (const { links, base64 } of whole.nodes) await known.put(Uint8Array.from(atob(base64), c => c.charCodeAt(0)), [...links], 'public')
  const small = await exportRun(mine, ada.cas, { known })
  assert.deepEqual(small.nodes, [])
  assert.equal((await checkRun(small, { known })).verdict, 'confirmed')
  assert.equal((await checkRun(small)).verdict, 'incomplete')
})

test('the command line tool writes a run to a file and checks it', async t => {
  const { ada, run } = await room
  const { operationId } = await run('echo hi > /mnt/shared/hi.txt')
  const out = join(tempDir(t, 'run-record-'), 'run.json')
  const openSession = () => ({ app: ada })
  const wrote = await runCli(['run', 'export', operationId, '--out', out], { openSession }) as { runId: string, outputRoot: string }
  const checked = await runCli(['run', 'check', out]) as { verdict: string, runId: string, args: string[], exitCode: number }
  assert.deepEqual([checked.verdict, checked.runId, checked.args, checked.exitCode],
    ['confirmed', wrote.runId, ['sh', '-c', 'echo hi > /mnt/shared/hi.txt'], 0])
  await assert.rejects(runCli(['run', 'export', 'never-ran', '--out', out], { openSession }), /RUN_UNKNOWN:never-ran/u)
})

test('a record of an entry the device does not know is refused', async () => {
  const { ada } = await room
  await assert.rejects(recordsOf(ada, { factId: '0'.repeat(64) }))
})

test('a proof confirms the record of the run it proves, without running it, and no other', async t => {
  const fixture = (name: string) => fileURLToPath(new URL(`fixtures/zk/${name}`, import.meta.url))
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const program = casRef((await putBlobDag(cas, new Uint8Array(readFileSync(fixture('notes.wasm'))), 'public')).hash)
  const fn = await putWasiProcV3Descriptor(cas, { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel: 1_000_000, maxMemoryBytes: 1024 * 1024 })
  // The drive that the proved run read: Chronolog's case `notes`, two files in a directory
  const { treeRoot, nodes } = JSON.parse(readFileSync(fixture('notes.drive.json'), 'utf8')) as { treeRoot: string, nodes: RunBundle['nodes'] }
  for (const { hash, links, base64 } of nodes) assert.equal(await cas.put(new Uint8Array(Buffer.from(base64, 'base64')), [...links], 'public'), hash)
  const context = { drive: { format: 'chronolog-vfs/v2', treeRoot } }
  const recordOf = (from: string): RunRecord => ({ format: 'chronolog-run-record/v1', fn, context, answers: [],
    inputs: { args: ['notes', from, '/mnt/notes/upper.txt'], cwd: '/mnt', timeMs: 1_765_584_000_000, intentId: '5f'.repeat(32) } })
  const bundled = async (record: RunRecord) => exportRun({ runId: runIdOf(record), record, outputRoot: (await rerun(record, cas)).outputRoot }, cas)
  const proof = JSON.parse(readFileSync(fixture('notes.reference.bundle.json'), 'utf8'))

  const run = await bundled(recordOf('/mnt/notes/a.txt'))
  const byProof = await checkRunProof(run, proof)
  assert.equal(byProof.verdict, 'confirmed')
  assert.deepEqual(byProof, await checkRun(run), 'the proof says what running it says')

  const other = await bundled(recordOf('/mnt/notes/b.txt'))
  assert.equal((await checkRunProof({ ...run, outputRoot: other.outputRoot }, proof)).verdict, 'refuted')
  await assert.rejects(checkRunProof(other, proof), /WASI_PROCESS_/u, 'a proof of another run says nothing about this one')

  const file = join(tempDir(t, 'run-proof-'), 'run.json')
  writeFileSync(file, JSON.stringify(run))
  assert.equal((await runCli(['zk', 'verify', fixture('notes.reference.bundle.json'), '--run', file]) as { verdict: string }).verdict, 'confirmed')
  // What a prover would be given for this record is what was proved
  assert.deepEqual(await runCli(['zk', 'check', '--run', file]), await runCli(['zk', 'verify', fixture('notes.reference.bundle.json')]))
})

test('a command of an OS can be proved from its record', async t => {
  const { ada, run } = await room
  const done = await run('printf "b\\na\\n" | sort > /mnt/shared/sorted.txt')
  const recorded = present((await recordsOf(ada, done.of))[0])
  const file = join(tempDir(t, 'run-proof-'), 'run.json')
  writeFileSync(file, JSON.stringify(await exportRun(recorded, ada.cas)))
  const shown = await runCli(['zk', 'check', '--run', file]) as { args: string[], output: { exitCode: number, writes: object }, reads: { entries: object } }
  assert.deepEqual([shown.args.slice(0, 2), shown.output.exitCode], [['sh', '-c'], 0])
  assert.ok(JSON.stringify(shown.output).includes('/shared/sorted.txt'), 'and what it wrote to the drive')
})

// SPDX-License-Identifier: MIT
// A page that stands still at a command one of its devices cannot finish: every write that waits
// behind it is answered, the words say which command it is, and a member who may moderate takes that
// one command back. The failure is injected (this device's proof verifier does not load), so the
// tests hold whatever a run can or cannot record by itself.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import binaryen from 'binaryen'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { connectLogApplication, serveLogApplication } from '@chronolog/peer-session/log-service'
import { ContentAddressedStore, MemoryBytesStore, putBlobDag, RECEIPT_VERIFIER_METERED_SHA256 } from '@chronolog/peer-session/kernel'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import { explainFailure } from '../packages/wasm-os/src/friendly-errors.ts'
import { createOs, execOnOs, openSandbox, readRunOutput, runOnOs, stoppedCommands, takeBackCommand, whenFolded } from '../packages/wasm-os/src/os.ts'
import { putWasiToolPackage } from '../packages/wasm-os/src/wasi-package.ts'
import { promptly, quickSettlement } from './helpers.ts'
import { present } from './present.ts'

import type { LogOperation, OsApp, RunResult } from '../packages/wasm-os/src/shapes.ts'
import type { TestContext } from 'node:test'
export type StoppedError = import('../packages/wasm-os/src/stopped.ts').StoppedError

const STOPS = 'check > /mnt/checked'

// The verifier of proofs compiles on no device until `repair`; then it stays loaded in this process
const compile = WebAssembly.compile
WebAssembly.compile = (async (...args: Parameters<typeof WebAssembly.compile>) => {
  if (createHash('sha256').update(args[0] as Uint8Array).digest('hex') === RECEIPT_VERIFIER_METERED_SHA256) throw new Error('INJECTED_FAILURE')
  return Reflect.apply(compile, WebAssembly, args)
}) as typeof WebAssembly.compile
const repair = () => { WebAssembly.compile = compile }

/** A page with a program `check` that asks for the proof verifier, which loads on no device until `repair`. */
async function openPage(t: TestContext) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const owner = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: owner, creatorAccountId: 'owner',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }] })
  const open = async (identity = owner, store = new MemoryBytesStore()) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store, syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' } } })
    t.after(() => app.close())
    await app.caughtUp()
    return app
  }
  const member = async () => {
    const identity = createLogIdentity()
    await admitPrincipal(host, genesis.logId, { admitter: owner, principalHex: identity.publicKeyHex, role: 'writer' })
    return open(identity)
  }
  const app = await open()
  await app.setDisplayName('Ann')
  const module = binaryen.parseText(`(module
    (import "chronolog_proc" "zk_verify" (func $verify (param i32 i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start") (drop (call $verify (i32.const 0) (i32.const 8) (i32.const 0) (i32.const 8) (i32.const 64)))))`)
  const bytes = module.emitBinary()
  module.dispose()
  const { ref } = await putWasiToolPackage(app.cas, { name: 'check', wasmBytes: bytes })
  await createOs(app, { name: 'dev', packages: { check: ref } })
  await run(app, 'echo ready') // takes the owner's account
  return { app, open, member }
}

const run = (app: LogApplicationSession, cmd: string, options: Partial<Parameters<typeof runOnOs>[1]> = {}) => promptly(runOnOs(app, { name: 'dev', cmd, ephemeral: 'never', ...options }), `"${cmd}" is answered`, 30_000)

/** The error a promise fails with. */
const failureOf = (promise: Promise<unknown>): Promise<StoppedError> => promise.then(() => assert.fail('it did not fail'), error => error)

const files = async (app: LogApplicationSession) => (await app.query('vfs', { query: 'readdir', arguments: { path: '/' } }) as { path: string }[]).map(entry => entry.path).sort()

test('a page stopped at a command answers what follows, and taking that command back frees both devices', async t => {
  const { app, open, member } = await openPage(t)
  const own = await failureOf(run(app, STOPS))
  assert.equal(own.code, 'FOLD_STOPPED')
  const [atRaw, ...rest] = stoppedCommands(app)
  const at = present(atRaw)
  assert.deepEqual(rest, [])
  assert.equal(at.what, STOPS)
  assert.deepEqual([at.author?.name, at.author?.you], ['Ann', true])
  assert.ok(Math.abs(Date.now() - present(at.atMs)) < 120_000)
  assert.match(at.title, /check > \/mnt\/checked.*you sent on \d{4}-/u)
  assert.deepEqual([at.takeBack.allowed, at.takeBack.by.map(person => person.name)], [true, ['Ann']])
  // The error reads as the page does, wherever it is shown
  assert.equal(present(explainFailure(own)).title, at.title)

  // The next command is refused rather than sent, and says so; one that only reads still answers
  const next = await failureOf(run(app, 'echo late > /mnt/late'))
  assert.deepEqual([next.code, next.sent], ['FOLD_STOPPED', false])
  assert.match(next.message, /was not sent/u)
  assert.equal((await run(app, 'echo here', { ephemeral: 'auto' })).result?.stdout, 'here\n')
  const job = await failureOf(promptly(execOnOs(app, { name: 'dev', argv: ['nano'], pid: 'p1', tty: { cols: 80, rows: 24 } }), 'a terminal program is answered', 30_000))
  assert.deepEqual([job.code, job.sent], ['FOLD_STOPPED', false])
  // A write to the drive is kept, waits, and is answered too
  const sandbox = await openSandbox(app, { name: 'dev' })
  const kept = await failureOf(promptly(sandbox.fs.write('/kept', 'kept'), 'a drive write is answered', 30_000))
  assert.deepEqual([kept.code, kept.sent], ['FOLD_STOPPED', true])

  // A writer reads who can take it back, and cannot
  const writer = await member()
  const [seenRaw] = stoppedCommands(writer)
  const seen = present(seenRaw)
  assert.deepEqual([seen.factId, seen.author?.name, seen.author?.you, seen.takeBack.allowed], [at.factId, 'Ann', false, false])
  assert.match(seen.next, /Ann can take this one command back/u)
  const factId = present(at.factId)
  const denied = await failureOf(takeBackCommand(writer, factId, { confirmed: true }))
  assert.equal(denied.code, 'OS_TAKE_BACK_DENIED')
  assert.match(denied.message, /Ann can take/u)

  // It is asked first, and nothing but the stopped command can be taken back
  const asked = await failureOf(takeBackCommand(app, factId))
  assert.equal(asked.code, 'OS_TAKE_BACK_UNCONFIRMED')
  assert.match(asked.message, /check > \/mnt\/checked.*cannot be undone/su)
  assert.equal((await failureOf(takeBackCommand(app, '0'.repeat(64), { confirmed: true }))).code, 'OS_TAKE_BACK_NOT_STOPPED')
  assert.equal(stoppedCommands(app).length, 1, 'a refusal changes nothing')

  const other = await open()
  assert.equal(stoppedCommands(other)[0]?.factId, factId)
  assert.deepEqual(await takeBackCommand(other, factId, { confirmed: true }), { factId, what: STOPS, stopped: [] })
  assert.deepEqual((await takeBackCommand(other, factId, { confirmed: true })).stopped, [], 'a retry does nothing')
  for (const device of [app, writer]) {
    await device.sync()
    assert.deepEqual(stoppedCommands(device), [])
  }
  // What waited went on, what was refused never ran, and the command left nothing
  for (const [device, word] of ([[app, 'one'], [other, 'two'], [writer, 'three']] as const)) {
    assert.equal((await run(device, `echo ${word} | tee /mnt/${word}`)).result?.stdout, word + '\n')
  }
  await app.sync()
  const left = await files(app)
  assert.deepEqual(left, ['/kept', '/one', '/three', '/two'])
  const fresh = await open()
  assert.deepEqual(await files(fresh), left, 'a new device reads the same drive')
  const last = await app.submit({ updates: [{ topic: 'vfs', command: 'mkdir', input: { command: 'mkdir', arguments: { path: '/last' } } }] })
  await promptly(last.finalized(), 'the page settles again', 60_000)
  assert.equal((await app.publishCheckpoint('os')).length, 1, 'a checkpoint can be made')
})

test('a command this device tried first and could not finish is not recorded, and the page goes on', async t => {
  const { app } = await openPage(t)
  for (const options of ([{ ephemeral: 'always' }, { ephemeral: 'auto', signal: new AbortController().signal }] as const)) {
    const error = await failureOf(run(app, STOPS, options))
    assert.equal(error.code, 'OS_RUN_FAULT')
    assert.match(present(explainFailure(error)).title, /Nothing was changed or recorded/u)
    assert.deepEqual(stoppedCommands(app), [])
  }
  assert.equal((await run(app, 'echo on')).result?.stdout, 'on\n')
})

test('an attachment of the page answers with the words of the session it is served from', async t => {
  const { app, member } = await openPage(t)
  const writer = await member()
  const channel = new MessageChannel()
  const stop = serveLogApplication(writer, channel.port1 as unknown as Parameters<typeof serveLogApplication>[1])
  const remote = await connectLogApplication(channel.port2 as unknown as Parameters<typeof connectLogApplication>[0])
  t.after(() => { stop(); channel.port1.close(); channel.port2.close() })
  await failureOf(run(app, STOPS))
  await writer.sync()
  const tab = Object.assign(remote, { stoppedCommands: async () => stoppedCommands(writer) }) as unknown as OsApp
  const refused = await failureOf(run(tab as unknown as LogApplicationSession, 'echo late > /mnt/late'))
  assert.deepEqual([refused.code, refused.sent, refused.stopped?.author?.name], ['FOLD_STOPPED', false, 'Ann'])
  assert.match(refused.message, /check > \/mnt\/checked.*Ann can take this one command back/su)
  const kept = await remote.write('vfs', 'mkdir', { command: 'mkdir', arguments: { path: '/kept' } })
  const waits = await failureOf(promptly(whenFolded(tab, kept as unknown as LogOperation, 'vfs'), 'a write of an attachment is answered', 30_000))
  assert.deepEqual([waits.code, waits.sent, waits.stopped?.what], ['FOLD_STOPPED', true, STOPS])
})

test('the command line and an agent see the stop, ask before taking it back, and take it back', async t => {
  const { app, member } = await openPage(t)
  await failureOf(run(app, STOPS))
  const factId = present(present(stoppedCommands(app)[0]).factId)
  const writer = await member()
  const cli = (session: LogApplicationSession, ...args: string[]) => runCli(['os', ...args], { openSession: () => ({ app: session }) })
  assert.equal(present((await cli(app, 'stopped') as { factId: string }[])[0]).factId, factId)
  await assert.rejects(cli(app, 'take-back', factId), /cannot be undone.*--yes/su)
  await assert.rejects(cli(writer, 'take-back', factId, '--yes'), /Ann can take/u)

  const tools = new Map((await openSandbox(app, { name: 'dev' })).agentTools().map(tool => [tool.name, tool]))
  const execute = (name: string, input: Record<string, unknown>) => present(tools.get(name)).execute(input)
  await assert.rejects(async () => execute('sandbox_exec', { cmd: 'echo x > /mnt/x' }), /check > \/mnt\/checked/u)
  assert.equal(present((await execute('sandbox_diagnostics', {}) as { stopped: { factId: string }[] }).stopped[0]).factId, factId)
  await assert.rejects(async () => execute('sandbox_take_back_command', { factId }), /cannot be undone/u)
  assert.equal(stoppedCommands(app).length, 1)
  assert.deepEqual((await cli(app, 'take-back', factId, '--yes') as { stopped: unknown[] }).stopped, [])
  assert.equal((await execute('sandbox_exec', { cmd: 'echo x | tee /mnt/x' }) as { stdout: string }).stdout, 'x\n')

})

test('a wait that passes by itself is waited for, not answered as a stop', async () => {
  const folds = new Map([['os', { reason: 'missing-content', missing: ['ab'], factId: 'f', message: 'FOLD_INTERRUPTED: missing content ab' }]])
  let answer: (done: unknown) => void = () => {}
  const op = { id: 'g', materialized: () => new Promise(resolve => { answer = resolve }) }
  const app = { session: { interruptedFolds: folds }, sync: async () => {}, onChange: () => () => {} } as unknown as OsApp
  assert.deepEqual(stoppedCommands(app), [])
  const waiting = whenFolded(app, op as unknown as LogOperation)
  assert.equal(await Promise.race([waiting, new Promise(resolve => setTimeout(resolve, 600, 'waits'))]), 'waits')
  answer({ outcome: 'accepted' })
  assert.deepEqual(await waiting, { outcome: 'accepted' })
})

test('output that is not text reads as a line with its size, and its bytes stay in reach', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const bytes = Uint8Array.from({ length: 64 }, (_, i) => 255 - i)
  const [binary, text] = await Promise.all([bytes, new TextEncoder().encode('größe\n')].map(async b => `cas:sha256-${(await putBlobDag(cas, b, 'public')).hash}`))
  const stored = new Map([[binary, bytes], [text, new TextEncoder().encode('größe\n')]])
  const app = { content: { get: async (hash: string) => stored.get('cas:sha256-' + hash) ?? null } } as unknown as OsApp
  const result: RunResult = { exitCode: 0, stdout: '', stderr: '', cwd: '/mnt', user: 'user', usage: null }
  const read = await readRunOutput(app, { ...result, stdoutRef: binary, stderrRef: text })
  assert.match(read.stdout, /^64 bytes of binary output.*command > /u)
  assert.equal(read.stderr, 'größe\n')
  assert.deepEqual(read.binary, { stdout: { ref: binary, size: 64 } })
  assert.equal(await readRunOutput(app, result), result, 'a run that printed nothing stays empty')
})

test('a shell session keeps its directory and variables past output that is not text', async t => {
  const { app } = await openPage(t)
  // The run as a runtime records it that keeps such output as a blob: BIN stands for the bytes
  const simulate = app.simulate.bind(app)
  app.simulate = (async (...args: Parameters<typeof simulate>) => {
    const sim = await simulate(...args) as unknown as { outcomes: { result: { result: RunResult } }[] }
    const firstOutcome = present(sim.outcomes[0])
    const { stdout, ...result } = firstOutcome.result.result
    const [before, after] = stdout.split('BIN')
    if (after === undefined) return sim
    const { hash } = await putBlobDag(app.cas, Buffer.concat([Buffer.from(present(before)), Uint8Array.of(0xff, 0, 0xfe), Buffer.from(after)]), 'public')
    return { ...sim, outcomes: [{ ...firstOutcome, result: { ...firstOutcome.result, result: { ...result, stdout: '', stdoutRef: `cas:sha256-${hash}` } } }] }
  }) as unknown as typeof app.simulate
  const shell = (await openSandbox(app, { name: 'dev' })).shell()
  const printed = await shell.exec('cd /pkg; export WORD=größe; echo BIN', { ephemeral: 'always' })
  assert.match(printed.stdout, /^4 bytes of binary output/u)
  assert.equal((await shell.exec('echo "$PWD $WORD"', { ephemeral: 'always' })).stdout, '/pkg größe\n')
})

// Last: what it repairs stays repaired
test('an update that can finish the command frees the page without taking anything back', async t => {
  const { app, open } = await openPage(t)
  const stopped = present((await failureOf(run(app, STOPS, { operationId: 'stops' }))).stopped)
  // By now it rests: the same command again, by its operation id, asks for another try
  assert.equal(present([...app.session.interruptedFolds.values()][0]).resting, true)
  assert.equal((await failureOf(run(app, STOPS, { operationId: 'stops' }))).code, 'FOLD_STOPPED')
  repair()
  assert.equal((await run(app, STOPS, { operationId: 'stops' })).result?.exitCode, 0)
  assert.deepEqual(stoppedCommands(app), [])
  assert.equal((await failureOf(takeBackCommand(app, present(stopped.factId), { confirmed: true }))).code, 'OS_TAKE_BACK_NOT_STOPPED')
  assert.deepEqual(await files(await open()), ['/checked'])
})

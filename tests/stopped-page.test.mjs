// SPDX-License-Identifier: MIT
// A page that stands still at a command one of its devices cannot finish: every write that waits
// behind it is answered, the words say which command it is, and a member who may moderate takes that
// one command back. The failure is injected (this device's proof verifier does not load), so the
// tests hold whatever a run can or cannot record by itself.
import assert from 'node:assert/strict'
import test from 'node:test'
import binaryen from 'binaryen'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { connectLogApplication, serveLogApplication } from '@chronolog/peer-session/log-service'
import { ContentAddressedStore, MemoryBytesStore, putBlobDag } from '@chronolog/peer-session/kernel'
import { runCli } from '../packages/wasm-os/src/cli.mjs'
import { explainFailure } from '../packages/wasm-os/src/friendly-errors.mjs'
import { createOs, execOnOs, openSandbox, readRunOutput, runOnOs, stoppedCommands, takeBackCommand, whenFolded } from '../packages/wasm-os/src/os.mjs'
import { putWasiToolPackage } from '../packages/wasm-os/src/wasi-package.mjs'
import { withTime } from '../packages/wasm-os/src/stopped.mjs'
import { loadZkVerifier } from '../packages/wasm-os/src/zk.mjs'
import { promptly, quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'

/** @import { TestContext } from 'node:test' */
/** @typedef {import('../packages/wasm-os/src/stopped.mjs').StoppedError} StoppedError */

const STOPS = 'check > /mnt/checked'

/** A page with a program `check` that asks for the proof verifier, which loads on no device until `repair`. @param {TestContext} t */
async function openPage(t) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const owner = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: owner, creatorAccountId: 'owner',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }] })
  let broken = true
  const loadVerifier = async () => {
    if (broken) throw new Error('INJECTED_FAILURE')
    return loadZkVerifier()
  }
  const open = async (identity = owner, store = new MemoryBytesStore()) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store, syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' }, processProofs: { loadVerifier } } })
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
  return { app, open, member, repair: () => { broken = false } }
}

/** @param {LogApplicationSession} app @param {string} cmd @param {Partial<Parameters<typeof runOnOs>[1]>} [options] */
const run = (app, cmd, options = {}) => promptly(runOnOs(app, { name: 'dev', cmd, ephemeral: 'never', ...options }), `"${cmd}" is answered`, 30_000)

/** The error a promise fails with. @param {Promise<unknown>} promise @returns {Promise<StoppedError>} */
const failureOf = promise => promise.then(() => assert.fail('it did not fail'), error => error)

/** @param {LogApplicationSession} app */
const files = async app => /** @type {{ path: string }[]} */ (await app.query('vfs', { query: 'readdir', arguments: { path: '/' } })).map(entry => entry.path).sort()

test('a page stopped at a command answers what follows, and taking that command back frees both devices', async t => {
  const { app, open, member } = await openPage(t)
  const own = await failureOf(run(app, STOPS))
  assert.equal(own.code, 'FOLD_STOPPED')
  const [at, ...rest] = stoppedCommands(app)
  assert.deepEqual(rest, [])
  assert.equal(at.what, STOPS)
  assert.deepEqual([at.author?.name, at.author?.you], ['Ann', true])
  assert.ok(Math.abs(Date.now() - present(at.atMs)) < 120_000)
  assert.match(at.title, /check > \/mnt\/checked.*you sent on \d{4}-/u)
  // A person may read it by their own clock
  const told = withTime(at, () => 'today at 5:41')
  assert.match(told.title, /which you sent today at 5:41: this device/u)
  assert.match(told.takeBack.confirm, /which you sent today at 5:41\?/u)
  assert.doesNotMatch(at.title + at.next, /by itself/u)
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
  const [seen] = stoppedCommands(writer)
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
  for (const [device, word] of /** @type {const} */ ([[app, 'one'], [other, 'two'], [writer, 'three']])) {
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

test('an update that can finish the command frees the page without taking anything back', async t => {
  const { app, open, repair } = await openPage(t)
  const stopped = present((await failureOf(run(app, STOPS, { operationId: 'stops' }))).stopped)
  repair()
  await app.sync()
  assert.deepEqual(stoppedCommands(app), [])
  // The same command again, by its operation id, answers what it did
  assert.equal((await run(app, STOPS, { operationId: 'stops' })).result?.exitCode, 0)
  assert.equal((await failureOf(takeBackCommand(app, present(stopped.factId), { confirmed: true }))).code, 'OS_TAKE_BACK_NOT_STOPPED')
  assert.deepEqual(await files(await open()), ['/checked'])
})

test('a command this device tried first and could not finish is not recorded, and the page goes on', async t => {
  const { app } = await openPage(t)
  for (const options of /** @type {const} */ ([{ ephemeral: 'always' }, { attest: true }])) {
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
  const stop = serveLogApplication(writer, /** @type {any} */ (channel.port1))
  const remote = await connectLogApplication(/** @type {any} */ (channel.port2))
  t.after(() => { stop(); channel.port1.close(); channel.port2.close() })
  await failureOf(run(app, STOPS))
  await writer.sync()
  const tab = /** @type {import('../packages/wasm-os/src/shapes.mjs').OsApp} */ (/** @type {unknown} */ (Object.assign(remote, { stoppedCommands: async () => stoppedCommands(writer) })))
  const refused = await failureOf(run(/** @type {any} */ (tab), 'echo late > /mnt/late'))
  assert.deepEqual([refused.code, refused.sent, refused.stopped?.author?.name], ['FOLD_STOPPED', false, 'Ann'])
  assert.match(refused.message, /check > \/mnt\/checked.*Ann can take this one command back/su)
  const kept = await remote.write('vfs', 'mkdir', { command: 'mkdir', arguments: { path: '/kept' } })
  const waits = await failureOf(promptly(whenFolded(tab, /** @type {any} */ (kept), 'vfs'), 'a write of an attachment is answered', 30_000))
  assert.deepEqual([waits.code, waits.sent, waits.stopped?.what], ['FOLD_STOPPED', true, STOPS])
})

test('the command line and an agent see the stop, ask before taking it back, and take it back', async t => {
  const { app, member } = await openPage(t)
  await failureOf(run(app, STOPS))
  const factId = present(stoppedCommands(app)[0].factId)
  const writer = await member()
  const cli = (/** @type {LogApplicationSession} */ session, /** @type {string[]} */ ...args) => runCli(['os', ...args], { openSession: () => ({ app: session }) })
  assert.equal(/** @type {{ factId: string }[]} */ (await cli(app, 'stopped'))[0].factId, factId)
  await assert.rejects(cli(app, 'take-back', factId), /cannot be undone.*--yes/su)
  await assert.rejects(cli(writer, 'take-back', factId, '--yes'), /Ann can take/u)

  const tools = new Map((await openSandbox(app, { name: 'dev' })).agentTools().map(tool => [tool.name, tool]))
  const execute = (/** @type {string} */ name, /** @type {any} */ input) => present(tools.get(name)).execute(input)
  await assert.rejects(async () => execute('sandbox_exec', { cmd: 'echo x > /mnt/x' }), /check > \/mnt\/checked/u)
  assert.equal(/** @type {any} */ (await execute('sandbox_diagnostics', {})).stopped[0].factId, factId)
  await assert.rejects(async () => execute('sandbox_take_back_command', { factId }), /cannot be undone/u)
  assert.equal(stoppedCommands(app).length, 1)
  assert.deepEqual(/** @type {any} */ (await cli(app, 'take-back', factId, '--yes')).stopped, [])
  assert.equal(/** @type {any} */ (await execute('sandbox_exec', { cmd: 'echo x | tee /mnt/x' })).stdout, 'x\n')

  await failureOf(run(app, STOPS))
  const again = present(stoppedCommands(app)[0].factId)
  assert.deepEqual(await execute('sandbox_take_back_command', { factId: again, confirmed: true }), { factId: again, what: STOPS, stopped: [] })
})

test('a wait that passes by itself is waited for, not answered as a stop', async () => {
  const folds = new Map([['os', { reason: 'missing-content', missing: ['ab'], factId: 'f', message: 'FOLD_INTERRUPTED: missing content ab' }]])
  /** @type {(done: unknown) => void} */
  let answer = () => {}
  const op = { id: 'g', materialized: () => new Promise(resolve => { answer = resolve }) }
  const app = /** @type {any} */ ({ session: { interruptedFolds: folds }, sync: async () => {}, onChange: () => () => {} })
  assert.deepEqual(stoppedCommands(app), [])
  const waiting = whenFolded(app, /** @type {any} */ (op))
  assert.equal(await Promise.race([waiting, new Promise(resolve => setTimeout(resolve, 600, 'waits'))]), 'waits')
  answer({ outcome: 'accepted' })
  assert.deepEqual(await waiting, { outcome: 'accepted' })
})

test('output that is not text reads as a line with its size, and its bytes stay in reach', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const bytes = Uint8Array.from({ length: 64 }, (_, i) => 255 - i)
  const [binary, text] = await Promise.all([bytes, new TextEncoder().encode('größe\n')].map(async b => `cas:sha256-${(await putBlobDag(cas, b, 'public')).hash}`))
  const stored = new Map([[binary, bytes], [text, new TextEncoder().encode('größe\n')]])
  const app = /** @type {any} */ ({ content: { get: async (/** @type {string} */ hash) => stored.get('cas:sha256-' + hash) ?? null } })
  const result = /** @type {any} */ ({ exitCode: 0, stdout: '', stderr: '', cwd: '/mnt', user: 'user', usage: null })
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
  app.simulate = /** @type {typeof app.simulate} */ (async (/** @type {Parameters<typeof simulate>} */ ...args) => {
    const sim = /** @type {any} */ (await simulate(...args))
    const { stdout, ...result } = sim.outcomes[0].result.result
    const [before, after] = stdout.split('BIN')
    if (after === undefined) return sim
    const { hash } = await putBlobDag(app.cas, Buffer.concat([Buffer.from(before), Uint8Array.of(0xff, 0, 0xfe), Buffer.from(after)]), 'public')
    return { ...sim, outcomes: [{ ...sim.outcomes[0], result: { ...sim.outcomes[0].result, result: { ...result, stdout: '', stdoutRef: `cas:sha256-${hash}` } } }] }
  })
  const shell = (await openSandbox(app, { name: 'dev' })).shell()
  const printed = await shell.exec('cd /pkg; export WORD=größe; echo BIN', { ephemeral: 'always' })
  assert.match(printed.stdout, /^4 bytes of binary output/u)
  assert.equal((await shell.exec('echo "$PWD $WORD"', { ephemeral: 'always' })).stdout, '/pkg größe\n')
})

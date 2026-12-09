//! The public command helper uses the real durable application API. Retries, authorship and
//! final outcomes must agree with the signed fact that actually changed the shared drive.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { extractClaimAssertions } from '@chronolog/derivations'
import { seedStandardModules } from '@chronolog/materializer'
import {
  admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService,
} from '@chronolog/peer-session'
import { MemoryBytesStore, readBlobDag } from '@chronolog/records'
import { bindWasmCommand, runWasmCommand } from '../packages/wasm-jobs/src/commands.mjs'

const PROGRAM = new Uint8Array(readFileSync(new URL('../packages/wasm-apps/artifacts/chronolog-filter.wasm', import.meta.url)))
const ARGS = ['chronolog-filter', '--upper']
const b64 = text => Buffer.from(text).toString('base64')
const state = app => app.query('wasm/filter', null)
const facts = app => app.history({ topics: ['wasm/filter'], limit: 256 }).commands

async function harness(t) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity({ accountId: 'alice' })
  const genesis = await createLog(host, { creator: alice, domains: [{ domain: 'os', label: 'public',
    isDefaultDomain: true, topics: ['vfs', 'other', 'wasm/filter', 'wasm/filter2'], order: 'arrival' }] })
  const opened = new Set()
  async function open(identity = alice, store = new MemoryBytesStore(), derive = { policy: { mode: 'execute' }, attest: false }) {
    const app = await LogApplicationSession.open({ genesis, identity, host, store, syncIntervalMs: 0,
      derive, checkpoints: { trust: 'none', publishEvery: 0 } })
    opened.add(app)
    await app.sync()
    return app
  }
  t.after(async () => { await Promise.all([...opened].map(app => app.close())) })
  const store = new MemoryBytesStore()
  const app = await open(alice, store)
  const std = await seedStandardModules(app.cas)
  const bound = await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'],
    imports: std, config: { allowPublicWrite: true } })
  assert.equal(bound.ok, true, JSON.stringify(bound))
  await app.sync()
  await bindWasmCommand(app, { name: 'filter', wasmBytes: PROGRAM })

  async function writer(name) {
    const identity = createLogIdentity({ accountId: name })
    await admitPrincipal(host, genesis.logId, { admitter: alice, principalHex: identity.publicKeyHex,
      accountId: name, role: 'writer' })
    return open(identity)
  }
  async function write(peer, path, text, drive = 'vfs') {
    const handle = await peer.write(drive, 'writeFile', { command: 'writeFile', arguments: { path, base64: b64(text) } })
    await peer.sync()
    const outcome = await handle.finalized({ signal: AbortSignal.timeout(10_000) })
    assert.equal(outcome.outcome, 'accepted', JSON.stringify(outcome))
  }
  async function read(peer, path, drive = 'vfs') {
    const found = await peer.query(drive, { query: 'readRange', arguments: { path, offset: 0,
      length: 1024 * 1024, encoding: 'utf8' } })
    return found?.text ?? null
  }
  async function stdout(peer, result) {
    const bytes = await readBlobDag(peer.cas, result.stdoutRef.slice('cas:sha256-'.length), 'public',
      { canonical: true, maxBytes: 1024 * 1024 })
    assert.ok(bytes)
    return Buffer.from(bytes).toString('utf8')
  }
  return { app, store, alice, open, writer, write, read, stdout }
}

test('Wasm SDK: concurrent, later and durable retries reuse one attested fact', { timeout: 30_000 }, async t => {
  const h = await harness(t)
  const options = { name: 'filter', args: ARGS, stdin: 'one invocation\n',
    outputs: { stdout: '/result' }, operationId: 'sdk-retry' }
  const [first, concurrent] = await Promise.all([runWasmCommand(h.app, options), runWasmCommand(h.app, options)])
  assert.equal(first.result?.exitCode, 0, JSON.stringify(first))
  assert.deepEqual(concurrent, first)
  assert.match(first.factId, /^[0-9a-f]{64}$/u)
  assert.match(first.intentId, /^[0-9a-f]{64}$/u)
  assert.notEqual(first.intentId, first.factId)
  const signed = (await h.app.exportHistory({ factIds: [first.factId] })).facts[0].fact
  assert.equal(signed.parts.filter(part => part.kind === 'command').length, 2)
  const claims = extractClaimAssertions(signed)
  assert.equal(claims.length, 1, 'the signed execution claim belongs to the same fact as both command parts')
  assert.equal(claims[0].kind, 'execution')
  assert.equal(claims[0].runtime, 'wasi-proc-v1')
  assert.equal(await h.stdout(h.app, first.result), 'ONE INVOCATION\n')
  assert.equal(await h.read(h.app, '/result'), 'ONE INVOCATION\n')
  assert.equal((await state(h.app)).commands, 1)
  assert.deepEqual(facts(h.app).map(f => f.factId), [first.factId])
  const operation = await h.app.operations.get(options.operationId)
  assert.equal(operation.id, first.factId)
  assert.equal((await operation.finalized()).outcome, 'accepted')
  assert.deepEqual(await runWasmCommand(h.app, options), first)
  const before = await h.app.query('vfs', { query: 'stat', arguments: { path: '/result' } })
  const reader = await h.open(createLogIdentity({ accountId: 'reader' }), new MemoryBytesStore(), {
    policy: { mode: 'claims-only', trustedSigners: new Set([h.alice.publicKeyHex]), threshold: 1 }, attest: false,
  })
  assert.equal(reader.session.interruptedFolds.size, 0, 'a fresh claims-only application can use the SDK-published execution evidence')
  assert.deepEqual(await state(reader), await state(h.app))
  assert.equal(await h.read(reader, '/result'), 'ONE INVOCATION\n')

  await h.app.close()
  const reopened = await h.open(h.alice, h.store)
  assert.deepEqual(await runWasmCommand(reopened, options), first, 'the persisted operation index survives a new application session')
  assert.equal((await state(reopened)).commands, 1)
  assert.deepEqual(facts(reopened).map(f => f.factId), [first.factId])
  assert.deepEqual(await reopened.query('vfs', { query: 'stat', arguments: { path: '/result' } }), before)
  assert.deepEqual((await reopened.exportHistory({ factIds: [first.factId] })).facts[0].fact, signed)
})

test('Wasm SDK: reusing an operation ID with changed arguments retains the original write', { timeout: 30_000 }, async t => {
  const h = await harness(t)
  const first = await runWasmCommand(h.app, { name: 'filter', args: ARGS, stdin: 'original\n',
    outputs: { stdout: '/result' }, operationId: 'sdk-first-write-wins' })
  assert.equal(first.result?.exitCode, 0, JSON.stringify(first))
  const before = await h.app.query('vfs', { query: 'treeRoot', arguments: {} })
  // LogApplicationSession intentionally gives the caller's first stored write this ID. The
  // helper must return that write's answer, not run the changed request and return a stale row.
  const retry = await runWasmCommand(h.app, { name: 'filter', args: ['chronolog-filter', '--count'], stdin: 'replacement text',
    outputs: { stdout: '/changed' }, operationId: 'sdk-first-write-wins' })
  assert.deepEqual(retry, first)
  assert.equal((await state(h.app)).commands, 1)
  assert.equal(facts(h.app).length, 1)
  assert.equal(await h.app.query('vfs', { query: 'treeRoot', arguments: {} }), before)
  assert.equal(await h.read(h.app, '/result'), 'ORIGINAL\n')
  assert.equal(await h.read(h.app, '/changed'), null)
})

test('Wasm SDK: a changed name on retry reads the original command topic', { timeout: 30_000 }, async t => {
  const h = await harness(t)
  const first = await runWasmCommand(h.app, { name: 'filter', args: ARGS, stdin: 'original program\n',
    outputs: { stdout: '/result' }, operationId: 'sdk-original-name' })
  assert.equal(first.result?.exitCode, 0, JSON.stringify(first))
  await bindWasmCommand(h.app, { name: 'filter2', wasmBytes: PROGRAM })
  const before = await h.app.query('vfs', { query: 'treeRoot', arguments: {} })
  const retry = await runWasmCommand(h.app, { name: 'filter2', args: ['chronolog-filter', '--count'],
    stdin: 'different invocation', outputs: { stdout: '/wrong-topic' }, operationId: 'sdk-original-name' })
  assert.deepEqual(retry, first)
  assert.equal((await state(h.app)).commands, 1)
  assert.equal(await h.app.query('wasm/filter2', null), null, 'the newly requested program was never invoked')
  assert.deepEqual(h.app.history({ topics: ['wasm/filter', 'wasm/filter2'] }).commands.map(f => f.factId), [first.factId])
  assert.equal(await h.app.query('vfs', { query: 'treeRoot', arguments: {} }), before)
  assert.equal(await h.read(h.app, '/result'), 'ORIGINAL PROGRAM\n')
  assert.equal(await h.read(h.app, '/wrong-topic'), null)
})

test('Wasm SDK: an operation ID already used by a non-Wasm command reports a mismatch', { timeout: 30_000 }, async t => {
  const h = await harness(t)
  const operationId = 'sdk-non-wasm'
  const original = await h.app.submit({ operationId, updates: [
    { topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path: '/original', text: 'keep me' } } },
  ] })
  await h.app.sync()
  assert.equal((await original.finalized()).outcome, 'accepted')
  const before = await h.app.query('vfs', { query: 'treeRoot', arguments: {} })
  const result = await runWasmCommand(h.app, { name: 'filter', args: ARGS, stdin: 'must not run',
    outputs: { stdout: '/wrong-operation' }, operationId })
  assert.deepEqual(result, { operationId, factId: original.id, result: null, code: 'wasm:operation_mismatch' })
  assert.equal(await state(h.app), null)
  assert.equal(facts(h.app).length, 0)
  assert.equal(await h.app.query('vfs', { query: 'treeRoot', arguments: {} }), before)
  assert.equal(await h.read(h.app, '/original'), 'keep me')
  assert.equal(await h.read(h.app, '/wrong-operation'), null)
})

test('Wasm SDK: the signed drive must match the binding before execution or publication', { timeout: 30_000 }, async t => {
  const h = await harness(t)
  const std = await seedStandardModules(h.app.cas)
  const bound = await h.app.session.bindTopic({ domain: 'os', topic: 'other', module: std['chronolog/vfs'],
    imports: std, config: { allowPublicWrite: true } })
  assert.equal(bound.ok, true, JSON.stringify(bound))
  await h.app.sync()
  await bindWasmCommand(h.app, { name: 'filter2', drive: 'other', wasmBytes: PROGRAM })
  await h.write(h.app, '/input', 'default drive input\n')
  await h.write(h.app, '/input', 'custom drive input\n', 'other')
  await h.write(h.app, '/output', 'preserve the default drive')
  await h.write(h.app, '/output', 'preserve the custom drive', 'other')
  const roots = async () => Promise.all(['vfs', 'other'].map(topic =>
    h.app.query(topic, { query: 'treeRoot', arguments: {} })))
  const before = await roots()
  const invocation = { name: 'filter2', args: ARGS, stdinPath: '/input', outputs: { stdout: '/output' } }
  for (const [operationId, selection] of [
    ['sdk-drive-mismatch', { drive: 'vfs' }],
    ['sdk-drive-omitted', {}],
  ]) {
    const rejected = await runWasmCommand(h.app, { ...invocation, ...selection, operationId })
    assert.equal(rejected.result, null)
    assert.equal(rejected.code, 'wasm:drive_mismatch')
    const final = await (await h.app.operations.get(operationId)).finalized()
    assert.equal(final.outcome, 'rejected')
    assert.equal(final.rejectionCode, rejected.code)
    assert.equal(await h.app.query('wasm/filter2', null), null, 'a mismatched drive creates no command result state')
    assert.deepEqual(await roots(), before, 'neither drive changes on a mismatched or omitted selection')
  }
  const accepted = await runWasmCommand(h.app, { ...invocation, drive: 'other', operationId: 'sdk-custom-drive' })
  assert.equal(accepted.result?.exitCode, 0, JSON.stringify(accepted))
  assert.equal(await h.stdout(h.app, accepted.result), 'CUSTOM DRIVE INPUT\n')
  assert.equal(await h.read(h.app, '/output', 'other'), 'CUSTOM DRIVE INPUT\n')
  assert.equal(await h.read(h.app, '/output'), 'preserve the default drive')
  assert.equal((await h.app.query('wasm/filter2', null)).commands, 1)
})

test('Wasm SDK: two authors sharing an operation ID receive only their own fact result', { timeout: 30_000 }, async t => {
  const h = await harness(t)
  const bob = await h.writer('bob')
  const common = { name: 'filter', args: ARGS, operationId: 'shared-caller-id' }
  const aliceResult = await runWasmCommand(h.app, { ...common, stdin: 'alice\n', outputs: { stdout: '/alice' } })
  const bobResult = await runWasmCommand(bob, { ...common, stdin: 'bob\n', outputs: { stdout: '/bob' } })
  assert.equal(aliceResult.result?.exitCode, 0, JSON.stringify(aliceResult))
  assert.equal(bobResult.result?.exitCode, 0, JSON.stringify(bobResult))
  assert.notEqual(aliceResult.factId, bobResult.factId)
  assert.notEqual(aliceResult.intentId, bobResult.intentId)
  assert.equal(await h.stdout(h.app, aliceResult.result), 'ALICE\n')
  assert.equal(await h.stdout(bob, bobResult.result), 'BOB\n')
  await h.app.sync()
  assert.equal(await h.read(h.app, '/alice'), 'ALICE\n')
  assert.equal(await h.read(h.app, '/bob'), 'BOB\n')
  for (const [peer, expected] of [[h.app, aliceResult], [bob, bobResult]]) {
    assert.deepEqual(await runWasmCommand(peer, { ...common, stdin: 'retry is not a new invocation' }), expected)
    assert.equal((await state(peer)).commands, 2)
    assert.equal(facts(peer).length, 2)
    const own = await peer.query('wasm/filter', { query: 'result', factId: expected.factId })
    assert.equal(own.author, peer.publicKeyHex)
    assert.equal(own.opId, expected.intentId)
    assert.deepEqual(own.result, expected.result)
    assert.deepEqual(await peer.query('wasm/filter', { query: 'result', opId: expected.intentId }), own)
    assert.equal(await peer.query('wasm/filter', { query: 'result', operationId: common.operationId }), null,
      'an unscoped caller ID is not a result identity')
  }
})

test('Wasm SDK: a provisionally accepted publication returns its actual settled VFS rejection', { timeout: 30_000 }, async t => {
  const h = await harness(t)
  const bob = await h.writer('bob')
  await h.write(h.app, '/preserved', 'keep the prior file')
  await bob.sync()
  h.app.setOnline(false)
  await h.write(bob, '/blocked', 'this parent is a file')
  assert.equal(await h.read(h.app, '/blocked'), null, 'the offline author has not seen the earlier peer write')
  const options = { name: 'filter', args: ARGS, stdin: 'new output\n', operationId: 'sdk-stale-publication',
    outputs: { stdout: '/preserved', stderr: '/blocked/child' } }
  // Prepare the same public SDK submission while offline, so its successful provisional fold
  // is observable before the earlier remote write changes the final outcome.
  const handle = await h.app.submit({ operationId: options.operationId, attest: true, updates: [
    { topic: 'wasm/filter', command: 'run', input: { drive: 'vfs', args: ARGS, env: {}, inputPaths: {},
      stdin: b64(options.stdin), outputs: options.outputs } },
    { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'wasm/filter' } } },
  ] })
  assert.equal((await handle.materialized()).outcome, 'accepted')
  assert.equal((await handle.inspect()).finalized, false)
  assert.equal(await h.read(h.app, '/preserved'), 'NEW OUTPUT\n')
  const pending = runWasmCommand(h.app, options)
  h.app.setOnline(true)
  const result = await pending
  assert.deepEqual(result, { operationId: options.operationId, factId: handle.id, result: null, code: 'vfs:parent_not_dir' })
  const final = await handle.finalized()
  assert.equal(final.outcome, 'rejected')
  assert.equal(final.rejectionCode, result.code)
  assert.equal(await state(h.app), null, 'both the command result and all attempted drive output were rolled back')
  assert.equal(await h.read(h.app, '/preserved'), 'keep the prior file')
  assert.equal(await h.read(h.app, '/blocked'), 'this parent is a file')
  assert.equal(await h.read(h.app, '/blocked/child'), null)
})

test('Wasm SDK: retrying an evicted result reports unavailable without resubmitting', { timeout: 60_000 }, async t => {
  const h = await harness(t)
  const original = { name: 'filter', args: ARGS, stdin: 'first\n', outputs: { stdout: '/latest' }, operationId: 'sdk-evicted' }
  const first = await runWasmCommand(h.app, original)
  assert.equal(first.result?.exitCode, 0, JSON.stringify(first))
  for (let i = 0; i < 33; i++) {
    const next = await runWasmCommand(h.app, { ...original, stdin: 'later ' + i + '\n', operationId: 'sdk-after-' + i })
    assert.equal(next.result?.exitCode, 0, JSON.stringify(next))
  }
  const before = await state(h.app)
  assert.equal(before.commands, 34)
  assert.equal(before.results.length, 32)
  assert.equal(await h.app.query('wasm/filter', { query: 'result', factId: first.factId }), null)
  const retry = await runWasmCommand(h.app, original)
  assert.deepEqual(retry, { operationId: original.operationId, factId: first.factId, result: null, code: 'wasm:result_unavailable' })
  assert.equal((await (await h.app.operations.get(original.operationId)).finalized()).outcome, 'accepted')
  assert.deepEqual(await state(h.app), before)
  assert.equal(facts(h.app).length, 34)
  assert.equal(await h.read(h.app, '/latest'), 'LATER 32\n')
})

test('Wasm SDK: ambiguous stdin is rejected before storing an operation', { timeout: 30_000 }, async t => {
  const h = await harness(t)
  await assert.rejects(() => runWasmCommand(h.app, { name: 'filter', args: ARGS, stdin: 'x', stdinPath: '/input',
    operationId: 'sdk-ambiguous' }), /WASM_COMMAND_AMBIGUOUS_STDIN/u)
  assert.equal(await h.app.operations.get('sdk-ambiguous'), null)
  assert.equal(facts(h.app).length, 0)
  assert.equal(await state(h.app), null)
})

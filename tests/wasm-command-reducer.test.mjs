//! Real C/WASI commands folded by independent Chronolog peers. These tests use production
//! LogSession, QuickJS, CAS, VFS, the standard WASI runner and the checked-in C filter binary.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { QuickJsSandbox, seedStandardModules } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogService, LogSession } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore, putBlobDag, readBlobDag } from '@chronolog/records'
import {
  bindWasmCommand, wasmCommandTopic,
} from '../packages/wasm-jobs/src/commands.mjs'

const PROGRAM = new Uint8Array(readFileSync(new URL('../packages/wasm-apps/artifacts/chronolog-filter.wasm', import.meta.url)))
// A real Wasm trap control: exported memory and _start containing unreachable.
const TRAP = Uint8Array.from([0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,5,4,1,1,1,1,
  7,19,2,6,109,101,109,111,114,121,2,0,6,95,115,116,97,114,116,0,0,10,5,1,3,0,0,11])
const args = mode => ['chronolog-filter', '--' + mode]
const b64 = text => Buffer.from(text).toString('base64')

async function harness(t) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity({ accountId: 'alice' })
  const topics = ['vfs', 'wasm/filter', 'wasm/lowfuel', 'wasm/publishcap', 'wasm/inputcap', 'wasm/trap']
  const genesis = await createLog(host, { creator: alice, domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics, order: 'arrival' }] })
  const peers = []
  async function peer(identity = alice, policy = { mode: 'execute' }, attest = false) {
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
    const sandbox = new QuickJsSandbox()
    const session = new LogSession({ logId: genesis.logId, identity, host, domains: genesis.domains,
      modules: { cas, sandbox, derive: { policy, attest } } })
    peers.push({ sandbox, cas })
    await session.bootFromHost()
    // The small app facade routes the public helpers to the real session, without replacing any
    // runtime, storage, authority, folding, hydration or transport operation.
    return { cas, session, genesis, sync: () => session.syncWithHost(), query: (topic, q) => session.query('os', topic, q) }
  }
  t.after(() => { for (const { sandbox } of peers) sandbox.dispose() })
  const author = await peer()
  const std = await seedStandardModules(author.cas)
  const bound = await author.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { allowPublicWrite: true } })
  assert.equal(bound.ok, true, JSON.stringify(bound))
  await author.sync()
  await bindWasmCommand(author, { name: 'filter', wasmBytes: PROGRAM })
  async function write(app, path, text, more = {}) {
    const result = await app.session.authorCommand({ domain: 'os', topic: 'vfs', command: 'writeFile',
      input: { command: 'writeFile', arguments: { path, base64: b64(text), ...more } } })
    assert.equal(result.provisionalOutcome?.status, 'accepted', JSON.stringify(result.provisionalOutcome))
    await app.sync()
    return result
  }
  async function read(app, path) {
    const out = await app.query('vfs', { query: 'readRange', arguments: { path, offset: 0, length: 1024 * 1024, encoding: 'utf8' } })
    return out?.text ?? null
  }
  function submit(app, input, id, name = 'filter') {
    const topic = wasmCommandTopic(name)
    return app.session.authorCommand({ domain: 'os', topic, command: 'run', commandId: id, attest: true, input: { drive: 'vfs', ...input },
      more: [{ topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }] })
  }
  // These are reducer-level peers, so author the raw atomic fact here. SDK submissions and
  // their durable retry/final-outcome contract are covered with LogApplicationSession separately.
  async function run(app, { name, args = [], env = {}, stdin, stdinPath, inputPaths = {}, outputs = {}, operationId }) {
    const written = await submit(app, { args, env, inputPaths, outputs,
      ...(stdin === undefined ? {} : { stdin: b64(stdin) }),
      ...(stdinPath === undefined ? {} : { stdinPath }),
    }, operationId ?? 'raw.' + globalThis.crypto.randomUUID(), name)
    await app.sync()
    const found = await app.query(wasmCommandTopic(name), { query: 'result', factId: written.factId })
    const rejected = written.provisionalOutcomes.find(o => o.status !== 'accepted')
    return { result: found?.result ?? null, code: rejected?.reason }
  }
  async function stdout(app, result) {
    const bytes = await readBlobDag(app.cas, result.stdoutRef.slice('cas:sha256-'.length), 'public', { canonical: true, maxBytes: 1024 * 1024 })
    assert.ok(bytes)
    return Buffer.from(bytes).toString()
  }
  return { host, alice, author, peer, write, read, submit, run, stdout }
}

const invocation = { args: args('upper'), stdinPath: '/input', inputPaths: { 'notes/🙂.txt': '/named' },
  outputs: { stdout: '/out', stderr: '/err', files: { 'notes/🙂.txt': '/copied' } } }
const state = app => app.query('wasm/filter', null)

test('Wasm reducer: real C command and atomic outputs agree across execute, trust and claims-only peers', async t => {
  const h = await harness(t)
  const { author } = h
  await h.write(author, '/input', 'hello Reducer\n')
  await h.write(author, '/named', 'named input 🙂\n')
  const first = await h.run(author, { name: 'filter', ...invocation, operationId: 'first-command' })
  assert.equal(first.result?.exitCode, 0, JSON.stringify(first))
  assert.equal(await h.stdout(author, first.result), 'HELLO REDUCER\n')
  assert.equal(await h.read(author, '/out'), 'HELLO REDUCER\n')
  assert.equal(await h.read(author, '/err'), '')
  assert.equal(await h.read(author, '/copied'), 'named input 🙂\n')
  const trustedSigners = new Set([Buffer.from(h.alice.publicKey).toString('hex')])
  const executor = await h.peer(createLogIdentity({ accountId: 'executor' }))
  const truster = await h.peer(createLogIdentity({ accountId: 'truster' }), { mode: 'trust', trustedSigners, threshold: 1 })
  const reader = await h.peer(createLogIdentity({ accountId: 'reader' }), { mode: 'claims-only', trustedSigners, threshold: 1 })
  for (const app of [executor, truster, reader]) {
    assert.notEqual(app.cas, author.cas, 'each peer has an independent store')
    assert.equal(app.session.interruptedFolds.size, 0)
    assert.deepEqual(await state(app), await state(author))
    assert.equal(await h.read(app, '/out'), 'HELLO REDUCER\n')
    assert.equal(await h.read(app, '/copied'), 'named input 🙂\n')
    assert.equal(await h.stdout(app, first.result), 'HELLO REDUCER\n', 'the result closure was actually published and hydrated')
  }

  // An unrelated write is ordered first, while the submitter still has the previous drive.
  const other = await h.peer()
  await h.write(other, '/unrelated', 'does not affect the invocation')
  const command = await h.submit(author, invocation, 'unrelated-reorder')
  assert.deepEqual(command.provisionalOutcomes.map(o => o.status), ['accepted', 'accepted'])
  assert.equal(command.fact.parts.filter(p => p.kind === 'assertion' && p.relation === 'claim').length, 1,
    'one signed fact carries the command, output publication and execution claim')
  const provisional = (await state(author)).results.at(-1).result
  await author.sync()
  for (const app of [executor, truster, reader]) await app.sync()
  assert.equal((await state(author)).results.at(-1).result.derivationRef, provisional.derivationRef)
  assert.equal(reader.session.interruptedFolds.size, 0, 'the original claim is reusable after an unrelated edit')
  for (const app of [executor, truster, reader]) assert.deepEqual(await state(app), await state(author))

  // A changed source is ordered first. The intent stays on the log; its captured bytes and key
  // change during fold, so execution/trust recompute and a claims-only reader waits for a new claim.
  await other.sync()
  await h.write(other, '/input', 'changed at the fold\n')
  const stale = await h.submit(author, invocation, 'stale-reorder')
  assert.deepEqual(stale.provisionalOutcomes.map(o => o.status), ['accepted', 'accepted'])
  const old = (await state(author)).results.at(-1).result
  assert.equal(await h.stdout(author, old), 'HELLO REDUCER\n')
  await author.sync()
  await truster.sync()
  await executor.sync()
  await reader.sync()
  const fresh = (await state(author)).results.at(-1).result
  assert.notEqual(fresh.derivationRef, old.derivationRef)
  assert.equal(await h.stdout(author, fresh), 'CHANGED AT THE FOLD\n')
  assert.equal(await h.read(author, '/out'), 'CHANGED AT THE FOLD\n')
  assert.match(reader.session.interruptedFolds.get('os')?.message ?? '', /DERIVATION_AWAITING_ATTESTATION/u)
  for (const app of [executor, truster]) assert.deepEqual(await state(app), await state(author))
  const attester = await h.peer(h.alice, { mode: 'execute' }, true)
  await attester.sync()
  await reader.sync()
  assert.equal(reader.session.interruptedFolds.size, 0)
  assert.deepEqual(await state(reader), await state(author))
  assert.equal(await h.read(reader, '/out'), 'CHANGED AT THE FOLD\n')
})

test('Wasm reducer: nonzero C exits are ordinary results; traps, fuel and publication failures are atomic', async t => {
  const h = await harness(t)
  const app = h.author
  const failure = await h.run(app, { name: 'filter', args: args('not-supported'), stdin: '',
    outputs: { stdout: '/empty', stderr: '/usage' }, operationId: 'nonzero' })
  assert.equal(failure.result?.exitCode, 64, JSON.stringify(failure))
  assert.equal(await h.read(app, '/empty'), '')
  assert.match(await h.read(app, '/usage'), /Usage: chronolog-filter/u)
  const before = await state(app)

  await h.write(app, '/blocked', 'parent is a file')
  const collision = await h.submit(app, { args: args('upper'), stdin: b64('hello'), outputs: { stdout: '/blocked/child' } }, 'collision')
  assert.ok(collision.provisionalOutcomes.some(o => o.status === 'rejected'), JSON.stringify(collision.provisionalOutcomes))
  await app.sync()
  assert.deepEqual(await state(app), before, 'a failed VFS part rolls the command state back too')
  assert.equal(await h.read(app, '/blocked'), 'parent is a file')
  assert.equal(await h.read(app, '/blocked/child'), null)

  await h.write(app, '/hard-output', 'preserve me')
  await bindWasmCommand(app, { name: 'lowfuel', wasmBytes: PROGRAM, limits: { maxFuel: 1 } })
  const hard = await h.run(app, { name: 'lowfuel', args: args('upper'), stdin: 'hello',
    outputs: { stdout: '/hard-output' }, operationId: 'hard-limit' })
  assert.equal(hard.result, null)
  assert.match(hard.code, /fuel/u)
  assert.equal(await app.query('wasm/lowfuel', null), null)
  assert.equal(await h.read(app, '/hard-output'), 'preserve me')

  assert.equal(WebAssembly.validate(TRAP), true)
  await bindWasmCommand(app, { name: 'trap', wasmBytes: TRAP })
  const trapped = await h.run(app, { name: 'trap', args: ['trap'],
    outputs: { stdout: '/hard-output' }, operationId: 'trapped' })
  assert.equal(trapped.result, null)
  assert.match(trapped.code, /trap/u)
  assert.equal(await app.query('wasm/trap', null), null)
  assert.equal(await h.read(app, '/hard-output'), 'preserve me')

  await bindWasmCommand(app, { name: 'publishcap', wasmBytes: PROGRAM, limits: { maxPublishBytes: 1 } })
  const cap = await h.run(app, { name: 'publishcap', args: args('upper'), stdin: 'hello',
    outputs: { stdout: '/hard-output' }, operationId: 'publish-limit' })
  assert.equal(cap.result, null)
  assert.equal(await app.query('wasm/publishcap', null), null)
  assert.equal(await h.read(app, '/hard-output'), 'preserve me')
})

test('Wasm reducer: canonical blob-backed source files and >64 KiB input survive a cold peer replay', async t => {
  const h = await harness(t)
  const app = h.author
  const input = Buffer.from('one two\n'.repeat(9000))
  const blob = await putBlobDag(app.cas, input, 'public')
  const written = await app.session.authorCommand({ domain: 'os', topic: 'vfs', command: 'writeFile',
    input: { command: 'writeFile', arguments: { path: '/blob-source', ref: 'cas:sha256-' + blob.hash, size: input.length } } })
  assert.equal(written.provisionalOutcome?.status, 'accepted')
  await app.sync()
  const result = await h.run(app, { name: 'filter', args: args('count'), stdinPath: '/blob-source',
    inputPaths: { 'source.txt': '/blob-source' }, outputs: { stdout: '/count', files: { 'source.txt': '/copy' } }, operationId: 'large-named-source' })
  assert.equal(result.result?.exitCode, 0, JSON.stringify(result))
  assert.deepEqual(JSON.parse(await h.read(app, '/count')), { bytes: input.length, lines: 9000, words: 18000 })
  assert.equal(await h.read(app, '/copy'), input.toString())
  const cold = await h.peer(createLogIdentity({ accountId: 'cold' }))
  assert.equal(cold.session.interruptedFolds.size, 0)
  assert.deepEqual(await state(cold), await state(app))
  assert.equal(await h.read(cold, '/copy'), input.toString())
})

test('Wasm reducer: the absolute drive byte budget includes the slash, independently of CAS guest keys', async t => {
  const h = await harness(t)
  const app = h.author
  const path = '/' + ['a', 'b', 'c', 'd'].map(letter => letter.repeat(255)).join('/')
  assert.equal(Buffer.byteLength(path), 1024)
  const result = await h.run(app, { name: 'filter', args: args('upper'), stdin: 'long path',
    outputs: { stdout: path }, operationId: 'long-drive' })
  assert.equal(result.result?.exitCode, 0, JSON.stringify(result))
  assert.equal(await h.read(app, path), 'LONG PATH')

  const part = '界'.repeat(85)
  const over = '/' + [part, part, part, '界'.repeat(84) + 'aa', 'z'].join('/')
  assert.equal(Buffer.byteLength(over), 1025)
  assert.ok(over.length < 512)
  const before = await state(app)
  const invalid = await h.submit(app, { args: args('upper'), stdinPath: path,
    outputs: { stdout: over } }, 'oversized-drive')
  assert.equal(invalid.provisionalOutcome?.reason, 'wasm:invalid_content')
  await app.sync()
  assert.deepEqual(await state(app), before)
  assert.equal(await h.read(app, over), null)
})

test('Wasm reducer: invalid requests, missing sources and private inputs cannot publish output', async t => {
  const h = await harness(t)
  const app = h.author
  await h.write(app, '/output', 'unchanged')
  await h.write(app, '/private', 'secret', { label: 'private' })
  const mkdir = await app.session.authorCommand({ domain: 'os', topic: 'vfs', command: 'mkdir',
    input: { command: 'mkdir', arguments: { path: '/directory' } } })
  assert.equal(mkdir.provisionalOutcome?.status, 'accepted')
  await app.sync()
  const requests = [
    [{ stdin: b64('x'), stdinPath: '/missing' }, /ambiguous_stdin/u],
    [{ stdinPath: '/missing' }, /input_not_file/u],
    [{ stdinPath: '/directory' }, /input_not_file/u],
    [{ stdinPath: '/private' }, /private_input_unsupported/u],
    [{ stdin: '!!!=' }, /invalid_content|invalid_stdin/u],
    [{ inputPaths: { '../escape': '/output' } }, /invalid_content/u],
    [{ outputs: { stdout: '/same', stderr: '/same/child' } }, /overlapping_outputs/u],
    [{ result: { exitCode: 0, stdoutRef: 'forged' } }, /invalid_input/u],
    [{ args: ['chronolog-filter', '--upper\0ignored'] }, /invalid_input/u],
  ]
  for (const [i, [fields, code]] of requests.entries()) {
    const written = await h.submit(app, { args: args('upper'), outputs: { stdout: '/output' }, ...fields }, 'invalid-' + i)
    assert.equal(written.provisionalOutcome?.status, 'rejected', JSON.stringify(written.provisionalOutcomes))
    assert.match(JSON.stringify(written.provisionalOutcomes), code)
    await app.sync()
    assert.equal(await state(app), null)
    assert.equal(await h.read(app, '/output'), 'unchanged')
  }
  await bindWasmCommand(app, { name: 'inputcap', wasmBytes: PROGRAM, limits: { maxInputBytes: 3 } })
  const tooLarge = await h.run(app, { name: 'inputcap', args: args('upper'), stdin: 'oversized', outputs: { stdout: '/output' } })
  assert.equal(tooLarge.result, null)
  assert.equal(await app.query('wasm/inputcap', null), null)
  assert.equal(await h.read(app, '/output'), 'unchanged')
})

test('Wasm reducer: the signed drive must match the binding before inputs or execution are read', async t => {
  const h = await harness(t)
  const app = h.author
  await h.write(app, '/output', 'unchanged')
  const base = { args: args('upper'), stdinPath: '/missing', outputs: { stdout: '/output' } }
  for (const [i, input] of [{ ...base, drive: 'other' }, base].entries()) {
    const written = await app.session.authorCommand({ domain: 'os', topic: 'wasm/filter', command: 'run',
      commandId: 'drive-mismatch-' + i, attest: true, input,
      more: [{ topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'wasm/filter' } } }] })
    assert.equal(written.provisionalOutcome?.status, 'rejected', JSON.stringify(written.provisionalOutcomes))
    assert.match(JSON.stringify(written.provisionalOutcomes), /wasm:drive_mismatch/u,
      'a mismatched or absent drive is refused before looking up the missing source')
    assert.equal(written.fact.parts.filter(part => part.kind === 'assertion' && part.relation === 'claim').length, 0)
    await app.sync()
    assert.equal(await state(app), null)
    assert.equal(await h.read(app, '/output'), 'unchanged')
  }
})

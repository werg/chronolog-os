// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { DerivationTable, QuickJsSandbox, readContinuationDescriptor } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { createTransactionalEffectSink, effectPayloadDigest } from '@chronolog/peer-session/effects'
import { bindReentryReceipts, installReentry, planReentry } from '../experiments/linux-reentry/kernel-reentry-adapter.mjs'
import { createAutomaticUserMachine, parseUserProbe } from '../experiments/linux-reentry/kernel-auto-host.mjs'
import receipts from '../experiments/linux-reentry/kernel-reentry-receipt.mjs'
import { putNativeCheckpoint } from '../experiments/linux-reentry/kernel-checkpoint-cas.mjs'
import { proveSignedReentry } from '../experiments/linux-reentry/kernel-reentry-proof.mjs'
import { nativeSnapshotFixture } from './native-snapshot-fixture.mjs'
import { quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'

// Typed `any`: each vendored package declares its own copy of the store class
const casStore = () => /** @type {any} */ (new ContentAddressedStore({ store: new MemoryBytesStore() }))
function fixture() {
  const config = nativeSnapshotFixture(), machine = createAutomaticUserMachine(config)
  const maxFuel = 1_000_000, quantumFuel = 17
  assert.equal(machine.advance({ maxFuel, quantumFuel: 65_545 }).status, 'suspended')
  const checkpoint = machine.snapshot(), { format, binding } = parseUserProbe(checkpoint)
  const acceptedSha256 = createHash('sha256').update(checkpoint).digest('hex')
  const anchor = { checkpoint, acceptedSha256, maxFuel, quantumFuel }
  assert.equal(machine.advance({ maxFuel, quantumFuel }).status, 'suspended')
  return { config, anchor, admission: { ...config, format, binding }, expected: machine.snapshot() }
}

test('a signed checkpoint resumption matches the retained instance, chain and a new trusting peer', async () => {
  const { config, anchor, admission, expected } = fixture()
  const successor = await putNativeCheckpoint(casStore(), expected, admission)
  const report = await proveSignedReentry(config, anchor, successor.ref)
  assert.equal(report.coldPeerExecutions, 1)
  assert.notEqual(report.stateRef, report.successorRef)
})

test('only the locally accepted checkpoint and its own cut may run', async () => {
  const { config, anchor } = fixture(), cas = casStore()
  const options = { ...anchor, topic: 'native-reentry', logId: 'a'.repeat(64) }
  await assert.rejects(installReentry(cas, config, { ...options, acceptedSha256: '0'.repeat(64) }), /Unaccepted/)
  const { fn, request, seedRef, runner } = await installReentry(cas, config, options)
  const descriptor = await readContinuationDescriptor(cas, fn)
  await assert.rejects(runner(cas, descriptor, { ...request.inputs, predecessor: request.inputs.stateRef }), /REENTRY_UNAUTHORIZED_CUT/)
  await assert.rejects(runner(cas, descriptor, { ...request.inputs, sequence: 2, predecessor: seedRef }), /REENTRY_UNAUTHORIZED_CUT/)
})

const topic = 'native-reentry', domain = 'public', destination = 'test:prefix-receipt'
async function openPrefix() {
  const { config, anchor } = fixture()
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity(), store = new MemoryBytesStore()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: identity,
    domains: [{ domain, isDefaultDomain: true, topics: [topic] }] })
  const cas = /** @type {any} */ (new ContentAddressedStore({ store })) // each vendored package declares its own copy of the class
  const installed = await installReentry(cas, config, { ...anchor, logId: genesis.logId,
    topic, maxTransitions: 3, notifyCompletion: true })
  const { fn, runner } = installed
  const sandbox = new QuickJsSandbox()
  const derive = /** @type {any} */ ({ policy: { mode: 'execute' }, continuationRunners: { [fn]: runner }, maxContinuationReplaySteps: 2 }) // the literal mode, in each package's own types
  const plan = new DerivationTable({ cas, sandbox, logId: genesis.logId, allowed: new Set([fn]), ...derive })
  const binding = await planReentry(installed, plan).finally(() => sandbox.dispose())
  const open = (overrides = {}) => LogApplicationSession.open({ genesis, identity, host, store, syncIntervalMs: 0,
    derive, ...overrides })
  const app = await open({ cas })
  try {
    await app.sync()
    assert.equal((await app.session.bindTopic({ topic, domain, ...binding })).ok, true)
    await app.sync()
    await bindReentryReceipts(app, binding, { domain, destinations: [destination] })
    return { app, open, binding, derive, installed, at: index => binding.config.requests[index].predecessor }
  } catch (error) { await app.close(); throw error }
}

// The releases the log's final prefix holds (a page that is not final carries none)
async function releasesOf(/** @type {LogApplicationSession} */ session) {
  const page = await session.effects().releases()
  assert.ok(page.kind === 'final', 'the effects page is not final: ' + JSON.stringify(page))
  return page.releases
}

async function issue(app, operationId, command, input, outcome = 'accepted') {
  const op = await app.submit({ operationId, attest: true, updates: [{ topic, command, input }] })
  await app.sync()
  const result = await op.finalized({ signal: AbortSignal.timeout(10_000) })
  assert.equal(result.outcome, outcome, operationId + ' settlement ' + JSON.stringify(result))
  return app.query(topic, null)
}

test('a cancellation at the live cut fences stale workers and produces no completion', async () => {
  const { app, at } = await openPrefix()
  try {
    const first = await issue(app, 'start', 'resume', { predecessor: at(0) })
    assert.equal(first.sequence, 1)
    assert.equal(first.completion, undefined, 'unfinished prefix emitted a receipt')
    await issue(app, 'late-cancel', 'cancel', { predecessor: at(0) }, 'rejected')
    const cancelled = await issue(app, 'stop', 'cancel', { predecessor: at(1) })
    assert.equal(cancelled.status, 'cancelled', 'cancellation did not fence worker')
    assert.equal(cancelled.stateRef, first.stateRef)
    assert.deepEqual(await issue(app, 'late-work', 'resume', { predecessor: at(1), through: 3 }, 'rejected'), cancelled)
    assert.equal(cancelled.completion, undefined)
    assert.deepEqual(await releasesOf(app), [])
  } finally { await app.close() }
})

test('a completed prefix has one settled receipt across retries, lost replies and a reopened device', async () => {
  const { app, open, at } = await openPrefix()
  const receiptStore = new MemoryBytesStore()
  const sink = session => createTransactionalEffectSink({ session, store: receiptStore, destination, initialState: 0,
    transition: (/** @type {any} */ count, /** @type {any} */ payload) => ({ state: count + 1, result: { saved: payload.stateRef } }) })
  let current = app
  try {
    await issue(app, 'start', 'resume', { predecessor: at(0) })
    const output = await issue(app, 'finish', 'resume', { predecessor: at(1), through: 3 })
    assert.equal(output.sequence, 3)
    const { id: effectId, payload } = output.completion
    assert.equal(payload.logId, app.logId)
    assert.equal(payload.stateRef, output.stateRef, 'receipt names wrong successor')
    assert.deepEqual(await issue(app, 'competing-result', 'resume', { predecessor: at(1), through: 3 }, 'rejected'), output)
    assert.equal((await app.effects().release(effectId)).kind, 'pending')
    const request = { effectId, destination, payloadDigest: effectPayloadDigest(payload) }
    for (const operationId of ['release', 'retry']) {
      const op = await app.effects().request(request, { operationId })
      await app.sync()
      const result = await op.finalized()
      assert.equal(result.outcome, 'accepted', JSON.stringify(result))
    }
    assert.deepEqual((await releasesOf(app)).map(item => item.record.effectId), [effectId])
    const ledger = sink(app)
    const lost = { contract: ledger.contract, lookup: r => ledger.lookup(r),
      async dispatch(r) { await ledger.dispatch(r); throw new Error('Lost reply after committing receipt') } }
    assert.deepEqual((await app.deliverEffects({ sink: lost })).records.map(r => r.status), ['outcomeUnknown'])
    assert.equal(await ledger.readState(), 1)
    await app.close()
    current = await open()
    await current.caughtUp()
    const resumed = sink(current)
    assert.deepEqual((await current.deliverEffects({ sink: resumed })).records.map(r => r.status), ['completed'])
    assert.deepEqual((await current.deliverEffects({ sink: resumed })).records, [])
    assert.equal(await resumed.readState(), 1)
  } finally { await current.close() }
})

test('a checkpoint reader rebuilds only the requested prefix and its receipt stays on the original log', async () => {
  const { app, open, at, derive, installed, binding } = await openPrefix()
  const executions = []
  let peer, sibling
  try {
    await issue(app, 'first', 'resume', { predecessor: at(0) })
    const [checkpoint] = await app.publishCheckpoint(domain)
    assert.ok(checkpoint)
    const output = await issue(app, 'remaining', 'resume', { predecessor: at(1), through: 3 })
    peer = await open({ store: new MemoryBytesStore(), identity: createLogIdentity(),
      derive: { ...derive, maxContinuationReplaySteps: 1, continuationRunners: {
        [installed.fn]: async (cas, descriptor, inputs) => {
          const result = await installed.runner(cas, descriptor, inputs)
          executions.push(result.sequence)
          return result
        },
      } } })
    await peer.caughtUp()
    assert.equal(peer.session.checkpointBaseOf(domain)?.throughMs, checkpoint.throughMs)
    assert.deepEqual([...peer.session.interruptedFolds], [])
    assert.deepEqual(await peer.query(topic, null), output)
    assert.deepEqual(executions, [1, 2, 3])

    // Even an administrator copying the settled app state to a different log
    // cannot use the original receipt as a new delivery intention.
    const identity = createLogIdentity()
    const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
    const genesis = await createLog(host, { finality: quickSettlement(host), creator: identity,
      domains: [{ domain, isDefaultDomain: true, topics: [topic] }] })
    sibling = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(),
      cas: app.cas, syncIntervalMs: 0, derive })
    await sibling.sync()
    assert.equal((await sibling.session.bindTopic({ domain, topic, ...binding, initialState: output })).ok, true)
    await sibling.sync()
    await assert.rejects(bindReentryReceipts(sibling, binding, { domain, destinations: [destination] }))
    const copy = { ...binding, config: { ...binding.config, logId: sibling.logId } }
    await bindReentryReceipts(sibling, copy, { domain, destinations: [destination] })
    const effectId = output.completion.id
    const query = { query: 'intention', arguments: { effectId } }
    assert.deepEqual(await app.query(topic + '/receipts', query), output.completion)
    assert.equal(await sibling.query(topic + '/receipts', query), null)
    const release = await sibling.effects().request({ effectId, destination,
      payloadDigest: effectPayloadDigest(output.completion.payload) }, { operationId: 'copied-release' })
    await sibling.sync()
    assert.match(present((await release.finalized()).rejectionCode), /effect_intention_missing/)
    assert.deepEqual(await releasesOf(sibling), [])
  } finally { await Promise.all([app.close(), peer?.close(), sibling?.close()]) }
})

test('a receipt that names another output or another step is not released', () => {
  const config = { logId: 'log', topic: 'vm', definition: 'program', maxTransitions: 3 }
  const state = { definition: 'program', sequence: 3, stateRef: 'post', predecessor: 'prior' }
  const read = changed => receipts.query(null, { query: 'intention', arguments: { effectId: 'r' } }, { config, logId: 'log',
    topic: () => ({ ...state, status: 'runnable', completion: { id: 'r', topic: 'vm', payload: { ...state, logId: 'log', ...changed } } }) })
  assert.ok(read({}))
  assert.equal(read({ stateRef: 'another output' }), null)
  assert.equal(read({ sequence: 2 }), null)
})

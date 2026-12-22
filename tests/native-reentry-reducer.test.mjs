// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef } from '@chronolog/records'
import { continuationRequest, DerivationTable, putContinuationSeed, QuickJsSandbox, readContinuationDescriptor } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { createTransactionalEffectSink, effectPayloadDigest } from '@chronolog/peer-session/effects'
import { bindReentryReceipts, installReentry, planReentry } from '../experiments/linux-reentry/kernel-reentry-adapter.mjs'
import { createAutomaticUserMachine, parseUserProbe } from '../experiments/linux-reentry/kernel-auto-host.mjs'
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

test('a correctly encoded seed with different authority cannot consume the same native checkpoint', async () => {
  const { config, anchor } = fixture(), cas = casStore()
  const policy = { ...anchor, topic: 'native-reentry', logId: 'a'.repeat(64) }
  await assert.rejects(installReentry(cas, config, { ...policy, acceptedSha256: '0'.repeat(64) }), /Unaccepted/)
  const installing = installReentry(cas, config, policy)
  config.boot.maximumPages++
  config.programs.kernel.bytes.fill(0)
  const { fn, definition, request, seedRef, acceptSeed, runner } = await installing
  const descriptor = await readContinuationDescriptor(cas, fn)
  const seed = JSON.parse(new TextDecoder().decode((await cas.get(parseCasRef(seedRef), 'public')).bytes))
  const other = { ...seed, authorityRef: descriptor.program }
  const alternate = await putContinuationSeed(cas, other)
  const forged = continuationRequest(definition, { ...other, ref: alternate })
  assert.equal(await acceptSeed(other), false)
  const sandbox = new QuickJsSandbox()
  try {
    const table = new DerivationTable({ cas, sandbox, allowed: new Set([fn]), logId: policy.logId,
      policy: { mode: 'execute' }, continuationRunners: { [fn]: runner } })
    await assert.rejects(table.verifyRequest(forged), /REENTRY_UNAUTHORIZED_CUT/)
    assert.equal(table.known(forged), undefined)
  } finally { sandbox.dispose() }
  await assert.rejects(runner(cas, { ...descriptor, maxFuel: 5 }, request.inputs), /Unexpected native execution descriptor/)
  const actual = await runner(cas, descriptor, request.inputs)
  assert.equal(actual.predecessor, seedRef)
  assert.equal(actual.status, 'runnable')
})

test('distinct accepted checkpoints of the same machine can be registered side by side', async () => {
  const { config, anchor, expected } = fixture(), cas = casStore()
  const first = { ...anchor, topic: 'native-reentry', logId: 'b'.repeat(64) }
  const second = { ...first, checkpoint: expected, acceptedSha256: createHash('sha256').update(expected).digest('hex') }
  const a = await installReentry(cas, config, first)
  const b = await installReentry(cas, config, second)
  assert.notEqual(a.fn, b.fn)
  assert.notEqual(a.seedRef, b.seedRef)
  await assert.rejects(a.runner(cas, await readContinuationDescriptor(cas, a.fn), b.request.inputs), /REENTRY_UNAUTHORIZED_CUT/)
})

test('one signed fact adopts three independently replayed transitions from the exact cut', async () => {
  const { config, anchor, admission, expected } = fixture()
  const first = await putNativeCheckpoint(casStore(), expected, admission)
  const machine = createAutomaticUserMachine(config, anchor.checkpoint)
  const digests = Array.from({ length: 3 }, () => {
    assert.equal(machine.advance(anchor).status, 'suspended')
    return createHash('sha256').update(machine.snapshot()).digest('hex')
  })
  const proof = await proveSignedReentry(config, { ...anchor, maxTransitions: 3 }, first.ref, digests)
  assert.equal(proof.coldPeerExecutions, 3)
  assert.deepEqual(proof.steps.map(step => step.successorSha256), digests)
  assert.equal(new Set(proof.steps.map(step => step.stepRef)).size, 3)
})

test('the descriptor binds its horizon, the original seed and the exact log', async () => {
  const { config, anchor } = fixture(), cas = casStore()
  const options = { ...anchor, logId: 'a'.repeat(64), topic: 'native-reentry', maxTransitions: 2 }
  for (const maxTransitions of [0, -1, 1.5, 9, Infinity]) {
    await assert.rejects(installReentry(cas, config, { ...options, maxTransitions }), /transition limit/)
  }
  const local = await installReentry(cas, config, options)
  for (const change of [{ maxTransitions: 1 }, { logId: 'b'.repeat(64) }, { notifyCompletion: true }]) {
    assert.notEqual((await installReentry(cas, config, { ...options, ...change })).fn, local.fn)
  }
  const sandbox = new QuickJsSandbox()
  try {
    const table = new DerivationTable({ cas, sandbox, logId: options.logId, allowed: new Set([local.fn]),
      policy: { mode: 'execute' }, continuationRunners: { [local.fn]: local.runner } })
    await assert.rejects(planReentry(local, table, AbortSignal.abort()), { name: 'AbortError' })
    assert.equal(table.known(local.request), undefined)
    const binding = await planReentry(local, table)
    const second = { fn: local.fn, inputs: binding.config.requests[1], context: null }
    const seed = JSON.parse(new TextDecoder().decode((await cas.get(parseCasRef(local.seedRef), 'public')).bytes))
    const alternate = { ...seed, sequence: 1, stateRef: second.inputs.stateRef }
    const other = await putContinuationSeed(cas, alternate)
    await assert.rejects(table.resolve(continuationRequest(local.definition, { ...alternate, ref: other })),
      /REENTRY_UNAUTHORIZED_CUT/)
    const last = present(await table.verifyRequest(second))
    const third = continuationRequest(local.definition, { .../** @type {any} */ (last.output), ref: last.continuationStepRef })
    await assert.rejects(table.resolve(third), /REENTRY_UNAUTHORIZED_CUT/)
    assert.equal(table.known(third), undefined)
  } finally { sandbox.dispose() }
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

// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef } from '@chronolog/records'
import { continuationRequest, DerivationTable, putContinuationSeed, QuickJsSandbox, readContinuationDescriptor } from '@chronolog/materializer'
import { installReentry } from '../experiments/linux-reentry/kernel-reentry-adapter.mjs'
import { createAutomaticUserMachine, parseUserProbe } from '../experiments/linux-reentry/kernel-auto-host.mjs'
import { putNativeCheckpoint } from '../experiments/linux-reentry/kernel-checkpoint-cas.mjs'
import { proveSignedReentry } from '../experiments/linux-reentry/kernel-reentry-proof.mjs'
import { nativeSnapshotFixture } from './native-snapshot-fixture.mjs'

const casStore = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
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

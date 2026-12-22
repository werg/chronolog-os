// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ContentAddressedStore, MemoryBytesStore, CasMissingNodeError, casRef, parseCasRef, blobDagIndex,
} from '@chronolog/records'
import { putLinuxState, readLinuxState } from '../experiments/linux-wasm/kernel-step-state.mjs'
import { bindLinuxPrefix } from '../experiments/linux-wasm/kernel-step.mjs'
import { CONTINUATION_PROFILE, QuickJsSandbox, readContinuationDescriptor } from '@chronolog/materializer'
import { extractClaimAssertions } from '@chronolog/derivations'
import { createLog, createLogIdentity, LogService, LogSession } from '@chronolog/peer-session'
import { quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'

// Typed `any`: each vendored package declares its own copy of the store class
const store = () => /** @type {any} */ (new ContentAddressedStore({ store: new MemoryBytesStore() }))
const encode = value => Buffer.from(JSON.stringify(value))
const page = 65536

test('Linux snapshots keep binary pages aligned across trace growth and direct memory writes', async () => {
  const cas = store()
  const machine = casRef(await cas.put(encode('machine'), [], 'public'))
  const bytes = Buffer.alloc(page * 3, 3)
  bytes.fill(1, 0, page)
  const image = trace => JSON.stringify({ trace, memories: [{ bytes: bytes.toString('base64') }],
    stack: Buffer.alloc(page, 4).toString('base64'), staging: '', entry: 'λ' })
  const before = image('a')
  const a = await putLinuxState(cas, machine, before)
  bytes[page + 13]++
  const after = image('a'.repeat(80000))
  const b = await putLinuxState(cas, machine, after)
  const pages = async ref => {
    const node = await cas.get(parseCasRef(ref), 'public')
    const parts = JSON.parse(Buffer.from(node.bytes).toString('utf8')).parts
    const index = present(await blobDagIndex(cas, parts[1][2], 'public'))
    return index.leaves.map(leaf => leaf.hash)
  }
  const [original, changed] = await Promise.all([pages(a), pages(b)])
  assert.deepEqual(changed.map((hash, i) => hash === original[i]), [true, false, true])
  assert.equal((await readLinuxState(cas, machine, a)).text, before)
  assert.equal((await readLinuxState(cas, machine, b)).text, after)
  await assert.rejects(readLinuxState(store(), machine, b), CasMissingNodeError)
})

test('Linux checkpoint admission rejects missing links, wrong machine, expanded parts and forged digest', async () => {
  const cas = store()
  const machine = casRef(await cas.put(encode('machine'), [], 'public'))
  const ref = await putLinuxState(cas, machine, JSON.stringify({ stack: 'AAAA' }))
  const root = await cas.get(parseCasRef(ref), 'public')
  const record = JSON.parse(Buffer.from(root.bytes).toString('utf8'))
  const reject = async (value, links, message) => {
    const forged = casRef(await cas.put(encode(value), links, 'public'))
    await assert.rejects(readLinuxState(cas, machine, forged), message)
  }
  await assert.rejects(readLinuxState(cas, ref, ref), /identity mismatch/)
  await reject(record, [parseCasRef(machine)], /links differ/)
  await reject({ ...record, sha256: '0'.repeat(64) }, root.links, /digest mismatch/)
  record.parts[1][1] = 1024 * 1024
  await reject(record, root.links, /exceeds envelope/)
})

test('signed Linux runTo prefixes replay independently from boot under the current continuation profile', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity(), domain = 'os', topic = 'linux'
  const { logId, domains } = await createLog(host, { finality: quickSettlement(host), creator: identity,
    domains: [{ domain, isDefaultDomain: true, topics: [topic] }] })
  const install = cas => bindLinuxPrefix(cas, { logId, topic, initial: '{"step":0}', epochNs: 0n,
    quantumFuel: 17, maxSteps: 3, limits: { maxFuel: 1000, maxMemoryBytes: page }, refs: {},
    advance(/** @type {{ text?: any }} */ { text }, sequence) {
      assert.equal(JSON.parse(text).step + 1, sequence)
      return { text: JSON.stringify({ step: sequence }), status: 'runnable' }
    } })
  const session = (cas, signer, continuationRunners) => {
    // each vendored package declares its own copy of the sandbox types
    const sandbox = /** @type {any} */ (new QuickJsSandbox())
    t.after(() => sandbox.dispose())
    return new LogSession({ logId, identity: signer, host, domains,
      modules: { cas, sandbox, derive: { policy: { mode: 'execute' }, continuationRunners } } })
  }
  const cas = store(), machine = await install(cas)
  const writer = session(cas, identity, machine.continuationRunners)
  await writer.bootFromHost()
  const binding = await machine.planBinding()
  const runner = machine.continuationRunners[machine.descriptor]
  const descriptor = await readContinuationDescriptor(cas, machine.descriptor)
  const [one, two, three] = binding.config.requests
  await assert.rejects(runner(cas, descriptor, { ...one, predecessor: machine.seed }), /Unapproved Linux boot seed/)
  await assert.rejects(runner(cas, descriptor, { ...two, predecessor: one.predecessor }), /Unapproved Linux predecessor/)
  await assert.rejects(runner(cas, descriptor, { ...three, predecessor: two.predecessor }), /Unapproved Linux predecessor/)
  await assert.rejects(runner(cas, descriptor, { ...two, stateRef: machine.seed }), /Unapproved Linux predecessor/)
  await assert.rejects(runner(cas, descriptor, { ...one, sequence: 4 }), /Unexpected Linux cut/)
  const bound = await writer.bindTopic({ domain, topic, ...binding })
  assert.equal(bound.ok, true, JSON.stringify(bound))
  await writer.syncWithHost()
  const submit = async (target, predecessor) => {
    const commandId = 'step-' + target + '-' + predecessor.slice(-12)
    const op = await writer.authorCommand({ domain, topic, command: 'runTo', commandId, input: { target, predecessor }, attest: true })
    await writer.syncWithHost()
    return op
  }
  const first = await submit(2, machine.seed)
  assert.deepEqual(extractClaimAssertions(first.fact).map(item => item.runtime), [CONTINUATION_PROFILE, CONTINUATION_PROFILE])
  const prefix = await writer.query(domain, topic, null)
  assert.equal(prefix.step, 2)
  const stale = await submit(3, machine.seed)
  assert.ok(stale.provisionalOutcomes.some(item => item.reason === 'linux:stale_predecessor'))
  const invalid = await submit(4, prefix.resultRef)
  assert.ok(invalid.provisionalOutcomes.some(item => item.reason === 'linux:invalid_target'))
  assert.deepEqual(await writer.query(domain, topic, null), prefix)
  const next = await submit(3, prefix.resultRef)
  assert.deepEqual(extractClaimAssertions(next.fact).map(item => item.runtime), [CONTINUATION_PROFILE])
  const final = await writer.query(domain, topic, null)
  const fresh = store(), verifier = await install(fresh)
  assert.equal(await fresh.get(parseCasRef(final.resultRef), 'public'), null)
  await assert.rejects(verifier.verifyPrefix(final.steps.slice(1)), /Discontinuous/)
  await assert.rejects(verifier.verifyPrefix([{ ...final.steps[0], continuationRef: machine.seed }]), /invocation changed/)
  await assert.rejects(verifier.verifyPrefix([{ ...final.steps[0], resultRef: machine.seed }]), /output changed/)
  assert.equal(await verifier.verifyPrefix(final.steps), final.resultRef)
  const calls = []
  const reader = session(store(), createLogIdentity(), { [machine.descriptor]: async (...args) => {
    const output = await verifier.continuationRunners[machine.descriptor](...args)
    calls.push(output.stateRef)
    return output
  } })
  await reader.bootFromHost()
  assert.equal(reader.interruptedFolds.size, 0, reader.interruptedFolds.get(domain)?.message)
  assert.deepEqual(await reader.query(domain, topic, null), final)
  assert.deepEqual(calls, final.steps.map(step => step.resultRef))
})

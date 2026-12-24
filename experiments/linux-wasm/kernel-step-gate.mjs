// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { QuickJsSandbox, CONTINUATION_PROFILE } from '@chronolog/materializer'
import { claimsIn } from '@chronolog/derivations'
import { blobDagIndex, ContentAddressedStore, MemoryBytesStore, parseCasRef } from '@chronolog/records'
import { createLog, createLogIdentity, LogService, LogSession } from '@chronolog/peer-session'
import { prepareAutomaticUserProbe } from './kernel-auto-transform.mjs'
import { automaticUserConfiguration } from './kernel-auto-config.mjs'
import { parseUserProbe } from './kernel-auto-host.mjs'
import { readLinuxState } from './kernel-step-state.mjs'
import { installLinuxStep } from './kernel-step.mjs'

const { values } = parseArgs({ options: { work: { type: 'string' }, chronolog: { type: 'string' } } })
assert.ok(values.work && values.chronolog, '--work and --chronolog are required')
const work = resolve(values.work)
const root = resolve(values.chronolog)
const evidence = join(work, 'kernel-step-result.json')
await rm(evidence, { force: true })
const prepared = await prepareAutomaticUserProbe(work, join(root, 'node_modules/binaryen/index.js'),
  join(root, 'tools/prototypes/compile-native-wasm-continuation.ts'), { fixture: 'signal', cacheOnly: true })
const meterPath = join(root, 'tools/prototypes/continuation-work.mjs')
const { createInterruptWorkMeter } = await import(pathToFileURL(meterPath).href)
const execution = {
  createMeter: createInterruptWorkMeter,
  implementationSha256: createHash('sha256').update(await readFile(meterPath)).digest('hex'),
  policy: { fuelPolicy: 'per-transition', maxFuel: 1_000_000_000, taskSliceFuel: 50_000, maxCounterBytes: 32, maxTasks: 128 },
  preemptExport: 'interrupt_user', signalCallbacks: true,
  userInterruptABI: { runningCpuOffset: 16, execCountOffset: 32, inUserContextOffset: 36 },
  userWorkFrontiers: [100_175, 400_000, 500_000],
}
const config = await automaticUserConfiguration(prepared, work, execution,
  { bootTaskAddress: null, guestSliceFuel: execution.policy.taskSliceFuel })
/** @returns {any} each vendored package declares its own copy of the class */
const store = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
const cas = store()
const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
const identity = createLogIdentity()
const domain = 'os', topic = 'linux'
const genesis = await createLog(host, { creator: identity, creatorAccountId: 'operator',
  domains: [{ domain, isDefaultDomain: true, topics: [topic] }] })
const install = cas => installLinuxStep(cas, config, { logId: genesis.logId, topic, quantumFuel: 900_000_000, maxSteps: 3 })
const machine = await install(cas)
// each vendored package declares its own copy of the sandbox class
const sandbox = /** @type {any} */ (new QuickJsSandbox())
const session = new LogSession({ logId: genesis.logId, identity, host, domains: genesis.domains,
  modules: { cas, sandbox, derive: { policy: { mode: 'execute' }, continuationRunners: machine.continuationRunners } } })
try {
  await session.bootFromHost()
  const bound = await session.bindTopic({ domain, topic, ...await machine.planBinding() })
  assert.equal(bound.ok, true, JSON.stringify(bound))
  await session.syncWithHost()
  const submit = (target, predecessor) => session.authorCommand({ domain, topic, command: 'runTo',
    request: { id: 'linux-' + target + '-' + predecessor.slice(-12) }, input: { target, predecessor }, attest: true })
  const written = await submit(2, machine.seed)
  assert.ok(written.provisionalOutcomes.every(item => item.status === 'accepted'), JSON.stringify(written.provisionalOutcomes))
  assert.deepEqual(claimsIn(/** @type {any} */ (written.entry)).map(item => item.runtime),
    [CONTINUATION_PROFILE, CONTINUATION_PROFILE])
  await session.syncWithHost()
  const result = await session.query(domain, topic, null)
  assert.equal(result?.step, 2)
  assert.equal(result.steps.length, 2)
  assert.equal(result.steps[0].predecessor, machine.seed)
  assert.equal(result.steps[1].predecessor, result.steps[0].resultRef)
  assert.equal(result.steps[1].resultRef, result.resultRef)
  const bad = await submit(3, machine.seed)
  assert.ok(bad.provisionalOutcomes.some(item => item.reason === 'linux:stale_predecessor'), JSON.stringify(bad.provisionalOutcomes))
  const tooFar = await submit(4, result.resultRef)
  assert.ok(tooFar.provisionalOutcomes.some(item => item.reason === 'linux:invalid_target'), JSON.stringify(tooFar.provisionalOutcomes))
  await session.syncWithHost()
  assert.deepEqual(await session.query(domain, topic, null), result)
  const continued = await submit(3, result.resultRef)
  assert.ok(continued.provisionalOutcomes.every(item => item.status === 'accepted'), JSON.stringify(continued.provisionalOutcomes))
  assert.deepEqual(claimsIn(/** @type {any} */ (continued.entry)).map(item => item.runtime), [CONTINUATION_PROFILE])
  await session.syncWithHost()
  const final = await session.query(domain, topic, null)
  assert.equal(final.step, 3)
  assert.deepEqual(final.steps.slice(0, 2), result.steps)
  assert.equal(final.steps[2].predecessor, result.resultRef)
  const observe = async ref => {
    const { text } = await readLinuxState(cas, machine.descriptor, ref)
    const { host, tasks } = parseUserProbe(text)
    return { bytes: Buffer.byteLength(text), userFuel: String(host.frontiers.lastPollFuel),
      signals: tasks.flatMap(t => t.frames.filter(f => f.descriptor.kind === 'signal').map(f => f.descriptor.sig)),
      returns: host.trace.filter(item => item.kind === 'signal-return').map(item => item.sig) }
  }
  const first = await observe(result.steps[0].resultRef)
  const second = await observe(result.resultRef)
  const third = await observe(final.resultRef)
  assert.ok(BigInt(third.userFuel) >= 500_000n)
  assert.deepEqual(first.signals, [14, 10])
  assert.deepEqual(second.returns, [10, 14])
  const binaryPages = async ref => {
    const state = await cas.get(parseCasRef(ref), 'public')
    assert.ok(state, `no checkpoint manifest ${ref}`)
    const leaves = []
    for (const [kind, , hash] of JSON.parse(new TextDecoder().decode(state.bytes)).parts) {
      if (kind === 'binary') {
        const index = await blobDagIndex(cas, hash, 'public')
        assert.ok(index, `no index of ${hash}`)
        leaves.push(...index.leaves)
      }
    }
    return leaves
  }
  const before = await binaryPages(result.steps[0].resultRef)
  const after = await binaryPages(result.resultRef)
  const old = new Set(before.map(page => page.hash))
  const shared = after.filter(page => old.has(page.hash))
  assert.ok(shared.length > 0 && shared.length < after.length)
  const binaryReuse = { pages: after.length, presentInPredecessor: shared.length,
    reusedBytes: shared.reduce((total, page) => total + page.bytes, 0) }
  const independent = store()
  const verifier = await install(independent)
  assert.equal(verifier.seed, machine.seed)
  assert.equal(await independent.get(parseCasRef(final.resultRef), 'public'), null)
  await assert.rejects(verifier.verifyPrefix(result.steps.slice(1)), /Discontinuous/)
  assert.equal(await verifier.verifyPrefix(final.steps), final.resultRef)
  // A new replica has the audited implementation but no local content or
  // answer cache. The signed executions cannot stand in for its own fold.
  const calls = []
  const coldSandbox = /** @type {any} */ (new QuickJsSandbox()) // as above
  try {
    const cold = new LogSession({ logId: genesis.logId, host, domains: genesis.domains,
      identity: createLogIdentity(), modules: { cas: store(), sandbox: coldSandbox,
        derive: { policy: { mode: 'execute' }, continuationRunners: {
          [machine.descriptor]: async (...args) => {
            const output = await verifier.continuationRunners[machine.descriptor](...args)
            calls.push(output.stateRef)
            return output
          },
        } } } })
    await cold.bootFromHost()
    assert.equal(cold.interruptedFolds.size, 0, cold.interruptedFolds.get(domain)?.message)
    assert.deepEqual(await cold.query(domain, topic, null), final)
    assert.deepEqual(calls, final.steps.map(item => item.resultRef))
  } finally { coldSandbox.dispose() }
  const report = { format: 'chronolog-wasm-linux-reducer-proof/v2', descriptor: machine.descriptor, seed: machine.seed,
    steps: final.steps, first, second, third, binaryReuse, freshReplay: true, stalePredecessorRejected: true,
    invalidTargetRejected: true, skippedPredecessorRejected: true, coldPeerExecutions: calls.length }
  await writeFile(evidence, JSON.stringify(report, null, 2) + '\n')
  console.log(report)
} finally {
  sandbox.dispose()
}

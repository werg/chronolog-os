// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { CONTINUATION_PROFILE, ContinuationChain, DerivationTable, QuickJsSandbox } from '@chronolog/materializer'
import { claimsIn } from '@chronolog/derivations'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef } from '@chronolog/records'
import { createLog, createLogIdentity, LogService, LogSession } from '@chronolog/peer-session'
import { installReentry, planReentry } from './kernel-reentry-adapter.mjs'

/** @returns {any} each vendored package declares its own copy of the class */
const emptyCas = () => new ContentAddressedStore({ store: new MemoryBytesStore() })

// The same evidence check runs against a small Asyncify regression in normal
// tests and both source-built Linux fixtures in the dedicated reentry lane.
export async function proveSignedReentry(configuration, anchor, expectedRef, retainedDigests = []) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity(), domain = 'public', topic = 'native-reentry'
  const genesis = await createLog(host, { creator: identity,
    domains: [{ domain, isDefaultDomain: true, topics: [topic] }] })
  const { logId, domains } = genesis
  const install = cas => installReentry(cas, configuration, { ...anchor, logId, topic })
  const cas = emptyCas(), local = await install(cas)
  const { fn, seedRef, request } = local
  // each vendored package declares its own copy of the sandbox class
  const sandbox = /** @type {any} */ (new QuickJsSandbox()), coldSandbox = /** @type {any} */ (new QuickJsSandbox())
  try {
    // Precompute an immutable schedule without giving the signing session the
    // planner's answer cache. Each replica must still check every interior edge.
    const planner = new DerivationTable({ cas, sandbox, logId, allowed: new Set([fn]),
      policy: { mode: 'execute' }, continuationRunners: { [fn]: local.runner } })
    const binding = await planReentry(local, planner)
    const maxTransitions = binding.config.requests.length
    assert.ok(retainedDigests.length === maxTransitions || (maxTransitions === 1 && !retainedDigests.length))
    const writer = new LogSession({ logId, host, identity, domains,
      modules: { cas, sandbox, derive: { policy: { mode: 'execute' }, continuationRunners: { [fn]: local.runner } } } })
    await writer.bootFromHost()
    const bound = await writer.bindTopic({ domain, topic, ...binding })
    assert.equal(bound.ok, true, JSON.stringify(bound))
    await writer.syncWithHost()
    const submit = (commandId, input) => writer.authorCommand({ domain, topic, command: 'resume', request: { id: commandId }, input, attest: true })
    const refused = async (commandId, input) => {
      const result = await submit(commandId, input)
      assert.ok(result.provisionalOutcomes.some(item => item.reason === 'reentry:stale_or_invalid_command'))
      assert.equal(claimsIn(/** @type {any} */ (result.entry)).length, 0)
    }
    await refused('changed-cut', { predecessor: request.inputs.stateRef })
    await refused('supplied-image', { predecessor: seedRef, stateRef: request.inputs.stateRef })
    await refused('past-end', { predecessor: seedRef, through: maxTransitions + 1 })
    await refused('empty-prefix', { predecessor: seedRef, through: 0 })
    if (maxTransitions > 1) await refused('skipped-edge', { predecessor: binding.config.requests[1].predecessor })
    const written = await submit('resume', { predecessor: seedRef, through: maxTransitions })
    assert.ok(written.provisionalOutcomes.some(item => item.status === 'accepted'), JSON.stringify(written.provisionalOutcomes))
    const claims = claimsIn(/** @type {any} */ (written.entry))
    assert.equal(claims.length, maxTransitions)
    assert.ok(claims.every(claim => claim.runtime === CONTINUATION_PROFILE))
    await writer.syncWithHost()
    const output = await writer.query(domain, topic, null)
    assert.equal(output.predecessor, binding.config.requests.at(-1).predecessor)
    assert.equal(output.sequence, maxTransitions)
    if (maxTransitions < local.maxTransitions) assert.equal(output.status, 'terminated')
    assert.equal(output.intentionsRef, null)
    await refused('already-resumed', { predecessor: seedRef })
    await writer.syncWithHost()
    assert.deepEqual(await writer.query(domain, topic, null), output)

    // The verifier starts without the writer's result or answer cache.
    const fresh = emptyCas(), verifier = await install(fresh)
    assert.equal(verifier.seedRef, seedRef)
    assert.equal(await fresh.get(parseCasRef(expectedRef), 'public'), null)
    const table = new DerivationTable({ cas: fresh, sandbox: coldSandbox, logId, allowed: new Set([fn]),
      policy: { mode: 'execute' }, continuationRunners: { [fn]: verifier.runner } })
    const chain = await ContinuationChain.open({ cas: fresh, table, definition: verifier.definition,
      seedRef, acceptSeed: verifier.acceptSeed })
    const steps = []
    for (const inputs of binding.config.requests) {
      assert.equal(chain.frontier.ref, inputs.predecessor)
      const step = await chain.advance({ target: inputs.sequence, maxTransitions: 1 })
      const answer = table.known({ fn, inputs, context: null })
      assert.ok(answer, 'the advanced step has no known answer')
      if (step.sequence === 1) assert.equal(step.stateRef, expectedRef)
      assert.equal(answer.basis, 'executed')
      assert.equal(answer.continuationStepRef, step.ref)
      const verifiedStep = await fresh.get(parseCasRef(step.ref), 'public')
      assert.ok(verifiedStep)
      assert.deepEqual(await cas.get(parseCasRef(step.ref), 'public'), verifiedStep)
      const manifest = await fresh.get(parseCasRef(step.stateRef), 'public')
      const digest = JSON.parse(new TextDecoder().decode(manifest.bytes)).snapshotSha256
      if (retainedDigests.length) assert.equal(digest, retainedDigests[step.sequence - 1])
      const claim = claims.find(item => item.outputRoot === answer.outputRoot)
      assert.ok(claim, 'Missing signed claim for step ' + step.sequence)
      assert.equal(answer.readsRoot, /** @type {any} */ (claim.context).reads) // the claim's context is declared `unknown`
      if (step.sequence === maxTransitions) assert.deepEqual(answer.output, output)
      steps.push({ sequence: step.sequence, status: step.status, successorRef: step.stateRef, successorSha256: digest,
        outputRef: answer.outputRoot, readsRef: answer.readsRoot, stepRef: step.ref })
    }

    // Even a reader explicitly trusting the signer has to execute locally.
    let executions = 0
    const cold = emptyCas()
    const reader = new LogSession({ logId, host, domains, identity: createLogIdentity(),
      modules: { cas: cold, sandbox: coldSandbox, derive: {
        policy: { mode: 'trust', trustedSigners: new Set([identity.id]), threshold: 1 },
        continuationRunners: { [fn]: async (...args) => {
          const result = await verifier.runner(...args)
          executions++
          return result
        } },
      } } })
    await reader.bootFromHost()
    assert.equal(reader.interruptedFolds.size, 0, reader.interruptedFolds.get(domain)?.message)
    assert.deepEqual(await reader.query(domain, topic, null), output)
    assert.equal(executions, maxTransitions)
    for (const { stepRef } of steps) {
      const key = parseCasRef(stepRef)
      assert.deepEqual(await cold.get(key, 'public'), await fresh.get(key, 'public'))
    }
    return { logId, descriptor: fn, seedRef, stateRef: request.inputs.stateRef,
      ...steps.at(-1), steps, coldPeerExecutions: executions }
  } finally {
    sandbox.dispose()
    coldSandbox.dispose()
  }
}

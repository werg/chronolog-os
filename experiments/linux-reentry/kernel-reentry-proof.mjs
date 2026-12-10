// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { CONTINUATION_PROFILE, ContinuationChain, DerivationTable, QuickJsSandbox } from '@chronolog/materializer'
import { extractClaimAssertions } from '@chronolog/derivations'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef } from '@chronolog/records'
import { createLog, createLogIdentity, LogService, LogSession } from '@chronolog/peer-session'
import { installReentry } from './kernel-reentry-adapter.mjs'

const emptyCas = () => new ContentAddressedStore({ store: new MemoryBytesStore() })

// The same evidence check runs against a small Asyncify regression in normal
// tests and both source-built Linux fixtures in the dedicated reentry lane.
export async function proveSignedReentry(configuration, anchor, expectedRef) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity(), domain = 'public', topic = 'native-reentry'
  const genesis = await createLog(host, { creator: identity,
    domains: [{ domain, label: 'public', isDefaultDomain: true, topics: [topic], order: 'arrival' }] })
  const { logId, domains } = genesis
  const install = cas => installReentry(cas, configuration, { ...anchor, logId, topic })
  const cas = emptyCas(), local = await install(cas)
  const { fn, seedRef, request } = local
  const sandbox = new QuickJsSandbox(), coldSandbox = new QuickJsSandbox()
  try {
    const writer = new LogSession({ logId, host, identity, domains,
      modules: { cas, sandbox, derive: { policy: { mode: 'execute' }, continuationRunners: { [fn]: local.runner } } } })
    await writer.bootFromHost()
    const bound = await writer.bindTopic({ domain, topic, ...local.binding })
    assert.equal(bound.ok, true, JSON.stringify(bound))
    await writer.syncWithHost()
    const submit = (commandId, input) => writer.authorCommand({ domain, topic, command: 'resume', commandId, input, attest: true })
    const refused = async (commandId, input) => {
      const result = await submit(commandId, input)
      assert.ok(result.provisionalOutcomes.some(item => item.reason === 'reentry:stale_or_invalid_command'))
      assert.equal(extractClaimAssertions(result.fact).length, 0)
    }
    await refused('changed-cut', { predecessor: request.inputs.stateRef })
    await refused('supplied-image', { predecessor: seedRef, stateRef: request.inputs.stateRef })
    const written = await submit('resume', { predecessor: seedRef })
    assert.ok(written.provisionalOutcomes.some(item => item.status === 'accepted'), JSON.stringify(written.provisionalOutcomes))
    const claims = extractClaimAssertions(written.fact)
    assert.equal(claims.length, 1)
    assert.equal(claims[0].runtime, CONTINUATION_PROFILE)
    await writer.syncWithHost()
    const output = await writer.query(domain, topic, null)
    assert.equal(output.predecessor, seedRef)
    assert.equal(output.stateRef, expectedRef)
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
    const step = await chain.advance({ target: 1, maxTransitions: 1 })
    const answer = table.known(request)
    assert.equal(step.stateRef, expectedRef)
    assert.equal(answer.basis, 'executed')
    assert.equal(answer.continuationStepRef, step.ref)
    const verifiedStep = await fresh.get(parseCasRef(step.ref), 'public')
    assert.ok(verifiedStep)
    assert.deepEqual(await cas.get(parseCasRef(step.ref), 'public'), verifiedStep)
    assert.deepEqual(answer.output, output)
    assert.equal(answer.outputRoot, claims[0].outputRoot)
    assert.equal(answer.readsRoot, claims[0].context.reads)

    // Even a reader explicitly trusting the signer has to execute locally.
    let executions = 0
    const cold = emptyCas()
    const reader = new LogSession({ logId, host, domains, identity: createLogIdentity(),
      modules: { cas: cold, sandbox: coldSandbox, derive: {
        policy: { mode: 'trust', trustedSigners: new Set([identity.publicKeyHex]), threshold: 1 },
        continuationRunners: { [fn]: async (...args) => {
          const result = await verifier.runner(...args)
          executions++
          return result
        } },
      } } })
    await reader.bootFromHost()
    assert.equal(reader.interruptedFolds.size, 0, reader.interruptedFolds.get(domain)?.message)
    assert.deepEqual(await reader.query(domain, topic, null), output)
    assert.equal(executions, 1)
    assert.deepEqual(await cold.get(parseCasRef(step.ref), 'public'), verifiedStep)
    return { logId, descriptor: fn, seedRef, stateRef: request.inputs.stateRef, successorRef: expectedRef,
      outputRef: answer.outputRoot, readsRef: answer.readsRoot, stepRef: step.ref, coldPeerExecutions: executions }
  } finally {
    sandbox.dispose()
    coldSandbox.dispose()
  }
}

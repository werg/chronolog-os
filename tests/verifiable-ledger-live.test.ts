// SPDX-License-Identifier: MIT
// Live end-to-end tests for the Built-In Deterministic On-Log Verifiable Double-Entry Ledger
// (`chronolog-os-ledger/v1`), wired via `bindOsLedgerTopic`, `createLedgerOsBridge`, and
// `openSandbox` across executing, trusting, and reopened Chronolog replicas.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { generateSigningKeyPair } from '@chronolog/peer-session/signing'
import { MemoryBytesStore } from '@chronolog/records'
import {
  bindOsLedgerTopic,
  createAgentAxiomSet,
  createLedgerOsBridge,
  createOs,
  createVerifiableEnv,
  LEDGER_TOPIC_FORMAT,
  ledgerTopicState,
  openSandbox,
} from '../packages/wasm-os/src/os.ts'
import type {
  LedgerAppliedEnvelope,
  LedgerGovernanceView,
  LedgerHistoryRow,
  LedgerTopicState,
} from '../packages/wasm-os/src/os-browser.ts'
import { principalOf } from '../packages/wasm-os/src/principal.ts'
import { buildStateMerkleTree, type StateReadWitness } from '../packages/wasm-os/src/verifiable-circuits.ts'
import { openGuestWrites, quickSettlement, type DeriveOptions } from './helpers.ts'
import { imagePythonPackages } from './job-helpers.ts'
import { present } from './present.ts'

const base64Wasm = new Uint8Array(readFileSync(new URL('fixtures/zk/base64.wasm', import.meta.url)))
const CHRONOLOG_PY = readFileSync(new URL('../packages/wasm-os/src/chronolog.py', import.meta.url), 'utf8')

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

async function makeMlDsaSigner() {
  const pair = await generateSigningKeyPair()
  const publicKeyHex = bytesToHex(pair.publicKey)
  return {
    publicKeyHex,
    principalId: principalOf(publicKeyHex),
    privateKey: pair.privateKey,
  }
}

async function buildReadWitnesses(
  balances: Readonly<Record<string, Readonly<Record<string, string>>>>,
  accounts: readonly string[],
): Promise<readonly StateReadWitness[]> {
  const tree = await buildStateMerkleTree(balances)
  return accounts.map(account => {
    const proof = tree.prove(account)
    assert.ok(proof !== null, `expected Merkle proof for ${account}`)
    return { key: account, value: balances[account], proof }
  })
}

test('built-in verifiable ledger: Merkle stateRoot parity, governance, createLedgerOsBridge live apply, adversarial guards, and 2-replica + reopened convergence', { timeout: 300_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const adaId = createLogIdentity()
  const bobId = createLogIdentity()
  const genesis = await createLog(host, {
    finality: quickSettlement(host),
    creator: adaId,
    creatorAccountId: 'ada',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs', 'ledger'] }],
  })

  const openSession = async (
    identity: ReturnType<typeof createLogIdentity>,
    derive: DeriveOptions = { policy: { mode: 'execute' }, attest: true },
    store: MemoryBytesStore = new MemoryBytesStore(),
  ) => {
    const app = await LogApplicationSession.open({
      genesis,
      host,
      identity,
      store,
      syncIntervalMs: 0,
      prefetch: false,
      derive,
    })
    t.after(() => app.close())
    await app.sync()
    return app
  }

  const adaStore = new MemoryBytesStore()
  const ada = await openSession(adaId, { policy: { mode: 'execute' }, attest: true }, adaStore)
  await createOs(ada, { name: 'dev', packages: {} })

  // Bind the built-in deterministic verifiable double-entry ledger with ZERO custom reducer!
  assert.equal(await bindOsLedgerTopic(ada), 'ledger')
  await openGuestWrites(ada, { who: 'anyone', domain: 'os' })

  // Trusting replica (`bob` is a non-admin writer)
  const bob = await openSession(bobId, { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 } })
  await bob.caughtUp()

  // 1. Verify initial state, describe contract, and empty Merkle stateRoot byte-for-byte parity!
  const initialState = present(await ada.query<LedgerTopicState>('ledger', null))
  assert.equal(initialState.format, LEDGER_TOPIC_FORMAT)
  assert.deepEqual(initialState, ledgerTopicState())
  assert.equal(initialState.seq, 0)
  const emptyTree = await buildStateMerkleTree({})
  assert.equal(initialState.stateRoot, emptyTree.root, 'empty ledger stateRoot must match buildStateMerkleTree({}).root byte-for-byte')
  assert.deepEqual(await ada.query('ledger', { query: 'stateRoot' }), { stateRoot: emptyTree.root, seq: 0 })

  const described = present(await ada.query<{ format: string, kind: string, ledgerFormat: string, commands: Record<string, unknown>, queries: Record<string, unknown> }>(
    'ledger',
    { query: 'describe' },
  ))
  assert.equal(described.format, 'chronolog-tool/v1')
  assert.equal(described.kind, 'verifiable-ledger')
  assert.equal(described.ledgerFormat, LEDGER_TOPIC_FORMAT)
  assert.ok('mint' in described.commands && 'applyVerifiableCompute' in described.commands && 'setGovernance' in described.commands)
  assert.ok('stateRoot' in described.queries && 'envelope' in described.queries && 'governance' in described.queries)

  // 2. Build a real Verifiable Environment & Constitutional Agent Axiom Set in CAS, then install live governance!
  const envArtifact = await createVerifiableEnv(ada.cas, {
    name: 'live-treasury-env',
    packages: [{ name: 'base64', version: '1.0.0', wasmBytes: base64Wasm }],
  })
  const [auditorA, auditorB] = await Promise.all([makeMlDsaSigner(), makeMlDsaSigner()])
  const signedAxioms = await createAgentAxiomSet(
    ada.cas,
    {
      version: 1,
      effectiveAtMs: 1_760_000_000_000,
      execution: {
        allowedEnvRoots: [envArtifact.envRoot],
        minAssurance: 'build-quorum',
        maxFuelPerAction: 50_000_000,
        maxMemoryBytes: 64 * 1024 * 1024,
        requireProvableOutcome: true,
        allowWritePaths: ['/mnt/audit.txt'],
        allowTopics: ['ledger'],
      },
      ledger: {
        requireBalanced: true,
        denyOverdraft: true,
        allowNegativeAccounts: ['treasury:issuer'],
      },
    },
    [auditorA, auditorB],
  )

  // Non-admin `bob` cannot call setGovernance or mint!
  const bobGovRefused = await (await bob.submit({
    operationId: 'bob-gov-denied',
    updates: [{
      topic: 'ledger',
      command: 'setGovernance',
      input: { command: 'setGovernance', arguments: { minAssurance: 'unverified' } },
    }],
  })).materialized()
  assert.equal(bobGovRefused.outcome, 'rejected')
  assert.equal(bobGovRefused.rejectionCode, 'ledger:admin_only')

  const bobMintRefused = await (await bob.submit({
    operationId: 'bob-mint-denied',
    updates: [{
      topic: 'ledger',
      command: 'mint',
      input: { command: 'mint', arguments: { issuer: 'treasury:issuer', recipient: 'bob', asset: 'USD', amount: '1000' } },
    }],
  })).materialized()
  assert.equal(bobMintRefused.outcome, 'rejected')
  assert.equal(bobMintRefused.rejectionCode, 'ledger:admin_only')

  // Admin `ada` installs live governance: trustedEnvRoots, axiomsRoot, requireAxiomsMatch, minAssurance: 'build-quorum'
  const setGovDone = await (await ada.submit({
    operationId: 'live-set-governance',
    updates: [{
      topic: 'ledger',
      command: 'setGovernance',
      input: {
        trustedEnvRoots: [envArtifact.envRoot],
        axiomsRoot: signedAxioms.axiomsRoot,
        requireAxiomsMatch: true,
        minAssurance: 'build-quorum',
      },
    }],
  })).materialized()
  assert.equal(setGovDone.outcome, 'accepted', setGovDone.rejectionCode ?? undefined)
  await ada.caughtUp()

  const govView = present(await ada.query<LedgerGovernanceView>('ledger', { query: 'governance' }))
  assert.deepEqual(govView.trustedEnvRoots, [envArtifact.envRoot])
  assert.equal(govView.axiomsRoot, signedAxioms.axiomsRoot)
  assert.equal(govView.requireAxiomsMatch, true)
  assert.equal(govView.minAssurance, 'build-quorum')

  // 3. Admin `ada` mints initial USD into `treasury` and `escrow` cleanly.
  const mintTreasury = await (await ada.submit({
    operationId: 'live-mint-treasury',
    updates: [{
      topic: 'ledger',
      command: 'mint',
      input: { issuer: 'treasury:issuer', recipient: 'treasury', asset: 'USD', amount: '100000', memo: 'genesis funding' },
    }],
  })).materialized()
  assert.equal(mintTreasury.outcome, 'accepted', mintTreasury.rejectionCode ?? undefined)

  const mintEscrow = await (await ada.submit({
    operationId: 'live-mint-escrow',
    updates: [{
      topic: 'ledger',
      command: 'mint',
      input: { issuer: 'treasury:issuer', recipient: 'escrow', asset: 'USD', amount: '25000', memo: 'escrow reserve' },
    }],
  })).materialized()
  assert.equal(mintEscrow.outcome, 'accepted', mintEscrow.rejectionCode ?? undefined)
  await ada.caughtUp()

  // Verify on-log balances & Merkle stateRoot match `buildStateMerkleTree(balances).root` byte-for-byte!
  const afterMint = present(await ada.query<{ balances: Record<string, Record<string, string>>, stateRoot: string, seq: number }>('ledger', { query: 'balances' }))
  assert.equal(afterMint.seq, 2)
  assert.equal(afterMint.balances['treasury:issuer']?.USD, '-125000')
  assert.equal(afterMint.balances.treasury?.USD, '100000')
  assert.equal(afterMint.balances.escrow?.USD, '25000')
  const mintTree = await buildStateMerkleTree(afterMint.balances)
  assert.equal(afterMint.stateRoot, mintTree.root, 'post-mint stateRoot must match buildStateMerkleTree(balances).root byte-for-byte')

  // 4. Execute real `base64.wasm` via `createLedgerOsBridge.executeForLedger` and verify envelope!
  const bridge = createLedgerOsBridge({
    cas: ada.cas,
    ledgerTopic: 'ledger',
    envRoot: envArtifact.envRoot,
    policy: {
      minAssurance: 'build-quorum',
      allowedEnvRoots: [envArtifact.envRoot],
      allowNegativeAccounts: ['treasury:issuer'],
      quorumPolicy: {
        trustedPrincipals: [auditorA.principalId, auditorB.principalId],
        threshold: 2,
      },
    },
  })

  const stateReadWitnesses = await buildReadWitnesses(afterMint.balances, ['treasury', 'escrow'])
  const executed = await bridge.executeForLedger({
    wasmBytes: base64Wasm,
    stdin: 'settle:treasury->escrow:12500:USD',
    preBalances: afterMint.balances,
    allowNegativeAccounts: ['treasury:issuer'],
    stateReadWitnesses,
    signers: [auditorA, auditorB],
    postings: receipt => {
      assert.equal(receipt.output.exitCode, 0)
      assert.equal(receipt.output.stdout.trim(), Buffer.from('settle:treasury->escrow:12500:USD').toString('base64'))
      return [
        { account: 'treasury', asset: 'USD', delta: '-12500' },
        { account: 'escrow', asset: 'USD', delta: '12500' },
      ]
    },
  })

  assert.equal(executed.envelope.transitionWitness.preStateRoot, afterMint.stateRoot, 'bridge preStateRoot must match live ledger stateRoot byte-for-byte')
  const verified = await bridge.verifyLedgerEnvelope(executed.envelopeRef)
  assert.equal(verified.ok, true, verified.reasons.join(', '))
  assert.equal(verified.assuranceTier, 'build-quorum')

  // 5. Adversarial rejection checks BEFORE applying the valid envelope!
  // 5a. Insufficient assurance (omitting assuranceTier defaults to 'signed' < 'build-quorum')
  const lowAssurance = await (await ada.submit({
    operationId: 'reject-insufficient-assurance',
    updates: [{
      topic: executed.atomicTopicUpdate.topic,
      command: executed.atomicTopicUpdate.command,
      input: { ...executed.atomicTopicUpdate.input, axiomsRoot: signedAxioms.axiomsRoot },
    }],
  })).materialized()
  assert.equal(lowAssurance.outcome, 'rejected')
  assert.equal(lowAssurance.rejectionCode, 'ledger:insufficient_assurance')

  // 5b. Untrusted envRoot
  const untrustedEnv = await (await ada.submit({
    operationId: 'reject-untrusted-env',
    updates: [{
      topic: 'ledger',
      command: 'applyVerifiableCompute',
      input: {
        ...executed.atomicTopicUpdate.input,
        envRoot: `cas:sha256-${'f'.repeat(64)}`,
        assuranceTier: 'build-quorum',
        axiomsRoot: signedAxioms.axiomsRoot,
      },
    }],
  })).materialized()
  assert.equal(untrustedEnv.outcome, 'rejected')
  assert.equal(untrustedEnv.rejectionCode, 'ledger:untrusted_env')

  // 5c. Missing / stale axiomsRoot (requireAxiomsMatch is true)
  const missingAxioms = await (await ada.submit({
    operationId: 'reject-missing-axioms',
    updates: [{
      topic: 'ledger',
      command: 'applyVerifiableCompute',
      input: {
        ...executed.atomicTopicUpdate.input,
        assuranceTier: 'build-quorum',
      },
    }],
  })).materialized()
  assert.equal(missingAxioms.outcome, 'rejected')
  assert.equal(missingAxioms.rejectionCode, 'ledger:stale_axioms')

  const staleAxioms = await (await ada.submit({
    operationId: 'reject-stale-axioms',
    updates: [{
      topic: 'ledger',
      command: 'applyVerifiableCompute',
      input: {
        ...executed.atomicTopicUpdate.input,
        assuranceTier: 'build-quorum',
        axiomsRoot: `cas:sha256-${'e'.repeat(64)}`,
      },
    }],
  })).materialized()
  assert.equal(staleAxioms.outcome, 'rejected')
  assert.equal(staleAxioms.rejectionCode, 'ledger:stale_axioms')

  // 5d. Stale preStateRoot
  const stalePreRoot = await (await ada.submit({
    operationId: 'reject-stale-pre-root',
    updates: [{
      topic: 'ledger',
      command: 'applyVerifiableCompute',
      input: {
        ...executed.atomicTopicUpdate.input,
        preStateRoot: '0'.repeat(64),
        assuranceTier: 'build-quorum',
        axiomsRoot: signedAxioms.axiomsRoot,
      },
    }],
  })).materialized()
  assert.equal(stalePreRoot.outcome, 'rejected')
  assert.equal(stalePreRoot.rejectionCode, 'ledger:stale_state_root')

  // 5e. Mismatched postStateRoot
  const badPostRoot = await (await ada.submit({
    operationId: 'reject-post-root-mismatch',
    updates: [{
      topic: 'ledger',
      command: 'applyVerifiableCompute',
      input: {
        ...executed.atomicTopicUpdate.input,
        postStateRoot: '1'.repeat(64),
        assuranceTier: 'build-quorum',
        axiomsRoot: signedAxioms.axiomsRoot,
      },
    }],
  })).materialized()
  assert.equal(badPostRoot.outcome, 'rejected')
  assert.equal(badPostRoot.rejectionCode, 'ledger:post_state_root_mismatch')

  // 5f. Unbalanced posting & overdraft on direct `post`
  const unbalancedPost = await (await ada.submit({
    operationId: 'reject-unbalanced-post',
    updates: [{
      topic: 'ledger',
      command: 'post',
      input: { postings: [{ account: 'treasury', asset: 'USD', delta: '500' }] },
    }],
  })).materialized()
  assert.equal(unbalancedPost.outcome, 'rejected')
  assert.match(unbalancedPost.rejectionCode ?? '', /^ledger:unbalanced/u)

  const overdraftPost = await (await ada.submit({
    operationId: 'reject-overdraft-post',
    updates: [{
      topic: 'ledger',
      command: 'post',
      input: {
        postings: [
          { account: 'escrow', asset: 'USD', delta: '-999999' },
          { account: 'treasury', asset: 'USD', delta: '999999' },
        ],
      },
    }],
  })).materialized()
  assert.equal(overdraftPost.outcome, 'rejected')
  assert.match(overdraftPost.rejectionCode ?? '', /^ledger:overdraft/u)

  // 6. Now submit the valid verifiable compute envelope directly to `ledger`!
  const applied = await (await ada.submit({
    operationId: 'live-apply-verifiable-compute',
    updates: [{
      topic: executed.atomicTopicUpdate.topic,
      command: executed.atomicTopicUpdate.command,
      input: {
        ...executed.atomicTopicUpdate.input,
        assuranceTier: verified.assuranceTier,
        axiomsRoot: signedAxioms.axiomsRoot,
        memo: 'verifiable base64 settlement',
      },
    }],
  })).materialized()
  assert.equal(applied.outcome, 'accepted', applied.rejectionCode ?? undefined)
  await ada.caughtUp()

  const postState = present(await ada.query<LedgerTopicState>('ledger', { query: 'state' }))
  assert.equal(postState.seq, 3)
  assert.equal(postState.stateRoot, executed.envelope.transitionWitness.postStateRoot, 'on-log postStateRoot must match envelope postStateRoot byte-for-byte')
  const postTree = await buildStateMerkleTree(postState.balances)
  assert.equal(postState.stateRoot, postTree.root)
  assert.equal(await ada.query('ledger', { query: 'balance', account: 'treasury', asset: 'USD' }), '87500')
  assert.equal(await ada.query('ledger', { query: 'balance', account: 'escrow', asset: 'USD' }), '37500')

  const envReceipt = present(await ada.query<LedgerAppliedEnvelope>('ledger', { query: 'envelope', envelopeDigest: executed.envelope.envelopeDigest }))
  assert.equal(envReceipt.envelopeRef, executed.envelopeRef)
  assert.equal(envReceipt.preStateRoot, afterMint.stateRoot)
  assert.equal(envReceipt.postStateRoot, executed.envelope.transitionWitness.postStateRoot)
  assert.equal(envReceipt.assuranceTier, 'build-quorum')
  assert.equal(envReceipt.axiomsRoot, signedAxioms.axiomsRoot)
  assert.equal(envReceipt.seq, 3)

  // 7. Replay of the EXACT same envelopeDigest is rejected (`ledger:duplicate_envelope`)!
  const replayed = await (await ada.submit({
    operationId: 'reject-replay-envelope',
    updates: [{
      topic: 'ledger',
      command: 'applyVerifiableCompute',
      input: {
        ...executed.atomicTopicUpdate.input,
        assuranceTier: verified.assuranceTier,
        axiomsRoot: signedAxioms.axiomsRoot,
      },
    }],
  })).materialized()
  assert.equal(replayed.outcome, 'rejected')
  assert.equal(replayed.rejectionCode, 'ledger:duplicate_envelope')

  // 8. Record a dispute verdict with TEE measurement quarantine and verify subsequent compute referencing it is rejected!
  const badMeasurement = 'tdx-mrtd-compromised-0001'
  const disputeDone = await (await ada.submit({
    operationId: 'live-record-dispute',
    updates: [{
      topic: 'ledger',
      command: 'recordDisputeVerdict',
      input: {
        disputeId: 'disp-001',
        envelopeDigest: executed.envelope.envelopeDigest,
        winner: 'challenger',
        faultyStep: 17,
        proofKind: 'reexec-mismatch',
        quarantineMeasurement: badMeasurement,
      },
    }],
  })).materialized()
  assert.equal(disputeDone.outcome, 'accepted', disputeDone.rejectionCode ?? undefined)
  await ada.caughtUp()

  const quarantinedApply = await (await ada.submit({
    operationId: 'reject-quarantined-measurement',
    updates: [{
      topic: 'ledger',
      command: 'applyVerifiableCompute',
      input: {
        ...executed.atomicTopicUpdate.input,
        envelopeDigest: '9'.repeat(64),
        preStateRoot: postState.stateRoot,
        assuranceTier: 'tee-attested',
        axiomsRoot: signedAxioms.axiomsRoot,
        teeMeasurement: badMeasurement,
      },
    }],
  })).materialized()
  assert.equal(quarantinedApply.outcome, 'rejected')
  assert.equal(quarantinedApply.rejectionCode, 'ledger:quarantined_measurement')

  // 9. Trusting replica (`bob`) and freshly reopened replica converge BYTE-FOR-BYTE!
  const finalAdaState = present(await ada.query<LedgerTopicState>('ledger', null))
  const finalAdaHistory = await ada.query<LedgerHistoryRow[]>('ledger', { query: 'history', limit: 10 })
  assert.equal(finalAdaHistory.length, 3)
  assert.equal(finalAdaState.disputes.length, 1)
  assert.deepEqual(finalAdaState.quarantinedMeasurements, [badMeasurement])

  await bob.caughtUp()
  assert.deepEqual(await bob.query('ledger', null), finalAdaState)
  assert.deepEqual(await bob.query('ledger', { query: 'stateRoot' }), { stateRoot: finalAdaState.stateRoot, seq: 3 })
  assert.deepEqual(await bob.query('ledger', { query: 'envelope', envelopeDigest: executed.envelope.envelopeDigest }), envReceipt)

  const reopened = await openSession(adaId, { policy: { mode: 'execute' } }, adaStore)
  await reopened.caughtUp()
  assert.deepEqual(await reopened.query('ledger', null), finalAdaState)
  assert.deepEqual(await reopened.query('ledger', { query: 'history', limit: 10 }), finalAdaHistory)
})

test('openSandbox first-class sb.ledger API, agentTools, and atomic OS-to-Ledger commit & overdraft rollback across replicas', { timeout: 300_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const adaId = createLogIdentity()
  const bobId = createLogIdentity()
  const genesis = await createLog(host, {
    finality: quickSettlement(host),
    creator: adaId,
    creatorAccountId: 'ada',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs', 'ledger'] }],
  })

  const openSession = async (
    identity: ReturnType<typeof createLogIdentity>,
    derive: DeriveOptions = { policy: { mode: 'execute' }, attest: true },
    store: MemoryBytesStore = new MemoryBytesStore(),
  ) => {
    const app = await LogApplicationSession.open({
      genesis,
      host,
      identity,
      store,
      syncIntervalMs: 0,
      prefetch: false,
      derive,
    })
    t.after(() => app.close())
    await app.sync()
    return app
  }

  const adaStore = new MemoryBytesStore()
  const ada = await openSession(adaId, { policy: { mode: 'execute' }, attest: true }, adaStore)
  const pyPackages = await imagePythonPackages(ada.cas as unknown as Parameters<typeof imagePythonPackages>[0])
  await createOs(ada, { name: 'dev', packages: pyPackages })
  await bindOsLedgerTopic(ada)

  const bob = await openSession(bobId, { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 } })
  const sb = await openSandbox(ada, { name: 'dev' })

  const info = await sb.inspect()
  assert.equal(info.topics.ledger, true, 'sb.inspect() should detect bound ledger topic')

  // Fund accounts via `sb.ledger.mint` and transfer via `sb.ledger.post`
  await sb.ledger.mint({
    issuer: 'treasury:issuer',
    recipient: 'alice',
    asset: 'USD',
    amount: 1000n,
    memo: 'sandbox mint',
    operationId: 'sb-mint-alice',
  })
  assert.equal(await sb.ledger.balance('alice', 'USD'), '1000')
  assert.deepEqual(await sb.ledger.balance('alice'), { USD: '1000' })

  const rootBeforePost = present(await sb.ledger.stateRoot())
  await sb.ledger.post({
    postings: [
      { account: 'alice', asset: 'USD', delta: -250n },
      { account: 'bob', asset: 'USD', delta: 250n },
    ],
    expectedStateRoot: rootBeforePost.stateRoot,
    memo: 'direct sandbox transfer',
    operationId: 'sb-post-1',
  })
  assert.equal(await sb.ledger.balance('alice', 'USD'), '750')
  assert.equal(await sb.ledger.balance('bob', 'USD'), '250')

  // Verify `agentTools()` exposes `sandbox_ledger_state`, `sandbox_ledger_balance`, `sandbox_ledger_post`
  const toolsByName = new Map(sb.agentTools().map(tool => [tool.name, tool]))
  const toolState = present(toolsByName.get('sandbox_ledger_state'))
  const toolBalance = present(toolsByName.get('sandbox_ledger_balance'))
  const toolPost = present(toolsByName.get('sandbox_ledger_post'))

  assert.equal(await toolBalance.execute({ account: 'alice', asset: 'USD' }), '750')
  await toolPost.execute({
    postings: [
      { account: 'alice', asset: 'USD', delta: '-50' },
      { account: 'bob', asset: 'USD', delta: '50' },
    ],
    memo: 'agent tool transfer',
    operationId: 'sb-tool-post-1',
  })
  assert.equal(await toolBalance.execute({ account: 'alice', asset: 'USD' }), '700')
  assert.equal(await toolBalance.execute({ account: 'bob', asset: 'USD' }), '300')
  const toolLedgerState = (await toolState.execute({})) as LedgerTopicState
  assert.equal(toolLedgerState.seq, 3)

  // Seed chronolog.py onto /mnt so WASI CPython stages atomic VFS + ledger writes!
  await sb.fs.write('/chronolog_sdk.py', CHRONOLOG_PY, { operationId: 'seed-sdk-py' })

  // Atomic OS-to-Ledger COMMIT: write `/mnt/audit.txt` AND transfer 200 USD from alice -> bob in ONE fact!
  const commitScript = [
    'import sys; sys.path.insert(0, "/mnt")',
    'import chronolog_sdk as c',
    'alice_before = c.ledger_balance("alice", "USD")',
    'assert alice_before == "700", f"unexpected alice_before: {alice_before!r}"',
    'c.write_file("/mnt/audit.txt", "atomic:alice->bob:200:USD\\n")',
    'c.ledger_post([{"account": "alice", "asset": "USD", "delta": -200}, {"account": "bob", "asset": "USD", "delta": 200}], memo="os-atomic-transfer")',
    'print("ATOMIC_COMMIT_OK")',
  ].join('\n')

  const committed = await sb.exec(['python3', '-c', commitScript], {
    operationId: 'sb-os-atomic-commit',
    ephemeral: 'never',
  })
  assert.equal(committed.ok, true, committed.code ?? committed.stderr)
  assert.equal(committed.stdout.trim(), 'ATOMIC_COMMIT_OK')
  assert.equal(await sb.fs.read('/mnt/audit.txt'), 'atomic:alice->bob:200:USD\n')
  assert.equal(await sb.ledger.balance('alice', 'USD'), '500')
  assert.equal(await sb.ledger.balance('bob', 'USD'), '500')

  const afterAtomic = present(await sb.ledger.balances())
  assert.equal(afterAtomic.stateRoot, (await buildStateMerkleTree(afterAtomic.balances)).root)

  // Atomic OS-to-Ledger ROLLBACK: overwrite `/mnt/audit.txt` AND attempt an OVERDRAFT transfer (alice only has 500 USD)!
  const overdraftScript = [
    'import sys; sys.path.insert(0, "/mnt")',
    'import chronolog_sdk as c',
    'c.write_file("/mnt/audit.txt", "CORRUPT_MUST_ROLL_BACK\\n")',
    'c.ledger_post([{"account": "alice", "asset": "USD", "delta": -9999}, {"account": "bob", "asset": "USD", "delta": 9999}], memo="overdraft-attempt")',
  ].join('\n')

  const rolledBack = await sb.exec(['python3', '-c', overdraftScript], {
    operationId: 'sb-os-overdraft-rollback',
    ephemeral: 'never',
  })
  assert.equal(rolledBack.ok, false)
  assert.match(rolledBack.code ?? '', /^ledger:overdraft/u)

  // BOTH `/mnt/audit.txt` and `ledger` balances & stateRoot are 100% untouched!
  assert.equal(await sb.fs.read('/mnt/audit.txt'), 'atomic:alice->bob:200:USD\n')
  assert.equal(await sb.ledger.balance('alice', 'USD'), '500')
  assert.equal(await sb.ledger.balance('bob', 'USD'), '500')
  assert.deepEqual(await sb.ledger.stateRoot(), { stateRoot: afterAtomic.stateRoot, seq: afterAtomic.seq })

  // Verify trusting replica (`bob`) and reopened replica agree byte-for-byte on both VFS and Ledger!
  const finalLedgerState = present(await sb.ledger.state())
  await bob.caughtUp()
  const bobSb = await openSandbox(bob, { name: 'dev' })
  assert.equal(await bobSb.fs.read('/mnt/audit.txt'), 'atomic:alice->bob:200:USD\n')
  assert.deepEqual(await bobSb.ledger.state(), finalLedgerState)

  const reopened = await openSession(adaId, { policy: { mode: 'execute' } }, adaStore)
  await reopened.caughtUp()
  const reopenedSb = await openSandbox(reopened, { name: 'dev' })
  assert.equal(await reopenedSb.fs.read('/mnt/audit.txt'), 'atomic:alice->bob:200:USD\n')
  assert.deepEqual(await reopenedSb.ledger.state(), finalLedgerState)
})

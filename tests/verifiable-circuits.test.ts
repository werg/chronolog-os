// SPDX-License-Identifier: MIT
// Tests for browser-native verifiable cryptographic circuits (`packages/wasm-os/src/verifiable-circuits.ts`):
// 1. Merkle state inclusion & batch read-set verification (`chronolog-merkle-state/v1`)
// 2. Post-quantum ML-DSA-65 quorum attestation certificates (`chronolog-quorum-cert/v1`)
// 3. Real Plonky3 BLAKE3 STARK anonymous execution authorization (`zk-seat` bridge)
// 4. Verifiable double-entry ledger transitions with frame preservation (`chronolog-ledger-transition/v1`)

import assert from 'node:assert/strict'
import test from 'node:test'
import { memberChanging, memberCommitment, memberLasting } from '@chronolog/crypto'
import {
  AuthorityRegisters,
  AuthorityRoots,
  bytesToHex,
  deviceSubjectOf,
  NO_END,
  preloadStateTree,
  type PrincipalId,
} from '@chronolog/peer-session'
import { generateSigningKeyPair } from '@chronolog/peer-session/signing'
import { principalOf } from '../packages/wasm-os/src/principal.ts'
import {
  ANON_EXEC_AUTH_FORMAT,
  buildStateMerkleTree,
  createQuorumCertificate,
  emptyStateMerkleRoot,
  extractSeatsListWitness,
  LEDGER_TRANSITION_FORMAT,
  loadZkSeat,
  MERKLE_STATE_FORMAT,
  proveAnonymousExecutionRight,
  proveLedgerTransition,
  QUORUM_CERT_FORMAT,
  seatsMerkleSummary,
  verifyAnonymousExecutionRight,
  verifyLedgerTransition,
  verifyQuorumCertificate,
  verifyReadSetAgainstStateRoot,
  verifyStateInclusionProof,
  type StateReadWitness,
} from '../packages/wasm-os/src/verifiable-circuits.ts'

async function makeSigner() {
  const pair = await generateSigningKeyPair()
  const publicKeyHex = bytesToHex(pair.publicKey)
  return {
    publicKeyHex,
    principalId: principalOf(publicKeyHex),
    privateKey: pair.privateKey,
  }
}

test('Merkle state inclusion & read-set verification: empty, 1 leaf, 17 leaves, and tampering refusals', async () => {
  // Empty tree
  const emptyTree = await buildStateMerkleTree({})
  assert.equal(emptyTree.format, MERKLE_STATE_FORMAT)
  assert.equal(emptyTree.count, 0)
  assert.equal(emptyTree.root, await emptyStateMerkleRoot())
  assert.equal(emptyTree.prove('missing'), null)
  const emptyReads = await verifyReadSetAgainstStateRoot(emptyTree.root, [])
  assert.deepEqual(emptyReads, { ok: true, verifiedCount: 0 })

  // 1-leaf tree
  const singleTree = await buildStateMerkleTree({ only: { amount: '42', ok: true } })
  assert.equal(singleTree.count, 1)
  assert.notEqual(singleTree.root, emptyTree.root)
  const singleProof = singleTree.prove('only')
  assert.ok(singleProof)
  assert.equal(singleProof.siblings.length, 0)
  assert.equal(await verifyStateInclusionProof(singleTree.root, 'only', { ok: true, amount: '42' }, singleProof), true)
  assert.equal(await verifyStateInclusionProof(singleTree.root, 'only', { amount: '43', ok: true }, singleProof), false)
  assert.equal(await verifyStateInclusionProof(singleTree.root, 'other', { amount: '42', ok: true }, singleProof), false)

  // 17-leaf tree (non-power-of-two with odd-node promotion across multiple levels)
  const entries: Record<string, unknown> = {}
  for (let i = 16; i >= 0; i--) {
    entries[`acct:${String(i).padStart(2, '0')}`] = { balance: String(i * 100), tier: i % 3 }
  }
  const tree = await buildStateMerkleTree(entries)
  assert.equal(tree.count, 17)

  // Verify every single leaf and build a read-set batch
  const allReads: StateReadWitness[] = []
  for (let i = 0; i < 17; i++) {
    const key = `acct:${String(i).padStart(2, '0')}`
    const proof = tree.prove(key)
    assert.ok(proof, `expected proof for ${key}`)
    assert.equal(await verifyStateInclusionProof(tree.root, key, entries[key], proof), true)
    allReads.push({ key, value: entries[key], proof })
  }
  // Rightmost leaf (index 16) promotes all the way to the top sibling
  assert.equal(tree.prove('acct:16')?.siblings.length, 1)

  const batchOk = await verifyReadSetAgainstStateRoot(tree.root, allReads)
  assert.deepEqual(batchOk, { ok: true, verifiedCount: 17 })

  // Tampered value
  const proof5 = tree.prove('acct:05')
  assert.ok(proof5)
  assert.equal(await verifyStateInclusionProof(tree.root, 'acct:05', { balance: '999', tier: 2 }, proof5), false)

  // Tampered sibling hash
  const firstSib = proof5.siblings[0]
  assert.ok(firstSib)
  const tamperedSiblings = [
    { ...firstSib, hash: (firstSib.hash.startsWith('0') ? '1' : '0') + firstSib.hash.slice(1) },
    ...proof5.siblings.slice(1),
  ]
  assert.equal(
    await verifyStateInclusionProof(tree.root, 'acct:05', entries['acct:05'], { ...proof5, siblings: tamperedSiblings }),
    false,
  )

  // Wrong key presented with another key's proof
  assert.equal(await verifyStateInclusionProof(tree.root, 'acct:06', entries['acct:05'], proof5), false)

  // Batch read-set detects first tampered read and reports failedKey
  const tamperedReads = allReads.map((r, i) =>
    i === 9 ? { ...r, value: { balance: '0', tier: 0 } } : r,
  )
  const batchFail = await verifyReadSetAgainstStateRoot(tree.root, tamperedReads)
  assert.equal(batchFail.ok, false)
  assert.equal(batchFail.verifiedCount, 9)
  assert.equal(batchFail.failedKey, 'acct:09')
})

test('ML-DSA-65 quorum attestation certificates: 2-of-3 passes, 1-of-2 fails, duplicate signer fails, tampered statement fails, untrusted ignored', async () => {
  const [alice, bob, carol, outsider] = await Promise.all([
    makeSigner(),
    makeSigner(),
    makeSigner(),
    makeSigner(),
  ])
  const trusted = [alice.principalId, bob.principalId, carol.principalId]
  const statement = { drvHash: 'sha256-' + 'ab'.repeat(32), stateRoot: 'cd'.repeat(32), step: 7 }

  // 2-of-3 quorum passes
  const cert2of3 = await createQuorumCertificate({
    domain: 'ledger/settlement',
    statement,
    signers: [alice, bob],
  })
  assert.equal(cert2of3.format, QUORUM_CERT_FORMAT)
  assert.equal(cert2of3.signatures.length, 2)

  const ok2of3 = await verifyQuorumCertificate(cert2of3, {
    expectedDomain: 'ledger/settlement',
    expectedStatement: { step: 7, stateRoot: 'cd'.repeat(32), drvHash: 'sha256-' + 'ab'.repeat(32) },
    trustedPrincipals: trusted,
    threshold: 2,
  })
  assert.equal(ok2of3.ok, true)
  assert.equal(ok2of3.reason, null)
  assert.deepEqual(ok2of3.validSigners, [alice.principalId, bob.principalId])

  // 1-of-2 fails threshold
  const cert1 = await createQuorumCertificate({
    domain: 'ledger/settlement',
    statement,
    signers: [alice],
  })
  const fail1of2 = await verifyQuorumCertificate(cert1, {
    expectedDomain: 'ledger/settlement',
    trustedPrincipals: [alice.principalId, bob.principalId],
    threshold: 2,
  })
  assert.equal(fail1of2.ok, false)
  assert.equal(fail1of2.reason, 'threshold-not-met')
  assert.deepEqual(fail1of2.validSigners, [alice.principalId])

  // Duplicate signer in cert fails (cannot spoof 2-of-2 with one signer)
  const firstSig = cert1.signatures[0]
  assert.ok(firstSig)
  const dupCert = { ...cert1, signatures: [firstSig, firstSig] }
  const failDup = await verifyQuorumCertificate(dupCert, {
    expectedDomain: 'ledger/settlement',
    trustedPrincipals: [alice.principalId, bob.principalId],
    threshold: 2,
  })
  assert.equal(failDup.ok, false)
  assert.equal(failDup.reason, 'duplicate-signer')

  // createQuorumCertificate deduplicates repeated signers automatically
  const deduped = await createQuorumCertificate({
    domain: 'ledger/settlement',
    statement,
    signers: [alice, alice],
  })
  assert.equal(deduped.signatures.length, 1)

  // Tampered statement fails (statementDigest mismatch and expectedStatement mismatch)
  const tamperedStmt = { ...cert2of3, statement: { ...statement, step: 8 } }
  const failTampered = await verifyQuorumCertificate(tamperedStmt, {
    expectedDomain: 'ledger/settlement',
    trustedPrincipals: trusted,
    threshold: 2,
  })
  assert.equal(failTampered.ok, false)
  assert.equal(failTampered.reason, 'statement-digest-mismatch')

  const failExpectedMismatch = await verifyQuorumCertificate(cert2of3, {
    expectedDomain: 'ledger/settlement',
    expectedStatement: { ...statement, step: 99 },
    trustedPrincipals: trusted,
    threshold: 2,
  })
  assert.equal(failExpectedMismatch.ok, false)
  assert.equal(failExpectedMismatch.reason, 'statement-mismatch')

  // Wrong domain fails
  const failDomain = await verifyQuorumCertificate(cert2of3, {
    expectedDomain: 'other/domain',
    trustedPrincipals: trusted,
    threshold: 2,
  })
  assert.equal(failDomain.ok, false)
  assert.equal(failDomain.reason, 'domain-mismatch')

  // Untrusted signer is ignored: 2 trusted + 1 untrusted passes; 1 trusted + 1 untrusted fails threshold 2
  const certWithOutsider = await createQuorumCertificate({
    domain: 'ledger/settlement',
    statement,
    signers: [outsider, alice, carol],
  })
  const okWithOutsider = await verifyQuorumCertificate(certWithOutsider, {
    expectedDomain: 'ledger/settlement',
    trustedPrincipals: trusted,
    threshold: 2,
  })
  assert.equal(okWithOutsider.ok, true)
  assert.deepEqual(okWithOutsider.validSigners, [alice.principalId, carol.principalId])

  const certOneTrustedOneOutsider = await createQuorumCertificate({
    domain: 'ledger/settlement',
    statement,
    signers: [alice, outsider],
  })
  const failOutsiderCount = await verifyQuorumCertificate(certOneTrustedOneOutsider, {
    expectedDomain: 'ledger/settlement',
    trustedPrincipals: trusted,
    threshold: 2,
  })
  assert.equal(failOutsiderCount.ok, false)
  assert.equal(failOutsiderCount.reason, 'threshold-not-met')
  assert.deepEqual(failOutsiderCount.validSigners, [alice.principalId])

  // Duplicate untrusted co-signer cannot DoS an otherwise valid quorum
  const outsiderSig = certWithOutsider.signatures.find(s => s.principalId === outsider.principalId)
  assert.ok(outsiderSig)
  const certWithDuplicateOutsider = {
    ...certWithOutsider,
    signatures: [outsiderSig, outsiderSig, ...certWithOutsider.signatures.filter(s => s.principalId !== outsider.principalId)],
  }
  const okWithDupOutsider = await verifyQuorumCertificate(certWithDuplicateOutsider, {
    expectedDomain: 'ledger/settlement',
    trustedPrincipals: trusted,
    threshold: 2,
  })
  assert.equal(okWithDupOutsider.ok, true)
  assert.deepEqual(okWithDupOutsider.validSigners, [alice.principalId, carol.principalId])
})

test('Real Plonky3 BLAKE3 STARK zk-seat anonymous execution authorization proves and verifies, rejecting tampered nonce, seatsRoot, or proof bytes', async () => {
  await preloadStateTree()
  const zkRuntime = await loadZkSeat()

  // Construct a real Chronolog AuthorityRegisters + AuthorityTree with 2 seats
  const registers = new AuthorityRegisters()
  registers.cohorts.set('account', { number: 0 })
  registers.cohorts.set('ledger:approver', { number: 3 })

  const changingSecret0 = new Uint8Array(32).fill(0x11)
  const lastingSecret0 = new Uint8Array(32).fill(0x22)
  const changingDigest0 = memberChanging(changingSecret0)
  const lastingDigest0 = memberLasting(lastingSecret0)
  const who0 = memberCommitment(changingDigest0, lastingDigest0)

  const changingSecret1 = new Uint8Array(32).fill(0x33)
  const lastingSecret1 = new Uint8Array(32).fill(0x44)
  const changingDigest1 = memberChanging(changingSecret1)
  const lastingDigest1 = memberLasting(lastingSecret1)
  const who1 = memberCommitment(changingDigest1, lastingDigest1)

  const dev0 = deviceSubjectOf('aa'.repeat(32)) as PrincipalId
  const dev1 = deviceSubjectOf('bb'.repeat(32)) as PrincipalId
  registers.devices.add(dev0)
  registers.devices.add(dev1)

  registers.seats.set(dev0, {
    seat: 0,
    fact: new Uint8Array(32).fill(0x01),
    who: who0,
    changing: changingDigest0,
    lasting: lastingDigest0,
    cohorts: [[0, NO_END], [3, NO_END]],
    since: 100,
    secretSince: 100,
  })
  registers.seats.set(dev1, {
    seat: 1,
    fact: new Uint8Array(32).fill(0x02),
    who: who1,
    changing: changingDigest1,
    lasting: lastingDigest1,
    cohorts: [[0, NO_END], [3, NO_END]],
    since: 105,
    secretSince: 105,
  })

  const roots = new AuthorityRoots()
  try {
    const authorityTree = roots.treeOf(registers)
    const summary = seatsMerkleSummary(authorityTree.tree)
    assert.equal(summary.count, 2)
    assert.equal(summary.depth, 1)

    // Seat 1 proves anonymous execution right bound to a specific ledger drvHash/envRoot
    const listWitness = extractSeatsListWitness(authorityTree.tree.prove(['seats', 1]), 1)
    assert.equal(bytesToHex(listWitness.root), bytesToHex(summary.root))

    const cohortsMask = 1n << 3n // requires ledger:approver cohort
    const validAtMinute = 500
    const purpose = {
      action: 'allowance' as const,
      rollLogId: 'log-chronolog-ledger-main',
      place: 'os/ledger-coprocessor',
      facetSlot: 0,
      devicePublicKeyHash: 'cc'.repeat(32),
      capsHash: 'dd'.repeat(32),
      seasonEndMs: 1_900_000_000_000,
      challengeNonce: 'drv:sha256-' + 'ef'.repeat(32),
    }

    const proof = await proveAnonymousExecutionRight({
      mode: 'changing',
      seat: 1,
      unnamed: {
        who: who1,
        cohorts: (1n << 0n) | (1n << 3n),
        ending: 0n,
        end: 0,
        secretSince: 105,
        memberSince: 105,
      },
      listWitness,
      changingSecret: changingSecret1,
      lastingSecret: lastingSecret1,
      cohortsMask,
      validAtMinute,
      purpose,
      runtime: zkRuntime,
    })

    assert.equal(proof.format, ANON_EXEC_AUTH_FORMAT)
    assert.ok(proof.proofHex.length > 1000, 'expected non-trivial Plonky3 STARK proof bytes')
    assert.match(proof.pseudonymUuid, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)

    // 1. Valid Plonky3 STARK proof verifies true
    const verified = await verifyAnonymousExecutionRight(proof, {
      seatsRoot: summary.root,
      depth: summary.depth,
      mode: 'changing',
      cohortsMask,
      validAtMinute,
      purpose,
      runtime: zkRuntime,
    })
    assert.equal(verified.ok, true)
    assert.equal(verified.reason, null)
    assert.equal(verified.markHex, proof.markHex)
    assert.equal(verified.pseudonymUuid, proof.pseudonymUuid)

    // 2. Tampering with challengeNonce (different drvHash / envRoot) fails
    const wrongNoncePurpose = { ...purpose, challengeNonce: 'drv:sha256-' + '00'.repeat(32) }
    const failNonce = await verifyAnonymousExecutionRight(proof, {
      seatsRoot: summary.root,
      depth: summary.depth,
      mode: 'changing',
      cohortsMask,
      validAtMinute,
      purpose: wrongNoncePurpose,
      runtime: zkRuntime,
    })
    assert.equal(failNonce.ok, false)
    assert.equal(failNonce.reason, 'purpose-mismatch')

    // 3. Tampering with seatsRoot fails (both metadata check AND full STARK check with forged metadata)
    const wrongRoot = new Uint8Array(summary.root)
    wrongRoot[0] = (wrongRoot[0] ?? 0) ^ 0xff
    const failRootMeta = await verifyAnonymousExecutionRight(proof, {
      seatsRoot: wrongRoot,
      depth: summary.depth,
      mode: 'changing',
      cohortsMask,
      validAtMinute,
      purpose,
      runtime: zkRuntime,
    })
    assert.equal(failRootMeta.ok, false)
    assert.equal(failRootMeta.reason, 'seats-root-mismatch')

    const forgedRootProof = { ...proof, seatsRootHex: bytesToHex(wrongRoot) }
    const failRootStark = await verifyAnonymousExecutionRight(forgedRootProof, {
      seatsRoot: wrongRoot,
      depth: summary.depth,
      mode: 'changing',
      cohortsMask,
      validAtMinute,
      purpose,
      runtime: zkRuntime,
    })
    assert.equal(failRootStark.ok, false)
    assert.equal(failRootStark.reason, 'stark-invalid')

    // 4. Tampering with Plonky3 STARK proof bytes fails cryptographic verification
    const flippedByte = (Number.parseInt(proof.proofHex.slice(0, 2), 16) ^ 0x01).toString(16).padStart(2, '0')
    const tamperedProofBytes = { ...proof, proofHex: flippedByte + proof.proofHex.slice(2) }
    const failProofBytes = await verifyAnonymousExecutionRight(tamperedProofBytes, {
      seatsRoot: summary.root,
      depth: summary.depth,
      mode: 'changing',
      cohortsMask,
      validAtMinute,
      purpose,
      runtime: zkRuntime,
    })
    assert.equal(failProofBytes.ok, false)
    assert.equal(failProofBytes.reason, 'stark-invalid')

    // 5. Mismatched secretBeforeMinute / memberSinceMaxMinute metadata (vs NOT_ASKED or explicit bound) fails
    const failSecretBefore = await verifyAnonymousExecutionRight(
      { ...proof, secretBeforeMinute: 200 },
      {
        seatsRoot: summary.root,
        depth: summary.depth,
        mode: 'changing',
        cohortsMask,
        validAtMinute,
        purpose,
        runtime: zkRuntime,
      },
    )
    assert.equal(failSecretBefore.ok, false)
    assert.equal(failSecretBefore.reason, 'secret-before-minute-mismatch')

    const failMemberSince = await verifyAnonymousExecutionRight(
      { ...proof, memberSinceMaxMinute: 200 },
      {
        seatsRoot: summary.root,
        depth: summary.depth,
        mode: 'changing',
        cohortsMask,
        validAtMinute,
        purpose,
        runtime: zkRuntime,
      },
    )
    assert.equal(failMemberSince.ok, false)
    assert.equal(failMemberSince.reason, 'member-since-max-minute-mismatch')

    // Verifier requiring secretBeforeMinute rejects a proof generated with NOT_ASKED
    const failExpectedBound = await verifyAnonymousExecutionRight(proof, {
      seatsRoot: summary.root,
      depth: summary.depth,
      mode: 'changing',
      cohortsMask,
      validAtMinute,
      secretBeforeMinute: 200,
      purpose,
      runtime: zkRuntime,
    })
    assert.equal(failExpectedBound.ok, false)
    assert.equal(failExpectedBound.reason, 'secret-before-minute-mismatch')
  } finally {
    roots.close()
  }
})

test('Verifiable double-entry ledger transition: multi-asset transfer passes; unbalanced, overdraft, tampered postProofs/postStateRoot, and silent untouched-account edits are rejected', async () => {
  const preBalances = {
    alice: { USD: 100_00n, EUR: 50_00n, BTC: '100000000' },
    bob: { USD: 25_00n, EUR: 10_00n },
    carol: { USD: 500_00n, EUR: 200_00n },
    treasury: { USD: 0n, EUR: 0n },
  }

  // Valid multi-asset double-entry transfer (atomic USD + EUR swap + fee)
  const witness = await proveLedgerTransition({
    preBalances,
    postings: [
      { account: 'alice', asset: 'USD', delta: -40_00n },
      { account: 'bob', asset: 'USD', delta: 39_50n },
      { account: 'treasury', asset: 'USD', delta: '50' },
      { account: 'bob', asset: 'EUR', delta: '-1000' },
      { account: 'alice', asset: 'EUR', delta: 10_00n },
    ],
    saltHex: '12'.repeat(32),
  })

  assert.equal(witness.format, LEDGER_TRANSITION_FORMAT)
  assert.deepEqual(witness.assetConservation, {
    EUR: { netDelta: '0', postingCount: 2, totalVolume: '1000' },
    USD: { netDelta: '0', postingCount: 3, totalVolume: '4000' },
  })
  assert.equal(witness.postProofs['alice']?.balances['USD'], '6000')
  assert.equal(witness.postProofs['alice']?.balances['EUR'], '6000')
  assert.equal(witness.postProofs['alice']?.balances['BTC'], '100000000')
  assert.equal(witness.postProofs['bob']?.balances['USD'], '6450')
  assert.equal(witness.postProofs['bob']?.balances['EUR'], '0')
  assert.equal(witness.postProofs['treasury']?.balances['USD'], '50')
  // Untouched account `carol` is not needlessly disclosed in the witness
  assert.equal(witness.preProofs['carol'], undefined)
  assert.equal(witness.postProofs['carol'], undefined)

  const verified = await verifyLedgerTransition(witness, { expectPreStateRoot: witness.preStateRoot })
  assert.equal(verified.ok, true)
  assert.equal(verified.reason, null)
  assert.deepEqual(verified.touchedAccounts, ['alice', 'bob', 'treasury'])
  assert.deepEqual(verified.verifiedAssets, ['EUR', 'USD'])

  // Unbalanced posting rejected with LEDGER_UNBALANCED:<asset>
  await assert.rejects(
    proveLedgerTransition({
      preBalances,
      postings: [
        { account: 'alice', asset: 'USD', delta: -10_00n },
        { account: 'bob', asset: 'USD', delta: 10_01n },
      ],
    }),
    /LEDGER_UNBALANCED:USD/u,
  )

  // Overdraft rejected with LEDGER_NEGATIVE_BALANCE:<account>:<asset>
  await assert.rejects(
    proveLedgerTransition({
      preBalances,
      postings: [
        { account: 'bob', asset: 'EUR', delta: -10_01n },
        { account: 'alice', asset: 'EUR', delta: 10_01n },
      ],
    }),
    /LEDGER_NEGATIVE_BALANCE:bob:EUR/u,
  )

  // Explicitly allowed negative account (e.g. issuance/treasury contra-account) succeeds
  const issuanceWitness = await proveLedgerTransition({
    preBalances,
    postings: [
      { account: 'treasury', asset: 'USD', delta: -500_00n },
      { account: 'alice', asset: 'USD', delta: 500_00n },
    ],
    allowNegativeAccounts: ['treasury'],
  })
  assert.equal((await verifyLedgerTransition(issuanceWitness, { allowNegativeAccounts: ['treasury'] })).ok, true)
  // Without allowing negative accounts, verifier rejects it
  const rejectIssuance = await verifyLedgerTransition(issuanceWitness)
  assert.equal(rejectIssuance.ok, false)
  assert.equal(rejectIssuance.reason, 'negative-balance:treasury:USD')

  // Tampered postProofs rejected
  const alicePost = witness.postProofs['alice']
  assert.ok(alicePost)
  const tamperedPostProofs = {
    ...witness,
    postProofs: {
      ...witness.postProofs,
      alice: {
        ...alicePost,
        balances: { ...alicePost.balances, USD: '999999' },
      },
    },
  }
  const failPostProof = await verifyLedgerTransition(tamperedPostProofs)
  assert.equal(failPostProof.ok, false)
  assert.equal(failPostProof.reason, 'post-proof-invalid:alice')

  // Tampered postStateRoot rejected
  const badRoot = (witness.postStateRoot.startsWith('0') ? '1' : '0') + witness.postStateRoot.slice(1)
  const failPostRoot = await verifyLedgerTransition({ ...witness, postStateRoot: badRoot })
  assert.equal(failPostRoot.ok, false)
  assert.match(failPostRoot.reason ?? '', /^post-proof-invalid:/u)

  // Silent tampering with untouched account `carol` in a forged postStateRoot is caught by Merkle frame preservation!
  const forgedPostTree = await buildStateMerkleTree({
    alice: { BTC: '100000000', EUR: '6000', USD: '6000' },
    bob: { EUR: '0', USD: '6450' },
    carol: { EUR: '20000', USD: '999999999' }, // silently minted funds into untouched account!
    treasury: { EUR: '0', USD: '50' },
  })
  const forgedAlicePost = forgedPostTree.prove('alice')
  const forgedBobPost = forgedPostTree.prove('bob')
  const forgedTreasuryPost = forgedPostTree.prove('treasury')
  assert.ok(forgedAlicePost && forgedBobPost && forgedTreasuryPost)
  const forgedWitness = {
    ...witness,
    postStateRoot: forgedPostTree.root,
    postProofs: {
      alice: { balances: { BTC: '100000000', EUR: '6000', USD: '6000' }, proof: forgedAlicePost },
      bob: { balances: { EUR: '0', USD: '6450' }, proof: forgedBobPost },
      treasury: { balances: { EUR: '0', USD: '50' }, proof: forgedTreasuryPost },
    },
  }
  const failFrame = await verifyLedgerTransition(forgedWitness)
  assert.equal(failFrame.ok, false)
  assert.equal(failFrame.reason, 'frame-preservation-failed')

  // Security regressions: "-0" rejected in postings & balances, and non-object/array balances rejected
  await assert.rejects(
    proveLedgerTransition({
      preBalances,
      postings: [{ account: 'alice', asset: 'USD', delta: '-0' }],
    }),
    /LEDGER_AMOUNT_INVALID/u,
  )

  const negZeroPostingWitness = {
    ...witness,
    postings: [{ account: 'alice', asset: 'USD', delta: '-0' }],
  }
  const failNegZero = await verifyLedgerTransition(negZeroPostingWitness)
  assert.equal(failNegZero.ok, false)
  assert.equal(failNegZero.reason, 'posting-malformed')

  const arrayBalancesWitness = {
    ...witness,
    preProofs: {
      ...witness.preProofs,
      alice: {
        ...witness.preProofs['alice']!,
        balances: [] as unknown as Record<string, string>,
      },
    },
  }
  const failArrayBalances = await verifyLedgerTransition(arrayBalancesWitness)
  assert.equal(failArrayBalances.ok, false)
  assert.equal(failArrayBalances.reason, 'proof-missing:alice')
})

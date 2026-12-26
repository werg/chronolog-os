// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { generateSigningKeyPair } from '@chronolog/peer-session/signing'
import { principalOf } from '../packages/wasm-os/src/principal.ts'
import {
  DISPUTE_VERDICT_FORMAT,
  QUANTUM_DISPUTE_FORMAT,
  QUANTUM_TRACE_FORMAT,
  buildTraceMerkleTree,
  commitmentsEqual,
  computeDisputeId,
  hashQuantumCommitment,
  openQuantumDispute,
  resolveDisputeTimeout,
  resolveLeafDispute,
  runInteractiveBisection,
  signDisputeMove,
  signDisputeVerdict,
  submitBisectionChoice,
  submitMidpointCommitment,
  verifyDisputeVerdict,
  verifyTraceStepProof,
  type LeafStepVerifier,
  type QuantumStepCommitment,
} from '../packages/wasm-os/src/verifiable-dispute.ts'

const DRV_HASH = 'cas:sha256-' + '1'.repeat(64)
const ENV_ROOT = 'cas:sha256-' + '2'.repeat(64)
const MODULE_REF = 'cas:sha256-' + '3'.repeat(64)
const DEFENDER_ID = 'a'.repeat(64)
const CHALLENGER_ID = 'b'.repeat(64)

function hex64(seed: number, salt: string): string {
  const tag = `${salt}-${seed.toString(16)}`
  let out = ''
  for (let i = 0; i < 64; i++) {
    const code = (tag.charCodeAt(i % tag.length) + i * 31 + seed * 17) & 0xf
    out += code.toString(16)
  }
  return out
}

function makeTrace(totalSteps: number, opts: { corruptAt?: number; corruptSalt?: string; startStep?: number } = {}): QuantumStepCommitment[] {
  const startStep = opts.startStep ?? 0
  const trace: QuantumStepCommitment[] = []
  let diverged = false
  for (let i = 0; i <= totalSteps; i++) {
    const stepIndex = startStep + i
    if (opts.corruptAt !== undefined && stepIndex >= opts.corruptAt) {
      diverged = true
    }
    const salt = diverged ? (opts.corruptSalt ?? 'corrupt') : 'honest'
    trace.push({
      stepIndex,
      ramRoot: `cas:sha256-${hex64(stepIndex, `${salt}-ram`)}`,
      checkpointRoot: `cas:sha256-${hex64(stepIndex, `${salt}-ckpt`)}`,
      inputDigest: `cas:sha256-${hex64(stepIndex, 'input')}`,
      outputDigest: `cas:sha256-${hex64(stepIndex, `${salt}-out`)}`,
      fuelUsed: i * 10_000 + (diverged ? 7 : 0),
    })
  }
  return trace
}

function makeOracleVerifier(
  honestTrace: readonly QuantumStepCommitment[],
  proofKind: 'zk-quantum-step' | 'canonical-execution' | 'dual-engine' = 'zk-quantum-step',
): LeafStepVerifier {
  const byStep = new Map(honestTrace.map(c => [c.stepIndex, c]))
  return req => {
    const expectedStart = byStep.get(req.fromStep)
    assert.ok(expectedStart, `missing start step ${req.fromStep}`)
    assert.equal(commitmentsEqual(req.agreedStart, expectedStart), true)
    const authoritativeEnd = byStep.get(req.toStep)
    assert.ok(authoritativeEnd, `missing end step ${req.toStep}`)
    return {
      authoritativeEnd,
      proofKind,
      proofRef: `cas:sha256-${hex64(req.toStep, 'proof')}`,
    }
  }
}

test('single-step dispute (N = 1) goes straight to leaf-resolution in 0 bisection rounds', async () => {
  const honest = makeTrace(1)
  const badDefender = makeTrace(1, { corruptAt: 1, corruptSalt: 'bad-def' })

  const state = await openQuantumDispute({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    defenderId: DEFENDER_ID,
    challengerId: CHALLENGER_ID,
    agreedStart: honest[0]!,
    defenderEnd: badDefender[1]!,
    challengerEnd: honest[1]!,
    nowMs: 1_000,
  })

  assert.equal(state.format, QUANTUM_DISPUTE_FORMAT)
  assert.equal(state.lo, 0)
  assert.equal(state.hi, 1)
  assert.equal(state.round, 0)
  assert.equal(state.maxRounds, 0)
  assert.equal(state.turn, 'leaf-resolution')

  const expectedId = await computeDisputeId({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    startStep: 0,
    endStep: 1,
    defenderId: DEFENDER_ID,
    challengerId: CHALLENGER_ID,
    startHash: await hashQuantumCommitment(honest[0]!),
    defenderEndHash: await hashQuantumCommitment(badDefender[1]!),
    challengerEndHash: await hashQuantumCommitment(honest[1]!),
    defenderTraceRoot: null,
  })
  assert.equal(state.disputeId, expectedId)

  // Cannot submit midpoint when already at leaf-resolution
  await assert.rejects(
    submitMidpointCommitment(state, {
      commitment: badDefender[0]!,
      nowMs: 1_100,
      signerId: DEFENDER_ID,
    }),
    /DISPUTE_WRONG_TURN/,
  )

  const resolved = await resolveLeafDispute(state, {
    verifyStep: makeOracleVerifier(honest, 'zk-quantum-step'),
    nowMs: 1_200,
  })

  assert.equal(resolved.turn, 'resolved')
  assert.equal(resolved.verdict.format, DISPUTE_VERDICT_FORMAT)
  assert.equal(resolved.verdict.disputeId, expectedId)
  assert.equal(resolved.verdict.faultyStep, 1)
  assert.equal(resolved.verdict.roundsTaken, 0)
  assert.equal(resolved.verdict.winner, 'challenger')
  assert.equal(resolved.verdict.loser, 'defender')
  assert.equal(resolved.verdict.winnerId, CHALLENGER_ID)
  assert.deepEqual(resolved.verdict.loserIds, [DEFENDER_ID])
  assert.equal(resolved.verdict.proofKind, 'zk-quantum-step')
  assert.deepEqual(resolved.verdict.authoritativeEnd, honest[1])

  // Also verify end-to-end driver handles N = 1 in 0 rounds
  const driven = await runInteractiveBisection({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    defenderId: DEFENDER_ID,
    challengerId: CHALLENGER_ID,
    defenderTrace: badDefender,
    challengerTrace: honest,
    verifyStep: makeOracleVerifier(honest, 'canonical-execution'),
  })
  assert.equal(driven.verdict.roundsTaken, 0)
  assert.equal(driven.verdict.faultyStep, 1)
  assert.equal(driven.verdict.winner, 'challenger')
})

test('multi-step disputes across N = 2, 16, 257, 1024 pinpoint exact faulty step in <= ceil(log2(N)) rounds for defender-lies, challenger-lies, and both-lie', async () => {
  const sizes = [2, 16, 257, 1024] as const

  for (const n of sizes) {
    const honest = makeTrace(n)
    const maxRounds = Math.ceil(Math.log2(n))
    const corruptionPoints = [...new Set([1, Math.floor(n / 2), n])]

    for (const corruptAt of corruptionPoints) {
      // 1. Defender lies at corruptAt
      {
        const badDefender = makeTrace(n, { corruptAt, corruptSalt: `def-lie-${n}-${corruptAt}` })
        const tree = await buildTraceMerkleTree(badDefender)
        const resolved = await runInteractiveBisection({
          drvHash: DRV_HASH,
          envRoot: ENV_ROOT,
          moduleRef: MODULE_REF,
          defenderId: DEFENDER_ID,
          challengerId: CHALLENGER_ID,
          defenderTrace: badDefender,
          challengerTrace: honest,
          defenderTraceRoot: tree.traceRoot,
          proveDefenderStep: step => tree.prove(step),
          verifyStep: makeOracleVerifier(honest, 'zk-quantum-step'),
        })
        assert.equal(resolved.turn, 'resolved')
        assert.equal(resolved.verdict.faultyStep, corruptAt, `defender-lies N=${n} corruptAt=${corruptAt}`)
        assert.ok(resolved.verdict.roundsTaken <= maxRounds, `rounds ${resolved.verdict.roundsTaken} > ${maxRounds}`)
        assert.equal(resolved.verdict.winner, 'challenger')
        assert.equal(resolved.verdict.loser, 'defender')
        assert.deepEqual(resolved.verdict.authoritativeEnd, honest[corruptAt])
      }

      // 2. Challenger lies at corruptAt (defender is honest)
      {
        const badChallenger = makeTrace(n, { corruptAt, corruptSalt: `chal-lie-${n}-${corruptAt}` })
        // Test callback trace providers as well
        const resolved = await runInteractiveBisection({
          drvHash: DRV_HASH,
          envRoot: ENV_ROOT,
          moduleRef: MODULE_REF,
          defenderId: DEFENDER_ID,
          challengerId: CHALLENGER_ID,
          startStep: 0,
          endStep: n,
          defenderTrace: step => honest[step]!,
          challengerTrace: step => badChallenger[step]!,
          verifyStep: makeOracleVerifier(honest, 'canonical-execution'),
        })
        assert.equal(resolved.verdict.faultyStep, corruptAt, `challenger-lies N=${n} corruptAt=${corruptAt}`)
        assert.ok(resolved.verdict.roundsTaken <= maxRounds)
        assert.equal(resolved.verdict.winner, 'defender')
        assert.equal(resolved.verdict.loser, 'challenger')
        assert.deepEqual(resolved.verdict.authoritativeEnd, honest[corruptAt])
      }

      // 3. Both lie at corruptAt with different bogus outputs
      {
        const badDefender = makeTrace(n, { corruptAt, corruptSalt: `both-def-${n}-${corruptAt}` })
        const badChallenger = makeTrace(n, { corruptAt, corruptSalt: `both-chal-${n}-${corruptAt}` })
        const resolved = await runInteractiveBisection({
          drvHash: DRV_HASH,
          envRoot: ENV_ROOT,
          moduleRef: MODULE_REF,
          defenderId: DEFENDER_ID,
          challengerId: CHALLENGER_ID,
          defenderTrace: badDefender,
          challengerTrace: badChallenger,
          verifyStep: makeOracleVerifier(honest, 'dual-engine'),
        })
        assert.equal(resolved.verdict.faultyStep, corruptAt, `both-lie N=${n} corruptAt=${corruptAt}`)
        assert.ok(resolved.verdict.roundsTaken <= maxRounds)
        assert.equal(resolved.verdict.winner, 'neither-both-faulty')
        assert.equal(resolved.verdict.loser, 'both')
        assert.equal(resolved.verdict.winnerId, null)
        assert.deepEqual(resolved.verdict.loserIds, [DEFENDER_ID, CHALLENGER_ID])
        assert.deepEqual(resolved.verdict.authoritativeEnd, honest[corruptAt])
      }
    }
  }
})

test('trace Merkle tree and anti-equivocation reject defender midpoint tampering with DISPUTE_EQUIVOCATION', async () => {
  const honest = makeTrace(16)
  const badDefender = makeTrace(16, { corruptAt: 5, corruptSalt: 'def-committed' })
  const tree = await buildTraceMerkleTree(badDefender)

  assert.equal(tree.format, QUANTUM_TRACE_FORMAT)
  assert.equal(tree.count, 17)

  // Every step in the committed trace verifies cleanly
  for (const step of [0, 1, 5, 8, 15, 16]) {
    const proof = tree.prove(step)
    assert.equal(proof.leafHash, await hashQuantumCommitment(badDefender[step]!))
    assert.equal(await verifyTraceStepProof(tree.traceRoot, badDefender[step]!, proof), true)
  }

  // Tampering with commitment, proof sibling, or traceRoot fails verification
  const midProof = tree.prove(8)
  const equivocatedMid: QuantumStepCommitment = { ...honest[8]! }
  assert.equal(await verifyTraceStepProof(tree.traceRoot, equivocatedMid, midProof), false)
  assert.equal(
    await verifyTraceStepProof(tree.traceRoot, badDefender[8]!, {
      ...midProof,
      siblings: midProof.siblings.map((s, idx) => (idx === 0 ? { ...s, hash: '0'.repeat(64) } : s)),
    }),
    false,
  )
  assert.equal(await verifyTraceStepProof('f'.repeat(64), badDefender[8]!, midProof), false)

  // Open dispute bound to defenderTraceRoot
  const state = await openQuantumDispute({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    defenderId: DEFENDER_ID,
    challengerId: CHALLENGER_ID,
    agreedStart: badDefender[0]!,
    defenderEnd: badDefender[16]!,
    challengerEnd: honest[16]!,
    defenderTraceRoot: tree.traceRoot,
    defenderStartProof: tree.prove(0),
    defenderEndProof: tree.prove(16),
    nowMs: 5_000,
  })

  // Defender omits proof -> DISPUTE_EQUIVOCATION
  await assert.rejects(
    submitMidpointCommitment(state, {
      commitment: badDefender[8]!,
      nowMs: 5_100,
      signerId: DEFENDER_ID,
    }),
    /DISPUTE_EQUIVOCATION/,
  )

  // Defender swaps midpoint commitment to honest[8] while presenting committed proof -> DISPUTE_EQUIVOCATION
  await assert.rejects(
    submitMidpointCommitment(state, {
      commitment: honest[8]!,
      traceProof: midProof,
      nowMs: 5_100,
      signerId: DEFENDER_ID,
    }),
    /DISPUTE_EQUIVOCATION/,
  )

  // Defender presents honest[8] with proof from a different Merkle tree -> DISPUTE_EQUIVOCATION
  const honestTree = await buildTraceMerkleTree(honest)
  await assert.rejects(
    submitMidpointCommitment(state, {
      commitment: honest[8]!,
      traceProof: honestTree.prove(8),
      nowMs: 5_100,
      signerId: DEFENDER_ID,
    }),
    /DISPUTE_EQUIVOCATION/,
  )

  // Defender submits committed midpoint + valid proof -> succeeds
  const afterMid = await submitMidpointCommitment(state, {
    commitment: badDefender[8]!,
    traceProof: midProof,
    nowMs: 5_100,
    signerId: DEFENDER_ID,
  })
  assert.equal(afterMid.turn, 'challenger')
  assert.equal(afterMid.pendingMidpoint?.stepIndex, 8)
})

test('invalid bisection choices, wrong turns, wrong signers, and no initial disagreement are cleanly rejected', async () => {
  const honest = makeTrace(8)
  const badDefender = makeTrace(8, { corruptAt: 6, corruptSalt: 'late-corrupt' })

  // No initial disagreement -> DISPUTE_NO_DISAGREEMENT
  await assert.rejects(
    openQuantumDispute({
      drvHash: DRV_HASH,
      envRoot: ENV_ROOT,
      moduleRef: MODULE_REF,
      defenderId: DEFENDER_ID,
      challengerId: CHALLENGER_ID,
      agreedStart: honest[0]!,
      defenderEnd: honest[8]!,
      challengerEnd: honest[8]!,
      nowMs: 1_000,
    }),
    /DISPUTE_NO_DISAGREEMENT/,
  )

  // Same party -> DISPUTE_SAME_PARTY
  await assert.rejects(
    openQuantumDispute({
      drvHash: DRV_HASH,
      envRoot: ENV_ROOT,
      moduleRef: MODULE_REF,
      defenderId: DEFENDER_ID,
      challengerId: DEFENDER_ID,
      agreedStart: honest[0]!,
      defenderEnd: badDefender[8]!,
      challengerEnd: honest[8]!,
      nowMs: 1_000,
    }),
    /DISPUTE_SAME_PARTY/,
  )

  // Invalid range (start >= end) -> DISPUTE_INVALID_RANGE
  await assert.rejects(
    openQuantumDispute({
      drvHash: DRV_HASH,
      envRoot: ENV_ROOT,
      moduleRef: MODULE_REF,
      defenderId: DEFENDER_ID,
      challengerId: CHALLENGER_ID,
      startStep: 8,
      endStep: 8,
      agreedStart: honest[8]!,
      defenderEnd: badDefender[8]!,
      challengerEnd: honest[8]!,
      nowMs: 1_000,
    }),
    /DISPUTE_INVALID_RANGE/,
  )

  const opened = await openQuantumDispute({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    defenderId: DEFENDER_ID,
    challengerId: CHALLENGER_ID,
    agreedStart: honest[0]!,
    defenderEnd: badDefender[8]!,
    challengerEnd: honest[8]!,
    nowMs: 1_000,
  })

  // Wrong signer during defender turn -> DISPUTE_WRONG_SIGNER
  await assert.rejects(
    submitMidpointCommitment(opened, {
      commitment: badDefender[4]!,
      nowMs: 1_100,
      signerId: CHALLENGER_ID,
    }),
    /DISPUTE_WRONG_SIGNER/,
  )

  // Challenger cannot bisect before defender submits midpoint -> DISPUTE_WRONG_TURN
  await assert.rejects(
    submitBisectionChoice(opened, {
      side: 'right',
      challengerMidCommitment: honest[4]!,
      nowMs: 1_100,
      signerId: CHALLENGER_ID,
    }),
    /DISPUTE_WRONG_TURN/,
  )

  // Wrong midpoint step index -> DISPUTE_INVALID_MIDPOINT_STEP
  await assert.rejects(
    submitMidpointCommitment(opened, {
      commitment: badDefender[3]!,
      nowMs: 1_100,
      signerId: DEFENDER_ID,
    }),
    /DISPUTE_INVALID_MIDPOINT_STEP/,
  )

  // Cannot resolve leaf before hi - lo === 1 -> DISPUTE_NOT_AT_LEAF
  await assert.rejects(
    resolveLeafDispute(opened, {
      verifyStep: makeOracleVerifier(honest),
      nowMs: 1_100,
    }),
    /DISPUTE_NOT_AT_LEAF/,
  )

  // Defender submits valid midpoint at step 4 (agrees with honest[4] since corruption is at 6)
  const afterMid4 = await submitMidpointCommitment(opened, {
    commitment: badDefender[4]!,
    nowMs: 1_100,
    signerId: DEFENDER_ID,
  })

  // Defender cannot submit again during challenger turn -> DISPUTE_WRONG_TURN
  await assert.rejects(
    submitMidpointCommitment(afterMid4, {
      commitment: badDefender[4]!,
      nowMs: 1_150,
      signerId: DEFENDER_ID,
    }),
    /DISPUTE_WRONG_TURN/,
  )

  // Wrong signer during challenger turn -> DISPUTE_WRONG_SIGNER
  await assert.rejects(
    submitBisectionChoice(afterMid4, {
      side: 'right',
      challengerMidCommitment: honest[4]!,
      nowMs: 1_200,
      signerId: DEFENDER_ID,
    }),
    /DISPUTE_WRONG_SIGNER/,
  )

  // Choosing 'left' when midpoints AGREE -> DISPUTE_INVALID_BISECTION_CHOICE
  await assert.rejects(
    submitBisectionChoice(afterMid4, {
      side: 'left',
      challengerMidCommitment: honest[4]!,
      nowMs: 1_200,
      signerId: CHALLENGER_ID,
    }),
    /DISPUTE_INVALID_BISECTION_CHOICE/,
  )

  // Valid 'right' narrows window to [4, 8]
  const afterRight = await submitBisectionChoice(afterMid4, {
    side: 'right',
    challengerMidCommitment: honest[4]!,
    nowMs: 1_200,
    signerId: CHALLENGER_ID,
  })
  assert.equal(afterRight.lo, 4)
  assert.equal(afterRight.hi, 8)
  assert.equal(afterRight.round, 1)

  // Defender submits midpoint at step 6 (DISAGREES with honest[6])
  const afterMid6 = await submitMidpointCommitment(afterRight, {
    commitment: badDefender[6]!,
    nowMs: 1_300,
    signerId: DEFENDER_ID,
  })

  // Choosing 'right' when midpoints DISAGREE -> DISPUTE_INVALID_BISECTION_CHOICE
  await assert.rejects(
    submitBisectionChoice(afterMid6, {
      side: 'right',
      challengerMidCommitment: honest[6]!,
      nowMs: 1_400,
      signerId: CHALLENGER_ID,
    }),
    /DISPUTE_INVALID_BISECTION_CHOICE/,
  )
})

test('timeout default victory works after stepTimeoutMs and is rejected before or at stepTimeoutMs', async () => {
  const honest = makeTrace(8)
  const badDefender = makeTrace(8, { corruptAt: 3 })

  const opened = await openQuantumDispute({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    defenderId: DEFENDER_ID,
    challengerId: CHALLENGER_ID,
    agreedStart: honest[0]!,
    defenderEnd: badDefender[8]!,
    challengerEnd: honest[8]!,
    stepTimeoutMs: 5_000,
    nowMs: 10_000,
  })

  // Before timeout and exactly at deadline -> DISPUTE_TIMEOUT_NOT_REACHED
  assert.throws(() => resolveDisputeTimeout(opened, 14_999), /DISPUTE_TIMEOUT_NOT_REACHED/)
  assert.throws(() => resolveDisputeTimeout(opened, 15_000), /DISPUTE_TIMEOUT_NOT_REACHED/)

  // After deadline while turn === 'defender' -> challenger wins by timeout
  const defenderTimedOut = resolveDisputeTimeout(opened, 15_001)
  assert.equal(defenderTimedOut.turn, 'resolved')
  assert.equal(defenderTimedOut.verdict.reason, 'timeout')
  assert.equal(defenderTimedOut.verdict.proofKind, 'timeout')
  assert.equal(defenderTimedOut.verdict.winner, 'challenger')
  assert.equal(defenderTimedOut.verdict.loser, 'defender')
  assert.equal(defenderTimedOut.verdict.winnerId, CHALLENGER_ID)
  assert.deepEqual(defenderTimedOut.verdict.loserIds, [DEFENDER_ID])
  assert.equal(defenderTimedOut.verdict.faultyStep, null)

  // Now advance to challenger's turn and test challenger timeout
  const afterMid = await submitMidpointCommitment(opened, {
    commitment: badDefender[4]!,
    nowMs: 12_000,
    signerId: DEFENDER_ID,
  })
  assert.throws(() => resolveDisputeTimeout(afterMid, 17_000), /DISPUTE_TIMEOUT_NOT_REACHED/)

  const challengerTimedOut = resolveDisputeTimeout(afterMid, 17_001)
  assert.equal(challengerTimedOut.turn, 'resolved')
  assert.equal(challengerTimedOut.verdict.reason, 'timeout')
  assert.equal(challengerTimedOut.verdict.winner, 'defender')
  assert.equal(challengerTimedOut.verdict.loser, 'challenger')
  assert.equal(challengerTimedOut.verdict.winnerId, DEFENDER_ID)
  assert.deepEqual(challengerTimedOut.verdict.loserIds, [CHALLENGER_ID])

  // Cannot time out an already-resolved dispute
  assert.throws(() => resolveDisputeTimeout(challengerTimedOut, 99_999), /DISPUTE_NOT_AWAITING_PARTY/)
})

test('real ML-DSA-65 signDisputeVerdict / verifyDisputeVerdict and optional signed moves accept valid signatures and reject tampering or wrong signers', async () => {
  const arbiter = await generateSigningKeyPair()
  const other = await generateSigningKeyPair()
  const defenderKey = await generateSigningKeyPair()
  const challengerKey = await generateSigningKeyPair()

  const bytesToHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
  const arbiterPubHex = bytesToHex(arbiter.publicKey)
  const arbiterId = principalOf(arbiterPubHex)
  const otherPubHex = bytesToHex(other.publicKey)
  const otherId = principalOf(otherPubHex)
  const defenderId = principalOf(bytesToHex(defenderKey.publicKey))
  const challengerId = principalOf(bytesToHex(challengerKey.publicKey))

  const honest = makeTrace(4)
  const badDefender = makeTrace(4, { corruptAt: 2 })

  // Exercise optional ML-DSA-65 signed bisection moves
  let state = await openQuantumDispute({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    defenderId,
    challengerId,
    agreedStart: honest[0]!,
    defenderEnd: badDefender[4]!,
    challengerEnd: honest[4]!,
    nowMs: 2_000,
  })

  const signedMid = await signDisputeMove(
    {
      kind: 'midpoint',
      disputeId: state.disputeId,
      round: state.round,
      signerId: defenderId,
      commitment: badDefender[2]!,
    },
    defenderKey.privateKey,
  )

  // Tampered move signature is rejected
  await assert.rejects(
    submitMidpointCommitment(state, {
      commitment: badDefender[2]!,
      nowMs: 2_100,
      signerId: defenderId,
      signature: signedMid.signature,
      signerPublicKey: otherPubHex,
    }),
    /DISPUTE_INVALID_SIGNATURE/,
  )

  state = await submitMidpointCommitment(state, {
    commitment: badDefender[2]!,
    nowMs: 2_100,
    signerId: defenderId,
    signature: signedMid.signature,
    signerPublicKey: signedMid.signerPublicKey,
  })

  const signedChoice = await signDisputeMove(
    {
      kind: 'bisect',
      disputeId: state.disputeId,
      round: state.round,
      signerId: challengerId,
      side: 'left',
      challengerMidCommitment: honest[2]!,
    },
    challengerKey.privateKey,
  )
  state = await submitBisectionChoice(state, {
    side: 'left',
    challengerMidCommitment: honest[2]!,
    nowMs: 2_200,
    signerId: challengerId,
    signature: signedChoice.signature,
    signerPublicKey: signedChoice.signerPublicKey,
  })

  // Finish remaining round [0, 2] -> mid 1 -> right [1, 2] -> leaf 2
  state = await submitMidpointCommitment(state, {
    commitment: badDefender[1]!,
    nowMs: 2_300,
    signerId: defenderId,
  })
  state = await submitBisectionChoice(state, {
    side: 'right',
    challengerMidCommitment: honest[1]!,
    nowMs: 2_400,
    signerId: challengerId,
  })

  const resolved = await resolveLeafDispute(state, {
    verifyStep: makeOracleVerifier(honest, 'zk-quantum-step'),
    nowMs: 2_500,
  })
  assert.equal(resolved.verdict.faultyStep, 2)
  assert.equal(resolved.verdict.winner, 'challenger')

  // Sign and verify verdict with real ML-DSA-65
  const signedVerdict = await signDisputeVerdict(resolved.verdict, arbiter.privateKey)
  assert.equal(signedVerdict.signer, arbiterPubHex)
  assert.equal(signedVerdict.signerId, arbiterId)

  assert.equal(await verifyDisputeVerdict(signedVerdict), true)
  assert.equal(await verifyDisputeVerdict(signedVerdict, arbiterPubHex), true)
  assert.equal(await verifyDisputeVerdict(signedVerdict, arbiterId), true)

  // Wrong expected signer (full key or principal id) rejected
  assert.equal(await verifyDisputeVerdict(signedVerdict, otherPubHex), false)
  assert.equal(await verifyDisputeVerdict(signedVerdict, otherId), false)

  // Tampered verdict payload rejected
  assert.equal(
    await verifyDisputeVerdict(
      {
        ...signedVerdict,
        verdict: { ...signedVerdict.verdict, winner: 'defender' },
      },
      arbiterId,
    ),
    false,
  )

  // Tampered faultyStep rejected
  assert.equal(
    await verifyDisputeVerdict(
      {
        ...signedVerdict,
        verdict: { ...signedVerdict.verdict, faultyStep: 3 },
      },
      arbiterId,
    ),
    false,
  )

  // Tampered signerId rejected
  assert.equal(
    await verifyDisputeVerdict({
      ...signedVerdict,
      signerId: otherId,
    }),
    false,
  )

  // Wrong signer public key swapped into envelope rejected
  assert.equal(
    await verifyDisputeVerdict({
      ...signedVerdict,
      signer: otherPubHex,
      signerId: otherId,
    }),
    false,
  )
})

test('security regressions: non-hex signerId spoofing, requireSignatures, odd-node promotion, boundary proofs, timestamp/timeout hardening, disputeId binding, and overflow-safe midpoint', async () => {
  const defenderKey = await generateSigningKeyPair()
  const challengerKey = await generateSigningKeyPair()
  const bytesToHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
  const defenderPrincipal = principalOf(bytesToHex(defenderKey.publicKey))
  const challengerPrincipal = principalOf(bytesToHex(challengerKey.publicKey))

  const honest = makeTrace(4)
  const badDefender = makeTrace(4, { corruptAt: 2 })

  // 1. Non-hex signerId cannot be spoofed with an arbitrary keypair
  const nonHexState = await openQuantumDispute({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    defenderId: 'defender-alice',
    challengerId: 'challenger-bob',
    agreedStart: honest[0]!,
    defenderEnd: badDefender[4]!,
    challengerEnd: honest[4]!,
    nowMs: 1_000,
  })
  const spoofedMid = await signDisputeMove(
    {
      kind: 'midpoint',
      disputeId: nonHexState.disputeId,
      round: nonHexState.round,
      signerId: 'defender-alice',
      commitment: badDefender[2]!,
    },
    defenderKey.privateKey,
  )
  await assert.rejects(
    submitMidpointCommitment(nonHexState, {
      commitment: badDefender[2]!,
      nowMs: 1_100,
      signerId: 'defender-alice',
      signature: spoofedMid.signature,
      signerPublicKey: spoofedMid.signerPublicKey,
    }),
    /DISPUTE_INVALID_SIGNATURE/,
  )

  // 2. requireSignatures enforces signed moves on every turn
  const reqSigState = await openQuantumDispute({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    defenderId: defenderPrincipal,
    challengerId: challengerPrincipal,
    agreedStart: honest[0]!,
    defenderEnd: badDefender[4]!,
    challengerEnd: honest[4]!,
    requireSignatures: true,
    stepTimeoutMs: 5_000,
    nowMs: 1_000,
  })
  assert.equal(reqSigState.requireSignatures, true)

  // Unsigned midpoint rejected
  await assert.rejects(
    submitMidpointCommitment(reqSigState, {
      commitment: badDefender[2]!,
      nowMs: 1_100,
      signerId: defenderPrincipal,
    }),
    /DISPUTE_INVALID_SIGNATURE/,
  )

  // Signed midpoint succeeds
  const validMidSig = await signDisputeMove(
    {
      kind: 'midpoint',
      disputeId: reqSigState.disputeId,
      round: reqSigState.round,
      signerId: defenderPrincipal,
      commitment: badDefender[2]!,
    },
    defenderKey.privateKey,
  )
  const afterSignedMid = await submitMidpointCommitment(reqSigState, {
    commitment: badDefender[2]!,
    nowMs: 1_100,
    signerId: defenderPrincipal,
    signature: validMidSig.signature,
    signerPublicKey: validMidSig.signerPublicKey,
  })

  // Unsigned bisection choice rejected
  await assert.rejects(
    submitBisectionChoice(afterSignedMid, {
      side: 'left',
      challengerMidCommitment: honest[2]!,
      nowMs: 1_200,
      signerId: challengerPrincipal,
    }),
    /DISPUTE_INVALID_SIGNATURE/,
  )

  // 3. Odd-node promotion, (startStep, count) commitment, and sibling bit-position verification
  const trace3 = makeTrace(2, { startStep: 10 }) // steps 10, 11, 12 (3 leaves)
  const tree3 = await buildTraceMerkleTree(trace3)
  assert.equal(tree3.startStep, 10)
  assert.equal(tree3.count, 3)

  for (const step of [10, 11, 12]) {
    const p = tree3.prove(step)
    assert.equal(p.startStep, 10)
    assert.equal(p.count, 3)
    assert.equal(await verifyTraceStepProof(tree3.traceRoot, trace3[step - 10]!, p), true)
  }
  // Rightmost odd leaf (index 2 of 3) is promoted at level 0 so it has only 1 sibling (at level 1)
  assert.equal(tree3.prove(12).siblings.length, 1)
  assert.equal(tree3.prove(12).siblings[0]?.position, 'left')

  // Tampered startStep, count, or sibling position bit fails verification
  const proof10 = tree3.prove(10)
  assert.equal(await verifyTraceStepProof(tree3.traceRoot, trace3[0]!, { ...proof10, startStep: 9 }), false)
  assert.equal(await verifyTraceStepProof(tree3.traceRoot, trace3[0]!, { ...proof10, count: 4 }), false)
  assert.equal(
    await verifyTraceStepProof(tree3.traceRoot, trace3[0]!, {
      ...proof10,
      siblings: proof10.siblings.map((s, i) => (i === 0 ? { ...s, position: 'left' as const } : s)),
    }),
    false,
  )

  // 4. openQuantumDispute requires both defenderStartProof and defenderEndProof when defenderTraceRoot is set
  const defTree = await buildTraceMerkleTree(badDefender)
  await assert.rejects(
    openQuantumDispute({
      drvHash: DRV_HASH,
      envRoot: ENV_ROOT,
      moduleRef: MODULE_REF,
      defenderId: DEFENDER_ID,
      challengerId: CHALLENGER_ID,
      agreedStart: badDefender[0]!,
      defenderEnd: badDefender[4]!,
      challengerEnd: honest[4]!,
      defenderTraceRoot: defTree.traceRoot,
      nowMs: 1_000,
    }),
    /DISPUTE_EQUIVOCATION/,
  )
  await assert.rejects(
    openQuantumDispute({
      drvHash: DRV_HASH,
      envRoot: ENV_ROOT,
      moduleRef: MODULE_REF,
      defenderId: DEFENDER_ID,
      challengerId: CHALLENGER_ID,
      agreedStart: badDefender[0]!,
      defenderEnd: badDefender[4]!,
      challengerEnd: honest[4]!,
      defenderTraceRoot: defTree.traceRoot,
      defenderStartProof: defTree.prove(0),
      nowMs: 1_000,
    }),
    /DISPUTE_EQUIVOCATION/,
  )

  // 5. Timestamp regression & step timeout enforcement
  const opened = await openQuantumDispute({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    defenderId: DEFENDER_ID,
    challengerId: CHALLENGER_ID,
    agreedStart: honest[0]!,
    defenderEnd: badDefender[4]!,
    challengerEnd: honest[4]!,
    stepTimeoutMs: 1_000,
    nowMs: 5_000,
  })
  // Timestamp regression on midpoint
  await assert.rejects(
    submitMidpointCommitment(opened, {
      commitment: badDefender[2]!,
      nowMs: 4_999,
      signerId: DEFENDER_ID,
    }),
    /DISPUTE_TIMESTAMP_REGRESSION/,
  )
  // Timed-out midpoint move rejected
  await assert.rejects(
    submitMidpointCommitment(opened, {
      commitment: badDefender[2]!,
      nowMs: 6_001,
      signerId: DEFENDER_ID,
    }),
    /DISPUTE_STEP_TIMED_OUT/,
  )

  const midOk = await submitMidpointCommitment(opened, {
    commitment: badDefender[2]!,
    nowMs: 5_500,
    signerId: DEFENDER_ID,
  })
  // Timestamp regression on bisection choice
  await assert.rejects(
    submitBisectionChoice(midOk, {
      side: 'left',
      challengerMidCommitment: honest[2]!,
      nowMs: 5_499,
      signerId: CHALLENGER_ID,
    }),
    /DISPUTE_TIMESTAMP_REGRESSION/,
  )
  // Timed-out bisection choice rejected
  await assert.rejects(
    submitBisectionChoice(midOk, {
      side: 'left',
      challengerMidCommitment: honest[2]!,
      nowMs: 6_501,
      signerId: CHALLENGER_ID,
    }),
    /DISPUTE_STEP_TIMED_OUT/,
  )

  // Timestamp regression on resolveLeafDispute
  const leafState = await openQuantumDispute({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    defenderId: DEFENDER_ID,
    challengerId: CHALLENGER_ID,
    agreedStart: honest[0]!,
    defenderEnd: makeTrace(1, { corruptAt: 1 })[1]!,
    challengerEnd: honest[1]!,
    nowMs: 5_000,
  })
  await assert.rejects(
    resolveLeafDispute(leafState, {
      verifyStep: makeOracleVerifier(honest),
      nowMs: 4_999,
    }),
    /DISPUTE_TIMESTAMP_REGRESSION/,
  )

  // 6. computeDisputeId binds moduleRef, boundary commitment hashes, and defenderTraceRoot
  const baseIdArgs = {
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    startStep: 0,
    endStep: 4,
    defenderId: DEFENDER_ID,
    challengerId: CHALLENGER_ID,
    startHash: await hashQuantumCommitment(honest[0]!),
    defenderEndHash: await hashQuantumCommitment(badDefender[4]!),
    challengerEndHash: await hashQuantumCommitment(honest[4]!),
    defenderTraceRoot: null as string | null,
  }
  const baseId = await computeDisputeId(baseIdArgs)
  assert.notEqual(await computeDisputeId({ ...baseIdArgs, moduleRef: 'cas:sha256-' + '9'.repeat(64) }), baseId)
  assert.notEqual(await computeDisputeId({ ...baseIdArgs, startHash: '0'.repeat(64) }), baseId)
  assert.notEqual(await computeDisputeId({ ...baseIdArgs, defenderEndHash: '0'.repeat(64) }), baseId)
  assert.notEqual(await computeDisputeId({ ...baseIdArgs, challengerEndHash: '0'.repeat(64) }), baseId)
  assert.notEqual(await computeDisputeId({ ...baseIdArgs, defenderTraceRoot: defTree.traceRoot }), baseId)

  // 7. Overflow-safe midpoint for high step indices near Number.MAX_SAFE_INTEGER
  const baseHigh = Number.MAX_SAFE_INTEGER - 10
  const highHonest = makeTrace(4, { startStep: baseHigh })
  const highBad = makeTrace(4, { startStep: baseHigh, corruptAt: baseHigh + 3 })
  const highOpened = await openQuantumDispute({
    drvHash: DRV_HASH,
    envRoot: ENV_ROOT,
    moduleRef: MODULE_REF,
    defenderId: DEFENDER_ID,
    challengerId: CHALLENGER_ID,
    agreedStart: highHonest[0]!,
    defenderEnd: highBad[4]!,
    challengerEnd: highHonest[4]!,
    nowMs: 1_000,
  })
  const afterHighMid = await submitMidpointCommitment(highOpened, {
    commitment: highBad[2]!, // stepIndex === baseHigh + 2 (lo + hi would overflow MAX_SAFE_INTEGER!)
    nowMs: 1_100,
    signerId: DEFENDER_ID,
  })
  assert.equal(afterHighMid.pendingMidpoint?.stepIndex, baseHigh + 2)

  defenderKey.privateKey.destroy()
  challengerKey.privateKey.destroy()
})

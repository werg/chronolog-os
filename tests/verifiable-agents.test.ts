// SPDX-License-Identifier: MIT
// Tests for Live On-Log Agent Axioms, Conformance Certificates & Verifiable Agent Session Engine
// (`packages/wasm-os/src/verifiable-agents.ts`).
// Uses real cryptography (ML-DSA-65 governance & co-approval quorums, WebCrypto ECDSA P-256 zkTLS
// inference receipts with redacted API keys, real Merkle double-entry ledger transitions, and real
// Wasm execution via `runVerifiableProgram` including a custom proof-carrying Wasm predicate).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { bytesToHex } from '@chronolog/peer-session'
import {
  casRef,
  ContentAddressedStore,
  MemoryBytesStore,
  putBlobDag,
} from '@chronolog/peer-session/kernel'
import { generateSigningKeyPair } from '@chronolog/peer-session/signing'
import { HTTP_RECEIPT_FORMAT, httpRequestDigest, type HttpReceipt } from '../packages/wasm-os/src/http.ts'
import { sha256Hex } from '../packages/wasm-os/src/internal/util.ts'
import { principalOf } from '../packages/wasm-os/src/principal.ts'
import {
  AGENT_AXIOMS_FORMAT,
  AGENT_CO_APPROVAL_DOMAIN,
  AGENT_SESSION_FORMAT,
  appendVerifiedAgentTurn,
  AXIOM_CONFORMANCE_FORMAT,
  computeAgentActionDigest,
  createAgentAxiomSet,
  createAgentCoApproval,
  createAgentSession,
  evaluateAgentAxioms,
  upgradeSessionAxioms,
  verifyAgentAxiomSet,
  verifyAgentSession,
  type AgentAction,
  type AgentGovernancePolicy,
} from '../packages/wasm-os/src/verifiable-agents.ts'
import { createQuorumCertificate, proveLedgerTransition } from '../packages/wasm-os/src/verifiable-circuits.ts'
import {
  computeTeeKeyId,
  exportTeePublicKeySpki,
  signTeeAttestation,
  type TeeTrustPolicy,
} from '../packages/wasm-os/src/verifiable-tee.ts'
import {
  attachHttpOriginProof,
  computeHttpOriginSignerId,
  createRedactedTranscript,
  exportHttpOriginPublicKeySpki,
  signHttpOriginProof,
  type HttpOriginTrustPolicy,
  type VerifiableHttpReceipt,
} from '../packages/wasm-os/src/verifiable-http.ts'
import {
  runVerifiableProgram,
  verifyVerifiableTranscript,
} from '../packages/wasm-os/src/verifiable-lane.ts'

const base64Wasm = new Uint8Array(readFileSync(new URL('fixtures/zk/base64.wasm', import.meta.url)))

function makeCas(): ContentAddressedStore {
  return new ContentAddressedStore({ store: new MemoryBytesStore() })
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

async function makeZkTlsInferenceFixture(options: {
  readonly redactApiKey: boolean
  readonly fetchedAtMs: number
  readonly responseBody?: string
}): Promise<{ readonly receipt: VerifiableHttpReceipt; readonly httpPolicy: HttpOriginTrustPolicy }> {
  const notaryPair = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )
  const notarySpki = await exportHttpOriginPublicKeySpki(notaryPair.publicKey)
  const notaryId = await computeHttpOriginSignerId(notarySpki)

  const url = 'https://api.inference.example/v1/responses'
  const method = 'POST'
  const responseBody = options.responseBody ?? JSON.stringify({ id: 'resp_01', decision: 'approve_invoice' })
  const responseSha256 = await sha256Hex(responseBody)
  const requestDigest = await httpRequestDigest({
    method,
    url,
    body: { model: 'verifiable-agent-v1', prompt: 'Summarize workspace report' },
  })

  const secretToken = 'sk-live-agent-secret-9999'
  const rawHttpRequest =
    `POST /v1/responses HTTP/1.1\r\n` +
    `Host: api.inference.example\r\n` +
    `Authorization: Bearer ${secretToken}\r\n` +
    `Content-Type: application/json\r\n\r\n` +
    `{"model":"verifiable-agent-v1"}`

  const authValueStart = rawHttpRequest.indexOf(`Bearer ${secretToken}`)
  const authValueEnd = authValueStart + `Bearer ${secretToken}`.length
  const redactedRequest = await createRedactedTranscript(
    rawHttpRequest,
    options.redactApiKey
      ? [{ start: authValueStart, end: authValueEnd, label: 'bearer-token' }]
      : [],
  )

  const httpReceipt: HttpReceipt = {
    format: HTTP_RECEIPT_FORMAT,
    id: 'http-req-001',
    requestDigest,
    origin: 'https://api.inference.example',
    approval: 'origin',
    via: 'direct',
    fetchedAtMs: options.fetchedAtMs,
    status: 200,
    sha256: responseSha256,
  }

  const originProof = await signHttpOriginProof(
    {
      provider: 'tlsnotary',
      serverName: 'api.inference.example',
      requestDigest,
      method,
      url,
      status: 200,
      responseSha256,
      fetchedAtMs: options.fetchedAtMs,
      redactedRequest,
    },
    [
      {
        algorithm: 'ecdsa-p256-sha256',
        privateKey: notaryPair.privateKey,
        publicKey: notaryPair.publicKey,
      },
    ],
  )

  const receipt = attachHttpOriginProof(httpReceipt, originProof)
  const httpPolicy: HttpOriginTrustPolicy = {
    allowedProviders: ['tlsnotary'],
    trustedNotaries: [notaryId],
    allowedServerNames: ['api.inference.example'],
    requireRedactedAuth: true,
    nowMs: options.fetchedAtMs + 500,
    maxAgeMs: 60_000,
  }

  return { receipt, httpPolicy }
}

function uleb128(value: number): number[] {
  const out: number[] = []
  let v = value >>> 0
  do {
    let byte = v & 0x7f
    v >>>= 7
    if (v !== 0) byte |= 0x80
    out.push(byte)
  } while (v !== 0)
  return out
}

function sleb128(value: number): number[] {
  const out: number[] = []
  let more = true
  let v = value | 0
  while (more) {
    let byte = v & 0x7f
    v >>= 7
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false
    } else {
      byte |= 0x80
    }
    out.push(byte)
  }
  return out
}

function wasmSection(id: number, body: readonly number[]): number[] {
  return [id, ...uleb128(body.length), ...body]
}

function wasmString(text: string): number[] {
  const bytes = [...new TextEncoder().encode(text)]
  return [...uleb128(bytes.length), ...bytes]
}

/**
 * Construct a real, spec-valid WASI Preview 1 Wasm predicate binary that:
 * 1. Calls `wasi_snapshot_preview1.fd_read` to read canonical JSON stdin into linear memory `[64..4160)`
 * 2. Scans the received stdin bytes for a 3-byte ASCII forbidden marker (e.g. `"BAN"`)
 * 3. Calls `wasi_snapshot_preview1.proc_exit(1)` if stdin is empty or contains the marker, else `proc_exit(0)`
 */
function buildStdinMarkerPredicateWasm(forbidden3Ascii: string): Uint8Array<ArrayBuffer> {
  assert.equal(forbidden3Ascii.length, 3, 'forbidden marker must be 3 ASCII bytes')
  const b0 = forbidden3Ascii.charCodeAt(0)
  const b1 = forbidden3Ascii.charCodeAt(1)
  const b2 = forbidden3Ascii.charCodeAt(2)

  // Type section:
  // type 0: (i32, i32, i32, i32) -> (i32)  [fd_read]
  // type 1: (i32) -> ()                    [proc_exit]
  // type 2: () -> ()                       [_start]
  const typeSection = wasmSection(1, [
    3,
    0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f,
    0x60, 1, 0x7f, 0,
    0x60, 0, 0,
  ])

  // Import section:
  // func 0: wasi_snapshot_preview1.fd_read (type 0)
  // func 1: wasi_snapshot_preview1.proc_exit (type 1)
  const importSection = wasmSection(2, [
    2,
    ...wasmString('wasi_snapshot_preview1'), ...wasmString('fd_read'), 0x00, 0,
    ...wasmString('wasi_snapshot_preview1'), ...wasmString('proc_exit'), 0x00, 1,
  ])

  // Function section: 1 local func (func index 2) of type 2
  const funcSection = wasmSection(3, [1, 2])

  // Memory section: 1 page (min=1)
  const memSection = wasmSection(5, [1, 0x00, 1])

  // Export section: `_start` -> func 2, `memory` -> mem 0
  const exportSection = wasmSection(7, [
    2,
    ...wasmString('_start'), 0x00, 2,
    ...wasmString('memory'), 0x02, 0,
  ])

  // Code section: body of `_start`
  // locals: 2 x i32 (local 0 = nread, local 1 = i)
  const body: number[] = [
    1, 2, 0x7f,
    // fd_read(fd=0, iovs=0, iovs_len=1, nread_ptr=8)
    0x41, 0,
    0x41, 0,
    0x41, 1,
    0x41, 8,
    0x10, 0, // call fd_read
    0x1a,    // drop errno
    // local 0 = i32.load(addr=8)
    0x41, 8,
    0x28, 2, 0, // i32.load align=2 offset=0
    0x21, 0,    // local.set 0
    // if (nread < 3) proc_exit(1)
    0x20, 0,
    0x41, 3,
    0x49,       // i32.lt_u
    0x04, 0x40, // if (void)
      0x41, 1,
      0x10, 1,  // call proc_exit(1)
    0x0b,       // end if
    // i = 0
    0x41, 0,
    0x21, 1,
    // block $done
    0x02, 0x40,
      // loop $loop
      0x03, 0x40,
        // if (i + 2 >= nread) br $done (depth 1)
        0x20, 1,
        0x41, 2,
        0x6a,     // i32.add
        0x20, 0,
        0x4f,     // i32.ge_u
        0x0d, 1,  // br_if 1
        // check mem[64+i]==b0 && mem[65+i]==b1 && mem[66+i]==b2
        0x20, 1, 0x2d, 0, ...uleb128(64), 0x41, ...sleb128(b0), 0x46,
        0x20, 1, 0x2d, 0, ...uleb128(65), 0x41, ...sleb128(b1), 0x46,
        0x71, // i32.and
        0x20, 1, 0x2d, 0, ...uleb128(66), 0x41, ...sleb128(b2), 0x46,
        0x71, // i32.and
        0x04, 0x40, // if (match)
          0x41, 1,
          0x10, 1,  // call proc_exit(1)
        0x0b,       // end if
        // i = i + 1
        0x20, 1,
        0x41, 1,
        0x6a,
        0x21, 1,
        0x0c, 0,    // br $loop
      0x0b,         // end loop
    0x0b,           // end block
    // proc_exit(0)
    0x41, 0,
    0x10, 1,
    0x0b,           // end function
  ]
  const codeSection = wasmSection(10, [1, ...uleb128(body.length), ...body])

  // Data section: active segment at memory 0, offset 0 -> iov { buf: 64, len: 4096 }
  const iovData = [
    0x40, 0x00, 0x00, 0x00, // buf = 64
    0x00, 0x10, 0x00, 0x00, // len = 4096
  ]
  const dataSection = wasmSection(11, [
    1,
    0x00,       // active segment, memory 0
    0x41, 0,    // i32.const 0
    0x0b,       // end expr
    ...uleb128(iovData.length),
    ...iovData,
  ])

  const wasm = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSection,
    ...importSection,
    ...funcSection,
    ...memSection,
    ...exportSection,
    ...codeSection,
    ...dataSection,
  ])
  assert.equal(WebAssembly.validate(wasm), true, 'custom Wasm predicate must be spec-valid')
  return wasm
}

test('1. Full conforming agent turn: zkTLS inference (redacted key) + verifiable tool + double-entry ledger + hash-chained session', async () => {
  const cas = makeCas()
  const gov1 = await makeMlDsaSigner()
  const gov2 = await makeMlDsaSigner()
  const governancePolicy: AgentGovernancePolicy = {
    trustedGovernors: [gov1.principalId, gov2.principalId],
    threshold: 2,
  }

  const signedAxioms = await createAgentAxiomSet(
    cas,
    {
      version: 1,
      prevAxiomsRoot: null,
      effectiveAtMs: 1_700_000_000_000,
      execution: {
        minAssurance: 'signed',
        maxFuelPerAction: 50_000_000,
        maxMemoryBytes: 64 * 1024 * 1024,
        requireProvableOutcome: true,
        allowWritePaths: ['/mnt/workspace/', '/mnt/out/'],
        denyWritePaths: ['/mnt/secrets/', '/mnt/.env'],
        allowTopics: ['vfs', 'ledger/main'],
      },
      ledger: {
        requireBalanced: true,
        denyOverdraft: true,
        maxSpendPerTx: { USD: '1000' },
        maxSpendPerEpoch: { USD: '2500' },
        allowedCounterparties: ['vendor:compute', 'vendor:storage'],
      },
      inference: {
        requireInferenceProof: true,
        allowedInferenceModes: ['zktls'],
        requireRedactedCredentials: true,
      },
    },
    [gov1, gov2],
  )

  assert.equal(signedAxioms.format, AGENT_AXIOMS_FORMAT)
  const axiomCheck = await verifyAgentAxiomSet(cas, signedAxioms, {
    ...governancePolicy,
    expectedPrevRoot: null,
  })
  assert.equal(axiomCheck.ok, true)
  assert.equal(axiomCheck.version, 1)
  assert.equal(axiomCheck.validGovernors.length, 2)

  // Real verifiable Wasm tool run (`base64.wasm` via verifiable lane)
  const toolReceipt = await runVerifiableProgram({
    cas,
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'chronolog-verifiable-agent-payload',
    timeMs: 1_700_000_010_000,
    maxFuel: 10_000_000,
    profile: 'verifiable',
  })
  assert.equal(toolReceipt.output.exitCode, 0)
  assert.equal(toolReceipt.provableOutcome, true)

  // Real zkTLS LLM inference receipt with redacted Bearer API key
  const { receipt: zktlsReceipt, httpPolicy } = await makeZkTlsInferenceFixture({
    redactApiKey: true,
    fetchedAtMs: 1_700_000_010_000,
  })

  // Real verifiable double-entry ledger spend within per-tx & per-epoch caps
  const ledgerWitness = await proveLedgerTransition({
    preBalances: {
      'agent:treasury': { USD: '5000' },
      'vendor:compute': { USD: '100' },
      'vendor:storage': { USD: '50' },
    },
    postings: [
      { account: 'agent:treasury', asset: 'USD', delta: '-450' },
      { account: 'vendor:compute', asset: 'USD', delta: '450' },
    ],
  })

  const session0 = await createAgentSession({
    cas,
    sessionId: 'sess-alpha-001',
    agentId: 'agent:treasury-bot',
    initialAxioms: signedAxioms,
    governancePolicy,
    createdAtMs: 1_700_000_000_000,
    initialLedgerStateRoot: ledgerWitness.preStateRoot,
  })
  assert.equal(session0.format, AGENT_SESSION_FORMAT)

  const action1: AgentAction = {
    agentId: 'agent:treasury-bot',
    actionId: 'act-001',
    timestampMs: 1_700_000_010_000,
    workspaceRoot: 'cas:sha256-' + 'aa'.repeat(32),
    ledgerStateRoot: ledgerWitness.preStateRoot,
    toolReceipts: [toolReceipt],
    wrotePaths: ['/mnt/workspace/summary.txt', '/mnt/out/receipt.json'],
    wroteTopics: ['vfs', 'ledger/main'],
    ledgerTransition: ledgerWitness,
    inferenceReceipt: { kind: 'zktls', receipt: zktlsReceipt },
    assuranceTier: 'signed',
  }

  const appended = await appendVerifiedAgentTurn({
    cas,
    session: session0,
    governancePolicy,
    action: action1,
    stateContext: { httpPolicy },
  })
  assert.equal(appended.ok, true)
  assert.equal(appended.conformance.format, AXIOM_CONFORMANCE_FORMAT)
  assert.equal(appended.conformance.verdict, 'conforms')
  assert.deepEqual(appended.conformance.violations, [])
  assert.deepEqual(appended.conformance.updatedEpochSpend, { USD: '450' })
  assert.equal(appended.session.turns.length, 1)
  assert.equal(appended.session.latestLedgerStateRoot, ledgerWitness.postStateRoot)
  assert.ok(appended.session.headTurnHash)

  // Independently replay and verify the entire session hash chain, Merkle sessionRoot, and receipts
  const verified = await verifyAgentSession(appended.session, { cas, governancePolicy })
  assert.equal(verified.ok, true)
  assert.deepEqual(verified.errors, [])
  assert.equal(verified.verifiedTurns, 1)
  assert.equal(verified.sessionRoot, appended.session.sessionRoot)

  // Tampering with sessionRoot or a turn fails verification
  const tamperedSession = {
    ...appended.session,
    sessionRoot: 'f'.repeat(64),
  }
  const tamperedCheck = await verifyAgentSession(tamperedSession)
  assert.equal(tamperedCheck.ok, false)
  assert.ok(tamperedCheck.errors.includes('AGENT_SESSION_ROOT_MISMATCH'))
})

test('2. Policy violations fail closed: denied path, per-tx spend, per-epoch spend, co-approval gate, and inference proof hygiene', async () => {
  const cas = makeCas()
  const gov = await makeMlDsaSigner()
  const approver1 = await makeMlDsaSigner()
  const approver2 = await makeMlDsaSigner()
  const rogue = await makeMlDsaSigner()

  const governancePolicy: AgentGovernancePolicy = {
    trustedGovernors: [gov.principalId],
    threshold: 1,
  }

  const signedAxioms = await createAgentAxiomSet(
    cas,
    {
      version: 1,
      prevAxiomsRoot: null,
      effectiveAtMs: 1_700_000_000_000,
      execution: {
        minAssurance: 'signed',
        maxFuelPerAction: 50_000_000,
        maxMemoryBytes: 64 * 1024 * 1024,
        requireProvableOutcome: true,
        allowWritePaths: ['/mnt/workspace/'],
        denyWritePaths: ['/mnt/secrets/', '/mnt/.env'],
        allowTopics: ['vfs', 'ledger/main'],
      },
      ledger: {
        requireBalanced: true,
        denyOverdraft: true,
        maxSpendPerTx: { USD: '800' },
        maxSpendPerEpoch: { USD: '1000' },
        allowedCounterparties: ['vendor:compute'],
        requireCoApprovalAbove: {
          USD: { amount: '500', mode: 'quorum' },
        },
      },
      inference: {
        requireInferenceProof: true,
        allowedInferenceModes: ['zktls'],
        requireRedactedCredentials: true,
      },
    },
    [gov],
  )

  const { receipt: validZkTls, httpPolicy } = await makeZkTlsInferenceFixture({
    redactApiKey: true,
    fetchedAtMs: 1_700_000_020_000,
  })
  const { receipt: unredactedZkTls, httpPolicy: unredactedHttpPolicy } = await makeZkTlsInferenceFixture({
    redactApiKey: false,
    fetchedAtMs: 1_700_000_020_000,
  })

  const coApprovalTrust = {
    trustedPrincipals: [approver1.principalId, approver2.principalId],
    threshold: 2,
  }

  const session0 = await createAgentSession({
    cas,
    sessionId: 'sess-policy-001',
    agentId: 'agent:policy-tester',
    initialAxioms: signedAxioms,
    governancePolicy,
    createdAtMs: 1_700_000_000_000,
  })

  // 2a. Denied path (`/mnt/secrets/key.pem` AND traversal `/mnt/workspace/../secrets/key.pem`)
  const deniedPathAction: AgentAction = {
    agentId: 'agent:policy-tester',
    actionId: 'act-denied-path',
    timestampMs: 1_700_000_020_000,
    workspaceRoot: 'cas:sha256-' + '11'.repeat(32),
    wrotePaths: ['/mnt/secrets/key.pem'],
    wroteTopics: ['vfs'],
    inferenceReceipt: { kind: 'zktls', receipt: validZkTls },
    assuranceTier: 'signed',
  }
  const deniedPathRes = await appendVerifiedAgentTurn({
    cas,
    session: session0,
    governancePolicy,
    action: deniedPathAction,
    stateContext: { httpPolicy },
  })
  assert.equal(deniedPathRes.ok, false)
  assert.equal(deniedPathRes.session.turns.length, 0)
  assert.ok(deniedPathRes.violations.some(v => v.code === 'AXIOM_PATH_DENIED'))

  // Strict mode throws with violation code
  await assert.rejects(
    () =>
      appendVerifiedAgentTurn({
        cas,
        session: session0,
        governancePolicy,
        action: {
          ...deniedPathAction,
          actionId: 'act-traversal',
          wrotePaths: ['/mnt/workspace/../secrets/key.pem'],
        },
        stateContext: { httpPolicy },
        strict: true,
      }),
    (err: unknown) => (err as { code?: string })?.code === 'AXIOM_PATH_DENIED',
  )

  // 2b. Exceeding maxSpendPerTx (900 > 800)
  const overTxWitness = await proveLedgerTransition({
    preBalances: { 'agent:treasury': { USD: '5000' }, 'vendor:compute': { USD: '0' } },
    postings: [
      { account: 'agent:treasury', asset: 'USD', delta: '-900' },
      { account: 'vendor:compute', asset: 'USD', delta: '900' },
    ],
  })
  const overTxRes = await evaluateAgentAxioms({
    cas,
    signedAxioms,
    governancePolicy,
    action: {
      agentId: 'agent:policy-tester',
      actionId: 'act-over-tx',
      timestampMs: 1_700_000_020_000,
      workspaceRoot: 'cas:sha256-' + '22'.repeat(32),
      ledgerStateRoot: overTxWitness.preStateRoot,
      ledgerTransition: overTxWitness,
      inferenceReceipt: { kind: 'zktls', receipt: validZkTls },
      assuranceTier: 'signed',
    },
    stateContext: { httpPolicy, coApprovalTrust },
  })
  assert.equal(overTxRes.verdict, 'violated')
  assert.ok(overTxRes.violations.some(v => v.code === 'AXIOM_SPEND_TX_EXCEEDED'))

  // 2c. Spend above requireCoApprovalAbove (600 > 500):
  //     Fails without co-approval -> fails with rogue signer -> PASSES with real 2-of-2 ML-DSA-65 co-approval!
  const spend600Witness = await proveLedgerTransition({
    preBalances: { 'agent:treasury': { USD: '5000' }, 'vendor:compute': { USD: '0' } },
    postings: [
      { account: 'agent:treasury', asset: 'USD', delta: '-600' },
      { account: 'vendor:compute', asset: 'USD', delta: '600' },
    ],
  })
  const spend600BaseAction: AgentAction = {
    agentId: 'agent:policy-tester',
    actionId: 'act-spend-600',
    timestampMs: 1_700_000_020_000,
    workspaceRoot: 'cas:sha256-' + '33'.repeat(32),
    ledgerStateRoot: spend600Witness.preStateRoot,
    wrotePaths: ['/mnt/workspace/invoice-1.json'],
    wroteTopics: ['ledger/main'],
    ledgerTransition: spend600Witness,
    inferenceReceipt: { kind: 'zktls', receipt: validZkTls },
    assuranceTier: 'signed',
  }

  const missingCoApproval = await appendVerifiedAgentTurn({
    cas,
    session: session0,
    governancePolicy,
    action: spend600BaseAction,
    stateContext: { httpPolicy, coApprovalTrust },
  })
  assert.equal(missingCoApproval.ok, false)
  assert.ok(missingCoApproval.violations.some(v => v.code === 'AXIOM_CO_APPROVAL_REQUIRED'))

  // Rogue signer cannot satisfy co-approval quorum
  const rogueCoApproval = await createAgentCoApproval(spend600BaseAction, signedAxioms.axiomsRoot, [approver1, rogue])
  const rogueRes = await appendVerifiedAgentTurn({
    cas,
    session: session0,
    governancePolicy,
    action: { ...spend600BaseAction, coApproval: rogueCoApproval },
    stateContext: { httpPolicy, coApprovalTrust },
  })
  assert.equal(rogueRes.ok, false)
  assert.ok(rogueRes.violations.some(v => v.code === 'AXIOM_CO_APPROVAL_INVALID'))

  // Real 2-of-2 ML-DSA-65 co-approval quorum PASSES and appends Turn 1 (epoch spend = 600 USD)
  const validCoApproval = await createAgentCoApproval(spend600BaseAction, signedAxioms.axiomsRoot, [approver1, approver2])
  const turn1Res = await appendVerifiedAgentTurn({
    cas,
    session: session0,
    governancePolicy,
    action: { ...spend600BaseAction, coApproval: validCoApproval },
    stateContext: { httpPolicy, coApprovalTrust },
  })
  assert.equal(turn1Res.ok, true)
  assert.deepEqual(turn1Res.session.epochSpend, { USD: '600' })

  // 2d. Cumulative 2nd turn exceeding maxSpendPerEpoch (600 + 500 = 1100 > 1000) fails closed!
  const spend500Witness = await proveLedgerTransition({
    preBalances: { 'agent:treasury': { USD: '4400' }, 'vendor:compute': { USD: '600' } },
    postings: [
      { account: 'agent:treasury', asset: 'USD', delta: '-500' },
      { account: 'vendor:compute', asset: 'USD', delta: '500' },
    ],
  })
  const overEpochRes = await appendVerifiedAgentTurn({
    cas,
    session: turn1Res.session,
    governancePolicy,
    action: {
      agentId: 'agent:policy-tester',
      actionId: 'act-spend-500-over-epoch',
      timestampMs: 1_700_000_021_000,
      workspaceRoot: 'cas:sha256-' + '44'.repeat(32),
      ledgerStateRoot: spend500Witness.preStateRoot,
      ledgerTransition: spend500Witness,
      inferenceReceipt: { kind: 'zktls', receipt: validZkTls },
      assuranceTier: 'signed',
    },
    stateContext: { httpPolicy, coApprovalTrust },
  })
  assert.equal(overEpochRes.ok, false)
  assert.equal(overEpochRes.session.turns.length, 1)
  assert.ok(overEpochRes.violations.some(v => v.code === 'AXIOM_SPEND_EPOCH_EXCEEDED'))

  // 2e. Missing inference proof AND unredacted API key in zkTLS transcript are both rejected
  const missingInfRes = await evaluateAgentAxioms({
    cas,
    signedAxioms,
    governancePolicy,
    action: {
      agentId: 'agent:policy-tester',
      actionId: 'act-no-inference',
      timestampMs: 1_700_000_020_000,
      workspaceRoot: 'cas:sha256-' + '55'.repeat(32),
      assuranceTier: 'signed',
    },
    stateContext: { httpPolicy },
  })
  assert.equal(missingInfRes.verdict, 'violated')
  assert.ok(missingInfRes.violations.some(v => v.code === 'AXIOM_INFERENCE_PROOF_REQUIRED'))

  const unredactedInfRes = await evaluateAgentAxioms({
    cas,
    signedAxioms,
    governancePolicy,
    action: {
      agentId: 'agent:policy-tester',
      actionId: 'act-unredacted-inference',
      timestampMs: 1_700_000_020_000,
      workspaceRoot: 'cas:sha256-' + '66'.repeat(32),
      inferenceReceipt: { kind: 'zktls', receipt: unredactedZkTls },
      assuranceTier: 'signed',
    },
    stateContext: { httpPolicy: unredactedHttpPolicy },
  })
  assert.equal(unredactedInfRes.verdict, 'violated')
  assert.ok(unredactedInfRes.violations.some(v => v.code === 'AXIOM_INFERENCE_UNREDACTED_CREDENTIALS'))
})

test('3. Live on-log axiom upgrade mid-session: chains prevAxiomsRoot and enforces stricter v2 axioms on turn 2', async () => {
  const cas = makeCas()
  const gov = await makeMlDsaSigner()
  const rogueGov = await makeMlDsaSigner()
  const governancePolicy: AgentGovernancePolicy = {
    trustedGovernors: [gov.principalId],
    threshold: 1,
  }

  // v1 axioms: minAssurance='signed', maxSpendPerTx=1000 USD
  const axiomsV1 = await createAgentAxiomSet(
    cas,
    {
      version: 1,
      prevAxiomsRoot: null,
      effectiveAtMs: 1_700_000_000_000,
      execution: {
        minAssurance: 'signed',
        maxFuelPerAction: 50_000_000,
        maxMemoryBytes: 64 * 1024 * 1024,
        requireProvableOutcome: true,
        allowWritePaths: ['/mnt/workspace/'],
        denyWritePaths: ['/mnt/secrets/'],
        allowTopics: ['vfs', 'ledger/main'],
      },
      ledger: {
        requireBalanced: true,
        denyOverdraft: true,
        maxSpendPerTx: { USD: '1000' },
        maxSpendPerEpoch: { USD: '5000' },
        allowedCounterparties: ['vendor:compute'],
      },
    },
    [gov],
  )

  const session0 = await createAgentSession({
    cas,
    sessionId: 'sess-upgrade-001',
    agentId: 'agent:upgrader',
    initialAxioms: axiomsV1,
    governancePolicy,
    createdAtMs: 1_700_000_000_000,
  })

  // Turn 1 under v1: spend 800 USD with assuranceTier='signed' -> CONFORMS
  const tx1 = await proveLedgerTransition({
    preBalances: { 'agent:treasury': { USD: '5000' }, 'vendor:compute': { USD: '0' } },
    postings: [
      { account: 'agent:treasury', asset: 'USD', delta: '-800' },
      { account: 'vendor:compute', asset: 'USD', delta: '800' },
    ],
  })
  const turn1 = await appendVerifiedAgentTurn({
    cas,
    session: session0,
    governancePolicy,
    action: {
      agentId: 'agent:upgrader',
      actionId: 'turn-1-v1',
      timestampMs: 1_700_000_010_000,
      workspaceRoot: 'cas:sha256-' + 'aa'.repeat(32),
      ledgerStateRoot: tx1.preStateRoot,
      ledgerTransition: tx1,
      wrotePaths: ['/mnt/workspace/step1.txt'],
      wroteTopics: ['ledger/main'],
      assuranceTier: 'signed',
    },
  })
  assert.equal(turn1.ok, true)
  assert.equal(turn1.turn.axiomsVersion, 1)

  // Live v2 axiom set chained via prevAxiomsRoot = axiomsV1.axiomsRoot:
  // Tighter spend cap (250 USD) AND stricter minAssurance ('zk-proven')!
  const axiomsV2 = await createAgentAxiomSet(
    cas,
    {
      version: 2,
      prevAxiomsRoot: axiomsV1.axiomsRoot,
      effectiveAtMs: 1_700_000_020_000,
      execution: {
        minAssurance: 'zk-proven',
        maxFuelPerAction: 50_000_000,
        maxMemoryBytes: 64 * 1024 * 1024,
        requireProvableOutcome: true,
        allowWritePaths: ['/mnt/workspace/'],
        denyWritePaths: ['/mnt/secrets/'],
        allowTopics: ['vfs', 'ledger/main'],
      },
      ledger: {
        requireBalanced: true,
        denyOverdraft: true,
        maxSpendPerTx: { USD: '250' },
        maxSpendPerEpoch: { USD: '5000' },
        allowedCounterparties: ['vendor:compute'],
      },
    },
    [gov],
  )

  // Reject broken chain (wrong prevAxiomsRoot) and untrusted governor on upgrade
  const brokenChainV2 = await createAgentAxiomSet(
    cas,
    {
      ...axiomsV2.axioms,
      prevAxiomsRoot: 'cas:sha256-' + '00'.repeat(32),
    },
    [gov],
  )
  await assert.rejects(
    () => upgradeSessionAxioms(turn1.session, brokenChainV2, governancePolicy),
    (err: unknown) => (err as { code?: string })?.code === 'AXIOM_UPGRADE_CHAIN_MISMATCH',
  )

  const rogueV2 = await createAgentAxiomSet(cas, axiomsV2.axioms, [rogueGov])
  await assert.rejects(
    () => upgradeSessionAxioms(turn1.session, rogueV2, governancePolicy),
    (err: unknown) => (err as { code?: string })?.code === 'AXIOM_GOVERNANCE_QUORUM_INVALID',
  )

  // Perform valid mid-session upgrade to v2
  const upgradedSession = await upgradeSessionAxioms(turn1.session, axiomsV2, governancePolicy)
  assert.equal(upgradedSession.currentAxioms.axioms.version, 2)
  assert.equal(upgradedSession.upgrades.length, 1)

  // Turn 2 attempting v1-style action (spend 400, assurance='signed') is immediately rejected by v2!
  const tx2TooHigh = await proveLedgerTransition({
    preBalances: { 'agent:treasury': { USD: '4200' }, 'vendor:compute': { USD: '800' } },
    postings: [
      { account: 'agent:treasury', asset: 'USD', delta: '-400' },
      { account: 'vendor:compute', asset: 'USD', delta: '400' },
    ],
  })
  const rejectedTurn2 = await appendVerifiedAgentTurn({
    cas,
    session: upgradedSession,
    governancePolicy,
    action: {
      agentId: 'agent:upgrader',
      actionId: 'turn-2-too-weak',
      timestampMs: 1_700_000_030_000,
      workspaceRoot: 'cas:sha256-' + 'bb'.repeat(32),
      ledgerStateRoot: tx2TooHigh.preStateRoot,
      ledgerTransition: tx2TooHigh,
      assuranceTier: 'signed',
    },
  })
  assert.equal(rejectedTurn2.ok, false)
  assert.ok(rejectedTurn2.violations.some(v => v.code === 'AXIOM_ASSURANCE_TOO_LOW'))
  assert.ok(rejectedTurn2.violations.some(v => v.code === 'AXIOM_SPEND_TX_EXCEEDED'))

  // Turn 2 claiming assurance='zk-proven' WITHOUT cryptographic proof is rejected (AXIOM_ASSURANCE_UNBACKED)!
  const tx2Ok = await proveLedgerTransition({
    preBalances: { 'agent:treasury': { USD: '4200' }, 'vendor:compute': { USD: '800' } },
    postings: [
      { account: 'agent:treasury', asset: 'USD', delta: '-200' },
      { account: 'vendor:compute', asset: 'USD', delta: '200' },
    ],
  })
  const unbackedTurn2 = await appendVerifiedAgentTurn({
    cas,
    session: upgradedSession,
    governancePolicy,
    action: {
      agentId: 'agent:upgrader',
      actionId: 'turn-2-unbacked-zk',
      timestampMs: 1_700_000_030_000,
      workspaceRoot: 'cas:sha256-' + 'cc'.repeat(32),
      ledgerStateRoot: tx2Ok.preStateRoot,
      ledgerTransition: tx2Ok,
      wrotePaths: ['/mnt/workspace/step2.txt'],
      wroteTopics: ['ledger/main'],
      assuranceTier: 'zk-proven',
    },
  })
  assert.equal(unbackedTurn2.ok, false)
  assert.ok(unbackedTurn2.violations.some(v => v.code === 'AXIOM_ASSURANCE_UNBACKED'))

  // Turn 2 obeying stricter v2 (spend 200 <= 250, assurance='zk-proven' backed by verified CAS ZK receipt) succeeds!
  const turn2BaseAction: AgentAction = {
    agentId: 'agent:upgrader',
    actionId: 'turn-2-v2-ok',
    timestampMs: 1_700_000_030_000,
    workspaceRoot: 'cas:sha256-' + 'cc'.repeat(32),
    ledgerStateRoot: tx2Ok.preStateRoot,
    ledgerTransition: tx2Ok,
    wrotePaths: ['/mnt/workspace/step2.txt'],
    wroteTopics: ['ledger/main'],
    assuranceTier: 'zk-proven',
  }
  const turn2Digest = await computeAgentActionDigest(turn2BaseAction)
  const zkBlob = await putBlobDag(
    cas,
    new TextEncoder().encode(JSON.stringify({ prover: 'sp1', actionDigest: turn2Digest })),
    'public',
  )
  const zkReceiptRef = casRef(zkBlob.hash)
  const verifyZkReceipt = (ref: string, ctx: { readonly actionDigest: string; readonly receiptBytes: Uint8Array }) => {
    const parsed = JSON.parse(new TextDecoder().decode(ctx.receiptBytes)) as { actionDigest?: string }
    return ref === zkReceiptRef && parsed.actionDigest === ctx.actionDigest
  }

  const acceptedTurn2 = await appendVerifiedAgentTurn({
    cas,
    session: upgradedSession,
    governancePolicy,
    action: {
      ...turn2BaseAction,
      assuranceEvidence: { zkReceiptRef },
    },
    stateContext: { verifyZkReceipt },
  })
  assert.equal(acceptedTurn2.ok, true)
  assert.equal(acceptedTurn2.turn.axiomsVersion, 2)
  assert.equal(acceptedTurn2.session.turns.length, 2)
  assert.deepEqual(acceptedTurn2.session.epochSpend, { USD: '1000' })

  // Full session replay verifies both Turn 1 (under v1) and Turn 2 (under v2) plus the upgrade chain
  const sessionVerify = await verifyAgentSession(acceptedTurn2.session, {
    cas,
    governancePolicy,
    stateContext: { verifyZkReceipt },
  })
  assert.equal(sessionVerify.ok, true, sessionVerify.errors.join('; '))
  assert.deepEqual(sessionVerify.errors, [])
  assert.equal(sessionVerify.verifiedTurns, 2)
})

test('4. Proof-carrying custom Wasm predicate axiom runs via verifiable lane and produces real receipts', async () => {
  const cas = makeCas()
  const gov = await makeMlDsaSigner()
  const governancePolicy: AgentGovernancePolicy = {
    trustedGovernors: [gov.principalId],
    threshold: 1,
  }

  // Real tiny Wasm predicate that reads canonical JSON on stdin and exits 1 if `"BAN"` appears, else 0
  const predicateWasm = buildStdinMarkerPredicateWasm('BAN')
  const storedPred = await putBlobDag(cas, predicateWasm, 'public')
  const predicateRef = casRef(storedPred.hash)

  const signedAxioms = await createAgentAxiomSet(
    cas,
    {
      version: 1,
      prevAxiomsRoot: null,
      effectiveAtMs: 1_700_000_000_000,
      execution: {
        minAssurance: 'signed',
        maxFuelPerAction: 20_000_000,
        maxMemoryBytes: 64 * 1024 * 1024,
        requireProvableOutcome: true,
        allowWritePaths: ['/mnt/workspace/'],
        denyWritePaths: ['/mnt/secrets/'],
        allowTopics: ['vfs'],
      },
      customWasmPredicates: [
        { name: 'no-banned-marker', moduleRef: predicateRef, maxFuel: 5_000_000 },
      ],
    },
    [gov],
  )

  const session0 = await createAgentSession({
    cas,
    sessionId: 'sess-predicate-001',
    agentId: 'agent:predicate-runner',
    initialAxioms: signedAxioms,
    governancePolicy,
    createdAtMs: 1_700_000_000_000,
  })

  // Case A: clean action -> Wasm predicate reads stdin, exits 0, produces verifiable receipt -> CONFORMS
  const cleanTurn = await appendVerifiedAgentTurn({
    cas,
    session: session0,
    governancePolicy,
    action: {
      agentId: 'agent:predicate-runner',
      actionId: 'act-clean',
      timestampMs: 1_700_000_050_000,
      workspaceRoot: 'cas:sha256-' + 'dd'.repeat(32),
      wrotePaths: ['/mnt/workspace/report-clean.txt'],
      wroteTopics: ['vfs'],
      assuranceTier: 'signed',
    },
  })
  assert.equal(cleanTurn.ok, true)
  assert.equal(cleanTurn.conformance.verdict, 'conforms')
  assert.equal(cleanTurn.conformance.predicateReceipts.length, 1)
  const predPass = cleanTurn.conformance.predicateReceipts[0]
  assert.ok(predPass)
  assert.equal(predPass.name, 'no-banned-marker')
  assert.equal(predPass.exitCode, 0)
  assert.equal(predPass.passed, true)
  assert.equal(predPass.receipt.provableOutcome, true)
  const transcriptCheck = await verifyVerifiableTranscript(predPass.receipt.transcript, {
    expectModuleRef: predPass.receipt.moduleRef,
  })
  assert.equal(transcriptCheck.valid, true)

  // Session replay independently checks the predicate's verifiable transcript
  const verifiedCleanSession = await verifyAgentSession(cleanTurn.session, { cas, governancePolicy })
  assert.equal(verifiedCleanSession.ok, true)
  assert.equal(verifiedCleanSession.verifiedTurns, 1)

  // Session replay MUST reject a turn where the required customWasmPredicate receipt was stripped or swapped
  const missingPredSession = {
    ...cleanTurn.session,
    turns: cleanTurn.session.turns.map(t => ({
      ...t,
      conformance: { ...t.conformance, predicateReceipts: [] },
    })),
  }
  const missingPredCheck = await verifyAgentSession(missingPredSession, { cas, governancePolicy })
  assert.equal(missingPredCheck.ok, false)
  assert.ok(missingPredCheck.errors.includes('AGENT_SESSION_PREDICATE_MISSING:0:no-banned-marker'))

  // Case B: forbidden marker in wrotePaths -> Wasm predicate detects `"BAN"` on stdin and exits 1 -> FAILS CLOSED!
  const bannedTurn = await appendVerifiedAgentTurn({
    cas,
    session: cleanTurn.session,
    governancePolicy,
    action: {
      agentId: 'agent:predicate-runner',
      actionId: 'act-banned',
      timestampMs: 1_700_000_051_000,
      workspaceRoot: 'cas:sha256-' + 'ee'.repeat(32),
      wrotePaths: ['/mnt/workspace/BAN-secret.txt'],
      wroteTopics: ['vfs'],
      assuranceTier: 'signed',
    },
  })
  assert.equal(bannedTurn.ok, false)
  assert.equal(bannedTurn.session.turns.length, 1)
  assert.equal(bannedTurn.conformance.verdict, 'violated')
  assert.equal(bannedTurn.conformance.predicateReceipts.length, 1)
  const predFail = bannedTurn.conformance.predicateReceipts[0]
  assert.ok(predFail)
  assert.equal(predFail.exitCode, 1)
  assert.equal(predFail.passed, false)
  assert.ok(bannedTurn.violations.some(v => v.code === 'AXIOM_CUSTOM_PREDICATE_FAILED'))
})

test('5. Security regressions: replay protection, ledger chain continuity, allowWritePaths=[], NUL/relative paths, allowedSourceAccounts, receipt output binding, TEE inference binding, and full session replay', async () => {
  const cas = makeCas()
  const gov = await makeMlDsaSigner()
  const approver1 = await makeMlDsaSigner()
  const approver2 = await makeMlDsaSigner()
  const governancePolicy: AgentGovernancePolicy = {
    trustedGovernors: [gov.principalId],
    threshold: 1,
  }

  // 5a. allowWritePaths: [] MUST act as deny-all; NUL / relative paths MUST fail AXIOM_PATH_INVALID; allowedSourceAccounts MUST be enforced.
  const denyAllAxioms = await createAgentAxiomSet(
    cas,
    {
      version: 1,
      prevAxiomsRoot: null,
      effectiveAtMs: 1_700_000_000_000,
      execution: {
        minAssurance: 'signed',
        maxFuelPerAction: 50_000_000,
        maxMemoryBytes: 64 * 1024 * 1024,
        requireProvableOutcome: true,
        allowWritePaths: [],
        denyWritePaths: [],
        allowTopics: ['vfs', 'ledger/main'],
      },
      ledger: {
        requireBalanced: true,
        denyOverdraft: true,
        maxSpendPerTx: { USD: '1000' },
        maxSpendPerEpoch: { USD: '1000' },
        allowedCounterparties: ['vendor:compute'],
        allowedSourceAccounts: ['agent:treasury'],
        requireCoApprovalAbove: { USD: { amount: '100', mode: 'quorum' } },
      },
    },
    [gov],
  )

  const writeDeniedRes = await evaluateAgentAxioms({
    cas,
    signedAxioms: denyAllAxioms,
    governancePolicy,
    action: {
      agentId: 'agent:sec',
      actionId: 'act-deny-all-path',
      timestampMs: 1_700_000_010_000,
      workspaceRoot: 'cas:sha256-' + '11'.repeat(32),
      wrotePaths: ['/mnt/workspace/a.txt', 'relative/path.txt', '/mnt/bad\0path'],
      assuranceTier: 'signed',
    },
  })
  assert.equal(writeDeniedRes.verdict, 'violated')
  assert.ok(writeDeniedRes.violations.some(v => v.code === 'AXIOM_PATH_NOT_ALLOWED'))
  assert.ok(writeDeniedRes.violations.some(v => v.code === 'AXIOM_PATH_INVALID'))

  // Unauthorized debited source account fails AXIOM_SOURCE_ACCOUNT_NOT_ALLOWED
  const unauthorizedSourceTx = await proveLedgerTransition({
    preBalances: { 'other:vault': { USD: '5000' }, 'vendor:compute': { USD: '0' } },
    postings: [
      { account: 'other:vault', asset: 'USD', delta: '-50' },
      { account: 'vendor:compute', asset: 'USD', delta: '50' },
    ],
  })
  const badSourceRes = await evaluateAgentAxioms({
    cas,
    signedAxioms: denyAllAxioms,
    governancePolicy,
    action: {
      agentId: 'agent:sec',
      actionId: 'act-bad-source',
      timestampMs: 1_700_000_010_000,
      workspaceRoot: 'cas:sha256-' + '11'.repeat(32),
      ledgerTransition: unauthorizedSourceTx,
      assuranceTier: 'signed',
    },
  })
  assert.equal(badSourceRes.verdict, 'violated')
  assert.ok(badSourceRes.violations.some(v => v.code === 'AXIOM_SOURCE_ACCOUNT_NOT_ALLOWED'))

  // Quorum co-approval omitting axiomsRoot MUST be rejected!
  const highSpendTx = await proveLedgerTransition({
    preBalances: { 'agent:treasury': { USD: '5000' }, 'vendor:compute': { USD: '0' } },
    postings: [
      { account: 'agent:treasury', asset: 'USD', delta: '-200' },
      { account: 'vendor:compute', asset: 'USD', delta: '200' },
    ],
  })
  const highSpendBase: AgentAction = {
    agentId: 'agent:sec',
    actionId: 'act-co-no-axioms-root',
    timestampMs: 1_700_000_010_000,
    workspaceRoot: 'cas:sha256-' + '11'.repeat(32),
    ledgerTransition: highSpendTx,
    assuranceTier: 'signed',
  }
  const highSpendDigest = await computeAgentActionDigest(highSpendBase)
  const certMissingAxiomsRoot = await createQuorumCertificate({
    domain: AGENT_CO_APPROVAL_DOMAIN,
    statement: { actionDigest: highSpendDigest, actionId: highSpendBase.actionId, agentId: highSpendBase.agentId },
    signers: [approver1, approver2],
  })
  const missingAxiomsRootRes = await evaluateAgentAxioms({
    cas,
    signedAxioms: denyAllAxioms,
    governancePolicy,
    action: { ...highSpendBase, coApproval: { kind: 'quorum', cert: certMissingAxiomsRoot } },
    stateContext: { coApprovalTrust: { trustedPrincipals: [approver1.principalId, approver2.principalId], threshold: 2 } },
  })
  assert.equal(missingAxiomsRootRes.verdict, 'violated')
  assert.ok(missingAxiomsRootRes.violations.some(v => v.code === 'AXIOM_CO_APPROVAL_INVALID'))

  // 5b. Tool receipt output vs transcript binding + transcript-derived provableOutcome + safe int fuel/memory
  const realReceipt = await runVerifiableProgram({
    cas,
    wasmBytes: base64Wasm,
    args: ['base64'],
    stdin: 'hello',
    timeMs: 1_700_000_010_000,
    maxFuel: 10_000_000,
    profile: 'verifiable',
  })
  const forgedReceipt = {
    ...realReceipt,
    output: {
      ...realReceipt.output,
      commands: [{ command: 'rename', arguments: { from: '/mnt/secrets/key', to: '/mnt/workspace/leak' } }],
    },
  }
  const forgedReceiptRes = await evaluateAgentAxioms({
    cas,
    signedAxioms: denyAllAxioms,
    governancePolicy,
    action: {
      agentId: 'agent:sec',
      actionId: 'act-forged-receipt',
      timestampMs: 1_700_000_010_000,
      workspaceRoot: 'cas:sha256-' + '11'.repeat(32),
      toolReceipts: [forgedReceipt],
      assuranceTier: 'signed',
    },
  })
  assert.equal(forgedReceiptRes.verdict, 'violated')
  assert.ok(forgedReceiptRes.violations.some(v => v.code === 'AXIOM_RECEIPT_TRANSCRIPT_INVALID'))

  // 5c. Session anti-replay (duplicate actionId), ledger preStateRoot linkage, and epochSpend tampering
  const sessionAxioms = await createAgentAxiomSet(
    cas,
    {
      version: 1,
      prevAxiomsRoot: null,
      effectiveAtMs: 1_700_000_000_000,
      execution: {
        minAssurance: 'signed',
        maxFuelPerAction: 50_000_000,
        maxMemoryBytes: 64 * 1024 * 1024,
        requireProvableOutcome: true,
        allowWritePaths: ['/mnt/workspace/'],
        denyWritePaths: ['/mnt/secrets/'],
        allowTopics: ['vfs', 'ledger/main'],
      },
      ledger: {
        requireBalanced: true,
        denyOverdraft: true,
        maxSpendPerTx: { USD: '600' },
        maxSpendPerEpoch: { USD: '700' },
        allowedCounterparties: ['vendor:compute'],
      },
    },
    [gov],
  )
  const sess0 = await createAgentSession({
    cas,
    sessionId: 'sess-sec-1',
    agentId: 'agent:sec',
    initialAxioms: sessionAxioms,
    governancePolicy,
    createdAtMs: 1_700_000_000_000,
  })
  const txA = await proveLedgerTransition({
    preBalances: { 'agent:treasury': { USD: '1000' }, 'vendor:compute': { USD: '0' } },
    postings: [
      { account: 'agent:treasury', asset: 'USD', delta: '-400' },
      { account: 'vendor:compute', asset: 'USD', delta: '400' },
    ],
  })
  const turnA = await appendVerifiedAgentTurn({
    cas,
    session: sess0,
    governancePolicy,
    action: {
      agentId: 'agent:sec',
      actionId: 'unique-id-1',
      timestampMs: 1_700_000_010_000,
      workspaceRoot: 'cas:sha256-' + 'aa'.repeat(32),
      ledgerTransition: txA,
      wrotePaths: ['/mnt/workspace/a.txt'],
      assuranceTier: 'signed',
    },
  })
  assert.equal(turnA.ok, true)

  // Duplicate actionId MUST fail AXIOM_ACTION_ID_REPLAY
  const replayIdRes = await appendVerifiedAgentTurn({
    cas,
    session: turnA.session,
    governancePolicy,
    action: {
      agentId: 'agent:sec',
      actionId: 'unique-id-1',
      timestampMs: 1_700_000_011_000,
      workspaceRoot: 'cas:sha256-' + 'aa'.repeat(32),
      wrotePaths: ['/mnt/workspace/b.txt'],
      assuranceTier: 'signed',
    },
  })
  assert.equal(replayIdRes.ok, false)
  assert.ok(replayIdRes.violations.some(v => v.code === 'AXIOM_ACTION_ID_REPLAY'))

  // Stale ledger preStateRoot MUST fail AXIOM_LEDGER_PRE_STATE_MISMATCH
  const staleLedgerRes = await appendVerifiedAgentTurn({
    cas,
    session: turnA.session,
    governancePolicy,
    action: {
      agentId: 'agent:sec',
      actionId: 'unique-id-stale-ledger',
      timestampMs: 1_700_000_012_000,
      workspaceRoot: 'cas:sha256-' + 'aa'.repeat(32),
      ledgerTransition: txA,
      assuranceTier: 'signed',
    },
  })
  assert.equal(staleLedgerRes.ok, false)
  assert.ok(staleLedgerRes.violations.some(v => v.code === 'AXIOM_LEDGER_PRE_STATE_MISMATCH'))

  // Passing a forged epochSpendSoFar override at runtime is ignored (session.epochSpend = 400 + 400 = 800 > 700 -> fails!)
  const txB = await proveLedgerTransition({
    preBalances: { 'agent:treasury': { USD: '600' }, 'vendor:compute': { USD: '400' } },
    postings: [
      { account: 'agent:treasury', asset: 'USD', delta: '-400' },
      { account: 'vendor:compute', asset: 'USD', delta: '400' },
    ],
  })
  const forgedEpochOverride = await appendVerifiedAgentTurn({
    cas,
    session: turnA.session,
    governancePolicy,
    action: {
      agentId: 'agent:sec',
      actionId: 'unique-id-2',
      timestampMs: 1_700_000_013_000,
      workspaceRoot: 'cas:sha256-' + 'aa'.repeat(32),
      ledgerTransition: txB,
      assuranceTier: 'signed',
    },
    stateContext: { epochSpendSoFar: { USD: '0' } } as never,
  })
  assert.equal(forgedEpochOverride.ok, false)
  assert.ok(forgedEpochOverride.violations.some(v => v.code === 'AXIOM_SPEND_EPOCH_EXCEEDED'))

  // 5d. verifyAgentSession catches tampered session.epochSpend and tampered session.latestLedgerStateRoot
  const badEpochSess = { ...turnA.session, epochSpend: { USD: '0' } }
  const badEpochCheck = await verifyAgentSession(badEpochSess, { cas, governancePolicy })
  assert.equal(badEpochCheck.ok, false)
  assert.ok(badEpochCheck.errors.includes('AGENT_SESSION_EPOCH_SPEND_MISMATCH'))

  const badLedgerRootSess = { ...turnA.session, latestLedgerStateRoot: '00'.repeat(32) }
  const badLedgerRootCheck = await verifyAgentSession(badLedgerRootSess, { cas, governancePolicy })
  assert.equal(badLedgerRootCheck.ok, false)
  assert.ok(badLedgerRootCheck.errors.includes('AGENT_SESSION_LEDGER_ROOT_MISMATCH'))

  // 5e. TEE inference receipt binds envRoot and optional requireBoundInferenceNonce
  const teeKey = await globalThis.crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const teeSpki = await exportTeePublicKeySpki(teeKey.publicKey)
  const teeKeyId = await computeTeeKeyId(teeSpki)
  const measurement = '8b'.repeat(32)
  const nowMs = 1_700_000_020_000
  const envRootA = 'cas:sha256-' + 'aa'.repeat(32)
  const envRootB = 'cas:sha256-' + 'bb'.repeat(32)
  const teeQuoteWrongEnv = await signTeeAttestation(
    {
      platform: 'intel-tdx',
      measurement,
      tcbStatus: 'UpToDate',
      debugDisabled: true,
      issuedAtMs: nowMs - 1000,
      expiresAtMs: nowMs + 60_000,
      binding: {
        envRoot: envRootB,
        drvHash: 'cc'.repeat(32),
        inputDigest: 'dd'.repeat(32),
        readsRoot: 'ee'.repeat(32),
        outputRoot: 'ff'.repeat(32),
        nonce: 'wrong-nonce',
      },
    },
    { algorithm: 'ecdsa-p256-sha256', privateKey: teeKey.privateKey, publicKey: teeKey.publicKey },
  )
  const teePolicy: TeeTrustPolicy = {
    allowedPlatforms: ['intel-tdx'],
    allowedMeasurements: [measurement],
    trustedKeyIds: [teeKeyId],
    nowMs,
  }
  const teeAxioms = await createAgentAxiomSet(
    cas,
    {
      version: 1,
      prevAxiomsRoot: null,
      effectiveAtMs: 1_700_000_000_000,
      execution: {
        minAssurance: 'tee-attested',
        maxFuelPerAction: 50_000_000,
        maxMemoryBytes: 64 * 1024 * 1024,
        requireProvableOutcome: true,
        allowWritePaths: ['/mnt/workspace/'],
        denyWritePaths: [],
        allowTopics: ['vfs'],
      },
      inference: {
        requireInferenceProof: true,
        allowedInferenceModes: ['tee'],
      },
    },
    [gov],
  )
  const teeWrongEnvRes = await evaluateAgentAxioms({
    cas,
    signedAxioms: teeAxioms,
    governancePolicy,
    action: {
      agentId: 'agent:sec',
      actionId: 'act-tee-wrong-env',
      timestampMs: nowMs,
      workspaceRoot: envRootA,
      envRoot: envRootA,
      inferenceReceipt: { kind: 'tee', quote: teeQuoteWrongEnv },
      assuranceTier: 'tee-attested',
    },
    stateContext: { teePolicy, requireBoundInferenceNonce: true },
  })
  assert.equal(teeWrongEnvRes.verdict, 'violated')
  assert.ok(teeWrongEnvRes.violations.some(v => v.code === 'AXIOM_INFERENCE_PROOF_INVALID'))
})

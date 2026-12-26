// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import {
  ContentAddressedStore,
  MemoryBytesStore,
  WASM_RULES_VERSION,
  casRef,
  parseCasRef,
  putBlobDag,
  putPackageDag,
  signClaim,
} from '@chronolog/peer-session/kernel'
import { generateSigningKeyPair } from '@chronolog/peer-session/signing'
import { canonicalJson, sha256Hex } from '../packages/wasm-os/src/internal/util.ts'
import { principalOf } from '../packages/wasm-os/src/principal.ts'
import type { RegistryEntry } from '../packages/wasm-os/src/release-trust.ts'
import {
  ENV_ATTESTATION_FORMAT,
  IN_TOTO_STATEMENT_TYPE,
  PROVENANCE_NODE_FORMAT,
  SLSA_PROVENANCE_PREDICATE,
  UPGRADE_CERTIFICATE_DOMAIN,
  UPGRADE_CERTIFICATE_FORMAT,
  VERIFIABLE_ENV_FORMAT,
  buildVerifiableUpgradeCertificate,
  createVerifiableEnv,
  exportInTotoStatement,
  putArtifactProvenance,
  readVerifiableEnv,
  signProvenanceRunEvidence,
  signVerifiableEnvAttestation,
  upgradeCertificateDigest,
  verifyArtifactProvenance,
  verifyUpgradeCertificate,
  verifyVerifiableEnv,
  verifyVerifiableEnvAttestation,
  type ProvenancePolicy,
  type VerifiableArtifactProvenance,
} from '../packages/wasm-os/src/verifiable-env.ts'
import { ZK_WASM_PATH } from '../packages/wasm-os/src/zk.ts'

const root = resolve(import.meta.dirname, '..')
const base64Wasm = new Uint8Array(readFileSync(resolve(root, 'tests/fixtures/zk/base64.wasm')))
const dlopenWasm = new Uint8Array(readFileSync(resolve(root, 'tests/fixtures/dlopen-job/main.wasm')))
const zkWasm = new Uint8Array(readFileSync(ZK_WASM_PATH))

// Minimal valid WebAssembly module exporting `_start` but NO linear `memory`.
const wasmWithoutMemory = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic + version
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00, // type section: () -> ()
  0x03, 0x02, 0x01, 0x00, // function section: func 0 -> type 0
  0x07, 0x0a, 0x01, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, // export "_start"
  0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b, // code section: empty body
])

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

function makeCas(): ContentAddressedStore {
  return new ContentAddressedStore({ store: new MemoryBytesStore() })
}

const VALID_REDUCER_SOURCE = `
export default {
  describe() {
    return {
      commands: [
        {
          name: 'increment',
          input: {
            type: 'object',
            properties: { delta: { type: 'integer', minimum: 1, maximum: 10 } },
            required: ['delta'],
          },
        },
      ],
    };
  },
  reduce(state, tx) {
    const cur = state && typeof state === 'object' && typeof state.count === 'number' ? state.count : 0;
    const payload = tx && tx.payload;
    if (!payload || typeof payload !== 'object' || payload.command !== 'increment') {
      return { ok: false, code: 'unsupported_command' };
    }
    const delta = payload.arguments && typeof payload.arguments.delta === 'number'
      && Number.isSafeInteger(payload.arguments.delta) && payload.arguments.delta > 0
      ? payload.arguments.delta
      : null;
    if (delta === null) return { ok: false, code: 'invalid_delta' };
    return { ok: true, state: { count: cur + delta }, events: [] };
  },
};
`

const CRASHING_REDUCER_SOURCE = `
export default {
  reduce(state, tx) {
    return { ok: true, state: { len: tx.payload.mustExist.length } };
  },
};
`

describe('verifiable-env: manifests, attestations, upgrade gates, provenance DAG, SLSA export', () => {
  it('1. createVerifiableEnv is deterministic across independent CAS instances and enforces admission rules', async () => {
    const casA = makeCas()
    const casB = makeCas()
    const vkHash = '0x' + 'ab'.repeat(32)

    const envA = await createVerifiableEnv(casA, {
      name: 'zk-base64-env',
      baseHost: 'sp1-wasi-v1',
      compiler: 'clang-wasi-19',
      limits: { maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 50_000_000, maxOutputBytes: 4 * 1024 * 1024 },
      mountPolicy: { allowDriveReads: true, allowDriveWrites: false, allowLogQueries: false, allowSp1HostImports: false, allowNetwork: false },
      packages: [
        { name: 'base64', version: '1.0.0', wasmBytes: base64Wasm, sp1VkHash: vkHash },
      ],
    })

    const envB = await createVerifiableEnv(casB, {
      name: 'zk-base64-env',
      baseHost: 'sp1-wasi-v1',
      compiler: 'clang-wasi-19',
      limits: { maxOutputBytes: 4 * 1024 * 1024, maxFuel: 50_000_000, maxMemoryBytes: 64 * 1024 * 1024 },
      mountPolicy: { allowNetwork: false, allowSp1HostImports: false, allowLogQueries: false, allowDriveWrites: false, allowDriveReads: true },
      packages: {
        base64: { version: '1.0.0', wasmBytes: base64Wasm, sp1VkHash: vkHash },
      },
    })

    assert.equal(envA.manifest.format, VERIFIABLE_ENV_FORMAT)
    assert.equal(envA.manifest.runtimeRules, WASM_RULES_VERSION)
    assert.equal(envA.manifest.mountPolicy.allowNetwork, false)
    assert.equal(envA.envRoot, envB.envRoot)
    assert.deepEqual(envA.manifestBytes, envB.manifestBytes)
    assert.equal(envA.manifest.packages.base64?.compileCost.withinBudget, true)

    const loaded = await readVerifiableEnv(casA, envA.envRoot)
    assert.ok(loaded !== null)
    assert.equal(loaded.envRoot, envA.envRoot)
    assert.deepEqual(loaded.manifest, envA.manifest)

    const verified = await verifyVerifiableEnv(casA, envA.envRoot, envB.manifest)
    assert.equal(verified.ok, true)
    assert.equal(verified.code, null)
    assert.deepEqual(verified.verifiedPackages, ['base64'])

    const mismatched = await verifyVerifiableEnv(casA, envA.envRoot, { ...envB.manifest, name: 'other-env' })
    assert.equal(mismatched.ok, false)
    assert.equal(mismatched.code, 'VERIFIABLE_ENV_MANIFEST_MISMATCH')

    await assert.rejects(
      () => createVerifiableEnv(casA, {
        name: 'bad-dlopen-env',
        packages: [{ name: 'dlopen-main', wasmBytes: dlopenWasm }],
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.equal((err as { code?: string }).code, 'VERIFIABLE_ENV_UNPROVABLE_IMPORT')
        return true
      },
    )

    await assert.rejects(
      () => createVerifiableEnv(casA, {
        name: 'missing-mem-env',
        packages: [{ name: 'no-mem', wasmBytes: wasmWithoutMemory }],
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.equal((err as { code?: string }).code, 'VERIFIABLE_ENV_MISSING_MEMORY')
        return true
      },
    )

    await assert.rejects(
      () => createVerifiableEnv(casA, {
        name: 'net-env',
        mountPolicy: { allowNetwork: true as unknown as false },
        packages: [{ name: 'base64', wasmBytes: base64Wasm }],
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.equal((err as { code?: string }).code, 'VERIFIABLE_ENV_NETWORK_FORBIDDEN')
        return true
      },
    )
  })

  it('2. signVerifiableEnvAttestation & verifyVerifiableEnvAttestation enforce real ML-DSA-65 signatures', async () => {
    const cas = makeCas()
    const env = await createVerifiableEnv(cas, {
      name: 'sp1-attested-env',
      packages: [{ name: 'base64', wasmBytes: base64Wasm }],
    })

    const trustedKp = await generateSigningKeyPair()
    const untrustedKp = await generateSigningKeyPair()
    const trustedPubHex = toHex(trustedKp.publicKey)
    const untrustedPubHex = toHex(untrustedKp.publicKey)
    const vkHash = '0x' + '12'.repeat(32)

    const att = await signVerifiableEnvAttestation(
      {
        envRoot: env.envRoot,
        manifest: env.manifest,
        kind: 'vk',
        sp1VkHash: vkHash,
      },
      trustedPubHex,
      trustedKp.privateKey,
    )

    assert.equal(att.payload.format, ENV_ATTESTATION_FORMAT)
    assert.equal(att.principal, principalOf(trustedPubHex))

    // Valid with full public key in trustedSigners
    const okFull = await verifyVerifiableEnvAttestation(att, {
      trustedSigners: [trustedPubHex],
      expectedEnvRoot: env.envRoot,
      expectedKind: 'vk',
      expectedSp1VkHash: vkHash,
    })
    assert.equal(okFull.ok, true)
    assert.equal(okFull.principal, principalOf(trustedPubHex))

    // Valid with 64-hex principal id in trustedSigners
    const okId = await verifyVerifiableEnvAttestation(att, {
      trustedSigners: [principalOf(trustedPubHex)],
      expectedEnvRoot: env.envRoot,
    })
    assert.equal(okId.ok, true)

    // Reject tampered envRoot
    const tamperedEnv = {
      ...att,
      payload: { ...att.payload, envRoot: casRef('ff'.repeat(32)) },
    }
    const resTamperedEnv = await verifyVerifiableEnvAttestation(tamperedEnv, {
      trustedSigners: [trustedPubHex],
    })
    assert.equal(resTamperedEnv.ok, false)
    assert.equal(resTamperedEnv.reason, 'invalid-signature')

    // Reject tampered sp1VkHash
    const tamperedVk = {
      ...att,
      payload: { ...att.payload, sp1VkHash: '0x' + '34'.repeat(32) },
    }
    const resTamperedVk = await verifyVerifiableEnvAttestation(tamperedVk, {
      trustedSigners: [trustedPubHex],
    })
    assert.equal(resTamperedVk.ok, false)
    assert.equal(resTamperedVk.reason, 'invalid-signature')

    // Reject wrong expectedEnvRoot on otherwise validly signed attestation
    const resWrongExpected = await verifyVerifiableEnvAttestation(att, {
      trustedSigners: [trustedPubHex],
      expectedEnvRoot: casRef('ee'.repeat(32)),
    })
    assert.equal(resWrongExpected.ok, false)
    assert.equal(resWrongExpected.reason, 'env-root-mismatch')

    // Reject untrusted signer
    const untrustedAtt = await signVerifiableEnvAttestation(
      { envRoot: env.envRoot, kind: 'vk', sp1VkHash: vkHash },
      untrustedPubHex,
      untrustedKp.privateKey,
    )
    const resUntrusted = await verifyVerifiableEnvAttestation(untrustedAtt, {
      trustedSigners: [trustedPubHex],
      expectedEnvRoot: env.envRoot,
    })
    assert.equal(resUntrusted.ok, false)
    assert.equal(resUntrusted.reason, 'untrusted-signer')
  })

  it('3. buildVerifiableUpgradeCertificate runs real verifyReducerPackage + quorum and gates upgrades strictly', async () => {
    const cas = makeCas()
    const env = await createVerifiableEnv(cas, {
      name: 'reducer-upgrade-env',
      packages: [{ name: 'base64', wasmBytes: base64Wasm }],
    })

    const goodPkg = await putPackageDag(cas, {
      name: 'counter-reducer',
      version: '1.0.0',
      runtime: 'esm-quickjs',
      files: { 'index.js': VALID_REDUCER_SOURCE },
      exports: { '.': 'index.js' },
    })

    const badPkg = await putPackageDag(cas, {
      name: 'crashing-reducer',
      version: '1.0.1',
      runtime: 'esm-quickjs',
      files: { 'index.js': CRASHING_REDUCER_SOURCE },
      exports: { '.': 'index.js' },
    })

    const publisherKp = await generateSigningKeyPair()
    const builder1Kp = await generateSigningKeyPair()
    const builder2Kp = await generateSigningKeyPair()
    const envSignerKp = await generateSigningKeyPair()

    const publisherPubHex = toHex(publisherKp.publicKey)
    const builder1PubHex = toHex(builder1Kp.publicKey)
    const builder2PubHex = toHex(builder2Kp.publicKey)
    const envSignerPubHex = toHex(envSignerKp.publicKey)
    const drvRef = casRef('11'.repeat(32))
    const vkHash = '0x' + '99'.repeat(32)

    const envVkAtt = await signVerifiableEnvAttestation(
      { envRoot: env.envRoot, manifest: env.manifest, kind: 'vk', sp1VkHash: vkHash, drvRef },
      envSignerPubHex,
      envSignerKp.privateKey,
    )

    const validRelease: RegistryEntry = {
      name: 'counter-reducer',
      version: '1.0.0',
      pkgRef: goodPkg.ref,
      publisher: principalOf(publisherPubHex),
      runtime: 'esm-quickjs',
      drvRef,
      attestations: [
        { kind: 'build', signer: builder1PubHex, drvRef, runtime: 'esm-quickjs' },
        { kind: 'build', signer: builder2PubHex, drvRef, runtime: 'esm-quickjs' },
      ],
    }

    const cert = await buildVerifiableUpgradeCertificate({
      packageRef: goodPkg.ref,
      envRoot: env.envRoot,
      sourceRef: drvRef,
      release: validRelease,
      cas,
      runPropertyCheck: { seeds: [1, 2], runsPerSeed: 4, maxSteps: 4 },
      envAttestations: [envVkAtt],
    })

    assert.equal(cert.format, UPGRADE_CERTIFICATE_FORMAT)
    assert.ok(cert.propertyCheck !== null)
    assert.equal(cert.propertyCheck.verdict, 'passed-bounded')
    assert.match(cert.propertyCheck.drvRef, /^cas:sha256-[0-9a-f]{64}$/u)
    assert.match(cert.propertyCheck.outputRef, /^cas:sha256-[0-9a-f]{64}$/u)

    const policy = {
      expectedEnvRoot: env.envRoot,
      expectedPackageRef: goodPkg.ref,
      requirePropertyCheck: true,
      requireRelease: true,
      releaseTrust: {
        publishers: [publisherPubHex],
        builders: [builder1PubHex, builder2PubHex],
        quorum: 2,
      },
      trustedEnvSigners: [envSignerPubHex],
      requiredEnvAttestationKinds: ['vk'] as const,
      expectedSp1VkHash: vkHash,
    }

    const accepted = await verifyUpgradeCertificate(cert, policy)
    assert.equal(accepted.ok, true)
    assert.deepEqual(accepted.reasons, [])
    assert.equal(accepted.propertyVerdict, 'passed-bounded')
    assert.equal(accepted.releaseVerdict?.ok, true)
    assert.deepEqual(accepted.verifiedEnvSigners, [principalOf(envSignerPubHex)])

    // Reject refuted property check via real verifyReducerPackage on crashing reducer
    const badCert = await buildVerifiableUpgradeCertificate({
      packageRef: badPkg.ref,
      envRoot: env.envRoot,
      release: { ...validRelease, name: 'crashing-reducer', version: '1.0.1', pkgRef: badPkg.ref },
      cas,
      runPropertyCheck: { seeds: [1], runsPerSeed: 4, maxSteps: 4 },
      envAttestations: [envVkAtt],
    })
    assert.equal(badCert.propertyCheck?.verdict, 'refuted')
    assert.ok(badCert.propertyCheck?.counterexampleRef !== null)
    const rejectedRefuted = await verifyUpgradeCertificate(badCert, {
      ...policy,
      expectedPackageRef: badPkg.ref,
    })
    assert.equal(rejectedRefuted.ok, false)
    assert.ok(rejectedRefuted.reasons.includes('property-check-refuted'))

    // Reject insufficient builder quorum
    const lowQuorumCert = {
      ...cert,
      release: {
        ...validRelease,
        attestations: [{ kind: 'build', signer: builder1PubHex, drvRef, runtime: 'esm-quickjs' }],
      },
    }
    const rejectedQuorum = await verifyUpgradeCertificate(lowQuorumCert, policy)
    assert.equal(rejectedQuorum.ok, false)
    assert.ok(rejectedQuorum.reasons.includes('release:rebuild-quorum'))

    // Reject revoked release
    const revokedCert = {
      ...cert,
      release: { ...validRelease, revoked: true },
    }
    const rejectedRevoked = await verifyUpgradeCertificate(revokedCert, policy)
    assert.equal(rejectedRevoked.ok, false)
    assert.ok(rejectedRevoked.reasons.includes('release:revoked'))

    // Reject mismatched envRoot
    const rejectedEnv = await verifyUpgradeCertificate(cert, {
      ...policy,
      expectedEnvRoot: casRef('aa'.repeat(32)),
    })
    assert.equal(rejectedEnv.ok, false)
    assert.ok(rejectedEnv.reasons.includes('env-root-mismatch'))
  })

  it('4. verifyArtifactProvenance walks a 3-level DAG, computes weakest-link assurance, catches tampered links & cycles', async () => {
    const cas = makeCas()
    const env = await createVerifiableEnv(cas, {
      name: 'provenance-dag-env',
      packages: [{ name: 'base64', wasmBytes: base64Wasm }],
    })

    const runnerKp = await generateSigningKeyPair()
    const builder1Kp = await generateSigningKeyPair()
    const builder2Kp = await generateSigningKeyPair()
    const runnerPubHex = toHex(runnerKp.publicKey)
    const builder1PubHex = toHex(builder1Kp.publicKey)
    const builder2PubHex = toHex(builder2Kp.publicKey)

    const rawBytes = new TextEncoder().encode('id,amount\n1,42\n')
    const toolBytes = base64Wasm
    const outputBytes = new TextEncoder().encode('{"total":42}\n')
    const zkProofBytes = new TextEncoder().encode('sp1-groth16-proof-placeholder')
    const zktlsProofBytes = new TextEncoder().encode('zktls-notary-proof-placeholder')
    const compileProofBytes = new TextEncoder().encode('sp1-compile-proof-placeholder')

    const rawRef = casRef((await putBlobDag(cas, rawBytes)).hash)
    const toolRef = casRef((await putBlobDag(cas, toolBytes)).hash)
    const outputRef = casRef((await putBlobDag(cas, outputBytes)).hash)
    const zkProofRef = casRef((await putBlobDag(cas, zkProofBytes)).hash)
    const zktlsProofRef = casRef((await putBlobDag(cas, zktlsProofBytes)).hash)
    const compileProofRef = casRef((await putBlobDag(cas, compileProofBytes)).hash)
    const buildDrvRef = casRef('22'.repeat(32))
    const vkHash = '0x' + '55'.repeat(32)

    // Level 0: raw-input with real ML-DSA-65 signed-run evidence -> tier 'signed'
    const signedRun = await signProvenanceRunEvidence(
      { artifactRef: rawRef, envRoot: env.envRoot, opId: 'op-raw-1', factId: 'fact-raw-1' },
      runnerPubHex,
      runnerKp.privateKey,
    )
    const rawProv = await putArtifactProvenance(cas, {
      name: 'raw-input',
      artifactRef: rawRef,
      envRoot: env.envRoot,
      inputs: [],
      evidence: [signedRun],
    })
    assert.equal(rawProv.node.format, PROVENANCE_NODE_FORMAT)

    // Level 1: compiled-tool with real ML-DSA-65 build-quorum (2 builders) -> tier 'build-quorum'
    const claim1 = await signClaim(
      { kind: 'build', drvRef: buildDrvRef, outputRef: toolRef, runtime: 'wasi-proc-v3' },
      builder1PubHex,
      builder1Kp.privateKey,
    )
    const claim2 = await signClaim(
      { kind: 'build', drvRef: buildDrvRef, outputRef: toolRef, runtime: 'wasi-proc-v3' },
      builder2PubHex,
      builder2Kp.privateKey,
    )
    const toolProv = await putArtifactProvenance(cas, {
      name: 'compiled-tool',
      artifactRef: toolRef,
      envRoot: env.envRoot,
      inputs: [{ path: '/mnt/src/raw.csv', ref: rawRef, parentProvenanceRef: rawProv.provenanceRef }],
      evidence: [
        {
          kind: 'build-quorum',
          drvRef: buildDrvRef,
          runtime: 'wasi-proc-v3',
          builders: [builder1PubHex, builder2PubHex],
          quorum: 2,
          attestations: [claim1, claim2],
        },
      ],
    })

    // Level 2: ledger-output with zk-execution evidence -> tier 'zk-proven'
    const outputProv = await putArtifactProvenance(cas, {
      name: 'ledger-output',
      artifactRef: outputRef,
      envRoot: env.envRoot,
      command: 'base64 /mnt/src/raw.csv',
      inputs: [{ path: '/pkg/base64/bin/base64.wasm', ref: toolRef, parentProvenanceRef: toolProv.provenanceRef }],
      evidence: [
        {
          kind: 'zk-execution',
          proofRef: zkProofRef,
          vkHash,
        },
      ],
    })

    // Pluggable cryptographic verifiers bound to (artifactRef, envRoot) for ZK and zkTLS evidence
    const acceptTestZk: NonNullable<ProvenancePolicy['verifyZkEvidence']> = (ev, ctx) =>
      ctx.envRoot === env.envRoot && (ev.proofRef === zkProofRef || ev.proofRef === compileProofRef)
    const acceptTestZkTls: NonNullable<ProvenancePolicy['verifyZkTlsEvidence']> = (ev, ctx) =>
      ctx.envRoot === env.envRoot && ev.proofRef === zktlsProofRef

    // Without a ZK verifier callback, zk-execution MUST fail closed (PROVENANCE_EVIDENCE_UNVERIFIED) and cap tier to 'unverified'
    const unverifiedZk = await verifyArtifactProvenance(cas, outputProv.provenanceRef, {
      trustedSigners: [runnerPubHex],
      trustedBuilders: [builder1PubHex, builder2PubHex],
      trustedVkHashes: [vkHash],
      verifyEnvs: true,
    })
    assert.equal(unverifiedZk.ok, false)
    assert.equal(unverifiedZk.code, 'PROVENANCE_EVIDENCE_UNVERIFIED')
    assert.equal(unverifiedZk.achievedTier, 'unverified')

    // Verify full 3-level DAG with cryptographic verifier callback: weakest-link must be 'signed'
    const verified = await verifyArtifactProvenance(cas, outputProv.provenanceRef, {
      trustedSigners: [runnerPubHex],
      trustedBuilders: [builder1PubHex, builder2PubHex],
      trustedVkHashes: [vkHash],
      verifyEnvs: true,
      verifyZkEvidence: acceptTestZk,
    })
    assert.equal(verified.ok, true)
    assert.equal(verified.code, null)
    assert.equal(verified.achievedTier, 'signed')
    assert.equal(verified.trace.length, 3)
    assert.deepEqual(
      verified.trace.map(t => t.nodeTier),
      ['zk-proven', 'build-quorum', 'signed'],
    )

    // Requiring minTier 'zk-proven' fails on weakest-link 'signed' and caps achievedTier to 'unverified'
    const insufficient = await verifyArtifactProvenance(cas, outputProv.provenanceRef, {
      minTier: 'zk-proven',
      trustedSigners: [runnerPubHex],
      trustedBuilders: [builder1PubHex, builder2PubHex],
      trustedVkHashes: [vkHash],
      verifyZkEvidence: acceptTestZk,
    })
    assert.equal(insufficient.ok, false)
    assert.equal(insufficient.code, 'PROVENANCE_TIER_INSUFFICIENT')
    assert.equal(insufficient.achievedTier, 'unverified')

    // End-to-end ZK DAG (zktls-origin -> zk-compile -> zk-execution) achieves 'zk-proven' when verified
    const zkRawProv = await putArtifactProvenance(cas, {
      name: 'raw-zktls',
      artifactRef: rawRef,
      envRoot: env.envRoot,
      inputs: [],
      evidence: [
        {
          kind: 'zktls-origin',
          origin: 'https://api.example.org/ledger',
          transcriptHash: await sha256Hex(rawBytes),
          proofRef: zktlsProofRef,
        },
      ],
    })
    const zkToolProv = await putArtifactProvenance(cas, {
      name: 'compiled-zk',
      artifactRef: toolRef,
      envRoot: env.envRoot,
      inputs: [{ path: '/mnt/src/raw.csv', ref: rawRef, parentProvenanceRef: zkRawProv.provenanceRef }],
      evidence: [
        {
          kind: 'zk-compile',
          proofRef: compileProofRef,
          vkHash,
          sourceRef: rawRef,
          loweredRef: toolRef,
        },
      ],
    })
    const zkOutProv = await putArtifactProvenance(cas, {
      name: 'ledger-zk',
      artifactRef: outputRef,
      envRoot: env.envRoot,
      inputs: [{ path: '/pkg/tool.wasm', ref: toolRef, parentProvenanceRef: zkToolProv.provenanceRef }],
      evidence: [{ kind: 'zk-execution', proofRef: zkProofRef, vkHash }],
    })
    const zkVerified = await verifyArtifactProvenance(cas, zkOutProv.provenanceRef, {
      minTier: 'zk-proven',
      trustedVkHashes: [vkHash],
      allowedZktlsOrigins: ['https://api.example.org/ledger'],
      verifyZkEvidence: acceptTestZk,
      verifyZkTlsEvidence: acceptTestZkTls,
    })
    assert.equal(zkVerified.ok, true)
    assert.equal(zkVerified.achievedTier, 'zk-proven')

    // Catch tampered link (input.ref does not match parent provenance's artifactRef)
    const tamperedLinkProv = await putArtifactProvenance(cas, {
      name: 'tampered-link',
      artifactRef: outputRef,
      envRoot: env.envRoot,
      inputs: [{ path: '/pkg/tool.wasm', ref: rawRef, parentProvenanceRef: toolProv.provenanceRef }],
      evidence: [{ kind: 'zk-execution', proofRef: zkProofRef, vkHash }],
    })
    const tamperedRes = await verifyArtifactProvenance(cas, tamperedLinkProv.provenanceRef, {
      trustedSigners: [runnerPubHex],
      trustedBuilders: [builder1PubHex, builder2PubHex],
      trustedVkHashes: [vkHash],
      verifyZkEvidence: acceptTestZk,
    })
    assert.equal(tamperedRes.ok, false)
    assert.ok(tamperedRes.issues.some(i => i.code === 'PROVENANCE_LINK_MISMATCH'))
    assert.equal(tamperedRes.achievedTier, 'unverified')

    // Catch cycle (PROVENANCE_CYCLE_DETECTED) using an adversarial CAS view that loops B -> A
    const cycleTargetRef = casRef('cc'.repeat(32))
    const nodeA = await putArtifactProvenance(cas, {
      name: 'cycle-a',
      artifactRef: outputRef,
      envRoot: env.envRoot,
      inputs: [{ path: '/mnt/cycle-b', ref: toolRef, parentProvenanceRef: cycleTargetRef }],
      evidence: [{ kind: 'zk-execution', proofRef: zkProofRef, vkHash }],
    })
    const cyclicNodeB: VerifiableArtifactProvenance = {
      format: PROVENANCE_NODE_FORMAT,
      name: 'cycle-b',
      artifactRef: toolRef,
      envRoot: env.envRoot,
      inputs: [{ path: '/mnt/cycle-a', ref: outputRef, parentProvenanceRef: nodeA.provenanceRef }],
      evidence: [{ kind: 'zk-execution', proofRef: zkProofRef, vkHash }],
    }
    const cyclicCas = new Proxy(cas, {
      get(target, prop) {
        if (prop === 'get') {
          return async (hash: string, partition?: 'public' | 'private' | 'any') => {
            if (hash === parseCasRef(cycleTargetRef)) {
              return { bytes: new TextEncoder().encode(canonicalJson(cyclicNodeB)), links: [] }
            }
            return target.get(hash, partition)
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const cycleRes = await verifyArtifactProvenance(cyclicCas, nodeA.provenanceRef, {
      trustedVkHashes: [vkHash],
      verifyZkEvidence: acceptTestZk,
    })
    assert.equal(cycleRes.ok, false)
    assert.equal(cycleRes.code, 'PROVENANCE_CYCLE_DETECTED')
    assert.equal(cycleRes.achievedTier, 'unverified')
  })

  it('5. exportInTotoStatement produces standards-compliant SLSA v1.1 / in-toto v1 statements with exact digests', async () => {
    const cas = makeCas()
    const env = await createVerifiableEnv(cas, {
      name: 'slsa-export-env',
      baseHost: 'sp1-wasi-v1',
      compiler: 'rustc-1.85',
      packages: [{ name: 'base64', version: '1.2.3', wasmBytes: base64Wasm }],
    })

    const envStatement = await exportInTotoStatement(env.manifest, {
      startedOn: '2026-12-26T20:00:00Z',
      finishedOn: '2026-12-26T20:01:00Z',
    })

    assert.equal(envStatement._type, IN_TOTO_STATEMENT_TYPE)
    assert.equal(envStatement.predicateType, SLSA_PROVENANCE_PREDICATE)
    assert.equal(envStatement.subject.length, 1)
    assert.equal(envStatement.subject[0]?.name, 'slsa-export-env')
    assert.equal(envStatement.subject[0]?.uri, env.envRoot)
    assert.equal(envStatement.subject[0]?.digest.sha256, await sha256Hex(env.manifestBytes))
    assert.equal(envStatement.subject[0]?.digest.chronologCasSha256, parseCasRef(env.envRoot))
    assert.equal(envStatement.predicate.buildDefinition.resolvedDependencies.length, 1)
    assert.equal(envStatement.predicate.buildDefinition.resolvedDependencies[0]?.name, 'base64')
    assert.equal(envStatement.predicate.buildDefinition.resolvedDependencies[0]?.digest.sha256, undefined)
    assert.equal(
      envStatement.predicate.buildDefinition.resolvedDependencies[0]?.digest.chronologCasSha256,
      parseCasRef(env.manifest.packages.base64!.loweredRef),
    )
    assert.equal(envStatement.predicate.runDetails.metadata?.invocationId, env.envRoot)

    // Also export a VerifiableArtifactProvenance node with exact raw artifact SHA-256
    const artifactBytes = new TextEncoder().encode('final-verifiable-ledger-output\n')
    const inputBytes = new TextEncoder().encode('raw-ledger-input\n')
    const proofBytes = new TextEncoder().encode('sp1-proof-bytes')
    const artifactRef = casRef((await putBlobDag(cas, artifactBytes)).hash)
    const inputRef = casRef((await putBlobDag(cas, inputBytes)).hash)
    const proofRef = casRef((await putBlobDag(cas, proofBytes)).hash)

    const prov = await putArtifactProvenance(cas, {
      name: 'ledger-report.json',
      artifactRef,
      envRoot: env.envRoot,
      command: 'base64 /mnt/input.txt',
      inputs: [{ path: '/mnt/input.txt', ref: inputRef }],
      evidence: [{ kind: 'zk-execution', proofRef, vkHash: '0x' + '77'.repeat(32) }],
    })

    const provStatement = await exportInTotoStatement(prov.node, {
      artifactBytes,
      provenanceRef: prov.provenanceRef,
    })

    assert.equal(provStatement._type, IN_TOTO_STATEMENT_TYPE)
    assert.equal(provStatement.predicateType, SLSA_PROVENANCE_PREDICATE)
    assert.equal(provStatement.subject[0]?.name, 'ledger-report.json')
    assert.equal(provStatement.subject[0]?.digest.sha256, await sha256Hex(artifactBytes))
    assert.equal(provStatement.subject[0]?.digest.chronologCasSha256, parseCasRef(artifactRef))
    assert.equal(provStatement.predicate.buildDefinition.resolvedDependencies.length, 2)
    assert.equal(provStatement.predicate.buildDefinition.resolvedDependencies[0]?.name, 'verifiable-env')
    assert.equal(provStatement.predicate.buildDefinition.resolvedDependencies[0]?.digest.sha256, undefined)
    assert.equal(provStatement.predicate.buildDefinition.resolvedDependencies[0]?.digest.chronologCasSha256, parseCasRef(env.envRoot))
    assert.equal(provStatement.predicate.buildDefinition.resolvedDependencies[1]?.name, '/mnt/input.txt')
    assert.equal(provStatement.predicate.buildDefinition.resolvedDependencies[1]?.digest.chronologCasSha256, parseCasRef(inputRef))
    assert.equal(provStatement.predicate.runDetails.byproducts?.[0]?.digest.sha256, undefined)
    assert.equal(provStatement.predicate.runDetails.byproducts?.[0]?.digest.chronologCasSha256, parseCasRef(proofRef))

    // Without raw artifactBytes, subject digest contains ONLY chronologCasSha256 (never mislabeled as sha256)
    const provNoRawBytes = await exportInTotoStatement(prov.node, { provenanceRef: prov.provenanceRef })
    assert.equal(provNoRawBytes.subject[0]?.digest.sha256, undefined)
    assert.equal(provNoRawBytes.subject[0]?.digest.chronologCasSha256, parseCasRef(artifactRef))
  })

  it('6. security regressions: unsigned build-quorum/TEE/property-check fail-closed, env limits & build claim binding, upgrade trustedEnvSigners & domain prefix', async () => {
    const cas = makeCas()
    const env = await createVerifiableEnv(cas, {
      name: 'sec-env',
      limits: { maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 50_000_000, maxOutputBytes: 4 * 1024 * 1024 },
      packages: [{ name: 'base64', wasmBytes: base64Wasm }],
    })

    // 6a. Package limits cannot exceed manifest limits
    await assert.rejects(
      () => createVerifiableEnv(cas, {
        name: 'exceed-mem',
        limits: { maxMemoryBytes: 32 * 1024 * 1024, maxFuel: 50_000_000, maxOutputBytes: 4 * 1024 * 1024 },
        packages: [{ name: 'base64', wasmBytes: base64Wasm, limits: { maxMemoryBytes: 64 * 1024 * 1024 } }],
      }),
      (err: unknown) => (err as { code?: string }).code === 'VERIFIABLE_ENV_INVALID_LIMIT',
    )
    await assert.rejects(
      () => createVerifiableEnv(cas, {
        name: 'exceed-fuel',
        limits: { maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 10_000_000, maxOutputBytes: 4 * 1024 * 1024 },
        packages: [{ name: 'base64', wasmBytes: base64Wasm, limits: { maxFuel: 20_000_000 } }],
      }),
      (err: unknown) => (err as { code?: string }).code === 'VERIFIABLE_ENV_INVALID_LIMIT',
    )

    // 6b. allowSp1HostImports gates zk.wasm via admitWasmProgram
    await assert.rejects(
      () => createVerifiableEnv(cas, {
        name: 'zk-no-sp1',
        mountPolicy: { allowSp1HostImports: false },
        packages: [{ name: 'zk', wasmBytes: zkWasm }],
      }),
      (err: unknown) => (err as { code?: string }).code === 'VERIFIABLE_ENV_UNPROVABLE_IMPORT',
    )
    const sp1Env = await createVerifiableEnv(cas, {
      name: 'zk-with-sp1',
      mountPolicy: { allowSp1HostImports: true },
      packages: [{ name: 'zk', wasmBytes: zkWasm }],
    })
    assert.equal((await verifyVerifiableEnv(cas, sp1Env.envRoot)).ok, true)

    // 6c. Package buildAttestations must bind to pkg.moduleRef/loweredRef AND pkg.drvRef
    const builderKp = await generateSigningKeyPair()
    const builderPubHex = toHex(builderKp.publicKey)
    const drvRef = casRef('33'.repeat(32))
    const wrongRef = casRef('44'.repeat(32))
    const b64Ref = casRef((await putBlobDag(cas, base64Wasm)).hash)
    const unboundClaim = await signClaim(
      { kind: 'build', drvRef, outputRef: wrongRef, runtime: 'wasi-proc-v3' },
      builderPubHex,
      builderKp.privateKey,
    )
    await assert.rejects(
      () => createVerifiableEnv(cas, {
        name: 'unbound-claim-env',
        packages: [{ name: 'base64', wasmBytes: base64Wasm, drvRef, buildAttestations: [unboundClaim] }],
      }),
      (err: unknown) => (err as { code?: string }).code === 'VERIFIABLE_ENV_BUILD_CLAIM_MISMATCH',
    )
    const boundClaim = await signClaim(
      { kind: 'build', drvRef, outputRef: b64Ref, runtime: 'wasi-proc-v3' },
      builderPubHex,
      builderKp.privateKey,
    )
    const boundEnv = await createVerifiableEnv(cas, {
      name: 'bound-claim-env',
      packages: [{ name: 'base64', wasmBytes: base64Wasm, drvRef, buildAttestations: [boundClaim] }],
    })
    assert.equal((await verifyVerifiableEnv(cas, boundEnv.envRoot)).ok, true)

    // 6d. Provenance: unsigned build-quorum, unverified TEE, unknown property-check verdict all fail closed & cap achievedTier to 'unverified'
    const artRef = casRef((await putBlobDag(cas, new TextEncoder().encode('art'))).hash)
    const quoteRef = casRef((await putBlobDag(cas, new TextEncoder().encode('quote'))).hash)

    const unsignedQuorumProv = await putArtifactProvenance(cas, {
      name: 'unsigned-quorum',
      artifactRef: artRef,
      envRoot: env.envRoot,
      inputs: [],
      evidence: [{ kind: 'build-quorum', drvRef, runtime: 'wasi-proc-v3', builders: [builderPubHex], quorum: 1 }],
    })
    const unsignedQuorumRes = await verifyArtifactProvenance(cas, unsignedQuorumProv.provenanceRef, {
      trustedBuilders: [builderPubHex],
    })
    assert.equal(unsignedQuorumRes.ok, false)
    assert.equal(unsignedQuorumRes.code, 'PROVENANCE_EVIDENCE_UNVERIFIED')
    assert.equal(unsignedQuorumRes.achievedTier, 'unverified')

    const teeProv = await putArtifactProvenance(cas, {
      name: 'tee-node',
      artifactRef: artRef,
      envRoot: env.envRoot,
      inputs: [],
      evidence: [{ kind: 'tee-attestation', provider: 'intel-tdx', measurement: 'aa'.repeat(32), quoteRef }],
    })
    const unverifiedTee = await verifyArtifactProvenance(cas, teeProv.provenanceRef, {
      trustedTeeMeasurements: ['aa'.repeat(32)],
    })
    assert.equal(unverifiedTee.ok, false)
    assert.equal(unverifiedTee.code, 'PROVENANCE_EVIDENCE_UNVERIFIED')
    assert.equal(unverifiedTee.achievedTier, 'unverified')

    const verifiedTee = await verifyArtifactProvenance(cas, teeProv.provenanceRef, {
      trustedTeeMeasurements: ['aa'.repeat(32)],
      verifyTeeEvidence: (ev, ctx) => ev.quoteRef === quoteRef && ctx.artifactRef === artRef && ctx.envRoot === env.envRoot,
    })
    assert.equal(verifiedTee.ok, true)
    assert.equal(verifiedTee.achievedTier, 'tee-attested')

    const badPropProv = await putArtifactProvenance(cas, {
      name: 'bad-prop',
      artifactRef: artRef,
      envRoot: env.envRoot,
      inputs: [],
      evidence: [{ kind: 'property-check', drvRef, outputRef: artRef, verdict: 'bogus' as unknown as 'proved' }],
    })
    const badPropRes = await verifyArtifactProvenance(cas, badPropProv.provenanceRef)
    assert.equal(badPropRes.ok, false)
    assert.equal(badPropRes.code, 'PROVENANCE_EVIDENCE_INVALID')
    assert.equal(badPropRes.achievedTier, 'unverified')

    // 6e. verifyUpgradeCertificate: fails closed without trustedEnvSigners, handles undefined propertyCheck/release, domain-prefixed digest
    const signerKp = await generateSigningKeyPair()
    const signerPubHex = toHex(signerKp.publicKey)
    const vkHash = '0x' + '66'.repeat(32)
    const vkAtt = await signVerifiableEnvAttestation(
      { envRoot: env.envRoot, kind: 'vk', sp1VkHash: vkHash },
      signerPubHex,
      signerKp.privateKey,
    )
    const cert = await buildVerifiableUpgradeCertificate({
      packageRef: artRef,
      envRoot: env.envRoot,
      envAttestations: [vkAtt],
    })
    assert.equal(
      await upgradeCertificateDigest(cert),
      await sha256Hex(UPGRADE_CERTIFICATE_DOMAIN + canonicalJson(cert)),
    )

    const noTrustedSigners = await verifyUpgradeCertificate(cert, {
      expectedEnvRoot: env.envRoot,
      expectedSp1VkHash: vkHash,
    })
    assert.equal(noTrustedSigners.ok, false)
    assert.ok(noTrustedSigners.reasons.includes('trusted-env-signers-required'))

    const undefinedFieldsCert = {
      format: UPGRADE_CERTIFICATE_FORMAT,
      packageRef: artRef,
      envRoot: env.envRoot,
      sourceRef: null,
      release: undefined,
      propertyCheck: undefined,
      envAttestations: [],
    } as unknown as typeof cert
    const resUndefinedFields = await verifyUpgradeCertificate(undefinedFieldsCert, { expectedEnvRoot: env.envRoot })
    assert.equal(resUndefinedFields.ok, true)

    // 6f. verifyVerifiableEnvAttestation handles non-string fields without throwing TypeError
    const malformedAtt = await verifyVerifiableEnvAttestation(
      {
        payload: { format: ENV_ATTESTATION_FORMAT, kind: 'build', envRoot: env.envRoot, drvRef: 12345 },
        signer: 999,
        signature: null,
      } as unknown as typeof vkAtt,
      { expectedSp1VkHash: vkHash },
    )
    assert.equal(malformedAtt.ok, false)
    assert.equal(malformedAtt.reason, 'invalid-drv-ref')
  })
})

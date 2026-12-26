// SPDX-License-Identifier: MIT
// Tests for Verified UI Build & On-Log Publication (`packages/wasm-os/src/verifiable-ui.ts`)
// and verified preview trees (`packages/wasm-os/src/preview.ts`).

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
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
import {
  ContentAddressedStore,
  MemoryBytesStore,
  casRef,
  putBlobDag,
  putTreeDag,
} from '@chronolog/peer-session/kernel'
import { generateSigningKeyPair } from '@chronolog/peer-session/signing'
import { bytesToBase64 } from '../packages/wasm-os/src/base64.ts'
import { principalOf } from '../packages/wasm-os/src/principal.ts'
import {
  readPreviewTree,
  readVerifiedPreviewTree,
  type PreviewApp,
  type PreviewIntent,
} from '../packages/wasm-os/src/preview.ts'
import {
  extractSeatsListWitness,
  loadZkSeat,
  proveAnonymousExecutionRight,
  proveLedgerTransition,
  seatsMerkleSummary,
} from '../packages/wasm-os/src/verifiable-circuits.ts'
import { createVerifiableEnv } from '../packages/wasm-os/src/verifiable-env.ts'
import {
  computeTeeKeyId,
  exportTeePublicKeySpki,
  signTeeAttestation,
  type TeeTrustPolicy,
} from '../packages/wasm-os/src/verifiable-tee.ts'
import {
  VERIFIED_UI_BUILD_FORMAT,
  VERIFIED_UI_CSP_DEFAULT,
  attachVerifiedUiEvidence,
  auditUiBundleFiles,
  createVerifiedUiBuild,
  verifyUiPublication,
  type VerifiedUiBuildManifest,
} from '../packages/wasm-os/src/verifiable-ui.ts'

const root = resolve(import.meta.dirname, '..')
const base64Wasm = new Uint8Array(readFileSync(resolve(root, 'tests/fixtures/zk/base64.wasm')))
const encoder = new TextEncoder()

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

function expectedSri(content: string | Uint8Array): { sha256: string, sri: string, bytes: number } {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
  const digest = createHash('sha256').update(buf).digest()
  return {
    bytes: buf.byteLength,
    sha256: digest.toString('hex'),
    sri: `sha256-${digest.toString('base64')}`,
  }
}

const VALID_BUNDLE = {
  'index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Chronolog Ledger UI</title>
    <link rel="stylesheet" href="./style.css" />
  </head>
  <body>
    <main id="app">Ready</main>
    <script type="module" src="./app.js"></script>
  </body>
</html>
`,
  'app.js': `export function render() {
  const el = document.getElementById('app');
  if (el) el.textContent = 'Verified Chronolog UI';
}
render();
`,
  'style.css': `body { font-family: system-ui, sans-serif; margin: 0; padding: 1rem; }\n`,
} as const

/** Build a lightweight in-memory `PreviewApp` backed by a VFS map for preview tests. */
function makeMockPreviewApp(
  driveFiles: Record<string, Uint8Array | string>,
  cas: ContentAddressedStore,
  options: { readonly isPublic?: boolean } = {},
): PreviewApp {
  const isPublic = options.isPublic ?? true
  const rawFiles = new Map<string, Uint8Array>()
  for (const [path, data] of Object.entries(driveFiles)) {
    rawFiles.set(path, typeof data === 'string' ? encoder.encode(data) : data)
  }

  const query = async (topic: string, input?: unknown): Promise<unknown> => {
    if (topic === 'os/dev') {
      const req = input as { query?: string } | undefined
      if (req?.query === 'environment') return { drive: 'drive/dev' }
      return null
    }
    if (topic === 'drive/dev') {
      const req = input as {
        query?: string
        arguments?: { path?: string, offset?: number, length?: number, encoding?: string }
      }
      const path = req?.arguments?.path ?? ''
      const bytes = rawFiles.get(path)
      if (!bytes) return null
      if (req.query === 'stat') {
        return { kind: 'file', path, ino: 1, mode: 0o644, version: 1, size: bytes.byteLength, pageRoot: 'cas:sha256-' + '00'.repeat(32) }
      }
      if (req.query === 'readRange') {
        const offset = req.arguments?.offset ?? 0
        const length = Math.min(req.arguments?.length ?? bytes.byteLength, bytes.byteLength - offset)
        const slice = bytes.subarray(offset, offset + length)
        const base = {
          size: bytes.byteLength,
          offset,
          length: slice.byteLength,
          version: 1,
          pageRoot: 'cas:sha256-' + '00'.repeat(32),
        }
        return req.arguments?.encoding === 'utf8' || req.arguments?.encoding === 'text'
          ? { ...base, text: new TextDecoder().decode(slice) }
          : { ...base, base64: bytesToBase64(slice) }
      }
    }
    return null
  }

  return {
    cas,
    query,
    async submit() {
      throw new Error('not implemented in preview test mock')
    },
    session: {
      domains: [{ domain: 'pub', privacy: { content: isPublic ? 'public' : 'private' } } as never],
      domainOfTopic: () => 'pub',
    },
  }
}

describe('Verified UI Build & On-Log Publication System', () => {
  it('1. builds and verifies a valid UI bundle with 2-of-2 ML-DSA-65 quorum, verifiable-env, passed-bounded reducer verdict, ledger anchor, and exact SRI hashes', async () => {
    const cas = makeCas()
    const [builderA, builderB] = await Promise.all([makeMlDsaSigner(), makeMlDsaSigner()])

    const sourceTree = await putTreeDag(cas, {
      'src/index.html': VALID_BUNDLE['index.html'],
      'src/app.ts': VALID_BUNDLE['app.js'],
      'src/style.css': VALID_BUNDLE['style.css'],
    })
    const env = await createVerifiableEnv(cas, {
      name: 'tendril-ui-builder-v1',
      baseHost: 'wasi-p2-v1',
      compiler: 'tendril-build-1.0',
      packages: [{ name: 'base64', version: '1.0.0', wasmBytes: base64Wasm }],
    })
    const reducerBlob = await putBlobDag(cas, encoder.encode('export default { reduce(s) { return { ok: true, state: s } } }'))
    const reducerRef = casRef(reducerBlob.hash)
    const verdictBlob = await putBlobDag(
      cas,
      encoder.encode(JSON.stringify({ format: 'chronolog-verify-result/v1', verdict: 'passed-bounded', statesExplored: 1024 })),
    )
    const propertyVerdictRef = casRef(verdictBlob.hash)

    const ledgerWitness = await proveLedgerTransition({
      preBalances: {
        treasury: { USD: '100000' },
        escrow: { USD: '25000' },
        reserve: { USD: '50000' },
      },
      postings: [
        { account: 'treasury', asset: 'USD', delta: '-1500' },
        { account: 'escrow', asset: 'USD', delta: '1500' },
      ],
    })

    const built = await createVerifiedUiBuild(cas, {
      appName: 'chronolog-ledger-ui',
      version: '1.2.0',
      branch: 'release-1',
      sourceRoot: sourceTree.ref,
      envRoot: env.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build', '--out', 'dist', '--strict-csp'],
      files: VALID_BUNDLE,
      reducerRef,
      propertyVerdictRef,
      propertyVerdict: 'passed-bounded',
      ledgerAnchor: {
        ledgerTopic: 'ledger/main',
        stateRoot: ledgerWitness.postStateRoot,
        transitionWitness: ledgerWitness,
      },
      signers: [builderA, builderB],
    })

    assert.equal(built.manifest.format, VERIFIED_UI_BUILD_FORMAT)
    assert.equal(built.manifest.csp, VERIFIED_UI_CSP_DEFAULT)
    assert.match(built.manifestRef, /^cas:sha256-[0-9a-f]{64}$/u)
    assert.match(built.uiBuildDigest, /^[0-9a-f]{64}$/u)

    // Verify exact per-file bytes, SHA-256, and SRI hashes match Node crypto.
    for (const [path, content] of Object.entries(VALID_BUNDLE)) {
      const want = expectedSri(content)
      assert.deepEqual(built.manifest.files[path], want)
      assert.equal(built.sriMap[path], want.sri)
    }

    const verified = await verifyUiPublication(cas, built.manifestRef, {
      minAssurance: 'build-quorum',
      verifyEnv: true,
      allowedEnvRoots: [env.envRoot],
      trustedBuilders: [builderA.principalId, builderB.principalId],
      builderQuorum: 2,
      expectLedgerStateRoot: ledgerWitness.postStateRoot,
      expectLedgerPreStateRoot: ledgerWitness.preStateRoot,
    })

    assert.equal(verified.ok, true, verified.reason ?? undefined)
    assert.equal(verified.code, null)
    assert.equal(verified.assurance, 'build-quorum')
    assert.equal(verified.uiBuildDigest, built.uiBuildDigest)
    assert.equal(verified.uiTreeRoot, built.uiTreeRoot)
    assert.deepEqual(verified.verifiedBuilders, [builderA.principalId, builderB.principalId])
    assert.deepEqual(verified.sriMap, built.sriMap)
    assert.equal(verified.checks.manifestIntegrity, true)
    assert.equal(verified.checks.treeAndSri, true)
    assert.equal(verified.checks.cspAudit, true)
    assert.equal(verified.checks.env, true)
    assert.equal(verified.checks.propertyVerdict, true)
    assert.equal(verified.checks.ledgerAnchor, true)
    assert.equal(verified.checks.quorum, true)
  })

  it('2. strict CSP enforcement rejects external unpinned scripts, javascript: URIs, inline <script>, <base href=...>, and unsafe paths by default', async () => {
    const cas = makeCas()
    const dummyRef = casRef('a'.repeat(64))

    // 2a. External unpinned <script src="https://evil.example/x.js">
    const extAudit = await auditUiBundleFiles({
      'index.html': '<!doctype html><html><body><script src="https://evil.example/x.js"></script></body></html>',
    })
    assert.equal(extAudit.ok, false)
    assert.ok(extAudit.violations.some(v => v.code === 'UI_EXTERNAL_SCRIPT_UNPINNED'))
    assert.ok(extAudit.violations.some(v => v.code === 'UI_EXTERNAL_SCRIPT_DISALLOWED'))

    // Even with valid sha256 SRI, external script is rejected when allowExternalScripts is empty (default)
    const pinnedSris = expectedSri('console.log(1)').sri
    const extPinnedDefault = await auditUiBundleFiles({
      'index.html': `<!doctype html><html><body><script src="https://cdn.example/lib.js" integrity="${pinnedSris}"></script></body></html>`,
    })
    assert.equal(extPinnedDefault.ok, false)
    assert.ok(extPinnedDefault.violations.some(v => v.code === 'UI_EXTERNAL_SCRIPT_DISALLOWED'))

    // Explicitly allowing the origin AND pinning sha256 SRI succeeds
    const extPinnedAllowed = await auditUiBundleFiles(
      {
        'index.html': `<!doctype html><html><body><script src="https://cdn.example/lib.js" integrity="${pinnedSris}"></script></body></html>`,
      },
      { allowExternalScripts: ['https://cdn.example'] },
    )
    assert.equal(extPinnedAllowed.ok, true)

    // 2b. javascript: URI handler (including obfuscated entities/whitespace)
    const jsUriAudit = await auditUiBundleFiles({
      'index.html': '<!doctype html><html><body><a href="javascript:alert(1)">Click</a><form action="&#106;avascript:pwn()"></form></body></html>',
    })
    assert.equal(jsUriAudit.ok, false)
    assert.equal(jsUriAudit.violations.filter(v => v.code === 'UI_JAVASCRIPT_URI_DISALLOWED').length, 2)

    // 2c. Inline <script> block
    const inlineAudit = await auditUiBundleFiles({
      'index.html': '<!doctype html><html><body><script>window.x = 1</script></body></html>',
    })
    assert.equal(inlineAudit.ok, false)
    assert.ok(inlineAudit.violations.some(v => v.code === 'UI_INLINE_SCRIPT_DISALLOWED'))

    // Explicit allowInlineScripts: true permits inline <script>
    const inlineAllowed = await auditUiBundleFiles(
      { 'index.html': '<!doctype html><html><body><script>window.x = 1</script></body></html>' },
      { allowInlineScripts: true },
    )
    assert.equal(inlineAllowed.ok, true)

    // 2d. <base href=...> hijacking tag
    const baseAudit = await auditUiBundleFiles({
      'index.html': '<!doctype html><html><head><base href="https://evil.example/"></head><body></body></html>',
    })
    assert.equal(baseAudit.ok, false)
    assert.ok(baseAudit.violations.some(v => v.code === 'UI_BASE_TAG_DISALLOWED'))

    // 2e. Path safety & mandatory index.html
    const unsafePathAudit = await auditUiBundleFiles({
      '../escape.js': 'evil()',
      '.hidden': 'secret',
    })
    assert.equal(unsafePathAudit.ok, false)
    assert.ok(unsafePathAudit.violations.some(v => v.code === 'UI_MISSING_INDEX_HTML'))
    assert.ok(unsafePathAudit.violations.some(v => v.code === 'UI_PATH_UNSAFE' && v.file === '../escape.js'))
    assert.ok(unsafePathAudit.violations.some(v => v.code === 'UI_PATH_UNSAFE' && v.file === '.hidden'))

    // 2f. createVerifiedUiBuild throws UI_BUILD_CSP_VIOLATION on CSP violation by default
    await assert.rejects(
      () => createVerifiedUiBuild(cas, {
        appName: 'bad-ui',
        version: '0.1.0',
        branch: 'preview',
        sourceRoot: dummyRef,
        envRoot: dummyRef,
        builderPackage: 'tendril-build',
        buildCommand: ['tendril-build'],
        files: {
          'index.html': '<!doctype html><html><head><base href="https://evil.example/"></head><body><script src="https://evil.example/x.js"></script></body></html>',
        },
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.equal((err as { code?: string }).code, 'UI_BUILD_CSP_VIOLATION')
        return true
      },
    )
  })

  it('3. tampering with a single byte of app.js in CAS or changing uiTreeRoot or sourceRoot fails verifyUiPublication', async () => {
    const store = new MemoryBytesStore()
    const cas = new ContentAddressedStore({ store })
    const builder = await makeMlDsaSigner()
    const sourceTree = await putTreeDag(cas, { 'src/index.html': VALID_BUNDLE['index.html'] })
    const env = await createVerifiableEnv(cas, {
      name: 'ui-builder',
      packages: [{ name: 'base64', wasmBytes: base64Wasm }],
    })

    const built = await createVerifiedUiBuild(cas, {
      appName: 'tamper-test',
      version: '1.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: env.envRoot,
      builderPackage: 'wcc',
      buildCommand: ['wcc', 'build'],
      files: VALID_BUNDLE,
      signers: [builder],
    })

    const basePolicy = {
      trustedBuilders: [builder.principalId],
      builderQuorum: 1,
    }
    const clean = await verifyUiPublication(cas, built.manifestRef, basePolicy)
    assert.equal(clean.ok, true)

    // 3a. Changing sourceRoot on manifest breaks uiBuildDigest & quorum signature
    const otherSource = await putTreeDag(cas, { 'src/index.html': '<html><body>other</body></html>' })
    const badSourceManifest: VerifiedUiBuildManifest = {
      ...built.manifest,
      sourceRoot: otherSource.ref,
    }
    const badSourceRes = await verifyUiPublication(cas, badSourceManifest, basePolicy)
    assert.equal(badSourceRes.ok, false)
    assert.equal(badSourceRes.code, 'UI_BUILD_DIGEST_MISMATCH')

    // Even if attacker strips uiBuildDigest, quorumCert statement check still catches sourceRoot change!
    const { uiBuildDigest: _omitDigest, ...manifestWithoutDigest } = badSourceManifest
    const badSourceQuorum = await verifyUiPublication(cas, manifestWithoutDigest, basePolicy)
    assert.equal(badSourceQuorum.ok, false)
    assert.equal(badSourceQuorum.code, 'UI_QUORUM_INVALID')

    // 3b. Swapping uiTreeRoot to a tree with 1 byte flipped in app.js fails digest/SRI verification
    const mutatedAppJs = VALID_BUNDLE['app.js'].replace('Verified', 'verifieD')
    const mutatedTree = await putTreeDag(cas, {
      ...VALID_BUNDLE,
      'app.js': mutatedAppJs,
    })
    const swappedTreeManifest: VerifiedUiBuildManifest = {
      ...manifestWithoutDigest,
      sourceRoot: built.manifest.sourceRoot,
      uiTreeRoot: mutatedTree.ref,
    }
    const swappedTreeRes = await verifyUiPublication(cas, swappedTreeManifest, basePolicy)
    assert.equal(swappedTreeRes.ok, false)
    assert.equal(swappedTreeRes.code, 'UI_FILE_DIGEST_MISMATCH')

    // 3c. Directly corrupting a single byte of app.js's blob in underlying CAS storage fails verifyUiPublication on cold read
    const appBlob = await putBlobDag(cas, encoder.encode(VALID_BUNDLE['app.js']))
    const rawKey = `cas/pub/${appBlob.hash}`
    const storedRaw = await store.get(rawKey)
    assert.ok(storedRaw, 'expected raw CAS bytes for app.js')
    const corrupted = new Uint8Array(storedRaw)
    corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1]! ^ 0x01)
    await store.put(rawKey, corrupted)

    const coldCas = new ContentAddressedStore({ store })
    const casCorruptRes = await verifyUiPublication(coldCas, built.manifestRef, basePolicy)
    assert.equal(casCorruptRes.ok, false)
    assert.equal(casCorruptRes.code, 'UI_FILE_TAMPERED')
  })

  it('4. rejects missing/refuted reducer verdict, insufficient ML-DSA-65 quorum, untrusted envRoot, tampered ledger witness, and unverified bundles', async () => {
    const cas = makeCas()
    const [builderA, builderB, outsider] = await Promise.all([
      makeMlDsaSigner(),
      makeMlDsaSigner(),
      makeMlDsaSigner(),
    ])
    const sourceTree = await putTreeDag(cas, { 'src/app.js': VALID_BUNDLE['app.js'] })
    const envTrusted = await createVerifiableEnv(cas, {
      name: 'trusted-env',
      packages: [{ name: 'base64', wasmBytes: base64Wasm }],
    })
    const envUntrusted = await createVerifiableEnv(cas, {
      name: 'untrusted-env',
      packages: [{ name: 'base64', wasmBytes: base64Wasm }],
    })
    const reducerRef = casRef((await putBlobDag(cas, encoder.encode('export default {}'))).hash)

    // 4a. Missing propertyVerdict when reducerRef is set
    const missingVerdict = await createVerifiedUiBuild(cas, {
      appName: 'app',
      version: '1.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: envTrusted.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build'],
      files: VALID_BUNDLE,
      reducerRef,
      signers: [builderA, builderB],
    })
    const resMissingVerdict = await verifyUiPublication(cas, missingVerdict.manifestRef, {
      trustedBuilders: [builderA.principalId, builderB.principalId],
      builderQuorum: 2,
    })
    assert.equal(resMissingVerdict.ok, false)
    assert.equal(resMissingVerdict.code, 'UI_PROPERTY_VERDICT_REQUIRED')

    // 4b. Refuted propertyVerdict is rejected
    const refutedBuild = await createVerifiedUiBuild(cas, {
      appName: 'app',
      version: '1.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: envTrusted.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build'],
      files: VALID_BUNDLE,
      reducerRef,
      propertyVerdict: 'refuted',
      signers: [builderA, builderB],
    })
    const resRefuted = await verifyUiPublication(cas, refutedBuild.manifestRef, {
      trustedBuilders: [builderA.principalId, builderB.principalId],
      builderQuorum: 2,
    })
    assert.equal(resRefuted.ok, false)
    assert.equal(resRefuted.code, 'UI_PROPERTY_VERDICT_REFUTED')

    // 4c. Insufficient ML-DSA-65 builder quorum (1 trusted + 1 untrusted outsider vs quorum 2)
    const oneTrustedBuild = await createVerifiedUiBuild(cas, {
      appName: 'app',
      version: '1.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: envTrusted.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build'],
      files: VALID_BUNDLE,
      signers: [builderA, outsider],
    })
    const resLowQuorum = await verifyUiPublication(cas, oneTrustedBuild.manifestRef, {
      trustedBuilders: [builderA.principalId, builderB.principalId],
      builderQuorum: 2,
    })
    assert.equal(resLowQuorum.ok, false)
    assert.equal(resLowQuorum.code, 'UI_QUORUM_INVALID')

    // 4d. Unverified build (no evidence) fails default mandatory minAssurance: 'build-quorum'
    const noEvidenceBuild = await createVerifiedUiBuild(cas, {
      appName: 'app',
      version: '1.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: envTrusted.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build'],
      files: VALID_BUNDLE,
    })
    const resNoEvidence = await verifyUiPublication(cas, noEvidenceBuild.manifestRef)
    assert.equal(resNoEvidence.ok, false)
    assert.equal(resNoEvidence.code, 'UI_ASSURANCE_INSUFFICIENT')
    assert.equal(resNoEvidence.assurance, 'unverified')

    // 4e. Untrusted envRoot is rejected
    const untrustedEnvBuild = await createVerifiedUiBuild(cas, {
      appName: 'app',
      version: '1.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: envUntrusted.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build'],
      files: VALID_BUNDLE,
      signers: [builderA, builderB],
    })
    const resBadEnv = await verifyUiPublication(cas, untrustedEnvBuild.manifestRef, {
      allowedEnvRoots: [envTrusted.envRoot],
      trustedBuilders: [builderA.principalId, builderB.principalId],
      builderQuorum: 2,
    })
    assert.equal(resBadEnv.ok, false)
    assert.equal(resBadEnv.code, 'UI_ENV_NOT_ALLOWED')

    // 4f. Unbalanced / tampered ledgerAnchor.transitionWitness is rejected
    const validWitness = await proveLedgerTransition({
      preBalances: {
        alice: { USD: '500' },
        bob: { USD: '100' },
      },
      postings: [
        { account: 'alice', asset: 'USD', delta: '-100' },
        { account: 'bob', asset: 'USD', delta: '100' },
      ],
    })
    const unbalancedWitness = {
      ...validWitness,
      postings: [
        { account: 'alice', asset: 'USD', delta: '-100' },
        { account: 'bob', asset: 'USD', delta: '200' },
      ],
    }
    const badLedgerBuild = await createVerifiedUiBuild(cas, {
      appName: 'app',
      version: '1.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: envTrusted.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build'],
      files: VALID_BUNDLE,
      ledgerAnchor: {
        ledgerTopic: 'ledger/main',
        stateRoot: validWitness.postStateRoot,
        transitionWitness: unbalancedWitness,
      },
      signers: [builderA, builderB],
    })
    const resBadLedger = await verifyUiPublication(cas, badLedgerBuild.manifestRef, {
      trustedBuilders: [builderA.principalId, builderB.principalId],
      builderQuorum: 2,
    })
    assert.equal(resBadLedger.ok, false)
    assert.equal(resBadLedger.code, 'UI_LEDGER_TRANSITION_INVALID')
  })

  it('5. TEE-attested UI build + real Plonky3 zk-seat governance approval passes end-to-end and fails if tampered', async () => {
    await preloadStateTree()
    const zkRuntime = await loadZkSeat()
    const cas = makeCas()

    const sourceTree = await putTreeDag(cas, { 'src/index.html': VALID_BUNDLE['index.html'] })
    const env = await createVerifiableEnv(cas, {
      name: 'tee-ui-builder',
      packages: [{ name: 'base64', wasmBytes: base64Wasm }],
    })

    // Step 1: Build core verified UI bundle
    const initial = await createVerifiedUiBuild(cas, {
      appName: 'gov-ui',
      version: '2.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: env.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build', '--tee'],
      files: VALID_BUNDLE,
    })

    // Step 2: Produce a real Intel TDX ECDSA P-256 TEE build attestation bound to (envRoot, uiBuildDigest, uiTreeRoot)
    const nowMs = 1_798_320_000_000
    const tdxKeyPair = (await globalThis.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair
    const tdxSpki = await exportTeePublicKeySpki(tdxKeyPair.publicKey)
    const tdxKeyId = await computeTeeKeyId(tdxSpki)
    const tdxMeasurement = '77'.repeat(48)

    const teeQuote = await signTeeAttestation(
      {
        platform: 'intel-tdx',
        measurement: tdxMeasurement,
        runtimeMeasurements: { RTMR0: '88'.repeat(48) },
        tcbStatus: 'UpToDate',
        debugDisabled: true,
        issuedAtMs: nowMs - 5_000,
        expiresAtMs: nowMs + 60_000,
        binding: {
          envRoot: env.envRoot,
          drvHash: initial.uiBuildDigest,
          inputDigest: sourceTree.ref,
          readsRoot: sourceTree.ref,
          outputRoot: initial.uiTreeRoot,
          nonce: 'tee-ui-nonce-01',
        },
      },
      {
        algorithm: 'ecdsa-p256-sha256',
        privateKey: tdxKeyPair.privateKey,
        publicKey: tdxKeyPair.publicKey,
      },
    )

    const teePolicy: TeeTrustPolicy = {
      allowedPlatforms: ['intel-tdx'],
      allowedMeasurements: [tdxMeasurement],
      requiredRuntimeMeasurements: { RTMR0: '88'.repeat(48) },
      trustedKeyIds: [tdxKeyId],
      nowMs,
    }

    // Step 3: Produce a real Plonky3 BLAKE3 STARK zk-seat governance approval bound to initial.uiBuildDigest
    const registers = new AuthorityRegisters()
    registers.cohorts.set('account', { number: 0 })
    registers.cohorts.set('ui:publisher', { number: 2 })

    const changingSecret0 = new Uint8Array(32).fill(0x21)
    const lastingSecret0 = new Uint8Array(32).fill(0x22)
    const who0 = memberCommitment(memberChanging(changingSecret0), memberLasting(lastingSecret0))

    const changingSecret1 = new Uint8Array(32).fill(0x41)
    const lastingSecret1 = new Uint8Array(32).fill(0x42)
    const who1 = memberCommitment(memberChanging(changingSecret1), memberLasting(lastingSecret1))

    const dev0 = deviceSubjectOf('11'.repeat(32)) as PrincipalId
    const dev1 = deviceSubjectOf('22'.repeat(32)) as PrincipalId
    registers.devices.add(dev0)
    registers.devices.add(dev1)

    registers.seats.set(dev0, {
      seat: 0,
      fact: new Uint8Array(32).fill(0x01),
      who: who0,
      changing: memberChanging(changingSecret0),
      lasting: memberLasting(lastingSecret0),
      cohorts: [[0, NO_END], [2, NO_END]],
      since: 100,
      secretSince: 100,
    })
    registers.seats.set(dev1, {
      seat: 1,
      fact: new Uint8Array(32).fill(0x02),
      who: who1,
      changing: memberChanging(changingSecret1),
      lasting: memberLasting(lastingSecret1),
      cohorts: [[0, NO_END], [2, NO_END]],
      since: 110,
      secretSince: 110,
    })

    const roots = new AuthorityRoots()
    try {
      const authorityTree = roots.treeOf(registers)
      const summary = seatsMerkleSummary(authorityTree.tree)
      const listWitness = extractSeatsListWitness(authorityTree.tree.prove(['seats', 0]), 0)

      const cohortsMask = 1n << 2n
      const validAtMinute = 500
      const purposeBase = {
        action: 'allowance' as const,
        rollLogId: 'log-chronolog-ui-gov',
        place: '$publications',
        facetSlot: 0,
        devicePublicKeyHash: 'aa'.repeat(32),
        capsHash: 'bb'.repeat(32),
        seasonEndMs: 1_900_000_000_000,
      }

      const zkSeatApproval = await proveAnonymousExecutionRight({
        mode: 'changing',
        seat: 0,
        unnamed: {
          who: who0,
          cohorts: (1n << 0n) | (1n << 2n),
          ending: 0n,
          end: 0,
          secretSince: 100,
          memberSince: 100,
        },
        listWitness,
        changingSecret: changingSecret0,
        lastingSecret: lastingSecret0,
        cohortsMask,
        validAtMinute,
        purpose: {
          ...purposeBase,
          challengeNonce: initial.uiBuildDigest,
        },
        runtime: zkRuntime,
      })

      const attested = await attachVerifiedUiEvidence(cas, initial.manifest, {
        teeAttestation: teeQuote,
        zkSeatApproval,
      })

      const zkSeatPolicy = {
        seatsRoot: summary.root,
        depth: summary.depth,
        mode: 'changing' as const,
        cohortsMask,
        validAtMinute,
        purpose: purposeBase,
        runtime: zkRuntime,
      }

      const okRes = await verifyUiPublication(cas, attested.manifestRef, {
        minAssurance: 'tee-attested',
        verifyEnv: true,
        teePolicy,
        zkSeatPolicy,
      })
      assert.equal(okRes.ok, true, okRes.reason ?? undefined)
      assert.equal(okRes.assurance, 'tee-attested')
      assert.equal(okRes.checks.tee, true)
      assert.equal(okRes.checks.zkSeatApproval, true)
      assert.equal(okRes.checks.env, true)

      // Tampering with TEE quote signature fails
      const tamperedTee = await attachVerifiedUiEvidence(cas, attested.manifest, {
        teeAttestation: {
          ...teeQuote,
          signature: teeQuote.signature.slice(0, -4) + 'AAAA',
        },
      })
      const badTeeRes = await verifyUiPublication(cas, tamperedTee.manifestRef, {
        minAssurance: 'tee-attested',
        teePolicy,
        zkSeatPolicy,
      })
      assert.equal(badTeeRes.ok, false)
      assert.equal(badTeeRes.code, 'UI_TEE_ATTESTATION_INVALID')

      // Tampering with zk-seat STARK proof bytes fails
      const flippedHex = (zkSeatApproval.proofHex.startsWith('0') ? '1' : '0') + zkSeatApproval.proofHex.slice(1)
      const tamperedSeat = await attachVerifiedUiEvidence(cas, attested.manifest, {
        zkSeatApproval: {
          ...zkSeatApproval,
          proofHex: flippedHex,
        },
      })
      const badSeatRes = await verifyUiPublication(cas, tamperedSeat.manifestRef, {
        minAssurance: 'tee-attested',
        teePolicy,
        zkSeatPolicy,
      })
      assert.equal(badSeatRes.ok, false)
      assert.equal(badSeatRes.code, 'UI_ZK_SEAT_APPROVAL_INVALID')

      // Missing zk-seat approval when policy requires zkSeatPolicy fails
      const missingSeat = await attachVerifiedUiEvidence(cas, attested.manifest, {
        zkSeatApproval: null,
      })
      const missingSeatRes = await verifyUiPublication(cas, missingSeat.manifestRef, {
        minAssurance: 'tee-attested',
        teePolicy,
        zkSeatPolicy,
      })
      assert.equal(missingSeatRes.ok, false)
      assert.equal(missingSeatRes.code, 'UI_ZK_SEAT_APPROVAL_MISSING')
    } finally {
      roots.close()
    }
  })

  it('6. preview.ts preserves legacy readPreviewTree compatibility and enforces SRI/CSP + verified manifest in readVerifiedPreviewTree', async () => {
    const cas = makeCas()
    const builder = await makeMlDsaSigner()
    const sourceTree = await putTreeDag(cas, { 'src/index.html': VALID_BUNDLE['index.html'] })
    const env = await createVerifiableEnv(cas, {
      name: 'preview-env',
      packages: [{ name: 'base64', wasmBytes: base64Wasm }],
    })

    // 6a. Legacy preview with inline <script type="importmap"> passes default readPreviewTree (strictCsp: false)
    //     but is rejected when strictCsp: true is enabled or via readVerifiedPreviewTree.
    const legacyHtml = '<!doctype html><html><head><script type="importmap">{"imports":{}}</script></head><body>ok</body></html>'
    const legacySha = expectedSri(legacyHtml)
    const legacyIntent: PreviewIntent = {
      format: 'chronolog-preview/v1',
      branch: 'review-1',
      topic: '$publications',
      outDir: '/.chronolog/preview-output/review-1',
      files: { 'index.html': { bytes: legacySha.bytes, sha256: legacySha.sha256 } },
    }
    const legacyApp = makeMockPreviewApp(
      {
        '/.chronolog/previews/review-1.json': JSON.stringify(legacyIntent),
        '/.chronolog/preview-output/review-1/index.html': legacyHtml,
      },
      cas,
    )

    const legacyTree = await readPreviewTree(legacyApp, { branch: 'review-1' })
    assert.match(legacyTree.treeRoot, /^cas:sha256-[0-9a-f]{64}$/u)

    await assert.rejects(
      () => readPreviewTree(legacyApp, { branch: 'review-1', strictCsp: true }),
      /UI_BUILD_CSP_VIOLATION/u,
    )
    await assert.rejects(
      () => readVerifiedPreviewTree(legacyApp, { branch: 'review-1' }),
      /UI_BUILD_CSP_VIOLATION/u,
    )

    // 6b. Verified preview with `.chronolog/previews/review-2.verified.json` passes readVerifiedPreviewTree
    const built = await createVerifiedUiBuild(cas, {
      appName: 'preview-app',
      version: '1.0.0',
      branch: 'review-2',
      sourceRoot: sourceTree.ref,
      envRoot: env.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build'],
      files: VALID_BUNDLE,
      signers: [builder],
    })

    const previewIntent: PreviewIntent = {
      format: 'chronolog-preview/v1',
      branch: 'review-2',
      topic: '$publications',
      outDir: '/.chronolog/preview-output/review-2',
      files: {
        'index.html': { bytes: built.manifest.files['index.html']!.bytes, sha256: built.manifest.files['index.html']!.sha256 },
        'app.js': { bytes: built.manifest.files['app.js']!.bytes, sha256: built.manifest.files['app.js']!.sha256 },
        'style.css': { bytes: built.manifest.files['style.css']!.bytes, sha256: built.manifest.files['style.css']!.sha256 },
      },
    }

    const verifiedApp = makeMockPreviewApp(
      {
        '/.chronolog/previews/review-2.json': JSON.stringify(previewIntent),
        '/.chronolog/previews/review-2.verified.json': JSON.stringify(built.manifest),
        '/.chronolog/preview-output/review-2/index.html': VALID_BUNDLE['index.html'],
        '/.chronolog/preview-output/review-2/app.js': VALID_BUNDLE['app.js'],
        '/.chronolog/preview-output/review-2/style.css': VALID_BUNDLE['style.css'],
      },
      cas,
    )

    const verifiedPreview = await readVerifiedPreviewTree(verifiedApp, {
      branch: 'review-2',
      requireVerifiedManifest: true,
      policy: {
        verifyEnv: true,
        trustedBuilders: [builder.principalId],
        builderQuorum: 1,
      },
    })
    assert.equal(verifiedPreview.treeRoot, built.uiTreeRoot)
    assert.equal(verifiedPreview.publicationVerdict?.ok, true)
    assert.equal(verifiedPreview.publicationVerdict?.assurance, 'build-quorum')
    assert.deepEqual(verifiedPreview.sriMap, built.sriMap)

    // Failing policy (wrong trusted builder) rejects readVerifiedPreviewTree
    const stranger = await makeMlDsaSigner()
    await assert.rejects(
      () => readVerifiedPreviewTree(verifiedApp, {
        branch: 'review-2',
        policy: {
          trustedBuilders: [stranger.principalId],
          builderQuorum: 1,
        },
      }),
      /PREVIEW_VERIFICATION_FAILED/u,
    )
  })

  it('7. security regressions: HTML/XML state-machine tokenizer, SVG/XHTML scanning, strict CSP header validation, propertyVerdictRef fail-closed, and preview privacy/stat/policy defaults', async () => {
    const cas = makeCas()
    const builder = await makeMlDsaSigner()
    const sourceTree = await putTreeDag(cas, { 'src/index.html': VALID_BUNDLE['index.html'] })
    const env = await createVerifiableEnv(cas, {
      name: 'ui-sec-env',
      packages: [{ name: 'base64', wasmBytes: base64Wasm }],
    })

    // 7a. State-machine tokenizer catches comment-inside-quoted-attribute smuggling, `/` separators, entity-obfuscated URLs,
    //     inline event handlers, iframe srcdoc, active plugins, meta refresh/CSP, vbscript:/data:, and SVG/XHTML/XML files!
    const smuggledAudit = await auditUiBundleFiles({
      'index.html': [
        '<!doctype html><html><head>',
        '<meta http-equiv="Re&#102;resh" content="0;url=https://evil.example">',
        '<meta http-equiv="Content-Security-Policy" content="script-src *">',
        '</head><body>',
        '<img alt="<!--" onerror="alert(1)" title="-->">',
        '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
        '<object data="data:text/html,evil"></object>',
        '<embed src="https://evil.example/x.swf">',
        '<applet code="Evil.class"></applet>',
        '<a href="java&tab;script&colon;alert(1)">a</a>',
        '<a href="vbscript:msgbox(1)">b</a>',
        '<a href="data:text/html,<script>alert(1)</script>">c</a>',
        '<script src="https&colon;//evil.example/x.js"></script>',
        '</body></html>',
      ].join('\n'),
      'icon.svg': '<svg/onload=alert(1)><a xlink:href="javascript:alert(2)"></a></svg>',
      'page.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><body onclick="pwn()"></body></html>',
    })
    assert.equal(smuggledAudit.ok, false)
    const codes = new Set(smuggledAudit.violations.map(v => v.code))
    assert.ok(codes.has('UI_INLINE_EVENT_HANDLER_DISALLOWED'))
    assert.ok(codes.has('UI_IFRAME_SRCDOC_DISALLOWED'))
    assert.ok(codes.has('UI_ACTIVE_PLUGIN_DISALLOWED'))
    assert.ok(codes.has('UI_META_DIRECTIVE_DISALLOWED'))
    assert.ok(codes.has('UI_JAVASCRIPT_URI_DISALLOWED'))
    assert.ok(codes.has('UI_EXTERNAL_SCRIPT_DISALLOWED'))
    assert.ok(smuggledAudit.violations.some(v => v.file === 'icon.svg' && v.code === 'UI_INLINE_EVENT_HANDLER_DISALLOWED'))
    assert.ok(smuggledAudit.violations.some(v => v.file === 'icon.svg' && v.code === 'UI_JAVASCRIPT_URI_DISALLOWED'))
    assert.ok(smuggledAudit.violations.some(v => v.file === 'page.xhtml' && v.code === 'UI_INLINE_EVENT_HANDLER_DISALLOWED'))

    // Safe data: image in <img src="data:image/png;base64,..."> remains allowed!
    const safeImgDataAudit = await auditUiBundleFiles({
      'index.html': '<!doctype html><html><body><img src="data:image/png;base64,iVBORw0KGgo=" alt="ok"></body></html>',
    })
    assert.equal(safeImgDataAudit.ok, true)

    // 7b. verifyUiPublication rejects unsafe manifest.csp under strictCsp: true
    for (const unsafeCsp of [
      "default-src 'self'; script-src 'self' 'unsafe-eval'",
      "default-src *; script-src 'self'",
      "default-src 'self'; script-src 'self' 'unsafe-inline'",
    ]) {
      const badCspBuild = await createVerifiedUiBuild(cas, {
        appName: 'csp-check',
        version: '1.0.0',
        branch: 'main',
        sourceRoot: sourceTree.ref,
        envRoot: env.envRoot,
        builderPackage: 'tendril-build',
        buildCommand: ['tendril-build'],
        files: VALID_BUNDLE,
        csp: unsafeCsp,
        signers: [builder],
      })
      const badCspRes = await verifyUiPublication(cas, badCspBuild.manifestRef, {
        trustedBuilders: [builder.principalId],
        builderQuorum: 1,
      })
      assert.equal(badCspRes.ok, false)
      assert.equal(badCspRes.code, 'UI_CSP_HEADER_UNSAFE')
    }

    // 7c. propertyVerdictRef fails closed on missing CAS blob, malformed JSON, or refuted blob verdict
    const missingVerdictRef = casRef('e'.repeat(64))
    const missingRefBuild = await createVerifiedUiBuild(cas, {
      appName: 'verdict-check',
      version: '1.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: env.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build'],
      files: VALID_BUNDLE,
      propertyVerdictRef: missingVerdictRef,
      propertyVerdict: 'passed-bounded',
      signers: [builder],
    })
    const missingRefRes = await verifyUiPublication(cas, missingRefBuild.manifestRef, {
      trustedBuilders: [builder.principalId],
      builderQuorum: 1,
    })
    assert.equal(missingRefRes.ok, false)
    assert.equal(missingRefRes.code, 'UI_PROPERTY_VERDICT_MISSING')

    const badJsonBlob = await putBlobDag(cas, encoder.encode('{not-valid-json'))
    const badJsonBuild = await createVerifiedUiBuild(cas, {
      appName: 'verdict-json',
      version: '1.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: env.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build'],
      files: VALID_BUNDLE,
      propertyVerdictRef: casRef(badJsonBlob.hash),
      propertyVerdict: 'passed-bounded',
      signers: [builder],
    })
    const badJsonRes = await verifyUiPublication(cas, badJsonBuild.manifestRef, {
      trustedBuilders: [builder.principalId],
      builderQuorum: 1,
    })
    assert.equal(badJsonRes.ok, false)
    assert.equal(badJsonRes.code, 'UI_PROPERTY_VERDICT_INVALID')

    const refutedBlob = await putBlobDag(cas, encoder.encode(JSON.stringify({ verdict: 'refuted' })))
    const refutedBlobBuild = await createVerifiedUiBuild(cas, {
      appName: 'verdict-refuted-blob',
      version: '1.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: env.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build'],
      files: VALID_BUNDLE,
      propertyVerdictRef: casRef(refutedBlob.hash),
      signers: [builder],
    })
    const refutedBlobRes = await verifyUiPublication(cas, refutedBlobBuild.manifestRef, {
      trustedBuilders: [builder.principalId],
      builderQuorum: 1,
    })
    assert.equal(refutedBlobRes.ok, false)
    assert.equal(refutedBlobRes.code, 'UI_PROPERTY_VERDICT_REFUTED')

    // 7d. Invalid minAssurance fails upfront with UI_POLICY_INVALID; throwing verifyZkReceipt fails closed with UI_ZK_RECEIPT_INVALID
    const zkBlob = await putBlobDag(cas, encoder.encode('zk-proof'))
    const zkBuild = await createVerifiedUiBuild(cas, {
      appName: 'zk-throw',
      version: '1.0.0',
      branch: 'main',
      sourceRoot: sourceTree.ref,
      envRoot: env.envRoot,
      builderPackage: 'tendril-build',
      buildCommand: ['tendril-build'],
      files: VALID_BUNDLE,
      zkReceiptRef: casRef(zkBlob.hash),
      signers: [builder],
    })
    const badPolicyRes = await verifyUiPublication(cas, zkBuild.manifestRef, {
      minAssurance: 'toString' as never,
    })
    assert.equal(badPolicyRes.ok, false)
    assert.equal(badPolicyRes.code, 'UI_POLICY_INVALID')

    const throwingZkRes = await verifyUiPublication(cas, zkBuild.manifestRef, {
      minAssurance: 'zk-proven',
      verifyZkReceipt: () => {
        throw new Error('boom')
      },
    })
    assert.equal(throwingZkRes.ok, false)
    assert.equal(throwingZkRes.code, 'UI_ZK_RECEIPT_INVALID')

    // 7e. preview.ts: private drive files never enter caller's explicitCas, oversized .verified.json rejected via stat before read,
    //     and supplying policy without .verified.json fails closed by default!
    const indexSha = expectedSri(VALID_BUNDLE['index.html'])
    const appSha = expectedSri(VALID_BUNDLE['app.js'])
    const cssSha = expectedSri(VALID_BUNDLE['style.css'])
    const privIntent: PreviewIntent = {
      format: 'chronolog-preview/v1',
      branch: 'priv-1',
      topic: '$publications',
      outDir: '/.chronolog/preview-output/priv-1',
      files: {
        'index.html': { bytes: indexSha.bytes, sha256: indexSha.sha256 },
        'app.js': { bytes: appSha.bytes, sha256: appSha.sha256 },
        'style.css': { bytes: cssSha.bytes, sha256: cssSha.sha256 },
      },
    }
    const callerStore = new MemoryBytesStore()
    const callerCas = new ContentAddressedStore({ store: callerStore })
    const privApp = makeMockPreviewApp(
      {
        '/.chronolog/previews/priv-1.json': JSON.stringify(privIntent),
        '/.chronolog/preview-output/priv-1/index.html': VALID_BUNDLE['index.html'],
        '/.chronolog/preview-output/priv-1/app.js': VALID_BUNDLE['app.js'],
        '/.chronolog/preview-output/priv-1/style.css': VALID_BUNDLE['style.css'],
      },
      callerCas,
      { isPublic: false },
    )
    const privPreview = await readVerifiedPreviewTree(privApp, { branch: 'priv-1', cas: callerCas })
    assert.match(privPreview.treeRoot, /^cas:sha256-[0-9a-f]{64}$/u)
    // Caller's CAS MUST remain completely untouched (no private drive blobs written into it!).
    const leaked = await callerCas.get(privPreview.treeRoot.slice('cas:sha256-'.length), 'any')
    assert.equal(leaked, null)

    // Supplying policy without .verified.json MUST fail closed with PREVIEW_VERIFIED_MANIFEST_MISSING
    await assert.rejects(
      () => readVerifiedPreviewTree(privApp, {
        branch: 'priv-1',
        policy: { trustedBuilders: [builder.principalId], builderQuorum: 1 },
      }),
      /PREVIEW_VERIFIED_MANIFEST_MISSING/u,
    )

    // Oversized .verified.json is rejected via stat BEFORE readRange is ever called on it!
    let verifiedReadRangeCalled = false
    const oversizedApp: PreviewApp = {
      ...privApp,
      async query(topic: string, input?: unknown) {
        if (topic === 'drive/dev') {
          const req = input as { query?: string; arguments?: { path?: string } }
          if (req?.arguments?.path === '/.chronolog/previews/priv-1.verified.json') {
            if (req.query === 'stat') {
              return { kind: 'file', path: req.arguments.path, ino: 2, mode: 0o644, version: 1, size: 10 * 1024 * 1024 }
            }
            if (req.query === 'readRange') {
              verifiedReadRangeCalled = true
            }
          }
        }
        return privApp.query(topic, input)
      },
    }
    await assert.rejects(
      () => readVerifiedPreviewTree(oversizedApp, { branch: 'priv-1' }),
      /PREVIEW_VERIFIED_MANIFEST_TOO_LARGE/u,
    )
    assert.equal(verifiedReadRangeCalled, false)
  })
})

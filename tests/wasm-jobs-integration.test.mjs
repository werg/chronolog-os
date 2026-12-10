import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createWasiProcessRunner, evaluateDerivation, readWasiProcessResultNode } from '@chronolog/materializer'
import { decodeDerivationNode, putDerivationNode, readBlobDag } from '@chronolog/records'
import {
  adoptWasmJob,
  canonicalJobJson,
  captureWasmJob,
  executeWasmJob,
  releaseWasmJobEffect,
  verifyWasmJob,
} from '../packages/wasm-jobs/src/index.mjs'
import { decodeUtf8, rangeBytes, utf8 } from '../packages/os-runtime/src/bytes.mjs'
import { createOsTestSession } from './helpers.mjs'
import { bindGuestEffects } from '../packages/os-runtime/src/effects.mjs'

const apps = new URL('../packages/wasm-apps/', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('manifest.json', apps), 'utf8'))
const wasmBytes = new Uint8Array(readFileSync(new URL(manifest.module.path, apps)))
const casHash = ref => {
  assert.match(ref, /^cas:sha256-[0-9a-f]{64}$/u)
  return ref.slice('cas:sha256-'.length)
}
const vfsUpdate = (command, args) => ({ topic: 'vfs', input: { command, arguments: args } })

async function submitVfs(app, ...updates) {
  const submission = await app.submit({ updates })
  await app.sync()
  const materialized = await submission.finalized()
  assert.equal(materialized.outcome, 'accepted', materialized.rejectionCode)
  return materialized
}

async function setupJobSession() {
  const session = await createOsTestSession()
  // The effect destinations these tests release to, fixed in the sealed effects program
  await bindGuestEffects(session.app, { destinations: ['test:copied-receipt', 'test:fresh-peer-artifacts', 'test:gc-interleaving', 'test:wasm-job-artifacts'] })
  await submitVfs(session.app,
    vfsUpdate('mkdir', { path: '/work' }),
    vfsUpdate('mkdir', { path: '/jobs' }),
    vfsUpdate('writeFile', { path: '/work/in.txt', text: 'Hello, direct Wasm!\n' }))
  return session
}

async function snapshot(app, paths) {
  const view = await app.readView()
  try {
    const entries = {}
    for (const path of paths) {
      const stat = await view.query('vfs', { query: 'stat', arguments: { path } })
      if (!stat || stat.kind !== 'file') {
        entries[path] = stat
        continue
      }
      const range = await view.query('vfs', {
        query: 'readRange', arguments: { path, offset: 0, length: Number(stat.size) },
      })
      entries[path] = { stat, bytes: rangeBytes(range) }
    }
    return { tree: await view.query('vfs', { query: 'tree', arguments: {} }), entries }
  } finally {
    view.release()
  }
}

function capture(app, overrides = {}) {
  return captureWasmJob({
    app,
    wasmBytes,
    programHash: manifest.module.sha256,
    packageManifest: manifest,
    intentId: 'wasm-job-integration',
    authorTimestampMs: 1_700_000_000_000,
    args: [manifest.name, '--upper'],
    stdinPath: '/work/in.txt',
    outputs: { stdout: '/work/out.txt', stderr: '/work/err.txt' },
    receiptPath: '/jobs/result.json',
    limits: {
      maxFuel: 10_000_000,
      maxMemoryBytes: 16 * 1024 * 1024,
      maxInputBytes: 1024 * 1024,
      maxOutputBytes: 1024 * 1024,
    },
    ...overrides,
  })
}

async function casBytes(cas, ref) {
  const bytes = await readBlobDag(cas, casHash(ref), 'public', { canonical: true, maxBytes: 4 * 1024 * 1024 })
  assert.ok(bytes, `CAS closure includes ${ref}`)
  return bytes
}

const resultPaths = ['/work/out.txt', '/work/err.txt', '/jobs/result.json']

test('the v2 job runner refuses legacy profile identities without publishing outputs', async () => {
  const session = await setupJobSession()
  try {
    const captured = await capture(session.app)
    assert.equal(captured.invocation.runner.profile, 'wasi-proc-v2')
    const node = await session.app.cas.get(casHash(captured.invocationRef), 'public')
    const legacy = { ...captured.invocation, runner: { ...captured.invocation.runner, profile: 'wasi-proc-v1' } }
    const legacyRef = `cas:sha256-${await session.app.cas.put(utf8(canonicalJobJson(legacy)), node.links, 'public')}`
    const before = await snapshot(session.app, resultPaths)
    await assert.rejects(executeWasmJob({ cas: session.app.cas, invocationRef: legacyRef }), /WASM_JOB_PROFILE_MISMATCH/)
    assert.deepEqual(await snapshot(session.app, resultPaths), before)
    await assert.rejects(capture(session.app, { packageManifest: { ...manifest, profile: 'wasi-proc-v1' } }), /WASM_JOB_PACKAGE_MISMATCH/)
  } finally { await session.app.close() }
})

test('a real C job publishes one atomic result and a fresh peer reexecutes its complete CAS closure', async () => {
  const session = await setupJobSession()
  const { app, host, identity, genesis } = session
  const paths = [...resultPaths, '/work/copied-input.txt']
  let reopened
  try {
    const before = await snapshot(app, paths)
    const captured = await capture(app, {
      inputPaths: { 'fixture/input.txt': '/work/in.txt' },
      outputs: {
        stdout: '/work/out.txt',
        stderr: '/work/err.txt',
        files: { 'fixture/input.txt': '/work/copied-input.txt' },
      },
    })
    const executed = await executeWasmJob({ cas: app.cas, invocationRef: captured.invocationRef })
    const verified = await verifyWasmJob({ cas: app.cas, receiptRef: executed.receiptRef })
    assert.equal(executed.receipt.result.exitCode, 0)
    assert.equal(decodeUtf8(await casBytes(app.cas, executed.receipt.result.stdout.ref)), 'HELLO, DIRECT WASM!\n')
    assert.deepEqual(verified.invocation, captured.invocation)
    assert.deepEqual(verified.receipt, executed.receipt)
    const standard = await evaluateDerivation({
      cas: app.cas, drvRefOrHash: executed.receipt.derivationRef,
      runners: { 'wasi-proc-v2': { '*': createWasiProcessRunner() } },
    })
    assert.equal(standard.outputRef, executed.receipt.outputRef, 'ordinary upstream derivation evaluation reproduces the OS result')
    const result = await readWasiProcessResultNode(app.cas, standard.outputRef, 'public')
    assert.equal(result.stdoutRef, executed.receipt.result.stdout.ref)
    assert.deepEqual(result.usage, executed.receipt.result.usage)
    assert.deepEqual(await snapshot(app, paths), before, 'execution and verification have no VFS effects')

    const adopted = await adoptWasmJob({ app, receiptRef: executed.receiptRef })
    assert.equal(adopted.materialized.outcome, 'accepted')
    const published = await snapshot(app, paths)
    assert.equal(decodeUtf8(published.entries['/work/out.txt'].bytes), 'HELLO, DIRECT WASM!\n')
    assert.equal(decodeUtf8(published.entries['/work/copied-input.txt'].bytes), 'Hello, direct Wasm!\n')
    assert.equal(published.entries['/work/err.txt'].bytes.byteLength, 0)
    assert.equal(published.entries['/jobs/result.json'].stat.ref, executed.receiptRef)
    assert.deepEqual(JSON.parse(decodeUtf8(published.entries['/jobs/result.json'].bytes)), executed.receipt)
    assert.equal(published.entries['/work/out.txt'].stat.opId, published.entries['/jobs/result.json'].stat.opId)
    assert.equal(published.entries['/work/err.txt'].stat.opId, published.entries['/jobs/result.json'].stat.opId)
    assert.equal(published.entries['/work/copied-input.txt'].stat.opId, published.entries['/jobs/result.json'].stat.opId)

    // A retry must not increment file versions or replace the accepted transaction.
    await adoptWasmJob({ app, receiptRef: executed.receiptRef })
    assert.deepEqual(await snapshot(app, paths), published)

    const retained = await host.getContent(app.logId, [casHash(executed.receiptRef)])
    assert.deepEqual(retained.absent, [], 'adoption publishes its receipt graph before the VFS reference')
    await host.sweepUnretainedRoots()

    // No original session, caller byte buffers, or receipt JSON are supplied to this peer.
    // The VFS receipt's explicit CAS reference must carry program, inputs and outputs.
    await app.close()
    reopened = (await createOsTestSession({ host, identity, genesis })).app
    const replayed = await snapshot(reopened, paths)
    assert.deepEqual(replayed, published)
    const receiptRef = replayed.entries['/jobs/result.json'].stat.ref
    assert.equal(await reopened.cas.get(casHash(receiptRef)), null, 'the fresh peer has not inherited the producer CAS')
    // A previous interrupted transfer may have cached only the root. Hydration
    // must discover its missing children even when fetchContent skips that root.
    const [rootOnly] = (await host.getContent(reopened.logId, [casHash(receiptRef)])).nodes
    await reopened.cas.putRaw(rootOnly.hash, rootOnly.encoded, 'public')
    assert.equal(await reopened.cas.get(casHash(executed.receipt.invocationRef)), null)
    const freshVerified = await verifyWasmJob({ app: reopened, receiptRef })
    const freshExecuted = await executeWasmJob({ cas: reopened.cas, invocationRef: freshVerified.receipt.invocationRef })
    assert.equal(freshExecuted.receiptRef, receiptRef, 'canonical reexecution reproduces the receipt on a new peer')
    assert.deepEqual(freshVerified.receipt, executed.receipt)
    const freshAdopted = await adoptWasmJob({ app: reopened, receiptRef })
    assert.equal(freshAdopted.materialized.opId, adopted.materialized.opId, 'history recovers the signed fact ID from the VFS intent ID')
    assert.deepEqual(await snapshot(reopened, paths), published, 'retry after replay is also idempotent')
    const destination = 'test:fresh-peer-artifacts'
    const released = await releaseWasmJobEffect({ app: reopened, publication: freshAdopted, destination, allowedDestinations: [destination] })
    assert.equal(released.kind, 'released')
    assert.equal(released.release.record.payload.adoptedFactId, adopted.materialized.opId)
    assert.equal(released.release.record.payload.arguments.path, '/jobs/result.json')
  } finally {
    await reopened?.close()
    await app.close()
  }
})

test('execution uses captured input bytes and stale input rejects all publication writes', async () => {
  const { app } = await setupJobSession()
  try {
    const { invocationRef } = await capture(app)
    await submitVfs(app, vfsUpdate('writeFile', { path: '/work/in.txt', text: 'Changed after capture\n' }))
    const { receiptRef, receipt } = await executeWasmJob({ cas: app.cas, invocationRef })
    assert.equal(decodeUtf8(await casBytes(app.cas, receipt.result.stdout.ref)), 'HELLO, DIRECT WASM!\n')
    const before = await snapshot(app, ['/work/in.txt', ...resultPaths])
    await assert.rejects(adoptWasmJob({ app, receiptRef }), /WASM_JOB_REJECTED:/u)
    assert.deepEqual(await snapshot(app, ['/work/in.txt', ...resultPaths]), before)
    for (const path of resultPaths) assert.equal(before.entries[path], null)
  } finally {
    await app.close()
  }
})

test('guard-only page roots do not pull old destination contents into the computation graph', async () => {
  const { app } = await setupJobSession()
  let captured
  let executed
  try {
    await submitVfs(app, vfsUpdate('writeFile', { path: '/work/out.txt', text: 'old'.repeat(24_000) }))
    captured = await capture(app, { limits: { maxInputBytes: 20, maxOutputBytes: 20 } })
    const node = await app.cas.get(casHash(captured.invocationRef))
    for (const path of ['/work/in.txt', '/work/out.txt']) {
      const guard = captured.invocation.publication.guards[path]
      assert.ok(guard.pageRoot)
      assert.equal(node.links.includes(casHash(guard.pageRoot)), false, 'a page-root equality token is not a byte dependency')
    }
    executed = await executeWasmJob({ cas: app.cas, invocationRef: captured.invocationRef })
    await adoptWasmJob({ app, receiptRef: executed.receiptRef })
    assert.equal(decodeUtf8((await snapshot(app, ['/work/out.txt'])).entries['/work/out.txt'].bytes), 'HELLO, DIRECT WASM!\n')
  } finally {
    await executed?.release()
    await captured?.release()
    await app.close()
  }
})

test('session hydration rejects an oversized untrusted closure before evaluating its receipt', async () => {
  const { app, host, identity, genesis } = await setupJobSession()
  let peer
  try {
    const { invocationRef } = await capture(app)
    const { receiptRef } = await executeWasmJob({ cas: app.cas, invocationRef })
    const receiptNode = await app.cas.get(casHash(receiptRef))
    const unrelated = []
    for (let index = 0; index < 513; index++) unrelated.push(await app.cas.put(utf8(`unrelated-${index}`), [], 'public'))
    const oversizedHash = await app.cas.put(receiptNode.bytes, [...receiptNode.links, ...unrelated], 'public')
    await app.session.publishContent([oversizedHash])
    await app.close()
    peer = (await createOsTestSession({ host, identity, genesis })).app
    await assert.rejects(verifyWasmJob({ app: peer, receiptRef: `cas:sha256-${oversizedHash}` }), /CONTENT_FETCH_LIMIT_EXCEEDED:nodes/u)
    for (const entry of Object.values((await snapshot(peer, resultPaths)).entries)) assert.equal(entry, null)
  } finally {
    await peer?.close()
    await app.close()
  }
})

test('cold adoption and effect release retain the verified graph across asynchronous collection', async () => {
  const { app, host, identity, genesis } = await setupJobSession()
  let peer
  let captured
  let executed
  try {
    captured = await capture(app)
    executed = await executeWasmJob({ cas: app.cas, invocationRef: captured.invocationRef })
    const receiptHash = casHash(executed.receiptRef)
    await app.session.publishContent([receiptHash])
    await executed.release()
    await captured.release()
    await app.close()
    peer = (await createOsTestSession({ host, identity, genesis })).app

    // Collect at the publication boundary, after verification's own temporary
    // hold has ended. The adopting operation must still own the complete graph.
    const publish = peer.session.publishContent.bind(peer.session)
    let publicationCollections = 0
    peer.session.publishContent = async roots => {
      const deleted = await peer.cas.deleteNodes([receiptHash], 'public')
      assert.equal(deleted, 0, 'adoption keeps its verified receipt alive until publication completes')
      publicationCollections++
      return publish(roots)
    }
    const publication = await adoptWasmJob({ app: peer, receiptRef: executed.receiptRef })
    assert.ok(publicationCollections >= 1, 'the session published the receipt with the write')
    assert.equal(publication.materialized.outcome, 'accepted')

    // The effect adapter needs the same protection while resolving the actual
    // accepted transaction and constructing its settled release.
    const effects = peer.effects.bind(peer)
    let effectCollections = 0
    peer.effects = options => {
      const underlying = effects(options)
      return { ...underlying, release: async input => {
        const deleted = await peer.cas.deleteNodes([receiptHash], 'public')
        assert.equal(deleted, 0, 'effect release retains its independently verified graph')
        effectCollections++
        return underlying.release(input)
      } }
    }
    const destination = 'test:gc-interleaving'
    const release = await releaseWasmJobEffect({ app: peer, publication, destination, allowedDestinations: [destination] })
    assert.equal(release.kind, 'released')
    assert.equal(effectCollections, 1)
    assert.equal(await peer.cas.deleteNodes([receiptHash], 'public'), 1, 'operation holds are released after completion')
  } finally {
    await executed?.release()
    await captured?.release()
    await peer?.close()
    await app.close()
  }
})

test('concurrent creation of an output or receipt cannot be silently overwritten', async t => {
  for (const path of ['/work/err.txt', '/jobs/result.json']) {
    await t.test(path, async () => {
      const { app } = await setupJobSession()
      try {
        const { invocationRef } = await capture(app)
        const { receiptRef } = await executeWasmJob({ cas: app.cas, invocationRef })
        await submitVfs(app, vfsUpdate('writeFile', { path, text: 'OTHER WRITER\n' }))
        const before = await snapshot(app, resultPaths)
        await assert.rejects(adoptWasmJob({ app, receiptRef }), /WASM_JOB_REJECTED:/u)
        assert.deepEqual(await snapshot(app, resultPaths), before, 'the earlier stdout write must not become visible')
        assert.equal(before.entries['/work/out.txt'], null)
        assert.equal(decodeUtf8(before.entries[path].bytes), 'OTHER WRITER\n')
      } finally {
        await app.close()
      }
    })
  }
})

test('a raced parent-directory collision rejects the complete publication', async () => {
  const { app } = await setupJobSession()
  const paths = ['/work/out.txt', '/work/pending', '/work/pending/err.txt', '/jobs/result.json']
  try {
    const { invocationRef } = await capture(app, {
      outputs: { stdout: '/work/out.txt', stderr: '/work/pending/err.txt' },
    })
    const { receiptRef } = await executeWasmJob({ cas: app.cas, invocationRef })
    await submitVfs(app, vfsUpdate('writeFile', { path: '/work/pending', text: 'A file, not a directory' }))
    const before = await snapshot(app, paths)
    await assert.rejects(adoptWasmJob({ app, receiptRef }), /WASM_JOB_REJECTED:/u)
    assert.deepEqual(await snapshot(app, paths), before)
    assert.equal(before.entries['/work/out.txt'], null)
    assert.equal(before.entries['/jobs/result.json'], null)
  } finally {
    await app.close()
  }
})

test('an atomic multi-output job may replace its own captured input exactly once', async () => {
  const { app } = await setupJobSession()
  const paths = ['/work/in.txt', '/work/err.txt', '/jobs/result.json']
  try {
    const inputBefore = (await snapshot(app, paths)).entries['/work/in.txt'].stat
    const { invocationRef } = await capture(app, {
      outputs: { stdout: '/work/in.txt', stderr: '/work/err.txt' },
    })
    const { receiptRef } = await executeWasmJob({ cas: app.cas, invocationRef })
    const adopted = await adoptWasmJob({ app, receiptRef })
    assert.equal(adopted.materialized.outcome, 'accepted', 'the read set is checked before, not between, this transaction\'s writes')
    const published = await snapshot(app, paths)
    assert.equal(decodeUtf8(published.entries['/work/in.txt'].bytes), 'HELLO, DIRECT WASM!\n')
    assert.equal(published.entries['/work/in.txt'].stat.version, inputBefore.version + 1)
    assert.equal(published.entries['/work/err.txt'].bytes.byteLength, 0)
    assert.equal(published.entries['/jobs/result.json'].stat.ref, receiptRef)
    await adoptWasmJob({ app, receiptRef })
    assert.deepEqual(await snapshot(app, paths), published)

    await submitVfs(app, vfsUpdate('writeFile', { path: '/work/in.txt', text: 'Edited after publication\n' }))
    const later = await snapshot(app, paths)
    await adoptWasmJob({ app, receiptRef })
    assert.deepEqual(await snapshot(app, paths), later, 'retrying an accepted job must not undo a subsequent edit')
  } finally {
    await app.close()
  }
})

test('a nonzero C command result is verifiable but does not publish artifacts', async () => {
  const { app } = await setupJobSession()
  try {
    const before = await snapshot(app, resultPaths)
    const { invocationRef } = await capture(app, { args: [manifest.name, '--invalid-option'] })
    const { receiptRef, receipt } = await executeWasmJob({ cas: app.cas, invocationRef })
    assert.equal(receipt.result.exitCode, 64)
    assert.match(decodeUtf8(await casBytes(app.cas, receipt.result.stderr.ref)), /^Usage: chronolog-filter/u)
    assert.deepEqual((await verifyWasmJob({ cas: app.cas, receiptRef })).receipt, receipt)
    await assert.rejects(adoptWasmJob({ app, receiptRef }))
    assert.deepEqual(await snapshot(app, resultPaths), before)
  } finally {
    await app.close()
  }
})

test('a forged output remains invalid after constructing a self-consistent new CAS receipt', async () => {
  const { app } = await setupJobSession()
  try {
    const { invocationRef } = await capture(app)
    const { receiptRef, receipt } = await executeWasmJob({ cas: app.cas, invocationRef })
    const receiptNode = await app.cas.get(casHash(receiptRef))
    assert.ok(receiptNode)
    const forgedBytes = utf8('FORGED OUTPUT\n')
    const forgedHash = await app.cas.put(forgedBytes, [], 'public')
    const forged = JSON.parse(decodeUtf8(receiptNode.bytes))
    forged.result.stdout = { ref: `cas:sha256-${forgedHash}`, size: forgedBytes.byteLength }
    const links = receiptNode.links.filter(hash => hash !== casHash(receipt.result.stdout.ref))
    links.push(forgedHash)
    const forgedReceiptRef = `cas:sha256-${await app.cas.put(utf8(JSON.stringify(forged)), links, 'public')}`
    assert.notEqual(forgedReceiptRef, receiptRef)
    assert.deepEqual(await casBytes(app.cas, forged.result.stdout.ref), forgedBytes, 'the forged content passes CAS integrity')
    const before = await snapshot(app, resultPaths)
    await assert.rejects(verifyWasmJob({ cas: app.cas, receiptRef: forgedReceiptRef }))
    await assert.rejects(adoptWasmJob({ app, receiptRef: forgedReceiptRef }))
    assert.deepEqual(await snapshot(app, resultPaths), before, 'adoption must verify execution, not only hashes')
  } finally {
    await app.close()
  }
})

test('a different valid standard derivation cannot replace the captured invocation even with identical output', async () => {
  const { app } = await setupJobSession()
  try {
    const captured = await capture(app)
    const executed = await executeWasmJob({ cas: app.cas, invocationRef: captured.invocationRef })
    const receiptNode = await app.cas.get(casHash(executed.receiptRef))
    const derivationNode = await app.cas.get(casHash(executed.receipt.derivationRef))
    const original = decodeDerivationNode(derivationNode.bytes)
    const changed = await putDerivationNode(app.cas, {
      ...original, params: { ...original.params, intentId: 'substituted-invocation' },
    }, 'public')
    const evaluated = await evaluateDerivation({
      cas: app.cas, drvRefOrHash: changed.ref,
      runners: { 'wasi-proc-v2': { '*': createWasiProcessRunner() } },
    })
    assert.equal(evaluated.outputRef, executed.receipt.outputRef, 'this C command does not observe the changed random seed')
    const forged = { ...executed.receipt, derivationRef: changed.ref }
    const links = receiptNode.links.map(hash => hash === casHash(executed.receipt.derivationRef) ? changed.hash : hash)
    const forgedRef = `cas:sha256-${await app.cas.put(utf8(canonicalJobJson(forged)), links, 'public')}`
    await assert.rejects(verifyWasmJob({ cas: app.cas, receiptRef: forgedRef }), /WASM_JOB_DERIVATION_MISMATCH/u)
    await assert.rejects(adoptWasmJob({ app, receiptRef: forgedRef }), /WASM_JOB_DERIVATION_MISMATCH/u)
    for (const entry of Object.values((await snapshot(app, resultPaths)).entries)) assert.equal(entry, null)
  } finally {
    await app.close()
  }
})

test('chunked input and output blobs remain ordinary verifiable process artifacts', async () => {
  const { app } = await setupJobSession()
  let captured
  let executed
  try {
    const input = utf8('abCdef\n'.repeat(10_000))
    assert.ok(input.length > 65_536)
    captured = await capture(app, { stdinPath: undefined, stdin: input })
    const inputNode = await app.cas.get(casHash(captured.invocation.inputs.stdin.ref))
    assert.ok(inputNode.links.length > 1, 'capture stores the large input as a standard blob DAG')
    executed = await executeWasmJob({ cas: app.cas, invocationRef: captured.invocationRef })
    const outputNode = await app.cas.get(casHash(executed.receipt.result.stdout.ref))
    assert.ok(outputNode.links.length > 1, 'the upstream runner returns a chunked stdout blob')
    assert.equal(decodeUtf8(await casBytes(app.cas, executed.receipt.result.stdout.ref)), 'ABCDEF\n'.repeat(10_000))
    assert.deepEqual((await verifyWasmJob({ cas: app.cas, receiptRef: executed.receiptRef })).receipt, executed.receipt)
    await adoptWasmJob({ app, receiptRef: executed.receiptRef })
    assert.equal(decodeUtf8((await snapshot(app, ['/work/out.txt'])).entries['/work/out.txt'].bytes), 'ABCDEF\n'.repeat(10_000))
  } finally {
    await executed?.release()
    await captured?.release()
    await app.close()
  }
})

test('a copied receipt alone does not establish an atomic job publication or authorize its effect', async () => {
  const { app } = await setupJobSession()
  try {
    const { invocationRef } = await capture(app)
    const { receiptRef, receipt } = await executeWasmJob({ cas: app.cas, invocationRef })
    // Another authorized VFS writer can store these bytes, but that is not the
    // verified job's full guarded transaction with its output artifacts.
    await submitVfs(app, vfsUpdate('writeFile', {
      path: '/jobs/result.json', text: JSON.stringify(receipt), ref: receiptRef,
    }))
    const before = await snapshot(app, resultPaths)
    assert.equal(before.entries['/work/out.txt'], null)
    assert.deepEqual((await verifyWasmJob({ cas: app.cas, receiptRef })).receipt, receipt)
    await assert.rejects(adoptWasmJob({ app, receiptRef }), /WASM_JOB_PUBLICATION_MISMATCH/u)
    const destination = 'test:copied-receipt'
    await assert.rejects(releaseWasmJobEffect({
      app, publication: { receiptRef, materialized: { outcome: 'accepted' } },
      destination, allowedDestinations: [destination],
    }), /WASM_JOB_PUBLICATION_MISMATCH/u)
    assert.deepEqual(await snapshot(app, resultPaths), before)
  } finally {
    await app.close()
  }
})

test('capture rejects overlapping destinations and counts every copied guest input', async () => {
  const { app } = await setupJobSession()
  try {
    await assert.rejects(capture(app, {
      outputs: { stdout: '/work/a', stderr: '/work/a-b', files: { result: '/work/a/b' } },
    }), /WASM_JOB_OVERLAPPING_DESTINATIONS/u)
    await assert.rejects(capture(app, {
      inputPaths: { 'copy.txt': '/work/in.txt' }, limits: { maxInputBytes: 25 },
    }), /WASM_JOB_INPUT_LIMIT_EXCEEDED/u)
    await assert.rejects(capture(app, {
      stdinPath: undefined, stdin: new Uint8Array(),
      inputPaths: { 'first.txt': '/work/in.txt', 'second.txt': '/work/in.txt' },
      limits: { maxInputBytes: 25 },
    }), /WASM_JOB_INPUT_LIMIT_EXCEEDED/u)
  } finally {
    await app.close()
  }
})

test('fuel and output limits fail without adopting partial artifacts', async () => {
  const { app } = await setupJobSession()
  try {
    const before = await snapshot(app, resultPaths)
    for (const [limits, error] of [
      [{ maxFuel: 1 }, /WASI_FUEL_EXHAUSTED/u],
      [{ maxOutputBytes: 1 }, /WASM_JOB_OUTPUT_LIMIT_EXCEEDED/u],
    ]) {
      const captured = await capture(app, { limits })
      try {
        await assert.rejects(executeWasmJob({ cas: app.cas, invocationRef: captured.invocationRef }), error)
        assert.deepEqual(await snapshot(app, resultPaths), before)
      } finally {
        await captured.release()
      }
    }
  } finally {
    await app.close()
  }
})

test('identical staged jobs hold independent resources until their own handles are released', async () => {
  const { app } = await setupJobSession()
  try {
    const existingRoots = [...app.cas.listKnownHashes()]
    const first = await capture(app)
    const second = await capture(app)
    assert.equal(first.invocationRef, second.invocationRef)
    await first.release()
    await app.cas.collectGarbage(existingRoots)
    assert.ok(await app.cas.get(casHash(second.invocationRef)), 'releasing the older handle keeps the later one alive')
    const executed = await executeWasmJob({ cas: app.cas, invocationRef: second.invocationRef })
    assert.equal(executed.receipt.result.exitCode, 0)
    await executed.release()
    await second.release()
    await app.cas.collectGarbage(existingRoots)
    assert.equal(await app.cas.get(casHash(second.invocationRef)), null, 'unused staged resources become collectible')
  } finally {
    await app.close()
  }
})

test('only an allowed settled receipt releases an effect, and delivery retries keep one sink result', async () => {
  const { app } = await setupJobSession()
  try {
    const { invocationRef } = await capture(app)
    const { receiptRef } = await executeWasmJob({ cas: app.cas, invocationRef })
    const publication = await adoptWasmJob({ app, receiptRef })
    const destination = 'test:wasm-job-artifacts'
    const denied = await releaseWasmJobEffect({ app, publication, destination, allowedDestinations: [] })
    assert.equal(denied.kind, 'unsupported')
    const released = await releaseWasmJobEffect({ app, publication, destination, allowedDestinations: [destination] })
    assert.equal(released.kind, 'released')
    assert.equal(released.release.settlement.kind, 'log-final')
    assert.equal(released.release.record.payload.command, 'writeFile')
    assert.equal(released.release.record.payload.arguments.path, '/jobs/result.json')
    assert.equal(released.release.record.payload.arguments.ref, receiptRef)

    // This local sink models a cooperating recipient whose result is retained by
    // idempotency key. No network effect is performed by this integration test.
    const receipts = new Map()
    let deliveries = 0
    const sink = {
      contract: {
        format: 'chronolog-effect-sink/v1',
        id: 'wasm-job-integration-sink',
        destination,
        deduplication: 'durable',
      },
      async lookup(request) {
        const receipt = receipts.get(request.idempotencyKey)
        return receipt ? { kind: 'found', receipt } : { kind: 'absent' }
      },
      async dispatch(request) {
        const previous = receipts.get(request.idempotencyKey)
        if (previous) return previous
        assert.deepEqual(request.payload, released.release.record.payload)
        deliveries++
        const receipt = {
          format: 'chronolog-effect-receipt/v1',
          releaseId: request.releaseId,
          effectId: request.effectId,
          payloadDigest: released.release.record.payloadDigest,
          result: { storedReceipt: receiptRef },
        }
        receipts.set(request.idempotencyKey, receipt)
        return receipt
      },
    }
    const supervisor = app.createEffectSupervisor({ sink })
    const first = await supervisor.execute({ release: released.release })
    assert.equal(first.status, 'completed')
    assert.equal(deliveries, 1)

    await verifyWasmJob({ cas: app.cas, receiptRef })
    const retriedPublication = await adoptWasmJob({ app, receiptRef })
    const retriedRelease = await releaseWasmJobEffect({
      app, publication: retriedPublication, destination, allowedDestinations: [destination],
    })
    assert.equal(retriedRelease.kind, 'released')
    assert.equal(retriedRelease.release.id, released.release.id)
    assert.equal(deliveries, 1, 'reexecution and log retry do not dispatch an effect')
    const restartedSupervisor = app.createEffectSupervisor({ sink })
    const second = await restartedSupervisor.execute({ release: retriedRelease.release })
    assert.equal(second.status, 'completed')
    assert.deepEqual(second.receipt, first.receipt)
    assert.equal(deliveries, 1, 'the durable supervisor resumes its completed delivery record')
  } finally {
    await app.close()
  }
})

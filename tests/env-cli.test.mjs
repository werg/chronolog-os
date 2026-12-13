// SPDX-License-Identifier: MIT
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gzipSync } from 'node:zlib'
import { pack } from 'tar-stream'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef } from '@chronolog/records'
import { runCli } from '../packages/wasm-os/src/cli.mjs'
import { ENV_MANIFEST_FORMAT as format, ENV_PRESETS, lockEnv, importLibraryTreeToCas } from '../packages/wasm-os/src/env.mjs'

const store = () => new ContentAddressedStore({ store: new MemoryBytesStore() })

test('CLI creates a durable package cache, never overwrites init and closes after finality', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chronolog-test-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const args = ['--manifest', join(dir, 'manifest'), '--lock', join(dir, 'lock'), '--store', join(dir, 'cache')]
  const init = ['env', 'init', '--preset', 'minimal', ...args]
  await runCli(init)
  await assert.rejects(runCli(init), /EEXIST/)
  const lock = await runCli(['env', 'lock', ...args])
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'lock'))), lock)
  let closed = false
  const cas = store()
  const owner = {
    openSession: async () => ({
      app: {
        query: async () => ({ envRevision: 0, packages: {} }), cas,
        submit: async ({ content }) => {
          assert.deepEqual(content, [parseCasRef(lock.packages.jq.ref)])
          assert.ok(await cas.get(content[0]))
          return { finalized: async () => { assert.equal(closed, false); return { outcome: 'accepted' } } }
        },
      },
      close: () => { closed = true },
    }),
  }
  assert.equal((await runCli(['env', 'apply', ...args], owner)).installed.length, 1)
  assert.equal(closed, true)
})

test('CLI resolves trust and execution policies without changing unconfigured presets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chronolog-policies-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const path = join(dir, 'manifest')
  const args = ['--manifest', path, '--lock', join(dir, 'lock'), '--store', join(dir, 'cache')]
  const init = ['env', 'init', '--preset', 'minimal', ...args]
  const inspect = () => runCli(['pkg', 'policy', ...args], { openSession: () => assert.fail('policy needs no session') })
  await runCli(init)
  assert.equal(await readFile(path, 'utf8'), JSON.stringify(ENV_PRESETS.minimal, null, 2) + '\n')
  assert.deepEqual(await inspect(), { mode: 'reproducible-quorum', k: 2 })
  assert.ok(!Object.hasOwn(await runCli(['env', 'lock', ...args]), 'trustPolicy'))
  await rm(path)
  await assert.rejects(runCli([...init, '--trust-policy', 'anything']), /TRUST_POLICY_INVALID/)
  await assert.rejects(runCli([...init, '--execution-policy', 'remote']), /EINVAL/)
  await runCli([...init, '--trust-policy', 'signed-channel', '--execution-policy', 'linux-arm64'])
  assert.deepEqual(JSON.parse(await readFile(path)), {
    ...ENV_PRESETS.minimal, trustPolicy: 'signed-channel', executionBackend: 'linux-arm64',
  })
  const lock = await runCli(['env', 'lock', ...args])
  assert.deepEqual(lock.trustPolicy, { mode: 'signed-channel', channels: [] })
  assert.deepEqual(await inspect(), lock.trustPolicy)
  assert.equal(lock.policy.env.CHRONOLOG_EXECUTION_BACKEND, 'linux-arm64')
})

test('lockEnv normalizes declared trust before resolving packages', async () => {
  const lock = trustPolicy => lockEnv({ format, trustPolicy })
  assert.deepEqual((await lock('reproducible-quorum')).trustPolicy, { mode: 'reproducible-quorum', k: 2 })
  const channel = { logId: 'core', publisher: 'pub' }
  assert.deepEqual((await lock({ mode: 'signed-channel', channels: [channel] })).trustPolicy,
    { mode: 'signed-channel', channels: [{ ...channel, topic: 'packages' }] })
  for (const [trustPolicy, message] of [[null, 'TRUST_POLICY_INVALID'], ['invalid', 'TRUST_POLICY_INVALID'],
    [{ mode: 'reproducible-quorum', k: 0 }, 'TRUST_QUORUM_INVALID'],
    [{ mode: 'signed-channel', channels: [{}] }, 'TRUST_CHANNEL_INVALID']]) {
    await assert.rejects(lockEnv({ format, trustPolicy, packages: { bad: 'starter:unknown' } }), { message },
      'invalid trust must fail before package resolution')
  }
})

test('resolve unrevoked range with provenance and count each trusted auditor once', async () => {
  const cas = store()
  const { ref } = await importLibraryTreeToCas(cas, { name: 'lib', files: { module: '1' } })
  const drvRef = 'cas:sha256-' + 'd'.repeat(64)
  const audit = { kind: 'audit', verdict: 'approved', signer: 'a', drvRef }
  const runtime = 'wasi-proc-v3'
  let syncs = 0
  const app = {
    logId: 'log:core', cas, sync: async () => { syncs++ },
    query: async (topic, { query, arguments: { name, version } }) => {
      if (query === 'versions') return ['1.0.0', '1.10.0', '1.2.9', '1.9.0', '2.0.0'].map(v =>
        ({ version: v, runtime, name, pkgRef: ref, drvRef, revoked: v === '1.10.0' }))
      return { name, version, publisher: 'p', runtime, pkgRef: ref, drvRef, attestations: [audit, audit] }
    },
  }
  const channel = { name: 'core', logId: app.logId, publisher: 'p', auditors: ['a'], auditQuorum: 1 }
  const manifest = { format, channels: [channel], packages: { lib: 'lib@^1', lib2: 'core:lib@^1' } }
  const options = { cas: store(), channels: { core: app } }
  const result = await lockEnv(manifest, options)
  assert.equal(syncs, 1)
  assert.equal(result.packages.lib.version, '1.9.0')
  assert.equal(result.packages.lib.drvRef, drvRef)
  assert.deepEqual(result.packages.lib.auditors, ['a'])
  channel.auditQuorum = 2
  await assert.rejects(lockEnv(manifest, options), /ENV_AUDIT_QUORUM/)
  channel.logId = 'other'
  await assert.rejects(lockEnv(manifest, options), /ENV_LOG_MISMATCH/)
})

test('npm chooses compatible stable releases, verifies tarball SRI and ignores scripts', async () => {
  const tar = pack()
  const name = '@scope/lib'
  const version = '1.2.3'
  tar.entry({ name: 'package/package.json' }, JSON.stringify({ name, version, scripts: { install: 'exit 1' } }))
  tar.entry({ name: 'package/index.mjs' }, 'export default 42')
  tar.finalize()
  const parts = []
  for await (const chunk of tar) parts.push(chunk)
  const archive = gzipSync(Buffer.concat(parts))
  const dist = { tarball: 'https://registry.npmjs.org/lib.tgz', integrity: 'sha512-' + createHash('sha512').update(archive).digest('base64') }
  const fetchFn = async url => url === dist.tarball ? new Response(archive) : Response.json({ versions: { [version]: { dist }, '2.0.0': {} } })
  const manifest = { format, libraries: { npm: { [name]: '^1' } } }
  const result = await lockEnv(manifest, { cas: store(), fetchFn })
  assert.equal(result.packages['scope-lib'].version, version)
  assert.equal(result.packages['scope-lib'].integrity, dist.integrity)
  assert.deepEqual(JSON.parse(result.policy.env.CHRONOLOG_JS_MODULES), { '@scope/lib': '/pkg/scope-lib/lib/index.mjs' })
  dist.integrity = 'sha512-aaaa'
  await assert.rejects(lockEnv(manifest, { cas: store(), fetchFn }), /NPM_INTEGRITY_MISMATCH/)
})

test('inferred library paths retain the configured environment and ceilings', async () => {
  const { diffEnv } = await import('../packages/wasm-os/src/converge.mjs')
  const policy = { writes: [], maxFuel: 100, env: { LANG: 'C' } }
  const app = { query: async () => ({ envRevision: 1, policy }) }
  await assert.rejects(lockEnv({ format, egress: { mode: 'outbox', allow: ['example.com'] } }, { cas: store() }), /ENV_EGRESS_REMOVED/)
  const lock = await lockEnv({ format, libraries: {} }, { cas: store() })
  lock.policy = { env: { PYTHONPATH: '/pkg/example/lib' } }
  lock.mergePolicy = true
  const diff = await diffEnv(app, { lock })
  assert.deepEqual(diff.updates[0].input.policy, { ...policy, env: { ...policy.env, ...lock.policy.env } })
})

test('host-only OCI routes preserve content and lock provenance for both import and lock', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chronolog-mirror-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  const wasm = Buffer.from('0061736d01000000', 'hex')
  const layer = { digest: digest(wasm), size: wasm.length, mediaType: 'application/wasm' }
  const bytes = JSON.stringify({ schemaVersion: 2, layers: [layer] })
  const source = 'public.example/team/tool'
  const spec = 'oci://' + source + '@' + digest(bytes)
  const manifest = { format, packages: { tool: spec } }
  const reply = url => new Response(url.includes('/manifests/') ? bytes : wasm)
  const direct = await lockEnv(manifest, { cas: store(), fetchFn: reply })
  const base = 'https://mirror.example:8443/v2/cache/team/tool'
  const requests = []
  const route = {
    repository: 'mirror.example:8443/cache/team/tool',
    fetchFn: async (url, init) => {
      assert.equal(init.redirect, 'error')
      requests.push(url)
      return reply(url)
    },
  }
  const ociMirrors = new Map([[source, route]])
  const host = { openSession: async () => ({ ociMirrors }) }
  const args = ['pkg', 'import', spec, '--name', 'tool', '--store', join(dir, 'cache')]
  assert.deepEqual(await runCli(args, host), direct.packages.tool)
  assert.deepEqual(requests, [base + '/manifests/' + digest(bytes), base + '/blobs/' + layer.digest])
  const lock = opts => lockEnv({ ...manifest, ociMirrors: {} }, {
    cas: store(), ociMirrors, fetchFn: () => assert.fail('unexpected origin request'), ...opts,
  })
  assert.deepEqual(await lock(), direct)
  await assert.rejects(lock({ ociMirrors: new Map() }), /OCI_MIRROR_MISSING/)
  route.fetchFn = () => new Response('{}')
  await assert.rejects(lock(), /OCI_MANIFEST_DIGEST_MISMATCH/)
  route.fetchFn = url => url.includes('/manifests/') ? reply(url) : new Response(new Uint8Array(wasm.length))
  await assert.rejects(lock(), /OCI_DIGEST_MISMATCH/)
  for (const invalid of ['http://test.example/team/tool', 'example.org/a:latest', 'example.org/../a', 'example.org/a?x']) {
    route.repository = invalid
    await assert.rejects(lock(), /OCI_MIRROR_INVALID/)
  }
})

test('channel ranges recheck the selected package and derivation across registry pages', async () => {
  const cas = store()
  const { ref: pkgRef } = await importLibraryTreeToCas(cas, { name: 'lib', files: { module: '1' } })
  const drvRef = 'cas:sha256-' + 'd'.repeat(64)
  const release = { name: 'lib', version: '1.999.0', pkgRef, drvRef, runtime: 'wasi-proc-v3', publisher: 'p' }
  const versions = [...Array.from({ length: 100 }, (_, i) => '1.' + i + '.0'), release.version].sort()
  const manifest = { format, packages: { lib: 'core:lib@^1' } }
  const lock = entry => lockEnv(manifest, {
    cas: store(),
    channels: { core: { cas, query: async (topic, { query, arguments: args }) => {
      if (query === 'versions') return versions.filter(v => v > args.after).slice(0, args.limit)
        .map(version => ({ ...release, version, revoked: false }))
      assert.equal(args.version, release.version)
      return entry
    } } },
  })
  assert.equal((await lock(release)).packages.lib.ref, pkgRef)
  await assert.rejects(lock(null), /ENV_RELEASE_MISMATCH/)
  await assert.rejects(lock({ ...release, pkgRef: drvRef }), /ENV_RELEASE_MISMATCH/)
  await assert.rejects(lock({ ...release, drvRef: null }), /ENV_RELEASE_MISMATCH/)
})

test('OCI command with a library rejects a modified or duplicate sysroot', async () => {
  const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  const wasm = Buffer.from('0061736d01000000', 'hex')
  const archive = Buffer.from('invalid')
  const bin = { digest: digest(wasm), size: wasm.length, mediaType: 'application/vnd.wasm.content.layer.v1+wasm' }
  const lib = { digest: digest('content'), size: archive.length, mediaType: 'application/vnd.chronolog.library.v1+zip' }
  const layers = [bin, lib]
  const request = () => lockEnv({ format, packages: { cc: 'oci://mirror.example/core/cc:1' } }, {
    cas: store(), fetchFn: url => new Response(url.includes('/manifests/') ? JSON.stringify({ schemaVersion: 2, layers })
      : url.endsWith(bin.digest) ? wasm : archive),
  })
  await assert.rejects(request(), /OCI_LIBRARY_DIGEST_MISMATCH/)
  layers.push(lib)
  await assert.rejects(request(), /OCI_LIBRARY_INVALID/)
})

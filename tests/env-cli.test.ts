// SPDX-License-Identifier: MIT
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import { ENV_MANIFEST_FORMAT as format, lockEnv, importLibraryTreeToCas } from '../packages/wasm-os/src/env.ts'
import { nixInstalled } from '../packages/wasm-os/src/nix/nix.ts'
import { ownedTempDir } from './temp-dir.ts'
import { present } from './present.ts'
import type { OsApp } from '../packages/wasm-os/src/shapes.ts'

const store = () => new ContentAddressedStore({ store: new MemoryBytesStore() })

test('CLI init never overwrites a manifest, and its execution policy reaches the lock', async t => {
  const dir = ownedTempDir('chronolog-policies-')
  t.after(() => rm(dir, { force: true, recursive: true }))
  const args = ['--manifest', join(dir, 'manifest'), '--lock', join(dir, 'lock'), '--store', join(dir, 'cache')]
  const init = ['env', 'init', '--preset', 'minimal', ...args]
  await assert.rejects(runCli([...init, '--execution-policy', 'linux-arm64']), /EINVAL/)
  await runCli([...init, '--execution-policy', 'wasm-only'])
  await assert.rejects(runCli(init), /EEXIST/)
  const lock = await runCli(['env', 'lock', ...args]) as { policy: { env: Record<string, string> } }
  assert.equal(lock.policy.env.CHRONOLOG_EXECUTION_BACKEND, 'wasm-only')
})

test('resolve unrevoked range with provenance and count each trusted auditor once', async () => {
  const cas = store()
  const { ref } = await importLibraryTreeToCas(cas, { name: 'lib', files: { module: '1' } })
  const drvRef = 'cas:sha256-' + 'd'.repeat(64)
  const audit = { kind: 'audit', verdict: 'approved', signer: 'a', drvRef }
  const runtime = 'wasi-proc-v3'
  const publisher = 'e'.repeat(64)
  let syncs = 0
  const app = {
    logId: 'log:core', cas, sync: async () => { syncs++ },
    query: async (_topic: string, { query, arguments: { name, version } }: { query: string, arguments: { name: string, version?: string } }) => {
      if (query === 'versions') return ['1.0.0', '1.10.0', '1.2.9', '1.9.0', '2.0.0'].map(v =>
        ({ version: v, runtime, name, pkgRef: ref, drvRef, revoked: v === '1.10.0' }))
      return { name, version, publisher, runtime, pkgRef: ref, drvRef, attestations: [audit, audit] }
    },
  }
  const channel = { name: 'core', logId: app.logId, publisher, auditors: ['a'], auditQuorum: 1 }
  const manifest = { format, channels: [channel], packages: { lib: 'lib@^1', lib2: 'core:lib@^1' } }
  const options = { cas: store(), channels: { core: app as unknown as import('../packages/wasm-os/src/shapes.ts').OsApp } }
  const result = await lockEnv(manifest, options)
  assert.equal(syncs, 1)
  const lib = present(result.packages.lib)
  assert.equal(lib.version, '1.9.0')
  assert.equal(lib.drvRef, drvRef)
  assert.deepEqual(lib.auditors, ['a'])
  channel.auditQuorum = 2
  await assert.rejects(lockEnv(manifest, options), /ENV_AUDIT_QUORUM/)
  channel.logId = 'other'
  await assert.rejects(lockEnv(manifest, options), /ENV_LOG_MISMATCH/)
})

test('inferred library paths retain the configured environment and ceilings', async () => {
  const { diffEnv } = await import('../packages/wasm-os/src/converge.ts')
  const policy = { writes: [], maxFuel: 100, env: { LANG: 'C' } }
  const app = { query: async () => ({ envRevision: 1, policy }) } as unknown as OsApp
  const lock = await lockEnv({ format, libraries: {} }, { cas: store() })
  lock.policy = { env: { PYTHONPATH: '/pkg/example/lib' } }
  lock.mergePolicy = true
  const diff = await diffEnv(app, { lock })
  assert.deepEqual(present(diff.updates[0]).input.policy, { ...policy, env: { ...policy.env, ...lock.policy.env } })
})

test('host-only OCI routes preserve content and lock provenance for both import and lock', async t => {
  const dir = ownedTempDir('chronolog-mirror-')
  t.after(() => rm(dir, { force: true, recursive: true }))
  const digest = (bytes: Uint8Array | string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  const wasm = Buffer.from('0061736d01000000', 'hex')
  const layer = { digest: digest(wasm), size: wasm.length, mediaType: 'application/wasm' }
  const bytes = JSON.stringify({ schemaVersion: 2, layers: [layer] })
  const source = 'public.example/team/tool'
  const spec = 'oci://' + source + '@' + digest(bytes)
  const manifest = { format, packages: { tool: spec } }
  const reply = async (url: string) => new Response(url.includes('/manifests/') ? bytes : wasm)
  const direct = await lockEnv(manifest, { cas: store(), fetchFn: (url: string | URL | Request) => reply(String(url)) })
  const base = 'https://mirror.example:8443/v2/cache/team/tool'
  const requests: string[] = []
  const route: { repository: string, fetchFn: (url: string, init?: RequestInit) => Response | Promise<Response> } = {
    repository: 'mirror.example:8443/cache/team/tool',
    fetchFn: async (url, init) => {
      assert.equal(init?.redirect, 'error')
      requests.push(url)
      return reply(url)
    },
  }
  const ociMirrors = new Map([[source, route]]) as unknown as import('../packages/wasm-os/src/env.ts').LockEnvOptions['ociMirrors']
  const host = { openSession: async () => ({ ociMirrors } as unknown as import('../packages/wasm-os/src/shapes.ts').Session) }
  const args = ['pkg', 'import', spec, '--name', 'tool', '--store', join(dir, 'cache')]
  assert.deepEqual(await runCli(args, host), direct.packages.tool)
  assert.deepEqual(requests, [base + '/manifests/' + digest(bytes), base + '/blobs/' + layer.digest])
  const lock = (opts: Record<string, unknown> = {}) => lockEnv({ ...manifest, ociMirrors: {} } as unknown as import('../packages/wasm-os/src/env.ts').EnvManifest, {
    cas: store(), ociMirrors, fetchFn: () => assert.fail('unexpected origin request'), ...opts,
  })
  assert.deepEqual(await lock(), direct)
  await assert.rejects(lock({ ociMirrors: new Map() }), /OCI_MIRROR_MISSING/)
  route.fetchFn = () => new Response('{}')
  await assert.rejects(lock(), /OCI_MANIFEST_DIGEST_MISMATCH/)
  route.fetchFn = url => url.includes('/manifests/') ? reply(url) : new Response(new Uint8Array(wasm.length))
  await assert.rejects(lock(), /OCI_DIGEST_MISMATCH/)
})

test('channel ranges recheck the selected package and derivation across registry pages', async () => {
  const cas = store()
  const { ref: pkgRef } = await importLibraryTreeToCas(cas, { name: 'lib', files: { module: '1' } })
  const drvRef = 'cas:sha256-' + 'd'.repeat(64)
  const release = { name: 'lib', version: '1.999.0', pkgRef, drvRef, runtime: 'wasi-proc-v3', publisher: 'p' }
  const versions = [...Array.from({ length: 100 }, (_, i) => '1.' + i + '.0'), release.version].sort()
  const manifest = { format, packages: { lib: 'core:lib@^1' } }
  const lock = (entry: typeof release | null) => lockEnv(manifest, {
    cas: store(),
    channels: { core: { cas, query: async (_topic: string, { query, arguments: args }: { query: string, arguments: { after: string, limit: number, version?: string } }) => {
      if (query === 'versions') return versions.filter(v => v > args.after).slice(0, args.limit)
        .map(version => ({ ...release, version, revoked: false }))
      assert.equal(args.version, release.version)
      return entry
    } } },
  })
  assert.equal(present((await lock(release)).packages.lib).ref, pkgRef)
  await assert.rejects(lock(null), /ENV_RELEASE_MISMATCH/)
})

test('OCI command with a library rejects a modified or duplicate sysroot', async () => {
  const digest = (bytes: Uint8Array | string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  const wasm = Buffer.from('0061736d01000000', 'hex')
  const archive = Buffer.from('invalid')
  const bin = { digest: digest(wasm), size: wasm.length, mediaType: 'application/vnd.wasm.content.layer.v1+wasm' }
  const lib = { digest: digest('content'), size: archive.length, mediaType: 'application/vnd.chronolog.library.v1+zip' }
  const layers = [bin, lib]
  const request = () => lockEnv({ format, packages: { cc: 'oci://mirror.example/core/cc:1' } }, {
    cas: store(), fetchFn: async (url: string | URL | Request) => new Response(String(url).includes('/manifests/') ? JSON.stringify({ schemaVersion: 2, layers })
      : String(url).endsWith(bin.digest) ? wasm : archive),
  })
  await assert.rejects(request(), /OCI_LIBRARY_DIGEST_MISMATCH/)
})

test('CLI help lists zk prove --po2 and invalid session modules throw ENV_SESSION_INVALID consistently', async t => {
  const dir = ownedTempDir('chronolog-cli-session-')
  t.after(() => rm(dir, { force: true, recursive: true }))
  const helpText = await runCli(['--help'])
  assert.match(String(helpText), /chronolog zk prove[\s\S]*\[--po2 N\]/u)
  const badSession = join(dir, 'bad-session.mjs')
  await writeFile(badSession, 'export const openSession = null\n')
  await assert.rejects(runCli(['env', 'diff', '--session', badSession]), /ENV_SESSION_INVALID/u)
  const expectedPkgError = (await nixInstalled()) ? /ENV_SESSION_INVALID/u : /NIX_REQUIRED/u
  await assert.rejects(
    runCli(['pkg', 'attest', 'hello', '--channel', 'core', '--session', badSession]),
    expectedPkgError,
  )
})

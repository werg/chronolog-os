// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef } from '@chronolog/peer-session/kernel'
import { createBytesStoreCasMirrorStore, createCasMirrorClient, createCasMirrorHandler } from '@chronolog/peer-session/mirror'
import { presets, publishCore } from '../packages/core/publish.ts'
import { putWasiToolPackage, createPackageRegistry } from '../packages/wasm-os/src/registry.ts'
import { resolveCoreLock, verifyCoreLock } from '../packages/wasm-os/src/core.ts'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import { osSettlement } from '../packages/wasm-os/src/os-browser.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { tempDir } from './temp-dir.ts'

test('Core signs exact preset locks, mirrors shared nodes once and checks trust and revocation', { timeout: 90000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'core',
    domains: [{ domain: 'registry', isDefaultDomain: true, topics: ['packages'] }],
  })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  t.after(() => app.close())
  await app.sync()
  await createPackageRegistry(app)
  const releases = ({} as Record<string, { ref: string, version: string }>)
  const wasmBytes = await readFile(new URL('../packages/wasm-os-tools/artifacts/jq.wasm', import.meta.url))
  for (const name of presets.web) {
    const version = name === 'biome' ? '25.0' : '1.0.0'
    const { ref } = await putWasiToolPackage(app.cas, { name, version, wasmBytes })
    releases[name] = { ref, version }
  }
  await assert.rejects(publishCore(app, { releases }), /CORE_PACKAGE_MISSING/)
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const handler = createCasMirrorHandler({
    store: createBytesStoreCasMirrorStore(new MemoryBytesStore()), allowWrites: true,
  })
  let downloads = 0
  const client = createCasMirrorClient('https://mirror.example', {
    fetch(url, init) {
      const request = new Request(url, init)
      if (request.method === 'GET') downloads++
      return handler(request)
    },
  })
  const seen = new Set()
  // A mirror can accept the batch and then fail to serve a descendant.
  // This must fail before any new registry entry is published.
  await assert.rejects(publishCore(app, {
    releases, selected: ['web'], mirror: { pushSubgraph: async () => true, fetchNode: async () => null },
  }), /CORE_MIRROR_READBACK_FAILED/)
  const mirror = { fetchNode: client.fetchNode, async pushSubgraph(root: string, nodes: { hash: string, bytes: Uint8Array }[]) {
    assert.equal(root, present(nodes[0]).hash)
    for (const { hash, bytes } of nodes) {
      assert.equal(seen.has(hash), false)
      seen.add(hash)
      await cas.putRaw(hash, bytes, 'public')
    }
    return client.pushSubgraph(root, nodes)
  } }
  const { locks, published } = await publishCore(app, { releases, mirror, selected: ['web'] })
  assert.deepEqual(published, presets.web)
  assert.equal(downloads, seen.size)
  downloads = 0
  const webLock = present(locks.web)
  assert.equal(present(webLock.lock.packages.biome).version, '25.0')
  assert.ok(await cas.get(parseCasRef(present(webLock.lock.packages.js).ref), 'public'))
  assert.deepEqual((await publishCore(app, { releases, selected: ['web'] })).published, [])
  const core = { app, locks, publisher: app.publicKeyHex, logId: app.logId, preset: 'web' }
  const empty = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
  const replica = {
    ...core, cas: empty(), mirror: client,
    app: { session: app.session, logId: app.logId, cas: empty(), caughtUp: () => app.caughtUp() },
  }
  await assert.rejects(resolveCoreLock(webLock, {
    ...replica, cas: empty(), mirror: { fetchNode: async hash => ({ hash, bytes: new Uint8Array([0]) }) },
  }), /HASH|DIGEST|MISMATCH/)
  assert.deepEqual(await resolveCoreLock(webLock, replica), webLock.lock)
  assert.equal(downloads, seen.size)
  assert.deepEqual(await resolveCoreLock(webLock, replica), webLock.lock)
  assert.equal(downloads, seen.size)
  assert.throws(() => verifyCoreLock(webLock, { ...core, logId: 'elsewhere' }), /UNTRUSTED/)
  const changed = structuredClone(webLock)
  delete changed.lock.packages.jq
  assert.throws(() => verifyCoreLock(changed, core), /UNTRUSTED/)
  const dir = tempDir(t, 'core-')
  const args = ['--manifest', join(dir, 'env'), '--lock', join(dir, 'lock'), '--store', join(dir, 'cas')]
  await runCli(['env', 'init', '--preset', 'web', '--channel', 'core', ...args])
  await assert.rejects(runCli(['env', 'lock', ...args]), /CORE_CHANNEL_REQUIRED/)
  const actual = await runCli(['env', 'lock', ...args], { openSession: () => ({ core }) })
  assert.deepEqual(actual, webLock.lock)
  // Even when only the portable lock survives, do not fall back to unsigned installation.
  await rm(join(dir, 'env'))
  await assert.rejects(runCli(['env', 'apply', ...args], { openSession: () => ({ app }) }), /CORE_CHANNEL_REQUIRED/)
  const modified = structuredClone(actual)
  Reflect.deleteProperty(modified, 'corePreset')
  delete modified.packages.js
  await writeFile(join(dir, 'lock'), JSON.stringify(modified))
  await assert.rejects(runCli(['env', 'apply', ...args], {
    openSession: () => ({ app, core: { ...core, requiredPreset: 'web' } }),
  }), /CORE_GRAPH_CHANGED/)
  await writeFile(join(dir, 'lock'), JSON.stringify(actual))
  const op = await app.submit({ updates: [{
    topic: 'packages', command: 'revoke', input: { command: 'revoke', arguments: { name: 'js', version: '1.0.0' } },
  }] })
  await app.sync()
  assert.equal((await op.materialized()).outcome, 'accepted')
  await assert.rejects(runCli(['env', 'apply', ...args], {
    openSession: () => ({ app, core }),
  }), /REVOKED|NOT_FOUND/)
  await assert.rejects(resolveCoreLock(webLock, { ...core, cas }), /REVOKED|NOT_FOUND/)
})

test('Core publishes a full release: every one of 44 packages stays here and is confirmed', { timeout: 90000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  // A notary that votes at once closes the time of writes still on their way, as it does for a release's large packages
  const genesis = await createLog(host, { finality: osSettlement(host.info(), { quietMs: 0, intervalMs: 1 }), creator: identity, creatorAccountId: 'core',
    domains: [{ domain: 'registry', isDefaultDomain: true, topics: ['packages'] }] })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  t.after(() => app.close())
  await app.sync()
  await createPackageRegistry(app)
  const releases = ({} as Record<string, { ref: string, version: string }>)
  const wasmBytes = await readFile(new URL('../packages/wasm-os-tools/artifacts/jq.wasm', import.meta.url))
  for (const name of [...presets.web, ...Array.from({ length: 44 - presets.web.length }, (_, i) => `extra-${i}`)]) {
    const { ref } = await putWasiToolPackage(app.cas, { name, version: '1.0.0', wasmBytes })
    releases[name] = { ref, version: '1.0.0' }
  }
  const { locks, settlement } = await publishCore(app, { releases, selected: ['web'] })
  assert.deepEqual(Object.keys(present(locks.web).lock.packages).sort(), [...presets.web].sort())
  await app.sync()
  const missing: string[] = []
  for (const name of Object.keys(releases)) {
    if (!await app.query('packages', { query: 'resolve', arguments: { name, version: '1.0.0' } })) missing.push(name)
  }
  assert.deepEqual(missing, [])
  assert.deepEqual((await settlement).filter(result => result.status !== 'confirmed'), [])
})

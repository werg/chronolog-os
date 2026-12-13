// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef } from '@chronolog/peer-session/kernel'
import { createBytesStoreCasMirrorStore, createCasMirrorClient, createCasMirrorHandler } from '@chronolog/peer-session/mirror'
import { presets, publishCore } from '../packages/core/publish.mjs'
import { putWasiToolPackage, createPackageRegistry } from '../packages/wasm-os/src/registry.mjs'
import { resolveCoreLock, verifyCoreLock } from '../packages/wasm-os/src/core.mjs'
import { runCli } from '../packages/wasm-os/src/cli.mjs'
import { quickSettlement } from './helpers.mjs'

test('Core signs exact preset locks, mirrors shared nodes once and checks trust and revocation', { timeout: 90000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'core' })
  const genesis = await createLog(host, { settlement: quickSettlement(host),
    creator: identity,
    domains: [{ domain: 'registry', label: 'public', isDefaultDomain: true, topics: ['packages'] }],
  })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  t.after(() => app.close())
  await app.sync()
  await createPackageRegistry(app)
  const releases = {}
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
  for (const fetchNode of [async () => null, async hash => ({ hash, bytes: new Uint8Array([1]) })]) {
    await assert.rejects(publishCore(app, {
      releases, selected: ['web'], mirror: { pushSubgraph: async () => true, fetchNode },
    }), /CORE_MIRROR_READBACK_FAILED/)
  }
  const mirror = { fetchNode: client.fetchNode, async pushSubgraph(root, nodes) {
    assert.equal(root, nodes[0].hash)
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
  assert.equal(locks.web.lock.packages.biome.version, '25.0')
  assert.ok(await cas.get(parseCasRef(locks.web.lock.packages.js.ref), 'public'))
  assert.deepEqual((await publishCore(app, { releases, selected: ['web'] })).published, [])
  const core = { app, locks, publisher: app.publicKeyHex, logId: app.logId, preset: 'web' }
  const empty = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
  const replica = {
    ...core, cas: empty(), mirror: client,
    app: { session: app.session, logId: app.logId, cas: empty(), sync: () => app.sync() },
  }
  await assert.rejects(resolveCoreLock(locks.web, {
    ...replica, cas: empty(), mirror: { fetchNode: async hash => ({ hash, bytes: new Uint8Array([0]) }) },
  }), /HASH|DIGEST|MISMATCH/)
  assert.deepEqual(await resolveCoreLock(locks.web, replica), locks.web.lock)
  assert.equal(downloads, seen.size)
  assert.deepEqual(await resolveCoreLock(locks.web, replica), locks.web.lock)
  assert.equal(downloads, seen.size)
  assert.throws(() => verifyCoreLock(locks.web, { ...core, logId: 'elsewhere' }), /UNTRUSTED/)
  const changed = structuredClone(locks.web)
  delete changed.lock.packages.jq
  assert.throws(() => verifyCoreLock(changed, core), /UNTRUSTED/)
  const dir = await mkdtemp(join(tmpdir(), 'core-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const args = ['--manifest', join(dir, 'env'), '--lock', join(dir, 'lock'), '--store', join(dir, 'cas')]
  await runCli(['env', 'init', '--preset', 'web', '--channel', 'core', ...args])
  await assert.rejects(runCli(['env', 'lock', ...args]), /CORE_CHANNEL_REQUIRED/)
  const actual = await runCli(['env', 'lock', ...args], { openSession: () => ({ core }) })
  assert.deepEqual(actual, locks.web.lock)
  // Even when only the portable lock survives, do not fall back to unsigned installation.
  await rm(join(dir, 'env'))
  await assert.rejects(runCli(['env', 'apply', ...args], { openSession: () => ({ app }) }), /CORE_CHANNEL_REQUIRED/)
  const modified = structuredClone(actual)
  delete modified.corePreset
  delete modified.packages.js
  await writeFile(join(dir, 'lock'), JSON.stringify(modified))
  await assert.rejects(runCli(['env', 'apply', ...args], {
    openSession: () => ({ app, core: { ...core, requiredPreset: 'web' } }),
  }), /CORE_GRAPH_CHANGED/)
  await writeFile(join(dir, 'lock'), JSON.stringify(actual))
  const op = await app.submit({ domain: 'registry', updates: [{
    topic: 'packages', command: 'revoke', input: { command: 'revoke', arguments: { name: 'js', version: '1.0.0' } },
  }] })
  await app.sync()
  assert.equal((await op.materialized()).outcome, 'accepted')
  await assert.rejects(runCli(['env', 'apply', ...args], {
    openSession: () => ({ app, core }),
  }), /REVOKED|NOT_FOUND/)
  await assert.rejects(resolveCoreLock(locks.web, { ...core, cas }), /REVOKED|NOT_FOUND/)
})

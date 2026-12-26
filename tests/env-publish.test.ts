// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import { lockEnv, ENV_MANIFEST_FORMAT as format } from '../packages/wasm-os/src/env.ts'
import { createPackageRegistry, publishLockedStarter, publishOperationId } from '../packages/wasm-os/src/registry.ts'
import type { PublicationSettlement } from '../packages/wasm-os/src/registry.ts'
import { osSettlement } from '../packages/wasm-os/src/os-browser.ts'
import { quickSettlement, TEST_QUIET_MS } from './helpers.ts'
import { ownedTempDir } from './temp-dir.ts'
import { present } from './present.ts'

test('publish reproduces a reviewed starter in a signed channel and refuses drift, conflicts and revocations', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const domain = 'tools'
  const topic = 'releases'
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'maintainer',
    domains: [{ domain, isDefaultDomain: true, topics: [topic] }],
  })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  t.after(() => app.close())
  await app.sync()
  await createPackageRegistry(app, { domain, topic })
  const dir = ownedTempDir('chronolog-channel-')
  t.after(() => rm(dir, { force: true, recursive: true }))
  const file = join(dir, 'reviewed.lock.json')
  const newCas = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
  const name = 'filter'
  const prepare = (source: string) => lockEnv({ format, packages: { [name]: source } }, { cas: newCas() })
  const lock = await prepare('starter:jq')
  const { ref, version } = present(lock.packages[name])
  const publish = (lock: Parameters<typeof publishLockedStarter>[1]['lock']) => publishLockedStarter(app, { name, topic, lock })
  await assert.rejects(publish({ ...lock, packages: { [name]: { ...present(lock.packages[name]), version: '9.0.0' } } }), /STARTER_MISMATCH/)
  await writeFile(file, JSON.stringify(lock))
  const channels = { core: { app, topic } }
  const owner = { openSession: async () => ({ channels } as unknown as import('../packages/wasm-os/src/shapes.ts').Session) }
  const args = ['pkg', 'publish', '--channel', 'core', '--name', name, '--lock', file]
  const result = await runCli(args, owner)
  assert.deepEqual(result, { changed: true, logId: app.logId, publisher: app.id, topic, name, version, ref })
  assert.deepEqual(await runCli(args, owner), { ...result, changed: false })
  const installed = await lockEnv({
    format, packages: { filter: 'core:filter@' + version },
    channels: [{ name: 'core', logId: app.logId, publisher: app.publicKeyHex }],
  }, { channels, cas: newCas() })
  assert.equal(present(installed.packages.filter).ref, ref)
  await assert.rejects(publish(await prepare('starter:js')), /REGISTRY_VERSION_CONFLICT/)
  const op = await app.submit({ updates: [{
    topic, command: 'revoke', input: { command: 'revoke', arguments: { name, version } },
  }] })
  await app.sync()
  assert.equal((await op.finalized()).outcome, 'accepted')
  await assert.rejects(publish(lock), /REGISTRY_PACKAGE_REVOKED/)
})

test('a publish returns at once as pending and usable; a re-run continues its own write and the log confirms it', { timeout: 60_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const domain = 'tools'
  const topic = 'releases'
  // The serverless alternative: the owner's own device signs (no service key), with the test window.
  const settlement = osSettlement(null, { quietMs: TEST_QUIET_MS, intervalMs: TEST_QUIET_MS })
  const genesis = await createLog(host, { finality: settlement,
    creator: identity, creatorAccountId: 'maintainer',
    domains: [{ domain, isDefaultDomain: true, topics: [topic] }],
  })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  t.after(() => app.close())
  await app.sync()
  await createPackageRegistry(app, { domain, topic })
  const name = 'filter'
  const lock = await lockEnv({ format, packages: { [name]: 'starter:jq' } }, { cas: new ContentAddressedStore({ store: new MemoryBytesStore() }) })
  const { ref, version } = present(lock.packages[name])
  const operationId = publishOperationId({ topic, name, version: present(version), pkgRef: ref })

  // Nothing waits for finality: the publish returns as soon as this device folds the claim, pending,
  // and the release already resolves here.
  const settled: PublicationSettlement[] = []
  const published = await publishLockedStarter(app, { name, topic, lock, onSettled: result => settled.push(result) })
  const queued = present(await app.operations.get(operationId))
  assert.equal((await queued.inspect()).finalized, false, 'a publish must not wait for finality')
  assert.equal(published.status, 'pending', 'an unsettled claim must show as pending')
  assert.equal(published.changed, true)
  const local = await app.query(topic, { query: 'resolve', arguments: { name, version } })
  assert.equal(local?.pkgRef, ref, 'a pending release must be usable at once')

  // Offline, a re-run returns at once as well: it continues the same write (one fact).
  app.setOnline(false)
  const again = await publishLockedStarter(app, { name, topic, lock })
  assert.equal(again.status, 'pending')
  assert.equal(again.changed, false)
  app.setOnline(true)
  await app.sync()
  const [first, second] = await Promise.all([published.settlement, again.settlement])
  assert.equal(first.status, 'confirmed', 'the log must confirm an uncontested claim')
  assert.equal(second.status, 'confirmed')
  assert.equal(present(first.release).pkgRef, ref)
  assert.deepEqual(settled.map(r => r.status), ['confirmed'], 'onSettled reports the outcome once')
  assert.equal((await queued.inspect()).finalized, true)
  const final = await app.session.queryFinal(domain, topic, { query: 'resolve', arguments: { name, version } }) as { kind: string, value: { pkgRef: string } }
  assert.equal(final.kind, 'final')
  assert.equal(final.value.pkgRef, ref)
  const publishes = (await app.history({ topics: [topic] })).commands.filter(c => c.parts?.some(p => p.command === 'publish'))
  assert.equal(publishes.length, 1, 'the re-run must not publish a second fact')
})

test('two publishers racing for one name: the earlier claim in the log wins it on every replica, the other learns who took it', { timeout: 60_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const owner = createLogIdentity()
  const rival = createLogIdentity()
  const domain = 'tools'
  const topic = 'releases'
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: owner, creatorAccountId: 'maintainer',
    domains: [{ domain, isDefaultDomain: true, topics: [topic] }] })
  const open = async (identity: ReturnType<typeof createLogIdentity>) => {
    const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const a = await open(owner)
  await createPackageRegistry(a, { domain, topic })
  await a.admitMember({ principalHex: rival.publicKeyHex, role: 'writer', accountId: 'rival' })
  await a.sync()
  const b = await open(rival)
  const lockOf = (source: string) => lockEnv({ format, packages: { filter: source } }, { cas: new ContentAddressedStore({ store: new MemoryBytesStore() }) })
  const mine = await lockOf('starter:jq')
  const theirs = await lockOf('starter:jq')
  // Neither sees the other's claim: both are pending and usable on their own replica.
  a.setOnline(false)
  b.setOnline(false)
  const claimA = await publishLockedStarter(a, { name: 'filter', topic, lock: mine })
  const claimB = await publishLockedStarter(b, { name: 'filter', topic, lock: theirs })
  assert.deepEqual([claimA.status, claimB.status], ['pending', 'pending'])
  a.setOnline(true)
  await a.sync()
  b.setOnline(true)
  await b.sync()
  const [outA, outB] = await Promise.all([claimA.settlement, claimB.settlement])
  const outcomes = [outA.status, outB.status].sort()
  assert.deepEqual(outcomes, ['confirmed', 'taken'], 'exactly one racing claim must win the name')
  const [winner, loser] = outA.status === 'confirmed' ? [a, outB] : [b, outA]
  assert.equal((loser as { by?: string | null }).by, winner.id, 'the losing publisher must learn who took the name')
  for (const replica of [a, b]) {
    await replica.sync()
    const final = await replica.session.queryFinal(domain, topic, { query: 'resolve', arguments: { name: 'filter', version: claimA.version } }) as { kind: string, value: { publisher: string } }
    assert.equal(final.value.publisher, winner.id, 'every replica must agree on the winner')
  }
})

test('an OS log hosted by an anchoring service is notarized by it', { timeout: 60_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  // Finality does not wait for the owner: with the owner's device closed, a writer's release
  // becomes final from the service's anchors alone.
  const owner = createLogIdentity()
  const writer = createLogIdentity()
  const domain = 'tools'
  const topic = 'releases'
  const genesis = await createLog(host, { finality: osSettlement(host.info(), { quietMs: TEST_QUIET_MS, intervalMs: TEST_QUIET_MS }),
    creator: owner, creatorAccountId: 'maintainer', domains: [{ domain, isDefaultDomain: true, topics: [topic] }] })
  const ownerApp = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  await ownerApp.sync()
  await createPackageRegistry(ownerApp, { domain, topic })
  await ownerApp.admitMember({ principalHex: writer.publicKeyHex, role: 'writer', accountId: 'writer' })
  await ownerApp.sync()
  await ownerApp.close()
  const app = await LogApplicationSession.open({ genesis, identity: writer, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  t.after(() => app.close())
  await app.sync()
  const lock = await lockEnv({ format, packages: { filter: 'starter:jq' } }, { cas: new ContentAddressedStore({ store: new MemoryBytesStore() }) })
  const result = await publishLockedStarter(app, { name: 'filter', topic, lock })
  assert.equal(result.publisher, app.id)
  assert.equal((await result.settlement).status, 'confirmed')
  const final = await app.session.queryFinal(domain, topic, { query: 'resolve', arguments: { name: 'filter', version: result.version } })
  assert.equal(final.kind, 'final', 'final with no owner or admin device online')
})

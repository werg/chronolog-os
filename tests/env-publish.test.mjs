// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity, settlementPolicyProblem } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { runCli } from '../packages/wasm-os/src/cli.mjs'
import { lockEnv, ENV_MANIFEST_FORMAT as format } from '../packages/wasm-os/src/env.mjs'
import { createPackageRegistry, publishLockedStarter, publishOperationId } from '../packages/wasm-os/src/registry.mjs'
import { OS_SETTLEMENT_WINDOW_MS, OWNER_SETTLEMENT, osSettlement } from '../packages/wasm-os/src/os-browser.mjs'
import { quickSettlement, TEST_SLACK_MS } from './helpers.mjs'

test('publish reproduces a reviewed starter in a signed channel and refuses drift, conflicts and revocations', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'maintainer' })
  const domain = 'tools'
  const topic = 'releases'
  const genesis = await createLog(host, { settlement: quickSettlement(host),
    creator: identity,
    domains: [{ domain, label: 'public', isDefaultDomain: true, topics: [topic] }],
  })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  t.after(() => app.close())
  await app.sync()
  await createPackageRegistry(app, { domain, topic })
  const dir = await mkdtemp(join(tmpdir(), 'chronolog-channel-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const file = join(dir, 'reviewed.lock.json')
  const newCas = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
  const name = 'filter'
  const prepare = source => lockEnv({ format, packages: { [name]: source } }, { cas: newCas() })
  const lock = await prepare('starter:jq')
  const { ref, version } = lock.packages[name]
  const publish = lock => publishLockedStarter(app, { name, topic, lock })
  await assert.rejects(publish({ ...lock, packages: { [name]: { ref, version, source: 'npm:other@1' } } }), /STARTER_REQUIRED/)
  await assert.rejects(publish({ ...lock, packages: { [name]: { ...lock.packages[name], version: '9.0.0' } } }), /STARTER_MISMATCH/)
  await writeFile(file, JSON.stringify(lock))
  const channels = { core: { app, topic } }
  const owner = { openSession: async () => ({ channels }) }
  const args = ['pkg', 'publish', '--channel', 'core', '--name', name, '--lock', file]
  await assert.rejects(runCli(args), /ENV_CHANNEL_MISSING/)
  const result = await runCli(args, owner)
  assert.deepEqual(result, { changed: true, logId: app.logId, publisher: app.publicKeyHex, topic, name, version, ref })
  assert.deepEqual(await runCli(args, owner), { ...result, changed: false })
  const installed = await lockEnv({
    format, packages: { filter: 'core:filter@' + version },
    channels: [{ name: 'core', logId: app.logId, publisher: app.publicKeyHex }],
  }, { channels, cas: newCas() })
  assert.equal(installed.packages.filter.ref, ref)
  await assert.rejects(publish(await prepare('starter:js')), /REGISTRY_VERSION_CONFLICT/)
  const op = await app.submit({ domain, updates: [{
    topic, command: 'revoke', input: { command: 'revoke', arguments: { name, version } },
  }] })
  await app.sync()
  assert.equal((await op.finalized()).outcome, 'accepted')
  await assert.rejects(publish(lock), /REGISTRY_PACKAGE_REVOKED/)
})

test('a publish on owner-anchored settlement returns once final; a timed-out one resumes its own write', { timeout: 60_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'maintainer' })
  const domain = 'tools'
  const topic = 'releases'
  // The serverless alternative: the owner's own device signs (no service key), with the test window.
  const settlement = osSettlement(null, { slackMs: TEST_SLACK_MS, intervalMs: 0 })
  const genesis = await createLog(host, { settlement,
    creator: identity,
    domains: [{ domain, label: 'public', isDefaultDomain: true, topics: [topic] }],
  })
  assert.deepEqual(genesis.settlement.signers, { roles: ['owner', 'admin'] }, 'no service signs for this log')
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  t.after(() => app.close())
  await app.sync()
  await createPackageRegistry(app, { domain, topic })
  const name = 'filter'
  const lock = await lockEnv({ format, packages: { [name]: 'starter:jq' } }, { cas: new ContentAddressedStore({ store: new MemoryBytesStore() }) })
  const { ref, version } = lock.packages[name]
  const operationId = publishOperationId({ topic, name, version, pkgRef: ref })

  // Within the settlement window nothing can make the claim on name@version final: a bounded
  // wait and a clear error, offline or not
  app.setOnline(false)
  const submitted = Date.now()
  // The claim shows at once, as pending, while the publish result waits for finality
  const pending = []
  await assert.rejects(publishLockedStarter(app, { name, topic, lock, settleTimeoutMs: 300, onPending: r => pending.push(r) }),
    /REGISTRY_PUBLISH_NOT_SETTLED:filter@/u, 'a publish must not report success before the log settles it')
  assert.deepEqual(pending.map(r => [r.status, r.name, r.version, r.ref]), [['pending', name, version, ref]], 'the claim must show as pending at once')
  const queued = await app.operations.get(operationId)
  assert.equal((await queued.inspect()).finalized, false)

  // Online again, the same publish continues that write (one fact) and returns only once it is final
  app.setOnline(true)
  const result = await publishLockedStarter(app, { name, topic, lock })
  assert.deepEqual(result, { changed: false, logId: app.logId, publisher: app.publicKeyHex, topic, name, version, ref })
  assert.equal((await queued.inspect()).finalized, true, 'returned before the release settled')
  assert.ok(Date.now() - submitted >= TEST_SLACK_MS - 100, 'finality waited for the settlement window')
  const final = await app.session.queryFinal(domain, topic, { query: 'resolve', arguments: { name, version } })
  assert.equal(final.kind, 'final')
  assert.equal(final.value.pkgRef, ref)
  const publishes = app.history({ topics: [topic] }).commands.filter(c => c.parts?.some(p => p.command === 'publish'))
  assert.equal(publishes.length, 1, 'the retry must not publish a second fact')
})

test('an OS log hosted by an anchoring service is notarized by it; without a host key the owners anchor', { timeout: 60_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const hosted = osSettlement(host.info())
  assert.deepEqual(hosted.signers, { keys: [host.info().anchorKeyHex] })
  assert.deepEqual([hosted.quorum, hosted.slackMs, hosted.intervalMs], [1, OS_SETTLEMENT_WINDOW_MS, 10_000])
  assert.equal(OS_SETTLEMENT_WINDOW_MS, 120_000, 'the window ARCHITECTURE.md documents')
  assert.equal(osSettlement(null), OWNER_SETTLEMENT)
  assert.equal(osSettlement({}), OWNER_SETTLEMENT)
  for (const policy of [hosted, OWNER_SETTLEMENT]) assert.equal(settlementPolicyProblem(policy), null)

  // Finality does not wait for the owner: with the owner's device closed, a writer's release
  // becomes final from the service's anchors alone.
  const owner = createLogIdentity({ accountId: 'maintainer' })
  const writer = createLogIdentity({ accountId: 'writer' })
  const domain = 'tools'
  const topic = 'releases'
  const genesis = await createLog(host, { settlement: osSettlement(host.info(), { slackMs: TEST_SLACK_MS, intervalMs: 0 }),
    creator: owner, domains: [{ domain, label: 'public', isDefaultDomain: true, topics: [topic] }] })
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
  const result = await publishLockedStarter(app, { name: 'filter', topic, lock, settleTimeoutMs: 30_000 })
  assert.equal(result.publisher, app.publicKeyHex)
  const final = await app.session.queryFinal(domain, topic, { query: 'resolve', arguments: { name: 'filter', version: result.version } })
  assert.equal(final.kind, 'final', 'final with no owner or admin device online')
})

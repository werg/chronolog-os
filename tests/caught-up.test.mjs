// SPDX-License-Identifier: MIT
// A new device's sync returns before the checkpoint it reads in the background is installed
// (Chronolog f233630c), so the OS reads a log only after `caughtUp`.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { readStarterPackageBytes } from '../packages/wasm-os/src/packages.mjs'
import { createPackageRegistry, publishRegistryPackage, searchRegistry } from '../packages/wasm-os/src/registry.mjs'
import { quickSettlement } from './helpers.mjs'

const domain = 'registry'

/** A registry page with one release and a checkpoint past it, and a new device of its publisher. */
async function checkpointedRegistry(t) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const publisher = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: publisher, creatorAccountId: 'publisher',
    domains: [{ domain, isDefaultDomain: true, topics: ['packages'] }] })
  const open = () => LogApplicationSession.open({ genesis, identity: publisher, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  const app = await open()
  t.after(() => app.close())
  await app.sync()
  await createPackageRegistry(app, { topic: 'packages', domain })
  const published = await publishRegistryPackage(app, { topic: 'packages', domain, name: 'filter', version: '1.0.0',
    wasmBytes: readStarterPackageBytes('filter'), binName: 'filter', description: 'Counts lines, words and bytes' })
  // The checkpoint covers final state: let the log settle the release first.
  assert.equal((await published.settlement).status, 'confirmed')
  const [checkpoint] = await app.publishCheckpoint(domain)
  assert.ok(checkpoint, 'the registry domain has a checkpoint')
  const device = await open()
  t.after(() => device.close())
  // The checkpoint's bundle comes through the device's content store: every read of it waits
  /** @type {PromiseWithResolvers<void>} */
  const { promise: held, resolve: release } = Promise.withResolvers()
  const get = device.content.get.bind(device.content)
  let reads = 0
  device.content.get = async (...args) => { reads++; await held; return get(...args) }
  return { device, release, reads: () => reads }
}

test('a new device searches the registry only once its checkpoint is installed', async t => {
  const { device, release, reads } = await checkpointedRegistry(t)
  const query = device.query.bind(device)
  device.query = (/** @type {Parameters<typeof query>} */ ...args) => {
    assert.equal(device.session.heldForCheckpoint(domain), false, 'a read must wait for the checkpoint install')
    return query(...args)
  }
  const timer = setTimeout(release, 500)
  t.after(() => clearTimeout(timer))
  const hits = await searchRegistry(device, { query: 'filter' })
  assert.ok(reads() > 0, 'the checkpoint was read through the held store')
  assert.deepEqual(hits.map(h => h.name), ['filter'])
  assert.ok(device.session.checkpointBaseOf(domain), 'the device started from the checkpoint')
})

test('a sync alone leaves a new device without its checkpointed data until it is installed', async t => {
  const { device, release } = await checkpointedRegistry(t)
  await device.sync()
  assert.equal(device.session.heldForCheckpoint(domain), true)
  assert.equal(device.session.checkpointBaseOf(domain), undefined)
  release()
  await device.caughtUp()
  assert.equal(device.session.heldForCheckpoint(domain), false)
  assert.deepEqual((await device.query('packages', { query: 'search', arguments: { q: 'filter', limit: 5 } })).map(h => h.name), ['filter'])
})

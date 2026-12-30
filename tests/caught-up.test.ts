// SPDX-License-Identifier: MIT
// A new device's sync returns before the checkpoint it reads in the background is installed
// (Chronolog f233630c), so the OS reads a log only after `caughtUp`.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { readStarterPackageBytes } from '../packages/wasm-os/src/packages.ts'
import { createPackageRegistry, publishRegistryPackage, searchRegistry } from '../packages/wasm-os/src/registry.ts'
import { quickSettlement } from './helpers.ts'


/** A registry page with one release and a checkpoint past it, and a new device of its publisher. */
async function checkpointedRegistry(t: { after(run: () => unknown): void }) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const publisher = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: publisher, creatorAccountId: 'publisher' })
  const open = () => LogApplicationSession.open({ genesis, identity: publisher, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  const app = await open()
  t.after(() => app.close())
  await app.sync()
  await createPackageRegistry(app, { topic: 'packages' })
  const published = await publishRegistryPackage(app, { topic: 'packages', name: 'rg', version: '1.0.0',
    wasmBytes: readStarterPackageBytes('rg'), binName: 'rg', description: 'Fast search tool' })
  // The checkpoint covers final state: let the log settle the release first.
  assert.equal((await published.settlement).status, 'confirmed')
  const [checkpoint] = await app.publishCheckpoint('/')
  assert.ok(checkpoint, 'the log has a checkpoint')
  const device = await open()
  t.after(() => device.close())
  // The checkpoint's bundle comes through the device's content store: every read of it waits
  const { promise: held, resolve: release }: PromiseWithResolvers<void> = Promise.withResolvers()
  const get = device.content.get.bind(device.content)
  let reads = 0
  device.content.get = async (...args) => { reads++; await held; return get(...args) }
  return { device, release, reads: () => reads }
}

test('a new device searches the registry only once its checkpoint is installed', async t => {
  const { device, release, reads } = await checkpointedRegistry(t)
  const query = device.query.bind(device)
  device.query = (...args: Parameters<typeof query>) => {
    assert.equal(device.session.heldForCheckpoint('/'), false, 'a read must wait for the checkpoint install')
    return query(...args)
  }
  const timer = setTimeout(release, 500)
  t.after(() => clearTimeout(timer))
  const hits = await searchRegistry(device, { query: 'rg' }) as unknown as { name: string }[]
  assert.ok(reads() > 0, 'the checkpoint was read through the held store')
  assert.deepEqual(hits.map((h: { name: string }) => h.name), ['rg'])
  assert.ok(device.session.checkpointBaseOf('/'), 'the device started from the checkpoint')
})

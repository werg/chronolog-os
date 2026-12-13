// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { runCli } from '../packages/wasm-os/src/cli.mjs'
import { lockEnv, ENV_MANIFEST_FORMAT as format } from '../packages/wasm-os/src/env.mjs'
import { createPackageRegistry, publishLockedStarter } from '../packages/wasm-os/src/registry.mjs'

test('publish reproduces a reviewed starter in a signed channel and refuses drift, conflicts and revocations', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'maintainer' })
  const domain = 'tools'
  const topic = 'releases'
  const genesis = await createLog(host, {
    watermarkLagMs: 0,
    creator: identity,
    domains: [{ domain, label: 'public', isDefaultDomain: true, topics: [topic], order: 'arrival' }],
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

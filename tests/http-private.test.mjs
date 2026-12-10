// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { createLog, createLogIdentity, generateEpochKey, groupEpoch, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs } from '../packages/wasm-os/src/os.mjs'
import { applyEnv, lockEnv } from '../packages/wasm-os/src/env.mjs'
import { bindHttpEffects, readHttpBody, releaseHttpRequest, verifyHttpReceipt } from '../packages/wasm-os/src/http.mjs'

test('private HTTP observation stays in the group and a cold member can read its encrypted body', { timeout: 60000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const group = 'a1'.repeat(32), key = generateEpochKey()
  const genesis = await createLog(host, {
    creator: identity, initialGroups: [groupEpoch(group, key)],
    domains: [{ domain: 'os', label: group, isDefaultDomain: true, topics: ['vfs', 'os/lab', 'http/lab', 'effects'], order: 'arrival' }],
  })
  const open = async () => {
    const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
    t.after(() => app.close())
    app.session.setGroupKey(group, 1, key)
    await app.sync()
    return app
  }
  const app = await open()
  const imports = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok, true)
  await app.sync()
  const osName = 'lab'
  await createOs(app, { name: osName })
  const destinations = ['api.example.org']
  await bindHttpEffects(app, { osName, destinations })
  const lock = await lockEnv({ format: 'chronolog-env/v1', egress: { mode: 'outbox', rules: [{ host: destinations[0], methods: ['GET'], pathPrefix: '/doc' }] } }, { cas: app.cas })
  await applyEnv(app, { osName, lock })
  const request = { format: 'chronolog-http/v2', id: 'demo', url: 'https://api.example.org/doc', method: 'GET' }
  const write = await app.write('vfs', 'writeFile', { command: 'writeFile', arguments: { path: '/.chronolog/requests/demo.json', text: JSON.stringify(request) } })
  assert.equal((await write.finalized()).outcome, 'accepted')
  const body = Buffer.from('private response '.repeat(2048))
  const receipt = await releaseHttpRequest(app, { id: 'demo', osName, approve: () => true, fetchFn: async () => new Response(body) })
  assert.ok(verifyHttpReceipt(receipt, { signer: app.publicKeyHex, logId: app.logId, payload: request }))
  assert.equal(receipt.content.group, group)
  assert.equal(receipt.content.epoch, 1)
  assert.equal(receipt.bodyRef, 'cas:sha256-' + receipt.content.id)
  assert.equal(receipt.base64, undefined)
  // Public CAS stores the encrypted envelope and ciphertext chunks.
  const envelope = await app.cas.get(receipt.content.id, 'public')
  assert.ok(envelope.links.length > 0)
  for (const link of envelope.links) {
    const node = await app.cas.get(link, 'public')
    assert.equal(Buffer.from(node.bytes).includes('private response '), false)
  }
  const unkeyed = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  t.after(() => unkeyed.close())
  await assert.rejects(readHttpBody(unkeyed, receipt), /CONTENT_READER_REQUIRED/)
  const reader = await open()
  const stored = await reader.query('http/lab', { query: 'http', id: 'demo' })
  assert.deepEqual(stored.receipt, receipt)
  assert.deepEqual(Buffer.from(await readHttpBody(reader, stored.receipt)), body)
})

// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { applyEnv, lockEnv } from '../packages/wasm-os/src/env.mjs'
import { bindHttpEffects, releaseHttpRequest } from '../packages/wasm-os/src/http.mjs'

test('guest GET requires host review, exact allowlist and a sealed final effect', { timeout: 60000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'reviewer' })
  const genesis = await createLog(host, {
    creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/lab', 'http/lab', 'effects'], order: 'arrival' }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok, true)
  await app.sync()
  const osName = 'lab'
  await createOs(app, { name: osName })
  const destinations = ['api.example.org']
  await bindHttpEffects(app, { osName, destinations })
  const lock = await lockEnv({ format: 'chronolog-env/v1', egress: { mode: 'outbox', allow: destinations } }, { cas: app.cas })
  await applyEnv(app, { osName, lock })
  const run = async cmd => {
    const r = await runOnOs(app, { name: osName, cmd })
    assert.equal(r.result?.exitCode, 0, r.result?.stderr ?? r.code)
    return r.result.stdout
  }
  await run('chronolog fetch https://api.example.org/no --id todo --secret secret:demo')
  await run('chronolog fetch https://api.example.org.other.org/no --id denied')
  let calls = 0
  const options = {
    osName, id: 'todo',
    fetchFn: async (url, init) => {
      calls++
      assert.equal(url.href, 'https://api.example.org/no')
      assert.equal(init.headers.get('authorization'), 'Bearer fake-test-value')
      assert.equal(init.redirect, 'error')
      assert.equal((await app.effects().releases()).releases.length, 1)
      return new Response('{"ok":true,"private":"test"}', { headers: { 'set-cookie': 'test' } })
    },
    credentials: new Map([['secret:demo', {
      hostname: 'api.example.org', resolve: async () => 'fake-test-value',
      project: raw => String(JSON.parse(raw).ok),
    }]]),
  }
  await assert.rejects(releaseHttpRequest(app, options), /HTTP_APPROVAL_REQUIRED/)
  options.approve = p => p.id === options.id
  await assert.rejects(releaseHttpRequest(app, { ...options, id: 'denied' }), /HTTP_DESTINATION_DENIED/)
  assert.equal(calls, 0)
  const receipt = await releaseHttpRequest(app, options)
  assert.equal(receipt.sha256, createHash('sha256').update('true').digest('hex'))
  assert.equal(Buffer.from(receipt.base64, 'base64').toString(), 'true')
  assert.deepEqual(receipt.headers, {})
  assert.deepEqual(await releaseHttpRequest(app, options), receipt)
  assert.equal(calls, 1)
  assert.deepEqual(JSON.parse(await run('cat .chronolog/responses/todo.json')), receipt)
})

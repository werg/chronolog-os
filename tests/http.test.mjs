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

import { createEgressGateway, readHttpBody, verifyHttpReceipt } from '../packages/wasm-os/src/http.mjs'

async function setup(t) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'gateway' })
  const genesis = await createLog(host, {
    creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev', 'http/dev', 'effects', 'procs'], order: 'arrival' }],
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
  await createOs(app, { name: 'dev' })
  await bindHttpEffects(app, { destinations: ['api.example.org'] })
  const egress = { rules: [{ host: 'api.example.org', methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], pathPrefix: '/v2' }] }
  const lock = await lockEnv({ format: 'chronolog-env/v1', egress }, { cas: app.cas })
  await applyEnv(app, { lock })
  const stage = async cmd => {
    const r = await runOnOs(app, { name: 'dev', cmd: 'chronolog fetch https://api.example.org/v2/notes ' + cmd })
    assert.equal(r.result?.exitCode, 0, r.result?.stderr ?? r.code)
  }
  return { app, stage }
}

test('HTTP v2 witnesses a large response, reads it through CAS and refuses uncertain write retries', { timeout: 90000 }, async t => {
  const { app, stage } = await setup(t)
  await stage(`--id posted --json '{"title":"news"}'`)
  let calls = 0
  const large = Buffer.alloc(1024 * 1024, 65)
  const opts = {
    id: 'posted', approve: p => p.method === 'POST',
    fetchFn: async (_, init) => {
      calls++
      assert.equal(init.method, 'POST')
      assert.equal(String(init.body), '{"title":"news"}')
      assert.equal(init.headers.get('content-type'), 'application/json')
      assert.match(init.headers.get('idempotency-key'), /^[0-9a-f]{64}$/u)
      return new Response(large, { status: 201 })
    },
  }
  const [a, b] = await Promise.all([releaseHttpRequest(app, opts), releaseHttpRequest(app, opts)])
  assert.deepEqual(a, b)
  assert.equal(a.status, 201)
  assert.equal('base64' in a, false)
  assert.equal(a.bodyRef, 'cas:sha256-' + a.content.hash)
  assert.deepEqual(Buffer.from(await readHttpBody(app, a)), large)
  const binding = { logId: app.logId, signer: app.publicKeyHex }
  assert.equal(verifyHttpReceipt(a, binding), true)
  assert.equal(verifyHttpReceipt({ ...a, status: 200 }, binding), false)
  await assert.rejects(readHttpBody(app, { ...a, sha256: '0'.repeat(64) }), /HTTP_BODY_MISMATCH/)
  assert.deepEqual(await releaseHttpRequest(app, opts), a)
  assert.equal(calls, 1)
  // 4 KiB inline plus the witness key exceeds the default JSON encoder's
  // 8 KiB limit. Compare the final envelope with the reducer's 16 KiB limit.
  await stage('--id edge -X GET')
  const edge = await releaseHttpRequest(app, {
    id: 'edge', approve: () => true, fetchFn: async () => new Response(Buffer.alloc(4096, 99)),
  })
  assert.equal(verifyHttpReceipt(edge, binding), true)
  assert.equal((await readHttpBody(app, edge)).length, 4096)
  await stage('--id failed -X PUT --body-ref ' + a.bodyRef)
  const retry = {
    id: 'failed', approve: () => true,
    fetchFn: async (_, init) => {
      calls++
      assert.deepEqual(Buffer.from(init.body), large)
      throw new Error('lost response')
    },
  }
  await assert.rejects(releaseHttpRequest(app, retry), /lost response/)
  await assert.rejects(releaseHttpRequest(app, retry), /HTTP_DISPATCH_UNCERTAIN/)
  assert.equal(calls, 2)
})

test('gateway scans the settled outbox and leaves denied requests untouched', async t => {
  const { app, stage } = await setup(t)
  await stage('--id visible -X GET')
  await stage('--id denied -X GET')
  let calls = 0
  const gateway = createEgressGateway(app, {
    approve: p => p.id === 'visible',
    fetchFn: async () => { calls++; return new Response('ok') },
  })
  const result = await gateway.tick()
  assert.deepEqual(result.released, [{ id: 'visible', pid: null }])
  assert.deepEqual(result.errors, [{ id: 'denied', code: 'HTTP_APPROVAL_REQUIRED' }])
  assert.deepEqual((await gateway.tick()).released, [])
  assert.equal(calls, 1)
})

test('a suspended guest resumes with the signed observation and performs no guest network I/O', { timeout: 60000 }, async t => {
  const { bindProcTree, spawnProc, listDueProcs } = await import('../packages/wasm-os/src/proc-tree.mjs')
  const { default: binaryen } = await import('binaryen')
  const { app } = await setup(t)
  const request = { format: 'chronolog-http/v2', id: 'news', url: 'https://api.example.org/v2/list', method: 'GET' }
  const json = JSON.stringify(request)
  const m = binaryen.parseText(`(module
    (import "chronolog_proc" "await_http" (func $await (param i32 i32) (result i32)))
    (import "chronolog_proc" "read_last_out" (func $read (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1 4)
    (data (i32.const 128) ${JSON.stringify(json)})
    (func (export "_start")
      (loop $wait (br_if $wait (i32.eqz (call $await (i32.const 128) (i32.const ${json.length})))))
      (i32.store (i32.const 0) (i32.const 1024))
      (i32.store (i32.const 4) (call $read (i32.const 1024) (i32.const 16384)))
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 16)))))`)
  m.setFeatures(binaryen.Features.All)
  const wasmBytes = m.emitBinary()
  m.dispose()
  const { descriptorRef } = await bindProcTree(app, { wasmBytes, maxMemoryBytes: 262144 })
  const pid = 'watcher'
  const waiting = await spawnProc(app, { pid, descriptorRef })
  assert.equal(waiting.waitReason, 'http:news')
  assert.deepEqual(await listDueProcs(app), [])
  let calls = 0
  const gateway = createEgressGateway(app, {
    approve: (p, ctx) => p.id === request.id && ctx.pid === pid,
    fetchFn: async () => { calls++; return new Response('ok') },
  })
  const result = await gateway.tick()
  assert.deepEqual(result, { released: [{ id: 'news', pid }], errors: [] })
  const done = await app.query('procs', { query: 'get', arguments: { pid } })
  assert.equal(done.status, 'exited')
  const receipt = JSON.parse(done.stdout)
  assert.equal(verifyHttpReceipt(receipt, { signer: app.publicKeyHex, logId: app.logId, payload: request }), true)
  assert.equal(String(await readHttpBody(app, receipt)), 'ok')
  assert.deepEqual((await gateway.tick()).released, [])
  assert.equal(calls, 1)
})

test('a running file gateway accepts new work with an unbound process topic and ignores a forged response', { timeout: 60000 }, async t => {
  const { app, stage } = await setup(t)
  await stage('--id forged -X PATCH')
  const fake = await runOnOs(app, { name: 'dev', cmd: 'mkdir -p .chronolog/responses && echo "{}" > .chronolog/responses/forged.json' })
  assert.equal(fake.result.exitCode, 0)
  let calls = 0
  const started = Promise.withResolvers()
  const opts = {
    approve: () => true,
    fetchFn: async () => {
      calls++
      started.resolve()
      return new Response('observed')
    },
  }
  await assert.rejects(releaseHttpRequest(app, { ...opts, id: 'forged' }), /HTTP_ID_CONFLICT/)
  const gateway = createEgressGateway(app, { ...opts, onError: e => started.reject(e) })
  try {
    gateway.start()
    gateway.start()
    await gateway.tick()
    assert.equal(calls, 0)
    await stage('--id background -X DELETE')
    await started.promise
    await gateway.tick()
    const receipt = await releaseHttpRequest(app, { ...opts, id: 'background' })
    assert.equal(verifyHttpReceipt(receipt, { logId: app.logId, signer: app.publicKeyHex }), true)
    assert.equal(calls, 1)
  } finally {
    gateway.stop()
    gateway.stop()
  }
})

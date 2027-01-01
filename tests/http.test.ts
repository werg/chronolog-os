// SPDX-License-Identifier: MIT
// Staged `chronolog fetch` request files (`/.chronolog/requests/<id>.json`) are released only
// for the device that wrote them; process HTTP runs over `/dev/http` (`tests/outside.test.ts`).
import test from 'node:test'
import assert from 'node:assert/strict'
import { LogApplicationSession, LogService, admitPrincipal, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { createEgressGateway, verifyHttpResponseFile } from '../packages/wasm-os/src/http.ts'
import type { HttpRequestPayload } from '../packages/wasm-os/src/http-policy.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

const requests = {
  get: { format: 'chronolog-http/v2', id: 'news', url: 'https://api.example.org/v2/list', method: 'GET' },
  closed: { format: 'chronolog-http/v2', id: 'closed', url: 'https://closed.example.net/data', method: 'GET' },
} satisfies Record<string, HttpRequestPayload>

async function setup(t: { after(run: () => unknown): void }) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const bob = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice' })
  await admitPrincipal(host, genesis.logId, { admitter: alice, principalHex: bob.publicKeyHex, role: 'writer', accountId: 'bob' })
  const open = async (identity: ReturnType<typeof createLogIdentity>) => {
    const app = await LogApplicationSession.open({
      genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' } },
    })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open(alice)
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  const other = await open(bob)
  return { app, other }
}

function fetchStub(handler: (url: string | URL | Request, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string | URL | Request, init?: RequestInit }[] = []
  const fn = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  return Object.assign(fn, { calls })
}

const run = async (gateway: ReturnType<typeof createEgressGateway>) => {
  await gateway.tick()
  await gateway.idle()
}

test('a staged request file is released only for the device that wrote it', { timeout: 180000 }, async t => {
  const { app, other } = await setup(t)
  const stage = async (who: LogApplicationSession, request: (typeof requests)[keyof typeof requests]) => {
    const op = await who.write('vfs', 'writeFile', { command: 'writeFile', arguments: { path: '/.chronolog/requests/' + request.id + '.json', text: JSON.stringify(request) } })
    await who.sync()
    assert.equal((await op.materialized()).outcome, 'accepted')
  }
  await stage(app, requests.get)
  await stage(other, requests.closed)
  await app.sync()
  const fetchFn = fetchStub(() => new Response('ok'))
  await run(createEgressGateway(app, { owner: 'alice', fetchFn, approve: () => 'once' }))
  assert.deepEqual(fetchFn.calls.map(call => call.url), [requests.get.url])
  await app.sync()
  const read = (path: string) => app.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })
  const stat = (path: string) => app.query('vfs', { query: 'stat', arguments: { path } })
  const receipt = JSON.parse((await read('/.chronolog/responses/news.json')).text as string)
  assert.equal(receipt.via, 'direct')
  const requestEntry = await stat('/.chronolog/requests/news.json')
  assert.equal(await verifyHttpResponseFile({
    request: requests.get, receipt, logId: app.logId, requestEntry, responseEntry: await stat('/.chronolog/responses/news.json'),
  }), true)
  // A response file another device wrote does not verify.
  assert.equal(await verifyHttpResponseFile({
    request: requests.get, receipt, logId: app.logId, requestEntry, responseEntry: { createdBy: other.id },
  }), false)
  assert.equal(await read('/.chronolog/responses/closed.json'), null)
})

test('base64 gives the same text and bytes with and without Node Buffer', async () => {
  const { base64ToBytes, bytesToBase64 } = await import('../packages/wasm-os/src/base64.ts')
  const big = Uint8Array.from({ length: 0x8000 * 2 + 7 }, (_, i) => (i * 131) & 255)
  const cases = [new Uint8Array(0), Uint8Array.of(0), Uint8Array.of(255, 254), new TextEncoder().encode('é😀'), big, big.subarray(3, 0x8000 + 5)]
  const withBuffer = cases.map(bytes => bytesToBase64(bytes))
  assert.deepEqual(withBuffer, cases.map(bytes => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')))
  const saved = globalThis.Buffer
  let without
  try {
    Reflect.set(globalThis, 'Buffer', undefined)
    without = cases.map(bytes => bytesToBase64(bytes))
    assert.deepEqual(without.map(base64ToBytes), cases.map(bytes => Uint8Array.from(bytes)), 'atob decodes what btoa encoded')
  } finally {
    globalThis.Buffer = saved
  }
  assert.deepEqual(without, withBuffer, 'the portable path gives the same text as Buffer')
  assert.deepEqual(withBuffer.map(base64ToBytes), cases.map(bytes => Uint8Array.from(bytes)))
})

test('a failed receipt scan cannot dispatch a request or report an empty queue', async () => {
  const failure = Error('drive offline')
  const app = {
    async query(_topic: string, input?: { arguments?: { path?: string } }) {
      if (input?.arguments?.path?.endsWith('/responses')) throw failure
      return []
    },
    async submit() {
      throw Error('unexpected submit')
    },
  }
  const gateway = createEgressGateway(app as unknown as Parameters<typeof createEgressGateway>[0], { owner: 'alice', approve: () => assert.fail('unexpected dispatch') })
  await assert.rejects(gateway.tick(), error => error === failure, 'a failed receipt scan must remain visible')
  Reflect.set(app, 'query', async () => null)
  assert.deepEqual(await gateway.tick(), [])
})

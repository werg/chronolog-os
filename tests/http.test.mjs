// SPDX-License-Identifier: MIT
// The owner's device releases its own processes' HTTP requests after a per-origin
// approval, direct first and through the host relay only when the origin refuses
// cross-origin requests, and every replica replays the recorded receipt.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import binaryen from 'binaryen'
import { LogApplicationSession, LogService, admitPrincipal, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { bindProcTree, spawnProc } from '../packages/wasm-os/src/proc-tree.mjs'
import {
  createEgressGateway, httpRequestDigest, memoryHttpJournal, readHttpBody, releaseHttpRequest,
  tendrillerRelay, verifyHttpResponseFile,
} from '../packages/wasm-os/src/http.mjs'
import { TEST_SLACK_MS, neverAnchors, promptly, quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'

const requests = {
  get: { format: 'chronolog-http/v2', id: 'news', url: 'https://api.example.org/v2/list', method: 'GET' },
  post: { format: 'chronolog-http/v2', id: 'note', url: 'https://api.example.org/v2/notes', method: 'POST', body: { title: 'hi' } },
  closed: { format: 'chronolog-http/v2', id: 'closed', url: 'https://closed.example.net/data', method: 'GET' },
}

// Ask once, then print the receipt the owner recorded.
function httpGuest(request) {
  const json = JSON.stringify(request)
  const m = binaryen.parseText(`(module
    (import "chronolog_proc" "await_http" (func $await (param i32 i32) (result i32)))
    (import "chronolog_proc" "read_last_out" (func $read (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1 4)
    (data (i32.const 128) ${JSON.stringify(json)})
    (func (export "_start")
      (loop $wait (br_if $wait (i32.eqz (call $await (i32.const 128) (i32.const ${json.length})))))
      (i32.store (i32.const 0) (i32.const 10240))
      (i32.store (i32.const 4) (call $read (i32.const 10240) (i32.const 16384)))
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 16)))))`)
  m.setFeatures(binaryen.Features.All)
  const bytes = m.emitBinary()
  m.dispose()
  return bytes
}

async function setup(t, /** @type {{ settlement?: ReturnType<typeof quickSettlement> | null }} */ { settlement = null } = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const bob = createLogIdentity()
  const genesis = await createLog(host, { finality: settlement ?? quickSettlement(host),
    creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'procs'] }],
  })
  await admitPrincipal(host, genesis.logId, { admitter: alice, principalHex: bob.publicKeyHex, role: 'writer', accountId: 'bob' })
  /** @param {any} identity @param {'execute' | 'trust'} [mode] */
  const open = async (identity, mode = 'execute') => {
    const app = await LogApplicationSession.open({
      genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
      derive: { policy: mode === 'execute' ? { mode } : { mode, trustedSigners: '*', threshold: 1 }, attest: true },
    })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open(alice)
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true)
  await app.sync()
  const { programs } = await bindProcTree(app, {
    maxMemoryBytes: 262144,
    programs: Object.entries(requests).map(([name, request]) => ({ name, wasmBytes: httpGuest(request), maxMemoryBytes: 262144 })),
  })
  const other = await open(bob)
  const spawn = async (who, pid, kind) => {
    const proc = present(await spawnProc(who, { pid, descriptorRef: programs[kind].descriptorRef, argv: ['fetcher'] }))
    assert.equal(proc.waitReason, 'http:' + requests[kind].id)
    await app.sync()
    await other.sync()
    return proc
  }
  const get = async (pid, who = app) => {
    await who.caughtUp()
    return who.query('procs', { query: 'get', arguments: { pid } })
  }
  return { app, other, open, spawn, get }
}

function fetchStub(handler) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  return Object.assign(fn, { calls })
}

const run = async gateway => {
  await gateway.tick()
  await gateway.idle()
}

test('an approved request resumes the owner\'s process with a receipt every replica replays', { timeout: 180000 }, async t => {
  const { app, other, open, spawn, get } = await setup(t)
  await spawn(app, 'reader', 'get')
  await spawn(other, 'bobs', 'get')
  const asked = []
  const fetchFn = fetchStub(() => new Response('ok', { headers: { 'content-type': 'text/plain', 'set-cookie': 'a=b' } }))
  const gateway = createEgressGateway(app, {
    owner: 'alice', watchFiles: false, fetchFn,
    approve: async prompt => { asked.push(prompt); return /** @type {const} */ ('origin') },
  })
  await run(gateway)
  // Only alice's own process was shown to her, with its program and origin.
  assert.deepEqual(asked.map(({ origin, program, pid, method }) => ({ origin, program, pid, method })),
    [{ origin: 'https://api.example.org', program: 'fetcher', pid: 'reader', method: 'GET' }], "the gateway releases only its owner's processes")
  assert.equal(fetchFn.calls.length, 1)
  const [{ url, init }] = fetchFn.calls
  assert.equal(url, requests.get.url)
  assert.deepEqual([init.method, init.credentials, init.redirect, init.mode], ['GET', 'omit', 'manual', 'cors'])
  assert.equal(init.headers.get('content-type'), null)
  const done = await get('reader')
  assert.equal(done.status, 'exited')
  const receipt = JSON.parse(done.stdout)
  assert.deepEqual(receipt, {
    format: 'chronolog-http-response/v2', id: 'news', requestDigest: await httpRequestDigest(requests.get),
    origin: 'https://api.example.org', approval: 'origin', via: 'direct', status: 200,
    sha256: '2689367b205c16ce32ed4200942b8b8b1e262dfc70d9bc9fbc77c49699a4f1df',
    headers: { 'content-type': 'text/plain' }, base64: 'b2s=', fetchedAtMs: receipt.fetchedAtMs,
    signer: app.publicKeyHex, logId: app.logId,
  })
  assert.equal(new TextDecoder().decode(await readHttpBody(app, /** @type {import('../packages/wasm-os/src/http.mjs').HttpReceipt} checked above */ (receipt))), 'ok')
  // Bob's process waits for bob, untouched.
  assert.equal((await get('bobs')).status, 'waiting')
  // Executing and trusting replicas that start from nothing read the same process.
  for (const mode of /** @type {('execute' | 'trust')[]} */ (['execute', 'trust'])) {
    const cold = await open(createLogIdentity(), mode)
    assert.deepEqual(await cold.query('procs', { query: 'get', arguments: { pid: 'reader' } }), done)
  }
  await run(gateway)
  assert.equal(fetchFn.calls.length, 1)
})

test('a delivery completes on a log that never settles; a refused delivery is sent again without a second fetch', { timeout: 180000 }, async t => {
  const { app, spawn, get } = await setup(t, { settlement: neverAnchors() })
  await spawn(app, 'reader', 'get')
  const fetchFn = fetchStub(() => new Response('ok', { headers: { 'content-type': 'text/plain' } }))
  const journal = memoryHttpJournal()
  // The first delivery is refused (as a late write would be): the receipt stays in the journal
  const errors = []
  app.submit = async () => { throw new Error('HTTP_REFUSED:late') }
  await run(createEgressGateway(app, { owner: 'alice', watchFiles: false, fetchFn, journal,
    approve: async () => /** @type {const} */ ('origin'), onError: error => errors.push(/** @type {Error} */ (error).message) }))
  Reflect.deleteProperty(app, 'submit')
  assert.deepEqual(errors, ['HTTP_REFUSED:late'])
  assert.equal((await get('reader')).status, 'waiting')
  // The next delivery takes the journaled response; the owner's device acts on its provisional fold
  const gateway = createEgressGateway(app, { owner: 'alice', watchFiles: false, fetchFn, journal, approve: async () => /** @type {const} */ ('origin') })
  await promptly(run(gateway), 'a delivery must not wait for finality')
  assert.equal(fetchFn.calls.length, 1, 'a refused delivery must not fetch again')
  const done = await get('reader')
  assert.equal(done.status, 'exited')
  assert.equal(JSON.parse(done.stdout).base64, 'b2s=')
})

const until = async (/** @type {() => unknown} */ ready, /** @type {string} */ witness) => {
  for (let i = 0; i < 600; i++) {
    if (await ready()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.fail(witness)
}
const keysOf = async journal => (await journal.keys()).sort()
const kept = { owner: 'alice', watchFiles: false, approve: async () => /** @type {const} */ ('origin') }

test('a journal row goes once its delivery is final, never while dispatching, and a view behind the log sends nothing again', { timeout: 180000 }, async t => {
  const { app, spawn, get } = await setup(t)
  await spawn(app, 'reader', 'get')
  await spawn(app, 'writer', 'post')
  const stale = await app.query('procs', { query: 'list', arguments: {} })
  const fetchFn = fetchStub(() => new Response('ok'))
  const journal = memoryHttpJournal()
  // Not this gateway's to judge: a dispatch under way, a receipt no known write delivered, another log's.
  await journal.set(app.logId + '/proc/busy', { phase: 'dispatching' })
  await journal.set(app.logId + '/proc/undelivered', { phase: 'receipt' })
  await journal.set('other-log/proc/x', { phase: 'receipt', delivery: 'http-deliver:x' })
  const others = await keysOf(journal)

  // Offline, the deliveries fold here and stay provisional: the tab goes away before they are final.
  app.setOnline(false)
  const first = createEgressGateway(app, { ...kept, fetchFn, journal })
  await run(first)
  assert.equal((await get('writer')).status, 'exited')
  assert.equal((await keysOf(journal)).length, others.length + 2, 'a provisional delivery keeps its row')
  first.stop()
  app.setOnline(true)
  await app.sync()
  await app.whenFinal('os')
  assert.equal((await keysOf(journal)).length, others.length + 2)

  // The next gateway's start covers what the first left behind.
  const second = createEgressGateway(app, { ...kept, fetchFn, journal })
  second.start()
  t.after(() => second.stop())
  await until(async () => (await keysOf(journal)).length === others.length, 'the rows of final deliveries are deleted')
  assert.deepEqual(await keysOf(journal), others)

  // And one that sees its delivery become final needs no restart.
  await spawn(app, 'later', 'get')
  await until(async () => (await get('later')).status === 'exited', 'the running gateway delivers')
  await app.sync()
  await until(async () => (await keysOf(journal)).length === others.length, 'the row goes when the delivery becomes final')
  assert.equal(fetchFn.calls.length, 3)

  // A sibling tab whose fold still shows the waits finds no row, and must not send the write again.
  const behind = new Proxy(app, { get: (target, name) => {
    if (name === 'query') return async () => stale
    const value = Reflect.get(target, name, target)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  await run(createEgressGateway(behind, { ...kept, fetchFn, journal, onError: error => assert.fail(/** @type {Error} */ (error)) }))
  assert.equal(fetchFn.calls.length, 3, 'a delivered request is not sent again')
})

test('a delivery the log refuses as late is delivered again from its row, without a second fetch', { timeout: 180000 }, async t => {
  const { app, other, spawn, get } = await setup(t)
  await spawn(app, 'writer', 'post')
  const fetchFn = fetchStub(() => new Response('ok'))
  const journal = memoryHttpJournal()
  app.setOnline(false)
  const gateway = createEgressGateway(app, { ...kept, fetchFn, journal })
  gateway.start()
  t.after(() => gateway.stop())
  await until(async () => (await get('writer')).status === 'exited', 'the delivery folds here at once')
  await gateway.idle()
  const [key] = await keysOf(journal)
  assert.ok(key, 'accepted here is not final: the row stays')
  const refused = /** @type {string} */ ((await journal.get(key))?.delivery)
  // The log's window closes over it before this device is back.
  await new Promise(resolve => setTimeout(resolve, 2 * TEST_SLACK_MS))
  await other.write('vfs', 'writeFile', { command: 'writeFile', arguments: { path: '/later', text: 'x' } })
  await other.sync()
  await other.whenFinal('os')
  app.setOnline(true)
  await app.sync()
  await until(async () => (await present(await app.operations.get(refused)).inspect()).status === 'refused', 'the first delivery is refused')
  await until(async () => { await app.sync(); return (await keysOf(journal)).length === 0 }, 'the second delivery becomes final')
  assert.equal(fetchFn.calls.length, 1, 'the journaled response is delivered again')
  const done = await get('writer')
  assert.equal(done.status, 'exited')
  assert.equal(JSON.parse(done.stdout).base64, 'b2s=')
})

test('a denial ends the wait with an error receipt and makes no request', { timeout: 180000 }, async t => {
  const { app, spawn, get } = await setup(t)
  await spawn(app, 'reader', 'get')
  const fetchFn = fetchStub(() => assert.fail('a denied request must not be fetched'))
  await run(createEgressGateway(app, { owner: 'alice', watchFiles: false, fetchFn, approve: () => 'denied' }))
  const done = await get('reader')
  assert.equal(done.status, 'exited')
  const receipt = JSON.parse(done.stdout)
  assert.deepEqual([receipt.approval, receipt.error, receipt.via, receipt.status], ['denied', 'denied', undefined, undefined])
  assert.equal(fetchFn.calls.length, 0)
  await assert.rejects(readHttpBody(app, receipt), /HTTP_NO_RESPONSE:denied/)
})

test('a cross-origin refusal goes through the Tendriller relay, and relay refusals are recorded', { timeout: 180000 }, async t => {
  const { app, spawn, get } = await setup(t)
  await spawn(app, 'writer', 'post')
  await spawn(app, 'blocked', 'closed')
  const direct = fetchStub(() => { throw new TypeError('Failed to fetch') })
  const relayed = fetchStub(async (endpoint, init) => {
    assert.equal(endpoint, 'https://host.example/s/page/_tendril/peers/fetch')
    assert.equal(init.method, 'POST')
    assert.equal(init.credentials, 'same-origin')
    const target = init.headers['tendril-fetch-url']
    if (target === requests.closed.url) return Response.json({ error: { code: 'fetch_destination_blocked', message: 'private' } }, { status: 403 })
    assert.equal(target, requests.post.url)
    assert.equal(init.headers['tendril-fetch-method'], 'POST')
    assert.equal(init.headers['content-type'], 'application/json')
    assert.equal(new TextDecoder().decode(init.body), '{"title":"hi"}')
    return new Response('created', { headers: { 'x-tendril-upstream-status': '201', 'content-type': 'text/plain' } })
  })
  await run(createEgressGateway(app, {
    owner: 'alice', watchFiles: false, fetchFn: direct, approve: () => 'once',
    relay: tendrillerRelay('https://host.example/s/page/_tendril/peers/fetch', { fetchFn: relayed }),
  }))
  // The write was preflighted directly: application/json is not a CORS-safelisted type.
  const post = direct.calls.find(call => call.url === requests.post.url)
  assert.equal(post.init.headers.get('content-type'), 'application/json')
  assert.equal(relayed.calls.length, 2)
  const written = JSON.parse((await get('writer')).stdout)
  assert.deepEqual([written.via, written.approval, written.status], ['tendriller-relay', 'once', 201])
  assert.equal(new TextDecoder().decode(await readHttpBody(app, written)), 'created')
  const blocked = JSON.parse((await get('blocked')).stdout)
  assert.deepEqual([blocked.via, blocked.approval, blocked.error, blocked.status], ['tendriller-relay', 'once', 'blocked', undefined])
})

test('a large body goes through content, a redirect is refused and an interrupted write is never sent twice', { timeout: 180000 }, async t => {
  const { app, spawn, get } = await setup(t)
  await spawn(app, 'large', 'get')
  const large = new Uint8Array(64 * 1024).fill(65)
  const journal = memoryHttpJournal()
  await run(createEgressGateway(app, { owner: 'alice', watchFiles: false, journal, approve: () => 'once', fetchFn: async () => new Response(large) }))
  const receipt = JSON.parse((await get('large')).stdout)
  assert.equal(receipt.base64, undefined)
  assert.equal(receipt.bodyRef, 'cas:sha256-' + receipt.content.hash)
  assert.deepEqual(await readHttpBody(app, receipt), large)

  // A write whose tab went away mid-flight completes as uncertain after reload.
  await spawn(app, 'writer', 'post')
  const hanging = fetchStub((_, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))))
  const first = createEgressGateway(app, { owner: 'alice', watchFiles: false, journal, approve: () => 'origin', fetchFn: hanging })
  await first.tick()
  while (hanging.calls.length === 0) await new Promise(resolve => setTimeout(resolve, 10))
  first.stop()
  await first.idle()
  assert.equal((await get('writer')).status, 'waiting')
  const again = fetchStub(() => assert.fail('an uncertain write must not be sent again'))
  await run(createEgressGateway(app, { owner: 'alice', watchFiles: false, journal, approve: () => 'origin', fetchFn: again }))
  const uncertain = JSON.parse((await get('writer')).stdout)
  assert.deepEqual([uncertain.error, uncertain.approval, hanging.calls.length, again.calls.length], ['uncertain', 'once', 1, 0],
    'an uncertain write must not be sent again')

  await spawn(app, 'moved', 'get')
  await run(createEgressGateway(app, { owner: 'alice', watchFiles: false, approve: () => 'once',
    fetchFn: async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }) }))
  assert.equal(JSON.parse((await get('moved')).stdout).error, 'redirect')
})

test('a staged request file is released only for the device that wrote it', { timeout: 180000 }, async t => {
  const { app, other } = await setup(t)
  const stage = async (who, request) => {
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
  const read = path => app.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })
  const stat = path => app.query('vfs', { query: 'stat', arguments: { path } })
  const receipt = JSON.parse((await read('/.chronolog/responses/news.json')).text)
  assert.equal(receipt.via, 'direct')
  const requestEntry = await stat('/.chronolog/requests/news.json')
  assert.equal(await verifyHttpResponseFile({
    request: requests.get, receipt, logId: app.logId, requestEntry, responseEntry: await stat('/.chronolog/responses/news.json'),
  }), true)
  // A response file another device wrote does not verify.
  assert.equal(await verifyHttpResponseFile({
    request: requests.get, receipt, logId: app.logId, requestEntry, responseEntry: { createdBy: other.publicKeyHex },
  }), false)
  assert.equal(await read('/.chronolog/responses/closed.json'), null)
})

test('release refuses malformed requests without asking and requires an approval callback', async () => {
  const app = /** @type {any} a partial fake */ ({ publicKeyHex: 'ab', logId: 'log', content: {} })
  await assert.rejects(releaseHttpRequest(app, requests.get, /** @type {any} no approval callback */ ({})), /HTTP_APPROVAL_REQUIRED/)
  const approve = () => assert.fail('a malformed request must not be shown')
  for (const url of ['https://user@api.example.org/', 'https://api.example.org:443/x', 'https://ex%61mple.org/x']) {
    const receipt = present(await releaseHttpRequest(app, { ...requests.get, url }, { approve }))
    assert.deepEqual([receipt.approval, receipt.error, receipt.origin], ['denied', 'invalid', url.slice(0, url.indexOf('/', 8)).toLowerCase()])
  }
  const secret = present(await releaseHttpRequest(app, /** @type {typeof requests.get & { secret: string }} */ ({ ...requests.get, secret: 'secret:none' }), { approve }))
  assert.deepEqual([secret.approval, secret.error], ['denied', 'invalid'])
})

test('the gateway is portable: no node: imports, Buffer or process in its module graph', () => {
  const local = ['./operation.mjs', './stopped.mjs', './friendly-errors.mjs', './http-policy.mjs', './author-time.mjs', './drive-read.mjs', './base64.mjs', './process-writes.mjs', './step-refusals.mjs']
  for (const file of ['http.mjs', ...local.map(path => path.slice(2))]) {
    const source = readFileSync(new URL('../packages/wasm-os/src/' + file, import.meta.url), 'utf8')
    const imports = [...source.matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gmu)].map(m => m[1])
    assert.ok(imports.length > 0 || file === 'friendly-errors.mjs' || file === 'author-time.mjs' || file === 'base64.mjs' || file === 'step-refusals.mjs', file)
    assert.deepEqual(imports.filter(spec => !['@chronolog/peer-session/browser', ...local].includes(spec)), [], file)
    // base64.mjs may only feature-detect Node's Buffer, as a faster path; the test below runs it without.
    const checked = file === 'base64.mjs' ? source.replaceAll('const NodeBuffer = globalThis.Buffer', '') : source
    assert.doesNotMatch(checked, /\bBuffer\b|\bprocess\.\w|require\(|node:/u, file)
  }
})

test('base64 gives the same text and bytes with and without Node Buffer', async () => {
  const { base64ToBytes, bytesToBase64 } = await import('../packages/wasm-os/src/base64.mjs')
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
    async query(topic, input) {
      if (topic === 'procs') throw Error('UNKNOWN_TOPIC:procs')
      if (input.arguments.path.endsWith('/responses')) throw failure
      return []
    },
  }
  const gateway = createEgressGateway(/** @type {any} a partial fake */ (app), { owner: 'alice', approve: () => assert.fail('unexpected dispatch') })
  await assert.rejects(gateway.tick(), error => error === failure, 'a failed receipt scan must remain visible')
  Reflect.set(app, 'query', async () => null)
  assert.deepEqual(await gateway.tick(), [])
})

test('a fork\'s request is released into the fork, only for its owner and only when approved', { timeout: 180000 }, async t => {
  const { app, other, spawn, get } = await setup(t)
  const branch = await app.branch({ domain: 'os' })
  t.after(() => branch.close())
  // Both processes are spawned before the fork looks: it follows the log.
  await spawn(app, 'reader', 'get')
  await spawn(other, 'bobs', 'get')
  await app.sync()
  await branch.rebase()
  const forked = pid => /** @type {Promise<any>} */ (branch.query('procs', { query: 'get', arguments: { pid } }))
  const asked = []
  const fetchFn = fetchStub(() => new Response('ok', { headers: { 'content-type': 'text/plain' } }))
  const journal = memoryHttpJournal()
  const errors = []
  const gateway = createEgressGateway(app, {
    branch, owner: 'alice', watchFiles: false, fetchFn, journal, onError: error => errors.push(error),
    approve: async prompt => { asked.push(prompt.pid); return /** @type {const} */ ('once') },
  })
  await run(gateway)
  assert.deepEqual(errors, [])
  assert.deepEqual(asked, ['reader'], 'only the owner\'s own process is asked about')
  assert.equal(fetchFn.calls.length, 1)
  const done = await forked('reader')
  assert.equal(done.status, 'exited')
  assert.equal(JSON.parse(done.stdout).signer, app.publicKeyHex)
  assert.equal((await forked('bobs')).status, 'waiting')
  assert.equal((await get('reader')).status, 'waiting', 'the receipt went to the fork, not the parent')
  // The parent's gateway, with the same journal, delivers the same response without a second fetch.
  const parent = createEgressGateway(app, { owner: 'alice', watchFiles: false, fetchFn, journal, approve: async () => assert.fail('asked twice') })
  await run(parent)
  assert.equal((await get('reader')).stdout, done.stdout)
  assert.equal(fetchFn.calls.length, 1)
  // The parent's delivery is final, but the fork's gateway still runs on the same rows.
  await app.sync()
  await app.whenFinal('os')
  const [shared] = await journal.keys()
  parent.start()
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.deepEqual(await journal.keys(), [shared], 'a running fork keeps the row')
  parent.stop()
  gateway.stop()
  const next = createEgressGateway(app, { owner: 'alice', watchFiles: false, fetchFn, journal, approve: async () => assert.fail('asked twice') })
  next.start()
  t.after(() => next.stop())
  await until(async () => (await journal.keys()).length === 0, 'the row goes once no fork uses it')
  next.stop()
  // A denial on a fork sends nothing.
  await spawn(app, 'writer', 'post')
  const second = await app.branch({ domain: 'os' })
  t.after(() => second.close())
  const of = (/** @type {string} */ pid) => /** @type {Promise<any>} */ (second.query('procs', { query: 'get', arguments: { pid } }))
  await run(createEgressGateway(app, { branch: second, owner: 'alice', watchFiles: false, fetchFn, approve: async () => /** @type {const} */ ('denied') }))
  assert.equal(JSON.parse((await of('writer')).stdout).error, 'denied')
  // The fork signs as the session: the process tree there refuses a delivery for another account.
  const refusals = []
  await run(createEgressGateway(app, { branch: second, owner: 'bob', watchFiles: false, fetchFn, approve: async () => /** @type {const} */ ('denied'),
    onError: error => refusals.push(/** @type {{ reason?: string }} */ (error).reason) }))
  assert.deepEqual(refusals, ['proc:http_owner_required'])
  assert.equal((await of('bobs')).status, 'waiting')
  assert.equal(fetchFn.calls.length, 1)
})

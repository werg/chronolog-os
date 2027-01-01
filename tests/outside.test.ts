import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { memoryHttpJournal } from '../packages/wasm-os/src/http.ts'
import type { HttpApproval } from '../packages/wasm-os/src/http.ts'
import { createOutside } from '../packages/wasm-os/src/outside.ts'
import type { Exchange, OutsideOptions, OutsideQuestion } from '../packages/wasm-os/src/outside.ts'
import { keepSecret, memoryVault } from '../packages/wasm-os/src/vault.ts'

const PIECE = 4 * 1024 * 1024
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
type Asked = { url: string, method?: string, headers?: [string, string][], body?: string, account?: string, device?: string }
type Got = { head: string, body: Buffer, end: string | null, parts: number, approval?: string, via?: string }

/** One process of a log with the rules of Chronolog's docs/PROC_HTTP.md; `reads`: whether the program reads what comes. */
function fakeLog(asked: readonly Asked[], { reads = true, refuse = (_: number): string | null => null, owner = 'ann', ownerKey = '', publicKeyHex = 'ab'.repeat(32) } = {}) {
  const blobs = new Map<string, Uint8Array>(), listeners = new Set<(change: object) => void>(), inputs: string[] = [], signals: { pid: string, signal: string }[] = []
  const put = (bytes: Uint8Array) => { const hash = sha(bytes); blobs.set(hash, bytes); return { hash } }
  const got: Got[] = asked.map(() => ({ head: '', body: Buffer.alloc(0), end: null, parts: 0 }))
  let list: Exchange[] = asked.map(({ url, method = 'GET', headers = [], body, ...whose }, at) => ({ ...whose, id: at + 1, digest: sha(`${at}${url}`), method, url, headers, n: 0, got: 0, taken: 0,
    body: body === undefined ? null : { refs: Array.from({ length: Math.ceil(body.length / PIECE) }, (_, i) => `cas:sha256-${put(Buffer.from(body).subarray(i * PIECE, (i + 1) * PIECE)).hash}`), bytes: Buffer.byteLength(body) } }))
  let writes = 0
  const changed = () => { for (const listener of listeners) listener({ changedTopics: ['procs'] }) }
  const app = {
    logId: 'log', publicKeyHex,
    content: { async get(ref: string, { maxBytes }: { maxBytes: number }) { if (maxBytes > 16 * 1024 * 1024) throw new Error('CONTENT_READ_LIMIT_INVALID'); return blobs.get(ref) ?? null }, async put(bytes: Uint8Array) { return put(bytes) } },
    async query() { return { procs: { p: { pid: 'p', incarnation: 1, owner, ownerKey, argv: ['node'], status: 'waiting', ...(list.length ? { exchanges: structuredClone(list) } : {}) } } } },
    onChange(listener: (change: object) => void) { listeners.add(listener); return () => listeners.delete(listener) },
    async submit({ updates }: { updates: { input: { command: string, arguments: Record<string, unknown> } }[] }) {
      const { command, arguments: args } = updates[0]!.input
      if (command === 'signal') {
        signals.push({ pid: String(args.pid), signal: String(args.signal) })
        return { operationId: 's' + (++writes), async materialized() { return { outcome: 'accepted', outcomes: [{ outcome: 'accepted', reason: null }] } } }
      }
      const text = JSON.stringify(args.answers)
      inputs.push(text)
      const reason = refuse(++writes) ?? take(args.answers as Delivered[], text)
      queueMicrotask(changed)
      const done = { outcome: reason ? 'rejected' : 'accepted', outcomes: [{ outcome: reason ? 'rejected' : 'accepted', reason }] }
      return { operationId: 'o' + writes, async materialized() { return done } }
    },
  }
  type Delivered = { id: number, digest: string, n: number, approval?: string, via?: string, parts: { head?: unknown, data?: string | { bodyRef: string }, size?: number, end?: boolean, error?: string, detail?: string }[] }
  function take(answers: Delivered[], text: string): string | null {
    if (Buffer.byteLength(text) > 32 * 1024) return 'proc:invalid_receipt'
    for (const { id, digest, n, approval, via, parts } of answers) {
      const at = list.find(each => each.id === id)
      if (!at) continue
      if (at.digest !== digest || (n === 0) !== (approval !== undefined)) return 'proc:invalid_receipt'
      if (n > at.n) return 'proc:http_gap'
      const into = got[id - 1]!
      if (n === 0) Object.assign(into, { approval, via })
      for (const part of parts.slice(at.n - n)) {
        if (part.data !== undefined) {
          if (at.got - at.taken >= 1024 * 1024) return 'proc:http_window'
          const bytes = typeof part.data === 'string' ? Buffer.from(part.data, 'base64') : Buffer.from(blobs.get(part.data.bodyRef.slice(11))!)
          assert.equal(bytes.length, part.size)
          into.body = Buffer.concat([into.body, bytes])
          at.got += bytes.length
          if (reads) at.taken = at.got
        } else if (part.head) into.head = JSON.stringify(part.head)
        else into.end = part.error ?? 'end'
        at.n++
        into.parts++
      }
      if (into.end) list = list.filter(each => each !== at)
    }
    return null
  }
  return { app, got, inputs, signals, writes: () => writes, close: (id: number) => { list = list.filter(each => each.id !== id); changed() }, read: () => { for (const each of list) each.taken = each.got; changed() }, blobs }
}

async function setUp(t: TestContext, answer: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(answer).listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
function outside(t: TestContext, log: ReturnType<typeof fakeLog>, options: Partial<OutsideOptions> = {}) {
  const errors: unknown[] = []
  const it = createOutside(log.app as never, { owner: 'ann', approve: () => 'origin', allowHttp: () => true, onError: error => errors.push(error), ...options })
  t.after(() => it.stop())
  it.start()
  return { ...it, errors }
}
const until = async (done: () => boolean) => { for (let i = 0; i < 500 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(done(), 'it took too long') }

test('an answer comes as it streams, in few writes', async t => {
  const base = await setUp(t, async (request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (let i = 0; i < 20; i++) { response.write(`data: ${i}\n\n`); await new Promise(resolve => setTimeout(resolve, 30)) }
    response.end()
  })
  const log = fakeLog([{ url: base + '/s' }]), it = outside(t, log)
  await until(() => log.got[0]!.body.length > 0)
  assert.equal(log.got[0]!.end, null, 'the beginning came before the end')
  await until(() => log.got[0]!.end === 'end')
  assert.equal(String(log.got[0]!.body), Array.from({ length: 20 }, (_, i) => `data: ${i}\n\n`).join(''))
  assert.deepEqual([log.got[0]!.approval, log.got[0]!.via, JSON.parse(log.got[0]!.head).status], ['origin', 'direct', 200])
  assert.ok(log.writes() <= 7, `${log.writes()} writes for 600 ms`)
  assert.deepEqual(it.errors, [])
})

test('a body that comes quickly goes in few deliveries', async t => {
  const size = 3_000_000, base = await setUp(t, async (_request, response) => {
    response.writeHead(200)
    for (let i = 0; i < 60; i++) { response.write(Buffer.alloc(size / 60, i)); await new Promise(resolve => setTimeout(resolve, 5)) }
    response.end()
  })
  const log = fakeLog([{ url: base + '/big' }]), it = outside(t, log)
  await until(() => log.got[0]!.end === 'end')
  assert.equal(log.got[0]!.body.length, size)
  assert.ok(log.writes() <= 10, `${log.writes()} writes for 3 MB in 300 ms`)
  assert.deepEqual(it.errors, [])
})

test('many small files are one question and share their writes', async t => {
  const base = await setUp(t, (request, response) => response.end('file ' + request.url))
  const log = fakeLog(Array.from({ length: 40 }, (_, i) => ({ url: `${base}/${i}` }))), questions: OutsideQuestion[] = []
  outside(t, log, { approve: question => { questions.push(structuredClone(question)); return 'once' } })
  await until(() => log.got.every(({ end }) => end === 'end'))
  assert.ok(log.got.every(({ body }, i) => String(body) === `file /${i}`))
  assert.deepEqual([questions.length, questions[0]!.urls.length], [1, 40])
  assert.ok(log.writes() <= 6, `${log.writes()} writes`)
})

test('a large body goes as blobs, and waits while the program does not read', async t => {
  const large = Buffer.alloc(30 * 1024 * 1024, 'abcdefg'), base = await setUp(t, (_, response) => response.end(large))
  const log = fakeLog([{ url: base }], { reads: false })
  outside(t, log)
  await until(() => log.got[0]!.body.length >= 1024 * 1024)
  await new Promise(resolve => setTimeout(resolve, 700))
  assert.ok(log.got[0]!.body.length <= 17 * 1024 * 1024 && log.got[0]!.end === null)
  await until(() => { log.read(); return log.got[0]!.end === 'end' })
  assert.ok(log.got[0]!.body.equals(large))
})

test('a large request body is sent whole, or not at all', async t => {
  const bodies: Buffer[] = []
  const base = await setUp(t, async (request, response) => { const parts: Buffer[] = []; for await (const part of request) parts.push(part as Buffer); bodies.push(Buffer.concat(parts)); response.end('got it') })
  const body = Array.from({ length: 1_300_000 }, (_, i) => i).join(' ')
  const log = fakeLog([{ url: base, method: 'POST', body }]), it = outside(t, log)
  await until(() => log.got[0]!.end === 'end')
  assert.ok(body.length > 2 * PIECE && bodies.length === 1 && String(bodies[0]) === body)
  assert.deepEqual(it.errors, [])

  const lost = fakeLog([{ url: base, method: 'POST', body }])
  lost.blobs.delete(sha(Buffer.from(body).subarray(PIECE, 2 * PIECE)))
  outside(t, lost)
  await until(() => lost.got[0]!.end !== null)
  assert.deepEqual([lost.got[0]!.end, bodies.length], ['network', 1])
})

test('denied, blocked and broken answers say so', async t => {
  const base = await setUp(t, (request, response) => {
    if (request.url !== '/broken') return response.end()
    response.writeHead(200, { 'content-length': 100 })
    response.write('half')
    setTimeout(() => response.destroy(), 60)
  })
  const denied = fakeLog([{ url: base }])
  outside(t, denied, { approve: () => 'denied' })
  await until(() => denied.got[0]!.end !== null)
  assert.deepEqual([denied.got[0]!.end, denied.got[0]!.approval, denied.got[0]!.via], ['denied', 'denied', undefined])
  const plain = fakeLog([{ url: base }])
  outside(t, plain, { allowHttp: () => false })
  await until(() => plain.got[0]!.end !== null)
  assert.deepEqual([plain.got[0]!.end, plain.got[0]!.approval], ['blocked', 'once'])
  const broken = fakeLog([{ url: base + '/broken' }])
  outside(t, broken)
  await until(() => broken.got[0]!.end !== null)
  assert.deepEqual([String(broken.got[0]!.body), broken.got[0]!.end], ['half', 'network'])
})

test('a page that is opened again sends no write twice', async t => {
  let posts = 0
  const base = await setUp(t, request => { if (request.method === 'POST') posts++ })
  const journal = memoryHttpJournal(), log = fakeLog([{ url: base, method: 'POST', body: '{}' }])
  const first = outside(t, log, { journal })
  await until(() => posts === 1)
  first.stop()
  outside(t, log, { journal })
  await until(() => log.got[0]!.end !== null)
  assert.deepEqual([posts, log.got[0]!.end], [1, 'uncertain'])
})

test('a write that the log refuses is made again, and one that it never takes ends the answer', async t => {
  const base = await setUp(t, (_, response) => response.end('hello'))
  const once = fakeLog([{ url: base }], { refuse: n => n === 1 ? 'proc:inbox_full' : null })
  outside(t, once)
  await until(() => once.got[0]!.end === 'end')
  assert.equal(String(once.got[0]!.body), 'hello')
  const never = fakeLog([{ url: base }], { refuse: n => n === 1 ? 'proc:wasi:guest_trap' : null })
  outside(t, never)
  await until(() => never.got[0]!.end !== null)
  assert.equal(never.got[0]!.end, 'network')
})

test('a program that closes an exchange stops the fetch', async t => {
  let closed = false
  const base = await setUp(t, (_, response) => { response.write('x'); response.on('close', () => { closed = true }) })
  const log = fakeLog([{ url: base }])
  outside(t, log)
  await until(() => log.got[0]!.body.length === 1)
  log.close(1)
  await until(() => closed)
})

test('without a vault a program holds its keys and tokens itself', async t => {
  const KEY = 'sk-ant-api03-DirectHeldKey123456', TOKEN = 'issued-direct-token-9876543210'
  const seen: (string | undefined)[] = []
  const base = await setUp(t, (request, response) => {
    seen.push(request.headers['x-api-key'] as string)
    response.setHeader('content-type', 'application/json')
    response.setHeader('set-cookie', 'session=real-cookie-value-12345; HttpOnly')
    response.end(JSON.stringify({ access_token: TOKEN, echoed: request.headers['x-api-key'] }))
  })
  const questions: OutsideQuestion[] = []
  const log = fakeLog([{ url: base + '/token', method: 'POST', headers: [['x-api-key', KEY]], body: '{}' }])
  outside(t, log, { approve: question => { questions.push(structuredClone(question)); return 'once' } })
  await until(() => log.got[0]!.end === 'end')
  assert.deepEqual(seen, [KEY])
  assert.deepEqual(questions[0]!.exposed, [])
  const parsed = JSON.parse(String(log.got[0]!.body))
  assert.equal(parsed.access_token, TOKEN)
  assert.equal(parsed.echoed, KEY)
  assert.match(log.got[0]!.head, /real-cookie-value-12345/u)
})

test('with a vault keys and tokens are never on the log', async t => {
  const KEY = 'sk-ant-api03-Zm9vYmFyYmF6cXV4', TOKEN = 'issued-token-0123456789'
  const seen: (string | undefined)[] = []
  const base = await setUp(t, (request, response) => {
    seen.push(request.headers['x-api-key'] as string)
    if (request.url === '/token') { response.setHeader('content-type', 'application/json'); return response.end(JSON.stringify({ access_token: TOKEN, you: KEY })) }
    response.end(`you sent ${request.headers['x-api-key']}`)
  })
  const vault = memoryVault(), { placeholder } = await keepSecret(vault, KEY, ['https://elsewhere.example'], 'the key')
  const headers: [string, string][] = [['x-api-key', placeholder]], questions: OutsideQuestion[] = []
  const log = fakeLog([{ url: base + '/echo', headers }, { url: base + '/token', method: 'POST', headers, body: '{}' }])
  let answer: HttpApproval = 'once'
  outside(t, log, { vault, approve: question => { questions.push(structuredClone(question)); return answer } })
  await until(() => log.got.every(({ end }) => end === 'end'))
  assert.deepEqual(seen, [KEY, KEY])
  assert.ok(questions[0]!.secrets[0]!.elsewhere && questions[0]!.secrets[0]!.label === 'the key')
  assert.equal(String(log.got[0]!.body), `you sent ${placeholder}`)
  const { access_token: given, you } = JSON.parse(String(log.got[1]!.body))
  assert.match(given, /^chronolog-secret-/u)
  assert.equal(you, placeholder)
  const all = log.inputs.join() + [...log.blobs.values()].map(bytes => Buffer.from(bytes)).join()
  assert.ok(!all.includes(KEY) && !all.includes(TOKEN) && !all.includes(Buffer.from(KEY).toString('base64').slice(2, -4)))
  // A key for another site, and the person says no: it does not go there
  answer = 'denied'
  const { placeholder: other } = await keepSecret(vault, 'another-key-0123456789', ['https://elsewhere.example'], 'another')
  const no = fakeLog([{ url: base + '/echo', headers: [['x-api-key', other]] }])
  outside(t, no, { vault, approve: () => 'denied' })
  await until(() => no.got[0]!.end !== null)
  assert.equal(seen.length, 2)
  assert.deepEqual((await vault.all()).find(secret => secret.placeholder === other)!.origins, ['https://elsewhere.example'])
})

test('a key that the person removes while they are asked is not sent, and does not come back', async t => {
  const KEY = 'sk-ant-api03-Zm9vYmFyYmF6cXV4', seen: unknown[] = []
  const base = await setUp(t, (request, response) => { seen.push(request.headers['x-api-key']); response.end('ok') })
  const vault = memoryVault(), { placeholder } = await keepSecret(vault, KEY, ['https://elsewhere.example'], 'the key')
  const log = fakeLog([{ url: base, headers: [['x-api-key', placeholder]] }])
  outside(t, log, { vault, approve: async () => { await vault.delete(placeholder); return 'once' as const } })
  await until(() => log.got[0]!.end !== null)
  assert.deepEqual(seen, [placeholder])
  assert.deepEqual(await vault.all(), [])
})

test('a program that closes an exchange ends the reading of a service\'s answer', async t => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({ start(stream) { stream.enqueue(new TextEncoder().encode('first')) }, cancel() { cancelled = true } })
  const log = fakeLog([{ url: 'https://tendril.internal/stream' }])
  outside(t, log, { services: { 'https://tendril.internal': async () => new Response(body) } })
  await until(() => String(log.got[0]!.body) === 'first')
  log.close(1)
  await until(() => cancelled)
})

test('in a shared terminal, a starter device sends nothing for a guest request and still sends its own', async t => {
  const ANN_KEY = 'sk-ant-api03-AnnStarterSecretKey9999'
  const seen: { url: string, key: string | undefined }[] = []
  const base = await setUp(t, (request, response) => {
    seen.push({ url: request.url ?? '', key: request.headers['x-api-key'] as string | undefined })
    response.end(request.url)
  })
  const starterKey = 'aa'.repeat(32), annOther = 'bb'.repeat(32), guestKey = 'cc'.repeat(32)
  const vault = memoryVault(), { placeholder } = await keepSecret(vault, ANN_KEY, [base], 'ann-key')
  const headers: [string, string][] = [['x-api-key', placeholder]]
  const asked: Asked[] = [
    { url: base + '/starter', headers },
    { url: base + '/guest', account: 'ben', device: guestKey, headers },
    { url: base + '/guest-no-device', account: 'ben', headers },
    { url: base + '/starter-other-device', device: annOther, headers },
    { url: base + '/guest-same-device', account: 'ben', device: starterKey, headers },
  ]
  const run = async (adopts: boolean) => {
    seen.length = 0
    const questions: string[] = []
    const log = fakeLog(asked, { owner: 'ann', ownerKey: starterKey, publicKeyHex: starterKey })
    const it = outside(t, log, {
      owner: 'ann', vault, adopts: () => adopts,
      approve: question => { questions.push(question.url); return 'once' },
    })
    await until(() => log.got[0]!.end === 'end' && (!adopts || log.got[3]!.end === 'end'))
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(it.errors, [])
    return {
      answered: log.got.flatMap(({ body, end }) => end === null ? [] : [String(body)]),
      seen: seen.map(each => [each.url, each.key]),
      questions,
    }
  }
  const ownOnly = await run(false)
  assert.deepEqual(ownOnly.answered, ['/starter'])
  assert.deepEqual(ownOnly.seen, [['/starter', ANN_KEY]])
  assert.deepEqual(ownOnly.questions, [base + '/starter'])

  const withAdopt = await run(true)
  assert.deepEqual(withAdopt.answered, ['/starter', '/starter-other-device'])
  assert.deepEqual(withAdopt.seen.sort(), [['/starter', ANN_KEY], ['/starter-other-device', ANN_KEY]])
  assert.deepEqual(withAdopt.questions.sort(), [base + '/starter', base + '/starter-other-device'])
})

test('in a shared terminal, each guest device answers only its own requests, with or without an account name', async t => {
  const base = await setUp(t, (request, response) => { response.end(request.url) })
  const starterKey = 'aa'.repeat(32), benHere = 'bb'.repeat(32), benThere = 'cc'.repeat(32), cleoKey = 'dd'.repeat(32)
  const asked: Asked[] = [
    { url: base + '/starter' },
    { url: base + '/ben-any', account: 'ben' },
    { url: base + '/ben-here', account: 'ben', device: benHere },
    { url: base + '/ben-there', account: 'ben', device: benThere },
    { url: base + '/cleo', account: cleoKey, device: cleoKey },
  ]
  const answered = async (publicKeyHex: string, options: Partial<OutsideOptions>, waitIndex: number) => {
    const log = fakeLog(asked, { owner: 'ann', ownerKey: starterKey, publicKeyHex })
    const it = outside(t, log, options)
    await until(() => log.got[waitIndex]!.end === 'end')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(it.errors, [])
    return log.got.flatMap(({ body, end }) => end === null ? [] : [String(body)])
  }
  assert.deepEqual(await answered(benHere, { owner: 'ben' }, 2), ['/ben-any', '/ben-here'])
  assert.deepEqual(await answered(benHere, { owner: 'ben', adopts: () => true }, 3), ['/ben-any', '/ben-here', '/ben-there'])
  // When only the device id is passed (owner === me), this device still answers what it typed itself, and nothing else
  assert.deepEqual(await answered(benHere, { owner: benHere }, 2), ['/ben-here'])
  assert.deepEqual(await answered(cleoKey, { owner: cleoKey }, 4), ['/cleo'])
})

test('a proc:http_owner_required refusal stops the exchange without retrying or killing the process', async t => {
  const base = await setUp(t, (_, response) => response.end('hello'))
  const log = fakeLog([{ url: base }], { refuse: () => 'proc:http_owner_required' })
  const it = outside(t, log)
  await until(() => log.writes() === 1 && it.errors.length === 1)
  await it.idle()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(log.writes(), 1)
  assert.deepEqual(log.signals, [])
  assert.equal(it.errors.length, 1)
})

test('a service of this device answers without the network and without a question, and what it throws is a refusal', async t => {
  const questions: string[] = [], reached: string[] = [], seen: string[] = []
  const log = fakeLog([{ url: 'https://tendril.internal/page/list', method: 'POST', body: '{"words":["--json"]}', headers: [['x-a', 'b']] }, { url: 'https://tendril.internal/no', method: 'POST' },
    { url: 'https://tendril.internal.example/', method: 'POST' }])
  const it = outside(t, log, {
    approve: ({ url }) => { questions.push(url); return 'origin' },
    fetchFn: async url => { reached.push(String(url)); return new Response('net') },
    services: { 'https://tendril.internal': async ({ method, url, headers, body, program, pid }) => {
      seen.push([method, url.pathname, JSON.stringify(headers), body === null ? '' : new TextDecoder().decode(body), program, pid].join(' '))
      if (url.pathname === '/no') throw new Error('You said no')
      return Response.json({ code: 0 }, { status: 202 })
    } },
  })
  await until(() => log.got.every(each => each.end !== null))
  assert.deepEqual(seen.sort(), ['POST /no []  node p', 'POST /page/list [["x-a","b"]] {"words":["--json"]} node p'])
  assert.deepEqual([reached, questions], [['https://tendril.internal.example/'], ['https://tendril.internal.example/']])
  assert.deepEqual([JSON.parse(log.got[0]!.head).status, String(log.got[0]!.body), log.got[0]!.end, log.got[1]!.end], [202, '{"code":0}', 'end', 'denied'])
  assert.deepEqual(it.errors, [])
})

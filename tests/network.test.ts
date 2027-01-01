import assert from 'node:assert/strict'
import test from 'node:test'
import { openSandbox } from '../packages/wasm-os/src/sandbox.ts'
import { allowsSite, isLocalHost, networkAccess, networkApprover, networkOf, serveNetwork, setNetwork } from '../packages/wasm-os/src/network.ts'
import type { NetworkQuestion } from '../packages/wasm-os/src/network.ts'
import { outputTeller, runOnline } from '../packages/wasm-os/src/run-online.ts'
import { openJobOs } from './job-helpers.ts'

const question = (origin: string, more: Partial<NetworkQuestion> = {}): NetworkQuestion => ({ origin, method: 'GET', url: `${origin}/`, urls: [`${origin}/`], program: 'node', pid: 'p', ...more })

test('what a run prints is told once, also after a step that was taken back', () => {
  const told: string[] = [], tell = outputTeller(text => told.push(text))
  for (const text of ['one\n', 'one\ntwo\n', 'one\n', 'one\nthree\n', 'one\nthree\nfour\r', 'one\nthree\nfour\n']) tell(text)
  assert.deepEqual(told, ['one\n', 'two\n', 'three\n', 'four\n'])
})

test('an access list takes names, hosts and origins, and nothing else', () => {
  assert.deepEqual(networkAccess(['npm', 'API.example.com', '*.example.org', 'https://a.test:8443/', 'npm']),
    ['https://*.example.org', 'https://a.test:8443', 'https://api.example.com', 'https://api.npmjs.org', 'https://registry.npmjs.org'])
  assert.equal(networkAccess('any'), 'any')
  for (const wrong of ['all', undefined, ['*'], ['https://a.test/path'], ['https://me@a.test'], ['a b'], ['ftp://a.test'], [''], [7]]) assert.throws(() => networkAccess(wrong), /NETWORK_ACCESS_INVALID/u, JSON.stringify(wrong))
})

test('any is every site of the internet, and a machine nearby must be named', () => {
  for (const host of ['localhost', 'printer', 'nas.local', '127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.57', '169.254.169.254', '100.100.1.1', '0.0.0.0', '[::1]', '[fd00::1]', '[fe80::1]', '[::ffff:7f00:1]', 'metadata.google.internal', 'localhost.']) assert.ok(isLocalHost(host), host)
  for (const host of ['example.com', '1.1.1.1', '172.32.0.1', '[2606:4700::1111]', 'local.example.com']) assert.ok(!isLocalHost(host), host)
  assert.ok(allowsSite('any', 'https://example.com'))
  // Other spellings of 127.0.0.1
  for (const origin of ['https://2130706433', 'https://0x7f.1', 'https://127.1']) assert.ok(!allowsSite('any', origin), origin)
  assert.ok(allowsSite(networkAccess(['192.168.0.57:8443']), 'https://192.168.0.57:8443'))
  const listed = networkAccess(['*.example.org'])
  assert.deepEqual(['https://a.example.org', 'https://a.b.example.org', 'https://example.org', 'https://badexample.org', 'http://a.example.org', 'https://a.example.org:444'].map(origin => allowsSite(listed, origin)), [true, true, false, false, false, false])
})

test('a question comes only for what is not allowed, and always before a key goes to a new site', async () => {
  const asked: string[] = [], refused: string[] = []
  const approve = networkApprover({ access: () => 'any', ask: ({ origin }) => { asked.push(origin); return 'denied' }, onRefused: ({ origin }) => { refused.push(origin) } })
  assert.equal(await approve(question('https://a.test')), 'origin')
  assert.equal(await approve(question('https://a.test', { secrets: [{ label: 'KEY', elsewhere: false }] })), 'origin')
  assert.equal(await approve(question('https://b.test', { secrets: [{ label: 'KEY', elsewhere: true }] })), 'denied')
  assert.equal(await approve(question('https://localhost')), 'denied')
  assert.deepEqual([asked, refused], [['https://b.test', 'https://localhost'], ['https://b.test', 'https://localhost']])
  assert.equal(await networkApprover({ access: () => 'ask' })(question('https://a.test')), 'denied', 'nobody to ask')
})

test('an administrator says it for the OS, and a program then fetches what is allowed and nothing else', async t => {
  const os = await openJobOs(t, () => ({}), { os: {} })
  const fetched: string[] = []
  const fetchFn: typeof fetch = async input => { fetched.push(String(input)); return new Response('hello from outside') }
  const line = (site: string) => `node -e 'fetch("${site}/x").then(r => r.text()).then(t => console.log(t), e => { console.log("no: " + (e.cause ? e.cause.code : e)); process.exitCode = 3 })'`

  assert.equal(await networkOf(os.app), 'ask')
  const refused: string[] = [], onRefused = ({ origin }: NetworkQuestion) => { refused.push(origin) }
  const without = await runOnline(os.app, { cmd: line('https://a.test'), fetchFn, onRefused })
  assert.deepEqual([without.exitCode, fetched, refused], [3, [], ['https://a.test']], without.output)

  assert.deepEqual(await setNetwork(os.app, ['a.test']), ['https://a.test'])
  assert.deepEqual(await networkOf(os.app), ['https://a.test'])
  const shown: string[] = []
  const ran = await runOnline(os.app, { cmd: `${line('https://a.test')} && echo done > /mnt/done.txt`, fetchFn, onOutput: text => shown.push(text) })
  assert.deepEqual([ran.exitCode, ran.output, shown.join(''), fetched], [0, 'hello from outside\n', 'hello from outside\n', ['https://a.test/x']])
  assert.equal((await runOnline(os.app, { cmd: 'cat /mnt/done.txt', access: 'any' })).output, 'done\n')
  assert.equal((await runOnline(os.app, { cmd: line('https://b.test'), fetchFn, onRefused })).exitCode, 3)
  assert.equal(fetched.length, 1)

  // Said for one command it holds for that one; input and arguments reach the program as they are
  const args = await runOnline(os.app, { argv: ['node', '-e', 'process.stdin.on("data", d => process.stdout.write(d + "|" + process.argv[1]))', "it's $HOME"], stdin: 'typed "in"', access: 'any', fetchFn })
  assert.deepEqual([args.exitCode, args.output], [0, 'typed "in"|it\'s $HOME'])
  assert.equal((await runOnline(os.app, { cmd: 'exit 7', access: 'any' })).exitCode, 7)
  // What this device answers itself needs no site to be allowed
  const own = await runOnline(os.app, { cmd: line('https://own.internal'), access: ['a.test'], services: { 'https://own.internal': async ({ url }) => new Response(`own ${url.pathname}`) }, fetchFn })
  assert.deepEqual([own.output, fetched.length], ['own /x\n', 1])

  const stop = new AbortController(), waiting = runOnline(os.app, { cmd: 'echo up; sleep 1000', access: 'any', pid: 'stopped', signal: stop.signal, onOutput: () => { stop.abort(new Error('enough')) } })
  await assert.rejects(waiting, /enough/u)
  assert.equal((await os.proc('stopped')).status, 'killed')
})

test('sandbox.exec with the network takes the account name and holds to maxFuel, as without it', async t => {
  const os = await openJobOs(t, () => ({}), { os: {} }), sandbox = await openSandbox(os.app, { name: 'dev', accountName: 'ada' })
  const who = await sandbox.exec('whoami', { network: 'any' })
  assert.deepEqual([who.ok, who.stdout], [true, 'ada\n'])
  // It waits with its fuel spent, and so is stopped there
  const over = await sandbox.exec('echo up; sleep 1000', { network: 'any', maxFuel: 1 })
  assert.deepEqual([over.ok, over.exitCode, over.failure?.code, over.telemetry.fuelLimit], [false, 152, 'SIGXCPU', 1])
  assert.equal((await sandbox.exec('echo in time', { network: 'any', maxFuel: 1_000_000_000 })).stdout, 'in time\n')
})

test('sandbox.exec goes online where the OS says so, and stays inside otherwise', async t => {
  const os = await openJobOs(t, () => ({}), { os: {} }), real = globalThis.fetch
  t.after(() => { globalThis.fetch = real })
  globalThis.fetch = async () => new Response('outside')
  const sandbox = await openSandbox(os.app, { name: 'dev' }), cmd = `node -e 'fetch("https://a.test").then(r => r.text()).then(console.log, () => { process.exitCode = 3 })'`
  assert.equal((await sandbox.exec(cmd)).ok, false)
  const once = await sandbox.exec(cmd, { network: ['a.test'] })
  assert.deepEqual([once.ok, once.stdout], [true, 'outside\n'])
  await setNetwork(os.app, 'any')
  assert.equal((await sandbox.exec(cmd)).stdout, 'outside\n')
  assert.equal((await sandbox.exec(cmd, { network: false })).ok, false)
  assert.equal((await sandbox.exec('echo plain')).stdout, 'plain\n')
})

test('an OS keeps an access list only in the form that network.ts gives it', async t => {
  const { app } = await openJobOs(t, () => ({}))
  const keep = async (network: unknown) => (await (await app.submit({ updates: [{ topic: 'os/dev', command: 'applyEnv', input: { packages: {}, expected: {}, policy: { network } } }] })).materialized()).rejectionCode
  for (const wrong of ['all', ['a.test'], ['https://a.test/x'], ['https://me@a.test'], Array(257).fill('https://a.test'), {}]) assert.equal(await keep(wrong), 'os:invalid_policy', JSON.stringify(wrong))
  for (const right of ['any', 'ask', ['https://*.a.test', 'https://b.test:8443']]) { assert.equal(await keep(right), null); assert.deepEqual(await networkOf(app), right) }
})

test('serveNetwork resolves the device account when owner is omitted', async t => {
  const myKey = 'aa'.repeat(32), otherMyDevice = 'bb'.repeat(32), guestKey = 'cc'.repeat(32)
  const fetched: string[] = [], errors: unknown[] = []
  let list = [
    { id: 1, digest: '1'.repeat(64), method: 'GET', url: 'https://a.test/mine-elsewhere', headers: [], body: null, n: 0, got: 0, taken: 0, device: otherMyDevice },
    { id: 2, digest: '2'.repeat(64), method: 'GET', url: 'https://a.test/guest', headers: [], body: null, n: 0, got: 0, taken: 0, account: 'bob', device: guestKey },
  ]
  const listeners = new Set<(change: object) => void>()
  const app = {
    logId: 'log', publicKeyHex: myKey,
    session: { authority: { account: (key: string) => key === myKey ? 'alice' : undefined } },
    content: { async get() { return null }, async put() { return { hash: '0'.repeat(64) } } },
    async query(topic: string) {
      if (topic !== 'procs') return null
      return { procs: { p: { pid: 'p', incarnation: 1, owner: 'alice', ownerKey: myKey, argv: ['node'], status: 'waiting', ...(list.length ? { exchanges: structuredClone(list) } : {}) } } }
    },
    async simulate() { return { outcomes: [{ outcome: 'accepted' }] } },
    onChange(listener: (change: object) => void) { listeners.add(listener); return () => listeners.delete(listener) },
    async submit({ updates }: { updates: { input: { arguments: { answers?: { id: number }[] } } }[] }) {
      const answered = new Set((updates[0]!.input.arguments.answers ?? []).map(a => a.id))
      list = list.filter(x => !answered.has(x.id))
      queueMicrotask(() => { for (const listener of listeners) listener({ changedTopics: ['procs'] }) })
      return { operationId: 'o1', async materialized() { return { outcome: 'accepted', outcomes: [{ outcome: 'accepted', reason: null }] } } }
    },
  }
  const served = serveNetwork(app as never, {
    access: 'any', topics: ['procs'], drive: null, adopts: () => true,
    fetchFn: async input => { fetched.push(String(input)); return new Response('ok') },
    onError: error => errors.push(error),
  })
  t.after(() => served.stop())
  for (let i = 0; i < 200 && list.some(x => x.id === 1); i++) await new Promise(resolve => setTimeout(resolve, 10))
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual(fetched, ['https://a.test/mine-elsewhere'])
  assert.deepEqual(list.map(x => x.id), [2])
  assert.deepEqual(errors, [])
})

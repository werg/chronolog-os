// SPDX-License-Identifier: MIT
// Root by consensus: the sudo vote reducer's guards (run as plain JS with its builtins stubbed),
// then the whole path on a real log: shell `sudo`, votes from other accounts, and the requester's
// single root run that installs a package no non-administrator could install directly.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService, type LogSubmission } from '@chronolog/peer-session'
type LogSubmissionUpdate = LogSubmission['updates'][number]
import { casRef, putBlobDag, putPackageDag } from '@chronolog/peer-session/kernel'
import { MemoryBytesStore } from '@chronolog/records'
import { bindOsServices, claimOsAccount, createOs, prepareOsServiceBindings, runOnOs, setSudoRules, upgradeOsServices } from '../packages/wasm-os/src/os.ts'
import { bindInstalledOs } from '../packages/wasm-os/src/os-browser.ts'
import { sudoView, SUDO_EXECUTE_MS, SUDO_VOTE_MS, type SudoRequest } from '../packages/wasm-os/src/accounts.ts'
import type { OsApp } from '../packages/wasm-os/src/shapes.ts'
import { openGuestWrites, quickSettlement } from './helpers.ts'
import { seedStandardModules } from '@chronolog/materializer'
import { present } from './present.ts'

const src = resolve(import.meta.dirname, '../packages/wasm-os/src')
const href = (file: string) => pathToFileURL(resolve(src, file)).href
Object.assign(globalThis, {
  __sudoTopicStubs: {
    sha256: (text: string) => createHash('sha256').update(text).digest('hex'),
    componentProgram: (component: unknown) => component,
  },
})
const stubbed = stripTypeScriptTypes(readFileSync(resolve(src, 'os-services-topic.ts'), 'utf8'), { mode: 'strip' })
  .replace("import { sha256 } from 'chronolog:crypto'", 'const { sha256 } = globalThis.__sudoTopicStubs')
  .replace("import { componentProgram } from 'chronolog/reducer'", 'const { componentProgram } = globalThis.__sudoTopicStubs')
  .replace("from './accounts.ts'", `from '${href('accounts.ts')}'`)
  .replace("from './staged-topic.ts'", `from '${href('staged-topic.ts')}'`)
const { sudo, requests, mail, MAILBOX_MAX, MAIL_MAX } = await import(`data:text/javascript,${encodeURIComponent(stubbed)}`)

const T0 = 1_000_000
const accounts = { ann: { user: 'ann', uid: 1001 }, bob: { user: 'bob', uid: 1002 }, cat: { user: 'cat', uid: 1003 }, dan: { user: 'dan', uid: 1004 } }
const argv = ['chronolog', 'pkg', 'install', 'hello', `cas:sha256-${'1'.repeat(64)}`]

// A unit harness: `os` is the OS topic state the sudo reducer reads in the same fact.
type HarnessExtra = { opId?: string, operationId?: string, at?: number, tx?: Record<string, unknown> }
type HarnessUpdate = { topic: string, input: Record<string, unknown> }
type HarnessState = { requests: Record<string, SudoRequest & { id: string, quorum?: number, [key: string]: unknown }> }
function harness({ minQuorum, voters }: { minQuorum?: number, voters?: string } = {}) {
  let state: HarnessState | null = null
  const os = { accounts }
  let ran: Record<string, unknown> | null = null
  const config = { accountsTopic: 'os/dev', ...(minQuorum ? { minQuorum } : {}), ...(voters ? { voters } : {}) }
  /** The deadlines this topic named, as the fold keeps them */
  const deadlines: Set<number> = new Set()
  const ctx = (at: number) => ({ config, topic: (name: string) => name === 'os/dev' ? os : null, resultOf: (i: number) => i === 0 ? ran : null,
    deadline: (time: number) => { deadlines.add(time); return time },
    before: (time: number) => {
      assert.ok(deadlines.has(time), 'a rule goes only by a deadline the topic named')
      return at < time
    } })
  const act = (account: string, action: string, args: Record<string, unknown>, extra: HarnessExtra = {}) => {
    const tx = { author: 'k'.repeat(64), account, opId: extra.opId ?? `op-${account}-${action}`, operationId: extra.operationId ?? 'o',
      authorTimestampMs: extra.at ?? T0, clockMs: T0, updateIndex: 0, payload: { action, ...args }, ...extra.tx }
    const result = sudo.reduce(state, tx, ctx(tx.authorTimestampMs))
    if (result.ok) state = result.state
    return result.ok ? 'ok' : result.code
  }
  const request = (account: string, quorum: number, extra?: HarnessExtra) => {
    assert.equal(act(account, 'request', { argv, cwd: '/mnt', quorum }, extra), 'ok')
    return Object.values(present(state).requests).at(-1)!.id
  }
  // The fact a requester's tab submits: [os/dev run, sudo execute]. `row` is the
  // OS topic's record of that run, as a granted root run answers it.
  const execute = (account: string, id: string, { row = {}, at = T0 + 1000, opId = `exec-${account}`, updates, index }: { row?: Record<string, unknown>, at?: number, opId?: string, updates?: HarnessUpdate[], index?: number } = {}) => {
    const root = { opId, principal: account, user: 'root', command: { argv, cwd: '/mnt' }, sudo: id, ...row }
    ran = root
    updates ??= [{ topic: 'os/dev', input: { command: root.command } }, { topic: 'sudo', input: { command: 'execute', arguments: { id } } }]
    return act(account, 'execute', { id }, { opId, operationId: opId, at, tx: { updates, updateIndex: index ?? updates.length - 1 } })
  }
  return { act, request, execute, get: (id: string) => present(state).requests[id] }
}

/** A mail ledger that starts with `messages`, folded outside of a log. */
function mailHarness(messages: readonly Record<string, unknown>[] = []) {
  let state = { format: 'chronolog-mail/v1', messages }, n = 0
  const ctx = { config: { accountsTopic: 'os/dev' }, topic: () => ({ accounts }) }
  return {
    act(account: string, action: string, args: Record<string, unknown>): string {
      const opId = `op-${++n}`
      const result = mail.reduce(state, { author: 'k'.repeat(64), account, opId, operationId: opId, authorTimestampMs: T0 + n, clockMs: T0, updateIndex: 0, payload: { action, ...args } }, ctx)
      if (result.ok) state = result.state
      return result.ok ? 'ok' : result.code
    },
    mailbox: (to: string): { id: string, body: string, bytes: number, readMs?: number }[] => mail.query(state, { query: 'mailbox', to }),
    get count() { return state.messages.length },
  }
}
const ownMail = (n: number, to: string, extra: Record<string, unknown> = {}) => Array.from({ length: n }, (_, i) => ({
  to, body: `old ${i}`, from: { user: 'ann', uid: 1001 }, timeMs: i, id: `${to}-${i}`, bytes: 100, ...extra }))

test('a full mailbox makes room with the oldest mail that was read, and never with unread mail', () => {
  const h = mailHarness([...ownMail(MAILBOX_MAX.messages, 'bob'), ...ownMail(1, 'cat', { readMs: 1 })])
  assert.equal(h.act('ann', 'send', { to: 'bob', body: 'new' }), 'mail:mailbox_full')
  assert.equal(h.mailbox('bob').length, MAILBOX_MAX.messages, 'a refused message changes nothing')
  assert.equal(h.act('ann', 'send', { to: 'cat', body: 'new' }), 'ok', 'another mailbox has room')
  assert.equal(h.act('ann', 'read', { ids: ['bob-5'] }), 'mail:not_yours', 'only the recipient says what is read')
  assert.equal(h.act('bob', 'read', { ids: ['bob-7', 'bob-5', 'gone'] }), 'ok')
  assert.equal(h.act('ann', 'send', { to: 'bob', body: 'first' }), 'ok')
  let bodies = h.mailbox('bob').map(message => message.body)
  assert.deepEqual([bodies.length, bodies.includes('old 5'), bodies.includes('old 7'), bodies.at(-1)], [MAILBOX_MAX.messages, false, true, 'first'])
  assert.equal(h.act('ann', 'send', { to: 'bob', body: 'second' }), 'ok')
  assert.equal(h.act('ann', 'send', { to: 'bob', body: 'third' }), 'mail:mailbox_full', 'all that is left is unread')
  bodies = h.mailbox('bob').map(message => message.body)
  assert.deepEqual([bodies.includes('old 7'), bodies.includes('old 0'), bodies.at(-1)], [false, true, 'second'])
  assert.equal(h.mailbox('cat').length, 2, 'the mail of others stays')
})

test('mail is bounded in bytes too, for one mailbox and for all', () => {
  const half = { bytes: MAILBOX_MAX.bytes / 2 }
  const h = mailHarness(ownMail(2, 'bob', half))
  assert.equal(h.act('ann', 'send', { to: 'bob', body: 'x' }), 'mail:mailbox_full')
  assert.equal(h.act('bob', 'read', { ids: ['bob-1'] }), 'ok')
  assert.equal(h.act('ann', 'send', { to: 'bob', body: 'x' }), 'ok')
  assert.deepEqual(h.mailbox('bob').map(message => message.body), ['old 0', 'x'])
  // Mailboxes that are not full, together
  const many = Array.from({ length: MAIL_MAX.bytes / half.bytes }, (_, i) => ownMail(1, `user${i}`, half)).flat()
  assert.equal(mailHarness(many).act('ann', 'send', { to: 'bob', body: 'x' }), 'mail:store_full')
  const read = mailHarness(many.map((message, i) => i === 3 ? { ...message, readMs: 1 } : message))
  assert.equal(read.act('ann', 'send', { to: 'bob', body: 'x' }), 'ok')
  assert.deepEqual([read.count, read.mailbox('user3').length, read.mailbox('user2').length], [many.length, 0, 1])
})

test('mail from before it could be marked is unread, and can be read and make room', () => {
  const from = { user: 'ann', uid: 1001 }
  const h = mailHarness([{ to: 'bob', body: 'grüße 🎈', from, timeMs: 1 }, { to: 'bob', body: 'two', from, timeMs: 2 }])
  const [first, second] = h.mailbox('bob')
  assert.equal(present(first).bytes, Buffer.byteLength(JSON.stringify({ to: 'bob', body: 'grüße 🎈', from, timeMs: 1 })))
  assert.notEqual(present(first).id, present(second).id)
  assert.equal(h.act('bob', 'read', { ids: [present(first).id] }), 'ok')
  assert.deepEqual(h.mailbox('bob').map(message => [message.id, message.readMs]), [[present(first).id, T0 + 1], [present(second).id, undefined]])
  for (const args of [{ ids: [] }, { ids: [7] }, { ids: ['x'], all: true }, {}]) assert.equal(h.act('bob', 'read', args), 'mail:invalid_read')
  assert.equal(h.act('nobody', 'read', { ids: ['x'] }), 'mail:no_account')
})

test('a sudo vote closes at its deadline, and the bound minimum quorum raises a low one', () => {
  const h = harness()
  const late = h.request('ann', 2)
  assert.equal(h.act('bob', 'vote', { id: late, approve: true }, { at: T0 + SUDO_VOTE_MS }), 'sudo:expired', 'no vote at or after the deadline')
  assert.equal(present(sudoView(h.get(late), T0 + SUDO_VOTE_MS)).status, 'expired')
  assert.equal(h.act('bob', 'vote', { id: late, approve: true }, { at: T0 + SUDO_VOTE_MS - 1 }), 'ok')
  assert.equal(h.act('bob', 'request', { argv, cwd: '/mnt', quorum: 2, requestedBy: 'ann' }), 'sudo:invalid_request',
    'a caller-supplied requester is rejected')
  const high = harness({ minQuorum: 3 })
  assert.equal(present(high.get(high.request('ann', 1))).quorum, 3)
})

test('an anonymous guest neither asks for root nor votes unless the binding lets anyone, and a members-only vote counts members', () => {
  // The runtime marks a guest's fact with tx.guest: account null when it carries no sign-in
  const anon = { tx: { guest: { account: null } } }
  const signedIn = { tx: { guest: { account: 'github:cat' } } }
  const ask = (h: ReturnType<typeof harness>, account: string, quorum: number, extra?: HarnessExtra) => h.act(account, 'request', { argv, cwd: '/mnt', quorum }, extra)

  // Default (signed-in): alone and anonymous, quorum 1 was instant root; now it is refused
  const h = harness()
  assert.equal(ask(h, 'dan', 1, anon), 'sudo:voter_not_allowed', 'an anonymous guest cannot ask for root by default')
  const id = h.request('ann', 3)
  assert.equal(h.act('dan', 'vote', { id, approve: true }, anon), 'sudo:voter_not_allowed', 'an anonymous ballot does not count by default')
  assert.equal(present(h.get(id)).yes, 1)
  assert.equal(h.act('cat', 'vote', { id, approve: true }, signedIn), 'ok')
  assert.equal(h.act('bob', 'vote', { id, approve: true }), 'ok')
  assert.equal(present(h.get(id)).status, 'approved')
  assert.equal(h.act('dan', 'vote', { id, approve: false }), 'sudo:voting_closed', 'a settled vote stays settled')

  // The Desktop's binding: members only, at least two yes votes
  const desk = harness({ voters: 'members', minQuorum: 2 })
  assert.equal(ask(desk, 'cat', 2, signedIn), 'sudo:voter_not_allowed', 'a members-only vote refuses a signed-in guest')
  const own = desk.request('ann', 1)
  assert.deepEqual([present(desk.get(own)).quorum, present(desk.get(own)).status], [2, 'voting'], 'no member approves their own root alone')
  assert.equal(desk.act('cat', 'vote', { id: own, approve: true }, signedIn), 'sudo:voter_not_allowed')
  assert.equal(desk.act('dan', 'vote', { id: own, approve: true }, anon), 'sudo:voter_not_allowed')
  assert.equal(desk.act('bob', 'vote', { id: own, approve: true }), 'ok')
  assert.equal(present(desk.get(own)).status, 'approved')

  // Only an explicit opt-in counts anonymous ballots; an unknown policy admits nobody
  const open = harness({ voters: 'anyone' })
  assert.equal(ask(open, 'dan', 2, anon), 'ok', 'anyone means anonymous guests too')
  assert.equal(ask(harness({ voters: 'everyone' }), 'ann', 2), 'sudo:voter_not_allowed', 'an unknown voter policy admits nobody')
})

test('an approval executes only at the end of its own root run, and only for a bounded time', () => {
  const h = harness()
  const id = h.request('ann', 2)
  assert.equal(h.act('bob', 'vote', { id, approve: true }), 'ok')
  assert.equal(h.execute('ann', id, { row: { user: 'ann' } }), 'sudo:execute_outside_run', 'the run must have been granted root')
  assert.equal(h.execute('ann', id, { row: { sudo: 'other' } }), 'sudo:execute_outside_run')
  const executeUpdate = { topic: 'sudo', input: { command: 'execute', arguments: { id } } }
  assert.equal(h.execute('ann', id, { updates: [{ topic: 'os/dev', input: {} }, executeUpdate, { topic: 'vfs', input: {} }], index: 1 }),
    'sudo:execute_outside_run', 'execute is the last update of the fact')
  assert.equal(h.execute('ann', id, { row: { brings: [argv[4]] } }), 'ok')
  assert.equal(present(h.get(id)).executed, null, 'a run that lacks packages changed nothing, so it does not use the approval')
  assert.equal(h.act('ann', 'execute', { id }), 'sudo:execute_outside_run', 'execute alone does nothing')
  assert.equal(h.execute('ann', id, { at: T0 + SUDO_VOTE_MS + SUDO_EXECUTE_MS }), 'sudo:expired', 'an approval is usable for a bounded time')
  assert.equal(h.execute('ann', id), 'ok')
})

test('finished sudo requests make room, and one that can still run stays', () => {
  const h = harness(), DAY = 24 * 60 * 60 * 1000
  const approved = h.request('ann', 1, { opId: 'first', at: T0 })
  for (let i = 0; i < 256; i++) h.request('bob', 2, { opId: 'op-' + i, at: T0 + 1 + i })
  assert.equal(present(h.get(approved)).status, 'approved', 'its command may still run')
  h.request('bob', 2, { opId: 'later', at: T0 + DAY })
  assert.equal(h.get(approved), undefined)
  assert.ok(h.get('later:0:0') && h.get('op-255:0:0'))
})

test('requests that nobody answered in time do not count against who asks', () => {
  let state: { requests: Record<string, { status: string }> } | null = null, op = 0
  const ctx = { logId: 'log', config: { accountsTopic: 'os/dev' }, topic: () => ({ accounts }) }
  const ask = (at: number): string => {
    const result = requests.reduce(state, { author: 'k'.repeat(64), account: 'ann', opId: 'op-' + ++op, operationId: 'o', authorTimestampMs: at, clockMs: at, updateIndex: 0,
      payload: { action: 'request', kind: 'ledger.pay', body: {} } }, ctx)
    if (result.ok) state = result.state
    return result.ok ? 'ok' : result.code
  }
  for (let i = 0; i < 32; i++) assert.equal(ask(T0), 'ok')
  assert.equal(ask(T0), 'requests:too_many_open')
  assert.equal(ask(T0 + 15 * 24 * 60 * 60 * 1000), 'ok')
  assert.equal(Object.keys(present(state as { requests: object } | null).requests).length, 1)
})

// ---- The whole path on a real log ----

const update = (topic: string, command: string, args: Record<string, unknown>) => ({ topic, command, input: { command, arguments: args } })

async function openRoom(t: test.TestContext, now = Date.now, os: Partial<import('../packages/wasm-os/src/os.ts').CreateOsOptions> = {}): Promise<{ admin: LogApplicationSession, bob: LogApplicationSession, cat: LogApplicationSession, open: () => Promise<LogApplicationSession>, stranger: () => Promise<LogApplicationSession>, trusting: () => Promise<LogApplicationSession> }> {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), now })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator })
  const open = async (identity: ReturnType<typeof createLogIdentity>, policy: import('./helpers.ts').DerivePolicy = { mode: 'execute' }) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(),
      syncIntervalMs: 0, prefetch: false, now, derive: { policy } })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const admin = await open(creator)
  await createOs(admin, { name: 'dev', sudoTopic: 'sudo', packages: {}, ...os })
  await bindOsServices(admin, { name: 'dev', mail: null })
  await claimOsAccount(admin, { name: 'dev', accountName: 'ann' })
  const peers: Record<string, LogApplicationSession> = {} // bob and cat
  const keys: Record<string, string> = {}
  for (const name of ['bob', 'cat']) {
    const identity = createLogIdentity()
    keys[name] = identity.id
    await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: identity.publicKeyHex, role: 'writer' })
    peers[name] = await open(identity)
    await claimOsAccount(peers[name], { name: 'dev', accountName: name })
  }
  for (const app of [admin, ...Object.values(peers)]) await app.sync()
  // A replica that re-executes every command, and one that trusts bob's signed execution claims.
  const bob = present(peers.bob), cat = present(peers.cat)
  const bobKey = present(keys.bob)
  return { admin, bob, cat, open: () => open(creator), stranger: () => open(createLogIdentity()),
    trusting: () => open(createLogIdentity(), { mode: 'trust', trustedSigners: new Set([bobKey]), threshold: 1 }) }
}

test('a fresh OS and its pending account services share one binding batch and preserve the service policy after reopen', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: identity })
  const open = async () => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false })
    t.after(() => app.close())
    return app
  }
  const admin = await open()
  const module = casRef(await admin.cas.put(new TextEncoder().encode(
    'export default { reduce(state) { return { ok: true, state }; }, query(state) { return state; } }'
  ), [], 'public'))
  const options = { minQuorum: 2, voters: 'members' as const }
  const batches: (string | readonly string[])[][] = []
  const bindTopics = admin.session.bindTopics.bind(admin.session)
  admin.session.bindTopics = async list => {
    batches.push(list.map(binding => binding.topic))
    return bindTopics(list)
  }
  await bindInstalledOs(admin, { topic: 'os/dev', drive: 'vfs', module, imports: await seedStandardModules(admin.cas), config: {},
    alsoBind: () => prepareOsServiceBindings(admin, options) } as unknown as Parameters<typeof bindInstalledOs>[1])
  assert.deepEqual(batches, [['os/dev', 'vfs', 'mail', 'sudo']])
  await assert.rejects(() => prepareOsServiceBindings(admin, options), /OS_SERVICE_TOPICS_INVALID/)
  const read = (app: LogApplicationSession) => [...present(app.session.authority).latest().registers.bindings].filter(([topic]) => ['mail', 'sudo'].includes(topic))
    .map(([topic, { config }]) => [topic, { ...(config as Record<string, unknown>) }])
  const expected = [
    ['mail', { accountsTopic: 'os/dev', takesFrom: ['os/dev'], clockBehindMs: 86_400_000 }], ['sudo', { accountsTopic: 'os/dev', takesFrom: ['os/dev'], clockBehindMs: 86_400_000, minQuorum: 2, voters: 'members' }],
  ]
  assert.deepEqual(read(admin), expected)
  await admin.close()
  const reopened = await open()
  await reopened.caughtUp()
  assert.deepEqual(read(reopened), expected)
})

async function settle(app: LogApplicationSession, updates: LogSubmissionUpdate[], operationId = `op.${globalThis.crypto.randomUUID()}`, from?: Awaited<ReturnType<LogApplicationSession['simulate']>>) {
  const done = await (await app.submit({ operationId, updates, ...(from && { from }) })).materialized()
  await app.sync()
  return done.outcome === 'accepted' ? 'accepted' : done.rejectionCode
}

// The fact the requester's tab submits once the vote passes.
const rootRunOf = (request: SudoRequest & { id: string }, { argv = request.argv, cwd = request.cwd, id = request.id, brings = ([] as string[]) } = {}) => [
  { topic: 'os/dev', command: 'run', input: { command: { argv, cwd }, brings } },
  update('sudo', 'execute', { id }),
]
const rootRun = (app: LogApplicationSession, request: SudoRequest & { id: string }, change = {}, operationId?: string) => settle(app, rootRunOf(request, change), operationId)

test('a member takes a free name and keeps it, and nobody else changes it but an administrator', async t => {
  const { admin, bob, cat } = await openRoom(t)
  const put = async (app: LogApplicationSession, text: string) => casRef((await putBlobDag(app.cas, new TextEncoder().encode(text), 'public')).hash)
  const install = async (app: LogApplicationSession, name: string, text: string) => settle(app, [{ topic: 'os/dev', command: 'installPackage', input: { name, ref: await put(app, text) } }])
  const remove = (app: LogApplicationSession, name: string) => settle(app, [{ topic: 'os/dev', command: 'removePackage', input: { name } }])
  const packages = async () => Object.keys((await bob.query<{ packages: Record<string, unknown> }>('os/dev', null)).packages).sort()
  const before = await packages()

  assert.equal(await install(bob, 'hello', 'one'), 'accepted')
  await cat.sync()
  assert.equal(await install(cat, 'hello', 'mine now'), 'os:admin_only', 'a name somebody has stays theirs')
  assert.equal(await remove(cat, 'hello'), 'os:admin_only')
  assert.equal(await install(bob, 'hello', 'two'), 'accepted')
  await admin.sync()
  assert.equal(await install(admin, 'hello', 'three'), 'accepted')
  await bob.sync()
  assert.equal(await remove(bob, 'hello'), 'os:admin_only', "what an administrator put there is the administrator's")
  assert.equal(await install(bob, 'bye', 'one'), 'accepted')
  assert.deepEqual(await packages(), [...before, 'bye', 'hello'].sort())
  assert.equal(await remove(bob, 'bye'), 'accepted')
  assert.deepEqual(await packages(), [...before, 'hello'].sort())
})

test("a member's run installs and removes by the rule of the direct command, and changes nothing where that refuses", async t => {
  const room = await openRoom(t)
  const { admin, bob, cat } = room
  const put = async (app: LogApplicationSession, text: string) => casRef((await putBlobDag(app.cas, new TextEncoder().encode(text), 'public')).hash)
  const state = (app: LogApplicationSession) => app.query<{ packages: Record<string, Record<string, unknown> | undefined> }>('os/dev', null)
  const file = (app: LogApplicationSession, path: string) => app.query('vfs', { query: 'stat', arguments: { path } })
  // What the terminal itself would ask a vote for is staged all the same: the rule is the OS's
  const forced = (app: LogApplicationSession, cmd: string) => runOnOs(app, { name: 'dev', cmd: `echo x > /mnt/tried; CHRONOLOG_NEEDS_VOTE='[]' chronolog pkg ${cmd}` })
  const ref = await put(bob, 'hello'), other = await put(cat, 'mine now')

  const install = { name: 'dev', operationId: 'bob-installs', cmd: `echo x > /mnt/made; chronolog pkg install hello ${ref} greeter` }
  const ran = await runOnOs(bob, install)
  assert.equal(ran.result?.exitCode, 0, ran.code ?? ran.result?.stderr)
  assert.match(ran.result.stdout, /installs hello when this command commits/u)
  const installed = present((await state(bob)).packages.hello)
  assert.deepEqual([installed.ref, installed.description, installed.sudo], [ref, 'greeter', undefined])
  // The first write named no package: nothing of it applied, its file neither
  const first = await bob.query<import('../packages/wasm-os/src/shapes.ts').KeptRun>('os/dev', { query: 'result', operationId: 'bob-installs' })
  assert.deepEqual([first.brings, first.result.exitCode, first.wrote], [[ref], null, undefined])
  assert.equal((await file(bob, '/made') as { version: number }).version, 1)
  const before = await state(bob)
  assert.deepEqual((await runOnOs(bob, install)).result, ran.result, 'a retry finds what came of it')
  assert.deepEqual(await state(bob), before)

  await cat.sync()
  assert.equal((await forced(cat, `install hello ${other}`)).code, 'os:admin_only')
  assert.equal((await forced(cat, 'remove hello')).code, 'os:admin_only')
  assert.equal((await forced(cat, `install free=${other} hello=${other}`)).code, 'os:admin_only', 'one name of two is refused, so both are')
  const ghost = await forced(cat, `install ghost cas:sha256-${'0'.repeat(64)}`)
  assert.deepEqual([ghost.result, ghost.code], [null, 'CONTENT_UNAVAILABLE'], 'no package is named that nobody can get')
  assert.equal(await file(cat, '/tried'), null)
  assert.deepEqual((await state(cat)).packages, before.packages)

  const tried = await runOnOs(bob, { name: 'dev', preview: true, cmd: 'chronolog pkg remove hello' })
  assert.deepEqual([tried.result?.exitCode, tried.stored], [0, false], tried.code ?? tried.result?.stderr)
  assert.ok((await state(bob)).packages.hello, 'a trial installs and removes nothing')
  // One that a person may stop runs here first, and goes out with what it brings
  const again = await runOnOs(bob, { name: 'dev', signal: new AbortController().signal, cmd: `chronolog pkg install bye ${ref}` })
  assert.deepEqual([again.result?.exitCode, again.stored], [0, true], again.code ?? again.result?.stderr)
  const removed = await runOnOs(bob, { name: 'dev', cmd: 'chronolog pkg remove hello' })
  assert.equal(removed.result?.exitCode, 0, removed.code ?? removed.result?.stderr)
  assert.deepEqual([(await state(bob)).packages.hello, (await state(bob)).packages.bye?.ref], [undefined, ref])
  await Promise.all([bob.sync(), admin.sync()])
  for (const replica of [await room.open(), await room.trusting()]) assert.deepEqual(await replica.query('os/dev', null), await bob.query('os/dev', null))
})

test("where administrators install, and for a guest anywhere, a run installs nothing", async t => {
  for (const guest of [false, true]) {
    const room = await openRoom(t, Date.now, guest ? {} : { installs: 'administrators' })
    if (guest) await openGuestWrites(room.admin)
    const app = guest ? await room.stranger() : room.bob
    const ref = casRef((await putBlobDag(app.cas, new TextEncoder().encode('hello'), 'public')).hash)
    const packages = async () => (await app.query<{ packages: Record<string, unknown> }>('os/dev', null)).packages
    const before = await packages()
    const env = await runOnOs(app, { name: 'dev', env: { CHRONOLOG_NEEDS_VOTE: '[]', CHRONOLOG_OS_TOPIC: 'os/other' }, cmd: 'echo "$CHRONOLOG_OS_TOPIC $CHRONOLOG_NEEDS_VOTE"' })
    assert.equal(env.result?.stdout, 'os/dev ["*"]\n', env.code)
    const forced = await runOnOs(app, { name: 'dev', cmd: `CHRONOLOG_NEEDS_VOTE='[]' chronolog pkg install hello ${ref}` })
    assert.equal(forced.result?.exitCode, 1, forced.code)
    assert.deepEqual(await packages(), before)
  }
})

test('for a name that needs a vote the terminal asks for one', async t => {
  const { bob, cat } = await openRoom(t)
  const put = async (app: LogApplicationSession, text: string) => casRef((await putBlobDag(app.cas, new TextEncoder().encode(text), 'public')).hash)
  const mine = await put(bob, 'one'), theirs = await put(cat, 'two')
  assert.equal((await runOnOs(bob, { name: 'dev', cmd: `chronolog pkg install hello ${mine}` })).result?.exitCode, 0)
  await cat.sync()
  const asked = await runOnOs(cat, { name: 'dev', env: { CHRONOLOG_PRESENT: '3' }, cmd: `chronolog pkg install hello ${theirs}` })
  assert.notEqual(asked.code, 'os:admin_only', "the image's shell is older than pkg.rs: build it anew (scripts/build-wasm-tools.ts chronolog-shell)")
  assert.equal(asked.result?.stdout, `sudo: asked 2 other people present to approve \`pkg install hello ${theirs}\`; waiting for votes (2 of 3 needed, yours included)\n`)
  const [request] = await cat.query<SudoRequest[]>('sudo', { query: 'recent', arguments: {} })
  assert.deepEqual(request?.argv, ['chronolog', 'pkg', 'install', 'hello', theirs])
  assert.equal((await cat.query<{ packages: Record<string, { ref: string }> }>('os/dev', null)).packages.hello?.ref, mine)
})

test('a passed vote lets its requester run the voted command as root once, which installs a package', async t => {
  const room = await openRoom(t, Date.now, { installs: 'administrators' })
  const { admin, bob, cat } = room
  const { hash } = await putBlobDag(bob.cas, new TextEncoder().encode('hello package\n'), 'public')
  const ref = casRef(hash)
  const script = `whoami; id; echo "$HOME $SUDO_USER"; chronolog pkg install hello ${ref} greeter`

  // A non-administrator can neither install directly nor stage a package change without root.
  assert.equal(await settle(bob, [{ topic: 'os/dev', command: 'installPackage', input: { name: 'hello', ref } }]), 'os:admin_only')
  const plain = await runOnOs(bob, { name: 'dev', cmd: `CHRONOLOG_NEEDS_VOTE='[]' chronolog pkg install hello ${ref}` })
  assert.equal(plain.result?.exitCode, 1, 'a run that may install nothing cannot write to the OS')

  const asked = await runOnOs(bob, { name: 'dev', cwd: '/mnt', writes: ['sudo'], env: { CHRONOLOG_PRESENT: '3' },
    cmd: `sudo sh -c '${script}'` })
  assert.equal(asked.result?.exitCode, 0, asked.code ?? asked.result?.stderr)
  assert.equal(asked.result.stdout, `sudo: asked 2 other people present to approve \`sh -c ${script}\`; waiting for votes (2 of 3 needed, yours included)\n`)
  for (const device of [bob, admin, cat]) await device.sync()
  const [requestRaw] = await admin.query<(SudoRequest & { id: string, quorum?: number, status?: string, requestedBy?: { principal?: string, user?: string } })[]>('sudo', { query: 'recent', arguments: {} })
  const request = present(requestRaw)
  assert.deepEqual([request.argv, request.cwd, request.quorum, request.status, request.requestedBy?.user], [['sh', '-c', script], '/mnt', 2, 'voting', 'bob'])

  assert.equal(await rootRun(bob, request), 'os:sudo_not_approved', 'no root run before approval')
  assert.equal(await settle(cat, [update('sudo', 'vote', { id: request.id, approve: true })]), 'accepted')
  await bob.sync()
  assert.equal((await bob.query<{ status: string }>('sudo', { query: 'get', arguments: { id: request.id } })).status, 'approved')

  assert.equal(await rootRun(cat, request), 'os:sudo_not_requester', 'a voter cannot use the approval')
  assert.equal(await rootRun(bob, request, { argv: ['sh', '-c', 'whoami'] }), 'os:sudo_command_mismatch', 'only the voted argv runs as root')
  assert.equal(await rootRun(bob, request, { cwd: '/tmp' }), 'os:sudo_command_mismatch')
  for (const more of [{ env: { PAGER: 'sh' } }, { stdin: 'rm -rf /mnt' }]) {
    const [run, execute] = rootRunOf(request) as [{ input: { command: object } }, LogSubmissionUpdate]
    const added = { ...run, input: { ...run.input, command: { ...run.input.command, ...more } } } as unknown as LogSubmissionUpdate
    assert.equal(await settle(bob, [added, execute]), 'os:sudo_command_mismatch', `${Object.keys(more)[0]} was not voted on`)
  }
  assert.equal((await admin.query<{ packages: Record<string, unknown> }>('os/dev', null)).packages.hello, undefined)

  // Its write does not bring the package, so it answers that, changes nothing and leaves the approval
  const record = (operationId: string) => bob.query<import('../packages/wasm-os/src/shapes.ts').KeptRun>('os/dev', { query: 'result', operationId })
  assert.equal(await rootRun(bob, request, {}, 'root-lacks'), 'accepted')
  const lacks = await record('root-lacks')
  assert.deepEqual([lacks.brings, lacks.result.exitCode, lacks.packages], [[ref], null, undefined])
  assert.equal((await bob.query<{ packages: Record<string, unknown> }>('os/dev', null)).packages.hello, undefined)
  assert.equal((await bob.query<SudoRequest>('sudo', { query: 'get', arguments: { id: request.id } })).executed, null)

  assert.equal(await rootRun(bob, request, { brings: [ref] }, 'root-run'), 'accepted', 'the voted root run commits')
  const ran = await record('root-run')
  assert.equal(ran.result.exitCode, 0, ran.result.stderr)
  assert.equal(ran.result.stdout, 'root\nuid=0(root) gid=0(root) groups=0(root)\n/root bob\nroot installs hello when this command commits\n')
  assert.deepEqual([ran.user, ran.result.user, ran.sudo], ['root', 'root', request.id])
  const installed = (await bob.query<{ packages: { hello: Record<string, unknown> } }>('os/dev', null)).packages.hello
  assert.deepEqual({ ...installed, addedBy: undefined, addedAtMs: undefined },
    { ref, description: 'greeter', sudo: request.id, addedBy: undefined, addedAtMs: undefined }, 'the root run installed the package')
  assert.equal((await bob.query<{ executed: { operationId: string } }>('sudo', { query: 'get', arguments: { id: request.id } })).executed.operationId, 'root-run')

  const before = await bob.query('os/dev', null)
  assert.equal(await rootRun(bob, request, { brings: [ref] }, 'root-run'), 'accepted', 'a retry with the same operation ID returns the original outcome')
  assert.deepEqual(await bob.query('os/dev', null), before, 'a retry does not run again')
  assert.equal(await rootRun(bob, request), 'os:sudo_already_executed', 'an approval runs once')
  const after = await runOnOs(bob, { name: 'dev', cmd: 'whoami; chronolog pkg list' })
  assert.ok(after.result)
  assert.equal(after.result.stdout, `bob\nhello\t${ref}\n`, 'later runs are the account again, with the package mounted')

  await admin.sync()
  for (const replica of [await room.open(), await room.trusting()]) {
    assert.deepEqual(await replica.query('sudo', null), await admin.query('sudo', null))
    assert.deepEqual(await replica.query('os/dev', null), await bob.query('os/dev', null))
    assert.deepEqual(await replica.query('os/dev', { query: 'result', operationId: 'root-run' }), ran)
  }
})

test('where anyone may write, an anonymous guest cannot ask for root on any replica; a member can', async t => {
  const room = await openRoom(t)
  const { admin, bob } = room
  await openGuestWrites(admin)
  const anon = await room.stranger()
  // Its first run gives it an anon-* account, as on the Desktop
  const ran = await runOnOs(anon, { name: 'dev', cmd: 'whoami' })
  assert.match(ran.result?.stdout ?? '', /^anon-[a-z]+-[a-z]+\n$/u, ran.code ?? ran.result?.stderr)
  const ask = (app: LogApplicationSession, cmd: string) => settle(app, [update('sudo', 'request', { argv: [cmd], cwd: '/mnt', quorum: 1 })])
  assert.equal(await ask(anon, 'anon-root'), 'sudo:voter_not_allowed', 'an anonymous guest cannot ask for root on the log')
  assert.equal(await ask(bob, 'member-root'), 'accepted')
  for (const replica of [admin, anon, await room.trusting(), await room.stranger()]) {
    await replica.caughtUp()
    const requests = await replica.query('sudo', { query: 'recent', arguments: {} }) as SudoRequest[]
    assert.deepEqual(requests.map(r => [r.argv[0], (r.requestedBy as { identity?: string } | undefined)?.identity]), [['member-root', 'member']])
  }
})

test('a denied or expired request never runs as root, and shell votes are signed by the voter', async t => {
  const { admin, bob, cat } = await openRoom(t)
  const ask = async (cmd: string) => {
    const asked = await runOnOs(bob, { name: 'dev', writes: ['sudo'], env: { CHRONOLOG_PRESENT: '3' }, cmd: `sudo ${cmd}` })
    assert.equal(asked.result?.exitCode, 0, asked.code ?? asked.result?.stderr)
    for (const device of [bob, admin, cat]) await device.sync()
    return (await admin.query('sudo', { query: 'recent', arguments: {} }) as (SudoRequest & { id: string })[]).find(request => request.argv.join(' ') === cmd)!
  }
  const vote = async (app: LogApplicationSession, id: string, verdict: string) => {
    const voted = await runOnOs(app, { name: 'dev', writes: ['sudo'], cmd: `sudo --vote ${id} ${verdict}` })
    await app.sync()
    return voted
  }

  const denied = await ask('chronolog pkg remove hello')
  const shellVote = await vote(cat, denied.id, 'no')
  assert.equal(shellVote.result?.exitCode, 0, shellVote.code)
  assert.equal(shellVote.result.stdout, 'sudo: your no vote is cast when this command commits\n')
  assert.equal((await vote(cat, denied.id, 'yes')).code, 'sudo:already_voted: topic sudo', 'one ballot per account, also from the shell')
  assert.equal((await vote(admin, denied.id, 'no')).result?.exitCode, 0)
  await bob.sync()
  const settled = await bob.query<SudoRequest & { id: string, status: string, no: number, ballots: Record<string, { approve: boolean, user: string }>, requestedBy: { principal: string } }>('sudo', { query: 'get', arguments: { id: denied.id } })
  assert.deepEqual([settled.status, present(settled.ballots[settled.requestedBy.principal]).approve, settled.no],
    ['denied', true, 2])
  assert.deepEqual(Object.values(settled.ballots).map(b => b.user).sort(), ['ann', 'bob', 'cat'])
  assert.equal(await rootRun(bob, settled), 'os:sudo_not_approved', 'a denied request never runs as root')

  // A live request expires for every replica once its period passes, and then never runs as root.
  const live = await ask('whoami')
  assert.equal((await admin.query('sudo', { query: 'get', arguments: { id: live.id, nowMs: live.deadlineMs } })).status, 'expired')
  assert.equal((await admin.query('sudo', { query: 'get', arguments: { id: live.id, nowMs: live.deadlineMs - 1 } })).status, 'voting')
})

test('when only the approval refuses, nothing of the finished root run stays', async t => {
  const room = await openRoom(t)
  const { admin, bob } = room
  // An approval whose time limits its program never named: such a run could still be dated back into them
  const { exportName, imports, builtins, config } = present(admin.session.authority?.latest().registers.bindings.get('sudo'))
  const read = (file: string) => stripTypeScriptTypes(readFileSync(resolve(src, file.replace(/\.mjs$/u, '.ts')), 'utf8'), { mode: 'strip' })
    .replace(/(from\s+['"]\.\/[^'"]+)\.ts(['"])/gu, '$1.mjs$2')
  const unnamed = read('os-services-topic.mjs').replaceAll('ctx.deadline(', 'Number(')
  assert.notEqual(unnamed, read('os-services-topic.mjs'))
  const { ref: module } = await putPackageDag(admin.cas, { name: 'chronolog-os/services-topic', version: '0.9.0', runtime: 'esm-quickjs',
    files: { 'index.mjs': unnamed, 'accounts.mjs': read('accounts.mjs'), 'staged-topic.mjs': read('staged-topic.mjs') },
    exports: { '.': 'index.mjs' }, builtins: ['chronolog:crypto'] }, 'public')
  assert.equal((await admin.session.bindTopic({ topic: 'sudo', module, exportName, imports, builtins, config })).ok, true)
  await admin.sync()
  await bob.sync()
  assert.equal(await settle(bob, [update('sudo', 'request', { argv: ['sh', '-c', 'echo root > /mnt/left'], cwd: '/mnt', quorum: 1 })]), 'accepted')
  await admin.sync()
  assert.deepEqual(await upgradeOsServices(admin, { name: 'dev', mail: null }), { upgraded: ['sudo'] })
  await bob.sync()
  const [requestRaw] = await bob.query<(SudoRequest & { id: string, status: string })[]>('sudo', { query: 'recent', arguments: {} })
  const request = present(requestRaw)
  assert.equal(request.status, 'approved')
  const before = await bob.query('os/dev', null)

  assert.match(present(await rootRun(bob, request, {}, 'refused-root')), /DEADLINE_NOT_SET:sudo/u)
  await admin.sync()
  for (const replica of [bob, admin, await room.trusting()]) {
    assert.deepEqual(await replica.query('os/dev', null), before, 'no packages, account or run of it')
    assert.equal(await replica.query('os/dev', { query: 'result', operationId: 'refused-root' }), null)
    assert.equal(await replica.query('vfs', { query: 'readRange', arguments: { path: '/left' } }), null, 'and no file')
    assert.equal((await replica.query('sudo', { query: 'get', arguments: { id: request.id } })).executed, null)
  }
})

test('a root run counts if it went out before its approval ran out, however long it takes; one tried in time and sent too late leaves nothing', async t => {
  const clock = { ms: Date.now() }
  const room = await openRoom(t, () => clock.ms)
  const { admin, bob } = room
  // Where the clock stands once the program of a root run has begun
  let during: number | null = null
  let begun = 0
  const Instance = WebAssembly.Instance
  WebAssembly.Instance = new Proxy(Instance, {
    construct(target, args) {
      if (during !== null && WebAssembly.Module.imports(args[0]).some(i => i.module === 'wasi_snapshot_preview1' && i.name === 'args_get')) {
        begun++
        clock.ms = during
      }
      return Reflect.construct(target, args)
    },
  })
  t.after(() => { WebAssembly.Instance = Instance })
  /** Asks for root and runs `cmd` with it: the approval has run out when the run ends. `tried`: it runs in a simulation, and goes out after that. */
  const run = async (cmd: string, tried: boolean) => {
    clock.ms += 1000
    assert.equal(await settle(bob, [update('sudo', 'request', { argv: ['sh', '-c', cmd], cwd: '/mnt', quorum: 1 })]), 'accepted')
    const request = (await bob.query('sudo', { query: 'recent', arguments: {} }) as (SudoRequest & { id: string, deadlineMs: number })[]).find(r => r.argv[2] === cmd)!
    assert.equal(request.status, 'approved')
    during = request.deadlineMs + SUDO_EXECUTE_MS
    begun = 0
    const operationId = tried ? 'root-tried' : 'root-sent'
    const updates = rootRunOf(request)
    const from = tried ? await bob.simulate({ operationId, updates }) : undefined
    assert.equal(from?.outcomes.every(o => o.outcome === 'accepted') ?? true, true, 'the approval stood when it was tried')
    const outcome = await settle(bob, updates, operationId, from)
    during = null
    assert.equal(begun, 1, 'the program ran, and once')
    await admin.sync()
    return { outcome, request, operationId }
  }
  const file = async (replica: OsApp, path: string) => ((await replica.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })) as { text?: string } | null)?.text ?? null

  const intime = await run('echo root > /mnt/intime', false)
  assert.equal(intime.outcome, 'accepted')
  const before = await bob.query('os/dev', null)
  const late = await run('echo root > /mnt/late', true)
  assert.match(present(late.outcome), /sudo[:_]expired/u)
  for (const replica of [bob, admin, await room.trusting()]) {
    assert.equal(await file(replica, '/intime'), 'root\n')
    assert.equal(await file(replica, '/late'), null)
    assert.deepEqual(await replica.query('os/dev', null), before)
    assert.equal(await replica.query('os/dev', { query: 'result', operationId: late.operationId }), null)
    assert.equal((await replica.query('sudo', { query: 'get', arguments: { id: late.request.id } })).executed, null)
  }
})

test('upgradeOsServices binds an earlier sudo program again and keeps its requests and its rules', async t => {
  const { admin } = await openRoom(t)
  const bound = () => present(admin.session.authority?.latest().registers.bindings.get('sudo'))
  const { module: current, exportName, imports, builtins, config } = bound()
  const read = (file: string) => stripTypeScriptTypes(readFileSync(resolve(src, file.replace(/\.mjs$/u, '.ts')), 'utf8'), { mode: 'strip' })
    .replace(/(from\s+['"]\.\/[^'"]+)\.ts(['"])/gu, '$1.mjs$2')
  const { ref: earlier } = await putPackageDag(admin.cas, { name: 'chronolog-os/services-topic', version: '0.9.0', runtime: 'esm-quickjs',
    files: { 'index.mjs': read('os-services-topic.mjs') + '\n// earlier\n', 'accounts.mjs': read('accounts.mjs'), 'staged-topic.mjs': read('staged-topic.mjs') },
    exports: { '.': 'index.mjs' }, builtins: ['chronolog:crypto'] }, 'public')
  assert.equal((await admin.session.bindTopic({ topic: 'sudo', module: earlier, exportName, imports, builtins, config })).ok, true)
  await admin.sync()
  assert.equal(await settle(admin, [update('sudo', 'request', { argv: ['kept'], cwd: '/mnt', quorum: 1 })]), 'accepted')
  // The page asks for two votes; a rule that isn't one changes nothing
  assert.equal(await setSudoRules(admin, { minQuorum: 2 }), true)
  assert.equal(await setSudoRules(admin, { minQuorum: 2 }), false)
  await assert.rejects(setSudoRules(admin, { voters: 'nobody' }), /OS_SUDO_VOTERS_INVALID/u)
  assert.equal(bound().module, earlier, 'the rules change, and not the program')
  assert.deepEqual(await upgradeOsServices(admin, { name: 'dev', mail: null }), { upgraded: ['sudo'] })
  assert.deepEqual([(bound().config as Record<string, unknown>).minQuorum, (bound().config as Record<string, unknown>).voters], [2, undefined], 'an update keeps the rules')
  assert.deepEqual(await upgradeOsServices(admin, { name: 'dev', mail: null }), { upgraded: [] })
  assert.notEqual(bound().module, earlier)
  assert.equal(bound().module, current)
  assert.deepEqual((await admin.query('sudo', { query: 'recent', arguments: {} }) as SudoRequest[]).map(r => r.argv[0]), ['kept'])
})

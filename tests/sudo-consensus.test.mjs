// SPDX-License-Identifier: MIT
// Root by consensus: the sudo vote reducer's guards (run as plain JS with its builtins stubbed),
// then the whole path on a real log: shell `sudo`, votes from other accounts, and the requester's
// single root run that installs a package no non-administrator could install directly.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { casRef, putBlobDag, putPackageDag } from '@chronolog/peer-session/kernel'
import { MemoryBytesStore } from '@chronolog/records'
import { bindOsServices, claimOsAccount, createOs, isOsRunModifying, jobDescriptors, prepareOsServiceBindings, runOnOs, upgradeOsServices } from '../packages/wasm-os/src/os.mjs'
import { putProcTreeProgram } from '../packages/wasm-os/src/proc-tree.mjs'
import { bindInstalledOs } from '../packages/wasm-os/src/os-browser.mjs'
import { sudoView, SUDO_EXECUTE_MS, SUDO_VOTE_MS } from '../packages/wasm-os/src/accounts.mjs'
import { openGuestWrites, quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'

const src = resolve(import.meta.dirname, '../packages/wasm-os/src')
const href = file => pathToFileURL(resolve(src, file)).href
globalThis.__sudoTopicStubs = {
  sha256: text => createHash('sha256').update(text).digest('hex'),
  componentProgram: component => component,
}
const stubbed = readFileSync(resolve(src, 'os-services-topic.mjs'), 'utf8')
  .replace("import { sha256 } from 'chronolog:crypto'", 'const { sha256 } = globalThis.__sudoTopicStubs')
  .replace("import { componentProgram } from 'chronolog/reducer'", 'const { componentProgram } = globalThis.__sudoTopicStubs')
  .replace("from './accounts.mjs'", `from '${href('accounts.mjs')}'`)
  .replace("from './staged-topic.mjs'", `from '${href('staged-topic.mjs')}'`)
const { sudo } = await import(`data:text/javascript,${encodeURIComponent(stubbed)}`)

const T0 = 1_000_000
const accounts = { ann: { user: 'ann', uid: 1001 }, bob: { user: 'bob', uid: 1002 }, cat: { user: 'cat', uid: 1003 }, dan: { user: 'dan', uid: 1004 } }
const argv = ['chronolog', 'pkg', 'install', 'hello', `cas:sha256-${'1'.repeat(64)}`]

// A unit harness: `os` is the OS topic state the sudo reducer reads in the same fact.
function harness(/** @type {{ minQuorum?: any, voters?: any }} */ { minQuorum, voters } = {}) {
  let state = null
  const os = { accounts }
  /** @type {any} */
  let ran = null
  const config = { accountsTopic: 'os/dev', ...(minQuorum ? { minQuorum } : {}), ...(voters ? { voters } : {}) }
  const ctx = () => ({ config, topic: name => name === 'os/dev' ? os : null, resultOf: i => i === 0 ? ran : null })
  const act = (account, action, args, extra = {}) => {
    const tx = { author: 'k'.repeat(64), account, opId: extra.opId ?? `op-${account}-${action}`, operationId: extra.operationId ?? 'o',
      authorTimestampMs: extra.at ?? T0, updateIndex: 0, payload: { action, ...args }, ...extra.tx }
    const result = sudo.reduce(state, tx, ctx())
    if (result.ok) state = result.state
    return result.ok ? 'ok' : result.code
  }
  const request = (account, quorum, extra) => {
    assert.equal(act(account, 'request', { argv, cwd: '/mnt', quorum }, extra), 'ok')
    return Object.values(state.requests).at(-1).id
  }
  // The fact a requester's tab submits: [os/dev run, vfs applyFrom, sudo execute]. `row` is the
  // OS topic's record of that run, as a granted root run answers it.
  const execute = (account, id, /** @type {{ row?: Record<string, any>, at?: any, opId?: string, updates?: any, index?: any }} */ { row = {}, at = T0 + 1000, opId = `exec-${account}`, updates, index } = {}) => {
    const root = { opId, principal: account, user: 'root', command: { argv, cwd: '/mnt' }, sudo: id, ...row }
    ran = root
    updates ??= [{ topic: 'os/dev', input: { command: root.command } }, { topic: 'vfs', input: { command: 'applyFrom' } },
      { topic: 'sudo', input: { command: 'execute', arguments: { id } } }]
    return act(account, 'execute', { id }, { opId, operationId: opId, at, tx: { updates, updateIndex: index ?? updates.length - 1 } })
  }
  return { act, request, execute, get: id => state.requests[id] }
}

test('a sudo request passes by one vote per account before its deadline, and fails by as many no votes', () => {
  const h = harness()
  const id = h.request('ann', 2)
  assert.deepEqual({ ...h.get(id), ballots: undefined, requestedBy: undefined }, {
    id, argv, cwd: '/mnt', quorum: 2, timeMs: T0, deadlineMs: T0 + SUDO_VOTE_MS, status: 'voting',
    yes: 1, no: 0, executed: null, ballots: undefined, requestedBy: undefined,
  }, 'quorum is clamped and the requester votes yes')
  assert.equal(h.get(id).requestedBy.principal, 'ann')
  assert.equal(h.act('ann', 'vote', { id, approve: true }), 'sudo:already_voted', 'the requester already voted')
  assert.equal(h.act('nobody', 'vote', { id, approve: true }), 'sudo:no_account', 'a voter needs an OS account')
  assert.equal(h.act('bob', 'vote', { id, approve: 'yes' }), 'sudo:invalid_vote')
  assert.equal(h.act('bob', 'vote', { id, approve: true }), 'ok')
  assert.equal(h.get(id).status, 'approved', 'yes votes reaching the quorum approve the request')
  assert.equal(h.act('cat', 'vote', { id, approve: false }), 'sudo:voting_closed', 'a settled vote stays settled')

  const denied = h.request('ann', 2, { opId: 'second' })
  assert.equal(h.act('bob', 'vote', { id: denied, approve: false }), 'ok')
  assert.equal(h.act('bob', 'vote', { id: denied, approve: false }), 'sudo:already_voted', 'one ballot per account')
  assert.equal(h.get(denied).status, 'voting')
  assert.equal(h.act('cat', 'vote', { id: denied, approve: false }), 'ok')
  assert.deepEqual([h.get(denied).status, h.get(denied).yes, h.get(denied).no], ['denied', 1, 2], 'no votes reaching the quorum deny it')

  const late = h.request('ann', 2, { opId: 'third' })
  assert.equal(h.act('bob', 'vote', { id: late, approve: true }, { at: T0 + SUDO_VOTE_MS }), 'sudo:expired', 'no vote at or after the deadline')
  assert.equal(sudoView(h.get(late), T0 + SUDO_VOTE_MS).status, 'expired')
  assert.equal(sudoView(h.get(late), T0 + SUDO_VOTE_MS - 1).status, 'voting')
  assert.equal(h.act('bob', 'vote', { id: late, approve: true }, { at: T0 + SUDO_VOTE_MS - 1 }), 'ok')

  const solo = h.request('dan', 1, { opId: 'fourth' })
  assert.equal(h.get(solo).status, 'approved', 'alone, the requester’s own vote is a majority')
  assert.equal(harness().act('ann', 'request', { argv, cwd: '/mnt', quorum: 1.5 }), 'sudo:invalid_request', 'a quorum is an integer')
  const high = harness({ minQuorum: 3 })
  assert.equal(high.get(high.request('ann', 1)).quorum, 3, 'a bound minimum raises a low quorum')
  const capped = harness()
  assert.equal(capped.get(capped.request('ann', 1000)).quorum, 64)
  assert.equal(h.act('bob', 'request', { argv, cwd: '/mnt', quorum: 2, requestedBy: 'ann' }), 'sudo:invalid_request',
    'a caller-supplied requester is rejected')
})

test('an anonymous guest neither asks for root nor votes unless the binding lets anyone, and a members-only vote counts members', () => {
  // The runtime marks a guest's fact with tx.guest: account null when it carries no sign-in
  const anon = { tx: { guest: { account: null } } }
  const signedIn = { tx: { guest: { account: 'github:cat' } } }
  const ask = (h, account, quorum, extra) => h.act(account, 'request', { argv, cwd: '/mnt', quorum }, extra)

  // Default (signed-in): alone and anonymous, quorum 1 was instant root; now it is refused
  const h = harness()
  assert.equal(ask(h, 'dan', 1, anon), 'sudo:voter_not_allowed', 'an anonymous guest cannot ask for root by default')
  const id = h.request('ann', 3)
  assert.equal(h.act('dan', 'vote', { id, approve: true }, anon), 'sudo:voter_not_allowed', 'an anonymous ballot does not count by default')
  assert.equal(h.get(id).yes, 1)
  assert.equal(h.act('cat', 'vote', { id, approve: true }, signedIn), 'ok')
  assert.equal(h.act('bob', 'vote', { id, approve: true }), 'ok')
  assert.equal(h.get(id).status, 'approved')

  // The Desktop's binding: members only, at least two yes votes
  const desk = harness({ voters: 'members', minQuorum: 2 })
  assert.equal(ask(desk, 'cat', 2, signedIn), 'sudo:voter_not_allowed', 'a members-only vote refuses a signed-in guest')
  const own = desk.request('ann', 1)
  assert.deepEqual([desk.get(own).quorum, desk.get(own).status], [2, 'voting'], 'no member approves their own root alone')
  assert.equal(desk.act('cat', 'vote', { id: own, approve: true }, signedIn), 'sudo:voter_not_allowed')
  assert.equal(desk.act('dan', 'vote', { id: own, approve: true }, anon), 'sudo:voter_not_allowed')
  assert.equal(desk.act('bob', 'vote', { id: own, approve: true }), 'ok')
  assert.equal(desk.get(own).status, 'approved')

  // Only an explicit opt-in counts anonymous ballots; an unknown policy admits nobody
  const open = harness({ voters: 'anyone' })
  assert.equal(ask(open, 'dan', 2, anon), 'ok', 'anyone means anonymous guests too')
  assert.equal(ask(harness({ voters: 'everyone' }), 'ann', 2), 'sudo:voter_not_allowed', 'an unknown voter policy admits nobody')
})

test('only the requester executes an approved request, once, with the voted argv, at the end of its root run', () => {
  const h = harness()
  const id = h.request('ann', 2)
  assert.equal(h.execute('ann', id), 'sudo:not_approved', 'no execution before approval')
  assert.equal(h.act('bob', 'vote', { id, approve: true }), 'ok')
  assert.equal(h.execute('bob', id, { row: { principal: 'bob' } }), 'sudo:not_requester', 'only the requester executes')
  assert.equal(h.execute('ann', id, { row: { command: { argv: [...argv.slice(0, -1), `cas:sha256-${'2'.repeat(64)}`], cwd: '/mnt' } } }),
    'sudo:command_mismatch', 'the run must be the voted argv')
  assert.equal(h.execute('ann', id, { row: { command: { argv, cwd: '/tmp' } } }), 'sudo:command_mismatch')
  assert.equal(h.execute('ann', id, { row: { user: 'ann' } }), 'sudo:execute_outside_run', 'the run must have been granted root')
  assert.equal(h.execute('ann', id, { row: { sudo: 'other' } }), 'sudo:execute_outside_run')
  const executeUpdate = { topic: 'sudo', input: { command: 'execute', arguments: { id } } }
  assert.equal(h.execute('ann', id, { updates: [executeUpdate, { topic: 'os/dev', input: {} }] }), 'sudo:execute_outside_run',
    'execute follows the run')
  assert.equal(h.execute('ann', id, { updates: [{ topic: 'os/dev', input: {} }, executeUpdate, { topic: 'vfs', input: {} }], index: 1 }),
    'sudo:execute_outside_run', 'execute is the last update of the fact')
  assert.equal(h.act('ann', 'execute', { id }), 'sudo:execute_outside_run', 'execute alone does nothing')
  assert.equal(h.execute('ann', id, { at: T0 + SUDO_VOTE_MS + SUDO_EXECUTE_MS }), 'sudo:expired', 'an approval is usable for a bounded time')
  assert.equal(h.execute('ann', id), 'ok')
  assert.deepEqual(h.get(id).executed, { opId: 'exec-ann', operationId: 'exec-ann', timeMs: T0 + 1000 })
  assert.equal(h.execute('ann', id, { opId: 'again' }), 'sudo:already_executed', 'one execution per request')
  assert.equal(sudoView(h.get(id), T0 + 10 * SUDO_EXECUTE_MS).status, 'approved', 'an executed request does not expire')
  assert.equal(h.act('ann', 'nonsense', {}), 'sudo:unknown_command')
  assert.equal(isOsRunModifying({}, { sudo: id }), true, 'a simulated root run always commits')
  assert.equal(isOsRunModifying({}, {}), false)
})

// ---- The whole path on a real log ----

const update = (topic, command, args) => ({ topic, command, input: { command, arguments: args } })

/** @returns {Promise<{ admin: LogApplicationSession, bob: LogApplicationSession, cat: LogApplicationSession, open: () => Promise<LogApplicationSession>, stranger: () => Promise<LogApplicationSession>, trusting: () => Promise<LogApplicationSession> }>} */
async function openRoom(t, { bindServices = /** @type {(admin: any) => Promise<unknown>} */ (admin => bindOsServices(admin, { name: 'dev', mail: null })) } = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs', 'sudo'] }] })
  const open = async (identity, /** @type {import('./helpers.mjs').DerivePolicy} */ policy = { mode: 'execute' }) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(),
      syncIntervalMs: 0, prefetch: false, derive: { policy } })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const admin = await open(creator)
  await createOs(admin, { name: 'dev', sudoTopic: 'sudo', packages: {} })
  await bindServices(admin)
  await claimOsAccount(admin, { name: 'dev', accountName: 'ann' })
  const peers = /** @type {Record<string, any>} */ ({}) // bob and cat
  const keys = {}
  for (const name of ['bob', 'cat']) {
    const identity = createLogIdentity()
    keys[name] = identity.publicKeyHex
    await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: identity.publicKeyHex, role: 'writer' })
    peers[name] = await open(identity)
    await claimOsAccount(peers[name], { name: 'dev', accountName: name })
  }
  for (const app of [admin, ...Object.values(peers)]) await app.sync()
  // A replica that re-executes every command, and one that trusts bob's signed execution claims.
  return /** @type {any} */ ({ admin, ...peers, open: () => open(creator), stranger: () => open(createLogIdentity()),
    trusting: () => open(createLogIdentity(), { mode: 'trust', trustedSigners: new Set([keys.bob]), threshold: 1 }) })
}

test('createOs binds the OS, its drive and what alsoBind names in one bindTopics call, and bindOsServices both services in another', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs', 'mail', 'sudo', 'procs'] }] })
  const admin = await LogApplicationSession.open({ genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false })
  assert.ok(admin.session.authority)
  t.after(() => admin.close())
  const batches = []
  const bindTopics = admin.session.bindTopics.bind(admin.session)
  admin.session.bindTopics = async list => {
    batches.push(list.map(b => b.topic))
    return bindTopics(list)
  }
  const module = await putProcTreeProgram(admin.cas)
  let seen = null
  await createOs(admin, { name: 'dev', sudoTopic: 'sudo', alsoBind: config => {
    seen = config
    return [{ domain: 'os', topic: 'procs', module, imports: {}, config: { derive: { descriptors: jobDescriptors(config) } } }]
  } })
  await bindOsServices(admin, { name: 'dev' })
  assert.deepEqual(batches, [['os/dev', 'vfs', 'procs'], ['mail', 'sudo']])
  const bindings = admin.session.authority.latest().registers.bindings
  assert.deepEqual([...bindings.keys()].sort(), ['mail', 'os/dev', 'procs', 'sudo', 'vfs'])
  assert.deepEqual(/** @type {any} */ (present(bindings.get('procs')).config).derive.descriptors, jobDescriptors(/** @type {import('../packages/wasm-os/src/shapes.mjs').OsConfig} */ (present(bindings.get('os/dev')).config)))
  assert.deepEqual(jobDescriptors(seen), jobDescriptors(/** @type {import('../packages/wasm-os/src/shapes.mjs').OsConfig} */ (present(bindings.get('os/dev')).config)))
  assert.ok(jobDescriptors(seen).length > 0)
})

test('the batch API reports the refused OS topic even for a single binding', async () => {
  const calls = []
  const app = { session: {
    domainOfTopic: () => null,
    bindTopics: async list => {
      calls.push(list.map(b => b.topic))
      return list.map(() => ({ ok: false, code: 'denied' }))
    },
  } }
  await assert.rejects(bindInstalledOs(/** @type {any} a partial fake */ (app), /** @type {any} deliberately without the image's parts */ ({ topic: 'os/dev', drive: 'vfs', domain: 'os' })),
    /OS_BIND_REFUSED:os\/dev:denied/)
  assert.deepEqual(calls, [['os/dev']])
})

test('a fresh OS and its pending account services share one binding batch and preserve the service policy after reopen', async t => {
  const { prepareOsServiceBindings } = await import('../packages/wasm-os/src/os.mjs')
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: identity,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['mail', 'sudo'] }] })
  const open = async () => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false })
    t.after(() => app.close())
    return app
  }
  const admin = await open()
  await assert.rejects(() => bindOsServices(admin), /OS_SERVICE_TOPICS_INVALID/)
  const module = casRef(await admin.cas.put(new TextEncoder().encode(
    'export default { reduce(state) { return { ok: true, state }; }, query(state) { return state; } }'
  ), [], 'public'))
  const options = { minQuorum: 2, voters: 'members', pendingAccounts: true }
  const batches = []
  const bindTopics = admin.session.bindTopics.bind(admin.session)
  admin.session.bindTopics = async list => {
    batches.push(list.map(binding => binding.topic))
    return bindTopics(list)
  }
  await bindInstalledOs(admin, /** @type {any} deliberately without the image's parts */ ({ topic: 'os/dev', drive: 'vfs', domain: 'os', module, imports: {}, config: {},
    alsoBind: () => prepareOsServiceBindings(admin, options) }))
  assert.deepEqual(batches, [['os/dev', 'mail', 'sudo']])
  await assert.rejects(() => prepareOsServiceBindings(admin, options), /OS_SERVICE_TOPICS_INVALID/)
  const read = app => [...app.session.authority.latest().registers.bindings].filter(([topic]) => ['mail', 'sudo'].includes(topic))
    .map(([topic, { config }]) => [topic, { ...config }])
  const expected = [
    ['mail', { accountsTopic: 'os/dev' }], ['sudo', { accountsTopic: 'os/dev', minQuorum: 2, voters: 'members' }],
  ]
  assert.deepEqual(read(admin), expected)
  await admin.close()
  const reopened = await open()
  await reopened.caughtUp()
  assert.deepEqual(read(reopened), expected)
})

async function settle(app, updates, operationId = `op.${globalThis.crypto.randomUUID()}`) {
  const done = await (await app.submit({ operationId, updates, attest: true })).materialized()
  await app.sync()
  return done.outcome === 'accepted' ? 'accepted' : done.rejectionCode
}

// The fact the requester's tab submits once the vote passes.
const rootRun = (app, request, { argv = request.argv, cwd = request.cwd, id = request.id } = {}, operationId) => settle(app, [
  { topic: 'os/dev', command: 'run', input: { command: { argv, cwd } } },
  update('vfs', 'applyFrom', { topic: 'os/dev' }),
  update('sudo', 'execute', { id }),
], operationId)

test('a passed vote lets its requester run the voted command as root once, which installs a package', async t => {
  const room = await openRoom(t)
  const { admin, bob, cat } = room
  const { hash } = await putBlobDag(bob.cas, new TextEncoder().encode('hello package\n'), 'public')
  const ref = casRef(hash)
  const script = `whoami; id; echo "$HOME $SUDO_USER"; chronolog pkg install hello ${ref} greeter`

  // A non-administrator can neither install directly nor stage a package change without root.
  assert.equal(await settle(bob, [{ topic: 'os/dev', command: 'installPackage', input: { name: 'hello', ref } }]), 'os:admin_only')
  const plain = await runOnOs(bob, { name: 'dev', cmd: `chronolog pkg install hello ${ref}` })
  assert.ok(plain.result)
  assert.equal(plain.result.exitCode, 1)
  assert.match(plain.result.stderr, /needs root; ask the people present with: sudo chronolog pkg install hello/u)

  const asked = await runOnOs(bob, { name: 'dev', cwd: '/mnt', writes: ['sudo'], env: { CHRONOLOG_PRESENT: '3' },
    cmd: `sudo sh -c '${script}'` })
  assert.equal(asked.result?.exitCode, 0, asked.code ?? asked.result?.stderr)
  assert.equal(asked.result.stdout, `sudo: asked 2 other people present to approve \`sh -c ${script}\`; waiting for votes (2 of 3 needed, yours included)\n`)
  await admin.sync()
  await cat.sync()
  const [request] = await admin.query('sudo', { query: 'recent', arguments: {} })
  assert.deepEqual([request.argv, request.cwd, request.quorum, request.status, request.requestedBy.user], [['sh', '-c', script], '/mnt', 2, 'voting', 'bob'])

  assert.equal(await rootRun(bob, request), 'os:sudo_not_approved', 'no root run before approval')
  assert.equal(await settle(cat, [update('sudo', 'vote', { id: request.id, approve: true })]), 'accepted')
  await bob.sync()
  assert.equal((await bob.query('sudo', { query: 'get', arguments: { id: request.id } })).status, 'approved')

  assert.equal(await rootRun(cat, request), 'os:sudo_not_requester', 'a voter cannot use the approval')
  assert.equal(await rootRun(bob, request, { argv: ['sh', '-c', 'whoami'] }), 'os:sudo_command_mismatch', 'only the voted argv runs as root')
  assert.equal(await rootRun(bob, request, { cwd: '/tmp' }), 'os:sudo_command_mismatch')
  assert.equal((await admin.query('os/dev', null)).packages.hello, undefined)

  assert.equal(await rootRun(bob, request, {}, 'root-run'), 'accepted', 'the voted root run commits')
  const ran = await bob.query('os/dev', { query: 'result', operationId: 'root-run' })
  assert.equal(ran.result.exitCode, 0, ran.result.stderr)
  assert.equal(ran.result.stdout, 'root\nuid=0(root) gid=0(root) groups=0(root)\n/root bob\nroot installs hello when this command commits\n')
  assert.deepEqual([ran.user, ran.result.user, ran.sudo], ['root', 'root', request.id])
  const installed = (await bob.query('os/dev', null)).packages.hello
  assert.deepEqual({ ...installed, addedBy: undefined, addedAtMs: undefined },
    { ref, description: 'greeter', sudo: request.id, addedBy: undefined, addedAtMs: undefined }, 'the root run installed the package')
  assert.equal((await bob.query('sudo', { query: 'get', arguments: { id: request.id } })).executed.operationId, 'root-run')

  const before = await bob.query('os/dev', null)
  assert.equal(await rootRun(bob, request, {}, 'root-run'), 'accepted', 'a retry with the same operation ID returns the original outcome')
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
  const ask = (app, cmd) => settle(app, [update('sudo', 'request', { argv: [cmd], cwd: '/mnt', quorum: 1 })])
  assert.equal(await ask(anon, 'anon-root'), 'sudo:voter_not_allowed', 'an anonymous guest cannot ask for root on the log')
  assert.equal(await ask(bob, 'member-root'), 'accepted')
  for (const replica of [admin, anon, await room.trusting(), await room.stranger()]) {
    await replica.caughtUp()
    const requests = await replica.query('sudo', { query: 'recent', arguments: {} })
    assert.deepEqual(requests.map(r => [r.argv[0], r.requestedBy.identity]), [['member-root', 'member']])
  }
})

test('a log bound before the voter rule gets it from upgradeOsServices, keeping its requests; a writer cannot, and a current binding is left alone', async t => {
  // The sudo program as it was before the rule: anyone with an account asks and votes
  const read = file => readFileSync(resolve(src, file), 'utf8')
  const before = read('os-services-topic.mjs')
    .replace("  if (!mayVote(requestedBy, ctx)) return fail('sudo', 'voter_not_allowed')\n", '')
    .replace("  if (!mayVote(voter, ctx)) return fail('sudo', 'voter_not_allowed')\n", '')
  // Bound with the Desktop's rules already, which that program does not read
  const rules = { name: 'dev', mail: null, voters: 'members', minQuorum: 2 }
  const room = await openRoom(t, { bindServices: async admin => {
    const [binding] = await prepareOsServiceBindings(admin, rules)
    const { ref: module } = await putPackageDag(admin.cas, { name: 'chronolog-os/services-topic', version: '1.0.0', runtime: 'esm-quickjs',
      files: { 'index.mjs': before, 'accounts.mjs': read('accounts.mjs'), 'staged-topic.mjs': read('staged-topic.mjs') },
      exports: { '.': 'index.mjs' }, builtins: ['chronolog:crypto'] }, 'public')
    assert.equal((await admin.session.bindTopic({ ...binding, module })).ok, true)
    await admin.sync()
  } })
  const { admin, bob } = room
  await openGuestWrites(admin)
  const anon = await room.stranger()
  await runOnOs(anon, { name: 'dev', cmd: 'whoami' })
  const ask = (app, cmd) => settle(app, [update('sudo', 'request', { argv: [cmd], cwd: '/mnt', quorum: 1 })])
  const asked = async replica => {
    await replica.caughtUp()
    return (await replica.query('sudo', { query: 'recent', arguments: {} })).map(r => [r.argv[0], r.requestedBy.identity, r.status]).sort()
  }
  // The hole: an anonymous guest's request and ballot count
  assert.equal(await ask(anon, 'before-fix'), 'accepted')
  assert.deepEqual(await asked(admin), [['before-fix', 'anonymous', 'voting']])

  await bob.sync()
  await assert.rejects(upgradeOsServices(bob, { ...rules, minQuorum: 3 }), /OS_SERVICE_UPGRADE_REFUSED:sudo/, 'a writer cannot rebind the sudo vote')
  assert.deepEqual(await upgradeOsServices(admin, rules), { upgraded: ['sudo'] }, 'an old sudo program is bound again')
  assert.deepEqual(await upgradeOsServices(admin, rules), { upgraded: [] }, 'a current binding is bound again by nobody')
  assert.deepEqual(await upgradeOsServices(admin, { ...rules, minQuorum: 3 }), { upgraded: ['sudo'] }, 'a changed rule alone binds again')

  await anon.sync()
  assert.equal(await ask(anon, 'after-fix'), 'sudo:voter_not_allowed', 'after the upgrade an anonymous guest cannot ask for root')
  assert.equal(await ask(bob, 'member-asks'), 'accepted')
  // The earlier request stays (history is not rewritten; an administrator can withdraw it)
  const expected = [['before-fix', 'anonymous', 'voting'], ['member-asks', 'member', 'voting']]
  for (const replica of [admin, anon, await room.trusting(), await room.stranger()]) assert.deepEqual(await asked(replica), expected)
})

test('a denied or expired request never runs as root, and shell votes are signed by the voter', async t => {
  const { admin, bob, cat } = await openRoom(t)
  const ask = async (cmd, authorTimeMs) => {
    const asked = await runOnOs(bob, { name: 'dev', writes: ['sudo'], env: { CHRONOLOG_PRESENT: '3' }, cmd: `sudo ${cmd}`,
      ...(authorTimeMs ? { authorTimeMs } : {}) })
    assert.equal(asked.result?.exitCode, 0, asked.code ?? asked.result?.stderr)
    await Promise.all([admin.sync(), cat.sync()])
    return (await admin.query('sudo', { query: 'recent', arguments: {} })).find(request => request.argv.join(' ') === cmd)
  }
  const vote = (app, id, verdict) => runOnOs(app, { name: 'dev', writes: ['sudo'], cmd: `sudo --vote ${id} ${verdict}` })

  const denied = await ask('chronolog pkg remove hello')
  const shellVote = await vote(cat, denied.id, 'no')
  assert.equal(shellVote.result?.exitCode, 0, shellVote.code)
  assert.equal(shellVote.result.stdout, 'sudo: your no vote is cast when this command commits\n')
  assert.equal((await vote(cat, denied.id, 'yes')).code, 'sudo:already_voted', 'one ballot per account, also from the shell')
  assert.equal((await vote(admin, denied.id, 'no')).result?.exitCode, 0)
  await bob.sync()
  const settled = await bob.query('sudo', { query: 'get', arguments: { id: denied.id } })
  assert.deepEqual([settled.status, settled.ballots[settled.requestedBy.principal].approve, settled.no],
    ['denied', true, 2])
  assert.deepEqual(Object.values(settled.ballots).map(b => b.user).sort(), ['ann', 'bob', 'cat'])
  assert.equal(await rootRun(bob, settled), 'os:sudo_not_approved', 'a denied request never runs as root')

  // A request cannot be backdated: its window has closed, so the session refuses the write as
  // `late` and no replica ever folds it (the reducer's own deadline rule is checked at exact
  // times above). It is dated past its vote period, or just after the OS bound the topics it
  // commands if the log is younger than that (a command dated before its topic's binding is
  // refused by every fold, `TOPIC_UNBOUND_AT_TIME`, which is not what this checks). Commands never wait
  // for finality, so the test waits here, once, until bob's device has seen an anchor past that
  // window; a device that has not yet would fold the write provisionally and then show the same
  // `late` refusal.
  await bob.whenFinal('os', { signal: AbortSignal.timeout(60_000) })
  const now = admin.session.nowMs()
  const boundAt = Math.max(...['os/dev', 'sudo'].map(topic => present(bob.session.authority).boundSince(present(bob.session.domainOfTopic(topic))).get(topic) ?? bob.genesis.createdAtMs))
  // Signed inline, so bob's own session judges it while authoring. (A deferred intent dated two
  // minutes back would first be refused by the service: bob was not a member yet.)
  const backdated = await runOnOs(bob, { name: 'dev', writes: ['sudo'], env: { CHRONOLOG_PRESENT: '3' }, cmd: 'sudo whoami',
    authorTimeMs: Math.max(now - SUDO_VOTE_MS - 1000, boundAt + 1), attest: true })
  assert.equal(backdated.code, 'late', 'a request authored before a closed window is refused')
  await admin.sync()
  assert.equal((await admin.query('sudo', { query: 'recent', arguments: {} })).some(r => r.argv.join(' ') === 'whoami'), false)
  // A live request expires for every replica once its period passes, and then never runs as root.
  const live = await ask('whoami')
  assert.equal((await admin.query('sudo', { query: 'get', arguments: { id: live.id, nowMs: live.deadlineMs } })).status, 'expired')
  assert.equal((await admin.query('sudo', { query: 'get', arguments: { id: live.id, nowMs: live.deadlineMs - 1 } })).status, 'voting')
})

test('a page may bind its configured drive with the OS exactly once, without silently replacing a drive policy', async () => {
  const calls = []
  const app = {
    session: { domainOfTopic: () => 'os', bindTopics: async list => {
      calls.push(list)
      return list.map(() => ({ ok: true }))
    } },
    caughtUp: async () => {}, query: async () => ({}),
  }
  const drive = { topic: 'vfs', domain: 'os', module: 'page-vfs', config: { policy: { owner: 'page' } } }
  const options = { topic: 'os/dev', drive: 'vfs', domain: 'os', imports: {}, alsoBind: () => [drive] }
  await bindInstalledOs(/** @type {any} a partial fake */ (app), /** @type {any} deliberately without the image's parts */ (options))
  assert.deepEqual(calls[0].map(p => p.topic), ['os/dev', 'vfs'], 'one binding per topic')
  assert.deepEqual(calls[0][1], drive)
  await assert.rejects(bindInstalledOs(/** @type {any} a partial fake */ (app), /** @type {any} deliberately without the image's parts */ ({ ...options, drivePolicy: {} })), /OS_VFS_POLICY_CONFLICT/)
  await assert.rejects(bindInstalledOs(/** @type {any} a partial fake */ (app), /** @type {any} deliberately without the image's parts */ ({ ...options, alsoBind: () => [{ ...drive, domain: 'other' }] })), /OS_VFS_DOMAIN_MISMATCH/)
  await assert.rejects(bindInstalledOs(/** @type {any} a partial fake */ (app), /** @type {any} deliberately without the image's parts */ ({ ...options, alsoBind: () => [drive, drive] })), /OS_VFS_POLICY_CONFLICT/)
  app.session.authority = { latest: () => ({ registers: { bindings: new Map([['vfs', drive]]) } }) }
  await assert.rejects(bindInstalledOs(/** @type {any} a partial fake */ (app), /** @type {any} deliberately without the image's parts */ (options)), /OS_VFS_ALREADY_BOUND/)
  assert.equal(calls.length, 1)
})

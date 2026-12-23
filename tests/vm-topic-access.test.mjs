// The vm/<name> reducer's account and owner rules, run as plain JS: its two builtins are stubbed
// (no machine runs; `derive` answers a fixed output).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { vmTopicConfig, vmTopicState } from '../packages/vm/src/machines.mjs'

const source = readFileSync(resolve(import.meta.dirname, '../packages/vm/src/machine-host/vm-topic.mjs'), 'utf8')
const calls = []
globalThis.__vmTopicStubs = {
  derive: req => { calls.push(req); return { machine: req.inputs.machine, result: { exitCode: 0 }, cycles: 1, commands: [] } },
  sha256: text => createHash('sha256').update(text).digest('hex'),
}
const accountsHref = pathToFileURL(resolve(import.meta.dirname, '../packages/wasm-os/src/accounts.mjs')).href
const stubbed = source
  .replace("import { derive } from 'chronolog:derive'", 'const derive = (...args) => globalThis.__vmTopicStubs.derive(...args)')
  .replace("import { sha256 } from 'chronolog:crypto'", 'const sha256 = (...args) => globalThis.__vmTopicStubs.sha256(...args)')
  .replace("from './accounts.mjs'", `from '${accountsHref}'`)
const { default: vm, signerPrincipal } = await import(`data:text/javascript,${encodeURIComponent(stubbed)}`)

const machine = /** @type {any} only the roots, which is what the reducer reads */ ({ format: 'chronolog-machine/v1', snapshot: 'cas:sha256-' + '1'.repeat(64), ramRoot: 'cas:sha256-' + '2'.repeat(64) })
const owner = 'a'.repeat(64)
const stranger = 'b'.repeat(64)
const ctxOf = config => ({ config, topic: () => ({}) })
/** A command as the fold applies it: the state it leaves, which `keep` leaves as it was. */
const reduceFolded = (s, t, ctx) => {
  const r = vm.reduce(s, t, ctx)
  return r.ok ? { ...r, state: r.keep ? s : r.state } : r
}
const tx = (author, extra = {}) => ({ author, opId: 'op', operationId: 'o', authorTimestampMs: 0, intent: 'run', payload: { command: { cmd: 'id' } }, ...extra })

test('vm topic: a signer runs as its account\'s user (any device), else its key\'s; users are numbered in log order', () => {
  assert.equal(signerPrincipal({ author: stranger }), stranger)
  assert.equal(signerPrincipal({ author: stranger, account: 'acct_42' }), 'acct_42')
  assert.match(signerPrincipal({ author: stranger, account: 'mail:ada@example.org' }), /^sha256-[0-9a-f]{64}$/u)
  const config = vmTopicConfig('cas:sha256-' + '3'.repeat(64))
  calls.length = 0
  let state = vmTopicState(machine)
  /** @type {any} */
  let answer
  const ran = (s, t) => { const r = reduceFolded(s, t, ctxOf(config)); assert.equal(r.ok, true, r.code); answer = r.result; return r.state }
  state = ran(state, tx(stranger, { account: 'acct_42', payload: { command: { cmd: 'id', name: 'ada', cwd: '/mnt' } } }))
  assert.deepEqual(calls[0].inputs.command.account, { principal: 'acct_42', user: 'ada', uid: 1001 })
  assert.deepEqual(answer, { opId: 'op', session: null, principal: 'acct_42', user: 'ada', command: { cmd: 'id', cwd: '/mnt' }, result: { exitCode: 0 }, cycles: 1 })
  // Another device of the same account: the same user, whatever name it suggests
  state = ran(state, tx(owner, { account: 'acct_42', payload: { command: { cmd: 'id', name: 'someone' } } }))
  assert.deepEqual(calls[1].inputs.command.account, { principal: 'acct_42', user: 'ada', uid: 1001 })
  // Someone else suggesting a taken name gets the next free one, and the next uid
  state = ran(state, tx(owner, { payload: { command: { argv: ['id'], name: 'ada' } } }))
  assert.deepEqual(calls[2].inputs.command.account, { principal: owner, user: 'ada2', uid: 1002 })
  assert.equal(calls[2].inputs.command.accounts, undefined, 'a run\'s inputs name only its own user')
  assert.deepEqual(calls[2].context.users, [{ principal: 'acct_42', user: 'ada', uid: 1001 }, { principal: owner, user: 'ada2', uid: 1002 }])
  assert.deepEqual(answer.command, { argv: ['id'] })
  // No name (or a system one): `user`
  state = ran(state, tx(stranger, { payload: { command: { cmd: 'id', name: 'root' } } }))
  assert.equal(calls[3].inputs.command.account.user, 'user')
  assert.equal(vm.query(state, { query: 'account', principal: 'acct_42' }).uid, 1001)
})

test('vm topic: `account` takes a name for the signer, and with claimed accounts a run never makes one', () => {
  const config = vmTopicConfig('cas:sha256-' + '3'.repeat(64), { claimedAccounts: true })
  assert.equal(config.accounts, 'claimed')
  let state = vmTopicState(machine)
  const act = (s, t) => vm.reduce(s, { ...t, intent: 'account' }, ctxOf(config))
  assert.equal(vm.reduce(state, tx(stranger, { account: 'acct_1' }), ctxOf(config)).code, 'vm:no_account')
  for (const bad of ['Root', 'root', 'nobody', '1x', '', null, 'a'.repeat(33)]) assert.equal(act(state, tx(stranger, { account: 'acct_1', payload: { name: bad } })).code, 'vm:invalid_name', String(bad))
  const r = act(state, tx(stranger, { account: 'acct_1', payload: { name: 'grace' } }))
  assert.equal(r.ok, true)
  state = r.state
  assert.deepEqual(state.accounts, { acct_1: { user: 'grace', uid: 1001 } })
  assert.equal(act(state, tx(owner, { payload: { name: 'grace' } })).code, 'vm:name_taken')
  assert.equal(act(state, tx(owner, { account: 'acct_1', payload: { name: 'other' } })).code, 'vm:already_has_account')
  calls.length = 0
  assert.equal(vm.reduce(state, tx(owner, { account: 'acct_1' }), ctxOf(config)).ok, true)
  assert.equal(calls[0].inputs.command.account.user, 'grace')
})

test('vm topic: with owners, only an owner (by key or account) may write', () => {
  const config = vmTopicConfig('cas:sha256-' + '3'.repeat(64), { owners: [{ key: owner.toUpperCase() }, { account: 'acct_7' }] })
  assert.deepEqual(config.owners, [{ key: owner }, { account: 'acct_7' }])
  const state = vmTopicState(machine)
  for (const intent of ['run', 'account', 'image', 'promote', 'end']) {
    assert.equal(vm.reduce(state, tx(stranger, { intent, payload: { machine, session: 's', name: 'x', command: { cmd: 'id' } } }), ctxOf(config)).code, 'vm:not_owner', intent)
  }
  assert.equal(vm.reduce(state, tx(stranger, { account: 'acct_8' }), ctxOf(config)).code, 'vm:not_owner')
  assert.equal(vm.reduce(state, tx(owner), ctxOf(config)).ok, true)
  assert.equal(vm.reduce(state, tx(stranger, { account: 'acct_7' }), ctxOf(config)).ok, true)
  // Without owners anyone who may write the topic may; a malformed gate admits nobody
  assert.equal(vm.reduce(state, tx(stranger), ctxOf(vmTopicConfig('cas:sha256-' + '3'.repeat(64)))).ok, true)
  assert.equal(vm.reduce(state, tx(owner), ctxOf({ derive: config.derive, owners: 'everyone' })).code, 'vm:not_owner')
  assert.throws(() => vmTopicConfig('d', { owners: [{ key: 'nothex' }] }), /VM_OWNERS_INVALID/u)
  assert.throws(() => vmTopicConfig('d', { owners: [/** @type {any} refused */ ({ account: 'a', key: owner })] }), /VM_OWNERS_INVALID/u)
})

test('vm topic: an unbound state (no initial state) refuses every command', () => {
  assert.equal(vm.reduce(null, tx(owner), ctxOf(vmTopicConfig('d'))).code, 'vm:not_initialized')
})

test('vm topic: accountsFrom gives a machine another machine\'s users and keeps none of its own', () => {
  const commons = vm.reduce(vmTopicState(machine), tx(stranger, { account: 'acct_1', intent: 'account', payload: { name: 'grace' } }), ctxOf(vmTopicConfig('d', { claimedAccounts: true }))).state
  const config = vmTopicConfig('cas:sha256-' + '3'.repeat(64), { accountsFrom: 'vm/commons' })
  const ctx = { config, topic: t => (t === 'vm/commons' ? commons : {}) }
  const state = vmTopicState(machine)
  calls.length = 0
  const r = reduceFolded(state, tx(owner, { account: 'acct_1', payload: { command: { cmd: 'id', name: 'x' } } }), ctx)
  assert.equal(r.ok, true, r.code)
  assert.deepEqual(calls[0].inputs.command.account, { principal: 'acct_1', user: 'grace', uid: 1001 })
  assert.deepEqual(r.state.accounts, {}, 'it keeps no users of its own')
  assert.equal(r.result.user, 'grace')
  assert.equal(vm.reduce(state, tx(owner, { payload: { command: { cmd: 'id' } } }), ctx).code, 'vm:no_account')
  assert.equal(vm.reduce(state, tx(owner, { intent: 'account', payload: { name: 'zed' } }), ctx).code, 'vm:accounts_elsewhere')
  for (const bad of ['commons', 'vm/', 'vm/Bad Name']) assert.throws(() => vmTopicConfig('d', { accountsFrom: bad }), /VM_ACCOUNTS_FROM_INVALID/u, bad)
  assert.throws(() => vmTopicConfig('d', { accountsFrom: 'vm/commons', claimedAccounts: true }), /VM_ACCOUNTS_FROM_INVALID/u)
})

test('vm topic: anonymous guests get friendly word-list names by default and custom names only when anonymousNames is "allow"', () => {
  const defaultConfig = vmTopicConfig('cas:sha256-' + '3'.repeat(64))
  assert.equal(defaultConfig.anonymousNames, undefined)
  let state = vmTopicState(machine)
  const anonKey = 'c'.repeat(64)
  const anonTx = (extra = {}) => tx(anonKey, { guest: { account: null }, ...extra })

  // Anonymous guest cannot claim custom name by default
  assert.equal(vm.reduce(state, anonTx({ intent: 'account', payload: { name: 'alice' } }), ctxOf(defaultConfig)).code, 'vm:anonymous_name_restricted')
  // Regular user cannot squat anon-* namespace
  assert.equal(vm.reduce(state, tx(owner, { intent: 'account', payload: { name: 'anon-amber-otter' } }), ctxOf(defaultConfig)).code, 'vm:invalid_name')

  // Anonymous guest run ignores requested name and receives deterministic friendly anon-<adj>-<noun>
  calls.length = 0
  const r = vm.reduce(state, anonTx({ payload: { command: { cmd: 'id', name: 'alice' } } }), ctxOf(defaultConfig))
  assert.equal(r.ok, true, r.code)
  const assigned = calls[0].inputs.command.account.user
  assert.match(assigned, /^anon-[a-z]+-[a-z]+$/u)
  assert.notEqual(assigned, 'alice')

  // With anonymousNames: 'allow' (public OS demo mode), anonymous guests may pick friendly names
  const demoConfig = vmTopicConfig('cas:sha256-' + '3'.repeat(64), { anonymousNames: 'allow' })
  assert.equal(demoConfig.anonymousNames, 'allow')
  const demoRes = vm.reduce(vmTopicState(machine), anonTx({ intent: 'account', payload: { name: 'alice' } }), ctxOf(demoConfig))
  assert.equal(demoRes.ok, true, demoRes.code)
  assert.equal(demoRes.state.accounts[anonKey].user, 'alice')

  assert.throws(() => vmTopicConfig('d', { anonymousNames: 'bogus' }), /VM_ANONYMOUS_NAMES_INVALID/u)
})

test('vm topic: a missing ctx.can is denied, never taken as an administrator', () => {
  const config = vmTopicConfig('cas:sha256-' + '3'.repeat(64))
  const state = { ...vmTopicState(machine), sessions: { s: { machine, owner: stranger } } }
  const image = tx(owner, { intent: 'image', payload: { machine } })
  const promote = tx(owner, { intent: 'promote', payload: { session: 's' } })
  const endOther = tx(owner, { intent: 'end', payload: { session: 's' } })
  for (const ctx of [ctxOf(config), { ...ctxOf(config), can: undefined }, { ...ctxOf(config), can: () => false }]) {
    assert.equal(vm.reduce(state, image, ctx).code, 'vm:admin_only', 'a missing ctx.can is denied')
    assert.equal(vm.reduce(state, promote, ctx).code, 'vm:admin_only', 'a missing ctx.can is denied')
    assert.equal(vm.reduce(state, endOther, ctx).code, 'vm:not_your_session', 'a missing ctx.can is denied')
    assert.equal(vm.reduce(state, tx(owner, { intent: 'boot', payload: { bundle: 'cas:sha256-' + '4'.repeat(64) } }), ctx).code, 'vm:admin_only', 'a missing ctx.can is denied')
  }
  // The nearest accepted case: the runtime says the signer administers the log
  const admin = { ...ctxOf(config), can: (role, author) => role === 'administrator' && author === owner }
  assert.equal(vm.reduce(state, image, admin).ok, true)
  assert.equal(vm.reduce(state, promote, admin).ok, true)
  assert.equal(vm.reduce(state, image, { ...admin, can: () => true }).ok, true)
  assert.equal(vm.reduce(state, tx(stranger, { intent: 'image', payload: { machine } }), admin).code, 'vm:admin_only')
})

test('vm topic: a run signs only itself: what it wrote applies as derived applies, and a run that changes nothing else keeps the state', () => {
  const config = vmTopicConfig('cas:sha256-' + '3'.repeat(64))
  assert.equal(config.results, 32)
  const ctx = ctxOf(config)
  const state = vmTopicState(machine)
  const first = vm.reduce(state, tx(owner, { account: 'acct_1' }), ctx)
  assert.equal(first.ok, true, first.code)
  assert.equal(first.keep, undefined, 'a new user changes the state')
  const known = first.state
  const again = vm.reduce(known, tx(owner, { account: 'acct_1', opId: 'op2' }), ctx)
  assert.equal(again.keep, true, 'a run that makes no user, keeps no session and stages nothing')
  assert.equal(again.state, undefined)
  assert.equal(again.applies, undefined)
  assert.equal(again.result.opId, 'op2')
  // Queries read the kept runs, each with its write's ids; a query a command asks has none
  const kept = { factId: 'f', operationId: 'o2', authorHex: owner, timeMs: 5, result: again.result }
  assert.equal(vm.query(known, { query: 'result', operationId: 'o2' }, { results: () => [kept] }).factId, 'f')
  assert.deepEqual(vm.query(known, null, { results: () => null }).results, [])
  const derive = globalThis.__vmTopicStubs.derive
  globalThis.__vmTopicStubs.derive = req => /** @type {any} derives commands the stub's type never does */ ({ ...derive(req), commands: [{ command: 'writeFile', arguments: { path: '/a', text: 'x' } }], writes: { db: [{ command: 'exec', arguments: { sql: 'x' } }] } })
  try {
    const self = { topic: 'vm/dev', input: { command: 'run' } }
    const wrote = vm.reduce(known, tx(owner, { account: 'acct_1', opId: 'op3', updates: [self], updateIndex: 0, payload: { command: { cmd: 'id' }, writes: ['db'] } }), ctx)
    assert.equal(wrote.ok, true, wrote.code)
    assert.deepEqual(wrote.applies, ['vfs', 'db'], 'the drive and each staged topic apply right after the run')
    assert.deepEqual(wrote.state.driveOutput.opId, 'op3')
    const signedVfs = { topic: 'vfs', input: { command: 'applyFrom', arguments: { topic: 'vm/dev' } } }
    const signed = vm.reduce(known, tx(owner, { account: 'acct_1', opId: 'op4', updates: [self, signedVfs], updateIndex: 0, payload: { command: { cmd: 'id' }, writes: ['db'] } }), ctx)
    assert.equal(signed.code, 'vm:applies_itself', 'the run names the drive, so a write that names it too would apply twice')
    const noDrive = vm.reduce(known, tx(owner, { account: 'acct_1', opId: 'op5', updates: [self], updateIndex: 0, payload: { command: { cmd: 'id' }, writes: ['db'], applyDrive: false } }), ctx)
    assert.deepEqual(noDrive.applies, ['db'], 'applyDrive: false leaves the drive')
  } finally {
    globalThis.__vmTopicStubs.derive = derive
  }
})

// SPDX-License-Identifier: MIT
// A computation that outlasts the settlement window is never refused as late. A write's author
// time is what its signers' window is measured from, so the OS queues the intent at once and runs
// a long command afterwards (`attest: 'deferred'`, the execution claim recorded as its own fact
// authored when the run ends), and a submit after a simulation (a read-only command that wrote) is dated when it goes out.
import assert from 'node:assert/strict'
import test from 'node:test'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { claimOsAccount, createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { quickSettlement, TEST_QUIET_MS } from './helpers.ts'

const SLOW_MS = TEST_QUIET_MS * 2

async function setup(t: test.TestContext, { claim = true } = {}) {
  // One clock for the service and both devices, which the test moves forward to stand for a long run
  let offset = 0
  const now = () => Date.now() + offset
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), now })
  let meanwhile = Promise.resolve()
  const Instance = WebAssembly.Instance
  // Hooks run in the order they are added: the other device writes its last before its session closes
  t.after(async () => {
    WebAssembly.Instance = Instance
    await meanwhile
  })
  const alice = createLogIdentity()
  const bob = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }] })
  await admitPrincipal(host, genesis.logId, { admitter: alice, principalHex: bob.publicKeyHex, role: 'writer', accountId: 'bob' })
  const open = async (identity: ReturnType<typeof createLogIdentity>) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), now,
      syncIntervalMs: 0, derive: { policy: { mode: 'execute' }, attest: true } })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open(alice)
  await createOs(app, { name: 'dev' })
  if (claim) await claimOsAccount(app, { name: 'dev', accountName: 'alice' })
  const other = await open(bob)
  // Every run of the shell takes SLOW_MS by the shared clock. Meanwhile another device writes and
  // the notary anchors it: its statement is dated past the window of anything authored before
  // the run began. This device's next sync comes after that.
  WebAssembly.Instance = new Proxy(Instance, {
    construct(target, args) {
      if (WebAssembly.Module.imports(args[0]).some(i => i.module === 'wasi_snapshot_preview1' && i.name === 'args_get')) {
        offset += SLOW_MS
        const at = offset
        meanwhile = meanwhile.then(async () => {
          await other.write('vfs', 'writeFile', { command: 'writeFile', arguments: { path: '/meanwhile-' + at, text: 'x' } })
          await other.sync()
          await host.vote(genesis.logId)
        })
      }
      return Reflect.construct(target, args)
    },
  })
  const sync = app.sync
  app.sync = async (...args) => {
    await meanwhile
    return sync.apply(app, args)
  }
  t.after(() => { Reflect.deleteProperty(app, 'sync') })
  return { app }
}

async function finalOutcome(app: LogApplicationSession, operationId: string) {
  const op = await app.operations.get(operationId)
  if (!op) throw new Error('missing operation ' + operationId)
  const done = await op.finalized({ signal: AbortSignal.timeout(60_000) })
  return done.outcome === 'accepted' ? 'accepted' : done.rejectionCode
}

test('a command that runs longer than the settlement window is accepted', { timeout: 180_000 }, async t => {
  const { app } = await setup(t)
  const ran = await runOnOs(app, { name: 'dev', operationId: 'slow', cmd: 'echo slow > /mnt/slow', ephemeral: 'never' })
  assert.equal(ran.result?.exitCode, 0, 'a slow derivation must not be refused as late: ' + ran.code)
  assert.equal(await finalOutcome(app, 'slow'), 'accepted', 'a slow derivation must not be refused as late')
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/slow', encoding: 'utf8' } }))?.text, 'slow\n')
})

test('a submit after a simulation longer than the window is dated when it goes out', { timeout: 180_000 }, async t => {
  // A read-only command runs as a simulation first; an account's first one writes (it creates the
  // account), so it is submitted after the simulation
  const { app } = await setup(t, { claim: false })
  const ran = await runOnOs(app, { name: 'dev', operationId: 'simulated', cmd: 'ls /mnt' })
  assert.equal(ran.ephemeral, false)
  assert.equal(ran.result?.exitCode, 0, 'a stale simulation time must not be reused: ' + ran.code)
  assert.equal(await finalOutcome(app, 'simulated'), 'accepted', 'a stale simulation time must not be reused')
})

// SPDX-License-Identifier: MIT
// Finality is a hook an app calls for a genuine transaction (a registry claim), never a step of
// an OS operation. On a log whose settlement signer never anchors, nothing becomes final, and
// installs, deferred commands, SQL writes and process steps still complete at once.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { bindProcTree, stepProc } from '../packages/wasm-os/src/proc-tree.mjs'
import { applyEnv, ENV_PRESETS, lockEnv } from '../packages/wasm-os/src/env.mjs'
import { sqlExec } from '../packages/vm/src/db.mjs'
import { neverAnchors, promptly } from './helpers.mjs'
import { present } from './present.mjs'

test('installs, deferred commands, SQL writes and process steps complete on a log that never settles', { timeout: 600_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: neverAnchors(),
    creator: identity, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs', 'db', 'procs'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  for (const [topic, module] of [['vfs', 'chronolog/vfs'], ['db', 'chronolog/sql']]) {
    assert.equal((await app.session.bindTopic({ domain: 'os', topic, module: imports[module], imports })).ok, true)
  }
  await app.sync()
  await createOs(app, { name: 'dev' })
  const { default: binaryen } = await import('binaryen')
  const mod = binaryen.parseText('(module (memory (export "memory") 1 4) (func (export "_start") (nop)))')
  const { descriptorRef } = await bindProcTree(app, { wasmBytes: mod.emitBinary(), maxMemoryBytes: 262144 })
  mod.dispose()
  const sourceCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const lock = await lockEnv({
    ...ENV_PRESETS.minimal, packages: { jq: 'starter:jq' },
    seeds: { '/mnt/work/first': 'hello' },
    sql: ['CREATE TABLE setup(v TEXT)'],
    policy: { maxFuel: 200000000, writes: [] },
    daemons: { watcher: { descriptorRef: present(descriptorRef), permissions: { deliver: 'writers' },
      capabilities: { vfsAllow: ['/mnt/work/'], topicWrites: [], fuelBudget: 50000 } } },
  }, { cas: sourceCas })

  const installed = await promptly(applyEnv(app, { lock, sourceCas }), 'an install must not wait for finality')
  assert.equal(installed.changed, true)
  assert.deepEqual(Object.keys((await app.query('os/dev', null)).packages), ['jq'])

  const deferred = await promptly(runOnOs(app, { name: 'dev', cmd: 'echo later > work/deferred && cat work/first', attest: 'deferred' }),
    'a deferred command must not wait for finality')
  assert.equal(deferred.result?.stdout, 'hello')
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/work/deferred', encoding: 'utf8' } }))?.text, 'later\n')

  await promptly(sqlExec(app, { topic: 'db', sql: "INSERT INTO setup VALUES ('row')" }), 'a SQL write must not wait for finality')
  assert.equal((await runOnOs(app, { name: 'dev', cmd: 'chronolog sql "SELECT v FROM setup"' })).result?.stdout.trim(), 'v\nrow')

  // A process step (timers and wakes use the deferred path) answers from this device's fold
  assert.equal((await promptly(stepProc(app, { pid: 'watcher' }), 'a process step must not wait for finality'))?.status, 'exited')

  // None of it is final, and none of it needed to be
  const op = present(await app.operations.get(present(installed.operationId)))
  assert.equal((await op.inspect()).finalized, false, 'the log must not have settled anything')
})

test('native command receipts use the binding scope while retries keep the local ID', async () => {
  let reply = 'bound.run1'
  const app = {
    sync() {}, async caughtUp() {},
    scopeOperationId: id => 'bound.' + id,
    async submit(/** @type {{ operationId?: any }} */ { operationId }) {
      assert.equal(operationId, 'run1')
      return { operationId: 'bound.run1', materialized: async () => ({ outcome: 'accepted' }) }
    },
    async query(topic, input) {
      assert.equal(input.operationId, 'bound.run1')
      return { operationId: reply, result: { stdout: 'ok' } }
    },
  }
  const run = () => runOnOs(/** @type {any} a partial fake */ (app), { name: 'dev', cmd: 'echo ok', ephemeral: 'never', operationId: 'run1' })
  const first = await run()
  assert.ok(first.result)
  assert.equal(first.operationId, 'run1')
  assert.equal(first.result.stdout, 'ok')
  reply = 'other.run1'
  await assert.rejects(run(), { code: 'OS_RECEIPT_MISMATCH', operationId: 'run1', phase: 'output' },
    'never attribute another binding’s output to a local command')
})

test('runOnOs signs the run alone with the OS\'s write capability, submits a writing command at once, and submits a read-only one that wrote under its simulation\'s id and time', async () => {
  const calls = []
  let wrote = false
  // a stand-in session; the test swaps its `query` for another answer below
  /** @type {any} */
  const app = {
    genesis: { domains: [{ domain: 'os', topics: ['os/dev', 'vfs', 'db', 'source/page', 'wm', 'notes'] }] },
    session: { nextAuthorTime: () => 1000 },
    sync() {}, async caughtUp() {},
    async simulate(submission) {
      calls.push(['simulate', submission])
      const results = [{ operationId: submission.operationId, result: { stdout: 'x' } }]
      return { outcomes: [{ outcome: 'accepted' }], states: { 'os/dev': { results, commands: 1, driveOutput: { commands: wrote ? [{}] : [] } } } }
    },
    async submit(submission) {
      calls.push(['submit', submission])
      return { operationId: submission.operationId, materialized: async () => ({ outcome: 'accepted' }) }
    },
    async query(topic, input) {
      if (input?.query === 'environment') return { policy: {} }
      if (input?.query === 'accountCount') return 1
      if (input?.query === 'result') return { operationId: input.operationId, result: { stdout: 'x' } }
      return null
    },
  }
  const write = await runOnOs(app, { name: 'dev', cmd: 'echo "INSERT INTO t VALUES (1)" > /db/exec', operationId: 'os.w' })
  assert.deepEqual(calls.map(c => c[0]), ['submit'], 'a writing command is never simulated first')
  assert.equal(write.ephemeral, false)
  assert.deepEqual(calls[0][1].updates, [{ topic: 'os/dev', command: 'run',
    input: { command: { cmd: 'echo "INSERT INTO t VALUES (1)" > /db/exec' }, writes: ['db', 'source/page', 'wm'] } }],
  'one signed part; what it may write is the capability, not a guess from the command')

  calls.length = 0
  const read = await runOnOs(app, { name: 'dev', cmd: 'cat /db/main.sqlite', operationId: 'os.r' })
  assert.equal(read.ephemeral, true)
  assert.deepEqual(calls.map(c => c[0]), ['simulate'], 'a read-only command that wrote nothing is never logged')

  calls.length = 0
  wrote = true
  const surprise = await runOnOs(app, { name: 'dev', cmd: 'cat /db/main.sqlite', operationId: 'os.s' })
  assert.deepEqual(calls.map(c => c[0]), ['simulate', 'submit'])
  assert.equal(surprise.ephemeral, false)
  assert.equal(calls[1][1].operationId, calls[0][1].operationId, 'the submit reuses the simulated run')
  assert.equal(calls[1][1].authorTimeMs, calls[0][1].authorTimeMs, 'the submit reuses the simulated run')
  assert.deepEqual(calls[1][1].updates, calls[0][1].updates)

  // A policy that names its writes bounds the capability; a caller's list replaces it
  app.query = async (topic, input) => input?.query === 'environment' ? { policy: { writes: ['notes'] } } : { operationId: input?.operationId, result: {} }
  calls.length = 0
  await runOnOs(app, { name: 'dev', cmd: 'touch /mnt/a', operationId: 'os.p' })
  assert.deepEqual(calls[0][1].updates[0].input.writes, ['notes'])
  calls.length = 0
  await runOnOs(app, { name: 'dev', cmd: 'touch /mnt/a', writes: ['wm'], operationId: 'os.c' })
  assert.deepEqual(calls[0][1].updates[0].input.writes, ['wm'])
  await assert.rejects(runOnOs(app, { name: 'dev', cmd: 'ls', ephemeral: /** @type {any} refused */ ('smart') }), /OS_EPHEMERAL_INVALID/u)
})

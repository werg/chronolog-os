// SPDX-License-Identifier: MIT
// Finality is a hook an app calls for a genuine transaction (a registry claim), never a step of
// an OS operation. On a log whose settlement signer never anchors, nothing becomes final, and
// installs, deferred commands, SQL writes and process steps still complete at once.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { bindProcTree, stepProc } from '../packages/wasm-os/src/proc-tree.mjs'
import { applyEnv, ENV_PRESETS, lockEnv } from '../packages/wasm-os/src/env.mjs'
import { sqlExec } from '../packages/vm/src/db.mjs'
import { neverAnchors, promptly } from './helpers.mjs'

test('installs, deferred commands, SQL writes and process steps complete on a log that never settles', { timeout: 600_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'alice' })
  const genesis = await createLog(host, { finality: neverAnchors(),
    creator: identity,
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
    daemons: { watcher: { descriptorRef, permissions: { deliver: 'writers' },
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
  assert.equal((await promptly(stepProc(app, { pid: 'watcher' }), 'a process step must not wait for finality')).status, 'exited')

  // None of it is final, and none of it needed to be
  const op = await app.operations.get(installed.operationId)
  assert.equal((await op.inspect()).finalized, false, 'the log must not have settled anything')
})

test('native command receipts use the binding scope while retries keep the local ID', async () => {
  let reply = 'bound.run1'
  const app = {
    sync() {}, async caughtUp() {},
    scopeOperationId: id => 'bound.' + id,
    async submit({ operationId }) {
      assert.equal(operationId, 'run1')
      return { operationId: 'bound.run1', materialized: async () => ({ outcome: 'accepted' }) }
    },
    async query(topic, input) {
      assert.equal(input.operationId, 'bound.run1')
      return { operationId: reply, result: { stdout: 'ok' } }
    },
  }
  const run = () => runOnOs(app, { name: 'dev', cmd: 'echo ok', ephemeral: 'never', operationId: 'run1' })
  const first = await run()
  assert.equal(first.operationId, 'run1')
  assert.equal(first.result.stdout, 'ok')
  reply = 'other.run1'
  await assert.rejects(run(), { code: 'OS_RECEIPT_MISMATCH', operationId: 'run1', phase: 'output' },
    'never attribute another binding’s output to a local command')
})

test('inferChronologWriteTopics detects /db/exec, /src edits, and /sys/topics/<t>/ctl', async () => {
  const { inferChronologWriteTopics } = await import('../packages/wasm-os/src/os-browser.mjs')
  assert.deepEqual(
    inferChronologWriteTopics('echo "INSERT INTO t VALUES (1)" > /db/exec', null, '/mnt', ['vfs', 'db', 'wm']),
    ['db'],
  )
  assert.deepEqual(
    inferChronologWriteTopics('sed -i "s/a/b/" /src/page.mjs', null, '/mnt', ['vfs', 'source/desktop']),
    ['source/desktop'],
  )
  assert.deepEqual(
    inferChronologWriteTopics('echo \'{"command":"setDesktopMeta","arguments":{"name":"X"}}\' > /sys/topics/wm/ctl', null, '/mnt', ['vfs', 'wm']),
    ['wm'],
  )
  assert.deepEqual(
    inferChronologWriteTopics('cat /src/page.mjs /db/main.sqlite /sys/topics/wm.json', null, '/mnt', ['vfs', 'db', 'wm', 'source']),
    [],
  )
  // Read-only inspection of control files must not infer writes
  assert.deepEqual(
    inferChronologWriteTopics('ls -l /db/exec /sys/topics/wm/ctl', null, '/mnt', ['vfs', 'db', 'wm']),
    [],
  )
  // Stdin redirection and relative /db cwd for sqlite3
  assert.deepEqual(
    inferChronologWriteTopics('sqlite3 /db/main.sqlite < seed.sql', null, '/mnt', ['vfs', 'db']),
    ['db'],
  )
  assert.deepEqual(
    inferChronologWriteTopics('sqlite3 main.sqlite "INSERT INTO t VALUES (1)"', null, '/db', ['vfs', 'db']),
    ['db'],
  )
  // /src2 must not match /src cwd
  assert.deepEqual(
    inferChronologWriteTopics('touch a.txt', null, '/src2', ['vfs', 'source']),
    [],
  )
})

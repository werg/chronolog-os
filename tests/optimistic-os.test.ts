// SPDX-License-Identifier: MIT
// Finality is a hook an app calls for a genuine transaction (a registry claim), never a step of
// an OS operation. On a log whose settlement signer never anchors, nothing becomes final, and
// installs, deferred commands, SQL writes and process steps still complete at once.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { bindProcTree, stepProc } from '../packages/wasm-os/src/proc-tree.ts'
import { applyEnv, ENV_PRESETS, lockEnv } from '../packages/wasm-os/src/env.ts'
import { sqlExec } from '../packages/wasm-os/src/sql.ts'
import { neverAnchors, promptly } from './helpers.ts'
import type { OsApp, OsSubmission } from '../packages/wasm-os/src/shapes.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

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
  for (const [topic, module] of [['vfs', 'chronolog/vfs'], ['db', 'chronolog/sql']] as const) {
    assert.equal((await app.session.bindTopic({ domain: 'os', topic, module: present(imports[module]), imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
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
  assert.deepEqual(Object.keys((await app.query<{ packages: Record<string, unknown> }>('os/dev', null)).packages), ['jq'])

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

test('runOnOs submits a read-only command that turned out to write as the request it simulated', async () => {
  const calls: [string, OsSubmission & { updates: { input: { writes?: string[] } }[] }][] = []
  // a stand-in session: no real command both looks read-only and writes on demand
  const app = {
    genesis: { domains: [{ domain: 'os', topics: ['os/dev', 'vfs', 'db', 'source/page', 'wm', 'notes'] }] },
    session: { nextAuthorTime: () => 1000 },
    sync() {}, async caughtUp() {},
    async simulate(submission: OsSubmission & { updates: { input: { writes?: string[] } }[] }) {
      calls.push(['simulate', submission])
      const results = [{ operationId: submission.operationId, result: { stdout: 'x' } }]
      return { outcomes: [{ outcome: 'accepted', applies: [{ topic: 'vfs', commands: [{ command: 'mkdir', arguments: { path: '/x' } }] }] }], states: { 'os/dev': { results, commands: 1 } } }
    },
    async submit(submission: OsSubmission & { updates: { input: { writes?: string[] } }[] }) {
      calls.push(['submit', submission])
      return { operationId: submission.operationId, materialized: async () => ({ outcome: 'accepted' }) }
    },
    async query(_topic: string, input?: { query?: string, operationId?: string }) {
      if (input?.query === 'environment') return { policy: { writes: ['notes'] } }
      if (input?.query === 'accountCount') return 1
      if (input?.query === 'result') return { operationId: input.operationId, result: { stdout: 'x' } }
      return null
    },
  } as unknown as OsApp
  const surprise = await runOnOs(app, { name: 'dev', cmd: 'cat /db/main.sqlite', operationId: 'os.s' })
  assert.deepEqual(calls.map(c => c[0]), ['simulate', 'submit'])
  assert.equal(surprise.ephemeral, false)
  const c0 = present(calls[0])[1], c1 = present(calls[1])[1]
  assert.deepEqual(present(c0.updates[0]).input.writes, ['notes'], 'the OS\'s policy bounds what a run may write')
  assert.equal(c1.operationId, c0.operationId, 'the submit is the simulated request')
  assert.equal('authorTimeMs' in c1, false, 'the session dates it, and so writes it again when it is late')
  assert.deepEqual(c1.updates, c0.updates)
})

test('native command receipts use the binding scope while retries keep the local ID', async () => {
  let reply = 'bound.run1'
  const app = {
    sync() {}, async caughtUp() {},
    scopeOperationId: (id: string) => 'bound.' + id,
    async submit({ operationId }: { operationId?: string }) {
      assert.equal(operationId, 'run1')
      return { operationId: 'bound.run1', materialized: async () => ({ outcome: 'accepted' }) }
    },
    async query(_topic: string, input: { operationId?: string }) {
      assert.equal(input.operationId, 'bound.run1')
      return { operationId: reply, result: { stdout: 'ok' } }
    },
  } as unknown as OsApp
  const run = () => runOnOs(app, { name: 'dev', cmd: 'echo ok', ephemeral: 'never', operationId: 'run1' })
  const first = await run()
  assert.ok(first.result)
  assert.equal(first.operationId, 'run1')
  assert.equal(first.result.stdout, 'ok')
  reply = 'other.run1'
  await assert.rejects(run(), { code: 'OS_RECEIPT_MISMATCH', operationId: 'run1', phase: 'output' },
    'never attribute another binding’s output to a local command')
})

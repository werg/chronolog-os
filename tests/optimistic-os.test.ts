// SPDX-License-Identifier: MIT
// Finality is a hook an app calls for a genuine transaction (a registry claim), never a step of
// an OS operation. On a log whose settlement signer never anchors, nothing becomes final, and
// installs, commands, SQL writes and process steps still complete at once.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { bindProcTree, stepProc } from '../packages/wasm-os/src/proc-tree.ts'
import { applyEnv, ENV_PRESETS, lockEnv } from '../packages/wasm-os/src/env.ts'
import { sqlExec } from '../packages/wasm-os/src/sql.ts'
import { createOsTestSession, neverAnchors, promptly } from './helpers.ts'
import type { OsApp } from '../packages/wasm-os/src/shapes.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

test('installs, commands, SQL writes and process steps complete on a log that never settles', { timeout: 600_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: neverAnchors(),
    creator: identity, creatorAccountId: 'alice',
  })
  const app = await LogApplicationSession.open({
    genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  for (const [topic, module] of [['vfs', 'chronolog/vfs'], ['db', 'chronolog/sql']] as const) {
    assert.equal((await app.session.bindTopic({ topic, module: present(imports[module]), imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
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

  const ran = await promptly(runOnOs(app, { name: 'dev', cmd: 'echo later > work/deferred && cat work/first' }),
    'a command must not wait for finality')
  assert.equal(ran.result?.stdout, 'hello')
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/work/deferred', encoding: 'utf8' } }))?.text, 'later\n')

  await promptly(sqlExec(app, { topic: 'db', sql: "INSERT INTO setup VALUES ('row')" }), 'a SQL write must not wait for finality')
  assert.equal((await runOnOs(app, { name: 'dev', cmd: 'chronolog sql "SELECT v FROM setup"' })).result?.stdout.trim(), 'v\nrow')

  // A process step answers from this device's fold
  assert.equal((await promptly(stepProc(app, { pid: 'watcher' }), 'a process step must not wait for finality'))?.status, 'exited')

  // None of it is final, and none of it needed to be
  const op = present(await app.operations.get(present(installed.operationId)))
  assert.equal((await op.inspect()).finalized, false, 'the log must not have settled anything')
})

test('a command that changes nothing is answered and not sent, one that writes is stored, and a preview stores nothing', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const run = (operationId: string, cmd: string, options = {}) => runOnOs(app, { name: 'dev', cmd, operationId, ...options })
  const wrote = await run('writes', 'echo one | tee /mnt/one')
  assert.deepEqual([wrote.result?.stdout, wrote.stored, wrote.wrote], ['one\n', true, ['/one']])
  assert.ok(await app.operations.get('writes'))
  const read = await run('reads', 'cat /mnt/one')
  assert.deepEqual([read.result?.stdout, read.stored], ['one\n', false])
  assert.equal(await app.operations.get('reads') ?? null, null, 'the log has no such operation')
  // The same program, told apart by what it did and not by its text
  const none = await run('tee', 'cat /mnt/one | tee /tmp/two')
  assert.deepEqual([none.result?.stdout, none.stored], ['one\n', false])
  const tried = await run('tries', 'echo two | tee /mnt/two', { preview: true })
  assert.deepEqual([tried.result?.stdout, tried.stored, tried.wrote], ['two\n', false, undefined])
  assert.equal(await app.operations.get('tries') ?? null, null)
  assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/two' } }), null)
})

test('a command of another topic goes in the same write as a run, and the run falls with it', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const note = (args: object) => [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path: '/note', text: 'ran', ...args } } }]
  const run = (operationId: string, cmd: string, args = {}) => runOnOs(app, { name: 'dev', cmd, operationId, also: note(args) })
  const exists = async (path: string) => await app.query('vfs', { query: 'stat', arguments: { path } }) !== null
  // The run only reads. The write is stored for the other command
  const both = await run('both', 'echo one')
  assert.deepEqual([both.result?.stdout, both.stored, await exists('/note')], ['one\n', true, true])
  const refused = await run('stale', 'echo two > /mnt/two', { expectedVersion: 7, onConflict: 'reject' })
  assert.deepEqual([refused.result, refused.stored, await exists('/two')], [null, true, false])
  assert.match(refused.code ?? '', /^vfs:/u)
})

test('native command receipts use the binding scope while retries keep the local ID', async () => {
  let reply = 'bound.run1'
  const app = {
    sync() {}, async caughtUp() {},
    scopeOperationId: (id: string) => 'bound.' + id,
    readView: async () => ({ topics: ['os/dev'], query: async () => null, release() {} }),
    async submit({ operationId }: { operationId?: string }) {
      assert.equal(operationId, 'run1')
      return { operationId: 'bound.run1', materialized: async () => ({ outcome: 'accepted' }) }
    },
    async query(_topic: string, input: { operationId?: string }) {
      assert.equal(input.operationId, 'bound.run1')
      return { operationId: reply, result: { stdout: 'ok' } }
    },
  } as unknown as OsApp
  const run = () => runOnOs(app, { name: 'dev', cmd: 'echo ok', operationId: 'run1' })
  const first = await run()
  assert.ok(first.result)
  assert.equal(first.operationId, 'run1')
  assert.equal(first.result.stdout, 'ok')
  reply = 'other.run1'
  await assert.rejects(run(), { code: 'OS_RECEIPT_MISMATCH', operationId: 'run1', phase: 'output' },
    'never attribute another binding’s output to a local command')
})

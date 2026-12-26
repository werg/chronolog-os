// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { seedStandardModules } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { RESULTS_KEPT } from '../packages/wasm-os/src/accounts.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

async function snapshot(app: import('../packages/wasm-os/src/shapes.ts').Session) {
  const os = await app.query<import('../packages/wasm-os/src/shapes.ts').OsSummary>('os/dev', null)
  const root = await app.query<string | null>('vfs', { query: 'treeRoot', arguments: {} })
  const file = await app.query<import('../packages/wasm-os/src/shapes.ts').VfsRange>('vfs', { query: 'readRange', arguments: { path: '/status', encoding: 'utf8' } })
  const db = await app.query<{ rows: unknown[][] }>('db', { query: 'sql', arguments: { sql: 'SELECT id FROM jobs ORDER BY id', params: [] } })
  return { os, root, file, rows: db.rows }
}

test('a late SQL constraint rolls back an entire shell fact, including staged writes and command results', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs', 'db'] }] })
  async function open(identity: ReturnType<typeof createLogIdentity>) {
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(),
      syncIntervalMs: 0, derive: { policy: { mode: 'execute' } } })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open(creator)
  const imports = await seedStandardModules(app.cas)
  for (const [topic, name] of [['vfs', 'chronolog/vfs'], ['db', 'chronolog/sql']] as const) {
    assert.equal((await app.session.bindTopic({ domain: 'os', topic, module: present(imports[name]), imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  }
  await app.sync()
  await createOs(app, { name: 'dev' })

  // Always submit a signed fact. A local simulation would stop at the first rejection.
  async function run(operationId: string, cmd: string, attest: boolean | 'deferred' = true) {
    const { operation } = await runOnOs(app, { name: 'dev', writes: ['db'], operationId, cmd,
      ephemeral: 'never', wait: false, attest })
    await app.sync()
    return present(present(operation).materialized)()
  }
  const setup = await run('setup', [
    'echo pending > /mnt/status',
    'chronolog sql "CREATE TABLE jobs (id INTEGER PRIMARY KEY)"',
    'chronolog sql "INSERT INTO jobs VALUES (1)"',
  ].join(' && '))
  assert.equal(setup.outcome, 'accepted')
  const before = await snapshot(app)
  assert.ok(before.root)
  assert.equal(before.file.text, 'pending\n')
  assert.deepEqual(before.rows, [[1]])

  // The drive applies first, then SQL inserts 2 before hitting the duplicate.
  const command = (lastId: number) => [
    'echo done > /mnt/status',
    'chronolog sql "INSERT INTO jobs VALUES (2)"',
    'chronolog sql "INSERT INTO jobs VALUES (' + lastId + ')"',
  ].join(' && ')
  for (const attest of ([true, 'deferred'] as (boolean | 'deferred')[])) {
    const failure = await run('conflict-' + attest, command(1), attest)
    assert.ok(failure.rejectionCode)
    assert.equal(failure.outcome, 'rejected')
    assert.match(failure.rejectionCode, /^sql:constraint_unique/)
    assert.deepEqual(await snapshot(app), before)
  }
  const rejected = await runOnOs(app, { name: 'dev', writes: ['db'], operationId: 'reported-conflict', cmd: command(1),
    ephemeral: 'never', attest: 'deferred' })
  assert.ok(rejected.code)
  assert.match(rejected.code, /^sql:constraint_unique/)
  assert.equal(rejected.result, null)
  assert.deepEqual(await snapshot(app), before)
  const replay = await open(createLogIdentity())
  assert.deepEqual(await snapshot(replay), before)

  const corrected = await run('corrected', command(3))
  assert.equal(corrected.outcome, 'accepted')
  const after = await snapshot(app)
  assert.equal(after.os.results.length, Math.min(before.os.results.length + 1, RESULTS_KEPT))
  assert.equal(after.os.results.at(-1)?.operationId, 'corrected')
  assert.equal(after.os.results.at(-1)?.result.exitCode, 0)
  assert.notEqual(after.root, before.root)
  assert.equal(after.file.text, 'done\n')
  assert.deepEqual(after.rows, [[1], [2], [3]])
  // Nothing of what the command sent stays in its state, and nobody can sign that a topic take something again
  assert.ok(!JSON.stringify(await app.query('os/dev', null)).includes('"statements"'), 'the state holds none of the commands it sent')
  for (const { topic, command, args } of [{ topic: 'vfs', command: 'writeFile', args: { path: '/again.txt', text: 'x' } }, { topic: 'db', command: 'exec', args: { statements: ['DELETE FROM t'] } }]) {
    const stale = await app.submit({ operationId: 'reapply-' + topic, updates: [
      { topic, command: 'applyFrom', input: { command: 'applyFrom', arguments: { commands: [{ command, arguments: args }] } } },
    ] })
    await app.sync()
    const result = await stale.materialized()
    assert.equal(result.outcome, 'rejected')
    assert.equal(result.rejectionCode, 'APPLY_ONLY_BY_FOLD:' + topic)
    assert.deepEqual(await snapshot(app), after)
  }
  await replay.caughtUp()
  assert.deepEqual(await snapshot(replay), after)
})

// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, installOsPackage, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.mjs'

test('SQLite writes ordinary VFS databases, with copy-on-success updates and read-only queries', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'builder',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })
  const wasmBytes = readFileSync(new URL('../packages/wasm-os-tools/artifacts/sqlite3.wasm', import.meta.url))
  await installOsPackage(app, { name: 'dev', pkgName: 'sqlite3', wasmBytes })
  const run = async (cmd, /** @type {string | null} */ stdin = null, code = 0) => {
    const op = await runOnOs(app, { name: 'dev', cwd: '/mnt', cmd, stdin })
    assert.equal(op.result?.exitCode, code, [cmd, op.code, op.result?.stderr].join(' '))
    return { ...op.result, ephemeral: op.ephemeral }
  }

  assert.equal((await run('sqlite3 :memory: "SELECT 6*7"')).stdout, '42\n')
  await run('mkdir data && cd data && sqlite3 tasks.db', `
    CREATE TABLE task(id INTEGER PRIMARY KEY, title TEXT UNIQUE);
    INSERT INTO task(title) VALUES ('alpha'), ('b,eta');
  `)
  const before = (await run('sha256sum data/tasks.db')).stdout
  const records = await run('sqlite3 -json -readonly data/tasks.db "SELECT id,title FROM task ORDER BY id"')
  assert.equal(records.ephemeral, true)
  assert.deepEqual(JSON.parse(records.stdout), [{ id: 1, title: 'alpha' }, { id: 2, title: 'b,eta' }])
  assert.equal((await run('sqlite3 -csv -header data/tasks.db "SELECT * FROM task ORDER BY id"')).stdout,
    'id,title\r\n1,alpha\r\n2,"b,eta"\r\n')
  assert.equal((await run('sqlite3 -json data/tasks.db', "SELECT 'a'||char(10)||'b' AS x, NULL AS y, x'abcdef' AS z")).stdout,
    '[{"x":"a\\u000ab","y":null,"z":"abcdef"}]\n')
  assert.equal((await run('sqlite3 data/tasks.db .tables')).stdout, 'task\n')
  await run('sqlite3 -readonly data/tasks.db "DELETE FROM task"', null, 1)
  await run('sqlite3 data/tasks.db', "DELETE FROM task; INSERT INTO task(title) VALUES ('dup'),('dup')", 1)
  await run('sqlite3 data/tasks.db', 'BEGIN; DELETE FROM task;', 1)
  assert.equal((await run('sha256sum data/tasks.db')).stdout, before)
  await run('sqlite3 data/tasks.db', `
    BEGIN;
    CREATE VIRTUAL TABLE terms USING fts5(title);
    INSERT INTO terms SELECT title FROM task;
    UPDATE task SET title = 'gamma' WHERE id = 1;
    COMMIT;
  `)
  assert.equal((await run('sqlite3 data/tasks.db', "SELECT title FROM terms WHERE terms MATCH 'alpha'")).stdout, 'alpha\n')
  assert.equal((await run('sqlite3 data/tasks.db "SELECT title FROM task WHERE id=1"')).stdout, 'gamma\n')
  assert.equal((await run('sqlite3 data/tasks.db "PRAGMA integrity_check"')).stdout, 'ok\n')
  await run('echo invalid > data/bad.db && sqlite3 data/bad.db "SELECT 1"', null, 1)
  assert.equal((await run('cat data/bad.db')).stdout, 'invalid\n')

  await run('touch data/tasks.db-journal && sqlite3 data/tasks.db "SELECT 1"', null, 1)
  assert.equal((await run('sqlite3 :memory: "SELECT json_extract(json_array(12), \'$[0]\')"')).stdout, '12\n')

  // Recent Node versions expose their native SQLite serializer, permitting
  // a round trip independent of the guest runtime and local filesystem.
  const { DatabaseSync } = await import('node:sqlite')
  if ('serialize' in DatabaseSync.prototype && 'deserialize' in DatabaseSync.prototype) { // missing on older Node
    const native = new DatabaseSync(':memory:')
    t.after(() => native.close())
    native.exec('CREATE TABLE values_from_host (x); INSERT INTO values_from_host VALUES (6)')
    await run('base64 -d > data/host.db', Buffer.from(native.serialize()).toString('base64'))
    await run('sqlite3 data/host.db "UPDATE values_from_host SET x = x * 7"')
    const image = await run('base64 data/host.db')
    native.deserialize(Buffer.from(image.stdout.trim(), 'base64'))
    assert.equal(present(native.prepare('SELECT x FROM values_from_host').get()).x, 42)
  }
})

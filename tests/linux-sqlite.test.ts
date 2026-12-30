// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, installOsPackage, preinstalledPackages, runOnOs } from '../packages/wasm-os/src/os.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

test('SQLite writes ordinary VFS databases, with atomic transactions and read-only queries', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'builder',
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })
  const { sqlite3 } = await preinstalledPackages(app.cas)
  await installOsPackage(app, { name: 'dev', pkgName: 'sqlite3', ref: present(sqlite3) })
  const run = async (cmd: string, stdin: string | null = null, code = 0) => {
    const op = await runOnOs(app, { name: 'dev', cwd: '/mnt', cmd, stdin })
    assert.equal(op.result?.exitCode, code, [cmd, op.code, op.result?.stderr].join(' '))
    return { ...op.result, stored: op.stored }
  }

  assert.equal((await run('sqlite3 :memory: "SELECT 6*7"')).stdout, '42\n')
  await run('mkdir data && cd data && sqlite3 tasks.db', `
    CREATE TABLE task(id INTEGER PRIMARY KEY, title TEXT UNIQUE);
    INSERT INTO task(title) VALUES ('alpha'), ('b,eta');
  `)
  const before = (await run('sha256sum data/tasks.db')).stdout
  const records = await run('sqlite3 -json -readonly data/tasks.db "SELECT id,title FROM task ORDER BY id"')
  assert.equal(records.stored, false)
  assert.deepEqual(JSON.parse(records.stdout), [{ id: 1, title: 'alpha' }, { id: 2, title: 'b,eta' }])
  assert.equal((await run('sqlite3 -csv -header data/tasks.db "SELECT * FROM task ORDER BY id"')).stdout,
    'id,title\r\n1,alpha\r\n2,"b,eta"\r\n')
  assert.equal((await run('sqlite3 -json data/tasks.db', "SELECT 'a'||char(10)||'b' AS x, NULL AS y, x'abcdef' AS z")).stdout,
    '[{"x":"a\\nb","y":null,"z":"\\u00ab\\u00cd\\u00ef"}]\n')
  assert.equal((await run('sqlite3 data/tasks.db .tables')).stdout, 'task\n')
  await run('sqlite3 -readonly data/tasks.db "DELETE FROM task"', null, 1)
  await run('sqlite3 -bail data/tasks.db', "BEGIN; DELETE FROM task; INSERT INTO task(title) VALUES ('dup'),('dup'); COMMIT;", 1)
  // An uncommitted transaction rolls back at EOF without modifying the database.
  await run('sqlite3 data/tasks.db', 'BEGIN; DELETE FROM task;', 0)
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

  // Stock SQLite recovers cleanly from a stale empty rollback journal.
  assert.equal((await run('touch data/tasks.db-journal && sqlite3 data/tasks.db "SELECT 1"')).stdout, '1\n')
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

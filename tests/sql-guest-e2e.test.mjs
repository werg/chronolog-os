//! SQL from inside real Alpine Linux: the `chronolog sql` command and the `chronolog` Python module
//! over `/mnt/chronolog/db/*`, against the log's `db` topic the host reads too.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { sqlExec, sqlQuery } from '../packages/os-runtime/src/db.mjs'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))

test('SQL inside Linux: chronolog sql, the Python module, transactions and guards, shared with the host', { skip: !HAS_ALPINE }, async () => {
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'sql-guest-e2e', app })
  const sh = async (cmd, { stdin = null } = {}) => vm.exec({ cmd, stdin })
  try {
    await vm.start()

    // Schema and writes from the shell, with ? parameters.
    let r = await sh(`chronolog sql 'CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)'`)
    assert.equal(r.exitCode, 0, r.stderr)
    r = await sh(`chronolog sql 'INSERT INTO tasks (id, title) VALUES (?, ?)' t1 'boot linux' && chronolog sql 'INSERT INTO tasks VALUES (?, ?, ?)' t2 'query sqlite' 1`)
    assert.equal(r.exitCode, 0, r.stderr)

    // Reads print a table, or JSON for scripts.
    r = await sh(`chronolog sql 'SELECT id, title, done FROM tasks ORDER BY id'`)
    assert.equal(r.exitCode, 0, r.stderr)
    assert.deepEqual(r.stdout.trimEnd().split('\n').map(l => l.trimEnd()), [
      'id  title         done',
      '--  ------------  ----',
      't1  boot linux       0',
      't2  query sqlite     1',
    ])
    r = await sh(`chronolog sql --json 'SELECT id FROM tasks WHERE done = ?' 0 | jq -r '.[].id'`)
    assert.equal(r.stdout.trim(), 't1')

    // A script on stdin commits as one transaction.
    r = await sh('chronolog sql', { stdin: "INSERT INTO tasks (id, title) VALUES ('t3', 'from a script');\nUPDATE tasks SET done = 1 WHERE id = 't1';\n" })
    assert.equal(r.exitCode, 0, r.stderr)

    // Errors exit 1 with SQLite's message and its code; nothing is written.
    r = await sh(`chronolog sql 'INSERT INTO tasks (id, title) VALUES (?, ?)' t1 dup`)
    assert.equal(r.exitCode, 1)
    assert.equal(r.stderr.trim(), 'Error: UNIQUE constraint failed: tasks.id [sql:constraint_unique]')
    r = await sh(`chronolog sql .tables`)
    assert.equal(r.stdout.trim(), 'tasks')

    // The Python module: rows as dicts, atomic transactions with guards.
    const py = `
import chronolog
assert chronolog.sql_value("SELECT COUNT(*) FROM tasks") == 3
assert chronolog.sql_one("SELECT title FROM tasks WHERE id = ?", "t3") == {"title": "from a script"}
with chronolog.transaction() as tx:
    tx.require("SELECT done = 0 FROM tasks WHERE id = ?", "t3", code="already_done")
    tx.execute("UPDATE tasks SET done = 1 WHERE id = ?", "t3")
    tx.execute("INSERT INTO tasks (id, title) VALUES (?, ?)", "t4", "after t3")
try:
    with chronolog.transaction() as tx:
        tx.require("SELECT done = 0 FROM tasks WHERE id = ?", "t3", code="already_done")
        tx.execute("DELETE FROM tasks")
    raise SystemExit("guard did not hold")
except chronolog.ChronologError as e:
    assert e.code == "already_done", e.code
print("open:", [t["id"] for t in chronolog.sql("SELECT id FROM tasks WHERE done = 0 ORDER BY id")])
`
    r = await sh('python3 -', { stdin: py })
    assert.equal(r.exitCode, 0, r.stderr)
    assert.equal(r.stdout.trim(), "open: ['t4']")

    // The host reads what Linux wrote, and Linux reads what the host writes.
    assert.deepEqual((await sqlQuery(app, { sql: 'SELECT id FROM tasks WHERE done = 1 ORDER BY id' })).rows, [['t1'], ['t2'], ['t3']])
    await sqlExec(app, { sql: 'INSERT INTO tasks (id, title) VALUES (?, ?)', params: ['h1', 'from the host'] })
    r = await sh(`chronolog sql --csv 'SELECT title FROM tasks WHERE id = ?' h1`)
    assert.equal(r.stdout, 'title\nfrom the host\n')

    // The interactive shell: dot commands, a statement over two lines, a write, an error, quit.
    const pty = await vm.openPty({ argv: ['chronolog', 'sql'] })
    let screen = ''
    pty.on('data', d => { screen += d.toString('utf8') })
    const exited = new Promise(resolve => pty.on('exit', resolve))
    const until = async re => {
      const deadline = Date.now() + 20_000
      while (!re.test(screen) && Date.now() < deadline) await new Promise(r => setTimeout(r, 40))
      assert.match(screen, re)
    }
    await until(/sql> $/u)
    pty.write('.tables\r')
    await until(/tasks\r?\n.*sql> $/su)
    pty.write("SELECT id, title\r")
    await until(/\.\.\.> $/u)
    pty.write("FROM tasks WHERE id = 'h1';\r")
    await until(/h1  from the host[\s\S]*\(1 row\)[\s\S]*sql> $/u)
    pty.write("INSERT INTO tasks (id, title) VALUES ('p1', 'typed');\r")
    await until(/ok {2}op [0-9a-f]{16}[\s\S]*sql> $/u)
    pty.write('SELECT nope FROM tasks;\r')
    await until(/Error: no such column: nope \[sql:error\][\s\S]*sql> $/u)
    pty.write('.quit\r')
    assert.equal(await exited, 0)
    assert.equal(await (await import('../packages/os-runtime/src/db.mjs')).sqlQuery(app, { sql: "SELECT title FROM tasks WHERE id = 'p1'" }).then(r => r.rows[0][0]), 'typed')

    // The rest of the CLI still works through the same module.
    r = await sh('chronolog intent | jq -r .logId')
    assert.equal(r.stdout.trim(), app.logId)
    r = await sh(`chronolog query vfs '{"query":"stat","arguments":{"path":"/"}}' >/dev/null && chronolog query nope; echo "exit=$?"`)
    assert.match(r.stderr, /UNKNOWN_TOPIC/u)
    assert.match(r.stdout, /exit=1/u)
  } finally {
    await vm.close?.()
    await app.close()
  }
})

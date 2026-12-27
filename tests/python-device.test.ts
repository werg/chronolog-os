// SPDX-License-Identifier: MIT
// Python's `chronolog` module reaches SQL, log queries and HTTP through /dev/chronolog: one JSON
// request per opened device, the whole answer, {"value": ...} or {"error": code}, back. This runs the
// image's CPython as `python3`, `python` and `py` on an OS, and NEEDS THE /dev/chronolog DEVICE (DX14's Chronolog pin): before it,
// opening the device fails and it fails.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { PREINSTALLED_DIR, SHELL_WASM_PATH, createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { present } from './present.ts'
import { quickSettlement } from './helpers.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

const needs = (!existsSync(SHELL_WASM_PATH) && 'run npm run build:wasm-os first') ||
  (!existsSync(`${PREINSTALLED_DIR}/python.json`) && 'build the Python image: node scripts/build-python-image.ts')

test('python3, python and py are the image CPython, whose chronolog module writes and reads SQL that a trusting replica sees (needs /dev/chronolog)', {
  skip: needs, timeout: 300_000,
}, async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'db', 'os/dev'] }] })
  const open = (derive: NonNullable<Parameters<typeof LogApplicationSession.open>[0]['derive']>) => LogApplicationSession.open({ genesis, identity: alice, host, store: new MemoryBytesStore(), syncIntervalMs: 0, derive })
  const app = await open({ policy: { mode: 'execute' }, attest: 'all' })
  try {
    await app.sync()
    const std = await seedStandardModules(app.cas as unknown as Parameters<typeof seedStandardModules>[0]) // each vendored package declares its own copy of the class
    for (const [topic, name] of [['vfs', 'chronolog/vfs'], ['db', 'chronolog/sql']] as const) {
      assert.equal((await app.session.bindTopic({ domain: 'os', topic, module: present(std[name]), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
    }
    await app.sync()
    await createOs(app, { name: 'dev' })
    const run = async (cmd: string, extra: Partial<Parameters<typeof runOnOs>[1]> = {}) => {
      const { result } = await runOnOs(app, { name: 'dev', cmd, ...extra })
      assert.equal(result?.exitCode, 0, result?.stderr)
      return result.stdout.trim()
    }
    for (const name of ['python3', 'python', 'py']) {
      assert.equal(await run(`${name} -c 'import sys; print(sys.implementation.name, sys.version_info[:2])'`), 'cpython (3, 13)', name)
    }
    await run(`python3 -c 'import chronolog
chronolog.execute("CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT)")
for row in [(1, "ship"), (2, "retire rustpython")]:
    chronolog.execute("INSERT INTO tasks VALUES (?, ?)", row)'`, { writes: ['db'] })
    assert.equal(await run(`py -c 'import chronolog; print(chronolog.sql("SELECT title FROM tasks WHERE id = ?", [2])["rows"][0][0])'`), 'retire rustpython')
    assert.equal(await run(`python -c 'import chronolog; print(chronolog.query("db", {"query": "sql", "arguments": {"sql": "SELECT COUNT(*) FROM tasks", "params": []}})["rows"][0][0])'`), '2')
    assert.match(await run(`python3 -c 'import chronolog
try:
    chronolog.sql("SELECT 1", topic="nope")
except chronolog.ChronologError as e:
    print("refused", e.args[0])'`), /^refused \S+$/u, 'a refused call raises ChronologError with its code')

    // The write is the command's fact: a trusting replica reads the same rows without running Python.
    const truster = await open({ policy: { mode: 'trust', trustedSigners: new Set([alice.id]), threshold: 1 } })
    try {
      await truster.caughtUp()
      const rows = await truster.query('db', { query: 'sql', arguments: { sql: 'SELECT id, title FROM tasks ORDER BY id', params: [] } })
      assert.deepEqual(rows.rows, [[1, 'ship'], [2, 'retire rustpython']])
    } finally {
      await truster.close()
    }
  } finally {
    await app.close()
  }
})

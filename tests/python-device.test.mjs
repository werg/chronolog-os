// SPDX-License-Identifier: MIT
// Python's `chronolog` module reaches SQL, log queries and HTTP through /dev/chronolog: one JSON
// request per opened device, the whole answer, {"value": ...} or {"error": code}, back. The first test checks the client
// against a stand-in device on the host's Python. The others run the image's CPython as `python3`,
// `python` and `py` on an OS, and NEED THE /dev/chronolog DEVICE (DX14's Chronolog pin): before it,
// opening the device fails and they fail.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { PYTHON_DRIVERS } from '../packages/wasm-os/src/cpython.mjs'
import { PREINSTALLED_DIR, SHELL_WASM_PATH, createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { quickSettlement } from './helpers.mjs'

// A stand-in device: each open gets the next queued answer, read in the chunks listed (AGAIN is a
// read before an http receipt); requests are recorded per open.
const HOST_CLIENT = String.raw`
import json, os, sys, types
module = types.ModuleType('chronolog')
exec(sys.stdin.read(), module.__dict__)
answers = [[b'{"value":{"columns":["n"],', b'"rows":[[2]]}}\n'], [b'{"value":null}\n'], [b'{"error":"db:invalid_topic"}\n'],
           [b'{"value":{"error":"x","more":1}}\n'],
           ['AGAIN', 'AGAIN', b'{"value":{"status":200,"headers":{"content-type":"text/plain"},"sha256":"s","length":6}}\nhel', b'lo\n'],
           [b'{"error":"http:denied"}\n'], [b'{"value":{"status":200,"headers":{},"sha256":"s","length":9}}\nshort']]
opened, files, waits = [], {}, []
def fake_open(path, flags):
    assert path == '/dev/chronolog' and flags & os.O_RDWR, (path, flags)
    fd = 100 + len(opened)
    opened.append(bytearray())
    files[fd] = [opened[-1], answers.pop(0)]
    return fd
def fake_write(fd, data):
    files[fd][0].extend(bytes(data[:7]))
    return min(len(data), 7)
def fake_read(fd, n):
    chunks = files[fd][1]
    if not chunks:
        return b''
    chunk = chunks.pop(0)
    if chunk == 'AGAIN':
        waits.append(fd)
        raise BlockingIOError(11, 'Resource temporarily unavailable')
    return chunk
module.os = types.SimpleNamespace(open=fake_open, write=fake_write, read=fake_read, close=lambda fd: files.pop(fd), O_RDWR=os.O_RDWR)
out = {'sql': module.sql('SELECT COUNT(*) AS n FROM tasks WHERE id > ?', [0])}
out['execute'] = module.execute('INSERT INTO tasks VALUES (?, ?)', (3, 'c'))
try:
    module.query('nope', {'query': 'x'})
except module.ChronologError as e:
    out['error'] = e.args[0]
out['notError'] = module.call('log_query', 'db')
try:
    r = module.http('https://pypi.org/simple/tinyhello/')
    out['http'] = [r.status, r.headers, r.content.decode()]
except Exception as e:
    out['http'] = repr(e)
out['waits'] = len(waits)
for url in ['https://pypi.org/denied', 'https://pypi.org/short']:
    try:
        module.http(url)
    except module.ChronologError as e:
        out.setdefault('httpErrors', []).append(e.args[0])
out['requests'] = [bytes(r).decode() for r in opened]
out['open'] = len(files)
print(json.dumps(out))
`

test('the chronolog module opens the device once per call, writes one request and reads the whole answer', () => {
  const child = spawnSync('python3', ['-I', '-c', HOST_CLIENT], { input: PYTHON_DRIVERS['python3.13/chronolog.py'], encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  const out = JSON.parse(child.stdout)
  assert.deepEqual(out.sql, { columns: ['n'], rows: [[2]] })
  assert.equal(out.execute, true)
  assert.equal(out.error, 'db:invalid_topic', 'an answer {"error": code} raises ChronologError(code)')
  assert.deepEqual(out.notError, { error: 'x', more: 1 }, 'a value is returned as it is, whatever its keys')
  assert.equal(out.waits, 2, 'a read before the receipt (AGAIN) is read again')
  assert.deepEqual(out.http, [200, { 'content-type': 'text/plain' }, 'hello\n'], 'an http answer is its JSON line, then exactly length bytes')
  assert.deepEqual(out.httpErrors, ['http:denied', 'http:truncated'], 'a refused request and a short body raise ChronologError')
  assert.deepEqual(out.requests.map(String), [
    { call: 'sql_query', topic: 'db', request: { sql: 'SELECT COUNT(*) AS n FROM tasks WHERE id > ?', params: [0] } },
    { call: 'sql_exec', topic: 'db', request: { statements: [{ sql: 'INSERT INTO tasks VALUES (?, ?)', params: [3, 'c'] }] } },
    { call: 'log_query', topic: 'nope', request: { query: 'x' } },
    { call: 'log_query', topic: 'db', request: null },
    { call: 'http', request: { method: 'GET', url: 'https://pypi.org/simple/tinyhello/' } },
    { call: 'http', request: { method: 'GET', url: 'https://pypi.org/denied' } },
    { call: 'http', request: { method: 'GET', url: 'https://pypi.org/short' } },
  ].map(request => JSON.stringify(request) + '\n'), 'each call is one whole request and a newline on its own open device, written across short writes')
  assert.equal(out.open, 0, 'every device it opened is closed')
})

const needs = (!existsSync(SHELL_WASM_PATH) && 'run npm run build:wasm-os first') ||
  (!existsSync(`${PREINSTALLED_DIR}/python.json`) && 'build the Python image: node scripts/build-python-image.mjs')

test('python3, python and py are the image CPython, whose chronolog module writes and reads SQL that a trusting replica sees (needs /dev/chronolog)', {
  skip: needs, timeout: 300_000,
}, async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'db', 'os/dev'] }] })
  const open = (derive) => LogApplicationSession.open({ genesis, identity: alice, host, store: new MemoryBytesStore(), syncIntervalMs: 0, derive })
  const app = await open({ policy: { mode: 'execute' }, attest: true })
  try {
    await app.sync()
    const std = await seedStandardModules(/** @type {any} */ (app.cas)) // each vendored package declares its own copy of the class
    for (const [topic, name] of [['vfs', 'chronolog/vfs'], ['db', 'chronolog/sql']]) {
      assert.equal((await app.session.bindTopic({ domain: 'os', topic, module: std[name], imports: std })).ok, true)
    }
    await app.sync()
    await createOs(app, { name: 'dev' })
    const run = async (cmd, extra = {}) => {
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
    const truster = await open({ policy: { mode: 'trust', trustedSigners: new Set([alice.publicKeyHex]), threshold: 1 } })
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

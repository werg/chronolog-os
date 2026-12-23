// A shared machine command's way to the log (`LogPort`): reads are recorded with what they answered,
// writes are staged for the topics the command declared, and nothing else is reachable.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { canonical, isControlPath, LogPort, logReadsHold } from '../packages/vm/src/machine-host/log-port.mjs'

const digest = s => createHash('sha256').update(s).digest('hex')
const ask = (port, path, req) => {
  const raw = Buffer.from(port.answer(path, Buffer.from(JSON.stringify(req)))).toString()
  return raw.startsWith('{') ? JSON.parse(raw) : raw
}

/** A log of two topics: `kv` answers a key, `db` answers SQL from a fixed table. */
function logOf(kv, rows) {
  return (topic, input) => {
    if (topic === 'kv') return kv[input?.key] ?? null
    if (topic === 'db') {
      if (/insert/iu.test(input.arguments.sql)) throw new Error('sql:error: SQLITE_READONLY(8): attempt to write a readonly database; SQLITE_CONSTRAINT(23)')
      return { columns: ['v'], rows }
    }
    throw new Error(`UNKNOWN_TOPIC:${topic}`)
  }
}

test('log port: reads answer from the log and are recorded with what they answered', () => {
  const log = logOf({ a: 1 }, [[1], [2]])
  const port = new LogPort({ query: log, digest })
  assert.deepEqual(ask(port, '/chronolog/log/query', { topic: 'kv', query: { key: 'a' } }), { ok: true, value: 1 })
  assert.deepEqual(ask(port, '/chronolog/db/query', { sql: 'SELECT v FROM t' }), { ok: true, columns: ['v'], rows: [[1], [2]] })
  assert.equal(ask(port, '/chronolog/db/sql', { sql: 'SELECT v FROM t', format: 'csv' }), 'ok rows=2\nv\n1\n2\n')
  assert.equal(ask(port, '/chronolog/log/query', { topic: 'nope' }).code, 'UNKNOWN_TOPIC')
  assert.equal(port.reads.length, 3, 'one record per distinct question')
  assert.equal(logReadsHold(log, port.reads, digest), true)
  assert.equal(logReadsHold(logOf({ a: 1, b: 9 }, [[1], [2]]), port.reads, digest), true, 'what it never asked does not matter')
  assert.equal(logReadsHold(logOf({ a: 2 }, [[1], [2]]), port.reads, digest), false)
  assert.equal(logReadsHold(logOf({ a: 1 }, [[1]]), port.reads, digest), false)
  assert.equal(logReadsHold(log, undefined, digest), true)
  assert.equal(canonical({ b: 1, a: [{ d: 2, c: null }] }), '{"a":[{"c":null,"d":2}],"b":1}')
})

test('log port: writes stage for declared topics only, and a topic it wrote is not read again', () => {
  const port = new LogPort({ query: logOf({}, []), writes: ['db'], digest })
  assert.equal(ask(port, '/chronolog/db/sql', { sql: 'INSERT INTO t VALUES (?)', params: [7], format: 'table' }), 'ok op=staged dbRoot=\n')
  assert.deepEqual(ask(port, '/chronolog/db/exec', { statements: ['DELETE FROM t'] }), { ok: true, kind: 'write', opId: null, staged: true })
  assert.deepEqual(port.staged, { db: [
    { command: 'exec', arguments: { statements: [{ sql: 'INSERT INTO t VALUES (?)', params: [7] }] } },
    { command: 'exec', arguments: { statements: [{ sql: 'DELETE FROM t', params: [] }] } },
  ] })
  assert.equal(ask(port, '/chronolog/db/query', { sql: 'SELECT 1' }).code, 'vm:read_after_write')
  assert.equal(ask(port, '/chronolog/db/exec', { db: 'other', sql: 'DELETE FROM t' }).code, 'vm:undeclared_write')
  assert.equal(ask(port, '/chronolog/db/exec', { sql: 'DELETE FROM t', dryRun: true }).code, 'sql:dry_run_unavailable')
  // A run has no other way out: no signing, effects, live messages or other machines
  for (const path of ['/chronolog/secrets/sign', '/chronolog/ipc/send', '/chronolog/vm/request', '/chronolog/effects/submit']) assert.equal(isControlPath(path), false, path)
  assert.equal(isControlPath('/chronolog/users'), false)
  assert.equal(ask(new LogPort({ digest }), '/chronolog/log/query', { topic: 'kv' }).code, 'QUERY_FAILED', 'a run with no log answers nothing')
})

test('log port: a content node comes with what it links, and one that is not there is refused', () => {
  const nodes = new Map()
  const cas = { get: hash => nodes.get(hash) ?? null, put: (bytes, links = []) => { const hash = digest(Buffer.from(bytes)); nodes.set(hash, { bytes, links }); return hash } }
  const port = new LogPort({ digest, cas }), file = 'f'.repeat(64)
  const { hash } = ask(port, '/chronolog/source/put-blob', { bytesB64: Buffer.from('list').toString('base64'), links: [file] })
  assert.deepEqual(ask(port, '/chronolog/source/blob', { hash }), { ok: true, bytesB64: Buffer.from('list').toString('base64'), links: [file] })
  assert.equal(ask(port, '/chronolog/source/blob', { hash: file }).code, 'source:blob_not_found')
})

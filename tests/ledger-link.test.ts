// SPDX-License-Identifier: MIT
// What ties an OS to a ledger, or any other domain (docs/VERIFIABLE_COMPUTING.md §2): rows shown to a
// command, requests for a person's signature, and results for a ledger's checkers. With rows, the program asks for what it
// needs, each device checks the rows before it runs, and they are part of the run's record. What the
// caller doesn't allow stays unread, and nothing of a run that asked applies.
import test from 'node:test'
import assert from 'node:assert/strict'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { answerRequest, openRequests } from '../packages/wasm-os/src/requests.ts'
import { bindOsServices, claimOsAccount, createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { checkRun, evaluateRuns, exportRun, recordsOf } from '../packages/wasm-os/src/run-record.ts'
import { promptly, quickSettlement } from './helpers.ts'
import { present } from './present.ts'

const ACCOUNTS = `export default {
  reduce(state, tx) { return { ok: true, state: { ...state, [tx.payload.who]: tx.payload.has } } },
  query(state) { return state },
}`
const balance = (who: string) => ({ domain: 'bank', path: ['topic', 'accounts', who] })
/** Copies what Ann and Bob have into a file. It asks for Bob's row only once it has seen Ann's. */
const REPORT = ['python3', '-c', `
import json, os, chronolog
open('/mnt/asked', 'w').close()
rows = {tuple(r['path']): r for part in json.loads(os.environ.get('CHRONOLOG_SHOWN', '[]')) if part['of'] == ['self', 'bank'] for r in part['rows']}
def shown(who):
    path = ('topic', 'accounts', who)
    if path not in rows:
        chronolog.topic_write('chronolog/shown', 'want', {'domain': 'bank', 'path': path})
        raise SystemExit(1)
    return rows[path]['value'] if rows[path]['found'] else None
os.remove('/mnt/asked')
json.dump([shown('ann'), shown('bob')], open('/mnt/report.json', 'w'))
`]

async function openRoom() {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() }), creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator, domains: [
    { domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs', 'requests'] },
    { domain: 'bank', finality: quickSettlement(host), topics: ['accounts'] },
  ] })
  const app = await LogApplicationSession.open({ genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive: { policy: { mode: 'execute' }, attest: 'all' } })
  const module = 'cas:sha256-' + await app.cas.put(new TextEncoder().encode(ACCOUNTS), [], 'public')
  assert.ok((await app.session.bindTopic({ domain: 'bank', topic: 'accounts', module, initialState: {} })).ok)
  await createOs(app, { name: 'dev' })
  await bindOsServices(app, { mail: null, sudo: null, requests: 'requests' })
  await claimOsAccount(app, { name: 'dev', accountName: 'ada' })
  // A row can be shown once enough signers signed a state that has it
  const set = await app.submit({ updates: [{ topic: 'accounts', command: 'set', input: { who: 'ann', has: 41 } }] })
  await promptly(set.finalized(), 'the write in the bank turns final')
  return app
}

let room: ReturnType<typeof openRoom>
// The host is in this process, so no connection keeps it alive while a write waits for its signers
const alive = setInterval(() => {}, 1000)
test.before(async () => { room = openRoom(); await room })
test.after(async () => { clearInterval(alive); await (await room).close() })

test('a program is shown the rows it asks for, where its caller allows them, and its record holds them', async () => {
  const app = await room

  const refused = await runOnOs(app, { name: 'dev', argv: REPORT })
  assert.equal(refused.result?.exitCode, 1, 'nothing is offered: the program is told no')
  assert.match(refused.result?.stderr ?? '', /ChronologError/u)
  await assert.rejects(runOnOs(app, { name: 'dev', argv: REPORT, shows: ['other'] }), { code: 'OS_ROWS_NOT_ALLOWED' })
  const stat = (path: string) => app.query('vfs', { query: 'stat', arguments: { path } })
  assert.equal(await stat('/report.json'), null)

  const done = await runOnOs(app, { name: 'dev', argv: REPORT, shows: ['bank'], operationId: 'report' })
  assert.equal(done.result?.exitCode, 0, done.code ?? done.result?.stderr)
  assert.deepEqual(done.wrote, ['/report.json'])
  const read = await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/report.json' })
  assert.equal(present(read.result).stdout, '[41, null]', 'what stands there, and that nothing does')

  const row = await app.query('os/dev', { query: 'result', operationId: 'report' }) as { factId: string, opId: string }
  const [recorded] = await recordsOf(app, { factId: row.factId, intentId: row.opId })
  const bundle = await exportRun(present(recorded), app.cas)
  assert.equal((await checkRun(bundle)).verdict, 'confirmed')
  assert.match(JSON.stringify(bundle.record.inputs), /CHRONOLOG_SHOWN/u)

  // A ledger's checker runs it again and gets the exit code and the output's hash, whatever the bundle says of it
  const id = Uint8Array.from(Buffer.from(bundle.runId, 'hex')), hash = bundle.outputRoot.slice('cas:sha256-'.length)
  const lying = { ...bundle, outputRoot: 'cas:sha256-' + '0'.repeat(64) }
  for (const said of [bundle, lying]) assert.equal(Buffer.from(present(await evaluateRuns(async () => said)(id))).toString('hex'), '00000000' + hash)
  assert.equal(await evaluateRuns(async () => null)(id), null, 'a checker without the run says nothing')
  await assert.rejects(evaluateRuns(async () => bundle)(new Uint8Array(32)), { code: 'RUN_BUNDLE_INVALID' })
})

test('a caller cannot make rows up: the variable is the log\'s, and rows that no signer signed are refused', async () => {
  const app = await room
  const forged = await runOnOs(app, { name: 'dev', cmd: 'printf "%s" "$CHRONOLOG_SHOWN" > /mnt/env.txt; cat /mnt/env.txt', env: { CHRONOLOG_SHOWN: '[]' } })
  assert.equal(forged.result?.stdout ?? '', '')
  const shown = present(await app.show('bank', [{ path: balance('ann').path, taker: null }], { self: true }))
  const [row] = shown.rows, root = new Uint8Array(present(row).root as Uint8Array)
  root[0] = (root[0] ?? 0) ^ 1
  const op = await app.submit({ updates: [{ topic: 'os/dev', command: 'run', input: { command: { argv: REPORT } } }], shown: { ...shown, rows: [{ ...present(row), root }] } })
  assert.equal((await op.materialized()).rejectionCode, 'shown:word')
})

test('a program asks for a payment, and only a person answers', async () => {
  const app = await room
  const asks = (body: string, command = 'request') => runOnOs(app, { name: 'dev', argv: ['python3', '-c', `import chronolog; chronolog.topic_write('requests', '${command}', ${body})`] })
  const pay = { to: 'ann', asset: 'eur', amount: '5' }
  assert.equal((await asks(JSON.stringify({ kind: 'ledger.pay', body: pay }))).result?.exitCode, 0)
  const [request, ...others] = await openRequests(app, { kind: 'ledger.pay' })
  assert.equal(others.length, 0)
  assert.deepEqual([request?.body, request?.requestedBy.user, request?.status], [pay, 'ada', 'open'])
  const { id } = present(request)

  // The program can't say that it was paid
  const answer = await asks(`{"id": "${id}", "status": "sent", "note": None}`, 'answer')
  assert.match(answer.code ?? '', /^requests:invalid_staged_write/u)

  // The id says until when it holds, as a ledger reads it, and an equal request has another
  const { once, timeMs, untilMs } = present(request)
  assert.match(once, /^[0-9a-f]{64}$/u)
  assert.equal(parseInt(once.slice(0, 8), 16) * 60_000, untilMs)
  assert.equal(Math.floor(timeMs / 60_000) * 60_000 + 14 * 86_400_000, untilMs)
  const sent = await answerRequest(app, { id, status: 'sent', note: { once } })
  assert.deepEqual([sent.status, sent.answer?.by.user, sent.answer?.note], ['sent', 'ada', { once }])
  assert.deepEqual(await openRequests(app), [])
  assert.equal((await asks(JSON.stringify({ kind: 'ledger.pay', body: pay }))).result?.exitCode, 0)
  const [equal] = await openRequests(app)
  assert.deepEqual(equal?.body, pay)
  assert.notEqual(equal?.once, once)
  await assert.rejects(answerRequest(app, { id, status: 'declined', operationId: 'again' }), { code: 'requests:answered' })
})

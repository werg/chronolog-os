// SPDX-License-Identifier: MIT
// Provenance: which command made a file. Each OS run keeps the id of its fact and the drive paths
// it wrote, and a drive entry names the fact that last changed it, so one `stat` and one result
// lookup name the command, its author and its time. A trusting replica that ran nothing resolves
// the same answer as the executing writer, and so does either after reopening. A run also keeps
// what it read (`result.reads`): each drive path it looked up, by content, null where nothing was.
import test from 'node:test'
import assert from 'node:assert/strict'
import { LogApplicationSession, LogService, admitPrincipal, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { claimOsAccount, createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { fileHistory, pathProvenance } from '../packages/wasm-os/src/provenance.ts'
import { quickSettlement, type DeriveOptions } from './helpers.ts'
import type { OsApp } from '../packages/wasm-os/src/shapes.ts'
import { present } from './present.ts'

async function openRoom(t: test.TestContext) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }] })
  const open = async (identity: ReturnType<typeof createLogIdentity>, derive: DeriveOptions = { policy: { mode: 'execute' }, attest: true }, store = new MemoryBytesStore()) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store, syncIntervalMs: 0, prefetch: false, derive })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const ada = await open(creator)
  await createOs(ada, { name: 'dev' })
  await claimOsAccount(ada, { name: 'dev', accountName: 'ada' })
  const bobId = createLogIdentity()
  await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: bobId.publicKeyHex, role: 'writer' })
  const bob = await open(bobId)
  await claimOsAccount(bob, { name: 'dev', accountName: 'bob' })
  await ada.sync()
  return { ada, bob, keys: { ada: creator.id, bob: bobId.id }, open,
    trusting: (identity: ReturnType<typeof createLogIdentity>, store: MemoryBytesStore) => open(identity, { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 } }, store) }
}

const asks = (app: OsApp) => (topic: string, input?: unknown) => app.query(topic, input)
const OS = { os: 'os/dev' }

test('a file written by a command resolves to that command, its author and time, on every replica', async t => {
  const { ada, bob, keys, trusting } = await openRoom(t)
  const first = await runOnOs(ada, { name: 'dev', cmd: 'mkdir -p /mnt/shared && echo hello > /mnt/shared/notes.txt', operationId: 'write-notes' })
  assert.equal(first.result?.exitCode, 0, first.code ?? first.result?.stderr)
  const row = await ada.query<import('../packages/wasm-os/src/shapes.ts').KeptRun>('os/dev', { query: 'result', operationId: 'write-notes' })
  assert.equal(row.operationId, 'write-notes', 'a run keeps the id it was submitted with')
  assert.match(row.opId, /^[0-9a-f]{64}$/u, 'and has one that no other command shares')
  assert.deepEqual(row.wrote, ['/shared', '/shared/notes.txt'])
  assert.deepEqual(await ada.query('os/dev', { query: 'result', opId: row.opId }), row, 'that id finds the same run')
  // The run also names the signed fact that carried it, as history and a moment link name it
  const runs = (await ada.history({ topics: ['os/dev'] })).commands
    .filter(c => c.parts.some(p => p.topic === 'os/dev' && (p.command ?? (p.input as { command?: string } | undefined)?.command) === 'run' && p.outcome === 'accepted'))
  assert.equal(row.factId, present(runs[0]).factId, 'a run names the fact that ran it')
  assert.notEqual(row.factId, row.opId, "the fact's id is not the write's id")

  const expected = {
    path: '/shared/notes.txt', kind: 'file', version: 1, size: 6, opId: row.opId,
    author: keys.ada, atMs: row.timeMs, createdBy: keys.ada,
    source: 'command', factId: row.factId, command: 'mkdir -p /mnt/shared && echo hello > /mnt/shared/notes.txt', cwd: null,
    user: 'ada', principal: row.principal, exitCode: 0, operationId: 'write-notes',
    reads: row.result.reads ?? null, readsOver: null,
    verification: row.result.verification ?? null,
  }
  assert.ok(expected.verification && expected.verification.format === 'chronolog-run-verification/v1', 'every OS run records deterministic verification digests')
  assert.deepEqual(await pathProvenance(asks(ada), '/mnt/shared/notes.txt', OS), expected)

  // Bob appends: the file's provenance moves to his run, and its history lists both, newest first.
  await bob.sync()
  const second = await runOnOs(bob, { name: 'dev', cmd: 'echo more >> notes.txt', cwd: '/mnt/shared', operationId: 'append-notes' })
  assert.equal(second.result?.exitCode, 0, second.code ?? second.result?.stderr)
  await ada.sync()
  const appended = await ada.query<import('../packages/wasm-os/src/shapes.ts').KeptRun>('os/dev', { query: 'result', operationId: 'append-notes' })
  const now = present(await pathProvenance(asks(ada), '/shared/notes.txt', OS))
  assert.deepEqual([now.version, now.author, now.createdBy, now.user, now.command, now.cwd, now.atMs, now.opId, now.factId],
    [2, keys.bob, keys.ada, 'bob', 'echo more >> notes.txt', '/mnt/shared', appended.timeMs, appended.opId, appended.factId])
  // What Bob's run read: the file as it was before his append, by content, never by version or time
  const bobRead = appended.result.reads
  assert.ok(bobRead && typeof bobRead === 'object', 'a run keeps its drive read set')
  assert.deepEqual(Object.keys(bobRead['/mnt/shared/notes.txt'] ?? {}).sort(), ['contentRef', 'kind', 'size'])
  assert.deepEqual([bobRead['/mnt/shared/notes.txt']?.kind, bobRead['/mnt/shared/notes.txt']?.size], ['file', 6])
  assert.equal(typeof bobRead['/mnt/shared/notes.txt']?.contentRef, 'string')
  assert.deepEqual(second.result.reads, bobRead, 'the OS bridge returns the same reads the topic kept')
  assert.deepEqual(present((await pathProvenance(asks(ada), '/shared/notes.txt', OS))).reads, bobRead, "a file's provenance names what its command read")
  assert.ok(Object.keys(bobRead).every(path => path === '/mnt' || path.startsWith('/mnt/')), 'reads are named by their path in the OS')
  const history = await fileHistory(asks(ada), '/mnt/shared/notes.txt', OS)
  assert.deepEqual(history.map(h => [present(h).user, present(h).command, present(h).operationId, present(h).factId]), [
    ['bob', 'echo more >> notes.txt', 'append-notes', appended.factId],
    ['ada', 'mkdir -p /mnt/shared && echo hello > /mnt/shared/notes.txt', 'write-notes', row.factId],
  ])

  // A command that fails before writing changes no file's provenance.
  const failed = await runOnOs(bob, { name: 'dev', cmd: 'cat /mnt/missing > /mnt/shared/other.txt && echo x > /mnt/shared/notes.txt' })
  assert.ok(failed.result)
  assert.ok(failed.result.reads)
  assert.notEqual(failed.result?.exitCode, 0)
  assert.ok(Object.hasOwn(failed.result.reads ?? {}, '/mnt/missing') && failed.result.reads['/mnt/missing'] === null,
    'a path the run looked for and did not find is in its reads as null')
  await ada.sync()
  assert.deepEqual(await pathProvenance(asks(ada), '/shared/notes.txt', OS), now, 'a failed command leaves the provenance as it was')
  assert.equal((await fileHistory(asks(ada), '/shared/notes.txt', OS)).length, 2, "a file's history lists only the runs that wrote it")

  // A write that is not a command names its author and time, and says it was direct.
  const direct = await (await ada.submit({ updates: [{ topic: 'vfs', command: 'writeFile',
    input: { command: 'writeFile', arguments: { path: '/shared/direct.txt', text: 'saved\n' } } }] })).materialized()
  assert.equal(direct.outcome, 'accepted', direct.rejectionCode ?? undefined)
  const saved = present(await pathProvenance(asks(ada), '/shared/direct.txt', OS))
  assert.deepEqual([saved.source, saved.command, saved.factId, saved.author, saved.version], ['direct', null, null, keys.ada, 1])
  assert.equal(await pathProvenance(asks(ada), '/shared/nothing-here.txt', OS), null)
  assert.equal(await pathProvenance(asks(ada), '/../escape', OS), null)

  // A trusting replica that ran none of it answers the same, and so does a reopened one.
  const store = new MemoryBytesStore()
  const reader = createLogIdentity()
  const visitor = await trusting(reader, store)
  for (const replica of [visitor, bob]) {
    await replica.caughtUp()
    assert.deepEqual(await pathProvenance(asks(replica), '/shared/notes.txt', OS), now)
    assert.deepEqual(await fileHistory(asks(replica), '/shared/notes.txt', OS), history)
    assert.deepEqual((await replica.query<import('../packages/wasm-os/src/shapes.ts').KeptRun>('os/dev', { query: 'result', operationId: 'append-notes' })).result.reads, bobRead, 'every replica keeps the same reads')
  }
  await visitor.close()
  const reopened = await trusting(reader, store)
  assert.deepEqual(await pathProvenance(asks(reopened), '/shared/notes.txt', OS), now, 'the same after reopening')
})

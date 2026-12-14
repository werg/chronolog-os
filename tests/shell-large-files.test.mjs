// SPDX-License-Identifier: MIT
// Shell commands write and read drive files of any size: a large file is stored as a blob and the
// run's output names it (Chronolog wasi-proc-v3), the drive keeps it by reference, and every
// replica reads it back, executing, trusting or restored.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { casRef, putBlobDag } from '@chronolog/records'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { readDriveFile, readDriveRange } from '../packages/wasm-os/src/drive-read.mjs'
import { quickSettlement } from './helpers.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
// A 300-byte line doubled ten times: 307,200 bytes.
const seed = 'chronolog '.repeat(29) + 'large-fil'
const big = Buffer.from((seed + '\n').repeat(1024))
const doubling = ['echo ' + seed + ' > /tmp/a', ...Array.from({ length: 10 }, (_, i) => i % 2 === 0 ? 'cat /tmp/a /tmp/a > /tmp/b' : 'cat /tmp/b /tmp/b > /tmp/a')].join(' && ')
const five = Buffer.concat(Array(17).fill(big))

const hostRange = (app, args) => readDriveRange(app, (topic, input) => app.query(topic, input), 'vfs', args)
async function hostRead(app, path) {
  const res = await hostRange(app, { path })
  assert.equal(typeof res?.base64, 'string', 'a file stored by reference reads on the host')
  return Buffer.from(res.base64, 'base64')
}

test('shell commands write and read 300 KB and 5 MB files, the same on every replica', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const owner = createLogIdentity({ accountId: 'owner' })
  const genesis = await createLog(host, { settlement: quickSettlement(host),
    creator: owner, domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const open = async (identity, derive, store = new MemoryBytesStore()) => {
    const app = await LogApplicationSession.open({ genesis, identity, host, store, syncIntervalMs: 0, prefetch: false, derive })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open(owner, { policy: { mode: 'execute' } })
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
  await app.sync()
  const name = 'dev'
  await createOs(app, { name, packages: {} })
  const sh = async cmd => {
    const r = await runOnOs(app, { name, cmd })
    assert.equal(r.result?.exitCode, 0, `${cmd}: ${r.code ?? r.result?.stderr}`)
    return r.result.stdout
  }

  assert.equal(await sh(`${doubling} && cp /tmp/a /mnt/big.txt && wc -c < /mnt/big.txt`), `${big.length}\n`)
  assert.equal(await sh('sha256sum /mnt/big.txt'), `${sha256(big)}  /mnt/big.txt\n`)
  // 17 reads of the stored blob make a 5 MB file, stored the same way.
  assert.equal(await sh(`cat ${Array(17).fill('/mnt/big.txt').join(' ')} > /mnt/five.txt && wc -c < /mnt/five.txt`), `${five.length}\n`)
  assert.equal(await sh('cp /mnt/five.txt /mnt/copy.txt && cmp /mnt/five.txt /mnt/copy.txt && sha256sum /mnt/copy.txt'), `${sha256(five)}  /mnt/copy.txt\n`)
  assert.equal(await sh('tail -n 1 /mnt/copy.txt'), `${seed}\n`)

  // A file put in the drive by reference reads as its bytes, not as an empty file.
  const { hash } = await putBlobDag(app.cas, five, 'public')
  const put = await (await app.submit({ domain: 'os', updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path: '/byref.txt', casRef: casRef(hash) } } }] })).materialized()
  assert.equal(put.outcome, 'accepted', put.rejectionCode)
  assert.equal(await sh('wc -c < /mnt/byref.txt && sha256sum /mnt/byref.txt'), `${five.length}\n${sha256(five)}  /mnt/byref.txt\n`)
  assert.deepEqual(await hostRange(app, { path: '/byref.txt', offset: five.length - 300, length: 300, encoding: 'utf8' }),
    { size: five.length, offset: five.length - 300, length: 300, pageRoot: null, ref: casRef(hash), version: 1, text: seed + '\n' },
    'a file stored by reference reads on the host')
  // An entry that records another size than its blob is refused, not read short or long.
  const liar = { command: 'writeFile', arguments: { path: '/liar.txt', ref: casRef(hash), size: 5 } }
  assert.equal((await (await app.submit({ domain: 'os', updates: [{ topic: 'vfs', command: 'writeFile', input: liar }] })).materialized()).outcome, 'accepted')
  await assert.rejects(hostRange(app, { path: '/liar.txt' }), /OS_DRIVE_BLOB_SIZE_MISMATCH/u, 'a size that differs from the blob is refused')

  // Printing 300 KB works: the run records its stdout as a blob, read back for the caller, both
  // when the command only reads and when it also writes, so its result is in the log.
  assert.equal(await sh('cat /mnt/big.txt'), big.toString(), 'a large stdout reads back')
  const teed = await runOnOs(app, { name, cmd: 'cat /mnt/big.txt | tee /mnt/tee.txt' })
  assert.equal(teed.ephemeral, false)
  assert.equal(teed.result?.stdout, big.toString(), 'a large stdout reads back')
  assert.match(teed.result.stdoutRef, /^cas:sha256-[0-9a-f]{64}$/u)
  // The nearest refusal: 5 MB of stdout is past a run's 4 MiB stream ceiling. The command is
  // refused cleanly, never cut short, and the computer keeps working.
  const loud = await runOnOs(app, { name, cmd: 'cat /mnt/five.txt > /mnt/also.txt; cat /mnt/five.txt' })
  assert.equal(loud.result ?? null, null)
  assert.match(String(loud.code), /output_too_large/u)
  assert.equal(await sh('echo still here'), 'still here\n')

  await app.sync()
  const state = await app.query('os/dev', null)
  assert.equal(sha256(await hostRead(app, '/copy.txt')), sha256(five))

  const executing = await open(createLogIdentity({ accountId: 'peer' }), { policy: { mode: 'execute' } })
  const trusting = await open(createLogIdentity({ accountId: 'reader' }),
    { policy: { mode: 'claims-only', trustedSigners: new Set([Buffer.from(owner.publicKey).toString('hex')]), threshold: 1 } })
  const store = new MemoryBytesStore()
  const first = await open(createLogIdentity({ accountId: 'restored' }), { policy: { mode: 'execute' } }, store)
  await first.close()
  const restored = await open(createLogIdentity({ accountId: 'restored' }), { policy: { mode: 'execute' } }, store)
  for (const [label, peer] of [['executing', executing], ['trusting', trusting], ['restored', restored]]) {
    assert.equal(peer.session.interruptedFolds.size, 0, `${label}: ${JSON.stringify([...peer.session.interruptedFolds.values()])}`)
    assert.deepEqual(await peer.query('os/dev', null), state, label)
    assert.deepEqual(await peer.query('vfs', { query: 'treeRoot', arguments: {} }), await app.query('vfs', { query: 'treeRoot', arguments: {} }), label)
    assert.equal(sha256(await hostRead(peer, '/copy.txt')), sha256(five), label)
  }
})

test('readDriveFile reads a paged or by-reference file whole and refuses one that is not what was expected', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const owner = createLogIdentity({ accountId: 'owner' })
  const genesis = await createLog(host, { settlement: quickSettlement(host),
    creator: owner, domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs'] }],
  })
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
  await app.sync()
  const write = async args => {
    const done = await (await app.submit({ domain: 'os', updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: args } }] })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode)
  }
  const paged = Buffer.from(big.subarray(0, 150_000))
  await write({ path: '/paged.txt', base64: paged.toString('base64') })
  const { hash } = await putBlobDag(app.cas, five, 'public')
  await write({ path: '/byref.txt', casRef: casRef(hash) })
  await write({ path: '/empty.txt', text: '' })

  const query = (topic, input) => app.query(topic, input)
  // Count blob fetches; each answers with the real blob, fetched once here.
  const blob = await app.content.get(hash)
  const fetched = []
  const counting = { content: { get: async id => { fetched.push(id); return blob } } }
  assert.deepEqual(await readDriveFile(counting, query, 'vfs', '/paged.txt'), new Uint8Array(paged), 'a paged file reads in parts')
  assert.equal(fetched.length, 0, 'a paged file needs no blob')
  assert.deepEqual(await readDriveFile(counting, query, 'vfs', '/byref.txt'), new Uint8Array(five), 'a file stored by reference reads as its blob')
  assert.deepEqual(fetched, [hash], 'its blob is fetched once for all parts')
  // Through the session's own content (concurrent fetches of one blob there fail with CONTENT_CACHE_CONTENTION).
  assert.deepEqual(await readDriveFile(app, query, 'vfs', '/byref.txt'), new Uint8Array(five))
  assert.deepEqual(await readDriveFile(app, query, 'vfs', '/empty.txt'), new Uint8Array(0))
  assert.equal(await readDriveFile(app, query, 'vfs', '/missing.txt'), null, 'a missing file is null')

  const stat = await query('vfs', { query: 'stat', arguments: { path: '/paged.txt' } })
  assert.deepEqual(await readDriveFile(app, query, 'vfs', '/paged.txt', { expect: stat }), new Uint8Array(paged))
  await assert.rejects(readDriveFile(app, query, 'vfs', '/paged.txt', { expect: { size: paged.length + 1 } }), /OS_DRIVE_FILE_CHANGED/u,
    'a file of another size than expected is refused')
  const edited = Buffer.from(paged)
  edited[0] ^= 1
  await write({ path: '/paged.txt', base64: edited.toString('base64') })
  await assert.rejects(readDriveFile(app, query, 'vfs', '/paged.txt', { expect: stat, changed: 'MY_FILE_CHANGED' }), /MY_FILE_CHANGED/u,
    'a file rewritten at the same size since its stat is refused')
})

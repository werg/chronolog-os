// SPDX-License-Identifier: MIT
// Shell commands write and read drive files of any size: a large file is stored as a blob and the
// run's output names it (Chronolog wasi-proc-v3), the drive keeps it by reference, and every
// replica reads it back, executing, trusting or restored.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, casRef, putBlobDag, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, osImageRoot, runOnOs } from '../packages/wasm-os/src/os.ts'
import { openSandbox } from '../packages/wasm-os/src/sandbox.ts'
import { openScratchLog } from '../packages/wasm-os/src/nix/smoke.ts'
import { readDriveFile, readDriveRange } from '../packages/wasm-os/src/drive-read.ts'
import type { OsApp, VfsEntry, VfsRangeRequest } from '../packages/wasm-os/src/shapes.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
// A 300-byte line doubled ten times: 307,200 bytes.
const seed = 'chronolog '.repeat(29) + 'large-fil'
const big = Buffer.from((seed + '\n').repeat(1024))
const doubling = ['echo ' + seed + ' > /tmp/a', ...Array.from({ length: 10 }, (_, i) => i % 2 === 0 ? 'cat /tmp/a /tmp/a > /tmp/b' : 'cat /tmp/b /tmp/b > /tmp/a')].join(' && ')
const five = Buffer.concat(Array(17).fill(big))

const hostRange = (app: OsApp, args: VfsRangeRequest) => readDriveRange(app, (topic, input) => app.query(topic, input), 'vfs', args)
async function hostRead(app: OsApp, path: string) {
  const res = present(await hostRange(app, { path }))
  assert.equal(typeof res?.base64, 'string', 'a file stored by reference reads on the host')
  return Buffer.from(present(res.base64), 'base64')
}

test('shell commands write and read 300 KB and 5 MB files, the same on every replica', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const owner = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: owner, creatorAccountId: 'owner', domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const open = async (identity: ReturnType<typeof createLogIdentity>, derive: NonNullable<Parameters<typeof LogApplicationSession.open>[0]['derive']>, store = new MemoryBytesStore()) => {
    const app = await LogApplicationSession.open({ genesis, identity, host, store, syncIntervalMs: 0, prefetch: false, derive })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  // One device runs nothing itself (`claims-only` below), so it needs a claim also for what is cheaper to run than to send
  const app = await open(owner, { policy: { mode: 'execute' }, claimAnySize: true })
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await app.sync()
  const name = 'dev'
  await createOs(app, { name, packages: {} })
  const sh = async (cmd: string) => {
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
  // 15 MB in an archive, with a link, as a source archive has them.
  assert.equal(await sh(`mkdir /tmp/t && for i in 1 2 3; do cp /mnt/five.txt /tmp/t/$i; done && ln -s 1 /tmp/t/first && tar czf /mnt/t.tgz -C /tmp t && tar tzf /mnt/t.tgz | wc -l
    mkdir /mnt/x && tar xzf /mnt/t.tgz -C /mnt/x --strip-components=1 && cmp /mnt/x/3 /mnt/five.txt && readlink /mnt/x/first && sha256sum < /mnt/x/first`), `5\n1\n${sha256(five)}  -\n`)

  // A file put in the drive by reference reads as its bytes, not as an empty file.
  const { hash } = await putBlobDag(app.cas, five, 'public')
  const put = await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path: '/byref.txt', casRef: casRef(hash) } } }] })).materialized()
  assert.equal(put.outcome, 'accepted', put.rejectionCode ?? undefined)
  assert.equal(await sh('wc -c < /mnt/byref.txt && sha256sum /mnt/byref.txt'), `${five.length}\n${sha256(five)}  /mnt/byref.txt\n`)
  assert.deepEqual(await hostRange(app, { path: '/byref.txt', offset: five.length - 300, length: 300, encoding: 'utf8' }),
    { size: five.length, offset: five.length - 300, length: 300, pageRoot: null, ref: casRef(hash), version: 1, text: seed + '\n' },
    'a file stored by reference reads on the host')
  // An entry that records another size than its blob is refused, not read short or long.
  const liar = { command: 'writeFile', arguments: { path: '/liar.txt', ref: casRef(hash), size: 5 } }
  assert.equal((await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input: liar }] })).materialized()).outcome, 'accepted')
  await assert.rejects(hostRange(app, { path: '/liar.txt' }), /OS_DRIVE_BLOB_SIZE_MISMATCH/u, 'a size that differs from the blob is refused')

  // Printing 300 KB works: the run records its stdout as a blob, read back for the caller, both
  // when the command only reads and when it also writes, so its result is in the log.
  assert.equal(await sh('cat /mnt/big.txt'), big.toString(), 'a large stdout reads back')
  const teed = await runOnOs(app, { name, cmd: 'cat /mnt/big.txt | tee /mnt/tee.txt' })
  assert.ok(teed.result)
  assert.ok(teed.result.stdoutRef)
  assert.equal(teed.ephemeral, false)
  assert.equal(teed.result?.stdout, big.toString(), 'a large stdout reads back')
  assert.match(teed.result.stdoutRef, /^cas:sha256-[0-9a-f]{64}$/u)
  // A device that does not hold that blob yet says so, and reads it once it arrives: the same
  // operation, asked again, keeps nothing empty from the first try.
  const content = app.content
  let held = false
  Object.defineProperty(app, 'content', { configurable: true, value: {
    get: async (id: string, options?: Parameters<typeof content.get>[1]) => !held && present(teed.result).stdoutRef === 'cas:sha256-' + id ? null : content.get(id, options),
    put: (...args: Parameters<typeof content.put>) => content.put(...args),
  } })
  const late = { name, cmd: 'cat /mnt/big.txt | tee /mnt/tee2.txt', operationId: 'os.late-blob' }
  await assert.rejects(runOnOs(app, late), { message: 'CAS_MISSING_NODE:' + teed.result.stdoutRef, operationId: 'os.late-blob' })
  held = true
  assert.equal((await runOnOs(app, late)).result?.stdout, big.toString())
  Object.defineProperty(app, 'content', { configurable: true, value: content })
  // The nearest refusal: 5 MB of stdout is past a run's 4 MiB stream ceiling. The command is
  // refused cleanly, never cut short, and the computer keeps working.
  const loud = await runOnOs(app, { name, cmd: 'cat /mnt/five.txt > /mnt/also.txt; cat /mnt/five.txt' })
  assert.equal(loud.result ?? null, null)
  assert.match(String(loud.code), /output_too_large/u)
  assert.equal(await sh('echo still here'), 'still here\n')

  await app.sync()
  const state = await app.query('os/dev', null)
  assert.equal(sha256(await hostRead(app, '/copy.txt')), sha256(five))

  const executing = await open(createLogIdentity(), { policy: { mode: 'execute' } })
  const trusting = await open(createLogIdentity(),
    { policy: { mode: 'claims-only', trustedSigners: new Set([owner.id]), threshold: 1 } })
  const store = new MemoryBytesStore()
  const first = await open(createLogIdentity(), { policy: { mode: 'execute' } }, store)
  await first.close()
  const restored = await open(createLogIdentity(), { policy: { mode: 'execute' } }, store)
  for (const [label, peer] of ([['executing', executing], ['trusting', trusting], ['restored', restored]] as [string, typeof app][])) {
    assert.equal(peer.session.interruptedFolds.size, 0, `${label}: ${JSON.stringify([...peer.session.interruptedFolds.values()])}`)
    assert.deepEqual(await peer.query('os/dev', null), state, label)
    assert.deepEqual(await peer.query('vfs', { query: 'treeRoot', arguments: {} }), await app.query('vfs', { query: 'treeRoot', arguments: {} }), label)
    assert.equal(sha256(await hostRead(peer, '/copy.txt')), sha256(five), label)
  }
})

test('readDriveFile reads a paged or by-reference file whole and refuses one that is not what was expected', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const owner = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: owner, creatorAccountId: 'owner', domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs'] }],
  })
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await app.sync()
  const write = async (args: Record<string, unknown>) => {
    const done = await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: args } }] })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined)
  }
  const paged = Buffer.from(big.subarray(0, 150_000))
  await write({ path: '/paged.txt', base64: paged.toString('base64') })
  const { hash } = await putBlobDag(app.cas, five, 'public')
  await write({ path: '/byref.txt', casRef: casRef(hash) })
  await write({ path: '/empty.txt', text: '' })

  const query = (topic: string, input?: unknown) => app.query(topic, input)
  // Count blob fetches; each answers with the real blob, fetched once here.
  const blob = await app.content.get(hash)
  const fetched: string[] = []
  const counting = { content: { get: async (id: string) => { fetched.push(id); return blob } } }
  assert.deepEqual(await readDriveFile(counting, query, 'vfs', '/paged.txt'), new Uint8Array(paged), 'a paged file reads in parts')
  assert.equal(fetched.length, 0, 'a paged file needs no blob')
  assert.deepEqual(await readDriveFile(counting, query, 'vfs', '/byref.txt'), new Uint8Array(five), 'a file stored by reference reads as its blob')
  assert.deepEqual(fetched, [hash], 'its blob is fetched once for all parts')
  // Through the session's own content (concurrent fetches of one blob there fail with CONTENT_CACHE_CONTENTION).
  assert.deepEqual(await readDriveFile(app, query, 'vfs', '/byref.txt'), new Uint8Array(five))
  assert.deepEqual(await readDriveFile(app, query, 'vfs', '/empty.txt'), new Uint8Array(0))
  assert.equal(await readDriveFile(app, query, 'vfs', '/missing.txt'), null, 'a missing file is null')

  // A blob this device does not hold yet is an error, not an empty file, and the same cache reads it once it arrives.
  let arrived = false
  const late = { content: { get: async () => arrived ? blob : null } }
  const blobs = new Map()
  await assert.rejects(readDriveFile(late, query, 'vfs', '/byref.txt', { blobs }), { message: 'CAS_MISSING_NODE:' + casRef(hash) })
  assert.equal(blobs.size, 0)
  arrived = true
  assert.deepEqual(await readDriveFile(late, query, 'vfs', '/byref.txt', { blobs }), new Uint8Array(five))

  const stat = await query('vfs', { query: 'stat', arguments: { path: '/paged.txt' } }) as unknown as VfsEntry
  assert.deepEqual(await readDriveFile(app, query, 'vfs', '/paged.txt', { expect: stat }), new Uint8Array(paged))
  await assert.rejects(readDriveFile(app, query, 'vfs', '/paged.txt', { expect: { size: paged.length + 1 } }), /OS_DRIVE_FILE_CHANGED/u,
    'a file of another size than expected is refused')
  const edited = Buffer.from(paged)
  edited[0] = present(edited[0]) ^ 1
  await write({ path: '/paged.txt', base64: edited.toString('base64') })
  await assert.rejects(readDriveFile(app, query, 'vfs', '/paged.txt', { expect: stat, changed: 'MY_FILE_CHANGED' }), /MY_FILE_CHANGED/u,
    'a file rewritten at the same size since its stat is refused')
})

test('installed programs pass any amount on: through pipes, into a file, into a variable', async t => {
  const { app } = await openScratchLog(['vfs', 'os/dev'])
  t.after(() => app.close())
  await createOs(app, { name: 'dev', image: (await osImageRoot(app.cas)).ref })
  const sandbox = await openSandbox(app, { name: 'dev' })
  await sandbox.fs.write('/mnt/five.txt', five)
  const sh = async (cmd: string) => {
    const ran = await sandbox.exec(`cd /mnt; ${cmd}`)
    assert.equal(ran.code ?? null, null, cmd)
    return ran.stdout.trim()
  }
  const sum = `${sha256(five)}  -`
  assert.equal(await sh('cat five.txt | /pkg/xz -0 > five.xz; echo ${PIPESTATUS[@]}; /pkg/xz -dc five.xz | sha256sum'), `0 0\n${sum}`)
  assert.equal(await sh('/pkg/xz -dc five.xz > out; echo $?; sha256sum < out; x=$(/pkg/xz -dc five.xz); echo ${#x}'), `0\n${sum}\n${five.length - 1}`)
  assert.equal(await sh('/pkg/xz -dc five.xz | /pkg/xz -c0 | /pkg/xz -dc | sha256sum; ls -A /tmp | wc -l'), `${sum}\n0`)
  // One that fails says so, and what it wrote before is there
  assert.equal(await sh('head -c 300 five.xz > cut.xz; /pkg/xz -dc cut.xz 2> why > out; echo $?; grep -c "Unexpected end of input" why'), '1\n1')
})

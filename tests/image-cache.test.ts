// SPDX-License-Identifier: MIT
// Content-keyed local CAS image pack cache & warm-shell fast-path guards.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import {
  computeImageCacheKey,
  loadImageCasPack,
  privateImageCacheDir,
  pruneImageCache,
  saveImageCasPack,
} from '../packages/wasm-os/src/image-cache.ts'
import { createOs, preinstalledJobs, PREINSTALLED_DIR, runOnOs, SHELL_WASM_PATH } from '../packages/wasm-os/src/os.ts'
import { tempDir } from './temp-dir.ts'
import { present } from './present.ts'

test('local CAS image pack round-trips multi-node DAGs and rejects tampering and shared dirs', async t => {
  const base = tempDir(t, 'chronolog-img-cache-')
  const cacheDir = join(base, 'private-cache')

  // Build a multi-node DAG with both a large compressible leaf and a linked root
  const cas1 = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const leafA = new Uint8Array(16_384).fill(0x5a)
  const leafB = new TextEncoder().encode('chronolog-image-leaf-b')
  const hA = await cas1.put(leafA, [], 'public')
  const hB = await cas1.put(leafB, [], 'public')
  const sortedLinks = [hA, hB].sort()
  const hRoot = await cas1.put(new TextEncoder().encode('root-manifest'), sortedLinks, 'public')
  const hBuild = await cas1.put(new TextEncoder().encode('pinned-build-blob'), [], 'public')
  const root = {
    ref: `cas:sha256-${hRoot}`,
    image: `cas:sha256-${hA}`,
    shell: `cas:sha256-${hB}`,
    descriptor: `cas:sha256-${hRoot}`,
    jobs: {},
    builds: [hBuild],
  }
  const key = '1'.repeat(64)

  // Save pack into private 0o700 dir
  assert.equal(await saveImageCasPack(cas1, key, root, { cacheDir }), true)
  const packFile = join(cacheDir, `${key}.cimg`)
  assert.equal(existsSync(packFile), true)

  // Hydrate into a brand-new CAS and verify every linked node + pinned build matches bit-for-bit
  const cas2 = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const hit = await loadImageCasPack(cas2, key, { cacheDir })
  assert.deepEqual(hit, root)
  assert.deepEqual(present((await cas2.get(hA, 'public'))).bytes, leafA)
  assert.deepEqual(present((await cas2.get(hB, 'public'))).bytes, leafB)
  assert.deepEqual(present((await cas2.get(hBuild, 'public'))).bytes, new TextEncoder().encode('pinned-build-blob'))

  // Tamper check: flipping 1 byte in a packed node body causes verification to fail & unlinks bad pack
  const bytes = Buffer.from(readFileSync(packFile))
  bytes[bytes.length - 1] = present(bytes[bytes.length - 1]) ^ 0xff
  writeFileSync(packFile, bytes, { mode: 0o600 })
  const cas3 = new ContentAddressedStore({ store: new MemoryBytesStore() })
  assert.equal(await loadImageCasPack(cas3, key, { cacheDir }), null, 'tampered pack must be rejected')
  assert.equal(existsSync(packFile), false, 'tampered pack is removed so next build refreshes it')

  // Security guard: group/world-accessible directory or symlinked cache directory is refused
  const sharedDir = join(base, 'shared-755')
  privateImageCacheDir(sharedDir)
  chmodSync(sharedDir, 0o755)
  assert.equal(privateImageCacheDir(sharedDir), null, 'group/world-readable cache directory must be refused')

  // Cache key invalidates when image-builder source files (e.g. os-browser.mjs) change
  const srcCopy = join(base, 'src-copy')
  privateImageCacheDir(srcCopy)
  writeFileSync(join(srcCopy, 'os-topic.mjs'), 'export const a = 1\n')
  writeFileSync(join(srcCopy, 'accounts.mjs'), 'export const b = 1\n')
  writeFileSync(join(srcCopy, 'os-browser.mjs'), 'export const c = 1\n')
  const kSrc1 = computeImageCacheKey({
    dir: PREINSTALLED_DIR, shellWasmPath: SHELL_WASM_PATH,
    osTopicPath: join(srcCopy, 'os-topic.mjs'), accountsPath: join(srcCopy, 'accounts.mjs'),
  })
  writeFileSync(join(srcCopy, 'os-browser.mjs'), 'export const c = 2\n')
  const kSrc2 = computeImageCacheKey({
    dir: PREINSTALLED_DIR, shellWasmPath: SHELL_WASM_PATH,
    osTopicPath: join(srcCopy, 'os-topic.mjs'), accountsPath: join(srcCopy, 'accounts.mjs'),
  })
  assert.notEqual(kSrc1, kSrc2, 'os-browser.mjs changes must invalidate the image cache key')

  // Whatever index the image has, another one is another image; so is a toolchain that is fetched later
  const dir = join(base, 'image'), of = () => computeImageCacheKey({ dir, shellWasmPath: SHELL_WASM_PATH, osTopicPath: join(srcCopy, 'os-topic.mjs'), accountsPath: join(srcCopy, 'accounts.mjs') })
  mkdirSync(dir)
  const keys = [of()]
  for (const text of ['{"dir":"node","files":{}}', '{"dir":"node","files":{"bin/node.wasm":"ab"}}']) { writeFileSync(join(dir, 'node.json'), text); keys.push(of()) }
  mkdirSync(join(dir, 'artifacts/node'), { recursive: true })
  keys.push(of())
  assert.equal(new Set(keys).size, 4)
  assert.equal(of(), keys[3])
})

test('saving a pack reads each node of the image once, with its links, and no second walk', async t => {
  const base = tempDir(t, 'chronolog-img-cache-once-')
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const utf8 = (text: string) => new TextEncoder().encode(text)
  // A diamond: two branches share a leaf, which must be read (and packed) once
  const shared = await cas.put(new Uint8Array(16_384).fill(0x33), [], 'public')
  const left = await cas.put(utf8('left'), [shared], 'public')
  const right = await cas.put(utf8('right'), [shared], 'public')
  const rootHash = await cas.put(utf8('root'), [left, right].sort(), 'public')
  const reads = new Map<string, number>()
  let walks = 0
  const counted = new Proxy(cas, {
    // The wrappers below forward whatever arguments the store's methods take
    get(target: ContentAddressedStore, prop: string | symbol) {
      if (prop === 'reachable') return (...args: Parameters<ContentAddressedStore['reachable']>) => { walks++; return target.reachable(...args) }
      if (prop === 'exportOwnBodies') {
        return async (...args: Parameters<ContentAddressedStore['exportOwnBodies']>) => {
          const out = await target.exportOwnBodies(...args)
          if (out) for (const item of out) reads.set(item.hash, (reads.get(item.hash) ?? 0) + 1)
          return out
        }
      }
      if (prop === 'getTransferBodies') {
        return (hashes: string[], ...rest: [Parameters<ContentAddressedStore['getTransferBodies']>[1]]) => {
          for (const hash of hashes) reads.set(hash, (reads.get(hash) ?? 0) + 1)
          return target.getTransferBodies(hashes, ...rest)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const root = { ref: `cas:sha256-${rootHash}`, image: `cas:sha256-${left}`, jobs: {}, builds: [] }
  assert.equal(await saveImageCasPack(counted, '3'.repeat(64), root, { cacheDir: join(base, 'cache') }), true)
  assert.equal(walks, 0, 'the save walks the image by the links it reads, not in a second pass')
  assert.deepEqual([...reads.keys()].sort(), [rootHash, left, right, shared].sort())
  assert.ok([...reads.values()].every(n => n === 1), 'every node of the image is read once')
  const fresh = new ContentAddressedStore({ store: new MemoryBytesStore() })
  assert.deepEqual(await loadImageCasPack(fresh, '3'.repeat(64), { cacheDir: join(base, 'cache') }), root)
  for (const hash of [rootHash, left, right, shared]) assert.notEqual(await fresh.get(hash, 'public'), null, `${hash} packed`)
})

test('the cache keeps the most recently used packs within its budget; a hit or a repeat save marks a pack as used', async t => {
  const base = tempDir(t, 'chronolog-img-cache-lru-')
  const dir = present(privateImageCacheDir(join(base, 'cache')))
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000)
  const pack = (key: string, size: number, minutesAgo: number) => {
    const file = join(dir, `${key.repeat(64)}.cimg`)
    writeFileSync(file, new Uint8Array(size), { mode: 0o600 })
    utimesSync(file, at(minutesAgo), at(minutesAgo))
    return file
  }
  const names = () => readdirSync(dir).sort()
  const a = pack('a', 100, 40)
  pack('b', 100, 30)
  pack('c', 100, 20)
  const d = pack('d', 100, 10)
  writeFileSync(join(dir, 'x.cimg.1.2.tmp'), 'killed save', { mode: 0o600 })
  utimesSync(join(dir, 'x.cimg.1.2.tmp'), at(120), at(120))
  writeFileSync(join(dir, 'y.cimg.3.4.tmp'), 'save under way', { mode: 0o600 })
  writeFileSync(join(dir, 'notes.txt'), 'not a pack', { mode: 0o600 })

  // A budget for two packs, the one just written included: the two least recently used go, and a stale temporary
  assert.deepEqual(pruneImageCache(dir, { maxBytes: 200, keep: d }).sort(), [`${'a'.repeat(64)}.cimg`, `${'b'.repeat(64)}.cimg`, 'x.cimg.1.2.tmp'],
    'the least recently used packs go first')
  assert.deepEqual(names(), [`${'c'.repeat(64)}.cimg`, `${'d'.repeat(64)}.cimg`, 'notes.txt', 'y.cimg.3.4.tmp'])
  // A real pack: a hit marks it as used, so a newer unused pack goes before it
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const leaf = await cas.put(new TextEncoder().encode('leaf'), [], 'public')
  const rootHash = await cas.put(new TextEncoder().encode('root'), [leaf], 'public')
  const root = { ref: `cas:sha256-${rootHash}`, image: `cas:sha256-${leaf}`, jobs: {}, builds: [] }
  const real = join(dir, `${'e'.repeat(64)}.cimg`)
  assert.equal(await saveImageCasPack(cas, 'e'.repeat(64), root, { cacheDir: dir }), true)
  utimesSync(real, at(60), at(60))
  assert.deepEqual(await loadImageCasPack(new ContentAddressedStore({ store: new MemoryBytesStore() }), 'e'.repeat(64), { cacheDir: dir }), root)
  assert.ok(Date.now() - statSync(real).mtimeMs < 60_000, 'a hit marks its pack as used')
  utimesSync(real, at(60), at(60))
  assert.equal(await saveImageCasPack(cas, 'e'.repeat(64), root, { cacheDir: dir }), true)
  assert.ok(Date.now() - statSync(real).mtimeMs < 60_000, 'a repeat save marks its pack as used')
  pack('f', 100, 30)
  pruneImageCache(dir, { maxBytes: statSync(real).size + 100, keep: d })
  assert.ok(existsSync(real) && !existsSync(join(dir, `${'f'.repeat(64)}.cimg`)), 'the pack read last outlives an older unused one')
})

test('a command that writes signs its run alone, and one that wrote nothing is not logged', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, {
    creator,
  })
  const app = await LogApplicationSession.open({
    genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  await createOs(app, { name: 'dev', packages: {} })

  // A writing command is submitted at once: its local fold is the result, and the drive write
  // applies right after the run (a derived apply) although the write signed no vfs part
  const write = await runOnOs(app, { name: 'dev', cmd: 'echo first-ok > /mnt/first.txt', operationId: 'os.first' })
  assert.equal(write.stored, true)
  assert.equal(write.result?.exitCode, 0)
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/first.txt', encoding: 'utf8' } }))?.text, 'first-ok\n',
    'the drive write applies right after the run')
  assert.equal((await app.query('os/dev', { query: 'result', operationId: 'os.first' }))?.operationId, 'os.first')

  const read = await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/first.txt' })
  assert.equal(read.stored, false, 'a run that wrote nothing is never logged, whatever an earlier one staged')
  assert.equal(read.result?.stdout, 'first-ok\n')
  // Never logged: no result under its id
  assert.equal(await app.query('os/dev', { query: 'result', operationId: read.operationId }), null)

  // `applyDrive: false` leaves the drive as it was; the result still names what the run wrote, and holds it
  const kept = await (await app.submit({ operationId: 'os.kept', updates: [{ topic: 'os/dev', command: 'run',
    input: { command: { cmd: 'echo kept > /mnt/kept.txt' }, applyDrive: false } }] })).materialized()
  assert.equal(kept.outcome, 'accepted', kept.rejectionCode ?? undefined)
  const keptResult = await app.query<import('../packages/wasm-os/src/shapes.ts').KeptRun>('os/dev', { query: 'result', operationId: 'os.kept' })
  assert.equal(keptResult?.result?.exitCode, 0)
  assert.ok(present(keptResult.wrote).some((p: string) => p.endsWith('kept.txt')), 'the run wrote the file')
  assert.deepEqual(keptResult.unsaved?.map(c => [c.command, c.arguments.path]), [['writeFile', '/kept.txt']])
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/kept.txt', encoding: 'utf8' } }).catch(() => null))?.text, undefined,
    'applyDrive: false leaves the drive')
  // The nearest applied case: the same command without it writes the file
  await runOnOs(app, { name: 'dev', cmd: 'echo kept > /mnt/kept.txt' })
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/kept.txt', encoding: 'utf8' } }))?.text, 'kept\n')
})

test('preinstalledJobs takes the jobs of a prepared image, and makes them from the files where there is none', async t => {
  const base = tempDir(t, 'chronolog-img-cache-jobs-'), cacheDir = join(base, 'cache'), dir = join(base, 'image'), other = join(base, 'other')
  mkdirSync(dir); mkdirSync(other)
  writeFileSync(join(other, 'preinstalled.json'), '{}')
  const before = process.env.CHRONOLOG_IMAGE_CACHE
  process.env.CHRONOLOG_IMAGE_CACHE = cacheDir
  t.after(() => { if (before === undefined) delete process.env.CHRONOLOG_IMAGE_CACHE; else process.env.CHRONOLOG_IMAGE_CACHE = before })
  const made = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const program = await made.put(new TextEncoder().encode('a job program'), [], 'public')
  const rootHash = await made.put(new TextEncoder().encode('an image root'), [program], 'public')
  const root = { ref: `cas:sha256-${rootHash}`, image: `cas:sha256-${program}`, jobs: { sqlite3: `cas:sha256-${program}` }, builds: [] }
  const src = join(import.meta.dirname, '../packages/wasm-os/src')
  const key = computeImageCacheKey({ dir, shellWasmPath: SHELL_WASM_PATH, osTopicPath: join(src, 'os-topic.ts'), accountsPath: join(src, 'accounts.ts') })
  assert.equal(await saveImageCasPack(made, present(key), root, { cacheDir }), true)

  // Nothing but the pack says what the jobs of `dir` are, and it brings their content along
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  assert.deepEqual(await preinstalledJobs(cas, { dir }), root.jobs)
  assert.ok(await cas.get(program, 'public'))

  // Another image has no pack here, and this one has no job builds
  const fresh = new ContentAddressedStore({ store: new MemoryBytesStore() })
  assert.deepEqual(await preinstalledJobs(fresh, { dir: other }), {})
  assert.equal(await fresh.get(program, 'public'), null)
})

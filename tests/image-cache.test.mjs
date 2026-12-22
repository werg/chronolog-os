// SPDX-License-Identifier: MIT
// Content-keyed local CAS image pack cache & warm-shell fast-path guards.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import {
  computeImageCacheKey,
  decodeImageCasPack,
  encodeImageCasPack,
  IMAGE_CAS_PACK_FORMAT,
  imageCacheMaxBytes,
  loadImageCasPack,
  privateImageCacheDir,
  pruneImageCache,
  saveImageCasPack,
} from '../packages/wasm-os/src/image-cache.mjs'
import { createOs, likelyReadOnlyShellCommand, PREINSTALLED_DIR, runOnOs, SHELL_WASM_PATH } from '../packages/wasm-os/src/os.mjs'
import { tempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

test('local CAS image pack round-trips multi-node DAGs and rejects tampering, bad framing, and shared dirs', async t => {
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
    exceptions: null,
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
  bytes[bytes.length - 1] ^= 0xff
  writeFileSync(packFile, bytes, { mode: 0o600 })
  const cas3 = new ContentAddressedStore({ store: new MemoryBytesStore() })
  assert.equal(await loadImageCasPack(cas3, key, { cacheDir }), null, 'tampered pack must be rejected')
  assert.equal(existsSync(packFile), false, 'tampered pack is removed so next build refreshes it')

  // Framing validation rejects bad magic, truncated headers, trailing bytes, and bad keys
  assert.throws(() => decodeImageCasPack(Buffer.from('BADMAGIC12345678')), /IMAGE_CACHE_CORRUPT:bad_magic/)
  const validBuf = encodeImageCasPack({ format: IMAGE_CAS_PACK_FORMAT, key, root }, [])
  assert.throws(() => decodeImageCasPack(Buffer.concat([validBuf, Buffer.from([0])])), /IMAGE_CACHE_CORRUPT:trailing_bytes/)
  await assert.rejects(() => loadImageCasPack(cas3, 'not-a-hex-key', { cacheDir }), /IMAGE_CACHE_KEY_INVALID/)

  // Security guard: group/world-accessible directory or symlinked cache directory is refused
  const sharedDir = join(base, 'shared-755')
  privateImageCacheDir(sharedDir)
  chmodSync(sharedDir, 0o755)
  assert.equal(privateImageCacheDir(sharedDir), null, 'group/world-readable cache directory must be refused')

  const linkDir = join(base, 'symlink-cache')
  symlinkSync(cacheDir, linkDir)
  assert.equal(privateImageCacheDir(linkDir), null, 'symlinked cache directory must be refused')

  // Cache key changes when exceptions profile changes
  const kBase = computeImageCacheKey({
    dir: PREINSTALLED_DIR, exceptions: undefined, shellWasmPath: SHELL_WASM_PATH,
    osTopicPath: 'packages/wasm-os/src/os-topic.mjs', accountsPath: 'packages/wasm-os/src/accounts.mjs',
  })
  const kEh = computeImageCacheKey({
    dir: PREINSTALLED_DIR, exceptions: 'wasm-eh-v1', shellWasmPath: SHELL_WASM_PATH,
    osTopicPath: 'packages/wasm-os/src/os-topic.mjs', accountsPath: 'packages/wasm-os/src/accounts.mjs',
  })
  assert.notEqual(kBase, kEh, 'exceptions profile is part of the cache key')

  // Cache key invalidates when image-builder source files (e.g. os-browser.mjs) change
  const srcCopy = join(base, 'src-copy')
  privateImageCacheDir(srcCopy)
  writeFileSync(join(srcCopy, 'os-topic.mjs'), 'export const a = 1\n')
  writeFileSync(join(srcCopy, 'accounts.mjs'), 'export const b = 1\n')
  writeFileSync(join(srcCopy, 'os-browser.mjs'), 'export const c = 1\n')
  const kSrc1 = computeImageCacheKey({
    dir: PREINSTALLED_DIR, exceptions: undefined, shellWasmPath: SHELL_WASM_PATH,
    osTopicPath: join(srcCopy, 'os-topic.mjs'), accountsPath: join(srcCopy, 'accounts.mjs'),
  })
  writeFileSync(join(srcCopy, 'os-browser.mjs'), 'export const c = 2\n')
  const kSrc2 = computeImageCacheKey({
    dir: PREINSTALLED_DIR, exceptions: undefined, shellWasmPath: SHELL_WASM_PATH,
    osTopicPath: join(srcCopy, 'os-topic.mjs'), accountsPath: join(srcCopy, 'accounts.mjs'),
  })
  assert.notEqual(kSrc1, kSrc2, 'os-browser.mjs changes must invalidate the image cache key')
})

test('saving a pack reads each node of the image once, with its links, and no second walk', async t => {
  const base = tempDir(t, 'chronolog-img-cache-once-')
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const utf8 = text => new TextEncoder().encode(text)
  // A diamond: two branches share a leaf, which must be read (and packed) once
  const shared = await cas.put(new Uint8Array(16_384).fill(0x33), [], 'public')
  const left = await cas.put(utf8('left'), [shared], 'public')
  const right = await cas.put(utf8('right'), [shared], 'public')
  const rootHash = await cas.put(utf8('root'), [left, right].sort(), 'public')
  const reads = new Map()
  let walks = 0
  const counted = new Proxy(cas, {
    // The wrappers below forward whatever arguments the store's methods take
    get(/** @type {any} */ target, prop) {
      if (prop === 'reachable') return (...args) => { walks++; return target.reachable(...args) }
      if (prop === 'exportOwnBodies') {
        return async (roots, ...rest) => {
          const out = await target.exportOwnBodies(roots, ...rest)
          if (out) for (const item of out) reads.set(item.hash, (reads.get(item.hash) ?? 0) + 1)
          return out
        }
      }
      if (prop === 'getTransferBodies') {
        return (hashes, ...rest) => {
          for (const hash of hashes) reads.set(hash, (reads.get(hash) ?? 0) + 1)
          return target.getTransferBodies(hashes, ...rest)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const root = { ref: `cas:sha256-${rootHash}`, image: `cas:sha256-${left}`, jobs: {}, exceptions: null, builds: [] }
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
  const at = minutesAgo => new Date(Date.now() - minutesAgo * 60_000)
  const pack = (key, size, minutesAgo) => {
    const file = join(dir, `${key.repeat(64)}.cimg`)
    writeFileSync(file, new Uint8Array(size), { mode: 0o600 })
    utimesSync(file, at(minutesAgo), at(minutesAgo))
    return file
  }
  const names = () => readdirSync(dir).sort()
  // The pack just written stays even when it alone is over the budget
  const only = pack('0', 100, 0)
  const removed = pruneImageCache(dir, { maxBytes: 10, keep: only })
  assert.ok(existsSync(only), 'the pack just written is never evicted')
  assert.deepEqual(removed, [])
  rmSync(only)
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
  // Over the budget with the pack just written alone: every other pack goes
  assert.deepEqual(pruneImageCache(dir, { maxBytes: 50, keep: d }), [`${'c'.repeat(64)}.cimg`])
  assert.ok(existsSync(d))

  // A real pack: a hit marks it as used, so a newer unused pack goes before it
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const leaf = await cas.put(new TextEncoder().encode('leaf'), [], 'public')
  const rootHash = await cas.put(new TextEncoder().encode('root'), [leaf], 'public')
  const root = { ref: `cas:sha256-${rootHash}`, image: `cas:sha256-${leaf}`, jobs: {}, exceptions: null, builds: [] }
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

  assert.equal(imageCacheMaxBytes({}), 8 * 1024 ** 3)
  assert.equal(imageCacheMaxBytes({ CHRONOLOG_IMAGE_CACHE_MAX_BYTES: '1000' }), 1000)
  assert.equal(imageCacheMaxBytes({ CHRONOLOG_IMAGE_CACHE_MAX_BYTES: '-1' }), 8 * 1024 ** 3, 'a budget that is not a byte count is ignored')
})

test('runOnOs submits a writing command at once and its write signs the run alone; a read-only one stays a simulation', async t => {
  // The classifier decides only where a run starts (never what it may write)
  for (const cmd of ['ls -la /mnt', 'cat /mnt/out.txt', 'git status', 'echo ok > /dev/null', 'grep -r x /mnt 2>&1 | wc -l', 'find /mnt -name "*.txt"',
    'cat /mnt/a | sort -rn | uniq -c | head -n 2']) {
    assert.equal(likelyReadOnlyShellCommand(cmd), true, cmd)
  }
  for (const cmd of ['echo hi > /mnt/out.txt', 'mkdir -p /mnt/work', 'git commit -m "init"', 'sed -i s/a/b/ /mnt/f', 'cat a >> b',
    'find /mnt -delete', 'ls $(touch /mnt/x)', 'sort -o /mnt/f /mnt/f', 'sort -uo /mnt/f /mnt/f', 'sort --output=/mnt/f /mnt/f', 'uniq /mnt/a /mnt/b',
    'sqlite3 /db/main.sqlite "INSERT INTO t VALUES (1)"', 'python3 -c "print(1)"', '']) {
    assert.equal(likelyReadOnlyShellCommand(cmd), false, cmd)
  }
  assert.equal(likelyReadOnlyShellCommand(null, ['rg', 'pattern', '/mnt']), true)
  assert.equal(likelyReadOnlyShellCommand(null, ['rm', '-rf', '/mnt/tmp']), false)

  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, {
    creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  await createOs(app, { name: 'dev', packages: {} })

  // Invalid ephemeral value is rejected before running
  await assert.rejects(
    () => runOnOs(app, { name: 'dev', cmd: 'echo hi', ephemeral: /** @type {any} refused */ ('bogus') }),
    /OS_EPHEMERAL_INVALID/,
    'OS_EPHEMERAL_INVALID',
  )

  // A writing command is submitted at once: its local fold is the result, and the drive write
  // applies right after the run (a derived apply) although the write signed no vfs part
  const write = await runOnOs(app, { name: 'dev', cmd: 'echo first-ok > /mnt/first.txt', operationId: 'os.first' })
  assert.equal(write.ephemeral, false)
  assert.equal(write.modified, true)
  assert.equal(write.result?.exitCode, 0)
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/first.txt', encoding: 'utf8' } }))?.text, 'first-ok\n',
    'the drive write applies right after the run')
  assert.equal((await app.query('os/dev', { query: 'result', operationId: 'os.first' }))?.operationId, 'os.first')

  const read = await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/first.txt' })
  assert.equal(read.ephemeral, true, 'a run that wrote nothing is never logged, whatever an earlier one staged')
  assert.equal(read.modified, false)
  assert.equal(read.result?.stdout, 'first-ok\n')
  // Never logged: no result under its id
  assert.equal(await app.query('os/dev', { query: 'result', operationId: read.operationId }), null)

  // `never` submits even a read-only command, and the drive is not applied: the run wrote no file
  const logged = await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/first.txt', ephemeral: 'never' })
  assert.equal(logged.ephemeral, false)
  assert.equal(logged.result?.stdout, 'first-ok\n')

  // `applyDrive: false` leaves the drive as it was; the result still names what the run wrote
  const kept = await (await app.submit({ operationId: 'os.kept', updates: [{ topic: 'os/dev', command: 'run',
    input: { command: { cmd: 'echo kept > /mnt/kept.txt' }, applyDrive: false } }] })).materialized()
  assert.equal(kept.outcome, 'accepted', kept.rejectionCode ?? undefined)
  const keptResult = await app.query('os/dev', { query: 'result', operationId: 'os.kept' })
  assert.equal(keptResult?.result?.exitCode, 0)
  assert.ok(keptResult.wrote.some(p => p.endsWith('kept.txt')), 'the run wrote the file')
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/kept.txt', encoding: 'utf8' } }).catch(() => null))?.text, undefined,
    'applyDrive: false leaves the drive')
  // The nearest applied case: the same command without it writes the file
  await runOnOs(app, { name: 'dev', cmd: 'echo kept > /mnt/kept.txt' })
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/kept.txt', encoding: 'utf8' } }))?.text, 'kept\n')
})

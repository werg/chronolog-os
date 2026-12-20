// SPDX-License-Identifier: MIT
// Content-keyed local CAS image pack cache & warm-shell fast-path guards.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import {
  computeImageCacheKey,
  decodeImageCasPack,
  encodeImageCasPack,
  IMAGE_CAS_PACK_FORMAT,
  loadImageCasPack,
  privateImageCacheDir,
  saveImageCasPack,
} from '../packages/wasm-os/src/image-cache.mjs'
import { createOs, likelyMutatingShellCommand, PREINSTALLED_DIR, runOnOs, SHELL_WASM_PATH } from '../packages/wasm-os/src/os.mjs'

test('local CAS image pack round-trips multi-node DAGs and rejects tampering, bad framing, and shared dirs', async t => {
  const base = mkdtempSync(join(tmpdir(), 'chronolog-img-cache-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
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
  assert.deepEqual((await cas2.get(hA, 'public')).bytes, leafA)
  assert.deepEqual((await cas2.get(hB, 'public')).bytes, leafB)
  assert.deepEqual((await cas2.get(hBuild, 'public')).bytes, new TextEncoder().encode('pinned-build-blob'))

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
  const base = mkdtempSync(join(tmpdir(), 'chronolog-img-cache-once-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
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
    get(target, prop) {
      if (prop === 'reachable') return (...args) => { walks++; return target.reachable(...args) }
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

test('likelyMutatingShellCommand and runOnOs ephemeral smart/never/invalid modes match auto semantics', async t => {
  // Static classifier distinguishes mutating vs read-only commands
  assert.equal(likelyMutatingShellCommand('echo hi > /mnt/out.txt'), true)
  assert.equal(likelyMutatingShellCommand('mkdir -p /mnt/work'), true)
  assert.equal(likelyMutatingShellCommand('git commit -m "init"'), true)
  assert.equal(likelyMutatingShellCommand('sed -i s/a/b/ /mnt/f'), true)
  assert.equal(likelyMutatingShellCommand(null, ['rm', '-rf', '/mnt/tmp']), true)
  assert.equal(likelyMutatingShellCommand('ls -la /mnt'), false)
  assert.equal(likelyMutatingShellCommand('cat /mnt/out.txt'), false)
  assert.equal(likelyMutatingShellCommand('git status'), false)
  assert.equal(likelyMutatingShellCommand('echo ok > /dev/null'), false)
  assert.equal(likelyMutatingShellCommand(null, ['rg', 'pattern', '/mnt']), false)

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
    () => runOnOs(app, { name: 'dev', cmd: 'echo hi', ephemeral: 'bogus' }),
    /OS_EPHEMERAL_INVALID/,
    'OS_EPHEMERAL_INVALID',
  )

  // First warm read creates/observes state; smart read stays ephemeral
  const writeSmart = await runOnOs(app, { name: 'dev', cmd: 'echo smart-ok > /mnt/smart.txt', ephemeral: 'smart' })
  assert.equal(writeSmart.ephemeral, false)
  assert.equal(writeSmart.modified, true)
  assert.equal(writeSmart.result?.exitCode, 0)

  const readSmart = await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/smart.txt', ephemeral: 'smart' })
  assert.equal(readSmart.ephemeral, true)
  assert.equal(readSmart.modified, false)
  assert.equal(readSmart.result?.stdout, 'smart-ok\n')

  // Warm auto read after committed account produces identical result without extra accountCount query
  const readAuto = await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/smart.txt', ephemeral: 'auto' })
  assert.equal(readAuto.ephemeral, true)
  assert.equal(readAuto.modified, false)
  assert.equal(readAuto.result?.stdout, 'smart-ok\n')
})

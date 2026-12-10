import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeUtf8, utf8 } from '../packages/os-runtime/src/bytes.mjs'
import { decodeP9Message, encodeP9Message, P9_ERRNO, P9_TYPE } from '../packages/virtio-9p/src/protocol.mjs'
import { MicroNixLayerRegistry } from '../packages/virtio-9p/src/micro-nix.mjs'
import { Virtio9pVfsBridge } from '../packages/virtio-9p/src/bridge.mjs'
import { createOsTestSession } from './helpers.mjs'

async function call9p(bridge, msg) {
  return decodeP9Message(await bridge.handleFrame(encodeP9Message(msg)))
}

test('9P2000.L over chronolog/vfs supports coherent RW, read-only micro-Nix CAS layers (EROFS), and basedOnReads stale-read rejection', async () => {
  const { app } = await createOsTestSession()
  const layers = new MicroNixLayerRegistry()
  const layer = await layers.addLayer(app.cas, {
    name: 'busybox-rv64',
    version: '1.36.1',
    files: { '/bin/sh': '#!/bin/sh\necho hi\n' },
  })
  const bridge = new Virtio9pVfsBridge({ app, vfsTopic: 'vfs', layers, batchWrites: false, conflictPolicy: 'strict' })

  try {
    // 1. Negotiate 9P2000.L & attach root fid=1
    const rver = await call9p(bridge, { type: P9_TYPE.Tversion, tag: 1, msize: 65536, version: '9P2000.L' })
    assert.equal(rver.type, P9_TYPE.Rversion)
    assert.equal(rver.version, '9P2000.L')

    const ratt = await call9p(bridge, { type: P9_TYPE.Tattach, tag: 2, fid: 1 })
    assert.equal(ratt.type, P9_TYPE.Rattach)

    // 2. Read immutable file from declarative micro-Nix CAS layer (`/usr/bin/sh`)
    const rw1 = await call9p(bridge, { type: P9_TYPE.Twalk, tag: 3, fid: 1, newfid: 2, wnames: ['usr', 'bin', 'sh'] })
    assert.equal(rw1.type, P9_TYPE.Rwalk)
    assert.equal(rw1.qids.length, 3)

    const ropen = await call9p(bridge, { type: P9_TYPE.Tlopen, tag: 4, fid: 2, flags: 0 })
    assert.equal(ropen.type, P9_TYPE.Rlopen)

    const rread = await call9p(bridge, { type: P9_TYPE.Tread, tag: 5, fid: 2, offset: 0n, count: 64 })
    assert.equal(rread.type, P9_TYPE.Rread)
    assert.equal(decodeUtf8(rread.data), '#!/bin/sh\necho hi\n')

    // Attempt to overwrite read-only micro-Nix layer MUST return EROFS!
    const rro = await call9p(bridge, { type: P9_TYPE.Twrite, tag: 6, fid: 2, offset: 0n, data: utf8('pwn') })
    assert.equal(rro.type, P9_TYPE.Rlerror)
    assert.equal(rro.ecode, P9_ERRNO.EROFS)
    await call9p(bridge, { type: P9_TYPE.Tclunk, tag: 7, fid: 2 })

    // 3. Create writable directory & file in `chronolog/vfs` via 9P2000.L
    const rmk = await call9p(bridge, { type: P9_TYPE.Tmkdir, tag: 8, dfid: 1, name: 'work', mode: 0o755 })
    assert.equal(rmk.type, P9_TYPE.Rmkdir)
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 9, fid: 1, newfid: 3, wnames: ['work'] })
    const rcr = await call9p(bridge, { type: P9_TYPE.Tlcreate, tag: 10, fid: 3, name: 'note.txt', mode: 0o644 })
    assert.equal(rcr.type, P9_TYPE.Rlcreate)

    const rwr = await call9p(bridge, { type: P9_TYPE.Twrite, tag: 11, fid: 3, offset: 0n, data: utf8('hello 9p vfs') })
    assert.equal(rwr.type, P9_TYPE.Rwrite)
    assert.equal(rwr.count, 12)

    // Read back coherently (`cache=none` -> immediate visibility + records basedOnReads!)
    const rrd2 = await call9p(bridge, { type: P9_TYPE.Tread, tag: 12, fid: 3, offset: 0n, count: 64 })
    assert.equal(decodeUtf8(rrd2.data), 'hello 9p vfs')
    assert.ok(typeof bridge.basedOnReads['/work/note.txt'] === 'string')

    // Concurrent external modification to `/work/note.txt` invalidates bridge's `basedOnReads` -> EIO (`vfs:stale_read`)!
    await app.submit({ updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/work/note.txt', text: 'EXTERNAL_RACE' } } }] })
    await app.sync()
    const rstale = await call9p(bridge, { type: P9_TYPE.Twrite, tag: 13, fid: 3, offset: 0n, data: utf8('stale overwrite') })
    assert.equal(rstale.type, P9_TYPE.Rlerror)
    assert.equal(rstale.ecode, P9_ERRNO.EIO)
    assert.ok(layer.storePrefix.startsWith('/nix/store/'))
  } finally {
    await app.close()
  }
})

test('a request that fails host-side answers the guest EIO and reports the cause, never throwing', async () => {
  const { app } = await createOsTestSession()
  let broken = false
  const failing = new Proxy(app, {
    get(target, key) {
      if (key === 'readView' && broken) return async () => { throw new Error('MISSING_DEPENDENCY:cas/feed') }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const bridge = new Virtio9pVfsBridge({ app: failing, vfsTopic: 'vfs', batchWrites: false })
  const reported = []
  bridge.onError = (error, req) => reported.push([error.message, req.type])
  await call9p(bridge, { type: P9_TYPE.Tversion, tag: 1, msize: 65536, version: '9P2000.L' })
  assert.equal((await call9p(bridge, { type: P9_TYPE.Tattach, tag: 2, fid: 1 })).type, P9_TYPE.Rattach)
  // the log's state now names a node the store lacks
  broken = true
  const rwalk = await call9p(bridge, { type: P9_TYPE.Twalk, tag: 3, fid: 1, newfid: 2, wnames: ['hello.txt'] })
  assert.equal(rwalk.type, P9_TYPE.Rlerror)
  assert.equal(rwalk.tag, 3)
  assert.equal(rwalk.ecode, P9_ERRNO.EIO)
  assert.deepEqual(reported, [['MISSING_DEPENDENCY:cas/feed', P9_TYPE.Twalk]])
  assert.equal(bridge.lastError.message, 'MISSING_DEPENDENCY:cas/feed')
  await app.close?.()
})

test('with drive homes, the guest sees each home as its user\'s under its stored modes, the rest open to all', async () => {
  const { app } = await createOsTestSession()
  const homes = new Map([['ada', 1001]])
  const bridge = new Virtio9pVfsBridge({ app, vfsTopic: 'vfs', batchWrites: false, homes: () => homes })
  try {
    await app.submit({ updates: [
      { topic: 'vfs', input: { command: 'mkdir', arguments: { path: '/home/ada', mode: 0o755 } } },
      { topic: 'vfs', input: { command: 'mkdir', arguments: { path: '/home/bob', mode: 0o755 } } },
      { topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/home/ada/notes', text: 'mine', mode: 0o644 } } },
      { topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/shared/x', text: 'ours', mode: 0o644 } } },
    ] })
    await app.sync()
    await call9p(bridge, { type: P9_TYPE.Tversion, tag: 1, msize: 65536, version: '9P2000.L' })
    await call9p(bridge, { type: P9_TYPE.Tattach, tag: 2, fid: 1 })
    let fid = 10
    const attr = async path => {
      const f = fid++
      await call9p(bridge, { type: P9_TYPE.Twalk, tag: 3, fid: 1, newfid: f, wnames: path.split('/').filter(Boolean) })
      const r = await call9p(bridge, { type: P9_TYPE.Tgetattr, tag: 4, fid: f })
      return { uid: r.uid, gid: r.gid, mode: r.mode & 0o7777 }
    }
    assert.deepEqual(await attr('/home'), { uid: 0, gid: 0, mode: 0o755 })
    assert.deepEqual(await attr('/home/ada'), { uid: 1001, gid: 1000, mode: 0o755 })
    assert.deepEqual(await attr('/home/ada/notes'), { uid: 1001, gid: 1000, mode: 0o644 })
    // A home nobody has is root's; outside the homes, everyone writes
    assert.deepEqual(await attr('/home/bob'), { uid: 0, gid: 0, mode: 0o755 })
    assert.deepEqual(await attr('/shared/x'), { uid: 0, gid: 0, mode: 0o666 })
    // A user who arrives later owns their home from then on
    homes.set('bob', 1002)
    assert.equal((await attr('/home/bob')).uid, 1002)
  } finally {
    await app.close()
  }
})

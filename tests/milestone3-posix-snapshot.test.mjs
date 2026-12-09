import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyMLDSA65Sync } from '@chronolog/crypto'
import { decodeUtf8, hexToBytes, utf8 } from '../packages/os-runtime/src/bytes.mjs'
import { decodeP9Message, encodeP9Message, P9_ERRNO, P9_TYPE } from '../packages/virtio-9p/src/protocol.mjs'
import { Virtio9pVfsBridge } from '../packages/virtio-9p/src/bridge.mjs'
import {
  PersistentNativeRiscvJet,
  restoreMachineCheckpoint,
  saveMachineCheckpoint,
} from '../packages/riscv-core/ts/index.mjs'
import { createOsTestSession } from './helpers.mjs'
import { bindGuestEffects } from '../packages/os-runtime/src/effects.mjs'

async function call9p(bridge, msg) {
  return decodeP9Message(await bridge.handleFrame(encodeP9Message(msg)))
}

test('Milestone 3: batched 9P overlay, full POSIX ops, open-unlinked inodes, and mid-open-fd MachineCheckpoint restore', async () => {
  const { app } = await createOsTestSession()
  const bridge = new Virtio9pVfsBridge({ app, vfsTopic: 'vfs', batchWrites: true })

  try {
    await call9p(bridge, { type: P9_TYPE.Tversion, tag: 1, msize: 65536, version: '9P2000.L' })
    await call9p(bridge, { type: P9_TYPE.Tattach, tag: 2, fid: 1 })

    // 1. Batched per-quantum writes: 50 Twrite frames -> ZERO Chronolog commits until Tfsync -> ONE atomic flush!
    assert.equal((await call9p(bridge, { type: P9_TYPE.Tmkdir, tag: 3, dfid: 1, name: 'batch', mode: 0o755 })).type, P9_TYPE.Rmkdir)
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 4, fid: 1, newfid: 10, wnames: ['batch'] })
    await call9p(bridge, { type: P9_TYPE.Tlcreate, tag: 5, fid: 10, name: 'stream.log', mode: 0o644 })

    let offset = 0n
    for (let i = 0; i < 50; i++) {
      const line = utf8(`line-${String(i).padStart(2, '0')}\n`)
      const rw = await call9p(bridge, { type: P9_TYPE.Twrite, tag: 10 + i, fid: 10, offset, data: line })
      assert.equal(rw.type, P9_TYPE.Rwrite)
      offset += BigInt(line.byteLength)
    }
    assert.equal(bridge.flushCount, 0, '50 Twrites should stay buffered in per-quantum overlay')
    assert.ok(bridge.dirtyCount >= 2)

    // Coherent read BEFORE flush sees all 50 staged lines immediately!
    const preRead = await call9p(bridge, { type: P9_TYPE.Tread, tag: 70, fid: 10, offset: 0n, count: 4096 })
    assert.equal(decodeUtf8(preRead.data).split('\n').filter(Boolean).length, 50)

    // Single Tfsync flushes all 50 writes + mkdir as ONE atomic Chronolog transaction!
    assert.equal((await call9p(bridge, { type: P9_TYPE.Tfsync, tag: 71, fid: 10, datasync: 0 })).type, P9_TYPE.Rfsync)
    assert.equal(bridge.flushCount, 1)
    assert.equal(bridge.dirtyCount, 0)

    // 2. Full POSIX ops: Tsymlink + Treadlink, Tlink, Trenameat, Tlock/Tgetlock
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 72, fid: 1, newfid: 11, wnames: ['batch'] })
    assert.equal((await call9p(bridge, { type: P9_TYPE.Tsymlink, tag: 73, fid: 11, name: 'latest.lnk', symtgt: '/batch/stream.log' })).type, P9_TYPE.Rsymlink)
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 74, fid: 11, newfid: 12, wnames: ['latest.lnk'] })
    const rlink = await call9p(bridge, { type: P9_TYPE.Treadlink, tag: 75, fid: 12 })
    assert.equal(rlink.target, '/batch/stream.log')

    // Hard link (`Tlink`)
    assert.equal((await call9p(bridge, { type: P9_TYPE.Tlink, tag: 76, dfid: 11, fid: 10, name: 'copy.log' })).type, P9_TYPE.Rlink)
    // Rename (`Trenameat`) while fid=10 is still open!
    assert.equal((await call9p(bridge, { type: P9_TYPE.Trenameat, tag: 77, olddirfid: 11, oldname: 'stream.log', newdirfid: 11, newname: 'renamed.log' })).type, P9_TYPE.Rrenameat)
    // POSIX advisory lock conflict & release (`Tlock` / `Tgetlock`)
    const lk1 = await call9p(bridge, { type: P9_TYPE.Tlock, tag: 78, fid: 10, lockType: 1, procId: 100, clientId: 'p1' })
    assert.equal(lk1.status, 0)
    const lk2 = await call9p(bridge, { type: P9_TYPE.Tlock, tag: 79, fid: 10, lockType: 1, procId: 200, clientId: 'p2' })
    assert.equal(lk2.status, 1, 'second process WRLCK must be blocked')
    const glk = await call9p(bridge, { type: P9_TYPE.Tgetlock, tag: 80, fid: 10, lockType: 1, procId: 200, clientId: 'p2' })
    assert.equal(glk.procId, 100)
    assert.equal((await call9p(bridge, { type: P9_TYPE.Tlock, tag: 81, fid: 10, lockType: 2, procId: 100, clientId: 'p1' })).status, 0)

    // 3. Open-unlinked inode retention (`Tunlinkat` while fid=20 is open!)
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 82, fid: 1, newfid: 20, wnames: ['batch'] })
    await call9p(bridge, { type: P9_TYPE.Tlcreate, tag: 83, fid: 20, name: 'ephem.tmp', mode: 0o600 })
    await call9p(bridge, { type: P9_TYPE.Twrite, tag: 84, fid: 20, offset: 0n, data: utf8('secret-temp-data') })
    // Unlink while fid=20 is open!
    assert.equal((await call9p(bridge, { type: P9_TYPE.Tunlinkat, tag: 85, dfid: 11, name: 'ephem.tmp', flags: 0 })).type, P9_TYPE.Runlinkat)
    // Walking by name now returns ENOENT...
    const gone = await call9p(bridge, { type: P9_TYPE.Twalk, tag: 86, fid: 11, newfid: 21, wnames: ['ephem.tmp'] })
    assert.equal(gone.type, P9_TYPE.Rlerror)
    assert.equal(gone.ecode, P9_ERRNO.ENOENT)
    // ...but reading & writing on the still-open fid=20 works!
    const orphanRead = await call9p(bridge, { type: P9_TYPE.Tread, tag: 87, fid: 20, offset: 0n, count: 64 })
    assert.equal(decodeUtf8(orphanRead.data), 'secret-temp-data')

    // 4. Unified `MachineCheckpoint` mid-open-fd + mid-unlinked-orphan snapshot & fresh-host restore!
    const jet1 = new PersistentNativeRiscvJet()
    let checkpointRoot
    try {
      await jet1.init({ ramSize: 4 * 1024 * 1024 })
      // Write a sentinel into RAM & step 10 cycles so we get a real `CRVSNP04` snapshot + `ramRoot`
      await jet1.loadMem(0x8000_0000n, new Uint8Array([0x13, 0x00, 0x00, 0x00, 0x6f, 0x00, 0x00, 0x00])) // nop; j .
      const step1 = await jet1.step({ maxCycles: 10, cas: app.cas })
      assert.equal(decodeUtf8(step1.snapshot.subarray(0, 8)), 'CRVSNP05')

      const saved = await saveMachineCheckpoint({
        cas: app.cas,
        deviceSnapBytes: step1.snapshot,
        ramRoot: step1.ramRoot,
        ramSize: 4 * 1024 * 1024,
        bridge,
      })
      checkpointRoot = saved.checkpointRoot
    } finally {
      jet1.close()
    }

    // Restore on a BRAND NEW jet + BRAND NEW `Virtio9pVfsBridge` instance!
    const jet2 = new PersistentNativeRiscvJet()
    const bridge2 = new Virtio9pVfsBridge({ app, vfsTopic: 'vfs', batchWrites: true })
    try {
      await restoreMachineCheckpoint({ cas: app.cas, checkpointRoot, jet: jet2, bridge: bridge2 })
      // Both open fid=10 (renamed file) AND open-unlinked orphan fid=20 STILL WORK without ENOENT!
      const r10 = await call9p(bridge2, { type: P9_TYPE.Tread, tag: 90, fid: 10, offset: 0n, count: 16 })
      assert.equal(decodeUtf8(r10.data), 'line-00\nline-01\n')
      const r20 = await call9p(bridge2, { type: P9_TYPE.Tread, tag: 91, fid: 20, offset: 0n, count: 64 })
      assert.equal(decodeUtf8(r20.data), 'secret-temp-data')
      // Clunk orphan releases it cleanly; flush commits renamed file & symlink
      await call9p(bridge2, { type: P9_TYPE.Tclunk, tag: 92, fid: 20 })
      const fl = await bridge2.flush()
      assert.equal(fl.ok, true)
    } finally {
      jet2.close()
    }
  } finally {
    await app.close()
  }
})

test('Milestone 3: Plan 9 /chronolog synthetic control tree (utc, intent, ML-DSA-65 secrets/sign proxy, effects/submit, log/query, proc/spawn)', async () => {
  const { app } = await createOsTestSession()
  await bindGuestEffects(app, { destinations: ['webhook://deploy'] })
  const spawned = []
  const bridge = new Virtio9pVfsBridge({
    app,
    vfsTopic: 'vfs',
    now: () => 1_765_000_000_000,
    intentId: 'intent-test-42',
    onSpawnChild: req => { spawned.push(req); return { ok: true, spawnedPid: req.pid } },
  })

  try {
    await call9p(bridge, { type: P9_TYPE.Tversion, tag: 1, msize: 65536, version: '9P2000.L' })
    await call9p(bridge, { type: P9_TYPE.Tattach, tag: 2, fid: 1 })

    // 1. `/chronolog/utc` external UTC wall clock
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 3, fid: 1, newfid: 2, wnames: ['chronolog', 'utc'] })
    await call9p(bridge, { type: P9_TYPE.Tlopen, tag: 4, fid: 2, flags: 0 })
    const utcRead = await call9p(bridge, { type: P9_TYPE.Tread, tag: 5, fid: 2, offset: 0n, count: 128 })
    assert.ok(decodeUtf8(utcRead.data).startsWith('1765000000 2025-12-06'))

    // 2. `/chronolog/intent`
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 6, fid: 1, newfid: 3, wnames: ['chronolog', 'intent'] })
    const intentJson = JSON.parse(decodeUtf8((await call9p(bridge, { type: P9_TYPE.Tread, tag: 7, fid: 3, offset: 0n, count: 512 })).data))
    assert.equal(intentJson.intentId, 'intent-test-42')
    assert.equal(intentJson.logId, app.logId)

    // 3. `/chronolog/secrets/sign` — host-mediated ML-DSA-65 signing (private key NEVER enters VM RAM!)
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 8, fid: 1, newfid: 4, wnames: ['chronolog', 'secrets', 'sign'] })
    const signReq = utf8(JSON.stringify({ message: 'approve-deploy-v9', purpose: 'ci-attest' }))
    assert.equal((await call9p(bridge, { type: P9_TYPE.Twrite, tag: 9, fid: 4, offset: 0n, data: signReq })).type, P9_TYPE.Rwrite)
    const signResp = JSON.parse(decodeUtf8((await call9p(bridge, { type: P9_TYPE.Tread, tag: 10, fid: 4, offset: 0n, count: 16384 })).data))
    assert.equal(signResp.ok, true)
    assert.equal(signResp.algorithm, 'ml-dsa-65')
    assert.equal(signResp.publicKeyHex, app.publicKeyHex)
    const framed = utf8('chronolog/guest-sign/v1:ci-attest:approve-deploy-v9')
    assert.equal(verifyMLDSA65Sync(hexToBytes(signResp.publicKeyHex), framed, hexToBytes(signResp.signatureHex)), true)

    // 4. `/chronolog/proc/spawn`
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 11, fid: 1, newfid: 5, wnames: ['chronolog', 'proc', 'spawn'] })
    await call9p(bridge, { type: P9_TYPE.Twrite, tag: 12, fid: 5, offset: 0n, data: utf8(JSON.stringify({ pid: 'child-1' })) })
    const spawnResp = JSON.parse(decodeUtf8((await call9p(bridge, { type: P9_TYPE.Tread, tag: 13, fid: 5, offset: 0n, count: 256 })).data))
    assert.equal(spawnResp.ok, true)
    assert.equal(spawned[0].pid, 'child-1')

    // 5. `/chronolog/effects/submit` (stages a file, submits effect -> flushes atomically & produces verified release!)
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 14, fid: 1, newfid: 6, wnames: [] })
    await call9p(bridge, { type: P9_TYPE.Tlcreate, tag: 15, fid: 6, name: 'artifact.txt', mode: 0o644 })
    await call9p(bridge, { type: P9_TYPE.Twrite, tag: 16, fid: 6, offset: 0n, data: utf8('build-ok') })

    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 17, fid: 1, newfid: 7, wnames: ['chronolog', 'effects', 'submit'] })
    await call9p(bridge, {
      type: P9_TYPE.Twrite,
      tag: 18,
      fid: 7,
      offset: 0n,
      data: utf8(JSON.stringify({ destination: 'webhook://deploy', payload: { file: '/artifact.txt' } })),
    })
    const fxResp = JSON.parse(decodeUtf8((await call9p(bridge, { type: P9_TYPE.Tread, tag: 19, fid: 7, offset: 0n, count: 1024 })).data))
    assert.equal(fxResp.ok, true, JSON.stringify(fxResp))
    assert.equal(fxResp.kind, 'released')
    assert.ok(typeof fxResp.releaseId === 'string' && fxResp.releaseId.length === 64)
    const released = await app.effects().release(fxResp.effectId)
    assert.equal(released.kind, 'released')
    assert.deepEqual(released.release.record.payload, { file: '/artifact.txt' })
    assert.equal(released.release.record.destination, 'webhook://deploy')

    // An effect to a destination the owner did not bind is refused by the sealed program
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 40, fid: 1, newfid: 9, wnames: ['chronolog', 'effects', 'submit'] })
    await call9p(bridge, { type: P9_TYPE.Twrite, tag: 41, fid: 9, offset: 0n, data: utf8(JSON.stringify({ destination: 'webhook://elsewhere', payload: 1 })) })
    const refused = JSON.parse(decodeUtf8((await call9p(bridge, { type: P9_TYPE.Tread, tag: 42, fid: 9, offset: 0n, count: 1024 })).data))
    assert.equal(refused.ok, false, JSON.stringify(refused))
    assert.equal(refused.code, 'fx:release_refused')

    // 6. `/chronolog/log/query`
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 20, fid: 1, newfid: 8, wnames: ['chronolog', 'log', 'query'] })
    await call9p(bridge, {
      type: P9_TYPE.Twrite,
      tag: 21,
      fid: 8,
      offset: 0n,
      data: utf8(JSON.stringify({ topic: 'vfs', query: { query: 'stat', arguments: { path: '/artifact.txt' } } })),
    })
    const qResp = JSON.parse(decodeUtf8((await call9p(bridge, { type: P9_TYPE.Tread, tag: 22, fid: 8, offset: 0n, count: 16384 })).data))
    assert.equal(qResp.ok, true)
    assert.equal(qResp.value.size, 8)
  } finally {
    await app.close()
  }
})

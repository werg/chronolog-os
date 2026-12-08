import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { verifyMLDSA65Sync } from '@chronolog/crypto'
import { decodeUtf8, hexToBytes, utf8 } from '../packages/os-runtime/src/bytes.mjs'
import {
  PersistentNativeRiscvJet,
  restoreMachineCheckpoint,
  saveMachineCheckpoint,
} from '../packages/riscv-core/ts/index.mjs'
import { Virtio9pVfsBridge } from '../packages/virtio-9p/src/bridge.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const ALPINE_INITRD = resolve(LINUX_DIR, 'alpine-riscv64-initramfs.cpio')
const HAS_ALPINE =
  existsSync(resolve(LINUX_DIR, 'fw_jump.bin')) &&
  existsSync(resolve(LINUX_DIR, 'Image')) &&
  existsSync(ALPINE_INITRD)

async function pumpUntil(jet, bridge, predicate, { uartInput = null, maxSteps = 500, stepCycles = 5_000_000 } = {}) {
  let out = ''
  let pendingInput = uartInput ? utf8(uartInput) : new Uint8Array(0)
  let lastRes = null
  let ninepOps = 0
  for (let i = 0; i < maxSteps && ninepOps < 5000; ) {
    let advanceMtime = 0n
    if (lastRes && lastRes.stop.kind === 'wfi') {
      advanceMtime = lastRes.stop.wakeAtMtime && lastRes.stop.wakeAtMtime > lastRes.mtime
        ? lastRes.stop.wakeAtMtime
        : lastRes.mtime + 50_000n
    }
    const res = await jet.step({
      maxCycles: stepCycles,
      advanceMtime,
      uartInput: pendingInput,
    })
    pendingInput = new Uint8Array(0)
    lastRes = res
    if (res.uartOut.byteLength > 0) {
      out += decodeUtf8(res.uartOut)
    }
    if (res.stop.kind === 'virtioMmio9p') {
      ninepOps += 1
      const reqBytes = await jet.readMmio9pRequest()
      const respBytes = await bridge.handleFrame(reqBytes)
      await jet.complete9p(respBytes)
      lastRes = null
      continue
    }
    i += 1
    if (res.stop.kind === 'wfi' && bridge.dirtyCount > 0) {
      await bridge.flush()
    }
    if (predicate(out, res)) {
      if (bridge.dirtyCount > 0) await bridge.flush()
      return { out, res }
    }
    if (res.stop.kind === 'halted' || res.stop.kind === 'fatal') {
      return { out, res }
    }
  }
  return { out, res: lastRes }
}

test('Milestone 5: Full upstream Alpine 3.21 riscv64 Linux runs python3, sqlite3, git, jq, /chronolog/secrets/sign over live 9P2000.L + captures instant Golden WFI CAS Snapshot', { skip: !HAS_ALPINE }, async () => {
  const { app } = await createOsTestSession()
  const bridge = new Virtio9pVfsBridge({
    app,
    vfsTopic: 'vfs',
    batchWrites: true,
    now: () => 1_765_123_456_000,
    intentId: 'alpine-e2e-intent',
  })
  const jet = new PersistentNativeRiscvJet()

  try {
    const ramSize = 256 * 1024 * 1024
    const tBoot0 = performance.now()
    await jet.init({ ramSize })
    await jet.bootLinux({
      fwJump: new Uint8Array(readFileSync(resolve(LINUX_DIR, 'fw_jump.bin'))),
      kernelImage: new Uint8Array(readFileSync(resolve(LINUX_DIR, 'Image'))),
      initrd: new Uint8Array(readFileSync(ALPINE_INITRD)),
      bootargs: 'console=ttyS0 earlycon=sbi rdinit=/init',
    })

    // 1. Cold boot full Alpine 3.21 riscv64 Linux (auto-mounts /mnt 9P2000.L + syncs UTC clock!)
    const boot = await pumpUntil(
      jet,
      bridge,
      (out, res) => out.includes('CHRONOLOG_ALPINE_READY') && res.stop.kind === 'wfi',
      { maxSteps: 800, stepCycles: 5_000_000 },
    )
    const bootMs = Math.round(performance.now() - tBoot0)
    assert.ok(boot.out.includes('CHRONOLOG_ALPINE_READY'), `Alpine failed to reach prompt: ${boot.out.slice(-400)}`)

    // 2. Capture Golden Pre-Booted WFI Snapshot in CAS (secret-free warm Alpine bash prompt!)
    const tSnap0 = performance.now()
    const snapStep = await jet.step({ maxCycles: 1, cas: app.cas })
    const saved = await saveMachineCheckpoint({
      cas: app.cas,
      deviceSnapBytes: snapStep.snapshot,
      ramRoot: snapStep.ramRoot,
      ramSize,
      bridge,
      metadata: { distro: 'alpine-3.21-riscv64', bootMs },
    })
    const snapMs = Math.round(performance.now() - tSnap0)
    assert.ok(saved.checkpointRoot.length === 64)

    // 3. Run real upstream python3, sqlite3, git, jq, and Plan 9 `chronolog` CLI inside Alpine Linux!
    const tCmd0 = performance.now()
    const runCmd = async (cmd, marker) => {
      const re = new RegExp(`(?:^|[\\r\\n])${marker}[\\r\\n]`)
      const r = await pumpUntil(
        jet,
        bridge,
        (out, res) => re.test(out) && res.stop.kind === 'wfi',
        { uartInput: `${cmd}\necho ${marker}\n`, maxSteps: 600, stepCycles: 10_000_000 },
      )
      assert.ok(re.test(r.out), `command '${cmd}' failed: ${r.out.slice(-400)}`)
      return r.out
    }

    const pyOut = await runCmd("python3 -c 'import sqlite3; c=sqlite3.connect(\":memory:\"); c.execute(\"create table t(x int)\"); c.execute(\"insert into t values (40),(2)\"); print(\"PY_SQL_SUM=\" + str(c.execute(\"select sum(x) from t\").fetchone()[0]))'", 'M_PY_DONE')
    assert.ok(pyOut.includes('PY_SQL_SUM=42'), `python3+sqlite3 failed: ${pyOut}`)

    const sqlOut = await runCmd('sqlite3 /tmp/demo.db "create table k(v text); insert into k values (\'alpine-ok\'); select v from k;"', 'M_SQL_DONE')
    assert.ok(sqlOut.includes('alpine-ok'), `sqlite3 CLI failed: ${sqlOut}`)

    const jqOut = await runCmd('echo \'{"a":1,"b":"jq-ok"}\' | jq -r .b', 'M_JQ_DONE')
    assert.ok(jqOut.includes('jq-ok'), `jq failed: ${jqOut}`)

    const gitOut = await runCmd('mkdir -p /mnt/repo && cd /mnt/repo && git init -q && git config user.name chronolog && git config user.email dev@chronolog && echo from-alpine-riscv64 > hello.txt && git add hello.txt && git commit -q -m alpine && echo GIT_HEAD=$(git rev-parse --short HEAD)', 'M_GIT_DONE')
    assert.match(gitOut, /GIT_HEAD=[0-9a-f]{7}/, `git commit on 9P Prolly VFS failed: ${gitOut}`)

    const utcOut = await runCmd('echo UTC=$(chronolog utc)', 'M_UTC_DONE')
    assert.ok(utcOut.includes('UTC=1765123456'), `chronolog utc failed: ${utcOut}`)

    const signOut = await runCmd('echo SIGN=$(chronolog sign hello-from-alpine alpine-e2e)', 'M_SIGN_DONE')
    const cmdMs = Math.round(performance.now() - tCmd0)

    const signMatch = signOut.match(/SIGN=(\{[^\n\r]+\})/)
    assert.ok(signMatch, `chronolog sign failed: ${signOut}`)
    const signJson = JSON.parse(signMatch[1])
    assert.equal(signJson.ok, true)
    assert.equal(signJson.algorithm, 'ml-dsa-65')
    assert.equal(
      verifyMLDSA65Sync(
        hexToBytes(signJson.publicKeyHex),
        utf8('chronolog/guest-sign/v1:alpine-e2e:hello-from-alpine'),
        hexToBytes(signJson.signatureHex),
      ),
      true,
    )

    // Verify file created by real `git` inside Alpine Linux is durably persisted in Chronolog Prolly VFS!
    await bridge.flush()
    const snap = await app.readView()
    try {
      const st = await snap.query('vfs', { query: 'stat', arguments: { path: '/repo/hello.txt' } })
      assert.ok(st && st.size === 20, 'hello.txt written by Alpine Linux must exist in Prolly VFS')
    } finally {
      snap.release()
    }

    // 4. Instant restore from Golden WFI Snapshot on a FRESH VM (skips OpenSBI + kernel + initramfs completely!)
    const jet2 = new PersistentNativeRiscvJet()
    const bridge2 = new Virtio9pVfsBridge({ app, vfsTopic: 'vfs', batchWrites: true })
    try {
      const tRestore0 = performance.now()
      await restoreMachineCheckpoint({ cas: app.cas, checkpointRoot: saved.checkpointRoot, jet: jet2, bridge: bridge2 })
      const ping = await pumpUntil(
        jet2,
        bridge2,
        out => out.includes('INSTANT_ALPINE_RESTORE_OK'),
        { uartInput: 'echo INSTANT_ALPINE_RESTORE_OK\n', maxSteps: 100, stepCycles: 2_000_000 },
      )
      const restoreMs = Math.round(performance.now() - tRestore0)
      assert.ok(ping.out.includes('INSTANT_ALPINE_RESTORE_OK'))
      console.log(JSON.stringify({
        alpineColdBootMs: bootMs,
        goldenSnapshotMs: snapMs,
        toolsCmdMs: cmdMs,
        instantRestoreMs: restoreMs,
        batchedFlushes: bridge.flushCount,
      }))
    } finally {
      jet2.close()
    }
  } finally {
    jet.close()
    await app.close()
  }
})

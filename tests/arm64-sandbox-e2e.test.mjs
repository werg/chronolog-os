//! AArch64 TendrilMachine E2E: real Linux 6.6.75 arm64 + Alpine 3.21 aarch64 on the deterministic
//! ARMv8 core — AF_VSOCK `exec()`, 9P Prolly VFS persistence, python3/sqlite3 userland,
//! checkpoint/rewind, hibernate/auto-wake and live `fork()` with vmgenid rotation.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ARM64 =
  existsSync(resolve(LINUX_DIR, 'Image-arm64')) && existsSync(resolve(LINUX_DIR, 'alpine-aarch64-initramfs.cpio'))

test('AArch64 Alpine: vsock exec, 9P VFS, python3/sqlite3, checkpoint/rewind, hibernate/wake, live fork', { skip: !HAS_ARM64 && 'run npm run build:linux:arm64 && npm run build:alpine:arm64' }, async () => {
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'arm64-e2e', app, arch: 'arm64' })
  let child = null
  try {
    const boot = await vm.start()
    assert.equal(boot.state, 'running')

    const r1 = await vm.exec({ cmd: 'uname -m && echo "HELLO_ARM64_VFS" > /mnt/arm64.txt && cat /mnt/arm64.txt' })
    assert.equal(r1.exitCode, 0, r1.stderr)
    assert.match(r1.stdout, /^aarch64$/m)
    assert.match(r1.stdout, /HELLO_ARM64_VFS/)
    const snap = await app.readView()
    try {
      const st = await snap.query('vfs', { query: 'stat', arguments: { path: '/arm64.txt' } })
      assert.equal(st?.size, 16, 'arm64.txt must persist in the Prolly VFS')
    } finally {
      snap.release()
    }

    const py = await vm.exec({
      argv: ['python3', '-c', 'import hashlib,math,sqlite3; c=sqlite3.connect(":memory:"); print(hashlib.sha256(b"abc").hexdigest()[:12], math.sqrt(2), c.execute("select 6*7").fetchone()[0])'],
    })
    assert.equal(py.exitCode, 0, py.stderr)
    assert.equal(py.stdout.trim(), 'ba7816bf8f01 1.4142135623730951 42')

    await vm.exec({ cmd: 'echo BEFORE > /tmp/state.txt' })
    const cp = await vm.checkpoint({ label: 'arm64-before' })
    await vm.exec({ cmd: 'echo AFTER > /tmp/state.txt' })
    await vm.rewind(cp.checkpointRoot)
    assert.equal((await vm.exec({ cmd: 'cat /tmp/state.txt' })).stdout.trim(), 'BEFORE')

    const hib = await vm.hibernate()
    assert.equal(hib.hibernated, true)
    assert.equal((await vm.exec({ cmd: 'cat /tmp/state.txt' })).stdout.trim(), 'BEFORE')

    const forked = await vm.fork({ id: 'arm64-fork', branchId: 'arm64-branch' })
    child = forked.machine
    await child.exec({ cmd: 'echo CHILD > /tmp/state.txt' })
    assert.equal((await child.exec({ cmd: 'cat /tmp/state.txt' })).stdout.trim(), 'CHILD')
    assert.equal((await vm.exec({ cmd: 'cat /tmp/state.txt' })).stdout.trim(), 'BEFORE')
    console.log(JSON.stringify({ arm64BootMs: boot.bootMs ?? boot.elapsedMs, forkMs: forked.forkMs }))
  } finally {
    await child?.close()
    await vm.close()
    await app.close()
  }
})

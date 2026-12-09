//! Large exec stdin: the host vsock mux sends RW packets bigger than Linux's 4 KiB rx buffers (the
//! device splits them) and execd reads a multi-megabyte request line without a syscall per byte.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { createOsTestSession } from './helpers.mjs'

const HAS_ALPINE = existsSync(resolve(import.meta.dirname, '../artifacts/linux/alpine-riscv64-initramfs.cpio'))

test('exec stdin of 8 KB, 1 MB and 4 MB arrives intact and leaves execd responsive', { skip: !HAS_ALPINE }, async () => {
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'exec-stdin-e2e', app })
  try {
    await vm.start()
    for (const n of [8_000, 1_000_000, 4_000_000]) {
      const data = Buffer.alloc(n)
      for (let i = 0; i < n; i++) data[i] = (i * 7 + (i >> 9)) & 0xff
      const res = await vm.exec({ argv: ['wc', '-c'], stdin: data, timeoutMs: 120_000 })
      assert.equal(res.exitCode, 0, res.stderr)
      assert.equal(res.stdout.trim(), String(n))
    }
    const sum = await vm.exec({ argv: ['python3', '-c', 'import sys,hashlib;print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())'], stdin: Buffer.from('chronolog'.repeat(100_000)) })
    assert.equal(sum.stdout.trim(), createHash('sha256').update('chronolog'.repeat(100_000)).digest('hex'))
    assert.equal((await vm.exec({ cmd: 'echo alive' })).stdout.trim(), 'alive')
  } finally {
    await vm.close()
    await app.close()
  }
})

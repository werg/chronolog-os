//! Per-user resource limits (cgroup v2): each guest user runs in /sys/fs/cgroup/chronolog-users/<user>
//! with memory, pids and cpu controllers. A user who allocates more than their share is OOM-killed
//! inside their own cgroup while the machine and other users carry on.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { createOsTestSession } from './helpers.mjs'

const HAS_ALPINE = existsSync(resolve(import.meta.dirname, '../artifacts/linux/alpine-riscv64-initramfs.cpio'))

test('User limits: each user has a cgroup; one user\'s runaway allocation is killed, others keep working', { skip: !HAS_ALPINE }, async () => {
  const { app } = await createOsTestSession()
  const vm = new TendrilMachine({ id: 'user-limits-e2e', app })
  try {
    await vm.start()
    const cg = await vm.exec({ user: 'alice', cmd: 'cat /proc/self/cgroup' })
    assert.equal(cg.stdout.trim(), '0::/chronolog-users/alice')
    assert.equal((await vm.exec({ cmd: 'cat /proc/self/cgroup' })).stdout.trim(), '0::/', 'root stays outside')

    const knobs = await vm.exec({
      cmd: 'cd /sys/fs/cgroup; cat cgroup.subtree_control chronolog-users/alice/memory.max chronolog-users/alice/pids.max chronolog-users/memory.max; grep MemTotal /proc/meminfo',
    })
    const [controllers, userMax, pidsMax, usersMax, memLine] = knobs.stdout.trim().split('\n')
    for (const c of ['cpu', 'memory', 'pids']) assert.ok(controllers.split(' ').includes(c), controllers)
    const total = Number(memLine.split(/\s+/)[1]) * 1024
    assert.ok(Math.abs(Number(userMax) - total / 2) < 4096, `alice memory.max ${userMax} vs half of ${total}`)
    assert.ok(Math.abs(Number(usersMax) - total * 0.75) < 4096, `users memory.max ${usersMax}`)
    assert.equal(pidsMax, '128')

    // alice tries to take 70% of RAM: the kernel kills her process, not the machine.
    const hog = await vm.exec({
      user: 'alice',
      argv: ['python3', '-c', `b = bytearray(${Math.floor(total * 0.7)}); print("survived")`],
      timeoutMs: 120_000,
    })
    assert.notEqual(hog.exitCode, 0)
    assert.ok(!hog.stdout.includes('survived'))
    const events = await vm.exec({ cmd: 'cat /sys/fs/cgroup/chronolog-users/alice/memory.events' })
    assert.match(events.stdout, /oom_kill [1-9]/, events.stdout)

    // bob and root are unaffected; alice herself can still work afterwards.
    assert.equal((await vm.exec({ user: 'bob', cmd: 'echo bob-ok' })).stdout.trim(), 'bob-ok')
    assert.equal((await vm.exec({ cmd: 'echo root-ok' })).stdout.trim(), 'root-ok')
    assert.equal((await vm.exec({ user: 'alice', cmd: 'echo alice-ok' })).stdout.trim(), 'alice-ok')
  } finally {
    await vm.close()
    await app.close()
  }
})

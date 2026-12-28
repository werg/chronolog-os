// SPDX-License-Identifier: MIT
// The image's shell as a job on a terminal: what somebody types stops, continues and lists its jobs as on Linux.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.ts'
import { putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { continuationProgram, openJobOs, plain } from './job-helpers.ts'
import { present } from './present.ts'

test('a shell job stops, continues and lists its jobs, and a new replica agrees', { timeout: 240_000 }, async t => {
  const g = await openJobOs(t, async cas => ({ sh: await putJobProgram(cas, continuationProgram(join(PREINSTALLED_DIR, 'jobs/sh.continuation'))) }))
  assert.equal(present(await g.exec(['sh'], 'sh-1')).waitReason, 'stdin')
  /** Type `data`, and the lines that the terminal shows for it. */
  const type = async (data: string) => plain(present(await g.settle('sh-1', await g.send('sh-1', data))).stdoutDelta).replace(/ +\n/gu, '\n')

  await type('sleep 100\r')
  assert.match(await type('\x1a'), /\[1\]\+ Stopped sleep 100\n[\s\S]*\$ $/u)
  assert.match(await type('jobs\r'), /\[1\]\+ Stopped sleep 100\n/u)
  assert.match(await type('bg\r'), /\[1\]\+ sleep 100 &\n/u)
  assert.match(await type('jobs\r'), /\[1\]\+ Running sleep 100 &\n/u)
  assert.doesNotMatch(await type('fg\r'), /\$ /u, 'the job has the terminal, so no prompt comes')
  assert.match(await type('\x03'), /\^C[\s\S]*\$ $/u)
  assert.match(await type('echo $?; fg %3\r'), /\n 130\nsh: fg: %3: no such job\n/u)

  // A stopped program keeps what it had read
  await type('cat > kept\r')
  await type('one\r')
  assert.match(await type('\x1a'), /\[1\]\+ Stopped cat > kept\n/u)
  // In the background it may not read the terminal, and stops again
  await type('bg\r')
  assert.match(await type('jobs\r'), /\[1\]\+ Stopped cat > kept\n/u)
  assert.match(await type('\x04'), /There are stopped jobs\./u)
  await type('fg\r')
  await type('two\r')
  await type('\x04')
  assert.equal((await g.file('/kept')).text, 'one\ntwo\n')

  assert.match(await type('\x04'), /exit/u)
  const exited = present(await g.proc('sh-1'))
  assert.equal(exited.exitCode, 0)

  for (const derive of ([{ policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: new Set([g.identity.id]), threshold: 1 } }] as import('./helpers.ts').DeriveOptions[])) {
    const replica = await g.open(derive)
    try {
      await replica.caughtUp()
      const restored = present(await g.proc('sh-1', replica))
      assert.deepEqual([restored.exitCode, restored.stateRoot, restored.stdout], [0, exited.stateRoot, exited.stdout])
      assert.equal((await g.file('/kept', replica)).text, 'one\ntwo\n')
    } finally {
      await replica.close()
    }
  }
})

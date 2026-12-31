// SPDX-License-Identifier: MIT
// Persistent `/tmp` (`tmpRoot`/`persistTmp` across one-shot runs & foreground jobs),
// `/dev/fd/<n>` redirections, and `prefetchOsNode`.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOs, prefetchOsNode, runOnOs } from '../packages/wasm-os/src/os.ts'
import { TOOL_JOBS } from '../packages/wasm-os/src/effect-jobs.ts'
import { putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { toolJobFiles } from '../packages/wasm-os/src/optional-artifacts.ts'
import { createOsTestSession } from './helpers.ts'
import { continuationProgram, openJobOs } from './job-helpers.ts'
import { present } from './present.ts'

test('chronolog-shell tracks renamed cwd and supports /dev/fd/<n> redirections on descriptors >= 4', async () => {
  const { app } = await createOsTestSession()
  try {
    await createOs(app, { name: 'dev', packages: {} })

    const prep = await runOnOs(app, { name: 'dev', cmd: 'mkdir -p /mnt/dir_a' })
    assert.equal(prep.result?.exitCode, 0, prep.result?.stderr)

    const renamed = await runOnOs(app, {
      name: 'dev',
      cmd: 'cd /mnt/dir_a && mv /mnt/dir_a /mnt/dir_b && pwd && echo "$PWD"',
    })
    assert.equal(renamed.result?.exitCode, 0, renamed.result?.stderr)
    assert.equal(renamed.result?.stdout, '/mnt/dir_b\n/mnt/dir_b\n')
    assert.equal(renamed.result?.cwd, '/mnt/dir_b')

    const fds = await runOnOs(app, {
      name: 'dev',
      cmd: 'printf "from-fd4\\n" > /tmp/in4 && exec 4</tmp/in4 && cat /dev/fd/4',
    })
    assert.equal(fds.result?.exitCode, 0, fds.result?.stderr)
    assert.equal(fds.result?.stdout, 'from-fd4\n')
  } finally {
    await app.close()
  }
})

test('persistent /tmp carries across one-shot runs and foreground jobs (execOnOs)', { timeout: 240_000 }, async t => {
  const g = await openJobOs(t, async cas => {
    const files = present(toolJobFiles('js'))
    const { maxFuel } = present(TOOL_JOBS.find(({ program }) => program === 'js'))
    return { node: { descriptor: await putJobProgram(cas, continuationProgram(files.wasm.slice(0, -'.wasm'.length)), { maxFuel }), argv: ['node'] } }
  })

  // 1) One-shot run creates /tmp/note.txt
  const step1 = await runOnOs(g.app, {
    name: 'dev',
    cmd: 'printf "hello-from-oneshot\\n" > /tmp/note.txt',
    persistTmp: true,
  })
  assert.equal(step1.result?.exitCode, 0, step1.result?.stderr)
  const tmp1 = step1.result?.tmpRoot
  assert.match(tmp1 ?? '', /^cas:sha256-[0-9a-f]{64}$/u)

  // 2) Foreground job hydrates /tmp from tmp1, reads /tmp/note.txt, appends a line, and exits with tmpRoot
  const first = await g.exec(
    ['node', '-e', "const fs = require('fs'); process.stdout.write(fs.readFileSync('/tmp/note.txt', 'utf8')); fs.appendFileSync('/tmp/note.txt', 'added-by-job\\n');"],
    'tmp-job-1',
    { tmpRoot: tmp1!, persistTmp: true },
  )
  const job = present(await g.settle('tmp-job-1', first as Awaited<ReturnType<typeof g.proc>> | null))
  assert.equal(job.status, 'exited')
  assert.equal(job.exitCode, 0, job.stderr)
  assert.equal(job.stdout.replace(/\r\n/gu, '\n'), 'hello-from-oneshot\n')
  const tmp2 = job.tmpRoot
  assert.match(tmp2 ?? '', /^cas:sha256-[0-9a-f]{64}$/u)
  assert.notEqual(tmp2, tmp1)

  // 3) Next one-shot run sees both lines from /tmp/note.txt, deletes it, and leaves /tmp empty (tmpRoot undefined)
  const step3 = await runOnOs(g.app, {
    name: 'dev',
    cmd: 'cat /tmp/note.txt && rm /tmp/note.txt',
    tmpRoot: tmp2!,
  })
  assert.equal(step3.result?.exitCode, 0, step3.result?.stderr)
  assert.equal(step3.result?.stdout, 'hello-from-oneshot\nadded-by-job\n')
  assert.equal(step3.result?.tmpRoot, undefined)
})

test('prefetchOsNode returns 0 cleanly when no node package is installed on the OS topic', async () => {
  const { app } = await createOsTestSession()
  try {
    await createOs(app, { name: 'dev' })
    const res = await prefetchOsNode(app, { osTopic: 'os/dev', priority: 'idle' })
    assert.equal(res.queued, 0)
  } finally {
    await app.close()
  }
})

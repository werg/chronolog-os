// SPDX-License-Identifier: MIT
// Persistent one-shot `/tmp` (`tmpRoot`/`persistTmp`) and `prefetchOsNode` idle prefetching.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOs, prefetchOsNode, runOnOs } from '../packages/wasm-os/src/os.ts'
import { createOsTestSession } from './helpers.ts'

test('runOnOs persists /tmp across one-shot commands when persistTmp/tmpRoot is used', async () => {
  const { app } = await createOsTestSession()
  try {
    await createOs(app, { name: 'dev' })
    const first = await runOnOs(app, {
      name: 'dev',
      cmd: 'mkdir -p /tmp/work && printf "hello-tmp" > /tmp/work/a.txt',
      persistTmp: true,
    })
    assert.equal(first.result?.exitCode, 0)
    assert.match(first.result?.tmpRoot ?? '', /^cas:sha256-[0-9a-f]{64}$/u)

    const second = await runOnOs(app, {
      name: 'dev',
      cmd: 'cat /tmp/work/a.txt && rm -rf /tmp/work',
      tmpRoot: first.result?.tmpRoot ?? null,
    })
    assert.equal(second.result?.exitCode, 0)
    assert.equal(second.result?.stdout, 'hello-tmp')
    assert.equal(second.result?.tmpRoot, undefined)
  } finally {
    await app.close()
  }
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

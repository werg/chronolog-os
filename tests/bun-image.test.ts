// SPDX-License-Identifier: MIT
// Bun of the image is there as a job only (packages/wasm-os/src/bun-image.ts).
import assert from 'node:assert/strict'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { BUN_IMAGE_FORMAT, BUN_LIMITS, BUN_PROGRAM, bunImageIndex, bunImagePackages } from '../packages/wasm-os/src/bun-image.ts'
import { classifyEffectCommand } from '../packages/wasm-os/src/effect-jobs.ts'

const index = { format: BUN_IMAGE_FORMAT, dir: 'bun', bun: '1.5.0', limits: BUN_LIMITS, files: { [BUN_PROGRAM]: '0'.repeat(64) } }

test('bun runs as a job, also for its version, and Node keeps its short way for that', () => {
  const jobs = ['sh', 'bun', 'bunx', 'node', 'npm', 'npx']
  for (const line of ['bun', 'bun --version', 'bunx cowsay hi', 'cd /mnt/app && bun test']) assert.equal(classifyEffectCommand(line, jobs).mode, 'job', line)
  assert.equal(classifyEffectCommand('node --version', jobs).mode, 'oneshot')
  assert.equal(classifyEffectCommand('bun --version', ['sh']).mode, 'oneshot', 'an image without Bun')
})

test('its commands are one package, and an index without the program is refused', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() }), asked: string[] = []
  const wasm = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
  const packages = await bunImagePackages(cas, { index, readFile: path => { asked.push(path); return wasm } })
  assert.deepEqual(Object.keys(packages), ['bun', 'bunx'])
  assert.equal(packages.bun, packages.bunx)
  assert.deepEqual(asked, ['bun/bin/bun.wasm'])
  assert.throws(() => bunImageIndex({ ...index, files: {} }), /BUN_IMAGE_FILE_MISSING:bin\/bun\.wasm/u)
})

// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkedCompiler, checkedContextKernel, publishObservation, runGate } from '../experiments/linux-wasm/gate-evidence.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
async function workspace(t) {
  const path = await mkdtemp(fileURLToPath(new URL('../gate-evidence-test-', import.meta.url)))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test('compiler evidence binds the exact meter bytes and rejects ignored inventory modules', async t => {
  const work = await workspace(t), root = join(work, 'compiler')
  const meter = 'tools/prototypes/continuation-work.mjs'
  const inventory = 'tools/prototypes/native-program-inventory.mjs'
  const options = { '--chronolog': root, '--compiler': join(root, 'tools/prototypes/compile-native-wasm-continuation.ts'),
    '--binaryen': join(root, 'node_modules/binaryen/index.js') }
  const files = {
    '.gitignore': 'node_modules/\n' + inventory + '\n',
    'package.json': '{"packageManager":"pnpm@10.12.4"}',
    'node_modules/binaryen/package.json': '{"name":"binaryen","version":"123.0.0"}',
    'node_modules/binaryen/index.js': '',
    'pnpm-lock.yaml': '',
    'tools/prototypes/compile-native-wasm-continuation.ts': '',
    'packages/materializer/src/wasm-instrumentation.ts': '',
    [meter]: 'export const createContinuationWorkMeter = () => 42',
  }
  await Promise.all(Object.entries(files).map(async ([path, content]) => {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }))
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  git('init', '-q')
  const commit = () => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--no-gpg-sign', '-qm', 'local fixture')
  git('add', '.')
  commit()
  const record = () => spawnSync(process.execPath, [
    fileURLToPath(new URL('../experiments/linux-wasm/compiler-provenance.mjs', import.meta.url)),
    '--root', root, '--expected-rev', git('rev-parse', 'HEAD'),
    '--output', join(work, 'kernel-auto-compiler-provenance-result.json'), '--mode', 'record',
  ], { encoding: 'utf8' })
  const first = record()
  assert.equal(first.status, 0, first.stderr)
  const evidence = await checkedCompiler(options, work)
  assert.equal(evidence.implementationSha256, hash(files[meter]))
  assert.equal(evidence.module.createContinuationWorkMeter(), 42)
  assert.deepEqual(evidence.verify(), evidence.compilerProvenance)
  assert.equal(evidence.compilerProvenance.files[inventory], undefined)
  await writeFile(join(root, inventory), 'export const inventory = true')
  const ignored = record()
  assert.notEqual(ignored.status, 0)
  assert.match(ignored.stderr, /inventory must be tracked/u)
  git('add', '-f', inventory)
  commit()
  const tracked = record()
  assert.equal(tracked.status, 0, tracked.stderr)
  assert.equal((await checkedCompiler(options, work)).compilerProvenance.files[inventory].sha256,
    hash(await readFile(join(root, inventory))))
})

test('the checked kernel record is the published record and a failed publication leaves no partial result', async t => {
  const work = await workspace(t), path = join(work, 'context-kernel-result.json')
  const bytes = '{"revision":1}\n'
  await writeFile(path, bytes)
  const fixture = { buildSha256: hash(bytes) }
  assert.deepEqual(await checkedContextKernel(work, fixture), { revision: 1 })
  await publishObservation(path, '{"revision":2}\n')
  await assert.rejects(checkedContextKernel(work, fixture), /changed after preparation/u)
  async function *broken() {
    yield '{"revision":'
    throw new Error('interrupted write')
  }
  await assert.rejects(publishObservation(path, broken()), /interrupted write/u)
  assert.equal(await readFile(path, 'utf8'), '{"revision":2}\n')
  assert.deepEqual(await readdir(work), ['context-kernel-result.json'])
})

test('the bounded qualification watchdog propagates exits and stops expired children', async () => {
  assert.equal(await runGate(['-e', 'process.exit(7)']), 7)
  await assert.rejects(runGate(['-e', 'setInterval(() => {}, 1000)'], 100), /watchdog expired/u)
})

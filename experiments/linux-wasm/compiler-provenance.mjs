#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Record and recheck the separate, clean upstream checkout used by the CI probe.
import { publishObservation } from './gate-evidence.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--root', '--expected-rev', '--output', '--mode'].includes(flag) && value && !value.startsWith('--'),
    'Usage: compiler-provenance.mjs --root PATH --expected-rev SHA --output PATH --mode record|check|checked-json')
  assert.equal(options[flag], undefined)
  options[flag] = value
}
assert.ok(options['--root'] && options['--output'])
assert.match(options['--expected-rev'] ?? '', /^[0-9a-f]{40}$/)
assert.ok(['record', 'check', 'checked-json'].includes(options['--mode']))
const root = resolve(options['--root'])
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 10_000 }).trim()
assert.equal(git('rev-parse', 'HEAD'), options['--expected-rev'], 'Unexpected upstream compiler commit')
assert.equal(git('status', '--porcelain', '--untracked-files=all'), '',
  'Upstream compiler checkout has tracked or untracked source changes')
const packageInfo = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
assert.equal(packageInfo.packageManager, 'pnpm@10.12.4')
const binaryenInfo = JSON.parse(await readFile(join(root, 'node_modules/binaryen/package.json'), 'utf8'))
assert.equal(binaryenInfo.name, 'binaryen')
assert.equal(binaryenInfo.version, '123.0.0')
const inventory = 'tools/prototypes/native-program-inventory.mjs'
const tracked = git('ls-files', '--', inventory) === inventory
const present = (await readdir(join(root, 'tools/prototypes'))).includes('native-program-inventory.mjs')
assert.equal(present, tracked, 'Native program inventory must be tracked by the compiler checkout when present')
const files = {}
for (const path of [
  'pnpm-lock.yaml',
  'tools/prototypes/compile-native-wasm-continuation.ts',
  ...(tracked ? [inventory] : []),
  'tools/prototypes/continuation-work.mjs',
  'packages/materializer/src/wasm-instrumentation.ts',
  'node_modules/binaryen/index.js',
]) {
  const bytes = await readFile(join(root, path))
  files[path] = { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }
}
const record = {
  format: 'chronolog-native-compiler-provenance/v1',
  repository: 'https://github.com/werg/chronolog',
  revision: options['--expected-rev'],
  tree: git('rev-parse', 'HEAD^{tree}'),
  packageManager: packageInfo.packageManager,
  dependencyInstall: 'pnpm install --frozen-lockfile --ignore-scripts',
  binaryenVersion: binaryenInfo.version,
  cleanGitStatus: true,
  files,
}
if (options['--mode'] === 'record') {
  await publishObservation(resolve(options['--output']), JSON.stringify(record, null, 2) + '\n')
} else {
  assert.deepEqual(record, JSON.parse(await readFile(resolve(options['--output']), 'utf8')),
    'Upstream compiler provenance changed during the probe')
}
if (options['--mode'] === 'checked-json') process.stdout.write(JSON.stringify(record))
else process.stdout.write(`Native compiler provenance ${options['--mode']}: ${record.revision}\n`)

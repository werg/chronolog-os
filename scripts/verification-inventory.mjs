// SPDX-License-Identifier: MIT
// Each test belongs to one required environment. Keep the file list explicit
// so deleting a test or introducing an unclassified one breaks verification.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const tests = (...names) => names.map(name => 'tests/' + name + '.test.mjs')
export const groups = {
  portable: [
    'packages/wasm-apps/tests/filter.test.mjs',
    ...tests(
      'core-channel', 'core-npm', 'env-and-packages', 'env-cli', 'env-compute-pool',
      'env-convergence', 'env-npm', 'env-proc-driver', 'env-publish', 'http-policy',
      'http-private', 'http', 'install-built', 'interactive-apps', 'linux-search',
      'linux-shell', 'linux-sqlite', 'linux-tree-sitter', 'linux-wat', 'machine-drive-reads',
      'native-auto-state', 'native-checkpoint-cas', 'native-frontiers', 'native-gate-evidence',
      'native-lifetimes', 'native-linux-step-state', 'native-receipt', 'native-reentry-reducer',
      'native-replay', 'native-snapshot-admission', 'reproducible-wasi', 'sql-db',
      'unlocks', 'verification', 'wasm-os',
    ),
  ],
  chaos: tests('vfs-crdt-chaos'),
  replay: tests('recurring-page-fault', 'reactor-resume', 'vm-drive-owners', 'vm-log-port',
    'vm-topic-access', 'riscv-checkpoint-parity'),
  linux: tests('machine-host-sandbox', 'riscv-jet-parity', 'vm-derive', 'vm-git-source'),
  jet: tests('wasi-jet'),
  python: tests('cpython'),
  'core-python': tests('core-oci', 'core-python'),
  specialty: ['packages/specialty/test.mjs', ...tests('specialty', 'specialty-cc')],
}

export function checkInventory(files, suites = groups) {
  const registered = Object.values(suites).flat()
  assert.equal(new Set(registered).size, registered.length, 'duplicate test registration')
  for (const [name, entries] of Object.entries(suites)) assert.ok(entries.length, 'empty group ' + name)
  const discovered = files.filter(f => /(?:^|[/.])(?:test|spec)\.[cm]?[jt]sx?$/.test(f))
  assert.deepEqual(registered.sort(), discovered.sort(), 'test inventory drift')
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = resolve(import.meta.dirname, '..')
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' }).split('\0')
  checkInventory(files)
  for (const [name, entries] of Object.entries(groups)) {
    for (const path of entries) assert.ok(readFileSync(resolve(root, path), 'utf8').trim(), 'empty test ' + path)
    console.log(name, entries.length, 'files')
  }
}

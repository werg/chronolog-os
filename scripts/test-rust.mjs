// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// Host-buildable crates with Rust unit tests. Track real libtest results as
// well as source files so losing a module to a cfg flag cannot pass silently.
const root = resolve(import.meta.dirname, '..')
const targets = [
  ['wasm-os/crates/chronolog-interactive', 'wasm-os', ['-p', 'chronolog-interactive', '--bin', 'pi']],
  ['wasm-os/crates/chronolog-proc-sdk', 'wasm-os', ['-p', 'chronolog-proc-sdk']],
  ['linux-image/chronolog-cli', 'linux-image/chronolog-cli', []],
  ['riscv-core', 'riscv-core', ['--release', '--no-default-features', '--lib']],
  ['wasm-os/crates/chronolog-shell', 'wasm-os', ['-p', 'chronolog-shell']],
  ['wasm-os/crates/chronolog-wat', 'wasm-os', ['-p', 'chronolog-wat']],
  ['wasm-os/crates/chronolog-tools', 'wasm-os', ['-p', 'chronolog-tools']],
  ['wasm-os/crates/chronolog-build', 'wasm-os', ['-p', 'chronolog-build', '--bin', 'tendril-build']],
]
const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '*.rs'], { cwd: root, encoding: 'utf8' })
const expected = new Map()
for (const path of files.split('\0').filter(Boolean)) {
  const source = readFileSync(resolve(root, path), 'utf8')
  const count = source.match(/^\s*#\[\s*(?:\w+::)*test\s*(?:\([^\]]*\))?\]/gm)?.length ?? 0
  if (!count) continue
  const target = targets.find(([dir]) => path.startsWith('packages/' + dir + '/src/'))
  assert.ok(target, 'No Rust verification target for ' + path)
  expected.set(target, (expected.get(target) ?? 0) + count)
}
for (const target of targets) {
  const [dir, manifest, options] = target
  const count = expected.get(target)
  assert.ok(count, 'Missing Rust tests for ' + dir)
  const output = execFileSync('cargo', ['test', '--locked', '--manifest-path', 'packages/' + manifest + '/Cargo.toml',
    ...options, '--', '--include-ignored', '--format', 'pretty'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' })
  process.stdout.write(output)
  const passes = [...output.matchAll(/^test result: ok\. (\d+) passed; 0 failed; 0 ignored; .*; 0 filtered out;/gm)]
  // More than its own files have, where it takes in a file of another crate
  const passed = passes.reduce((n, m) => n + Number(m[1]), 0)
  assert.ok(passed >= count, `Only ${passed} of ${count} Rust tests ran in ${dir}`)
}

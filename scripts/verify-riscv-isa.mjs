// SPDX-License-Identifier: MIT
// Compare the native and WASI interpreter binaries built by riscv-replay.
// Build in a fresh directory so a stale ELF cannot stand in for a lost test.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { WASI } from 'node:wasi'
import { ownedTempDir } from './owned-temp-dir.mjs'

const revision = '61d7d4863db26c864aeeb84c8381b614b762085e'
const target = resolve(import.meta.dirname, '../packages/riscv-core/target')
const dir = ownedTempDir('rv64-isa-')
const run = (command, ...args) => execFileSync(command, args, { cwd: dir, stdio: 'inherit' })

try {
  run('git', 'init', '--quiet')
  // GitHub drops a fetch now and then: that says nothing about the interpreter
  for (let attempt = 1; ; attempt++) {
    try {
      run('git', 'fetch', '--depth=1', '--no-tags', 'https://github.com/riscv-software-src/riscv-tests.git', revision)
      break
    } catch (error) {
      if (attempt === 3) throw error
      await new Promise(resolve => setTimeout(resolve, attempt * 5000))
    }
  }
  run('git', 'checkout', '--quiet', '--detach', revision)
  run('git', 'submodule', 'update', '--init', '--depth=1', 'env')
  const isa = join(dir, 'isa')
  const suites = ['rv64ui', 'rv64um', 'rv64ua', 'rv64uf', 'rv64ud', 'rv64uc']
  const tests = suites.flatMap(suite => readdirSync(join(isa, suite))
    .filter(name => name.endsWith('.S'))
    .flatMap(name => ['p', 'v'].map(mode => [suite, mode, name.slice(0, -2)].join('-')))).sort()
  assert.equal(tests.length, 222, 'expected 111 physical + 111 Sv39 programs')
  run('make', '-s', '-j2', '-C', isa, 'RISCV_PREFIX=riscv64-linux-gnu-',
    'RISCV_GCC_OPTS=-static -mcmodel=medany -fvisibility=hidden -nostdlib -nostartfiles -fno-pie -no-pie -fno-stack-protector -Wl,--build-id=none',
    ...tests)

  const native = execFileSync(join(target, 'release/run_riscv_tests'), tests, { cwd: isa, encoding: 'utf8' })
  // Require every named result in order, even if both binaries return success.
  const results = [...native.matchAll(/^PASS (\S+) \([1-9]\d* cycles\)$/gm)].map(m => m[1])
  assert.deepEqual(results, tests)
  const output = join(dir, 'wasi.log')
  const stdout = openSync(output, 'w')
  try {
    const wasi = new WASI({
      version: 'preview1', stdout, returnOnExit: true,
      args: ['run_riscv_tests', ...tests.map(name => '/isa/' + name)],
      preopens: { '/isa': isa },
    })
    const bytes = readFileSync(join(target, 'wasm32-wasip1/release/run_riscv_tests.wasm'))
    const { instance } = await WebAssembly.instantiate(bytes, {
      ...wasi.getImportObject(),
      // The standalone ELF runner owns all its RAM.
      chronolog_pages: { read() { assert.fail('unexpected host page read') } },
    })
    assert.equal(wasi.start(instance), 0)
  } finally {
    closeSync(stdout)
  }
  assert.equal(readFileSync(output, 'utf8'), native, 'native and WASI results and cycles must match')
  console.log('RV64GC physical and Sv39 suites passed on native and WASI with identical cycle counts', tests.length)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

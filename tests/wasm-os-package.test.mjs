// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertCleanWasm } from '../scripts/check-wasm-os-package.mjs'

// A valid empty Wasm module with a custom section. The fixture contains no real secrets.
function wasmWithMarker(text) {
  const marker = Buffer.from(text)
  assert.ok(marker.length < 126)
  return Buffer.concat([Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 0, marker.length + 2, 1, 120]), marker])
}

test('artifact verification rejects builder env and credential-shaped bytes without printing them', () => {
  const name = 'fixture.wasm'
  assert.doesNotThrow(() => assertCleanWasm(wasmWithMarker('safe'), name))
  for (const marker of ['CHRONOLOG_BUILD_ENV_SENTINEL', 'sk-' + 'fake'.repeat(10)]) {
    assert.throws(() => assertCleanWasm(wasmWithMarker(marker), name), {
      message: `PACKAGED_WASM_BUILD_ENV_OR_CREDENTIAL:${name}`,
    }, 'credential-bearing artifact must be rejected without disclosing the marker')
  }
  assert.throws(() => assertCleanWasm(Buffer.from('not wasm'), name), /INVALID_PACKAGED_WASM/)
})

test('WASI builds reuse only matching optimized bytes and --check always runs Binaryen', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wasm-tools-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = join(dir, 'scripts/build-wasm-tools.mjs')
  const optimizer = join(dir, 'node_modules/binaryen')
  const release = join(dir, 'target/wasm32-wasip1/release')
  const raw = join(release, 'chronolog-shell.wasm')
  const output = join(dir, 'packages/wasm-os/artifacts/chronolog-shell.wasm')
  for (const path of [join(dir, 'scripts'), join(dir, 'packages/wasm-os'), optimizer, release]) mkdirSync(path, { recursive: true })
  copyFileSync(new URL('../scripts/build-wasm-tools.mjs', import.meta.url), script)
  writeFileSync(join(dir, 'rust-toolchain.toml'), 'channel = "1"')
  // Supply Cargo's output without requiring Rust in the portable suite.
  writeFileSync(join(dir, 'cargo.mjs'), `
    import child from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    child.execFileSync = command => command === 'rustc' ? 'rustc 1' : ''
    syncBuiltinESMExports()
  `)
  writeFileSync(join(optimizer, 'package.json'), '{"type":"module","main":"index.js"}')
  const entry = join(optimizer, 'index.js')
  writeFileSync(entry, `
    import { appendFileSync } from 'node:fs'
    appendFileSync('imports', '+')
    export { default } from ${JSON.stringify(import.meta.resolve('binaryen'))}
  `)
  const run = (...args) => execFileSync(process.execPath, ['--import', './cargo.mjs', script, 'chronolog-shell', ...args], {
    cwd: dir, env: { ...process.env, CARGO_TARGET_DIR: join(dir, 'target'), CHRONOLOG_CARGO_VENDOR: dir },
    stdio: 'pipe', encoding: 'utf8',
  })
  const imports = () => readFileSync(join(dir, 'imports'), 'utf8').length
  writeFileSync(raw, wasmWithMarker('first'))
  const digest = run()
  assert.equal(run(), digest)
  assert.equal(imports(), 1, 'warm build skips Binaryen initialization')
  assert.equal(run('--check'), digest)
  assert.equal(imports(), 2)
  writeFileSync(raw, wasmWithMarker('other'))
  run()
  assert.equal(imports(), 3, 'changed raw bytes')
  appendFileSync(entry, '\n// new optimizer')
  run()
  assert.equal(imports(), 4, 'changed optimizer')
  appendFileSync(script, '\n// new recipe')
  const current = run()
  assert.equal(imports(), 5, 'changed recipe')
  writeFileSync(output, wasmWithMarker('wrong'))
  assert.throws(() => run('--check'), /Artifact mismatch/)
  assert.deepEqual(readFileSync(output), wasmWithMarker('wrong'))
  assert.equal(run(), current)
  assert.equal(imports(), 7, 'altered output rebuilt')
  const stamp = raw + '.binaryen.sha256'
  writeFileSync(stamp, 'interrupted')
  assert.equal(run('--check'), current)
  assert.equal(readFileSync(stamp, 'utf8'), 'interrupted', '--check never creates or refreshes a record')
  assert.equal(run(), current)
  assert.equal(imports(), 9, 'malformed record forces a fresh optimization')
})

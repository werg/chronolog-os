// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import test from 'node:test'
import { expectedFiles, starter, verifyWasiBuilds } from '../scripts/verify-wasi-builds.mjs'

const artifacts = resolve(import.meta.dirname, '../packages/wasm-os-tools/artifacts')
const core = resolve(import.meta.dirname, '../packages/wasm-os/artifacts')
test('two builders must supply identical complete WASI command sets', t => {
  const tmp = mkdtempSync(resolve(tmpdir(), 'wasi-repro-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const [a, b, output] = ['a', 'b', 'verified'].map(n => resolve(tmp, n))
  for (const dir of [a, b]) {
    mkdirSync(dir)
    for (const name of expectedFiles) {
      const file = starter.includes(name.slice(0, -5)) ? name : 'fd.wasm'
      copyFileSync(resolve(file === 'chronolog-shell.wasm' ? core : artifacts, file), resolve(dir, name))
    }
  }
  const verify = () => verifyWasiBuilds(a, b, output)
  const changed = resolve(b, 'ruff.wasm')
  copyFileSync(resolve(artifacts, 'rg.wasm'), changed)
  const archive = resolve(b, 'wcc.lib.zip')
  const bytes = readFileSync(archive)
  bytes[bytes.length - 1] ^= 1
  writeFileSync(archive, bytes)
  assert.throws(verify, error => {
    assert.match(error.message, /Non-reproducible output ruff.wasm at byte offset \d+/)
    assert.ok(error.message.includes('Non-reproducible output wcc.lib.zip at byte offset ' + (bytes.length - 1)))
    assert.equal(error.message.match(/\d+ bytes  sha256=[0-9a-f]{64}/g)?.length, 4)
    return true
  })
  assert.equal(existsSync(output), false)
  copyFileSync(resolve(a, 'wcc.lib.zip'), archive)
  rmSync(changed)
  assert.throws(verify, /missing artifacts/)
  symlinkSync(resolve(a, 'ruff.wasm'), changed)
  assert.throws(verify, /regular file/)
  rmSync(changed)
  writeFileSync(changed, Buffer.from('invalid'))
  assert.throws(verify, WebAssembly.CompileError)
  assert.equal(existsSync(output), false)
  copyFileSync(resolve(a, 'ruff.wasm'), changed)
  verify()
  const lines = readFileSync(resolve(output, 'SHA256SUMS'), 'utf8').trim().split('\n')
  assert.deepEqual(lines.map(line => line.slice(66)), expectedFiles)
  assert.throws(verify, /EEXIST/)
})

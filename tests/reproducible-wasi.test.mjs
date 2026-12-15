// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import test from 'node:test'
import { expectedFiles, starter, verifyWasiBuilds } from '../scripts/verify-wasi-builds.mjs'

const artifacts = resolve(import.meta.dirname, '../packages/wasm-os-tools/artifacts')
const core = resolve(import.meta.dirname, '../packages/wasm-os/artifacts')
/** A module whose `_start` is its only export and whose one import is `module.name`. */
function commandImporting(module, name) {
  const text = value => [value.length, ...Buffer.from(value)]
  const section = (id, body) => [id, body.length, ...body]
  const imports = [1, ...text(module), ...text(name), 0, 0]
  return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(1, [1, 0x60, 0, 0]), ...section(2, imports),
    ...section(3, [1, 0]), ...section(7, [1, ...text('_start'), 0, 1]), ...section(10, [1, 2, 0, 0x0b])])
}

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
  // A command may import the POSIX calls the OS binds (the shell's posix_spawn, waitpid and pipe),
  // and no other wasi_ext name, even one Chronolog's host knows (mmap)
  const shellImports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(resolve(a, 'chronolog-shell.wasm'))))
  assert.ok(shellImports.some(i => i.module === 'wasi_ext' && i.name === 'posix_spawn'), 'the shell spawns through wasi_ext')
  for (const dir of [a, b]) writeFileSync(resolve(dir, 'ruff.wasm'), commandImporting('wasi_ext', 'mmap'))
  assert.throws(verify, /Unexpected command ABI in ruff\.wasm/, 'a command imports only the wasi_ext calls the OS binds')
  assert.equal(existsSync(output), false)
  copyFileSync(resolve(artifacts, 'fd.wasm'), resolve(a, 'ruff.wasm'))
  copyFileSync(resolve(a, 'ruff.wasm'), changed)
  verify()
  const lines = readFileSync(resolve(output, 'SHA256SUMS'), 'utf8').trim().split('\n')
  assert.deepEqual(lines.map(line => line.slice(66)), expectedFiles)
  assert.throws(verify, /EEXIST/)
})

test('the comparison job stages exactly the independently built starter commands and fetches Clang before checking the image', () => {
  const job = readFileSync(resolve(import.meta.dirname, '../.github/workflows/reproducible-wasi.yml'), 'utf8').split('\n  verify:\n')[1]
  const beforeCheck = job.split('node scripts/check-wasm-os-package.mjs --artifacts-only')[0]
  assert.match(beforeCheck, /node scripts\/fetch-clang-image\.mjs/)
  assert.match(beforeCheck, /cp verified\/chronolog-shell\.wasm packages\/wasm-os\/artifacts\//)
  const tools = beforeCheck.match(/cp verified\/\{([\w,-]+)\}\.wasm packages\/wasm-os-tools\/artifacts\//)
  assert.deepEqual(tools?.[1].split(',').sort(), [...starter.filter(name => name !== 'chronolog-shell'), 'wcc'].sort())
})

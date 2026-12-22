// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import binaryen from 'binaryen'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { putWasiToolPackage } from '../packages/wasm-os/src/registry.mjs'
import { validateWasiAbi, wasiPackageFiles } from '../scripts/validate-wasi-abi.mjs'
import { assertCleanWasm } from '../scripts/check-wasm-os-package.mjs'
import { tempDir } from './temp-dir.mjs'

function guest(/** @type {{ host?: any, name?: any, start?: string, memory?: string }} */ { host, name, start = '_start', memory = 'memory' } = {}) {
  const mod = binaryen.parseText(`(module
    ${host ? `(import "${host}" "${name}" (func $import (param i32)))` : ''}
    (memory (export "${memory}") 1) (func (export "${start}")))`)
  try { return Buffer.from(mod.emitBinary()) } finally { mod.dispose() }
}
const valid = guest({ host: 'wasi_snapshot_preview1', name: 'proc_exit' })
const sha256 = value => createHash('sha256').update(value).digest('hex')

test('wasi-proc-v3 requires both exports and rejects unknown host capabilities', () => {
  validateWasiAbi(valid)
  assert.throws(() => validateWasiAbi(guest({ start: 'main' })), /_start/)
  assert.throws(() => validateWasiAbi(guest({ memory: 'mem' })), /memory/)
  assert.throws(() => validateWasiAbi(Buffer.from('invalid')), WebAssembly.CompileError)
  const forbidden = guest({ host: 'env', name: 'run' })
  assert.throws(() => validateWasiAbi(forbidden, ['env.run']), /Forbidden host import/, 'unexpected host import must fail')
  assert.throws(() => validateWasiAbi(guest({ host: 'wasi_snapshot_preview1', name: 'unknown' })), /Forbidden/)
  const extension = guest({ host: 'chronolog_proc', name: 'await_input' })
  assert.throws(() => validateWasiAbi(extension, ['chronolog_proc.poll_event']), /Forbidden/)
  validateWasiAbi(extension, ['chronolog_proc.await_input'])
})

test('wasi_ext imports require an explicit grant for the exact module and function', () => {
  const pipe = guest({ host: 'wasi_ext', name: 'pipe' })
  assert.throws(() => validateWasiAbi(pipe), /Forbidden host import: wasi_ext\.pipe/, 'wasi_ext must default to denied')
  assert.throws(() => validateWasiAbi(pipe, ['chronolog_proc.pipe', 'wasi_ext.dup2']), /Forbidden host import/)
  validateWasiAbi(pipe, ['wasi_ext.pipe'])
})

test('packaged starter commands must pass the same ABI gate as ported tools', () => {
  assertCleanWasm(valid, 'jq.wasm')
  assertCleanWasm(guest({ host: 'chronolog_proc', name: 'sha256' }), 'js.wasm')
  assert.throws(() => assertCleanWasm(guest({ host: 'env', name: 'run' }), 'jq.wasm'), /Forbidden host import/,
    'packaged command cannot bypass ABI validation')
  assert.throws(() => assertCleanWasm(guest({ host: 'chronolog_proc', name: 'unknown' }), 'js.wasm'), /Forbidden/)
  assert.throws(() => assertCleanWasm(guest({ start: 'main' }), 'chronolog-shell.wasm'), /_start/)
})

test('package, derivation and read-only library match the canonical CAS DAG and verify after reopening', async t => {
  const dir = tempDir(t, 'wasi-porter-')
  const path = join(dir, 'tool.wasm')
  writeFileSync(path, valid)
  const lib = join(dir, 'library')
  mkdirSync(join(lib, 'nested'), { recursive: true })
  const data = Buffer.alloc(512 * 1024, 17)
  writeFileSync(join(lib, 'nested/data'), data)
  const out = join(dir, 'out')
  const cli = (...args) => spawnSync(process.execPath, [resolve(import.meta.dirname, '../scripts/validate-wasi-abi.mjs'), ...args], { encoding: 'utf8' })
  const built = cli(path, '--emit', out, '--name', 'tool', '--version', '1.2.3', '--recipe', 'recipe-1', '--lib-root', lib)
  assert.equal(built.status, 0, built.stderr)
  const read = file => readFileSync(join(out, file))
  const pkg = JSON.parse(read('pkg.json').toString('utf8'))
  assert.ok(pkg.wasm)
  const drv = JSON.parse(read('drv.json').toString('utf8'))
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const { manifest } = await putWasiToolPackage(cas, {
    name: 'tool', version: '1.2.3', wasmBytes: valid, libFiles: { 'nested/data': data },
  })
  assert.equal(pkg.format, 'chronolog-pkg/v1')
  assert.deepEqual(pkg, manifest)
  assert.equal(pkg.runtime, 'wasi-proc-v3')
  assert.deepEqual(read(pkg.wasm.entry), valid)
  assert.equal(drv.format, 'chronolog-drv/v1')
  assert.equal(drv.outputSha256, sha256(valid))
  const { drvHash, outputSha256, ...recipe } = drv
  assert.equal(drvHash, sha256(JSON.stringify(recipe)))
  const other = JSON.parse(String((await wasiPackageFiles(guest(), recipe))['drv.json']))
  assert.equal(other.drvHash, drvHash)
  assert.notEqual(other.outputSha256, outputSha256)
  const files = ['bin/tool.wasm', 'drv.json', 'lib/nested/data', 'pkg.json']
  assert.equal(read('SHA256SUMS').toString(), files.map(file => `${sha256(read(file))}  ${file}\n`).join(''))
  const verified = cli('--verify', out)
  assert.equal(verified.status, 0, verified.stderr)
  for (const file of [...files, 'SHA256SUMS']) {
    const original = read(file)
    unlinkSync(join(out, file))
    writeFileSync(join(out, file), file.endsWith('.json') ? '{}\n' : 'different')
    assert.equal(cli('--verify', out).status, 1, 'accepted changed ' + file)
    writeFileSync(join(out, file), original)
  }
})

// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import binaryen from 'binaryen'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { putWasiToolPackage } from '../packages/wasm-os/src/registry.ts'
import { admitWasmProgram } from '../packages/wasm-os/src/wasm-admit.ts'
import { validateWasiAbi } from '../scripts/validate-wasi-abi.ts'
import { assertCleanWasm } from '../scripts/check-wasm-os-package.ts'
import { expectedFiles, verifyWasiBuilds } from '../scripts/verify-wasi-builds.ts'
import { tempDir } from './temp-dir.ts'
import { present } from './present.ts'

function guest({ host, name, start = '_start', memory = 'memory' }: { host?: string, name?: string, start?: string, memory?: string } = {}) {
  const mod = binaryen.parseText(`(module
    ${host ? `(import "${host}" "${name}" (func $import (param i32)))` : ''}
    (memory (export "${memory}") 1) (func (export "${start}")))`)
  try { return Buffer.from(mod.emitBinary()) } finally { mod.dispose() }
}
const valid = guest({ host: 'wasi_snapshot_preview1', name: 'proc_exit' })
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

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
  const pipe = guest({ host: 'wasi_ext', name: 'pipe' })
  assert.throws(() => validateWasiAbi(pipe), /Forbidden host import: wasi_ext\.pipe/, 'wasi_ext must default to denied')
  validateWasiAbi(pipe, ['wasi_ext.pipe'])
  // A plain WASI program goes to its directory as it starts, and has nothing else beyond Preview 1
  assert.throws(() => admitWasmProgram(pipe, { profile: 'wasi' }), /Forbidden host import: wasi_ext\.pipe/)
  const starts = binaryen.parseText('(module (import "wasi_ext" "proc_getcwd" (func (param i32 i32 i32) (result i32))) (memory (export "memory") 1) (func (export "_start")))')
  try { assert.deepEqual(admitWasmProgram(starts.emitBinary(), { profile: 'wasi', instrument: true }).extensionImports, ['wasi_ext.proc_getcwd']) } finally { starts.dispose() }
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
  const cli = (...args: string[]) => spawnSync(process.execPath, [resolve(import.meta.dirname, '../scripts/validate-wasi-abi.ts'), ...args], { encoding: 'utf8' })
  const built = cli(path, '--emit', out, '--name', 'tool', '--version', '1.2.3', '--recipe', 'recipe-1', '--lib-root', lib)
  assert.equal(built.status, 0, built.stderr)
  const read = (file: string) => readFileSync(join(out, file))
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
  const files = ['bin/tool.wasm', 'drv.json', 'lib/nested/data', 'pkg.json']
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

test('a release needs two identical builds of commands that import only what the OS binds', t => {
  const dir = tempDir(t, 'wasi-repro-')
  const [aRaw, bRaw, outRaw] = ['a', 'b', 'verified'].map(name => join(dir, name))
  const a = present(aRaw), b = present(bRaw), out = present(outRaw)
  for (const side of [a, b]) {
    mkdirSync(side)
    for (const name of expectedFiles) writeFileSync(join(side, name), valid)
  }
  const ungranted = guest({ host: 'env', name: 'run' })
  assert.throws(() => assertCleanWasm(ungranted, 'rg.wasm'), /Forbidden host import/)
  writeFileSync(join(b, 'rg.wasm'), guest())
  assert.throws(() => verifyWasiBuilds(a, b, out), /Non-reproducible output rg\.wasm/)
  for (const side of [a, b]) writeFileSync(join(side, 'rg.wasm'), guest({ host: 'wasi_ext', name: 'mmap' }))
  assert.throws(() => verifyWasiBuilds(a, b, out), /Unexpected command ABI in rg\.wasm/)
  assert.equal(existsSync(out), false, 'a refused set publishes nothing')
  for (const side of [a, b]) writeFileSync(join(side, 'rg.wasm'), valid)
  verifyWasiBuilds(a, b, out)
})

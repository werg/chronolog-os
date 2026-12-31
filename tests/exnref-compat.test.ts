// SPDX-License-Identifier: MIT
// Compatibility on engines without native WebAssembly `exnref` (e.g. Electron 33 / Chromium 130,
// or Node with `--no-experimental-wasm-exnref`): inspecting raw `exnref` binaries lowers cleanly,
// and direct un-lowered compile failures surface structured `WASM_EXNREF_UNSUPPORTED` guidance.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { explainFailure } from '../packages/wasm-os/src/friendly-errors.ts'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.ts'
import { isTerminalProgram } from '../packages/wasm-os/src/program-forms.ts'
import { validateWasiAbi } from '../packages/wasm-os/src/wasi-abi.ts'
import { admitWasmProgram, isExnrefCompileError, wasmImportNames } from '../packages/wasm-os/src/wasm-admit.ts'
import { wasmEhGuest } from './wasm-eh-fixture.ts'

test('isExnrefCompileError detects exnref CompileError and ignores unrelated errors', () => {
  assert.equal(isExnrefCompileError(new WebAssembly.CompileError("Compiling function #58 failed: invalid value type 'exn', enable with --experimental-wasm-exnref")), true)
  assert.equal(isExnrefCompileError(new WebAssembly.CompileError('try_table requires exnref')), true)
  assert.equal(isExnrefCompileError(new WebAssembly.CompileError('unexpected end of section')), false)
  assert.equal(isExnrefCompileError(new Error('exnref')), false)
  assert.equal(isExnrefCompileError('exnref'), false)
})

test('explainFailure gives browser and Electron flag guidance for WASM_EXNREF_UNSUPPORTED', () => {
  const explained = explainFailure('WASM_EXNREF_UNSUPPORTED')
  if (explained === null) throw new Error('expected explained failure for WASM_EXNREF_UNSUPPORTED')
  assert.equal(explained.kind, 'unavailable')
  assert.match(explained.title, /exnref/iu)
  assert.match(explained.next, /--experimental-wasm-exnref/u)
  assert.match(explained.next, /Electron 37\+/u)
  assert.match(explained.next, /Chrome\/Edge 137\+/u)
})

test('wasmImportNames and isTerminalProgram handle raw exnref binaries without requiring native exnref', () => {
  const lessBytes = new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts/less/bin/less')))
  const luaBytes = new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts/lua5_4/bin/lua')))
  assert.equal(isTerminalProgram(lessBytes, 'less'), true)
  assert.equal(isTerminalProgram(luaBytes, 'lua'), false)
  assert.ok(wasmImportNames(lessBytes).includes('wasi_ext.tty_get'))
  assert.ok(wasmImportNames(luaBytes).some(i => i.startsWith('wasi_snapshot_preview1.')))

  // Also exercise the exnref fallback path even when Node itself has native exnref enabled.
  const RealModule = WebAssembly.Module
  let threwOnce = false
  const FakeModule = new Proxy(RealModule, {
    construct(target, args, newTarget) {
      if (!threwOnce) {
        threwOnce = true
        throw new WebAssembly.CompileError("WebAssembly.Module(): invalid value type 'exn', enable with --experimental-wasm-exnref")
      }
      return Reflect.construct(target, args, newTarget)
    },
  })
  WebAssembly.Module = FakeModule
  try {
    const imports = wasmImportNames(wasmEhGuest())
    assert.deepEqual(imports, ['wasi_snapshot_preview1.fd_write'])
    assert.equal(threwOnce, true)
  } finally {
    WebAssembly.Module = RealModule
  }
})

test('admitWasmProgram admits raw exnref guests and validateWasiAbi reports WASM_EXNREF_UNSUPPORTED on un-lowered CompileError', () => {
  const admitted = admitWasmProgram(wasmEhGuest(), { profile: 'wasi' })
  assert.ok(admitted.imports.includes('wasi_snapshot_preview1.fd_write'))

  // Simulate an engine without native exnref encountering an un-lowered exnref module in validateWasiAbi.
  const RealModule = WebAssembly.Module
  WebAssembly.Module = new Proxy(RealModule, {
    construct() {
      throw new WebAssembly.CompileError("WebAssembly.Module(): invalid value type 'exn', enable with --experimental-wasm-exnref")
    },
  })
  try {
    assert.throws(
      () => validateWasiAbi(wasmEhGuest()),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.equal((err as { code?: string }).code, 'WASM_EXNREF_UNSUPPORTED')
        assert.match(err.message, /--experimental-wasm-exnref/u)
        assert.match(err.message, /Electron 37\+/u)
        return true
      },
    )
  } finally {
    WebAssembly.Module = RealModule
  }
})

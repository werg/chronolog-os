// SPDX-License-Identifier: MIT
// A program that stops and goes on, in one file with its manifest (packages/wasm-os/src/continuation-file.mjs).
import assert from 'node:assert/strict'
import test from 'node:test'
import binaryen from 'binaryen'
import { compileWasmContinuation } from '@chronolog/peer-session/kernel'
import { continuationFile, readContinuationFile } from '../packages/wasm-os/src/continuation-file.mjs'

test('a program and its source come back from one valid module, and a file of another kind is refused', async () => {
  const module = binaryen.parseText('(module (memory 1) (func (export "_start") (local $i i32) (loop $l (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 9))))))')
  const program = await compileWasmContinuation(module.emitBinary(), { maxMemoryBytes: 1 << 16, allowWasi: true })
  module.dispose()
  const { wasm, manifest } = continuationFile(program)
  assert.ok(WebAssembly.validate(wasm))
  const stored = JSON.parse(JSON.stringify(manifest))
  assert.deepEqual(readContinuationFile(stored, wasm), JSON.parse(JSON.stringify(program), (key, value) => key === 'bytes' || key === 'prepared' ? program[key] : value))

  const { moduleBytes, ...old } = stored
  for (const [other, file] of [[old, program.bytes], [stored, wasm.subarray(0, moduleBytes)], [{ ...stored, moduleBytes: moduleBytes - 1 }, wasm]]) {
    assert.throws(() => readContinuationFile(other, file, 'jobs/bc'), /^Error: CONTINUATION_FILE_INVALID:jobs\/bc: /u)
  }
})

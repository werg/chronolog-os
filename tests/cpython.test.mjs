// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef, putPackageDag, putTreeDag } from '@chronolog/records'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { CPYTHON_WASI, putCPythonWasiPackage } from '../packages/wasm-os/src/cpython.mjs'

test('CPython builder checks its pinned digest before opening the ZIP or invoking a compiler', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  await assert.rejects(putCPythonWasiPackage(cas, { archive: Uint8Array.of(80, 75), precompile: true }), /DIGEST_MISMATCH/)
})

const file = process.env.CPYTHON_WASI_ZIP
test('CPython imports from the immutable stdlib and a separate library mount, then writes a guest file', {
  skip: file ? false : 'Set CPYTHON_WASI_ZIP to the pinned CPython WASI release archive',
}, async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 128 * 1024 * 1024 })
  const archive = await readFile(file)
  await assert.rejects(putCPythonWasiPackage(cas, { archive, libraries: ['../mnt'] }), /LIBRARY_NAME/)
  const precompile = process.env.CPYTHON_PRECOMPILE === '1'
  const python = await putCPythonWasiPackage(cas, { archive, libraries: ['demo'], precompile })
  assert.equal(python.manifest.version, CPYTHON_WASI.version)
  assert.equal(python.manifest.tool.libRoot, python.libRoot)
  assert.ok(python.wasmBytes < 8 * 1024 * 1024)
  assert.ok((await cas.get(python.hash)).links.includes(parseCasRef(python.libRoot)))
  const tree = await putTreeDag(cas, { 'demo.py': 'answer = sum(range(100))' })
  const demo = await putPackageDag(cas, {
    name: 'demo', runtime: 'wasi-proc-v3', files: { 'manifest.json': '{}' }, tool: { libRoot: tree.ref },
  })
  const code = [
    'import sys, json, chronolog, demo',
    'assert sys.version_info[:3] == (3, 13, 17)',
    'chronolog.write_file("/tmp/data", json.dumps(dict(total=demo.answer)))',
    'print(chronolog.read_file("/tmp/data").decode())',
  ].join('\n')
  const run = () => executeWasiProcV3({
    cas, partition: 'public', context: {}, inputs: { args: ['python3', '-c', code] },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: python.ref,
      packages: { python3: python.ref, demo: demo.ref },
      maxMemoryBytes: 64 * 1024 * 1024, maxFuel: precompile ? 500_000_000 : 3_000_000_000,
    },
  })
  const result = await run()
  assert.equal(result.output.exitCode, 0, JSON.stringify(result.output))
  assert.equal(result.output.stdout, '{"total": 4950}\n')
  assert.deepEqual(result.output.commands, [])
  assert.deepEqual(await run(), result)
})

// SPDX-License-Identifier: MIT
// A program of the image runs for a proof as it is, and can be proved: its start code asks for the directory it
// is in (wasi_ext.proc_getcwd) and for its environment. What a proof says of a run is in zk-processes.test.ts and run-record.test.ts.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { runWasiProcessForProof, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/materializer'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { PREINSTALLED_DIR, requireImageFiles } from '../packages/wasm-os/src/os.ts'
import { checkProvable } from '../packages/wasm-os/src/zk.ts'

test('the image\'s base64 runs for a proof as it is, with the same outcome', async () => {
  requireImageFiles()
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() }) as unknown as Parameters<typeof runWasiProcessForProof>[0]['cas'] & Parameters<typeof putBlobDag>[0]
  const bytes = new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts/basez/bin/basez')))
  const program = casRef((await putBlobDag(cas, bytes, 'public')).hash)
  const run = await runWasiProcessForProof({
    cas, partition: 'public', context: {},
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel: 100_000_000, maxMemoryBytes: 16 * 1024 * 1024 },
    inputs: { args: ['base64'], stdin: 'proved in the full image', timeMs: 0, intentId: '0'.repeat(64) },
  })
  assert.equal(run.module, program)
  const output = run.output as { stdout?: string, exitCode?: number }
  assert.deepEqual([output.stdout, output.exitCode], ['cHJvdmVkIGluIHRoZSBmdWxsIGltYWdl\n', 0])
})

test('the image\'s base64 can be proved', async () => {
  requireImageFiles()
  const wasmBytes = new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts/basez/bin/basez')))
  const run = await checkProvable({ wasmBytes, args: ['base64'], stdin: new TextEncoder().encode('proved') })
  assert.equal((run.output as { stdout?: string }).stdout, 'cHJvdmVk\n')
})

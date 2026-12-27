// SPDX-License-Identifier: MIT
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ContentAddressedStore, MemoryBytesStore, executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT,
} from '@chronolog/peer-session/kernel'
import { importOciImageToCas } from '../packages/wasm-os/src/oci.ts'
import { present } from './present.ts'

test('a mirrored CPython command runs with its digest-pinned stdlib and no host installation', {
  skip: !process.env.CORE_PYTHON_DIR && 'Prepare Core Python artifacts first',
  timeout: 90000,
}, async () => {
  const blobs = new Map<string, Buffer>()
  const digest = (bytes: Uint8Array) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  async function layer(file: string, mediaType: string) {
    const bytes = await readFile(join(present(process.env.CORE_PYTHON_DIR), file))
    blobs.set('/v2/werg/chronolog-pkg/cpython/blobs/' + digest(bytes), bytes)
    return { mediaType, size: bytes.length, digest: digest(bytes) }
  }
  const layers = await Promise.all([
    layer('cpython.wasm', 'application/vnd.wasm.content.layer.v1+wasm'),
    layer('cpython.lib.zip', 'application/vnd.chronolog.cpython.stdlib.v1+zip'),
  ])
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, layers }))
  blobs.set('/v2/werg/chronolog-pkg/cpython/manifests/' + digest(manifest), manifest)
  const imageRef = 'oci://ghcr.io/werg/chronolog-pkg/cpython@' + digest(manifest)
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const { ref } = await importOciImageToCas(cas, {
    imageRef, name: 'python3',
    fetchFn: async (url: string | URL | Request) => {
      const urlStr = String(url)
      const value = blobs.get(new URL(urlStr).pathname)
      assert.ok(value, urlStr)
      return new Response(new Uint8Array(value))
    },
  })
   // open JSON, read by field
  const { output } = await executeWasiProcV3({
    cas, partition: 'public', context: {},
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: ref,
      packages: { python3: ref }, maxMemoryBytes: 128 * 1024 * 1024, maxFuel: 2_000_000_000,
    },
    inputs: { args: ['python3', '-c', 'import chronolog, csv, json; print(json.dumps(next(csv.reader(["one,two"]))))'] },
  }) as { output: import('./helpers.ts').WasiRunOutput }
  assert.equal(output.exitCode, 0, output.stderr)
  assert.deepEqual(JSON.parse(output.stdout ?? ''), ['one', 'two'])
})

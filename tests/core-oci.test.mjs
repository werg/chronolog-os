// SPDX-License-Identifier: MIT
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ContentAddressedStore, MemoryBytesStore, executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT,
} from '@chronolog/peer-session/kernel'
import { importOciWasmToCas } from '../packages/wasm-os/src/env.mjs'
import { present } from './present.mjs'

test('a mirrored CPython command runs with its digest-pinned stdlib and no host installation', {
  skip: !process.env.CORE_PYTHON_DIR && 'Prepare Core Python artifacts first',
  timeout: 90000,
}, async () => {
  const blobs = new Map()
  const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  async function layer(file, mediaType) {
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
  const { ref } = await importOciWasmToCas(cas, {
    imageRef, name: 'python3',
    fetchFn: async url => {
      const value = blobs.get(new URL(url).pathname)
      assert.ok(value, url)
      return new Response(value)
    },
  })
  /** @type {{ output: any }} */ // open JSON, read by field
  const { output } = await executeWasiProcV3({
    cas, partition: 'public', context: {},
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: ref,
      packages: { python3: ref }, maxMemoryBytes: 128 * 1024 * 1024, maxFuel: 2_000_000_000,
    },
    inputs: { args: ['python3', '-c', 'import chronolog, csv, json; print(json.dumps(next(csv.reader(["one,two"]))))'] },
  })
  assert.equal(output.exitCode, 0, output.stderr)
  assert.deepEqual(JSON.parse(output.stdout), ['one', 'two'])
})

test('the Core interpreter layer carries the license from the pinned CPython 3.13.18 source', {
  skip: !process.env.CORE_PYTHON_DIR && 'Prepare Core Python artifacts first',
}, async () => {
  const { extractZipEntries } = await import('../packages/wasm-os/src/env.mjs')
  const archive = await readFile(join(present(process.env.CORE_PYTHON_DIR), 'cpython.lib.zip'))
  const { LICENSE } = extractZipEntries(archive)
  assert.ok(LICENSE, 'missing CPython license')
  assert.equal(createHash('sha256').update(LICENSE).digest('hex'), '78b12c3a81360b357002334f0e70ea0e92eebf7a9b358805c03c48484945f3bb')
})

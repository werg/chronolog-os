//! `putCasBlob`/`getCasBlob`: blobs past the CAS node cap (a device snapshot holding a display's
//! pixels) round-trip as chunks; small blobs stay the plain node `cas.put` would make.

import test from 'node:test'
import assert from 'node:assert/strict'
import { CAS_BLOB_CHUNK_BYTES, getCasBlob, putCasBlob } from '../packages/riscv-core/ts/index.mjs'
import { createOsTestSession } from './helpers.mjs'

test('CAS blobs: small stay single nodes, 9 MiB round-trips in chunks, a missing chunk is an error', async () => {
  const { app } = await createOsTestSession()
  try {
    const small = new TextEncoder().encode('CRVSNP05 small device state')
    const smallRoot = await putCasBlob(app.cas, small)
    assert.equal(smallRoot, await app.cas.put(small, [], 'public'))
    assert.deepEqual(await getCasBlob(app.cas, smallRoot), small)

    const big = new Uint8Array(9 * 1024 * 1024 + 123)
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >>> 13)) & 0xff
    const child = await app.cas.put(new TextEncoder().encode('ram root'), [], 'public')
    const bigRoot = await putCasBlob(app.cas, big, { children: [child] })
    const index = await app.cas.get(bigRoot, 'public')
    const { chunks } = JSON.parse(new TextDecoder().decode(index.bytes))
    assert.equal(chunks.length, Math.ceil(big.length / CAS_BLOB_CHUNK_BYTES))
    assert.ok(Buffer.from(await getCasBlob(app.cas, bigRoot)).equals(Buffer.from(big)))

    assert.equal(await getCasBlob(app.cas, 'f'.repeat(64)), null)
    const forged = new TextEncoder().encode(JSON.stringify({ format: 'chronolog-chunked-blob/v1', byteLength: 10, chunks: ['e'.repeat(64)] }))
    await assert.rejects(getCasBlob(app.cas, await app.cas.put(forged, [], 'public')), /CAS_BLOB_CHUNK_MISSING/)
  } finally {
    await app.close()
  }
})

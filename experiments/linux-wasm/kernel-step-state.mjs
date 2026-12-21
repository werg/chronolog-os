// SPDX-License-Identifier: MIT
// Storage for the exact automatic adapter wire image. Each memory starts on a
// new 64 KiB Chronolog blob boundary; trace growth cannot shift guest pages.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { CasMissingNodeError, casRef, parseCasRef, putBlobDag, readBlobDag } from '@chronolog/records'

const format = 'chronolog-linux-step-state/v1'
const maxWire = 384 * 1024 * 1024
const maxParts = 1024
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const encoder = new TextEncoder()
const decode = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)

/** @returns {Generator<[string, Uint8Array]>} */
function * split(text) {
  // Only generated, canonical JSON is packed. No JSON decoding of an
  // unadmitted guest image is necessary to hydrate it later.
  const pattern = /"(?:bytes|stack|staging)":"/g
  let cursor = 0
  while (pattern.exec(text)) {
    const start = pattern.lastIndex
    const end = text.indexOf('"', start)
    assert.ok(end >= start)
    if (end > start) {
      yield ['text', encoder.encode(text.slice(cursor, start))]
      const encoded = text.slice(start, end)
      const bytes = Buffer.from(encoded, 'base64')
      assert.equal(bytes.toString('base64'), encoded)
      yield ['binary', bytes]
      cursor = end
    }
    pattern.lastIndex = end + 1
  }
  yield ['text', encoder.encode(text.slice(cursor))]
}

export async function putLinuxState(cas, descriptor, text) {
  const wireBytes = Buffer.byteLength(text)
  assert.ok(wireBytes > 0 && wireBytes <= maxWire)
  const parts = []
  for (const [kind, bytes] of split(text)) {
    assert.ok(parts.length < maxParts)
    const node = await putBlobDag(cas, bytes, 'public')
    parts.push([kind, node.bytes, node.hash])
  }
  const record = { format, descriptor, wireBytes, sha256: sha(text), parts }
  return casRef(await cas.put(encoder.encode(JSON.stringify(record)),
    [parseCasRef(descriptor), ...parts.map(part => part[2])], 'public'))
}

export async function readLinuxState(cas, descriptor, ref) {
  const node = await cas.get(parseCasRef(ref), 'public')
  if (!node) throw new CasMissingNodeError(parseCasRef(ref), 'public')
  assert.ok(node.bytes.length <= 128 * 1024 && node.links.length <= maxParts + 1, 'Linux state index limit')
  const raw = decode(node.bytes)
  const { format: found, descriptor: machine, wireBytes, sha256, parts } = JSON.parse(raw)
  assert.ok(found === format && machine === descriptor, 'Linux machine identity mismatch')
  assert.ok(Number.isSafeInteger(wireBytes) && wireBytes > 0 && wireBytes <= maxWire)
  assert.ok(typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256))
  assert.ok(Array.isArray(parts) && parts.length % 2 === 1 && parts.length <= maxParts)
  assert.equal(raw, JSON.stringify({ format, descriptor, wireBytes, sha256, parts }), 'Noncanonical Linux state index')
  let total = 0
  const links = new Set([parseCasRef(descriptor)])
  for (const [i, part] of parts.entries()) {
    assert.ok(Array.isArray(part) && part.length === 3)
    const [kind, size, hash] = part
    assert.equal(kind, i % 2 ? 'binary' : 'text')
    assert.ok(Number.isSafeInteger(size) && size > 0 && size <= maxWire)
    assert.ok(typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash))
    total += kind === 'binary' ? Math.ceil(size / 3) * 4 : size
    assert.ok(total <= wireBytes, 'Linux state part exceeds envelope')
    links.add(hash)
  }
  assert.equal(total, wireBytes)
  assert.deepEqual([...links].sort(), [...node.links].sort(), 'Linux state links differ')
  const chunks = []
  for (const [kind, size, hash] of parts) {
    const bytes = await readBlobDag(cas, hash, 'public', { canonical: true, maxBytes: size })
    if (!bytes) throw new CasMissingNodeError(hash, 'public')
    assert.equal(bytes.length, size, 'Incomplete Linux checkpoint')
    chunks.push(kind === 'binary' ? Buffer.from(bytes).toString('base64') : decode(bytes))
  }
  const text = chunks.join('')
  assert.equal(sha(text), sha256, 'Linux checkpoint digest mismatch')
  return { text, sha256 }
}

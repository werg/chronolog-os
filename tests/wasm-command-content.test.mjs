//! The reducer's portable codec must read/write the same CAS records as @chronolog/records.
//! Use the actual store and canonical codecs, including malformed but content-addressed graphs.
import assert from 'node:assert/strict'
import test from 'node:test'
import { encodeCanonicalCbor } from '@chronolog/protocol'
import {
  ContentAddressedStore, MemoryBytesStore, decodeTreeNode, encodeTreeNode,
  putBlobDag, putTreeDag, readBlobDag,
} from '@chronolog/records'
import {
  contentHash, createReducerContent, decodeContentRecord, encodeContentRecord, guestPath,
} from '../packages/wasm-jobs/src/content.mjs'

const CHUNK = 65536
const ref = hash => 'cas:sha256-' + hash
const makeCas = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
const bytes = size => Uint8Array.from({ length: size }, (_, i) => (Math.imul(i, 17) + Math.floor(i / CHUNK)) & 255)
function content(cas, limits, reads = []) {
  return createReducerContent({
    get(hash) {
      reads.push(hash)
      const node = cas.getSync(hash, 'public')
      if (!node) throw new Error('TEST_CAS_MISSING:' + hash)
      return JSON.stringify({ bytesHex: Buffer.from(node.bytes).toString('hex'), links: node.links })
    },
    put(value, links) { return cas.putSync(Uint8Array.from(value), links, 'public') },
  }, limits)
}
const invalid = fn => assert.throws(fn, /WASM_CONTENT_INVALID/u)

function branch(cas, children, claimed = children.reduce((n, c) => n + c[1], 0), links) {
  const encoded = encodeCanonicalCbor(new Map([
    ['format', 'chronolog-blob/v1'], ['bytes', BigInt(claimed)],
    ['children', children.map(([hash, size]) => [hash, BigInt(size)])],
  ]))
  return cas.putSync(encoded, links ?? [...new Set(children.map(c => c[0]))].sort(), 'public')
}

test('portable content: canonical CBOR matches the upstream codec, including Unicode map order and integer widths', () => {
  const value = {
    z: 'last', a: [0, 23, 24, 255, 256, 65535, 65536, 0xffffffff, 0x100000000, Number.MAX_SAFE_INTEGER],
    '\u00e4': 'Grüße', '\u{1f642}': '🙂', '\uE000': 'private use', '\u{10000}': 'supplementary', aa: 'ASCII',
  }
  const canonical = new Map(Object.entries(value).map(([k, v]) => [k, Array.isArray(v) ? v.map(BigInt) : v]))
  const encoded = encodeContentRecord(value)
  assert.deepEqual(encoded, encodeCanonicalCbor(canonical))
  assert.deepEqual(decodeContentRecord(encoded), value)
  for (const bad of [Uint8Array.of(0x18, 0x00), Uint8Array.of(0x61, 0xff), Uint8Array.of(0x61, 0x61, 0),
    Uint8Array.of(0xa2, 0x61, 0x61, 0, 0x61, 0x61, 1), Uint8Array.of(0x9f, 0xff),
    Uint8Array.of(0xa2, 0x61, 0x62, 0, 0x61, 0x61, 1), Uint8Array.of(0x19, 0x01)]) invalid(() => decodeContentRecord(bad))
  invalid(() => decodeContentRecord(Uint8Array.from([...Array(8).fill(0x81), 0])))
  invalid(() => decodeContentRecord(new Uint8Array(CHUNK + 1)))
  invalid(() => encodeContentRecord(Number.MAX_SAFE_INTEGER + 1))
  invalid(() => encodeContentRecord(Array(257).fill(0)))
})

test('portable content: reads canonical blobs through the two-level 4 MiB boundary and writes the same canonical DAGs', async () => {
  const cas = makeCas()
  for (const size of [0, 1, CHUNK, CHUNK + 1, CHUNK * 2 + 19, CHUNK * 64 + 7]) {
    const input = bytes(size)
    const root = await putBlobDag(cas, input, 'public')
    const visited = []
    const reader = content(cas, { maxBytes: size }, visited)
    assert.deepEqual(reader.readBlob(ref(root.hash)), input, 'length ' + size)
    assert.equal(reader.remaining(), 0)
    assert.deepEqual(await readBlobDag(cas, root.hash, 'public', { canonical: true, maxBytes: size }), input)
    if (size === CHUNK * 64 + 7) assert.equal(visited.length, 68, 'one root, two branches, 65 payload leaves')
    const writer = content(cas, { maxBytes: size })
    const written = writer.putBlob(input)
    assert.equal(written, ref(root.hash), 'writer topology and root match putBlobDag')
    assert.deepEqual(await readBlobDag(cas, contentHash(written), 'public', { canonical: true, maxBytes: size }), input)
  }
})

test('portable content: tree bytes, links, Unicode filenames and repeated contents match records in both directions', async () => {
  const cas = makeCas()
  const files = { 'ascii.txt': 'same', 'ä/Grüße.txt': 'Grüße 🙂', '🙂/𐀀.txt': 'same', '\uE000.txt': 'private' }
  const tree = await putTreeDag(cas, files, 'public')
  const codec = content(cas, { maxBytes: 1024, maxFiles: 4 })
  assert.deepEqual(codec.readTree(tree.ref), tree.tree.entries)
  for (const [path, fileRef] of Object.entries(tree.tree.entries)) {
    assert.equal(Buffer.from(codec.readBlob(fileRef)).toString(), files[path])
  }
  const writer = content(cas, { maxBytes: 0, maxFiles: 4 })
  const stored = writer.putTree(tree.tree.entries)
  assert.equal(stored, tree.ref)
  const node = cas.getSync(contentHash(stored), 'public')
  assert.deepEqual(node.bytes, encodeTreeNode(tree.tree).bytes)
  assert.deepEqual(decodeTreeNode(node.bytes), tree.tree)
  assert.equal(node.links.length, 3, 'equal contents share a single explicit link')
  invalid(() => content(cas, { maxFiles: 3 }).readTree(tree.ref))
  invalid(() => content(cas, { maxFiles: 3 }).putTree(tree.tree.entries))
})

test('portable content: cumulative byte limits reject before traversing oversized graphs', async () => {
  const cas = makeCas()
  const a = await putBlobDag(cas, bytes(11), 'public')
  const b = await putBlobDag(cas, bytes(13), 'public')
  const visited = []
  const reader = content(cas, { maxBytes: 23 }, visited)
  assert.equal(reader.readBlob(ref(a.hash)).length, 11)
  invalid(() => reader.readBlob(ref(b.hash)))
  assert.equal(reader.remaining(), 12)
  const large = await putBlobDag(cas, bytes(CHUNK + 1), 'public')
  const reads = []
  invalid(() => content(cas, { maxBytes: CHUNK }, reads).readBlob(ref(large.hash)))
  assert.deepEqual(reads, [large.hash], 'the byte claim is bounded before child traversal')
  const writer = content(cas, { maxBytes: 23 })
  writer.putBlob(bytes(11))
  invalid(() => writer.putBlob(bytes(13)))
  assert.equal(writer.remaining(), 12)
  for (const limits of [{ maxBytes: -1 }, { maxBytes: 16 * 1024 * 1024 + 1 }, { maxFiles: 129 }, { maxFiles: -1 }]) {
    invalid(() => content(cas, limits))
  }
})

test('portable content: malformed links, child sizes, topology and excessive depth are rejected', async () => {
  const cas = makeCas()
  const full = cas.putSync(bytes(CHUNK), [], 'public')
  const last = cas.putSync(bytes(1), [], 'public')
  const unrelated = cas.putSync(Uint8Array.of(99), [], 'public')
  const good = branch(cas, [[full, CHUNK], [last, 1]])
  const bad = [
    branch(cas, [[full, CHUNK], [last, 1]], CHUNK + 1, [full, unrelated]),
    branch(cas, [[full, CHUNK], [last, 2]], CHUNK + 1),
    branch(cas, [[full, CHUNK], [last, 1]], CHUNK),
    branch(cas, [[last, 1], [full, CHUNK]], CHUNK + 1),
    branch(cas, [[good, CHUNK], [last, 1]], CHUNK + 1),
    branch(cas, [[full, CHUNK]], CHUNK),
  ]
  for (const hash of bad) {
    invalid(() => content(cas, { maxBytes: 2 * CHUNK }).readBlob(ref(hash)))
    await assert.rejects(() => readBlobDag(cas, hash, 'public', { canonical: true, maxBytes: 2 * CHUNK }), /CAS_BLOB/u)
  }
  const entries = { file: ref(last) }
  const encoded = encodeTreeNode({ format: 'chronolog-tree/v1', entries })
  const wrongTree = cas.putSync(encoded.bytes, [unrelated], 'public')
  invalid(() => content(cas).readTree(ref(wrongTree)))
  const extraTree = cas.putSync(encodeContentRecord({ format: 'chronolog-tree/v1', entries, extra: 1 }), [last], 'public')
  invalid(() => content(cas).readTree(ref(extraTree)))
  const absent = 'a'.repeat(64)
  assert.throws(() => content(cas).readBlob(ref(absent)), /TEST_CAS_MISSING/u, 'missing content stays a retryable host failure')
})

test('portable content: guest paths reject aliases, traversal and invalid references', () => {
  for (const path of ['a', 'dir/name.txt', 'ä/🙂']) assert.equal(guestPath(path), path)
  for (const path of ['', '/absolute', '.', '..', 'a/../b', 'a//b', 'a/', 'a\\b', 'a\0b', 'x'.repeat(256), '🙂'.repeat(64), '\ud800', 'a\udfff']) {
    invalid(() => guestPath(path))
  }
  for (const value of ['hash', 'cas:sha256-' + 'A'.repeat(64), 'cas:sha256-' + '1'.repeat(63), null]) invalid(() => contentHash(value))
})

test('portable content: tree paths share the upstream 512-unit boundary before publication', async () => {
  const cas = makeCas()
  const blob = await putBlobDag(cas, Uint8Array.of(42), 'public')
  const accepted = 'a'.repeat(255) + '/' + 'b'.repeat(254) + '/c'
  const refused = 'a'.repeat(255) + '/' + 'b'.repeat(255) + '/c'
  assert.equal(accepted.length, 512)
  assert.equal(refused.length, 513)
  const codec = content(cas, { maxBytes: 0, maxFiles: 1 })
  const treeRef = codec.putTree({ [accepted]: ref(blob.hash) })
  const tree = cas.getSync(contentHash(treeRef), 'public')
  assert.deepEqual(decodeTreeNode(tree.bytes).entries, { [accepted]: ref(blob.hash) })
  let writes = 0
  const checked = createReducerContent({ get() { throw new Error('unexpected read') },
    put() { writes++; throw new Error('unexpected write') } }, { maxBytes: 0, maxFiles: 1 })
  invalid(() => checked.putTree({ [refused]: ref(blob.hash) }))
  assert.equal(writes, 0)
  assert.throws(() => encodeTreeNode({ format: 'chronolog-tree/v1', entries: { [refused]: ref(blob.hash) } }))
})

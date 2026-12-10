// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ContentAddressedStore, MemoryBytesStore, CasMissingNodeError, casRef, parseCasRef, blobDagIndex,
} from '@chronolog/records'
import { putLinuxState, readLinuxState } from '../experiments/linux-wasm/kernel-step-state.mjs'

const store = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
const encode = value => Buffer.from(JSON.stringify(value))
const page = 65536

test('Linux snapshots keep binary pages aligned across trace growth and direct memory writes', async () => {
  const cas = store()
  const machine = casRef(await cas.put(encode('machine'), [], 'public'))
  const bytes = Buffer.alloc(page * 3, 3)
  bytes.fill(1, 0, page)
  const image = trace => JSON.stringify({ trace, memories: [{ bytes: bytes.toString('base64') }],
    stack: Buffer.alloc(page, 4).toString('base64'), staging: '', entry: 'λ' })
  const before = image('a')
  const a = await putLinuxState(cas, machine, before)
  bytes[page + 13]++
  const after = image('a'.repeat(80000))
  const b = await putLinuxState(cas, machine, after)
  const pages = async ref => {
    const node = await cas.get(parseCasRef(ref), 'public')
    const parts = JSON.parse(Buffer.from(node.bytes)).parts
    const index = await blobDagIndex(cas, parts[1][2], 'public')
    return index.leaves.map(leaf => leaf.hash)
  }
  const [original, changed] = await Promise.all([pages(a), pages(b)])
  assert.deepEqual(changed.map((hash, i) => hash === original[i]), [true, false, true])
  assert.equal((await readLinuxState(cas, machine, a)).text, before)
  assert.equal((await readLinuxState(cas, machine, b)).text, after)
  await assert.rejects(readLinuxState(store(), machine, b), CasMissingNodeError)
})

test('Linux checkpoint admission rejects missing links, wrong machine, expanded parts and forged digest', async () => {
  const cas = store()
  const machine = casRef(await cas.put(encode('machine'), [], 'public'))
  const ref = await putLinuxState(cas, machine, JSON.stringify({ stack: 'AAAA' }))
  const root = await cas.get(parseCasRef(ref), 'public')
  const record = JSON.parse(Buffer.from(root.bytes))
  const reject = async (value, links, message) => {
    const forged = casRef(await cas.put(encode(value), links, 'public'))
    await assert.rejects(readLinuxState(cas, machine, forged), message)
  }
  await assert.rejects(readLinuxState(cas, ref, ref), /identity mismatch/)
  await reject(record, [parseCasRef(machine)], /links differ/)
  await reject({ ...record, sha256: '0'.repeat(64) }, root.links, /digest mismatch/)
  record.parts[1][1] = 1024 * 1024
  await reject(record, root.links, /exceeds envelope/)
})

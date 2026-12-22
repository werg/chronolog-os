// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, MerklePageFile } from '@chronolog/records'
import { REACTOR_WASM_PATH, ReactorMachine } from '../packages/riscv-core/ts/reactor.mjs'
import { present } from './present.mjs'

const pageSize = 65536
const treePageSize = 4096
const budget = 3000n
const step = { maxCycles: budget, advanceMtime: 37n }

test('a resumed RAM read preserves prior stores, cycle count and page charges', {
  skip: !existsSync(REACTOR_WASM_PATH) && 'build the RISC-V reactor with npm run build:riscv',
}, async () => {
  const store = new MemoryBytesStore()
  const warm = new ContentAddressedStore({ store })
  const image = new MerklePageFile({ dbRoot: null, cas: warm, partition: 'public', pageSize: treePageSize,
    onMissingCas: hash => assert.fail('unexpected missing page ' + hash) })
  // Increment and store x5 on the first page, then load x8 from the second.
  // Repeating the whole loop after a fault would change the saved counter.
  const code = Buffer.alloc(24)
  const instructions = [0x00000317, 0x00128293, 0x10533023, 0x00010397, 0xff43b403, 0xff1ff06f]
  instructions.forEach((word, index) => code.writeUInt32LE(word, index * 4))
  const data = new Uint8Array(treePageSize)
  data[0] = 42
  image.writeFrom(0, code)
  image.writeFrom(pageSize, data)
  const ramRoot = image.commit()
  await warm.looseSettled
  const page = await warm.put(data, [], 'public')
  const cold = new ContentAddressedStore({ store })
  const loadExceptPage = async hash => {
    if (hash === page) return
    const node = present(await cold.get(hash, 'public'))
    await Promise.all(node.links.map(loadExceptPage))
  }
  await loadExceptPage(ramRoot)
  assert.equal(cold.getSync(page, 'public'), null)
  const machine = cas => new ReactorMachine({ cas, ramRoot, ramSize: 1 << 20 })
  const reference = machine(warm)
  const expected = reference.step(step)
  assert.equal(expected.stop.kind, 'cycles')
  assert.equal(expected.mcycle, budget)

  const reader = machine(cold)
  const fault = reader.step(step)
  assert.deepEqual(fault.stop, { kind: 'pageMissing', page: 1, hash: page })
  assert.ok(fault.mcycle > 0n && fault.mcycle < budget)
  const remaining = { maxCycles: budget - fault.mcycle }
  assert.deepEqual(reader.resume(remaining), fault)
  assert.ok(await cold.get(page, 'public'))
  assert.deepEqual(reader.resume(remaining), expected)
  assert.deepEqual(reader.snapshot(), reference.snapshot())
  assert.equal(reader.commit(), reference.commit())
  assert.deepEqual(reader.usage, reference.usage)
})

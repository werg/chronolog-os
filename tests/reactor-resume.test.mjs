// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, MerklePageFile } from '@chronolog/records'
import { REACTOR_WASM_PATH, ReactorMachine } from '../packages/riscv-core/ts/reactor.mjs'
import { DevicePageMissing, ReactorMachine as PortableReactorMachine } from '../packages/riscv-core/ts/reactor-machine.mjs'

const pageSize = 65_536
const treePageSize = 4096
const ramSize = 4 * pageSize
const store = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
const pages = (cas, /** @type {string | null} */ dbRoot = null) => new MerklePageFile({
  cas, dbRoot, partition: 'public', pageSize: treePageSize, onMissingCas: hash => assert.fail('Unexpected missing node ' + hash),
})

test('RV64 resumes instruction, load and store misses with exactly the remaining cycles', {
  skip: !existsSync(REACTOR_WASM_PATH) && 'Build the wasm32-unknown-unknown reactor first',
}, () => {
  // The reset PC is RAM_BASE. No firmware, kernel or external machine image.
  const image = Buffer.alloc(ramSize)
  const instructions = [
    0x00010097, // auipc x1, 0x10   (page 1)
    0x0000a103, // lw x2, 0(x1)
    0x00110113, // addi x2, x2, 1
    0x00020197, // auipc x3, 0x20   (page 2 + 12)
    0x0021a023, // sw x2, 0(x3)
  ]
  instructions.forEach((word, index) => image.writeUInt32LE(word, 4 * index))
  image[pageSize] = 41
  image[2 * pageSize] = 113 // other bytes of the destination must survive
  image[3 * pageSize] = 77 // the machine never touches this nonempty page
  const source = store(), file = pages(source)
  file.writeFrom(0, image)
  const ramRoot = file.commit()
  const step = { maxCycles: BigInt(instructions.length), advanceMtime: 3456n }
  const reference = new ReactorMachine({ cas: source, ramRoot, ramSize })
  const expected = reference.step(step)
  assert.deepEqual(expected, { stop: { kind: 'cycles' }, mcycle: 5n, mtime: 3461n })
  const expectedRoot = reference.commit()
  const result = pages(source, expectedRoot)
  assert.equal(result.readRange(2 * pageSize, 1)[0], 113)
  assert.deepEqual(result.readRange(2 * pageSize + 12, 4), Uint8Array.of(42, 0, 0, 0))

  // Opening the file needs the manifest. Every later transfer must be
  // requested explicitly by the running reactor, including the tree node.
  const local = store()
  const transfer = hash => {
    assert.equal(local.getSync(hash, 'public'), null)
    const node = source.getSync(hash, 'public')
    assert.ok(node)
    assert.equal(local.putSync(node.bytes, node.links, 'public'), hash)
  }
  transfer(ramRoot)
  const resumed = new ReactorMachine({ cas: local, ramRoot, ramSize })
  assert.equal(typeof resumed.x.cm_resume, 'function', 'Rebuild the reactor with the resume ABI')
  let outcome = resumed.step(step)
  const expectedFaults = [
    [0, 0n], [0, 0n], [1, 1n], [2, 4n],
  ]
  const seen = []
  while (outcome.stop.kind === 'pageMissing') {
    seen.push([outcome.stop.page, outcome.mcycle])
    assert.equal(outcome.mtime, step.advanceMtime + outcome.mcycle)
    const remaining = { maxCycles: step.maxCycles - outcome.mcycle }
    // Retrying before the requested bytes arrive must retire no instruction.
    assert.deepEqual(resumed.resume(remaining), outcome)
    transfer(outcome.stop.hash)
    outcome = resumed.resume(remaining)
  }
  assert.deepEqual(seen, expectedFaults)
  assert.deepEqual(outcome, expected)
  assert.equal(resumed.commit(), expectedRoot)
  assert.deepEqual(resumed.snapshot(), reference.snapshot())
  assert.equal(resumed.usage.pageWrites, 1)
  assert.deepEqual(resumed.usage, reference.usage)
})

test('a vsock push must answer a status: a void answer is refused, a missing page is retryable', () => {
  const { vsockPushRx, _deviceResult } = PortableReactorMachine.prototype
  let last // the machine `push` made last
  const machine = answer => ({
    missingHash: null,
    x: { cm_vsock_push: () => { last.missingHash = 'ab'.repeat(32); return answer } },
    _withInput: (bytes, fn) => fn(0, bytes.byteLength),
    _deviceResult,
  })
  const push = answer => {
    const m = machine(answer)
    last = m
    return vsockPushRx.call(m, new Uint8Array([1, 2, 3]))
  }
  assert.equal(push(0), undefined)
  assert.throws(() => push(undefined), /^Error: MACHINE_VSOCK_PUSH_FAILED$/u)
  assert.throws(() => push(-2), error => error instanceof DevicePageMissing && error.hash === 'ab'.repeat(32))
  assert.throws(() => push(-3), /^Error: MACHINE_DEVICE_PAGE_LOST$/u)
})

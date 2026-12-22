// SPDX-License-Identifier: MIT
//! A booted image is reused only from this device's own index, for the same boot key, with its
//! pages present. A record that is merely in the store (a peer can publish one), a record for
//! another key, or one whose pages are gone makes the machine boot again.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { BOOT_IMAGE_FORMAT, bootImageKey, findBootImage, rememberBootImage } from '../packages/vm/src/machines.mjs'
import { ownedTempDir } from './temp-dir.mjs'

const hex = s => createHash('sha256').update(s).digest('hex')
const newCas = () => /** @type {any} each vendored package declares its own copy of the class */ (new ContentAddressedStore({ store: new MemoryBytesStore() }))
const enc = s => new TextEncoder().encode(s)

async function machineIn(cas, seed) {
  const snapshot = await cas.put(enc('snapshot ' + seed), [], 'public')
  const ramRoot = await cas.put(enc('ram ' + seed), [], 'public')
  return { format: 'chronolog-machine/v1', snapshot: `cas:sha256-${snapshot}`, ramRoot: `cas:sha256-${ramRoot}`, ramSize: 256 << 20, profile: 1, device: { ninep: /** @type {any} no 9P state yet, as a run reads it */ (null), nextPort: 40000 } }
}

function privateIndex(t) {
  const root = ownedTempDir('vm-images-')
  const dir = join(root, 'index')
  const prior = process.env.CHRONOLOG_VM_IMAGE_INDEX
  process.env.CHRONOLOG_VM_IMAGE_INDEX = dir
  t.after(() => {
    if (prior === undefined) delete process.env.CHRONOLOG_VM_IMAGE_INDEX
    else process.env.CHRONOLOG_VM_IMAGE_INDEX = prior
    rmSync(root, { recursive: true, force: true })
  })
  return dir
}

const keyOf = (n, extra = {}) => ({
  descriptor: `cas:sha256-${hex('descriptor ' + n)}`, emulator: hex('emulator'), bundle: `cas:sha256-${hex('bundle ' + n)}`,
  ramSize: 256 << 20, profile: 1, ...extra,
})

test('a booted image is reused only from this device\'s own index, for its key, with its pages present', async t => {
  const dir = privateIndex(t)
  const cas = newCas()
  const key = keyOf('a')
  const machine = await machineIn(cas, 'a')
  assert.equal(await findBootImage(cas, key), null)

  // A record a peer published for the same key is in the store, but nothing indexed it
  const record = { format: BOOT_IMAGE_FORMAT, ...key, machine: await machineIn(cas, 'peer'), operationId: null, timeMs: null }
  await cas.put(enc(JSON.stringify(record)), [], 'public')
  assert.equal(await findBootImage(cas, key), null, 'a record merely in the store is never reused')

  const hash = await rememberBootImage(cas, key, { machine, operationId: 'vm.boot.1', timeMs: 1 })
  assert.deepEqual(await findBootImage(cas, key), { machine, recordHash: hash })
  assert.equal(existsSync(join(dir, bootImageKey(key) + '.ref')), true, 'the private index keeps it across restarts')
  // Any other key boots
  for (const other of [keyOf('b'), keyOf('a', { ramSize: 512 << 20 }), keyOf('a', { profile: 2 }), keyOf('a', { emulator: hex('other emulator') })]) {
    assert.equal(await findBootImage(cas, other), null)
  }
  // Another store without the record or the machine's pages boots
  const elsewhere = newCas()
  assert.equal(await findBootImage(elsewhere, key), null)
  const links = [machine.snapshot, machine.ramRoot].map(ref => ref.slice('cas:sha256-'.length))
  assert.equal(await elsewhere.put(enc(JSON.stringify({ format: BOOT_IMAGE_FORMAT, ...key, machine, operationId: 'vm.boot.1', timeMs: 1 })), links, 'public'), hash)
  assert.equal(await findBootImage(elsewhere, key), null, 'an image whose pages are gone must boot again')
})

test('an index entry that names another key\'s record, or an index others can write, is not used', async t => {
  const dir = privateIndex(t)
  const cas = newCas()
  const [a, b] = [keyOf('c'), keyOf('d')]
  const hash = await rememberBootImage(cas, a, { machine: await machineIn(cas, 'c') })
  writeFileSync(join(dir, bootImageKey(b) + '.ref'), hash + '\n')
  assert.equal(await findBootImage(cas, b), null, 'a record for another key is not reused')

  // An index directory others can write is not written or read
  chmodSync(dir, 0o755)
  const c = keyOf('e')
  await rememberBootImage(cas, c, { machine: await machineIn(cas, 'e') })
  assert.equal(readdirSync(dir).includes(bootImageKey(c) + '.ref'), false, 'an index others can write is not used')
})

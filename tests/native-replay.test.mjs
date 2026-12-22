// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { ContentAddressedStore, MemoryBytesStore, casRef, parseCasRef } from '@chronolog/records'
import { canonicalJson } from '@chronolog/protocol'
import { createAutomaticUserMachine, parseUserProbe } from '../experiments/linux-reentry/kernel-auto-host.mjs'
import { putNativeCheckpoint, readNativeCheckpoint } from '../experiments/linux-reentry/kernel-checkpoint-cas.mjs'
import { nativeSnapshotFixture } from './native-snapshot-fixture.mjs'
import { mulberry32 } from './chaos/harness.mjs'
import { present } from './present.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const maxFuel = 1_000_000
const page = 65_536

// The fixture boots one zeroed page, then increments a u32 and polls once
// per unit of work. This gives a separate oracle even if *both* paths drift.
for (const seed of [7, 31, 4201]) {
  test('cold replay preserves bytes, work and ordered cuts, seed ' + seed, async () => {
    const rng = mulberry32(seed)
    const config = nativeSnapshotFixture()
    const retained = createAutomaticUserMachine(config)
    const { format, binding } = parseUserProbe(retained.snapshot())
    const admission = { ...config, format, binding }
    const store = new MemoryBytesStore()
    const fresh = () => new ContentAddressedStore({ store })
    const history = []
    let iterations = 0
    for (let index = 0; index < 10; index++) {
      const before = retained.snapshot()
      const { ref } = await putNativeCheckpoint(fresh(), before, admission)
      const loaded = await readNativeCheckpoint(fresh(), ref, admission)
      assert.equal(hash(loaded), hash(before), 'cold checkpoint bytes')
      const cold = createAutomaticUserMachine(config, loaded)
      const boot = index === 0 ? page : 0
      const work = rng.pick([1, 2, 17, 255, page - 1, page, 1 + rng.int(page)])
      const request = { maxFuel, quantumFuel: boot + work }
      const result = retained.advance(request)
      assert.equal(result.status, 'suspended')
      assert.equal(result.fuelUsed, boot + work, 'exact transition charge')
      assert.deepEqual(cold.advance(request), result, 'cold transition outcome')
      const after = retained.snapshot()
      assert.equal(hash(cold.snapshot()), hash(after), 'cold successor bytes')
      iterations += work
      const state = parseUserProbe(after)
      assert.equal(Buffer.from(state.memories[0].bytes, 'base64').readUInt32LE(), iterations, 'guest loop count')
      assert.equal(state.host.instructionFuel, BigInt(iterations), 'cumulative instruction charge')
      assert.equal(state.host.hostFuel, BigInt(page), 'charge boot exactly once')
      assert.equal(state.machineStats.transitions, index + 1, 'one transition per cut')
      assert.equal(state.machineStats.kernelStops, index + 1, 'one stop per cut')
      history.push({ ref, request, successor: hash(after) })
    }
    // Reopen older cuts out of order after the page store has been reused.
    for (const cut of rng.shuffle(history)) {
      const old = createAutomaticUserMachine(config, await readNativeCheckpoint(fresh(), cut.ref, admission))
      assert.equal(old.advance(cut.request).status, 'suspended')
      assert.equal(hash(old.snapshot()), cut.successor, 'historical replay')
    }
  })
}

test('a new manifest cannot relabel a checkpoint with a different snapshot digest', async () => {
  const config = nativeSnapshotFixture()
  const machine = createAutomaticUserMachine(config)
  const before = machine.snapshot()
  const { format, binding } = parseUserProbe(before)
  const admission = { ...config, format, binding }
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const { ref } = await putNativeCheckpoint(cas, before, admission)
  const { bytes, links } = present(await cas.get(parseCasRef(ref), 'public'))
  const manifest = JSON.parse(Buffer.from(bytes).toString())
  manifest.snapshotSha256 = '0'.repeat(64)
  const changed = casRef(await cas.put(Buffer.from(canonicalJson(manifest)), links, 'public'))
  await assert.rejects(readNativeCheckpoint(cas, changed, admission), /snapshot-integrity/, 'snapshot digest mismatch')
  assert.equal(hash(await readNativeCheckpoint(cas, ref, admission)), hash(before))
})

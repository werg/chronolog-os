import assert from 'node:assert/strict'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, CasMissingNodeError, parseCasRef } from '@chronolog/records'
import { createAutomaticUserMachine, parseUserProbe } from '../experiments/linux-reentry/kernel-auto-host.mjs'
import { putNativeCheckpoint, readNativeCheckpoint, readNativeCheckpointWithStats,
  NATIVE_CHECKPOINT_PAGE_BYTES } from '../experiments/linux-reentry/kernel-checkpoint-cas.mjs'
import { nativeSnapshotFixture } from './native-snapshot-fixture.mjs'
import { present } from './present.mjs'

const PAGE = NATIVE_CHECKPOINT_PAGE_BYTES
const decoder = new TextDecoder()
function fixture(maximumPages = 2, initialPages = 1) {
  const config = nativeSnapshotFixture({ maximumPages })
  config.boot.initialPages = initialPages
  const machine = createAutomaticUserMachine(config)
  machine.advance({ maxFuel: 1_000_000, quantumFuel: PAGE + 9 })
  const snapshot = machine.snapshot(), state = parseUserProbe(snapshot)
  return { config, machine, snapshot, admission: { ...config, format: state.format, binding: state.binding } }
}
const metadata = async (cas, ref) => JSON.parse(decoder.decode((await cas.get(parseCasRef(ref), 'public')).bytes))
test('a pristine preboot snapshot cold-hydrates before the first machine transition', async () => {
  const config = nativeSnapshotFixture(), retained = createAutomaticUserMachine(config)
  const source = retained.snapshot(), initial = parseUserProbe(source)
  assert.equal(initial.main.status, 'new')
  assert.deepEqual(initial.host.activeInvocation, { taskId: -1, kind: 'boot' })
  assert.equal(initial.machineStats.transitions, 0)
  assert.equal(initial.main.kernelState, null)
  const admission = { ...config, format: initial.format, binding: initial.binding }
  const store = new MemoryBytesStore()
  const saved = await putNativeCheckpoint(new ContentAddressedStore({ store }), source, admission)
  const hydrated = await readNativeCheckpoint(new ContentAddressedStore({ store }), saved.ref, admission)
  assert.equal(hydrated, source)
  const cold = createAutomaticUserMachine(config, hydrated)
  assert.equal(cold.snapshot(), source)
  const request = { maxFuel: 1_000_000, quantumFuel: PAGE + 9 }
  const first = retained.advance(request)
  assert.equal(first.status, 'suspended')
  assert.deepEqual(cold.advance(request), first)
  assert.equal(cold.snapshot(), retained.snapshot())
})

test('exact canonical snapshots round-trip through cold CAS and the actual automatic adapter', async () => {
  const env = fixture(), store = new MemoryBytesStore(), cas = new ContentAddressedStore({ store })
  const first = await putNativeCheckpoint(cas, env.snapshot, env.admission)
  assert.ok(first.imagePagesWritten > 0)
  const repeated = await putNativeCheckpoint(cas, env.snapshot, env.admission)
  assert.equal(repeated.ref, first.ref); assert.equal(repeated.nodesWritten, 0); assert.equal(repeated.imagePagesWritten, 0)
  const coldCas = new ContentAddressedStore({ store })
  const received = await readNativeCheckpoint(coldCas, first.ref, env.admission)
  assert.equal(received, env.snapshot)
  const cold = createAutomaticUserMachine(env.config, received)
  const expected = env.machine.advance({ maxFuel: 1_000_000, quantumFuel: 17 })
  assert.deepEqual(cold.advance({ maxFuel: 1_000_000, quantumFuel: 17 }), expected)
  assert.equal(cold.snapshot(), env.machine.snapshot())
  const next = await putNativeCheckpoint(cas, cold.snapshot(), env.admission)
  assert.equal(next.imagePagesWritten, 1, 'a normal loop changes one guest page; unchanged control images are reused')
  assert.notEqual(next.ref, first.ref)
  assert.equal(await readNativeCheckpoint(new ContentAddressedStore({ store }), next.ref, env.admission), cold.snapshot())
  assert.equal(await readNativeCheckpoint(new ContentAddressedStore({ store }), first.ref, env.admission), env.snapshot)
})

test('larger positive images reuse identical pages while retaining every ordered occurrence and partial metadata page', async () => {
  const env = fixture(64, 64), store = new MemoryBytesStore(), cas = new ContentAddressedStore({ store })
  const saved = await putNativeCheckpoint(cas, env.snapshot, env.admission)
  const root = await metadata(cas, saved.ref)
  const guest = await metadata(cas, root.regions[0].ref)
  assert.equal(guest.bytes, 64 * PAGE); assert.equal(guest.pages.length, 64)
  assert.equal(new Set(guest.pages.slice(1)).size, 1, 'equal zero pages share content without losing their offsets')
  const layout = await metadata(cas, root.layoutRef)
  assert.ok(layout.bytes % PAGE > 0)
  const tail = present(await cas.get(parseCasRef(layout.pages.at(-1)), 'public'))
  assert.equal(tail.bytes.length, layout.bytes % PAGE)
  const reachable = await cas.reachable([parseCasRef(saved.ref)])
  for (const reference of [root.layoutRef, ...root.regions.map(region => region.ref), ...guest.pages, ...layout.pages]) {
    assert.ok(reachable.has(parseCasRef(reference)), 'the manifest retains the complete page graph')
  }
  const { snapshot: restored, stats } = await readNativeCheckpointWithStats(new ContentAddressedStore({ store }), saved.ref, env.admission)
  assert.equal(restored, env.snapshot)
  // One nonzero guest page, 63 identical zero pages and a control stack.
  assert.equal(saved.imagePageLookups, 3)
  assert.equal(saved.imagePageHashBytes, 3 * PAGE)
  assert.equal(stats.imagePageReads, 3)
  assert.equal(stats.imagePageBytesRead, 3 * PAGE)
  assert.equal(stats.imagePageHits, 62)
  assert.equal(saved.maxImageChunkBytes, 3 * PAGE)
  assert.equal(stats.maxImageChunkBytes, 3 * PAGE)
  const cold = createAutomaticUserMachine(env.config, restored)
  cold.advance({ maxFuel: 1_000_000, quantumFuel: 5 })
  env.machine.advance({ maxFuel: 1_000_000, quantumFuel: 5 })
  assert.equal(cold.snapshot(), env.machine.snapshot())
})

test('ordinary missing/corrupt graph validation fails before any Wasm construction and preserves the original graph', async () => {
  const env = fixture(), cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const saved = await putNativeCheckpoint(cas, env.snapshot, env.admission), root = await metadata(cas, saved.ref)
  const guest = await metadata(cas, root.regions[0].ref), missingHash = parseCasRef(guest.pages[0])
  const missing = { get: (hash, ...args) => hash === missingHash ? Promise.resolve(null) : cas.get(hash, ...args) }
  await assert.rejects(readNativeCheckpoint(missing, saved.ref, env.admission), error => error instanceof CasMissingNodeError && error.hash === missingHash)
  const corrupt = { get: async (hash, ...args) => hash === missingHash ? { bytes: new Uint8Array([1]), links: [] } : cas.get(hash, ...args) }
  await assert.rejects(readNativeCheckpoint(corrupt, saved.ref, env.admission), /node-digest/u)
  assert.equal(await readNativeCheckpoint(cas, saved.ref, env.admission), env.snapshot)
})

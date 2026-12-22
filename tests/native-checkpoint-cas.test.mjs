import assert from 'node:assert/strict'
import test from 'node:test'
import { canonicalJson } from '@chronolog/protocol'
import { ContentAddressedStore, MemoryBytesStore, CasMissingNodeError, casRef, computeCasHash, parseCasRef } from '@chronolog/records'
import { createAutomaticUserMachine, parseUserProbe, stringifyUserProbe } from '../experiments/linux-reentry/kernel-auto-host.mjs'
import { putNativeCheckpoint, readNativeCheckpoint, readNativeCheckpointWithStats,
  NATIVE_CHECKPOINT_PAGE_BYTES } from '../experiments/linux-reentry/kernel-checkpoint-cas.mjs'
import { nativeSnapshotFixture } from './native-snapshot-fixture.mjs'
import { present } from './present.mjs'

const PAGE = NATIVE_CHECKPOINT_PAGE_BYTES
const encoder = new TextEncoder(), decoder = new TextDecoder()
function fixture(maximumPages = 2, initialPages = 1) {
  const config = nativeSnapshotFixture({ maximumPages })
  config.boot.initialPages = initialPages
  const machine = createAutomaticUserMachine(config)
  machine.advance({ maxFuel: 1_000_000, quantumFuel: PAGE + 9 })
  const snapshot = machine.snapshot(), state = parseUserProbe(snapshot)
  return { config, machine, snapshot, admission: { ...config, format: state.format, binding: state.binding } }
}
const metadata = async (cas, ref) => JSON.parse(decoder.decode((await cas.get(parseCasRef(ref), 'public')).bytes))
const putMetadata = async (cas, value, refs) => casRef(await cas.put(encoder.encode(canonicalJson(value)),
  [...new Set(refs.map(parseCasRef))].sort(), 'public'))
const manifestLinks = manifest => [manifest.layoutRef, ...manifest.regions.map(region => region.ref)]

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

test('chunked capture matches full-page hashes for a nonzero repeated image and a short staging tail', async () => {
  const env = fixture(), state = parseUserProbe(env.snapshot)
  // Exercise both sides of the three-page base64 boundary. Distinct repeated
  // pages outnumber the eight cache slots, so some must be fetched again.
  const staging = Buffer.concat([...Array.from({ length: 20 }, (_, i) => Buffer.alloc(PAGE, 1 + i % 10)),
    Buffer.from([0, 2, 127, 255])])
  state.main.staging = staging.toString('base64')
  const snapshot = stringifyUserProbe(state), store = new MemoryBytesStore(), cas = new ContentAddressedStore({ store })
  const occurrences = []
  for (let start = 0; start < staging.length; start += PAGE)
    occurrences.push(computeCasHash(staging.subarray(start, start + PAGE)))
  const hashes = new Set(occurrences)
  let reads = 0
  const traced = { get: (/** @type {string} */ hash, /** @type {[any?, any?]} */ ...args) => {
    if (hashes.has(hash)) reads++
    return cas.get(hash, ...args)
  }, put: (/** @type {Parameters<typeof cas.put>} */ ...args) => cas.put(...args) }
  const saved = await putNativeCheckpoint(traced, snapshot, env.admission)
  assert.equal(reads, hashes.size, 'one write probe per distinct staging page')
  const root = await metadata(cas, saved.ref), region = root.regions.find(item => item.path.at(-1) === 'staging')
  const descriptor = await metadata(cas, region.ref)
  assert.deepEqual(descriptor.pages.map(parseCasRef), occurrences)
  reads = 0
  const restored = await readNativeCheckpointWithStats(traced, saved.ref, env.admission)
  assert.equal(restored.snapshot, snapshot)
  assert.equal(restored.stats.imagePageHits, 8)
  assert.equal(reads, occurrences.length - 8)

  // A repeated hash must fit the local page size even on a cache hit.
  descriptor.pages[descriptor.pages.length - 1] = descriptor.pages[0]
  region.ref = await putMetadata(cas, descriptor, descriptor.pages)
  const malformed = await putMetadata(cas, root, manifestLinks(root))
  await assert.rejects(readNativeCheckpoint(cas, malformed, env.admission), /page-shape/u)
  // Nothing observed in earlier reads authorizes a later absent page.
  const missing = { get: (hash, ...args) => hash === occurrences[0] ? null : cas.get(hash, ...args) }
  await assert.rejects(readNativeCheckpoint(missing, saved.ref, env.admission), CasMissingNodeError)
})

test('ordinary missing/corrupt graph validation fails before any Wasm construction and preserves the original graph', async () => {
  const env = fixture(), cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const saved = await putNativeCheckpoint(cas, env.snapshot, env.admission), root = await metadata(cas, saved.ref)
  const guest = await metadata(cas, root.regions[0].ref), missingHash = parseCasRef(guest.pages[0])
  const missing = { get: (hash, ...args) => hash === missingHash ? Promise.resolve(null) : cas.get(hash, ...args) }
  await assert.rejects(readNativeCheckpoint(missing, saved.ref, env.admission), error => error instanceof CasMissingNodeError && error.hash === missingHash)
  const corrupt = { get: async (hash, ...args) => hash === missingHash ? { bytes: new Uint8Array([1]), links: [] } : cas.get(hash, ...args) }
  await assert.rejects(readNativeCheckpoint(corrupt, saved.ref, env.admission), /node-digest/u)
  const shortPage = casRef(await cas.put(new Uint8Array(PAGE - 1), [], 'public'))
  const shortRegion = { ...guest, pages: [shortPage, ...guest.pages.slice(1)] }
  const shortRegionRef = await putMetadata(cas, shortRegion, shortRegion.pages)
  const changed = { ...root, regions: [{ ...root.regions[0], ref: shortRegionRef }, ...root.regions.slice(1)] }
  const changedRef = await putMetadata(cas, changed, manifestLinks(changed))
  await assert.rejects(readNativeCheckpoint(cas, changedRef, env.admission), /page-shape/u)
  assert.equal(await readNativeCheckpoint(cas, saved.ref, env.admission), env.snapshot)
})

test('strict root, descriptor, path and aggregate bounds are checked before image hydration', async () => {
  const env = fixture(), cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const saved = await putNativeCheckpoint(cas, env.snapshot, env.admission), root = await metadata(cas, saved.ref)
  const guest = await metadata(cas, root.regions[0].ref), imageHashes = new Set(guest.pages.map(parseCasRef))
  const mutations = [
    value => { value.format = 'unqualified-format' },
    value => { value.admission = 'self-approved' },
    value => { value.binding = 'f'.repeat(64) },
    value => { value.pageBytes++ },
    value => { value.imageBytes = Number.MAX_SAFE_INTEGER },
    value => { value.snapshotBytes = Number.MAX_SAFE_INTEGER },
    value => { value.snapshotBytes-- },
    value => { value.pages = Number.MAX_SAFE_INTEGER },
    value => { value.extra = [] },
    value => { value.regions[0].path = ['unlisted', 0] },
    value => { value.regions[1].path = ['unlisted', 1] },
    value => { value.regions.push({ ...value.regions[0] }) },
  ]
  for (const mutate of mutations) {
    const changed = structuredClone(root); mutate(changed)
    const ref = await putMetadata(cas, changed, manifestLinks(changed))
    let imageReads = 0
    const traced = { get: (hash, ...args) => { if (imageHashes.has(hash)) imageReads++; return cas.get(hash, ...args) } }
    await assert.rejects(readNativeCheckpoint(traced, ref, env.admission))
    assert.equal(imageReads, 0)
  }
  // 1,024 ordered references fit the explicit descriptor ceiling but exceed
  // ordinary protocol JSON's 64 KiB. Exercise that real wire boundary without
  // ever allocating or loading a large guest memory for this format check.
  const manyPages = Array(1024).fill(guest.pages[0])
  const largeDescriptor = encoder.encode(canonicalJson({ ...guest, bytes: 1024 * PAGE, pages: manyPages },
    { maxBytes: 128 * 1024, maxNodes: 4000, maxDepth: 8 }))
  assert.ok(largeDescriptor.length > PAGE)
  const largeRef = casRef(await cas.put(largeDescriptor, [parseCasRef(guest.pages[0])], 'public'))
  const differentLayout = structuredClone(root)
  differentLayout.regions[0].ref = largeRef
  differentLayout.imageBytes += 1024 * PAGE - guest.bytes
  differentLayout.pages += manyPages.length - guest.pages.length
  const differentRef = await putMetadata(cas, differentLayout, manifestLinks(differentLayout))
  let imageReads = 0
  const traced = { get: (hash, ...args) => { if (imageHashes.has(hash)) imageReads++; return cas.get(hash, ...args) } }
  await assert.rejects(readNativeCheckpoint(traced, differentRef, env.admission), /layout-image-size/u)
  assert.equal(imageReads, 0)
  const unlinked = await putMetadata(cas, root, [])
  await assert.rejects(readNativeCheckpoint(cas, unlinked, env.admission), /manifest-links/u)
  const pretty = casRef(await cas.put(encoder.encode(JSON.stringify(root, null, 2)), manifestLinks(root).map(parseCasRef), 'public'))
  await assert.rejects(readNativeCheckpoint(cas, pretty, env.admission), /canonical-metadata/u)
  const privateCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const original = present(await cas.get(parseCasRef(saved.ref), 'public'))
  await privateCas.put(original.bytes, original.links, 'private')
  await assert.rejects(readNativeCheckpoint(privateCas, saved.ref, env.admission), CasMissingNodeError)
})

test('admission precedes persistence and receiving policy is captured before asynchronous reads', async () => {
  const env = fixture(), cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  let writes = 0
  const counted = { get: (/** @type {Parameters<typeof cas.get>} */ ...args) => cas.get(...args),
    put: (/** @type {Parameters<typeof cas.put>} */ ...args) => { writes++; return cas.put(...args) } }
  await assert.rejects(putNativeCheckpoint(counted, JSON.stringify(parseUserProbe(env.snapshot),
    (_key, value) => typeof value === 'bigint' ? { bigint: String(value) } : value, 2), env.admission), /canonical-snapshot/u)
  assert.equal(writes, 0)
  const malformed = parseUserProbe(env.snapshot); malformed.main.depth = -1
  await assert.rejects(putNativeCheckpoint(counted, stringifyUserProbe(malformed), env.admission), /task-depth/u)
  assert.equal(writes, 0)
  const saved = await putNativeCheckpoint(cas, env.snapshot, env.admission)
  /** @type {PromiseWithResolvers<unknown>} */
  const { promise: barrier, resolve: release } = Promise.withResolvers()
  const delayed = { get: async (/** @type {Parameters<typeof cas.get>} */ ...args) => { await barrier; return cas.get(...args) } }
  const options = { ...env.admission, limits: { maximumMetadataBytes: 16 * 1024 * 1024 } }
  const pending = readNativeCheckpoint(delayed, saved.ref, options)
  options.binding = '0'.repeat(64); options.limits.maximumMetadataBytes = 1
  release(undefined)
  assert.equal(await pending, env.snapshot)
})

test('page deduplication preserves shared memory IDs and distinct equal-content regions', async () => {
  const env = fixture(), state = parseUserProbe(env.snapshot)
  // This conditional layout exercises the codec, not execution ancestry. The
  // adapter's positive cold-execution checks use generated checkpoints above.
  state.memories.push(...[1, 2].map(id => ({ id: `user:${id}`, pages: 2, maximumPages: 256,
    bytes: Buffer.alloc(2 * PAGE).toString('base64') })))
  state.host.nextMemory = 3; state.host.nextImage = 4
  state.tasks = [0, 1, 2].map(id => ({ id, entry: { kind: 'table', fn: 0, arg: 0, name: `task${id}` },
    taskAddress: 256 + id * 256, status: 'new', depth: 0, pending: null, completion: null,
    frames: [], suspendedInstances: [], user: { imageId: id + 1, memoryId: id < 2 ? 'user:1' : 'user:2', entry: { kind: 'start' } },
    pendingImage: null, staging: null, kernelState: null, userState: null }))
  // All three synthetic running_cpu words in the zero-filled kernel are 0.
  state.main.pending.ownerIds = [0, 1, 2]
  const snapshot = stringifyUserProbe(state), cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const saved = await putNativeCheckpoint(cas, snapshot, env.admission), root = await metadata(cas, saved.ref)
  assert.equal(root.regions[1].ref, root.regions[2].ref, 'equal binary regions share one page descriptor')
  const restored = await readNativeCheckpoint(cas, saved.ref, env.admission)
  assert.equal(restored, snapshot)
  const received = parseUserProbe(restored)
  assert.equal(received.tasks[0].user.memoryId, received.tasks[1].user.memoryId)
  assert.notEqual(received.tasks[0].user.memoryId, received.tasks[2].user.memoryId)
  assert.equal(received.memories[1].id, 'user:1'); assert.equal(received.memories[2].id, 'user:2')
})

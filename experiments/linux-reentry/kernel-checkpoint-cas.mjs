// SPDX-License-Identifier: MIT
// Paged persistence for the already validated native snapshot format. This is a
// pure CAS codec, not a checkpoint acceptance engine or an effect journal.
import { createHash } from 'node:crypto'
import { canonicalJson } from '@chronolog/protocol'
import { CasMissingNodeError, casRef, computeCasHash, parseCasRef } from '@chronolog/records'
import { admitAutomaticMachineSnapshot, nativeSnapshotLimits, NATIVE_SNAPSHOT_ADMISSION_FORMAT,
  parseBoundedNativeSnapshot } from './kernel-snapshot-admission.mjs'
import { stringifyUserProbe } from './kernel-auto-host.mjs'

export const NATIVE_CHECKPOINT_CAS_FORMAT = 'chronolog-native-checkpoint-pages/v1'
export const NATIVE_CHECKPOINT_REGION_FORMAT = 'chronolog-native-checkpoint-region/v1'
export const NATIVE_CHECKPOINT_PAGE_BYTES = 65_536
const PAGE = NATIVE_CHECKPOINT_PAGE_BYTES
const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_REGION_DESCRIPTOR_BYTES = 128 * 1024
const MANIFEST_LIMITS = { maxBytes: MAX_MANIFEST_BYTES, maxNodes: 20_000, maxDepth: 12 }
const DESCRIPTOR_LIMITS = { maxBytes: MAX_REGION_DESCRIPTOR_BYTES, maxNodes: 4_000, maxDepth: 8 }
const MAX_REGION_BYTES = 80 * 1024 * 1024
const MAX_REGION_PAGES = MAX_REGION_BYTES / PAGE
const REF = /^cas:sha256-[0-9a-f]{64}$/u
const HEX = /^[0-9a-f]{64}$/u
const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true })
const digest = value => createHash('sha256').update(value).digest('hex')
const fail = label => { throw new Error(`NATIVE_CHECKPOINT_INVALID:${label}`) }
const check = (condition, label) => { if (!condition) fail(label) }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const integer = (value, maximum, label) => check(Number.isSafeInteger(value) && value >= 0 && value <= maximum, label)
const keys = (value, fields, label) => check(object(value) && Object.keys(value).length === fields.length &&
  fields.every(key => Object.hasOwn(value, key)), label)
const reference = value => { check(typeof value === 'string' && REF.test(value), 'reference'); return value }
const sortedLinks = refs => [...new Set(refs.map(value => parseCasRef(reference(value))))].sort()
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)
// The ordinary protocol JSON limit is 64 KiB. A bounded 1,024-page memory
// descriptor can exceed it even when every page has identical content.
const encoded = (value, limits) => encoder.encode(canonicalJson(value, limits))

// Capture every admission field used after an await. Compiled Wasm modules and
// code bytes are neither cloned nor read here; only the trusted state inventory
// is needed. A caller cannot change the receiving policy midway through reads.
function captureAdmission(options) {
  const programs = Object.fromEntries(Object.entries(options.programs).map(([name, program]) => [name, {
    hash: program.hash, globals: [...program.globals], stackPages: program.stackPages,
    ...(program.inventory ? { inventory: {
      asyncifyStateGlobal: program.inventory.asyncifyStateGlobal, pollEnabledGlobal: program.inventory.pollEnabledGlobal,
      tables: program.inventory.tables.map(table => ({ minimum: table.minimum, exports: [...table.exports] })),
    } } : {}),
  }]))
  const execution = options.execution ? { ...options.execution, policy: { ...options.execution.policy },
    ...(options.execution.userInterruptABI ? { userInterruptABI: { ...options.execution.userInterruptABI } } : {}),
    ...(options.execution.userWorkFrontiers ? { userWorkFrontiers: [...options.execution.userWorkFrontiers] } : {}) } : undefined
  const boot = { initialPages: options.boot.initialPages, maximumPages: options.boot.maximumPages,
    guestSliceFuel: options.boot.guestSliceFuel, bootTaskAddress: options.boot.bootTaskAddress }
  const limits = nativeSnapshotLimits(execution, options.limits)
  check(typeof options.format === 'string' && options.format.length <= 128 && HEX.test(options.binding), 'binding')
  return { format: options.format, binding: options.binding, programs, boot, ...(execution ? { execution } : {}), limits }
}
function bounds(admission) {
  const limits = admission.limits
  const imageBytes = limits.maximumImageBytes + limits.maximumControlBytes + limits.maximumStagingBytes
  const maxRegions = 1 + limits.maxTasks + 4 * (limits.maxTasks + 1)
  return { imageBytes, maxRegions,
    maxPages: Math.ceil((imageBytes + limits.maximumMetadataBytes) / PAGE) + maxRegions,
    encodedBytes: 4 * Math.ceil(imageBytes / 3) + limits.maximumMetadataBytes }
}

// Paths are derived from the fixed native schema, never an arbitrary path
// instruction supplied by the manifest. Memory aliases remain in the layout;
// identical bytes can share CAS pages without merging distinct memory IDs.
function slots(state, admission) {
  const maximumTasks = admission.limits.maxTasks
  check(object(state) && Array.isArray(state.memories) && state.memories.length <= maximumTasks + 1 &&
    Array.isArray(state.tasks) && state.tasks.length <= maximumTasks && object(state.main), 'layout-inventory')
  const result = []
  const add = (owner, key, path, kind, expected) => {
    check(object(owner) && typeof owner[key] === 'string', 'layout-region')
    result.push({ owner, key, path, kind, expected })
  }
  state.memories.forEach((memory, index) => {
    check(object(memory), 'layout-memory')
    integer(memory.pages, admission.limits.maximumImageBytes / PAGE, 'layout-memory-pages')
    check(memory.pages > 0, 'layout-memory-pages')
    add(memory, 'bytes', ['memories', index, 'bytes'], 'memory', memory.pages * PAGE)
  })
  const stack = (owner, path, programName) => {
    const program = admission.programs[programName]
    check(program !== undefined, 'layout-program')
    integer(program.stackPages, 256, 'layout-stack-pages'); check(program.stackPages > 0, 'layout-stack-pages')
    add(owner, 'stack', [...path, 'stack'], 'control', program.stackPages * PAGE)
  }
  for (const [task, path] of [[state.main, ['main']], ...state.tasks.map((task, index) => [task, ['tasks', index]])]) {
    check(object(task), 'layout-task')
    if (task.kernelState !== null) stack(task.kernelState, [...path, 'kernelState'], 'kernel')
    if (task.userState !== null) {
      check(object(task.user), 'layout-user')
      stack(task.userState, [...path, 'userState'], admission.execution?.userReentry === 'signals-exec/v1' ? task.user.program : 'user')
    }
    if (task.staging !== null) add(task, 'staging', [...path, 'staging'], 'staging', null)
    if (Object.hasOwn(task, 'replacement') && task.replacement !== null) {
      check(object(task.replacement) && object(task.replacement.user), 'layout-replacement')
      stack(task.replacement.state, [...path, 'replacement', 'state'], task.replacement.user.program)
    }
  }
  return result
}

async function node(cas, ref, maxBytes, maxLinks) {
  const hash = parseCasRef(reference(ref))
  const found = await cas.get(hash, 'public', { cache: false })
  if (found === null) throw new CasMissingNodeError(hash, 'public')
  check(found.bytes instanceof Uint8Array && found.bytes.length <= maxBytes && Array.isArray(found.links) &&
    found.links.length <= maxLinks, 'node-limit')
  check(computeCasHash(found.bytes, found.links) === hash, 'node-digest')
  return found
}
function readCanonical(found, limits) {
  let text
  try { text = decoder.decode(found.bytes) } catch { fail('utf8') }
  const value = parseBoundedNativeSnapshot(text, limits)
  check(canonicalJson(value, limits) === text, 'canonical-metadata')
  return value
}

/**
 * Persist one adapter-generated canonical snapshot. All structural admission
 * happens before a CAS write. Unchanged binary pages are reused by hash; current
 * capture still scans and hashes all image bytes. Return the root only after its
 * complete graph exists. The caller's normal checkpoint policy owns retention.
 */
export async function putNativeCheckpoint(cas, snapshot, suppliedAdmission) {
  const admission = captureAdmission(suppliedAdmission), limit = bounds(admission)
  const state = admitAutomaticMachineSnapshot(snapshot, admission)
  check(stringifyUserProbe(state) === snapshot, 'canonical-snapshot')
  const sourceBytes = Buffer.byteLength(snapshot, 'utf8'), sourceHash = digest(snapshot)
  const regions = slots(state, admission)
  check(regions.length <= limit.maxRegions, 'region-count')
  const stats = { imageBytes: 0, pages: 0, imagePagesWritten: 0, nodesWritten: 0 }
  const put = async (bytes, links, imagePage = false) => {
    const expected = computeCasHash(bytes, links)
    const existing = await cas.get(expected, 'public', { cache: false })
    if (existing === null) {
      check(await cas.put(bytes, links, 'public', { cache: false }) === expected, 'write-digest')
      stats.nodesWritten++
      if (imagePage) stats.imagePagesWritten++
    } else check(computeCasHash(existing.bytes, existing.links) === expected, 'existing-node-digest')
    return casRef(expected)
  }
  const writeRegion = async (bytes, imageRegion) => {
    check(bytes.length <= (imageRegion ? MAX_REGION_BYTES : admission.limits.maximumMetadataBytes), 'region-bytes')
    const pages = []
    for (let at = 0; at < bytes.length; at += PAGE) {
      pages.push(await put(bytes.subarray(at, Math.min(at + PAGE, bytes.length)), [], imageRegion))
      check(++stats.pages <= limit.maxPages, 'page-count')
    }
    const descriptor = { format: NATIVE_CHECKPOINT_REGION_FORMAT, bytes: bytes.length, pages }
    return put(encoded(descriptor, DESCRIPTOR_LIMITS), sortedLinks(pages))
  }
  const savedRegions = []
  for (const region of regions) {
    const bytes = Buffer.from(region.owner[region.key], 'base64')
    stats.imageBytes += bytes.length; check(stats.imageBytes <= limit.imageBytes, 'image-bytes')
    region.owner[region.key] = ''
    savedRegions.push({ path: region.path, ref: await writeRegion(bytes, true) })
  }
  const layout = encoder.encode(stringifyUserProbe(state))
  const layoutRef = await writeRegion(layout, false)
  const manifest = { format: NATIVE_CHECKPOINT_CAS_FORMAT, admission: NATIVE_SNAPSHOT_ADMISSION_FORMAT,
    machineFormat: state.format, binding: state.binding, pageBytes: PAGE,
    snapshotBytes: sourceBytes, snapshotSha256: sourceHash,
    imageBytes: stats.imageBytes, layoutBytes: layout.length, pages: stats.pages,
    layoutRef, regions: savedRegions }
  const bytes = encoded(manifest, MANIFEST_LIMITS)
  check(bytes.length <= MAX_MANIFEST_BYTES, 'manifest-limit')
  const ref = await put(bytes, sortedLinks([layoutRef, ...savedRegions.map(region => region.ref)]))
  return { ref, ...stats }
}

/**
 * Read a bounded public graph, restore every binary region, verify the exact
 * canonical full snapshot bytes, then run native state admission. No Wasm object
 * is created here. Missing nodes use the existing CAS demand-hydration error.
 */
export async function readNativeCheckpoint(cas, suppliedRef, suppliedAdmission) {
  const ref = reference(suppliedRef), admission = captureAdmission(suppliedAdmission), limit = bounds(admission)
  const root = await node(cas, ref, MAX_MANIFEST_BYTES, limit.maxRegions + 1)
  const manifest = readCanonical(root, MANIFEST_LIMITS)
  keys(manifest, ['format', 'admission', 'machineFormat', 'binding', 'pageBytes', 'snapshotBytes', 'snapshotSha256',
    'imageBytes', 'layoutBytes', 'pages', 'layoutRef', 'regions'], 'manifest-fields')
  check(manifest.format === NATIVE_CHECKPOINT_CAS_FORMAT && manifest.admission === NATIVE_SNAPSHOT_ADMISSION_FORMAT &&
    manifest.machineFormat === admission.format && manifest.binding === admission.binding && manifest.pageBytes === PAGE, 'manifest-binding')
  integer(manifest.snapshotBytes, limit.encodedBytes, 'snapshot-bytes')
  integer(manifest.imageBytes, limit.imageBytes, 'image-bytes')
  integer(manifest.layoutBytes, admission.limits.maximumMetadataBytes, 'layout-bytes')
  integer(manifest.pages, limit.maxPages, 'page-count')
  check(typeof manifest.snapshotSha256 === 'string' && HEX.test(manifest.snapshotSha256), 'snapshot-digest')
  reference(manifest.layoutRef)
  check(Array.isArray(manifest.regions) && manifest.regions.length <= limit.maxRegions, 'region-count')
  for (const region of manifest.regions) {
    keys(region, ['path', 'ref'], 'region-fields'); reference(region.ref)
    check(Array.isArray(region.path) && region.path.length >= 2 && region.path.length <= 5 &&
      region.path.every(item => (typeof item === 'string' && item.length <= 32) || (Number.isSafeInteger(item) && item >= 0 && item < admission.limits.maxTasks + 1)), 'region-path')
  }
  check(same(root.links, sortedLinks([manifest.layoutRef, ...manifest.regions.map(region => region.ref)])), 'manifest-links')

  let totalPages = 0, imageBytes = 0
  const descriptors = new Map()
  async function descriptor(ref, maximum) {
    let value = descriptors.get(ref)
    if (value === undefined) {
      const found = await node(cas, ref, MAX_REGION_DESCRIPTOR_BYTES, MAX_REGION_PAGES)
      value = readCanonical(found, DESCRIPTOR_LIMITS)
      keys(value, ['format', 'bytes', 'pages'], 'descriptor-fields')
      check(value.format === NATIVE_CHECKPOINT_REGION_FORMAT, 'descriptor-format')
      integer(value.bytes, MAX_REGION_BYTES, 'descriptor-bytes')
      check(Array.isArray(value.pages) && value.pages.length === Math.ceil(value.bytes / PAGE) &&
        value.pages.length <= MAX_REGION_PAGES, 'descriptor-pages')
      value.pages.forEach(reference)
      check(same(found.links, sortedLinks(value.pages)), 'descriptor-links')
      descriptors.set(ref, value)
    }
    check(value.bytes <= maximum, 'region-capacity')
    totalPages += value.pages.length; check(totalPages <= limit.maxPages, 'page-count')
    return value
  }
  // Read every descriptor and check aggregate bounds before hydrating even one
  // image page. Repeated descriptors still count once per logical region.
  const layoutDescriptor = await descriptor(manifest.layoutRef, admission.limits.maximumMetadataBytes)
  check(layoutDescriptor.bytes === manifest.layoutBytes, 'layout-size')
  const regionDescriptors = []
  for (const region of manifest.regions) {
    const value = await descriptor(region.ref, MAX_REGION_BYTES)
    imageBytes += value.bytes; check(imageBytes <= limit.imageBytes, 'image-bytes')
    regionDescriptors.push(value)
  }
  check(imageBytes === manifest.imageBytes && totalPages === manifest.pages, 'aggregate-size')
  async function hydrate(value) {
    const bytes = new Uint8Array(value.bytes)
    for (let index = 0; index < value.pages.length; index++) {
      const found = await node(cas, value.pages[index], PAGE, 0)
      const expected = Math.min(PAGE, value.bytes - index * PAGE)
      check(found.bytes.length === expected && found.links.length === 0, 'page-shape')
      bytes.set(found.bytes, index * PAGE)
    }
    return bytes
  }
  let layoutText
  try { layoutText = decoder.decode(await hydrate(layoutDescriptor)) } catch (error) {
    if (error instanceof TypeError) fail('layout-utf8')
    throw error
  }
  const state = parseBoundedNativeSnapshot(layoutText, { maxBytes: admission.limits.maximumMetadataBytes,
    maxNodes: admission.limits.maxJsonNodes, maxDepth: admission.limits.maxJsonDepth,
    maxCounterBytes: admission.execution?.policy.maxCounterBytes ?? 32 })
  check(stringifyUserProbe(state) === layoutText && state.format === admission.format && state.binding === admission.binding, 'layout-binding')
  const regions = slots(state, admission)
  check(regions.length === manifest.regions.length && regions.length <= limit.maxRegions, 'layout-region-count')
  const totals = { memory: 0, control: 0, staging: 0 }
  const ceilings = { memory: admission.limits.maximumImageBytes, control: admission.limits.maximumControlBytes,
    staging: admission.limits.maximumStagingBytes }
  for (let index = 0; index < regions.length; index++) {
    const region = regions[index]
    check(region.owner[region.key] === '' && same(region.path, manifest.regions[index].path), 'layout-path')
    const bytes = regionDescriptors[index].bytes
    check(region.expected === null ? bytes <= 4 * 1024 * 1024 : bytes === region.expected, 'layout-image-size')
    totals[region.kind] += bytes; check(totals[region.kind] <= ceilings[region.kind], 'layout-image-capacity')
  }
  for (let index = 0; index < regions.length; index++) {
    const region = regions[index]
    region.owner[region.key] = Buffer.from(await hydrate(regionDescriptors[index])).toString('base64')
  }
  const snapshot = stringifyUserProbe(state)
  check(Buffer.byteLength(snapshot, 'utf8') === manifest.snapshotBytes && digest(snapshot) === manifest.snapshotSha256, 'snapshot-integrity')
  admitAutomaticMachineSnapshot(snapshot, admission)
  return snapshot
}

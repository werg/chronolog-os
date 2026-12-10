/** Bounded direct-Wasm jobs. Computation is pure; adoption is an explicit log write. */
import { createWasiProcessRunner, evaluateDerivation, readWasiProcessResultNode } from '@chronolog/materializer'
import { computeIntentId } from '@chronolog/kernel'
import { decodeTreeNode, encodeTreeNode, putBlobDag, putDerivationNode, readBlobDag } from '@chronolog/records'
import pin from '../../../vendor/chronolog/PIN.json' with { type: 'json' }
import { bytesToHex, sha256Sync, utf8 } from '../../os-runtime/src/bytes.mjs'
import { GuestEffectError, submitGuestEffect } from '../../os-runtime/src/effects.mjs'

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })
const REF = /^cas:sha256-([0-9a-f]{64})$/u
const HEX = /^[0-9a-f]{64}$/u
const MAX_RECORD_BYTES = 48 * 1024
const MAX_FILES = 32
const MAX_MODULE_BYTES = 4 * 1024 * 1024
// At most 4 MiB each of program, input image and output image, plus bounded
// metadata and canonical blob/tree encoding. Limits cover cached nodes too.
const JOB_CONTENT_LIMITS = Object.freeze({ maxRoots: 1, maxNodes: 512, maxBytes: 16 * 1024 * 1024, maxEdges: 1024 })
const holds = new WeakMap()
const runner = Object.freeze({ profile: 'wasi-proc-v2', source: pin.source, metering: 'bytecode' })
const derivationRunners = Object.freeze({ 'wasi-proc-v2': Object.freeze({ '*': createWasiProcessRunner() }) })

export const DEFAULT_JOB_LIMITS = Object.freeze({
  maxFuel: 10_000_000,
  maxMemoryBytes: 16 * 1024 * 1024,
  maxInputBytes: 1024 * 1024,
  maxOutputBytes: 1024 * 1024,
})

// Only implemented ordinary-file/stream calls. No ambient CAS, sockets, threads,
// directory-success stubs, or poll_oneoff's NOSYS placeholder in this profile.
const imports = new Set([
  'args_get', 'args_sizes_get', 'environ_get', 'environ_sizes_get',
  'clock_time_get', 'clock_res_get', 'random_get', 'proc_exit',
  'fd_prestat_get', 'fd_prestat_dir_name', 'path_open', 'fd_read', 'fd_write',
  'fd_seek', 'fd_tell', 'fd_fdstat_get', 'fd_filestat_get', 'path_filestat_get',
  'path_unlink_file', 'fd_close', 'fd_pread', 'fd_pwrite', 'fd_filestat_set_size',
  'fd_readdir', 'path_rename', 'fd_advise', 'fd_sync', 'fd_datasync',
])

function fail(code) { throw new Error(`WASM_JOB_${code}`) }
function record(value, what) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`INVALID_${what}`)
  return value
}
function text(value, what, max = 4096) {
  if (typeof value !== 'string' || value.includes('\0') || enc.encode(value).length > max) fail(`INVALID_${what}`)
  return value
}
function integer(value, min, max, what) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`INVALID_${what}`)
  return value
}
function hashOf(ref) {
  const match = typeof ref === 'string' && REF.exec(ref)
  if (!match) fail('INVALID_CAS_REF')
  return match[1]
}
function sortedObject(entries) { return Object.fromEntries([...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) }
function sameJson(a, b) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
}

/** Canonical JSON for these versioned records; rejects ambiguous JS-only values. */
export function canonicalJobJson(value) {
  function visit(v, depth) {
    if (depth > 20) fail('RECORD_TOO_DEEP')
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v
    if (typeof v === 'number' && Number.isSafeInteger(v) && !Object.is(v, -0)) return v
    if (Array.isArray(v)) return v.map(item => visit(item, depth + 1))
    record(v, 'JSON')
    return sortedObject(Object.entries(v).map(([k, item]) => [k, visit(item, depth + 1)]))
  }
  const json = JSON.stringify(visit(value, 0))
  if (enc.encode(json).length > MAX_RECORD_BYTES) fail('RECORD_TOO_LARGE')
  return json
}

async function sha256(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('')
}
function copyBytes(bytes, what) {
  if (!(bytes instanceof Uint8Array)) fail(`INVALID_${what}`)
  // Buffer.slice() aliases its input; always copy into a plain Uint8Array.
  return new Uint8Array(bytes)
}
function pathName(raw, absolute) {
  text(raw, 'PATH', 1024)
  // Only relative guest names enter the CAS tree's 512 UTF-16 unit codec.
  // Reject unpaired surrogates before TextEncoder can alias distinct names.
  if (!raw.isWellFormed() || (!absolute && raw.length > 512)) fail('INVALID_PATH')
  const parts = raw.split('/')
  if (absolute ? parts.shift() !== '' : raw.startsWith('/')) fail('INVALID_PATH')
  if (parts.length === 0 || parts.some(p => !p || p === '.' || p === '..' || enc.encode(p).length > 255 || /[\\\u0000-\u001f]/u.test(p))) fail('INVALID_PATH')
  // These names remain reserved by the OS package's v1 path policy.
  if (parts.some(p => ['__proto__', 'constructor', 'prototype'].includes(p))) fail('RESERVED_PATH')
  return raw
}
function paths(value, absoluteValues = true) {
  const entries = Object.entries(record(value, 'PATH_MAP'))
  if (entries.length > MAX_FILES) fail('TOO_MANY_FILES')
  return sortedObject(entries.map(([guest, source]) => [pathName(guest, false), pathName(source, absoluteValues)]))
}
function normalizeOutputs(value) {
  record(value, 'OUTPUTS')
  if (Object.keys(value).some(k => !['stdout', 'stderr', 'files'].includes(k))) fail('INVALID_OUTPUTS')
  return {
    ...(value.stdout === undefined ? {} : { stdout: pathName(value.stdout, true) }),
    ...(value.stderr === undefined ? {} : { stderr: pathName(value.stderr, true) }),
    files: paths(value.files ?? {}),
  }
}
function destinations(publication) {
  return [publication.receiptPath, ...[publication.outputs.stdout, publication.outputs.stderr].filter(Boolean), ...Object.values(publication.outputs.files)]
}
function validateDestinations(publication) {
  const all = destinations(publication)
  const unique = new Set(all)
  if (unique.size !== all.length || all.some(path => parentPaths(path).some(parent => unique.has(parent)))) fail('OVERLAPPING_DESTINATIONS')
}
function parentPaths(path) {
  const parents = []
  let at = path.lastIndexOf('/')
  while (at > 0) { parents.push(path.slice(0, at)); at = path.lastIndexOf('/', at - 1) }
  return parents
}
function normalizeLimits(value = {}) {
  record(value, 'LIMITS')
  if (Object.keys(value).some(k => !Object.hasOwn(DEFAULT_JOB_LIMITS, k))) fail('INVALID_LIMITS')
  const l = { ...DEFAULT_JOB_LIMITS, ...value }
  integer(l.maxFuel, 1, 100_000_000, 'FUEL')
  integer(l.maxMemoryBytes, 65536, 64 * 1024 * 1024, 'MEMORY')
  if (l.maxMemoryBytes % 65536 !== 0) fail('INVALID_MEMORY')
  integer(l.maxInputBytes, 0, 4 * 1024 * 1024, 'INPUT_LIMIT')
  integer(l.maxOutputBytes, 0, 4 * 1024 * 1024, 'OUTPUT_LIMIT')
  return l
}
function normalizeArgs(value) {
  if (!Array.isArray(value) || value.length > 64) fail('INVALID_ARGS')
  const args = value.map(v => text(v, 'ARG', 4096))
  if (enc.encode(JSON.stringify(args)).length > 16 * 1024) fail('ARGS_TOO_LARGE')
  return args
}
function normalizeEnv(value) {
  const entries = Object.entries(record(value, 'ENV'))
  if (entries.length > 64) fail('ENV_TOO_LARGE')
  return sortedObject(entries.map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(k) || k.length > 128) fail('INVALID_ENV')
    return [k, text(v, 'ENV', 4096)]
  }))
}
function assertPublicTopic(app, topic) {
  const domain = app.session.domainOfTopic(topic)
  if (!domain || app.genesis.domains.find(d => d.domain === domain)?.label !== 'public') fail('PUBLIC_TOPIC_REQUIRED')
  return domain
}
function guardOf(stat) {
  if (stat === null) return null
  if (stat.label != null && stat.label !== 'public') fail('PRIVATE_INPUT_UNSUPPORTED')
  return {
    version: stat.version,
    ...(stat.pageRoot === undefined ? {} : { pageRoot: stat.pageRoot }),
    ...(stat.opId === undefined ? {} : { opId: stat.opId }),
  }
}
async function readNode(cas, ref) {
  const node = await cas.get(hashOf(ref), 'public')
  if (!node) fail(`CAS_MISSING:${ref}`)
  return node
}
async function fetchJobClosure(app, ref) {
  // One shared budget for the complete closure, including a cached root whose
  // children are missing. Never reset quotas by recursively fetching each edge.
  await app.session.fetchContent([hashOf(ref)], JOB_CONTENT_LIMITS)
}
async function readJson(cas, ref) {
  const node = await readNode(cas, ref)
  if (node.bytes.length > MAX_RECORD_BYTES) fail('RECORD_TOO_LARGE')
  const value = JSON.parse(dec.decode(node.bytes))
  // Canonical records have a single representation. Whitespace is not identity.
  if (canonicalJobJson(value) !== dec.decode(node.bytes)) fail('NONCANONICAL_RECORD')
  return { value, node }
}
function linked(node, refs) {
  const want = [...new Set(refs.map(hashOf))].sort()
  if (JSON.stringify([...node.links].sort()) !== JSON.stringify(want)) fail('CAS_LINKS_MISMATCH')
}
async function putBytes(cas, bytes) {
  const blob = await putBlobDag(cas, bytes, 'public')
  return { ref: `cas:sha256-${blob.hash}`, size: blob.bytes }
}
async function putJson(cas, value, refs) {
  return `cas:sha256-${await cas.put(enc.encode(canonicalJobJson(value)), refs.map(hashOf), 'public')}`
}
async function blobBytes(cas, descriptor, max) {
  record(descriptor, 'BLOB')
  integer(descriptor.size, 0, max, 'BLOB_SIZE')
  const bytes = await readBlobDag(cas, hashOf(descriptor.ref), 'public', { canonical: true, maxBytes: descriptor.size })
  if (bytes === null) fail(`CAS_MISSING:${descriptor.ref}`)
  if (bytes.length !== descriptor.size) fail('BLOB_MISMATCH')
  return new Uint8Array(bytes)
}

async function stage(cas, roots, callback) {
  const publication = await cas.beginPublication(roots.map(hashOf))
  try {
    const result = await callback(publication.cas)
    let map = holds.get(cas)
    if (!map) { map = new Map(); holds.set(cas, map) }
    const ref = result.receiptRef ?? result.invocationRef
    let active = map.get(ref)
    if (!active) { active = new Set(); map.set(ref, active) }
    active.add(publication)
    return { ...result, release: async () => {
      // A caller releases its own handle, not a newer producer of the same ref.
      await publication.abort()
      active.delete(publication)
      if (active.size === 0 && map.get(ref) === active) map.delete(ref)
    } }
  } catch (error) {
    await publication.abort()
    throw error
  }
}

/** Release a staged job's local GC hold after adoption, explicit cancellation, or export. */
export async function releaseWasmJobResources({ cas, ref }) {
  hashOf(ref)
  const active = holds.get(cas)?.get(ref)
  if (active) {
    for (const publication of [...active]) { await publication.abort(); active.delete(publication) }
    if (active.size === 0 && holds.get(cas)?.get(ref) === active) holds.get(cas).delete(ref)
  }
}

/** Capture one immutable public VFS cut; no application state or effects are changed. */
export async function captureWasmJob(options) {
  const { app } = options
  // Capture all caller-owned mutable data before the first await.
  const wasmBytes = copyBytes(options.wasmBytes, 'MODULE')
  if (wasmBytes.length > MAX_MODULE_BYTES) fail('MODULE_TOO_LARGE')
  const stdinBytes = copyBytes(options.stdin ?? new Uint8Array(), 'STDIN')
  const inputPaths = paths(options.inputPaths ?? {})
  const stdinPath = options.stdinPath === undefined ? null : pathName(options.stdinPath, true)
  if (stdinPath !== null && options.stdin !== undefined) fail('AMBIGUOUS_STDIN')
  const args = normalizeArgs(options.args ?? ['chronolog-job'])
  const env = normalizeEnv(options.env ?? {})
  const limits = normalizeLimits(options.limits)
  const intentId = text(options.intentId, 'INTENT', 256)
  if (!intentId) fail('INVALID_INTENT')
  const authorTimestampMs = integer(options.authorTimestampMs, 0, 8_640_000_000_000_000, 'TIME')
  const publication = {
    logId: app.logId,
    vfsTopic: text(options.vfsTopic ?? 'vfs', 'TOPIC', 256),
    receiptPath: pathName(options.receiptPath, true),
    outputs: normalizeOutputs(options.outputs ?? {}),
  }
  validateDestinations(publication)
  assertPublicTopic(app, publication.vfsTopic)
  const packageManifest = options.packageManifest === undefined ? null : JSON.parse(canonicalJobJson(options.packageManifest))
  const expectedHash = options.programHash
  const programHash = await sha256(wasmBytes)
  if (expectedHash !== undefined && expectedHash !== programHash) fail('PROGRAM_HASH_MISMATCH')
  if (packageManifest !== null && (packageManifest.format !== 'chronolog-wasm-app/v1' || packageManifest.profile !== 'wasi-proc-v2' || packageManifest.abi !== 'wasi_snapshot_preview1' || packageManifest.module?.sha256 !== programHash || packageManifest.module?.size !== wasmBytes.length)) fail('PACKAGE_MISMATCH')
  await inspectModule(wasmBytes)
  const view = await app.readView()
  try {
    const readPaths = [...new Set([...Object.values(inputPaths), ...(stdinPath ? [stdinPath] : [])])]
    const guardedPaths = [...new Set([...readPaths, ...destinations(publication)].flatMap(p => [p, ...parentPaths(p)]))].sort()
    const stats = new Map()
    for (const path of guardedPaths) stats.set(path, await view.query(publication.vfsTopic, { query: 'stat', arguments: { path } }))
    const guards = sortedObject([...stats].map(([path, stat]) => [path, guardOf(stat)]))
    // Every receipt is a write-once request slot; reuse means a new explicit request.
    if (stats.get(publication.receiptPath) !== null) fail('RECEIPT_EXISTS')
    const sourceBytes = new Map()
    let inputSize = stdinPath ? 0 : stdinBytes.length
    if (inputSize > limits.maxInputBytes) fail('INPUT_LIMIT_EXCEEDED')
    for (const path of readPaths) {
      const stat = stats.get(path)
      if (!stat || stat.kind !== 'file') fail(`INPUT_NOT_FILE:${path}`)
      integer(stat.size, 0, limits.maxInputBytes, 'INPUT_SIZE')
      // The guest receives each mapped copy, including a file also used as stdin.
      const copies = (stdinPath === path ? 1 : 0) + Object.values(inputPaths).filter(source => source === path).length
      inputSize += stat.size * copies
      if (inputSize > limits.maxInputBytes) fail('INPUT_LIMIT_EXCEEDED')
      const range = await view.query(publication.vfsTopic, { query: 'readRange', arguments: { path, offset: 0, length: stat.size } })
      if (range?.base64 === undefined) fail(`EXTERNAL_FILE_UNSUPPORTED:${path}`)
      const bytes = Uint8Array.from(atob(range.base64), c => c.charCodeAt(0))
      if (bytes.length !== stat.size) fail('INPUT_SIZE_MISMATCH')
      sourceBytes.set(path, bytes)
    }
    return await stage(app.cas, [], async cas => {
      const program = { ...await putBytes(cas, wasmBytes), sha256: programHash }
      const stdin = await putBytes(cas, stdinPath ? sourceBytes.get(stdinPath) : stdinBytes)
      const files = []
      for (const [guest, source] of Object.entries(inputPaths)) files.push([guest, await putBytes(cas, sourceBytes.get(source))])
      const invocation = {
        format: 'chronolog-wasm-job/v1', runner, abi: 'wasi_snapshot_preview1',
        program, packageManifest, args, env, intentId, authorTimestampMs, limits,
        inputs: { stdin, files: sortedObject(files) },
        sources: { stdinPath, files: inputPaths },
        publication: { ...publication, anchorStateRoot: view.revision.stateRoot, guards },
      }
      const refs = invocationLinks(invocation)
      const invocationRef = await putJson(cas, invocation, refs)
      return { invocationRef, invocation }
    })
  } finally { view.release() }
}

function invocationLinks(invocation) {
  // Guard page roots are compare tokens, not byte inputs. Source contents are
  // captured separately; guarding a large old destination need not retain it.
  return [invocation.program.ref, invocation.inputs.stdin.ref, ...Object.values(invocation.inputs.files).map(v => v.ref)]
}

async function inspectModule(bytes) {
  let mod
  try { mod = await WebAssembly.compile(bytes) } catch (cause) { throw new Error('WASM_JOB_INVALID_MODULE', { cause }) }
  for (const imp of WebAssembly.Module.imports(mod)) {
    if (imp.kind !== 'function' || imp.module !== 'wasi_snapshot_preview1' || !imports.has(imp.name)) fail(`UNSUPPORTED_IMPORT:${imp.module}.${imp.name}`)
  }
}

async function loadInvocation(cas, invocationRef) {
  const { value: i, node } = await readJson(cas, invocationRef)
  if (i.format !== 'chronolog-wasm-job/v1' || i.abi !== 'wasi_snapshot_preview1' || canonicalJobJson(i.runner) !== canonicalJobJson(runner)) fail('PROFILE_MISMATCH')
  normalizeArgs(i.args); normalizeEnv(i.env)
  if (canonicalJobJson(normalizeLimits(i.limits)) !== canonicalJobJson(i.limits)) fail('INVALID_LIMITS')
  if (!text(i.intentId, 'INTENT', 256)) fail('INVALID_INTENT')
  integer(i.authorTimestampMs, 0, 8_640_000_000_000_000, 'TIME')
  record(i.program, 'PROGRAM')
  if (!HEX.test(i.program.sha256)) fail('INVALID_PROGRAM_HASH')
  record(i.inputs, 'INPUTS'); record(i.inputs.files, 'FILES')
  record(i.sources, 'SOURCES'); paths(i.sources.files)
  if (i.sources.stdinPath !== null) pathName(i.sources.stdinPath, true)
  if (Object.keys(i.inputs.files).length > MAX_FILES) fail('TOO_MANY_FILES')
  if (JSON.stringify(Object.keys(i.inputs.files).sort()) !== JSON.stringify(Object.keys(i.sources.files).sort())) fail('SOURCE_MAP_MISMATCH')
  const p = record(i.publication, 'PUBLICATION')
  text(p.logId, 'LOG', 256); text(p.vfsTopic, 'TOPIC', 256); pathName(p.receiptPath, true)
  if (canonicalJobJson(normalizeOutputs(p.outputs)) !== canonicalJobJson(p.outputs)) fail('INVALID_OUTPUTS')
  validateDestinations(p)
  record(p.guards, 'GUARDS')
  const needed = [...new Set([...Object.values(i.sources.files), ...(i.sources.stdinPath ? [i.sources.stdinPath] : []), ...destinations(p)].flatMap(path => [path, ...parentPaths(path)]))].sort()
  if (JSON.stringify(needed) !== JSON.stringify(Object.keys(p.guards).sort()) || p.guards[p.receiptPath] !== null) fail('INCOMPLETE_GUARDS')
  for (const [path, guard] of Object.entries(p.guards)) {
    pathName(path, true)
    if (guard === null) continue
    record(guard, 'GUARD')
    integer(guard.version, 1, Number.MAX_SAFE_INTEGER, 'GUARD_VERSION')
    if (guard.pageRoot != null) hashOf(guard.pageRoot)
    if (guard.opId !== undefined) text(guard.opId, 'GUARD_OPERATION', 256)
    if (Object.keys(guard).some(k => !['version', 'pageRoot', 'opId'].includes(k))) fail('INVALID_GUARD')
  }
  linked(node, invocationLinks(i))
  const wasmBytes = await blobBytes(cas, i.program, MAX_MODULE_BYTES)
  if (await sha256(wasmBytes) !== i.program.sha256) fail('PROGRAM_HASH_MISMATCH')
  if (i.packageManifest !== null && (i.packageManifest?.format !== 'chronolog-wasm-app/v1' || i.packageManifest.profile !== 'wasi-proc-v2' || i.packageManifest.abi !== 'wasi_snapshot_preview1' || i.packageManifest.module?.sha256 !== i.program.sha256 || i.packageManifest.module?.size !== wasmBytes.length)) fail('PACKAGE_MISMATCH')
  const stdin = await blobBytes(cas, i.inputs.stdin, i.limits.maxInputBytes)
  let size = stdin.length
  for (const [path, descriptor] of Object.entries(i.inputs.files)) {
    pathName(path, false)
    const bytes = await blobBytes(cas, descriptor, i.limits.maxInputBytes)
    size += bytes.length
    if (size > i.limits.maxInputBytes) fail('INPUT_LIMIT_EXCEEDED')
  }
  await inspectModule(wasmBytes)
  return i
}

async function processDerivation(cas, invocation) {
  const image = encodeTreeNode({
    format: 'chronolog-tree/v1',
    entries: Object.fromEntries(Object.entries(invocation.inputs.files).map(([path, blob]) => [path, blob.ref])),
  })
  const filesRef = `cas:sha256-${await cas.put(image.bytes, image.links, 'public')}`
  return putDerivationNode(cas, {
    format: 'chronolog-drv/v2', profile: 'wasi-proc-v2', fn: invocation.program.ref,
    inputs: [{ name: 'files', ref: filesRef }, { name: 'stdin', ref: invocation.inputs.stdin.ref }],
    params: {
      args: invocation.args, env: invocation.env, intentId: invocation.intentId,
      authorTimestampMs: invocation.authorTimestampMs, pageRoots: [],
    },
    limits: { maxMemoryBytes: invocation.limits.maxMemoryBytes, maxFuel: invocation.limits.maxFuel },
    verifiable: true,
  }, 'public')
}

async function processResult(cas, outputRef, maxOutputBytes) {
  const result = await readWasiProcessResultNode(cas, outputRef, 'public')
  if (Object.keys(result.committedPageRoots).length) fail('UNEXPECTED_PAGE_OUTPUT')
  const filesNode = await readNode(cas, result.filesRef)
  if (filesNode.bytes.length > MAX_RECORD_BYTES) fail('RECORD_TOO_LARGE')
  const entries = Object.entries(decodeTreeNode(filesNode.bytes).entries).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  if (entries.length > MAX_FILES) fail('TOO_MANY_OUTPUT_FILES')
  linked(filesNode, entries.map(([, ref]) => ref))
  let remaining = maxOutputBytes
  const describe = async ref => {
    let bytes
    try { bytes = await readBlobDag(cas, hashOf(ref), 'public', { canonical: true, maxBytes: remaining }) }
    catch (error) {
      if (error?.message === 'CAS_BLOB_READ_LIMIT_EXCEEDED') fail('OUTPUT_LIMIT_EXCEEDED')
      throw error
    }
    if (bytes === null) fail(`CAS_MISSING:${ref}`)
    remaining -= bytes.length
    return { ref, size: bytes.length }
  }
  const stdout = await describe(result.stdoutRef)
  const stderr = await describe(result.stderrRef)
  const outputFiles = []
  for (const [path, ref] of entries) outputFiles.push([pathName(path, false), await describe(ref)])
  return { exitCode: result.exitCode, stdout, stderr, files: Object.fromEntries(outputFiles), usage: result.usage }
}

async function run(cas, invocationRef, claimed = {}) {
  const invocation = await loadInvocation(cas, invocationRef)
  // Reconstruct from the exact captured invocation. A caller cannot substitute a
  // different descriptor merely because it also produces a well-formed result.
  const derivation = await processDerivation(cas, invocation)
  if (claimed.derivationRef !== undefined && claimed.derivationRef !== derivation.ref) fail('DERIVATION_MISMATCH')
  const evaluated = await evaluateDerivation({
    drvRefOrHash: derivation.ref, cas, partition: 'public', runners: derivationRunners,
  })
  if (claimed.outputRef !== undefined && claimed.outputRef !== evaluated.outputRef) fail('DERIVATION_OUTPUT_MISMATCH')
  const receipt = {
    format: 'chronolog-wasm-job-receipt/v1', invocationRef, derivationRef: derivation.ref, outputRef: evaluated.outputRef,
    result: await processResult(cas, evaluated.outputRef, invocation.limits.maxOutputBytes),
  }
  const receiptRef = await putJson(cas, receipt, receiptLinks(receipt))
  return { receiptRef, receipt, invocation, derivationRef: derivation.ref, outputRef: evaluated.outputRef }
}
function receiptLinks(receipt) {
  return [receipt.invocationRef, receipt.derivationRef, receipt.outputRef, receipt.result.stdout.ref, receipt.result.stderr.ref, ...Object.values(receipt.result.files).map(v => v.ref)]
}

/** Execute one complete command. A trap produces no receipt; nonzero exit is recorded. */
export async function executeWasmJob({ cas, invocationRef }) {
  hashOf(invocationRef)
  return stage(cas, [invocationRef], scoped => run(scoped, invocationRef))
}

/** Independent canonical replay. A content-consistent invented result still fails this check. */
export async function verifyWasmJob({ app, cas = app?.cas, receiptRef }) {
  if (!cas || (app && cas !== app.cas)) fail('INVALID_CAS')
  const publication = await cas.beginPublication([hashOf(receiptRef)])
  try {
    // CAS-only verification is offline. The session form also retrieves the public
    // receipt closure published by adoption, so a cold device needs only its ref.
    if (app) await fetchJobClosure(app, receiptRef)
    const { value: receipt, node } = await readJson(publication.cas, receiptRef)
    if (receipt.format !== 'chronolog-wasm-job-receipt/v1') fail('INVALID_RECEIPT')
    record(receipt.result, 'RESULT'); record(receipt.result.files, 'RESULT_FILES')
    linked(node, receiptLinks(receipt))
    // Recompute before reading any claimed output image. The reconstructed
    // descriptor, standard result ref and complete OS receipt must all match.
    const replay = await run(publication.cas, receipt.invocationRef, receipt)
    if (replay.receiptRef !== receiptRef) fail('REPLAY_MISMATCH')
    return { receipt, invocation: replay.invocation }
  } finally { await publication.abort() }
}

function base64(bytes) {
  let value = ''
  for (let at = 0; at < bytes.length; at += 8192) value += String.fromCharCode(...bytes.subarray(at, at + 8192))
  return btoa(value)
}

async function publicationUpdates(cas, invocation, receipt, receiptRef) {
  const p = invocation.publication
  const writes = []
  for (const name of ['stdout', 'stderr']) if (p.outputs[name]) writes.push([p.outputs[name], receipt.result[name]])
  for (const [guest, dest] of Object.entries(p.outputs.files)) {
    if (!Object.hasOwn(receipt.result.files, guest)) fail(`OUTPUT_FILE_MISSING:${guest}`)
    writes.push([dest, receipt.result.files[guest]])
  }
  const updates = []
  for (const [path, blob] of writes) updates.push({ topic: p.vfsTopic, input: { command: 'writeFile', arguments: { path, base64: base64(await blobBytes(cas, blob, invocation.limits.maxOutputBytes)), concurrency: 'strict-cas', label: 'public' } } })
  updates.push({ topic: p.vfsTopic, input: { command: 'writeFile', arguments: { path: p.receiptPath, text: canonicalJobJson(receipt), ref: receiptRef, concurrency: 'strict-cas', label: 'public', mediaType: 'application/json' } } })
  // Guard once, before the atomic batch. Repeating guards after our own writes is incorrect.
  updates[0].input.arguments.basedOnReads = p.guards
  return updates
}

function checkedPublicationCommand(app, domain, command, invocation, updates, expectedIntentId) {
  if (!command) return null
  const [fact] = app.session.getKnownFactsByIds(domain, [command.factId])
  if (!fact || (expectedIntentId !== undefined && computeIntentId(fact) !== expectedIntentId)) return null
  if (fact.authorTime !== invocation.authorTimestampMs || command.parts.length !== updates.length ||
    command.parts.some((part, index) => part.kind !== 'command' || part.topic !== updates[index].topic ||
      part.command !== 'writeFile' || !sameJson(part.input, updates[index].input))) fail('PUBLICATION_MISMATCH')
  if (command.parts.some(part => part.outcome !== 'accepted')) return null
  return { factId: command.factId, part: updates.length - 1 }
}

/** Verify, then atomically publish artifacts and their retained receipt graph into one VFS topic. */
export async function adoptWasmJob({ app, receiptRef }) {
  return withReceiptHold(app.cas, receiptRef, () => adoptHeldWasmJob(app, receiptRef))
}

async function withReceiptHold(cas, receiptRef, action) {
  const hold = await cas.beginPublication([hashOf(receiptRef)])
  try { return await action() } finally { await hold.abort() }
}

async function adoptHeldWasmJob(app, receiptRef) {
  const { receipt, invocation } = await verifyWasmJob({ app, receiptRef })
  const p = invocation.publication
  if (p.logId !== app.logId) fail('WRONG_LOG')
  const domain = assertPublicTopic(app, p.vfsTopic)
  if (receipt.result.exitCode !== 0) fail(`NONZERO_EXIT:${receipt.result.exitCode}`)
  const updates = await publicationUpdates(app.cas, invocation, receipt, receiptRef)
  const operationId = `wasm-job:${hashOf(receiptRef)}`
  const existing = await app.operations.get(operationId)
  // Exact retries on this device return the original signed operation, even after later edits.
  if (existing) {
    await app.sync()
    const materialized = await existing.finalized()
    if (materialized.outcome !== 'accepted') fail(`REJECTED:${materialized.rejectionCode}`)
    if (!checkedPublicationCommand(app, domain, app.session.settledCommand(domain, existing.id), invocation, updates)) fail('RECEIPT_NOT_SETTLED')
    await releaseWasmJobResources({ cas: app.cas, ref: receiptRef })
    await releaseWasmJobResources({ cas: app.cas, ref: receipt.invocationRef })
    return { submission: existing, materialized, receiptRef, invocation, domain }
  }
  const view = await app.readView()
  try {
    const stat = await view.query(p.vfsTopic, { query: 'stat', arguments: { path: p.receiptPath } })
    // A cold device recovers an already adopted job from its durable write-once receipt slot.
    if (stat?.ref === receiptRef) {
      const command = await findReceiptCommand(app, domain, invocation, updates, stat)
      if (!command) fail('RECEIPT_NOT_SETTLED')
      await releaseWasmJobResources({ cas: app.cas, ref: receiptRef })
      await releaseWasmJobResources({ cas: app.cas, ref: receipt.invocationRef })
      return { submission: null, materialized: { outcome: 'accepted', opId: command.factId, revision: view.revision, rejectionCode: null }, receiptRef, invocation, domain, alreadyAdopted: true }
    }
  } finally { view.release() }
  // The receipt write names the receipt (`ref`), so the session publishes its closure with the
  // write; this adoption holds the graph until the write settled
  const submission = await app.submit({ operationId, authorTimeMs: invocation.authorTimestampMs, updates })
  await app.sync()
  const materialized = await submission.finalized()
  if (materialized.outcome !== 'accepted') fail(`REJECTED:${materialized.rejectionCode}`)
  await releaseWasmJobResources({ cas: app.cas, ref: receiptRef })
  await releaseWasmJobResources({ cas: app.cas, ref: receipt.invocationRef })
  return { submission, materialized, receiptRef, invocation, domain }
}

/** Resolve the current VFS write's intent ID to its signed settled fact and part. */
async function findReceiptCommand(app, domain, invocation, updates, stat) {
  const matches = command => checkedPublicationCommand(app, domain, command, invocation, updates, stat.opId)
  // This device records the mapping when it submits. A new peer can recover it
  // from verified settled history; a reducer's tx.opId is not the signed fact ID.
  const local = await app.operations.get(stat.opId)
  if (local) {
    const found = matches(app.session.settledCommand(domain, local.id))
    if (found) return found
  }
  let after
  for (;;) {
    const page = app.session.settledCommands(domain, { ...(after ? { after } : {}), limit: 128 })
    for (const command of page) {
      const found = matches(command)
      if (found) return found
    }
    if (page.length < 128) return null
    const last = page.at(-1)
    after = { height: last.height, position: last.position }
  }
}

/**
 * Release only a settled receipt publication to a destination explicitly allowed by the host.
 * The effect is recorded on the log's `fx` topic and released through its sealed `effects`
 * program (`bindGuestEffects`), so the destination must also be one bound there. One receipt and
 * destination is one effect: a retried adoption or release names the same one.
 */
export async function releaseWasmJobEffect({ app, publication, destination, allowedDestinations = [] }) {
  if (!Array.isArray(allowedDestinations) || !allowedDestinations.includes(destination)) return { kind: 'unsupported', reason: 'destination-not-allowed' }
  const receiptRef = publication.receiptRef
  return withReceiptHold(app.cas, receiptRef, () => releaseHeldWasmJobEffect(app, receiptRef, destination))
}

async function releaseHeldWasmJobEffect(app, receiptRef, destination) {
  const { receipt, invocation } = await verifyWasmJob({ app, receiptRef })
  if (receipt.result.exitCode !== 0 || invocation.publication.logId !== app.logId) return { kind: 'unsupported', reason: 'job-not-publishable' }
  const p = invocation.publication
  const view = await app.readView()
  let stat
  try { stat = await view.query(p.vfsTopic, { query: 'stat', arguments: { path: p.receiptPath } }) } finally { view.release() }
  if (stat?.ref !== receiptRef) return { kind: 'unsupported', reason: 'receipt-not-adopted' }
  const domain = assertPublicTopic(app, p.vfsTopic)
  const updates = await publicationUpdates(app.cas, invocation, receipt, receiptRef)
  const command = await findReceiptCommand(app, domain, invocation, updates, stat)
  if (!command) return { kind: 'pending', reason: 'receipt-operation-not-settled' }
  // The effect carries the receipt write itself and the settled fact that adopted it.
  const payload = { ...updates[command.part].input, adoptedFactId: command.factId }
  const operationId = `wasm-job:${hashOf(receiptRef)}:${bytesToHex(sha256Sync(utf8(destination))).slice(0, 16)}`
  try {
    return (await submitGuestEffect(app, { operationId, destination, payload })).result
  } catch (e) {
    if (e instanceof GuestEffectError) return { kind: 'unsupported', reason: e.code }
    throw e
  }
}

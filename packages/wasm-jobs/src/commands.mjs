//! Install a direct-Wasm program as an ordinary reducer and author commands on its topic.
import { readFileSync } from 'node:fs'
import { computeFactId, computeIntentId, verifySignedFact } from '@chronolog/kernel'
import {
  WASI_PROCESS_DESCRIPTOR_FORMAT, WASI_PROCESS_PROFILE, putWasiProcessDescriptor,
  seedStandardPackages,
} from '@chronolog/materializer'
import { putBlobDag, putPackageDag } from '@chronolog/records'

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const ROOT = new URL('../../', import.meta.url)
const SOURCE_FILES = [
  'wasm-jobs/src/command-topic.mjs',
  'wasm-jobs/src/content.mjs',
  'vm/src/machine-host/bytes.mjs',
]
export const DEFAULT_COMMAND_LIMITS = Object.freeze({
  maxFuel: 10_000_000,
  maxMemoryBytes: 16 * 1024 * 1024,
  maxInputBytes: 1024 * 1024,
  maxPublishBytes: 1024 * 1024,
  maxFiles: 32,
})

export function wasmCommandTopic(name) {
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('WASM_COMMAND_NAME_INVALID')
  return 'wasm/' + name
}

function commandLimits(given = {}) {
  if (given === null || typeof given !== 'object' || Array.isArray(given) ||
      Object.keys(given).some(key => !Object.hasOwn(DEFAULT_COMMAND_LIMITS, key))) throw new Error('WASM_COMMAND_LIMITS_INVALID')
  const l = { ...DEFAULT_COMMAND_LIMITS, ...given }
  if (!Number.isSafeInteger(l.maxFuel) || l.maxFuel < 1 || l.maxFuel > 100_000_000 ||
      !Number.isSafeInteger(l.maxMemoryBytes) || l.maxMemoryBytes < 65536 || l.maxMemoryBytes > 64 * 1024 * 1024 ||
      l.maxMemoryBytes % 65536 !== 0 ||
      ['maxInputBytes', 'maxPublishBytes'].some(k => !Number.isSafeInteger(l[k]) || l[k] < 0 || l[k] > 4 * 1024 * 1024) ||
      !Number.isSafeInteger(l.maxFiles) || l.maxFiles < 0 || l.maxFiles > 32) throw new Error('WASM_COMMAND_LIMITS_INVALID')
  return l
}

/** Put immutable executable content and its reducer package in the supplied CAS. */
export async function installWasmCommand(cas, { wasmBytes, limits } = {}) {
  if (!(wasmBytes instanceof Uint8Array) || wasmBytes.length === 0 || wasmBytes.length > 4 * 1024 * 1024) {
    throw new Error('WASM_COMMAND_PROGRAM_INVALID')
  }
  const l = commandLimits(limits)
  const program = await putBlobDag(cas, new Uint8Array(wasmBytes), 'public')
  const descriptor = await putWasiProcessDescriptor(cas, {
    format: WASI_PROCESS_DESCRIPTOR_FORMAT,
    profile: WASI_PROCESS_PROFILE,
    program: 'cas:sha256-' + program.hash,
    maxMemoryBytes: l.maxMemoryBytes,
    maxFuel: l.maxFuel,
  })
  const files = Object.fromEntries(SOURCE_FILES.map(path => [path, readFileSync(new URL(path, ROOT), 'utf8')]))
  const reducer = await putPackageDag(cas, {
    name: 'chronolog-os/wasm-command',
    version: '1.0.0',
    runtime: 'esm-quickjs',
    files,
    exports: { '.': 'wasm-jobs/src/command-topic.mjs' },
    builtins: ['chronolog:derive', 'chronolog:cas'],
  }, 'public')
  return { descriptor, module: reducer.ref, imports: await seedStandardPackages(cas), limits: l }
}

/**
 * Bind one program to wasm/<name>. The drive and command must share the same public domain:
 * command state and selected drive writes then settle atomically in one signed fact.
 * Installation changes a binding, so the existing log's administrative policy applies.
 */
export async function bindWasmCommand(app, { name, wasmBytes, domain = 'os', drive = 'vfs', limits } = {}) {
  const topic = wasmCommandTopic(name)
  const driveDomain = app.session.domainOfTopic(drive)
  if (driveDomain !== domain || app.genesis.domains.find(d => d.domain === domain)?.label !== 'public') {
    throw new Error('WASM_COMMAND_PUBLIC_DRIVE_DOMAIN_REQUIRED')
  }
  const installed = await installWasmCommand(app.cas, { wasmBytes, limits })
  const bound = await app.session.bindTopic({
    domain, topic, module: installed.module, imports: installed.imports,
    config: {
      drive,
      derive: { descriptors: [installed.descriptor] },
      limits: {
        maxInputBytes: installed.limits.maxInputBytes,
        maxPublishBytes: installed.limits.maxPublishBytes,
        maxFiles: installed.limits.maxFiles,
      },
    },
  })
  if (!bound.ok) throw new Error('WASM_COMMAND_BIND_REFUSED:' + (bound.code ?? 'refused'))
  await app.sync()
  return { topic, descriptor: installed.descriptor }
}

/**
 * Submit one invocation and its selected VFS outputs as a single fact. No separate capture,
 * execution or adoption call is required. A reordered input file is read again during fold,
 * changing the derivation identity. An unrelated edit reuses the already computed answer.
 *
 * stdin is text or bytes; stdinPath reads the shared drive at this command's ordered position.
 * inputPaths maps guest relative filenames to drive paths; outputs selects stdout/stderr/files.
 * drive defaults to vfs and must match the installed binding's drive. A custom drive must be
 * passed to both bind and run; the fold rejects mismatches before computation or publication.
 * A nonzero process exit is an ordinary result. Traps, exhausted fuel and invalid publication
 * reject the whole command without replacing any drive file.
 *
 * operationId has the application's durable first-write-wins retry semantics on this device:
 * retry in the original public domain to retrieve the stored command, even if its name or
 * supplied arguments changed. Results are read by that exact signed fact after settlement and
 * verification. A checkpoint rebase discards per-fact outcomes. For a compacted operation,
 * the retained signed fact and its exact final result must agree; missing evidence returns
 * wasm:operation_unknown because acceptance and rejection can no longer be distinguished.
 * A non-Wasm operation returns wasm:operation_mismatch. The reducer retains 32 results;
 * a known accepted operation whose result was evicted returns wasm:result_unavailable.
 * Pure execution may repeat during independent verification or replay of the original fact.
 * signal can stop waiting for settlement; it does not cancel an already authored command.
 */
export async function runWasmCommand(app, {
  name, args = [], env = {}, stdin, stdinPath, inputPaths = {}, outputs = {},
  domain = 'os', drive = 'vfs', operationId, signal,
} = {}) {
  const topic = wasmCommandTopic(name)
  const id = operationId ?? 'wasm.' + globalThis.crypto.randomUUID()
  if (stdin !== undefined && stdinPath !== undefined) throw new Error('WASM_COMMAND_AMBIGUOUS_STDIN')
  if (app.session.domainOfTopic(topic) !== domain || app.session.domainOfTopic(drive) !== domain ||
      app.genesis.domains.find(d => d.domain === domain)?.label !== 'public') {
    throw new Error('WASM_COMMAND_PUBLIC_DRIVE_DOMAIN_REQUIRED')
  }
  if (signal?.aborted) throw new Error('ABORTED')
  const operation = await app.submit({
    operationId: id, attest: true,
    updates: [
      { topic, command: 'run', input: {
        drive, args, env, inputPaths, outputs,
        ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin).toString('base64') }),
        ...(stdinPath === undefined ? {} : { stdinPath }),
      } },
      { topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
    ],
  })
  await app.sync()
  const identity = { operationId: operation.operationId, factId: operation.id }
  if (signal?.aborted) throw new Error('ABORTED')
  // Checkpoints preserve the settled IDs known to this device, but omit their per-fact
  // outcomes. finalized() cannot resolve for those earlier facts. Never skip it for a
  // provisional write or for a settled command that the current fold can still verify.
  let parts = app.session.settledCommand(domain, operation.id)?.parts
  const compacted = parts === undefined && app.session.checkpointBaseOf(domain) !== undefined &&
    app.session.isSettled(domain, operation.id)
  if (!compacted) {
    const final = await operation.finalized({ signal })
    if (final.outcome === 'rejected') return { ...identity, result: null, code: final.rejectionCode ?? 'wasm:rejected' }
    parts ??= app.session.settledCommand(domain, operation.id)?.parts
  }
  const unknown = { ...identity, result: null, code: 'wasm:operation_unknown' }
  let retained
  if (parts === undefined) {
    try {
      const history = await app.exportHistory({ factIds: [operation.id] })
      retained = history.facts.find(({ domain: held, fact }) => held === domain &&
        verifySignedFact(fact) && computeFactId(fact) === operation.id)?.fact
    } catch (error) {
      if (error?.code !== 'LOG_HISTORY_NOT_HELD') throw error
    }
    if (signal?.aborted) throw new Error('ABORTED')
    if (retained === undefined) return unknown
    parts = retained.parts
  }
  const original = parts.find(part => part.kind === 'command')
  if (original?.command !== 'run' || typeof original.topic !== 'string' ||
      !original.topic.startsWith('wasm/') || !NAME.test(original.topic.slice(5))) {
    return { ...identity, result: null, code: 'wasm:operation_mismatch' }
  }
  const resultTopic = original.topic
  // A final query verifies any trusted claims before releasing their outputs. Verification can
  // overturn a claim and refold this command, so inspect its settled outcome again afterwards.
  const read = await app.session.queryFinal(domain, resultTopic, { query: 'result', factId: operation.id })
  if (signal?.aborted) throw new Error('ABORTED')
  if (!compacted) {
    const final = await operation.finalized({ signal })
    if (final.outcome === 'rejected') return { ...identity, result: null, code: final.rejectionCode ?? 'wasm:rejected' }
  }
  if (read.kind !== 'final') return { ...identity, result: null, code: 'wasm:pending', reason: read.reason }
  const found = read.value
  if (compacted && (found?.factId !== operation.id || found.opId !== computeIntentId(retained) ||
      found.author !== Buffer.from(retained.author).toString('hex'))) return unknown
  return found === null
    ? { ...identity, result: null, code: 'wasm:result_unavailable' }
    : { ...identity, intentId: found.opId, result: found.result }
}

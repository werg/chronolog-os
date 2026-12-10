//! Svelte Chronolog-native Wasm OS (`os/<name>`) host API.
//!
//!   const os = await createOs(app, { name: 'dev' })
//!   const r = await runOnOs(app, { name: 'dev', cmd: 'echo hello > /mnt/hi.txt && cat /mnt/hi.txt' })
//!
//! Zero Linux boot, zero 256 MiB RAM checkpoints, instant cold join, and one unified
//! `chronolog-tool/v1` contract shared by humans, browsers, and agents.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  putWasiProcV3Descriptor,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/materializer'
import { casRef, putBlobDag, putPackageDag } from '@chronolog/records'

export const SHELL_WASM_PATH = resolve(import.meta.dirname, '..', 'artifacts', 'chronolog-shell.wasm')
const OS_TOPIC_PATH = resolve(import.meta.dirname, 'os-topic.mjs')
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const DEFAULT_MAX_MEMORY = 64 * 1024 * 1024
const DEFAULT_MAX_FUEL = 500_000_000

/** The topic name of the svelte Wasm OS `name`. */
export function osTopic(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`OS_NAME_INVALID:${name}`)
  return `os/${name}`
}

const installed = new WeakMap()

/**
 * Install `chronolog-shell.wasm`, its `wasi-proc-v3` descriptor, and the `os/<name>` reducer
 * package into `cas`. Optionally pins static `/pkg/<name>` packages into the descriptor.
 */
export async function installOsHost(cas, { packages = null, shellWasmBytes = null } = {}) {
  const useCache = packages === null && shellWasmBytes === null
  if (useCache) {
    const cached = installed.get(cas)
    if (cached !== undefined) return cached
  }
  const promise = (async () => {
    const wasmBytes = shellWasmBytes ?? new Uint8Array(readFileSync(SHELL_WASM_PATH))
    const { hash: shellHash } = await putBlobDag(cas, wasmBytes, 'public')
    const shellRef = casRef(shellHash)
    const descriptor = await putWasiProcV3Descriptor(cas, {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
      profile: WASI_PROC_V3_PROFILE,
      program: shellRef,
      ...(packages !== null && Object.keys(packages).length > 0 ? { packages } : {}),
      queriesLog: true,
      maxMemoryBytes: DEFAULT_MAX_MEMORY,
      maxFuel: DEFAULT_MAX_FUEL,
    })
    const topicPkg = await putPackageDag(cas, {
      name: 'chronolog-os/os-topic',
      version: '1.0.0',
      runtime: 'esm-quickjs',
      files: { 'index.mjs': readFileSync(OS_TOPIC_PATH, 'utf8') },
      exports: { '.': 'index.mjs' },
      builtins: ['chronolog:derive', 'chronolog:crypto'],
    }, 'public')
    return {
      descriptor,
      module: topicPkg.ref,
      imports: await seedStandardModules(cas),
      shellRef,
      shellHash,
    }
  })()
  if (useCache) installed.set(cas, promise)
  return promise
}

export function osTopicState({ drive = 'vfs', packages = {} } = {}) {
  return {
    format: 'chronolog-os/v1',
    drive,
    accounts: {},
    nextUid: 1001,
    packages,
    commands: 0,
    results: [],
    driveOutput: null,
    staged: null,
  }
}

export function osTopicConfig(descriptor, { owners = null, claimedAccounts = false } = {}) {
  if (owners !== null) {
    const ok = Array.isArray(owners) && owners.every(o => o && typeof o === 'object' && Object.keys(o).length === 1 &&
      ((typeof o.account === 'string' && o.account !== '') || (typeof o.key === 'string' && /^[0-9a-fA-F]{64}$/u.test(o.key))))
    if (!ok) throw new Error('OS_OWNERS_INVALID')
  }
  return {
    derive: { descriptors: [descriptor] },
    ...(owners !== null ? { owners: owners.map(o => o.key !== undefined ? { key: o.key.toLowerCase() } : { account: o.account }) } : {}),
    ...(claimedAccounts ? { accounts: 'claimed' } : {}),
  }
}

/**
 * Bind an instant, zero-boot Wasm OS topic `os/<name>` into `domain` alongside `drive` (`vfs`).
 */
export async function createOs(app, {
  name,
  domain = 'os',
  drive = 'vfs',
  owners = null,
  claimedAccounts = false,
  packages = null,
  shellWasmBytes = null,
} = {}) {
  const topic = osTopic(name)
  const { descriptor, module, imports, shellRef } = await installOsHost(app.cas, { packages, shellWasmBytes })
  const bound = await app.session.bindTopic({
    domain,
    topic,
    module,
    imports,
    config: osTopicConfig(descriptor, { owners, claimedAccounts }),
    initialState: osTopicState({ drive }),
  })
  if (!bound.ok) throw new Error(`OS_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  await app.sync()
  return { topic, descriptor, shellRef, state: await app.query(topic, null) }
}

/**
 * Hot-install a raw `.wasm` binary (or `chronolog-pkg/v1` ref) as `/pkg/<pkgName>` on `os/<name>`.
 * Zero reboots, zero topic rebinds, immediately available across all replicas.
 */
export async function installOsPackage(app, {
  name,
  pkgName,
  wasmBytes = null,
  ref = null,
  description = null,
  schema = null,
  domain = 'os',
} = {}) {
  const topic = osTopic(name)
  let pkgRef = ref
  if (pkgRef === null) {
    if (!(wasmBytes instanceof Uint8Array)) throw new Error('OS_PACKAGE_BYTES_OR_REF_REQUIRED')
    const { hash } = await putBlobDag(app.cas, wasmBytes, 'public')
    pkgRef = casRef(hash)
  }
  const hash = pkgRef.slice('cas:sha256-'.length)
  const op = await app.submit({
    domain,
    updates: [{
      topic,
      command: 'installPackage',
      input: {
        name: pkgName,
        ref: pkgRef,
        ...(description !== null ? { description } : {}),
        ...(schema !== null ? { schema } : {}),
      },
    }],
    content: [hash],
  })
  const done = await op.materialized()
  if (done.outcome !== 'accepted') throw new Error(`OS_INSTALL_PACKAGE_REFUSED:${done.rejectionCode ?? 'refused'}`)
  await app.sync()
  return { name: pkgName, ref: pkgRef }
}

/**
 * Inspect the deterministic state produced by simulating an `os/<name>` command and return
 * `true` iff it actually mutated VFS (`driveOutput.commands`), staged SQL/source writes
 * (`staged.topics`), or created a new account. Never guesses via regex or command whitelists.
 */
export function isOsRunModifying(simState, beforeState = null) {
  if (!simState || typeof simState !== 'object') return false
  if (Array.isArray(simState.driveOutput?.commands) && simState.driveOutput.commands.length > 0) return true
  if (simState.staged?.topics && typeof simState.staged.topics === 'object' && Object.keys(simState.staged.topics).length > 0) return true
  const beforeAccounts = beforeState && typeof beforeState.accounts === 'object' && beforeState.accounts !== null
    ? Object.keys(beforeState.accounts).length
    : null
  const afterAccounts = simState.accounts && typeof simState.accounts === 'object'
    ? Object.keys(simState.accounts).length
    : null
  if (beforeAccounts !== null && afterAccounts !== null && afterAccounts > beforeAccounts) return true
  return false
}

/**
 * Run a shell command or direct argv invocation on `os/<name>` as a `wasi-proc-v3` derivation,
 * atomically applying `vfs` (and any declared `writes` like `db`, `source`) in the same fact.
 *
 * Options:
 * - `ephemeral`:
 *   - `'auto'` (default on live sessions): runs locally via `app.simulate()` first (~12 ms) and
 *     checks the actual deterministic outputs (`isOsRunModifying`). Read-only commands return
 *     immediately with `{ ephemeral: true, modified: false }` (0 log facts, 0 network RTT);
 *     modifying commands automatically commit to the shared log.
 *   - `'always'`: always run ephemerally without modifying the shared log.
 *   - `'never'`: always commit a durable fact to the shared log (e.g. for explicit audit trail).
 * - `attest`:
 *   - `true` (default): attach inline execution claim in the same fact.
 *   - `'deferred'`: shared-computer fast path — enqueue the signed intent immediately without
 *     blocking on local execution; settled fold executes once in global order (or adopts a faster
 *     peer's claim) and publishes the claim asynchronously via `publishAttestations()`.
 *   - `false`: submit without attesting.
 * - `wait`: when `false` (paired with `attest: 'deferred'`), returns `{ operationId, operation, queued: true }`
 *   immediately (~2 ms) without waiting for settlement or VM execution.
 */
export async function runOnOs(app, {
  name,
  cmd = null,
  argv = null,
  stdin = null,
  cwd = null,
  env = null,
  accountName = null,
  writes = [],
  maxFuel = null,
  pure = false,
  domain = 'os',
  drive = 'vfs',
  operationId = null,
  ephemeral = 'auto',
  attest = true,
  wait = true,
} = {}) {
  const topic = osTopic(name)
  const id = operationId ?? `os.${globalThis.crypto.randomUUID()}`
  const command = {
    ...(argv !== null ? { argv: argv.map(String) } : { cmd: String(cmd ?? '') }),
    ...(stdin !== null ? (typeof stdin === 'string' ? { stdin } : { stdinBase64: Buffer.from(stdin).toString('base64') }) : {}),
    ...(cwd !== null ? { cwd } : {}),
    ...(env !== null ? { env } : {}),
    ...(accountName !== null ? { name: accountName } : {}),
  }
  const runInput = {
    command,
    ...(writes.length > 0 ? { writes } : {}),
    ...(maxFuel !== null ? { maxFuel } : {}),
    ...(pure ? { pure: true } : {}),
  }
  const updates = [
    { topic, command: 'run', input: runInput },
    ...[drive, ...writes].map(t => ({ topic: t, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } })),
  ]
  const isLiveSession = typeof app.sync === 'function'

  // Fast local LogBranch preview mode: read result directly from preview.states[topic] (zero extra QuickJS query!)
  if (!isLiveSession) {
    const preview = await app.submit({ operationId: id, updates })
    if (!preview.accepted) {
      return { operationId: id, result: null, code: preview.outcomes?.[0]?.reason ?? 'os:refused', ephemeral: true, modified: false }
    }
    const st = preview.states?.[topic] ?? await app.query(topic, null)
    const last = st?.results?.find(r => r.operationId === id) ?? st?.results?.at(-1) ?? null
    return { operationId: last?.operationId ?? id, result: last?.result ?? null, ephemeral: true, modified: isOsRunModifying(st) }
  }

  // Execution-proven auto-ephemeral path: prove via deterministic local simulation whether any
  // state was mutated. Non-modifying commands finish locally (~12 ms) with ZERO log writes!
  // Skipped when caller explicitly requests `wait: false` + `attest: 'deferred'` (zero-latency queue).
  const runPreflightSim = ephemeral === 'always' || (ephemeral === 'auto' && wait !== false && typeof app.simulate === 'function')
  if (runPreflightSim) {
    const before = await app.query(topic, null).catch(() => null)
    const sim = await app.simulate({ updates })
    const simState = sim.states?.[topic]
    const allAccepted = Array.isArray(sim.outcomes) && sim.outcomes.length > 0 && sim.outcomes.every(o => o.outcome === 'accepted')
    const modified = allAccepted && isOsRunModifying(simState, before)
    if (ephemeral === 'always' || !modified) {
      if (!allAccepted) {
        const reason = sim.outcomes?.find(o => o.outcome !== 'accepted' && o.reason !== 'ATOMIC_FACT_ROLLED_BACK' && o.reason !== 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE')?.reason
          ?? sim.outcomes?.find(o => o.outcome !== 'accepted')?.reason
          ?? 'os:refused'
        return { operationId: id, result: null, code: reason, ephemeral: true, modified: false }
      }
      const last = Array.isArray(simState?.results) ? simState.results[simState.results.length - 1] : null
      return { operationId: id, result: last?.result ?? null, ephemeral: true, modified: false }
    }
  }

  const op = await app.submit({ domain, operationId: id, attest, updates })
  if (!wait) {
    return { operationId: id, operation: op, queued: true, ephemeral: false, modified: true }
  }
  let rejectionCode = 'os:not_settled'
  if (attest === 'deferred') {
    await app.sync()
    const done = await op.finalized()
    if (done.outcome !== 'accepted') rejectionCode = done.rejectionCode ?? 'os:refused'
  } else {
    const done = await op.materialized()
    if (done.outcome !== 'accepted') rejectionCode = done.rejectionCode ?? 'os:refused'
    await app.sync()
  }
  const found = await osResult(app, { name, operationId: id })
  if (found !== null) return { operationId: id, result: found.result, ephemeral: false, modified: true }
  return { operationId: id, result: null, code: rejectionCode, ephemeral: false, modified: false }
}

export async function osResult(app, { name, operationId }) {
  return app.query(osTopic(name), { query: 'result', operationId })
}

/** Query the unified `chronolog-tool/v1` contract descriptor for `os/<name>`. */
export async function describeOs(app, { name }) {
  return app.query(osTopic(name), { query: 'describe' })
}

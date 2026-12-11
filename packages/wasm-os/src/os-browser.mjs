//! Browser- & Workers-safe Chronolog-native Wasm OS helpers (ZERO `node:*` imports!).
//!
//! Use this entry point from browser pages, Web Workers, or Cloudflare Workers where
//! `chronolog-shell.wasm` and `os-topic.mjs` source text are loaded via `fetch()` or bundled assets.

import {
  casRef,
  putBlobDag,
  putPackageDag,
  putWasiProcV3Descriptor,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'
import { normalizeAnonymousNamesConfig, normalizeOwnersConfig } from './accounts.mjs'

export const WASI_PROC_V3_EXCEPTIONS_V1 = 'wasm-eh-v1'

function bytesToBase64(bytes) {
  if (globalThis.Buffer) return globalThis.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return globalThis.btoa(bin)
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const DEFAULT_MAX_MEMORY = 64 * 1024 * 1024
const DEFAULT_MAX_FUEL = 500_000_000

export function osTopic(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`OS_NAME_INVALID:${name}`)
  return `os/${name}`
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

export function osTopicConfig(descriptor, {
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  maxFuel = DEFAULT_MAX_FUEL,
} = {}) {
  const normalizedOwners = normalizeOwnersConfig(owners, 'OS_OWNERS_INVALID')
  const anonMode = normalizeAnonymousNamesConfig(anonymousNames, 'OS_ANONYMOUS_NAMES_INVALID')
  return {
    derive: { descriptors: [descriptor] },
    ...(maxFuel !== DEFAULT_MAX_FUEL ? { maxFuel } : {}),
    ...(normalizedOwners !== null ? { owners: normalizedOwners } : {}),
    ...(claimedAccounts ? { accounts: 'claimed' } : {}),
    ...(anonMode !== 'generated' ? { anonymousNames: anonMode } : {}),
  }
}

export async function installOsHostFromBytes(cas, { shellWasmBytes, osTopicSource, accountsSource = null, packages = null,
  exceptions, maxFuel = DEFAULT_MAX_FUEL, maxMemoryBytes = DEFAULT_MAX_MEMORY }) {
  if (!Number.isSafeInteger(maxFuel) || maxFuel < 1 ||
      !Number.isSafeInteger(maxMemoryBytes) || maxMemoryBytes < 65536 || maxMemoryBytes % 65536) {
    throw new Error('OS_INVALID_LIMITS')
  }
  if (exceptions !== undefined && exceptions !== WASI_PROC_V3_EXCEPTIONS_V1) {
    throw new Error('OS_EXCEPTIONS_PROFILE_INVALID')
  }
  if (typeof accountsSource !== 'string' && typeof osTopicSource === 'string' && osTopicSource.includes('./accounts.mjs')) {
    throw new Error('OS_ACCOUNTS_SOURCE_REQUIRED')
  }
  const { hash: shellHash } = await putBlobDag(cas, shellWasmBytes, 'public')
  const shellRef = casRef(shellHash)
  const descriptor = await putWasiProcV3Descriptor(cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: shellRef,
    ...(packages !== null && Object.keys(packages).length > 0 ? { packages } : {}),
    ...(exceptions !== undefined ? { exceptions } : {}),
    queriesLog: true,
    maxMemoryBytes,
    maxFuel,
  })
  const files = typeof accountsSource === 'string'
    ? { 'index.mjs': osTopicSource, 'accounts.mjs': accountsSource }
    : { 'index.mjs': osTopicSource }
  const topicPkg = await putPackageDag(cas, {
    name: 'chronolog-os/os-topic',
    version: '1.0.0',
    runtime: 'esm-quickjs',
    files,
    exports: { '.': 'index.mjs' },
    builtins: ['chronolog:derive', 'chronolog:crypto'],
  }, 'public')
  return { descriptor, module: topicPkg.ref, imports: await seedStandardModules(cas), shellRef, shellHash }
}

export function base64ToBytes(b64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64)
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'))
  const bin = globalThis.atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function base64ToUtf8(b64) {
  return new TextDecoder().decode(base64ToBytes(b64))
}

/** Browser-safe `createOs` using pre-fetched `chronolog-shell.wasm` bytes and `os-topic.mjs` source. */
export async function createOsFromBytes(app, {
  name,
  shellWasmBytes,
  osTopicSource,
  accountsSource = null,
  domain = 'os',
  drive = 'vfs',
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  packages = null,
  exceptions,
  maxFuel, maxMemoryBytes,
} = {}) {
  const topic = osTopic(name)
  const { descriptor, module, imports, shellRef } = await installOsHostFromBytes(app.cas, {
    shellWasmBytes, osTopicSource, accountsSource, packages, exceptions, maxFuel, maxMemoryBytes,
  })
  const bound = await app.session.bindTopic({
    domain,
    topic,
    module,
    imports,
    config: osTopicConfig(descriptor, { owners, claimedAccounts, anonymousNames, maxFuel }),
    initialState: osTopicState({ drive }),
  })
  if (!bound.ok) throw new Error(`OS_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  await app.sync()
  return { topic, descriptor, shellRef, state: await app.query(topic, null) }
}

/** Claim a named Unix account on `os/<name>` and ensure `/mnt/home/<name>` exists in `drive`. */
export async function claimOsAccount(app, { name, accountName, domain = 'os', drive = 'vfs' } = {}) {
  const topic = osTopic(name)
  const op = await app.submit({
    domain,
    updates: [
      { topic, command: 'account', input: { name: accountName } },
      { topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
    ],
  })
  const settled = await op.materialized()
  await app.sync()
  if (settled.outcome !== 'accepted') throw new Error(`OS_ACCOUNT_REFUSED:${settled.rejectionCode ?? 'refused'}`)
  return app.query(topic, null)
}

/**
 * Return `true` iff a simulated `os/<name>` run actually mutated VFS, staged writes, or accounts.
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

/** Browser-safe `runOnOs` supporting execution-proven auto-ephemeral reads, `attest: 'deferred'` fast path, and `LogBranch`. */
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
    ...(stdin !== null ? (typeof stdin === 'string' ? { stdin } : { stdinBase64: bytesToBase64(stdin) }) : {}),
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
  if (typeof app.sync !== 'function') {
    const preview = await app.submit({ operationId: id, updates })
    if (!preview.accepted) {
      return { operationId: id, result: null, code: preview.outcomes?.[0]?.reason ?? 'os:refused', ephemeral: true, modified: false }
    }
    const st = preview.states?.[topic] ?? await app.query(topic, null)
    const last = st?.results?.find(r => r.operationId === id) ?? st?.results?.at(-1) ?? null
    return { operationId: last?.operationId ?? id, result: last?.result ?? null, ephemeral: true, modified: isOsRunModifying(st) }
  }
  if (ephemeral === 'always' || (ephemeral === 'auto' && wait !== false && typeof app.simulate === 'function')) {
    const before = ephemeral === 'always' ? null : await app.query(topic, null).catch(() => null)
    const sim = await app.simulate({ updates })
    const simState = sim.states?.[topic]
    const allAccepted = Array.isArray(sim.outcomes) && sim.outcomes.length > 0 && sim.outcomes.every(o => o.outcome === 'accepted')
    const modified = ephemeral !== 'always' && allAccepted && isOsRunModifying(simState, before)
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
  if (!wait) return { operationId: id, operation: op, queued: true, ephemeral: false, modified: true }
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
  const found = await app.query(topic, { query: 'result', operationId: id })
  if (found !== null) return { operationId: id, result: found.result, ephemeral: false, modified: true }
  return { operationId: id, result: null, code: rejectionCode, ephemeral: false, modified: false }
}

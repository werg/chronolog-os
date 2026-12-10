//! Browser- & Workers-safe Chronolog-native Wasm OS helpers (ZERO `node:*` imports!).
//!
//! Use this entry point from browser pages, Web Workers, or Cloudflare Workers where
//! `chronolog-shell.wasm` and `os-topic.mjs` source text are loaded via `fetch()` or bundled assets.

import {
  putWasiProcV3Descriptor,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/materializer'
import { casRef, putBlobDag, putPackageDag } from '@chronolog/records'

function bytesToBase64(bytes) {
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

export function osTopicConfig(descriptor, { owners = null, claimedAccounts = false } = {}) {
  return {
    derive: { descriptors: [descriptor] },
    ...(owners !== null ? { owners: owners.map(o => o.key !== undefined ? { key: o.key.toLowerCase() } : { account: o.account }) } : {}),
    ...(claimedAccounts ? { accounts: 'claimed' } : {}),
  }
}

export async function installOsHostFromBytes(cas, { shellWasmBytes, osTopicSource, packages = null }) {
  const { hash: shellHash } = await putBlobDag(cas, shellWasmBytes, 'public')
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
    files: { 'index.mjs': osTopicSource },
    exports: { '.': 'index.mjs' },
    builtins: ['chronolog:derive', 'chronolog:crypto'],
  }, 'public')
  return { descriptor, module: topicPkg.ref, imports: await seedStandardModules(cas), shellRef, shellHash }
}

/** Browser-safe `runOnOs` supporting both `LogApplicationSession` and fast local `LogBranch`. */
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
  domain = 'os',
  drive = 'vfs',
  operationId = null,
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
  }
  const updates = [
    { topic, command: 'run', input: runInput },
    ...[drive, ...writes].map(t => ({ topic: t, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } })),
  ]
  if (typeof app.sync === 'function') {
    const op = await app.submit({ domain, operationId: id, attest: true, updates })
    const done = await op.materialized()
    await app.sync()
    const found = await app.query(topic, { query: 'result', operationId: id })
    if (found !== null) return { operationId: id, result: found.result }
    return { operationId: id, result: null, code: done.rejectionCode ?? 'os:refused' }
  }
  // Fast local LogBranch path: read result directly from preview.states[topic] (zero extra query!)
  const preview = await app.submit({ operationId: id, updates })
  if (!preview.accepted) {
    return { operationId: id, result: null, code: preview.outcomes?.[0]?.reason ?? 'os:refused' }
  }
  const st = preview.states?.[topic] ?? await app.query(topic, null)
  const last = st?.results?.find(r => r.operationId === id) ?? st?.results?.at(-1) ?? null
  return { operationId: last?.operationId ?? id, result: last?.result ?? null }
}

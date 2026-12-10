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
 * Run a shell command or direct argv invocation on `os/<name>` as an attested `wasi-proc-v3`
 * derivation, atomically applying `vfs` (and any declared `writes` like `db`, `source`) in the
 * exact same fact!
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
  domain = 'os',
  drive = 'vfs',
  operationId = null,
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
  }
  const updates = [
    { topic, command: 'run', input: runInput },
    ...[drive, ...writes].map(t => ({ topic: t, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } })),
  ]
  let rejectionCode = 'os:not_settled'
  if (typeof app.sync === 'function') {
    const op = await app.submit({ domain, operationId: id, attest: true, updates })
    const done = await op.materialized()
    if (done.outcome !== 'accepted') rejectionCode = done.rejectionCode ?? 'os:refused'
    await app.sync()
  } else {
    // Fast local LogBranch preview mode: read result directly from preview.states[topic] (zero extra QuickJS query!)
    const preview = await app.submit({ operationId: id, updates })
    if (!preview.accepted) {
      rejectionCode = preview.outcomes?.[0]?.reason ?? 'os:refused'
    } else {
      const st = preview.states?.[topic] ?? await app.query(topic, null)
      const last = st?.results?.find(r => r.operationId === id) ?? st?.results?.at(-1) ?? null
      if (last !== null) return { operationId: last.operationId ?? id, result: last.result }
    }
  }
  const found = await osResult(app, { name, operationId: id })
  if (found !== null) return { operationId: id, result: found.result }
  return { operationId: id, result: null, code: rejectionCode }
}

export async function osResult(app, { name, operationId }) {
  return app.query(osTopic(name), { query: 'result', operationId })
}

/** Query the unified `chronolog-tool/v1` contract descriptor for `os/<name>`. */
export async function describeOs(app, { name }) {
  return app.query(osTopic(name), { query: 'describe' })
}

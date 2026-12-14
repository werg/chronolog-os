//! Node host API for the Chronolog-native Wasm OS (`os/<name>`).
//!
//!   const os = await createOs(app, { name: 'dev' })
//!   const r = await runOnOs(app, { name: 'dev', cmd: 'echo hello > /mnt/hi.txt && cat /mnt/hi.txt' })
//!
//! The OS is a reducer that runs WASI commands against the shared drive: no Linux boot and no RAM
//! checkpoints. People, browsers and scripts use the same `chronolog-tool/v1` contract.
//!
//! Pure browser/runtime helpers (`osTopic`, `osTopicState`, `osTopicConfig`, `isOsRunModifying`,
//! `runOnOs`, `installOsHostFromBytes`) live in `./os-browser.mjs` so Node and browser builds
//! share a single implementation.

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { imagePackages } from './preinstalled.mjs'
import {
  base64ToBytes,
  base64ToUtf8,
  bindOsServicesFromBytes,
  bindOsVfs,
  claimOsAccount,
  createOsFromBytes,
  installOsHostFromBytes,
  isOsRunModifying,
  osTopic,
  osTopicConfig,
  osTopicState,
  osVfsPolicy,
  runOnOs,
  bindInstalledOs,
  OS_SETTLEMENT_WINDOW_MS,
  OWNER_SETTLEMENT,
  osSettlement,
  submitAuthorTime,
} from './os-browser.mjs'

export {
  OS_SETTLEMENT_WINDOW_MS,
  OWNER_SETTLEMENT,
  osSettlement,
  submitAuthorTime,
  base64ToBytes,
  base64ToUtf8,
  bindOsServicesFromBytes,
  bindOsVfs,
  claimOsAccount,
  createOsFromBytes,
  installOsHostFromBytes,
  isOsRunModifying,
  osTopic,
  osTopicConfig,
  osTopicState,
  osVfsPolicy,
  runOnOs,
}

import { ensureDefaultJets } from './jets.mjs'
export { createDefaultJetRegistry, ensureDefaultJets } from './jets.mjs'
// Jets on by default: every session opened after this module loads runs the local native jets
// (opt out with CHRONOLOG_JETS=0, or per session with `jetRegistry: null`; see jets.mjs)
await ensureDefaultJets()
export { captureWarmWasiSnapshot, compileWarmWasiModule, instantiateWarmWasiSnapshot, runWarmWasiSnapshot } from './wizer-snapshot.mjs'
export { imagePackages, PREINSTALLED_FORMAT } from './preinstalled.mjs'

export const SHELL_WASM_PATH = resolve(import.meta.dirname, '..', 'artifacts', 'chronolog-shell.wasm')
const OS_TOPIC_PATH = resolve(import.meta.dirname, 'os-topic.mjs')
const ACCOUNTS_PATH = resolve(import.meta.dirname, 'accounts.mjs')

const installed = new WeakMap()

export const PREINSTALLED_DIR = resolve(import.meta.dirname, '../../nix-autoport')
const imageCache = new WeakMap()
/**
 * The preinstalled nixpkgs commands (packages/nix-autoport/preinstalled.json), stored in `cas`, as
 * `{ command: pkgRef }`. Empty where the repository's artifacts are absent (a published npm package).
 */
export function preinstalledPackages(cas, { exceptions } = {}) {
  const key = exceptions === 'wasm-eh-v1' ? 'eh' : 'base'
  let perCas = imageCache.get(cas)
  if (!perCas) imageCache.set(cas, perCas = new Map())
  if (!perCas.has(key)) {
    const indexPath = resolve(PREINSTALLED_DIR, 'preinstalled.json')
    perCas.set(key, existsSync(indexPath)
      ? imagePackages(cas, { index: JSON.parse(readFileSync(indexPath, 'utf8')), exceptions,
        readFile: async path => new Uint8Array(readFileSync(resolve(PREINSTALLED_DIR, 'artifacts', path))) })
      : Promise.resolve({}))
  }
  return perCas.get(key)
}

/**
 * Install `chronolog-shell.wasm`, its `wasi-proc-v3` descriptor, and the `os/<name>` reducer
 * package into `cas`. The descriptor pins the image's static `/pkg/<name>` packages: by default the
 * preinstalled nixpkgs conversions (`preinstalledPackages`); pass `packages` to choose them (`{}`
 * for a bare image).
 */
export async function installOsHost(cas, { packages, shellWasmBytes = null, exceptions, maxFuel, maxMemoryBytes } = {}) {
  const useCache = packages === undefined && shellWasmBytes === null && exceptions === undefined && maxFuel === undefined && maxMemoryBytes === undefined
  if (useCache) {
    const cached = installed.get(cas)
    if (cached !== undefined) return cached
  }
  const promise = (async () => installOsHostFromBytes(cas, {
    shellWasmBytes: shellWasmBytes ?? new Uint8Array(readFileSync(SHELL_WASM_PATH)),
    osTopicSource: readFileSync(OS_TOPIC_PATH, 'utf8'),
    accountsSource: readFileSync(ACCOUNTS_PATH, 'utf8'),
    packages: packages === undefined ? await preinstalledPackages(cas, { exceptions }) : packages,
    exceptions, maxFuel, maxMemoryBytes,
  }))()
  if (useCache) installed.set(cas, promise)
  return promise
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
  anonymousNames = 'generated',
  drivePolicy,
  packages,
  shellWasmBytes = null,
  exceptions,
  maxFuel, maxMemoryBytes,
  sudoTopic = null,
} = {}) {
  const topic = osTopic(name)
  const host = await installOsHost(app.cas, { packages, shellWasmBytes, exceptions, maxFuel, maxMemoryBytes })
  return bindInstalledOs(app, { ...host, topic, drive, domain, drivePolicy,
    config: osTopicConfig(host.descriptor, { owners, claimedAccounts, anonymousNames, maxFuel, sudoTopic }) })
}

/** Bind the signed mail ledger and sudo vote using the installed reducer sources. */
export function bindOsServices(app, { name = 'dev', accountsTopic = osTopic(name), ...options } = {}) {
  return bindOsServicesFromBytes(app, { ...options, accountsTopic,
    servicesSource: readFileSync(new URL('./os-services-topic.mjs', import.meta.url), 'utf8'),
    accountsSource: readFileSync(ACCOUNTS_PATH, 'utf8'),
    stagedTopicSource: readFileSync(new URL('./staged-topic.mjs', import.meta.url), 'utf8'),
  })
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

export async function osResult(app, { name, operationId }) {
  return app.query(osTopic(name), { query: 'result', operationId })
}

/** Query the unified `chronolog-tool/v1` contract descriptor for `os/<name>`. */
export async function describeOs(app, { name }) {
  return app.query(osTopic(name), { query: 'describe' })
}

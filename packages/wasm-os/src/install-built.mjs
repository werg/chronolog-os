// SPDX-License-Identifier: MIT
// Host review boundary between guest build products and immutable public tools.
import { createHash } from 'node:crypto'
import { instrumentWasmModule, lowerWasmExceptions } from '@chronolog/peer-session/kernel'
import { assertMount } from './converge.mjs'
import { installOsPackage, osTopic } from './os.mjs'
import { readDriveFile } from './drive-read.mjs'
import { WASI_PROC_V3_EXCEPTIONS_V1 } from './os-browser.mjs'
import { putWasiToolPackage } from './registry.mjs'

/**
 * POSIX process, terminal and filesystem imports granted to libchronolog-posix guests
 * (packages/wasi-posix/CONTRACT.md): what an install, the converter and the build checks accept.
 */
export const POSIX_WASI_EXT_IMPORTS = Object.freeze(
  ['dup2', 'fd_chmod', 'fd_stat', 'fork', 'path_chmod', 'path_stat', 'pipe', 'posix_spawn', 'proc_ids', 'sig_next', 'tty_get', 'tty_set', 'waitpid'])

/** @typedef {import('./shapes.mjs').Session} Session */
/**
 * @typedef {object} InstallOsPackageFromVfsOptions
 * @property {string} [name]
 * @property {string} pkgName
 * @property {string} path a `/mnt/…` file
 * @property {string} sha256 the digest the person approved
 * @property {string} [version]
 * @property {string} [exceptions]
 */
/**
 * Install a digest-approved WASI command from a /mnt file in one fact.
 * Package DAGs are public. Refuse private drives before reading any bytes.
 * The file is read from one snapshot of this replica's fold after a sync, not
 * from a service-final view: the approved digest fixes the bytes, so a
 * provisional read can at worst fail the digest check, never install other
 * bytes. The install is this device's own write and reports its own outcome.
 */
export async function installOsPackageFromVfs(/** @type {Session} */ app, /** @type {InstallOsPackageFromVfsOptions} */ {
  name = 'dev', pkgName, path, sha256, version = '1.0.0', exceptions,
} = /** @type {InstallOsPackageFromVfsOptions} */ ({})) {
  const topic = osTopic(name)
  if (typeof pkgName !== 'string') throw new Error('OS_BUILD_NAME_REQUIRED')
  assertMount(pkgName)
  if (exceptions !== undefined && exceptions !== WASI_PROC_V3_EXCEPTIONS_V1) {
    throw new Error('OS_EXCEPTIONS_PROFILE_INVALID')
  }
  if (typeof path !== 'string' || !path.startsWith('/mnt/') || path.length > 512 ||
      /[\\\u0000-\u001f]/u.test(path) || path.slice(5).split('/').some(p => !p || p === '.' || p === '..')) {
    throw new Error('OS_BUILD_PATH_INVALID')
  }
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256)) throw new Error('OS_BUILD_DIGEST_REQUIRED')
  await app.caughtUp()
  const domain = /** @type {string} */ (app.session.domainOfTopic(topic)) // an unbound topic has no public domain below
  if (!app.session.domains.some(d => d.domain === domain && d.privacy?.content === 'public')) throw new Error('OS_BUILD_PRIVATE')
  const view = await app.readView()
  let bytes
  try {
    bytes = await readApproved(view, { topic, domain, file: path.slice(4), session: app.session, app })
  } finally {
    view.release()
  }
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('OS_BUILD_DIGEST_MISMATCH')
  const mod = new WebAssembly.Module(bytes)
  const exports = WebAssembly.Module.exports(mod)
  if (!exports.some(e => e.name === '_start' && e.kind === 'function') ||
      !exports.some(e => e.name === 'memory' && e.kind === 'memory') ||
      exports.some(e => /** @type {string} */ (e.kind) === 'tag') ||
      WebAssembly.Module.imports(mod).some(i => i.kind !== 'function' || (i.module !== 'wasi_snapshot_preview1' &&
        !(i.module === 'wasi_ext' && POSIX_WASI_EXT_IMPORTS.includes(i.name))))) {
    throw new Error('OS_BUILD_ABI_INVALID')
  }
  // A program with exceptions runs lowered to plain Wasm (Chronolog's wasi-proc-v3), so it is
  // checked the way it will run; without the OS's exceptions profile it is checked as it is.
  try {
    instrumentWasmModule(exceptions === WASI_PROC_V3_EXCEPTIONS_V1 ? lowerWasmExceptions(bytes) : bytes, {
      allowWasiImports: true,
      allowProcImports: true,
      memoryMaxBytes: 64 * 1024 * 1024,
    })
  } catch {
    throw new Error('OS_BUILD_ABI_INVALID')
  }
  const { ref } = await putWasiToolPackage(app.cas, { name: pkgName, version, wasmBytes: bytes })
  return installOsPackage(app, { name, pkgName, ref, domain })
}

/**
 * The file's bytes, from one read view; a change between chunks is refused.
 * @param {Awaited<ReturnType<Session['readView']>>} view
 * @param {{ topic: string, domain: string, file: string, session: Session['session'], app: Session }} target
 */
async function readApproved(view, { topic, domain, file, session, app }) {
  const query = (/** @type {string} */ target, /** @type {unknown} */ input) => view.query(target, input)
  const { drive } = /** @type {{ drive: string }} */ (await query(topic, { query: 'environment' }))
  if (session.domainOfTopic(drive) !== domain) throw new Error('OS_BUILD_DOMAIN_MISMATCH')
  const stat = /** @type {import('./shapes.mjs').VfsEntry | null} */ (await query(drive, { query: 'stat', arguments: { path: file } }))
  if (stat?.kind !== 'file' || (!stat.pageRoot && typeof stat.ref !== 'string') || !Number.isSafeInteger(stat.size) ||
      /** @type {number} */ (stat.size) < 8 || /** @type {number} */ (stat.size) > 16 * 1024 * 1024) throw new Error('OS_BUILD_FILE_INVALID')
  // A file a command wrote by reference reads from its blob.
  return readDriveFile(app, query, drive, file, { expect: stat, changed: 'OS_BUILD_FILE_CHANGED' })
}

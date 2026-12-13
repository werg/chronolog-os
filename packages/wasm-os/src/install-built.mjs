// SPDX-License-Identifier: MIT
// Host review boundary between guest build products and immutable public tools.
import { createHash } from 'node:crypto'
import { instrumentWasmModule } from '@chronolog/peer-session/kernel'
import { assertMount } from './converge.mjs'
import { installOsPackage, osTopic } from './os.mjs'
import { WASI_PROC_V3_EXCEPTIONS_V1 } from './os-browser.mjs'
import { putWasiToolPackage } from './registry.mjs'

/** The `wasi_ext` imports of libchronolog-posix (wcc's wlibc binds the same set): processes,
 * pipes, signals and terminal modes, all state of the wasi-proc-v3 process itself. */
export const POSIX_WASI_EXT_IMPORTS = Object.freeze(
  ['dup2', 'pipe', 'posix_spawn', 'proc_ids', 'sig_next', 'tty_get', 'tty_set', 'waitpid'])

/**
 * Install a digest-approved WASI command from a settled /mnt file in one fact.
 * Package DAGs are public. Refuse private drives before reading any bytes.
 */
export async function installOsPackageFromVfs(app, {
  name = 'dev', pkgName, path, sha256, version = '1.0.0', exceptions,
} = {}) {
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
  await app.sync()
  const domain = app.session.domainOfTopic(topic)
  if (!app.session.domains.some(d => d.domain === domain && d.label === 'public')) throw new Error('OS_BUILD_PRIVATE')
  const query = async (target, input) => {
    const result = await app.session.queryFinal(domain, target, input)
    if (result.kind !== 'final') throw new Error('OS_BUILD_NOT_SETTLED')
    return result.value
  }
  const { drive } = await query(topic, { query: 'environment' })
  if (app.session.domainOfTopic(drive) !== domain) throw new Error('OS_BUILD_DOMAIN_MISMATCH')
  const file = path.slice(4)
  const stat = await query(drive, { query: 'stat', arguments: { path: file } })
  if (stat?.kind !== 'file' || !stat.pageRoot || !Number.isSafeInteger(stat.size) ||
      stat.size < 8 || stat.size > 16 * 1024 * 1024) throw new Error('OS_BUILD_FILE_INVALID')
  const bytes = Buffer.alloc(stat.size)
  for (let offset = 0; offset < stat.size;) {
    const length = Math.min(65536, stat.size - offset)
    const chunk = await query(drive, { query: 'readRange', arguments: { path: file, offset, length } })
    if (chunk?.pageRoot !== stat.pageRoot || chunk.size !== stat.size || chunk.offset !== offset ||
        chunk.version !== stat.version || chunk.length !== length || typeof chunk.base64 !== 'string') {
      throw new Error('OS_BUILD_FILE_CHANGED')
    }
    const part = Buffer.from(chunk.base64, 'base64')
    if (part.length !== length) throw new Error('OS_BUILD_FILE_CHANGED')
    part.copy(bytes, offset)
    offset += length
  }
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('OS_BUILD_DIGEST_MISMATCH')
  const mod = new WebAssembly.Module(bytes)
  const exports = WebAssembly.Module.exports(mod)
  if (!exports.some(e => e.name === '_start' && e.kind === 'function') ||
      !exports.some(e => e.name === 'memory' && e.kind === 'memory') ||
      exports.some(e => e.kind === 'tag') ||
      WebAssembly.Module.imports(mod).some(i => i.kind !== 'function' || (i.module !== 'wasi_snapshot_preview1' &&
        !(i.module === 'wasi_ext' && POSIX_WASI_EXT_IMPORTS.includes(i.name))))) {
    throw new Error('OS_BUILD_ABI_INVALID')
  }
  try {
    instrumentWasmModule(bytes, {
      allowWasiImports: true,
      allowProcImports: true,
      allowExceptions: exceptions === WASI_PROC_V3_EXCEPTIONS_V1,
      memoryMaxBytes: 64 * 1024 * 1024,
    })
  } catch {
    throw new Error('OS_BUILD_ABI_INVALID')
  }
  const { ref } = await putWasiToolPackage(app.cas, { name: pkgName, version, wasmBytes: bytes })
  return installOsPackage(app, { name, pkgName, ref, domain })
}

#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { computeCasHash, putPackageDag, putTreeDag } from '@chronolog/records'

const abi = 'wasi-proc-v3'
const preview1 = new Set(`args_get args_sizes_get environ_get environ_sizes_get clock_res_get clock_time_get
  fd_advise fd_allocate fd_close fd_datasync fd_fdstat_get fd_fdstat_set_flags fd_fdstat_set_rights
  fd_filestat_get fd_filestat_set_size fd_filestat_set_times fd_pread fd_prestat_get fd_prestat_dir_name
  fd_pwrite fd_read fd_readdir fd_renumber fd_seek fd_sync fd_tell fd_write path_create_directory
  path_filestat_get path_filestat_set_times path_link path_open path_readlink path_remove_directory
  path_rename path_symlink path_unlink_file poll_oneoff proc_exit proc_raise sched_yield random_get
  sock_accept sock_recv sock_send sock_shutdown`.split(/\s+/u))

// Inspect only: instantiating an untrusted module could execute a start section.
/**
 * @param {BufferSource} bytes
 * @param {readonly string[]} [allow] `module.name` of the extension imports this program may use
 */
export function validateWasiAbi(bytes, allow = []) {
  const mod = new WebAssembly.Module(bytes)
  for (const [name, kind] of [['_start', 'function'], ['memory', 'memory']]) {
    if (!WebAssembly.Module.exports(mod).some(e => e.name === name && e.kind === kind)) {
      throw new Error(`Missing ${abi} ${kind} export: ${name}`)
    }
  }
  for (const { module, name, kind } of WebAssembly.Module.imports(mod)) {
    const permitted = (module === 'wasi_snapshot_preview1' && preview1.has(name)) ||
      ((module === 'chronolog_proc' || module === 'wasi_ext') && allow.includes(`${module}.${name}`))
    if (kind !== 'function' || !permitted) throw new Error(`Forbidden host import: ${module}.${name}`)
  }
}

/** @param {string | Uint8Array} bytes */
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
/** @param {unknown} value */
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n')

/** @param {string} dir @returns {Record<string, Buffer<ArrayBuffer>>} */
function filesUnder(dir, prefix = '') {
  if (!lstatSync(dir).isDirectory()) throw new Error('Expected directory: ' + dir)
  const files = Object.create(null)
  for (const name of readdirSync(dir).sort()) {
    if (/[\r\n\\]/u.test(name)) throw new Error('Invalid file name: ' + name)
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (stat.isDirectory()) Object.assign(files, filesUnder(path, prefix + name + '/'))
    else if (stat.isFile()) files[prefix + name] = readFileSync(path)
    else throw new Error('Expected regular file: ' + path)
  }
  return files
}

/**
 * @typedef {object} WasiPackageFilesOptions
 * @property {string} [name]
 * @property {string} [version]
 * @property {string} [recipe]
 * @property {readonly string[]} [allow]
 * @property {Record<string, Uint8Array>} [libFiles]
 */
/** @param {Buffer<ArrayBuffer>} bytes @returns {Promise<Record<string, Buffer<ArrayBuffer>>>} */
export async function wasiPackageFiles(bytes, /** @type {WasiPackageFilesOptions} */ { name, version, recipe, allow = [], libFiles = {} }) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/u.test(name) ||
      typeof version !== 'string' || !version || typeof recipe !== 'string' || !recipe) {
    throw new Error('Expected --name, --version and --recipe (pinned build identity)')
  }
  validateWasiAbi(bytes, allow)
  const entry = `bin/${name}.wasm`
  /** @type {Record<string, Buffer<ArrayBuffer>>} */
  const files = { [entry]: bytes }
  // Use the canonical CAS chunking and tree encoders, without persisting a second copy.
  /** @type {any} only `put` is read: it hashes and keeps nothing */
  const cas = { put: computeCasHash }
  /** @type {{ bin: Record<string, string>, libRoot?: string }} */
  const tool = { bin: { [name]: entry } }
  if (Object.keys(libFiles).length) {
    tool.libRoot = (await putTreeDag(cas, libFiles)).ref
    for (const [path, data] of Object.entries(libFiles)) files['lib/' + path] = Buffer.from(data)
  }
  const { manifest } = await putPackageDag(cas, {
    name, version, runtime: abi, files: { [entry]: bytes }, wasm: { entry, abi }, tool,
  })
  // Sorted, flat recipe fields. Build outputs must not contribute to the derivation identity.
  const drv = { abi, allow: [...allow].sort(), format: 'chronolog-drv/v1', name, recipe, version }
  files['pkg.json'] = json(manifest)
  files['drv.json'] = json({ ...drv, drvHash: sha256(JSON.stringify(drv)), outputSha256: sha256(bytes) })
  files.SHA256SUMS = Buffer.from(Object.keys(files).sort().map(path => `${sha256(files[path])}  ${path}\n`).join(''))
  return files
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    emit: { type: 'string' }, verify: { type: 'string' }, allow: { type: 'string', multiple: true, default: [] },
    name: { type: 'string' }, version: { type: 'string' }, recipe: { type: 'string' }, 'lib-root': { type: 'string' },
  } })
  if (values.verify) {
    if (positionals.length || values.emit) throw new Error('Use --verify DIR alone with any required --allow flags')
    const actual = filesUnder(values.verify)
    const { name, version, recipe } = JSON.parse(String(actual['drv.json']))
    const libFiles = Object.fromEntries(Object.entries(actual).filter(([path]) => path.startsWith('lib/'))
      .map(([path, bytes]) => [path.slice(4), bytes]))
    const expected = await wasiPackageFiles(actual[`bin/${name}.wasm`], { name, version, recipe, allow: values.allow, libFiles })
    for (const file of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      if (!actual[file] || !expected[file]?.equals(actual[file])) throw new Error('Package mismatch: ' + file)
    }
  } else {
    if (positionals.length !== 1) throw new Error('Expected one .wasm file')
    const bytes = readFileSync(positionals[0])
    if (!values.emit) validateWasiAbi(bytes, values.allow)
    else {
      const libFiles = values['lib-root'] ? filesUnder(values['lib-root']) : {}
      const files = await wasiPackageFiles(bytes, { ...values, libFiles })
      mkdirSync(values.emit)
      for (const [path, data] of Object.entries(files)) {
        const dest = join(values.emit, path)
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, data, { mode: 0o444 })
      }
    }
  }
}

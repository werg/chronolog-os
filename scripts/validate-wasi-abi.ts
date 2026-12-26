#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { computeCasHash, putPackageDag, putTreeDag } from '@chronolog/records'
import { admitWasmProgram, validateWasiAbi, WASI_ABI as abi } from '../packages/wasm-os/src/wasm-admit.ts'

export { validateWasiAbi }

const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')

function filesUnder(dir: string, prefix = ''): Record<string, Buffer> {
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

export interface WasiPackageFilesOptions {
  name?: string
  version?: string
  recipe?: string
  allow?: readonly string[]
  libFiles?: Record<string, Uint8Array>
}
export async function wasiPackageFiles(bytes: Buffer, { name, version, recipe, allow = [], libFiles = {} }: WasiPackageFilesOptions): Promise<Record<string, Buffer>> {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/u.test(name) ||
      typeof version !== 'string' || !version || typeof recipe !== 'string' || !recipe) {
    throw new Error('Expected --name, --version and --recipe (pinned build identity)')
  }
  admitWasmProgram(bytes, { allow })
  const entry = `bin/${name}.wasm`
  const files: Record<string, Buffer> = { [entry]: bytes }
  // Use the canonical CAS chunking and tree encoders, without persisting a second copy.
  const cas = { put: computeCasHash } as unknown as Parameters<typeof putTreeDag>[0] & Parameters<typeof putPackageDag>[0]
  const tool: { bin: Record<string, string>, libRoot?: string } = { bin: { [name]: entry } }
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
  files.SHA256SUMS = Buffer.from(
    Object.entries(files).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, data]) => `${sha256(data)}  ${path}\n`).join(''),
  )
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
    const wasmBytes = actual[`bin/${name}.wasm`]
    if (!wasmBytes) throw new Error(`Missing bin/${name}.wasm`)
    const expected = await wasiPackageFiles(wasmBytes, { name, version, recipe, allow: values.allow, libFiles })
    for (const file of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      if (!actual[file] || !expected[file]?.equals(actual[file])) throw new Error('Package mismatch: ' + file)
    }
  } else {
    const target = positionals[0]
    if (positionals.length !== 1 || !target) throw new Error('Expected one .wasm file')
    const bytes = readFileSync(target)
    if (!values.emit) admitWasmProgram(bytes, { allow: values.allow })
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

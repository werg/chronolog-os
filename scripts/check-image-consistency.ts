#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Consistency checks across the OS image indexes, starter packages, barrel exports, and docs:
// 1. Every entry in PREBUILT_NIX_TOOLS exists as a command in preinstalled.json (with valid binary metadata on disk).
// 2. Every STARTER_PACKAGES artifact (wasm, libZip, continuation job) exists and is valid Wasm.
// 3. Barrel modules (procs.ts, notebook.ts, verify.ts) re-export valid modules, browser-safe
//    barrels import zero `node:*` modules, and package.json subpath exports match README.md.
// 4. The Python modules of this source are those of the image, and it has the build of each program: what changed needs a new image.
// 5. The Nix catalogue has the image's builds: a rebuilt package needs a new catalogue.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { haveImage } from './image.ts'
import { imageToolBuildSources, PREBUILT_NIX_TOOLS, PREINSTALLED_DIR, SHELL_WASM_PATH } from '../packages/wasm-os/src/os.ts'
import { toolBuildKey } from '../packages/wasm-os/src/program-forms.ts'
import { PYTHON_DRIVERS } from '../packages/wasm-os/src/cpython.ts'
import { STARTER_PACKAGES } from '../packages/wasm-os/src/starter-packages.ts'
import { toolJobFiles } from '../packages/wasm-os/src/optional-artifacts.ts'

const ROOT = resolve(import.meta.dirname, '..')
const WASM_OS = join(ROOT, 'packages', 'wasm-os')
const SRC = join(WASM_OS, 'src')

const NEW_IMAGE = 'the workflow "OS image" makes one from the pushed commit, `node scripts/image.ts build` one here, with Nix'
const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** Recursively check whether a module graph under `SRC` imports any `node:*` builtin (static, bare, or dynamic). */
function findNodeImports(entryFile: string, visited = new Set()) {
  const abs = resolve(entryFile)
  if (visited.has(abs) || !existsSync(abs)) return []
  visited.add(abs)
  const text = readFileSync(abs, 'utf8')
  const hits: string[] = []
  const specs = new Set<string>()
  // `import type` is gone in what a browser gets
  for (const match of text.matchAll(/^(?:import|export)\s+(?!type\b)[^'"]*?\bfrom\s+['"]([^'"]+)['"]/gmu)) {
    if (match[1]) specs.add(match[1])
  }
  for (const match of text.matchAll(/^import\s+['"]([^'"]+)['"]/gmu)) {
    if (match[1]) specs.add(match[1])
  }
  for (const match of text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu)) {
    if (match[1]) specs.add(match[1])
  }
  for (const spec of specs) {
    if (spec.startsWith('node:')) hits.push(`${abs}: ${spec}`)
    else if (spec.startsWith('./') || spec.startsWith('../')) {
      hits.push(...findNodeImports(resolve(dirname(abs), spec), visited))
    }
  }
  return hits
}

export function checkPrebuiltNixTools() {
  const indexPath = join(PREINSTALLED_DIR, 'preinstalled.json')
  const index = JSON.parse(readFileSync(indexPath, 'utf8'))
  const commands: Map<string, { attr: string, file: string, sha256?: string, bytes?: number }> = new Map()
  for (const pkg of index.packages ?? []) {
    for (const cmd of pkg.commands ?? []) {
      const file = cmd.aliasOf ?? cmd.name
      commands.set(cmd.name, { attr: pkg.attr, file, sha256: cmd.sha256, bytes: cmd.bytes })
    }
  }
  for (const tool of PREBUILT_NIX_TOOLS) {
    const entry = commands.get(tool)
    assert.ok(entry, `PREBUILT_NIX_TOOLS entry '${tool}' is missing from preinstalled.json`)
    const binPath = join(PREINSTALLED_DIR, 'artifacts', entry.attr, 'bin', entry.file)
    assert.ok(existsSync(binPath), `missing binary of preinstalled tool ${tool} (${binPath})`)
    const bytes = readFileSync(binPath)
    assert.equal(bytes.byteLength, entry.bytes, `preinstalled.json byte length mismatch for ${tool} (${binPath})`)
    assert.equal(sha256Hex(bytes), entry.sha256, `preinstalled.json sha256 mismatch for ${tool} (${binPath})`)
    assert.ok(WebAssembly.validate(bytes), `invalid Wasm binary for preinstalled tool ${tool} (${binPath})`)
  }
  return { prebuiltChecked: PREBUILT_NIX_TOOLS.length, totalPreinstalledCommands: commands.size }
}

export function checkStarterMetadata() {
  assert.ok(existsSync(SHELL_WASM_PATH), `missing shell binary: ${SHELL_WASM_PATH}`)
  assert.ok(WebAssembly.validate(readFileSync(SHELL_WASM_PATH)), `invalid shell Wasm: ${SHELL_WASM_PATH}`)
  const checked = new Set()
  for (const [name, spec] of Object.entries(STARTER_PACKAGES)) {
    assert.equal(spec.name, name, `STARTER_PACKAGES key/name mismatch: ${name} !== ${spec.name}`)
    assert.ok(existsSync(spec.wasmPath), `missing starter binary for '${name}': ${spec.wasmPath}`)
    if (!checked.has(spec.wasmPath)) {
      assert.ok(WebAssembly.validate(readFileSync(spec.wasmPath)), `invalid starter Wasm for '${name}': ${spec.wasmPath}`)
      checked.add(spec.wasmPath)
    }
    if (spec.libZipPath !== undefined) {
      assert.ok(existsSync(spec.libZipPath), `missing libZipPath for '${name}': ${spec.libZipPath}`)
    }
    if (spec.job !== undefined) {
      const files = toolJobFiles(spec.job)
      assert.ok(files !== null && existsSync(files.wasm) && existsSync(files.json), `missing continuation files for starter job '${spec.job}'`)
    }
  }
  return { starters: Object.keys(STARTER_PACKAGES).length, distinctBinaries: checked.size }
}

export async function checkBarrelsAndDocs() {
  const pkg = JSON.parse(readFileSync(join(WASM_OS, 'package.json'), 'utf8'))
  const readme = readFileSync(join(WASM_OS, 'README.md'), 'utf8')

  const documentedExports = new Set(
    [...readme.matchAll(/\|\s*`@chronolog\/wasm-os(\/[^`]*)?`\s*\|/gu)]
      .map(m => (m[1] ? `.${m[1]}` : '.')),
  )
  const declaredExports = new Set(Object.keys(pkg.exports))
  const undocumented = [...declaredExports].filter(k => !documentedExports.has(k)).sort()
  const extraDocs = [...documentedExports].filter(k => !declaredExports.has(k)).sort()
  assert.deepEqual(undocumented, [], `package.json exports missing from packages/wasm-os/README.md: ${undocumented.join(', ')}`)
  assert.deepEqual(extraDocs, [], `packages/wasm-os/README.md documents non-existent exports: ${extraDocs.join(', ')}`)

  const barrels = [
    { file: 'procs.ts', subpath: './procs', browserSafe: true },
    { file: 'notebook.ts', subpath: './notebook', browserSafe: true },
    { file: 'verify.ts', subpath: './verify', browserSafe: true },
  ]
  const nodeOnlyExports = new Set(['.', './packages', './env', './oci', './nix-catalogue-node', './interactive-apps', './package.json', './registry', './run-sandbox', './executor', './builders-desk', './run-on', './every', './task-runner', './groups-desk', './split-circuit', './split-seat', './run-private'])
  for (const [subpath, target] of Object.entries(pkg.exports) as [string, string | { default: string }][]) {
    if (nodeOnlyExports.has(subpath) || typeof target === 'string') continue
    const srcFile = join(SRC, target.default.replace(/^\.\/dist\//u, '').replace(/\.js$/u, '.ts'))
    const nodeImports = findNodeImports(srcFile)
    assert.deepEqual(nodeImports, [], `${subpath} must be browser-safe but imports node:*: ${nodeImports.join('; ')}`)
  }
  for (const { file, subpath, browserSafe } of barrels) {
    const abs = join(SRC, file)
    const text = readFileSync(abs, 'utf8')
    const reexports = [...text.matchAll(/^export\s+\*\s+from\s+'\.\/([^']+)'/gmu)]
      .map(m => m[1])
      .filter((m): m is string => m !== undefined)
    assert.ok(reexports.length > 0, `${file} must re-export sibling modules`)
    for (const target of reexports) {
      assert.ok(existsSync(join(SRC, target)), `${file} re-exports missing module: ./${target}`)
    }
    if (browserSafe) {
      const nodeImports = findNodeImports(abs)
      assert.deepEqual(nodeImports, [], `${file} is documented browser-safe but imports node:*: ${nodeImports.join('; ')}`)
    }
    const line = readme.split('\n').find(l => l.includes(`\`@chronolog/wasm-os${subpath.slice(1)}\``)) ?? ''
    for (const target of reexports) {
      const stem = target.replace(/\.ts$/u, '')
      assert.ok(line.includes(`\`${stem}\``), `README.md row for ${subpath} should list re-exported module \`${stem}\``)
    }
    const mod = await import(pathToFileURL(abs).href)
    assert.ok(Object.keys(mod).length > 0, `${file} exported no symbols`)
  }
  return { exports: declaredExports.size, barrels: barrels.length }
}

/** The image's index has each Python module that this source adds to it as it is here. */
export function checkPythonDrivers(drivers: Readonly<Record<string, Uint8Array>> = PYTHON_DRIVERS) {
  const { files } = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8')).python
  const stale = Object.entries(drivers).filter(([path, bytes]) => files['lib/' + path] !== sha256Hex(bytes)).map(([path]) => path)
  assert.deepEqual(stale, [], `the image has another ${stale.join(', ')}: ${NEW_IMAGE}`)
  return { pythonModules: Object.keys(drivers).length }
}

/** The image has the build that a run asks for of each program: of these bytes, by the Chronolog that is here. */
export function checkToolBuilds(sources = imageToolBuildSources()) {
  const { programs } = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'tool-builds.json'), 'utf8')) as { programs: Record<string, unknown> }
  const stale = sources.filter(({ bytes, maxMemoryBytes }) => !Object.hasOwn(programs, toolBuildKey(bytes, maxMemoryBytes ?? 0))).map(({ name }) => name)
  assert.deepEqual(stale, [], `the image has no build of ${stale.join(', ')} as they are here: ${NEW_IMAGE}`)
  return { toolBuilds: sources.length }
}

type NixPackages = readonly { attr: string, narHash: string }[]
const nixPackages = (path: string) => (JSON.parse(readFileSync(path, 'utf8')) as { packages: NixPackages }).packages

/** The catalogue has the image's build of each package in both; `nix shell` asks for approval of another build. */
export function checkNixCatalogue(catalogue = nixPackages(join(SRC, 'nix-catalogue.json')), image = nixPackages(join(PREINSTALLED_DIR, 'preinstalled.json'))) {
  const listed = new Map(catalogue.map(p => [p.attr, p.narHash]))
  const both = image.filter(p => listed.has(p.attr))
  const stale = both.filter(p => listed.get(p.attr) !== p.narHash).map(p => p.attr)
  assert.deepEqual(stale, [], `the package catalogue has another build than the image of ${stale.join(', ')}: run scripts/build-nix-catalogue.ts`)
  return { cataloguedImagePackages: both.length }
}

export async function checkImageConsistency() {
  const prebuilt = checkPrebuiltNixTools()
  const starters = checkStarterMetadata()
  const barrels = await checkBarrelsAndDocs()
  return { prebuilt, starters, barrels, python: checkPythonDrivers(), programs: checkToolBuilds(), catalogue: checkNixCatalogue() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await haveImage()
  const summary = await checkImageConsistency()
  console.log('Image consistency OK:', JSON.stringify(summary))
}

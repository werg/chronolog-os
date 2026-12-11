// SPDX-License-Identifier: MIT
// Rebuild the locked WASI command suite with normalized compiler source paths.
// node scripts/build-wasm-tools.mjs [--check] [chronolog-shell|jq|wasm-tools|rg|fd|py|tendril-build ...]
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const cwd = resolve(root, 'packages/wasm-os')
const tools = new Map([
  ['chronolog-shell', 'chronolog-shell'],
  ['jq', 'chronolog-jq'],
  ['wasm-tools', 'chronolog-wat'],
  ['rg', 'chronolog-search'],
  ['fd', 'chronolog-search'],
  ['tendril-build', 'chronolog-build'],
  ['py', 'chronolog-py'],
])
const args = process.argv.slice(2)
const check = args.includes('--check')
const names = args.filter(name => name !== '--check')
if (names.length === 0) names.push('chronolog-shell', 'jq', 'wasm-tools', 'rg', 'fd')
for (const name of names) if (!tools.has(name)) throw new Error('Unknown artifact ' + name)
const channel = readFileSync(resolve(root, 'rust-toolchain.toml'), 'utf8').match(/^channel\s*=\s*"([^"]+)"/mu)?.[1]
const version = execFileSync('rustc', ['--version'], { cwd, encoding: 'utf8' }).split(' ')[1]
if (!channel || version !== channel) throw new Error(`Expected rustc ${channel}, got ${version}`)

const target = 'wasm32-wasip1'
const crates = [...new Set(names.map(name => tools.get(name)))]
const flags = ['--locked', '--target', target, ...crates.flatMap(crate => ['-p', crate])]
if (names.includes('py')) {
  const vendor = process.env.CHRONOLOG_CARGO_VENDOR && resolve(process.env.CHRONOLOG_CARGO_VENDOR)
  const patched = vendor && resolve(vendor, 'rustpython-vm-0.5.0/build.rs')
  if (!patched || !existsSync(patched) || !readFileSync(patched, 'utf8').includes('f.write_all(b"sysvars! {}")')) {
    throw new Error('Python requires the patched Cargo vendor tree (see flake.nix and rustpython-reproducible.patch)')
  }
  flags.push('--config', 'source.crates-io.replace-with="vendored-sources"',
    '--config', `source.vendored-sources.directory=${JSON.stringify(vendor)}`)
}
// Resolve this subset first, so a fresh registry cache has a source directory.
execFileSync('cargo', ['tree', ...flags], { cwd, stdio: ['ignore', 'ignore', 'inherit'] })
const registry = resolve(process.env.CARGO_HOME ?? resolve(homedir(), '.cargo'), 'registry/src')
const sourceDirs = process.env.CHRONOLOG_CARGO_VENDOR
  ? [resolve(process.env.CHRONOLOG_CARGO_VENDOR)]
  : readdirSync(registry).sort().map(dir => resolve(registry, dir))
const remaps = [...sourceDirs.map(dir => `--remap-path-prefix=${dir}=/cargo/src`), `--remap-path-prefix=${cwd}=/workspace`]
const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: remaps.join('\x1f'), SOURCE_DATE_EPOCH: '1' }
execFileSync('cargo', ['build', '--release', ...flags], { cwd, env, stdio: 'inherit' })
const { default: binaryen } = await import('binaryen')
const SAFE_FEATURES = binaryen.Features.MVP
  | binaryen.Features.MutableGlobals
  | binaryen.Features.SignExt
  | binaryen.Features.BulkMemory
  | binaryen.Features.BulkMemoryOpt
  | binaryen.Features.NontrappingFPToInt
function shrinkWasm(raw) {
  const mod = binaryen.readBinary(raw)
  try {
    binaryen.setOptimizeLevel(2)
    binaryen.setShrinkLevel(2)
    binaryen.setDebugInfo(false)
    binaryen.setFastMath(false)
    binaryen.setTrapsNeverHappen(false)
    mod.setFeatures(SAFE_FEATURES)
    mod.optimize()
    if (!mod.validate()) throw new Error('Binaryen shrink produced invalid Wasm')
    return Buffer.from(mod.emitBinary())
  } finally {
    mod.dispose()
  }
}
const targetDir = process.env.CARGO_TARGET_DIR ? resolve(cwd, process.env.CARGO_TARGET_DIR) : resolve(cwd, 'target')
for (const name of names) {
  const file = name + '.wasm'
  const path = resolve(targetDir, target, 'release', file)
  const artifacts = resolve(cwd, name === 'chronolog-shell' ? 'artifacts' : '../wasm-os-tools/artifacts')
  if (!check) mkdirSync(artifacts, { recursive: true })
  const dest = resolve(artifacts, file)
  const raw = readFileSync(path)
  const bytes = name === 'py' ? raw : shrinkWasm(raw)
  if (!WebAssembly.validate(bytes)) throw new Error('Invalid module ' + file)
  if (check) {
    if (!existsSync(dest) || !bytes.equals(readFileSync(dest))) throw new Error('Artifact mismatch ' + file)
  } else {
    writeFileSync(dest, bytes)
    chmodSync(dest, 0o755)
  }
  console.log(createHash('sha256').update(bytes).digest('hex') + '  ' + file)
}

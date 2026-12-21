// SPDX-License-Identifier: MIT
// Build opt-in WASI binaries separately from the npm distribution.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { buildTypstLibrary } from '../packages/specialty/font-pack.mjs'

const root = resolve(import.meta.dirname, '..')
const cwd = resolve(root, 'packages/specialty')
const target = 'wasm32-wasip1'
const dir = resolve(cwd, 'artifacts')
const supported = ['resvg', 'ruff', 'biome', 'typst']
const args = process.argv.slice(2)
const check = args.includes('--check')
const names = args.filter(n => n !== '--check')
if (names.length === 0) names.push(...supported)
for (const name of names) if (!supported.includes(name)) throw new Error('Unknown tool ' + name)
const channel = readFileSync(resolve(root, 'rust-toolchain.toml'), 'utf8').match(/^channel\s*=\s*"([^"]+)"/mu)?.[1]
const compiler = execFileSync('rustc', ['--version'], { cwd, encoding: 'utf8' }).split(' ')[1]
if (compiler !== channel) throw new Error(`Expected rustc ${channel}, got ${compiler}`)

const flags = ['--locked', '--target', target]
execFileSync('cargo', ['tree', ...flags, ...names.flatMap(n => ['-p', 'chronolog-' + n])], { cwd, stdio: ['ignore', 'ignore', 'inherit'] })
const registry = resolve(process.env.CARGO_HOME ?? resolve(homedir(), '.cargo'), 'registry/src')
const sources = process.env.CHRONOLOG_CARGO_VENDOR
  ? [resolve(process.env.CHRONOLOG_CARGO_VENDOR)]
  : readdirSync(registry).sort().map(name => resolve(registry, name))
const rustflags = [...sources.map(path => `--remap-path-prefix=${path}=/cargo/src`), `--remap-path-prefix=${cwd}=/workspace`]
/** @type {NodeJS.ProcessEnv} */
const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: rustflags.join('\x1f'), SOURCE_DATE_EPOCH: '1' }
const targetDir = resolve(cwd, env.CARGO_TARGET_DIR ?? 'target')
if (!check) mkdirSync(dir, { recursive: true })
for (const name of names) {
  // Cargo unifies transitive features across packages built in the same
  // invocation. Keep hashes independent of which other tools were selected.
  execFileSync('cargo', ['build', '--release', ...flags, '-p', 'chronolog-' + name], { cwd, env, stdio: 'inherit' })
  const file = name + '.wasm'
  const bytes = readFileSync(resolve(targetDir, target, 'release', file))
  const mod = new WebAssembly.Module(bytes)
  if (WebAssembly.Module.imports(mod).some(i => i.module !== 'wasi_snapshot_preview1')) {
    throw new Error('Unexpected host import in ' + file)
  }
  if (!WebAssembly.Module.exports(mod).some(e => e.name === '_start' && e.kind === 'function')) {
    throw new Error('Missing WASI entry point in ' + file)
  }
  if (check) {
    if (!readFileSync(resolve(dir, file)).equals(bytes)) throw new Error('Artifact mismatch ' + file)
  } else {
    writeFileSync(resolve(dir, file), bytes)
  }
  console.log(createHash('sha256').update(bytes).digest('hex') + '  ' + file)
}
if (names.includes('typst')) buildTypstLibrary({ check })

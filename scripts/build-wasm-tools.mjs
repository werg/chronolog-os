// SPDX-License-Identifier: MIT
// Rebuild the locked WASI command suite with normalized compiler source paths.
// node scripts/build-wasm-tools.mjs [--check] [chronolog-shell|jq|wasm-tools|rg|fd|tendril-build|chronolog-tools|pkg-build ...]
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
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
  ['chronolog-tools', 'chronolog-tools'],
  ['pkg-build', 'chronolog-pkg-build'],
  ['rustc', 'chronolog-rustc'],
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
const crates = [...new Set(names.map(name => /** @type {string} */ (tools.get(name))))]
const flags = ['--locked', '--target', target, ...crates.flatMap(crate => ['-p', crate])]
// Resolve this subset first, so a fresh registry cache has a source directory.
execFileSync('cargo', ['tree', ...flags], { cwd, stdio: ['ignore', 'ignore', 'inherit'] })
const registry = resolve(process.env.CARGO_HOME ?? resolve(homedir(), '.cargo'), 'registry/src')
const sourceDirs = process.env.CHRONOLOG_CARGO_VENDOR
  ? [resolve(process.env.CHRONOLOG_CARGO_VENDOR)]
  : readdirSync(registry).sort().map(dir => resolve(registry, dir))
const remaps = [...sourceDirs.map(dir => `--remap-path-prefix=${dir}=/cargo/src`), `--remap-path-prefix=${cwd}=/workspace`]
// SIMD of fixed width: the searches of `memchr`, which grep, rg and the regular expressions are built on, use it
const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: [...remaps, '-Ctarget-feature=+simd128'].join('\x1f'), SOURCE_DATE_EPOCH: '1' }
// Cargo gives a dependency the features of every crate built with it, so each crate is built by
// itself: a tool's bytes are the same whatever else is asked for.
for (const crate of crates) execFileSync('cargo', ['build', '--release', '--locked', '--target', target, '-p', crate], { cwd, env, stdio: 'inherit' })
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// The pinned Binaryen JS entry embeds its Wasm. Hash it and the entire recipe
// once without initializing the optimizer. Cargo still resolves and builds
// every requested crate, so the raw bytes capture all compiler inputs.
function recipeId() {
  const entry = new URL(import.meta.resolve('binaryen'))
  return sha256([process.version, process.platform, process.arch, sha256(readFileSync(import.meta.filename)),
    sha256(readFileSync(entry)), sha256(readFileSync(new URL('package.json', entry)))].join('\n'))
}

async function shrinkWasm(raw) {
  // binaryen's typings lack BulkMemoryOpt and setTrapsNeverHappen, which its runtime has
  const { default: binaryen } = /** @type {{ default: any }} */ (await import('binaryen'))
  const SAFE_FEATURES = binaryen.Features.MVP
    | binaryen.Features.MutableGlobals
    | binaryen.Features.SignExt
    | binaryen.Features.BulkMemory
    | binaryen.Features.BulkMemoryOpt
    | binaryen.Features.NontrappingFPToInt
    | binaryen.Features.SIMD128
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
const recipe = check ? null : recipeId()
for (const name of names) {
  const file = name + '.wasm'
  const path = resolve(targetDir, target, 'release', file)
  const artifacts = resolve(cwd, name === 'chronolog-shell' ? 'artifacts' : '../wasm-os-tools/artifacts')
  if (!check) mkdirSync(artifacts, { recursive: true })
  const dest = resolve(artifacts, file)
  const raw = readFileSync(path)
  // The installed artifact is the cached value. A missing, truncated or
  // stale record cannot match unless all inputs and the output match.
  const stamp = path + '.binaryen.sha256'
  const key = check ? '' : [recipe, file, sha256(raw)].join(' ')
  const installed = !check && existsSync(stamp) && existsSync(dest) ? readFileSync(dest) : null
  const installedDigest = installed ? sha256(installed) : ''
  const reuse = installed && readFileSync(stamp, 'utf8') === sha256(key + installedDigest)
  const bytes = reuse ? installed : await shrinkWasm(raw)
  if (!WebAssembly.validate(bytes)) throw new Error('Invalid module ' + file)
  const digest = reuse ? installedDigest : sha256(bytes)
  if (check) {
    if (!existsSync(dest) || !bytes.equals(readFileSync(dest))) throw new Error('Artifact mismatch ' + file)
  } else {
    if (!reuse) {
      writeFileSync(dest, bytes)
      writeFileSync(stamp, sha256(key + digest))
    }
    if (!reuse || (statSync(dest).mode & 0o777) !== 0o755) chmodSync(dest, 0o755)
  }
  console.log(digest + '  ' + file)
}

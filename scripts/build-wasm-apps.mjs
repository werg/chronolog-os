#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const apps = join(root, 'packages/wasm-apps')
const toolchainPath = join(apps, 'toolchain.json')
const manifestPath = join(apps, 'manifest.json')
const sourcePath = 'src/chronolog-filter.c'
const modulePath = 'artifacts/chronolog-filter.wasm'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const toolchain = JSON.parse(readFileSync(toolchainPath, 'utf8'))
const recipeHash = hash(readFileSync(fileURLToPath(import.meta.url)))
const permittedImports = new Set([
  'args_get', 'args_sizes_get', 'fd_close', 'fd_fdstat_get', 'fd_read', 'fd_seek', 'fd_write', 'proc_exit',
])

function inspect(bytes) {
  assert.ok(WebAssembly.validate(bytes), 'Compiled artifact is not a valid Wasm module')
  const module = new WebAssembly.Module(bytes)
  const imports = WebAssembly.Module.imports(module).map(({ module, name, kind }) => {
    assert.equal(module, 'wasi_snapshot_preview1', `Unexpected import module: ${module}`)
    assert.equal(kind, 'function', `Unexpected import kind: ${kind}`)
    assert.ok(permittedImports.has(name), `Unexpected capability: ${name}`)
    return `${module}.${name}`
  }).sort()
  const exports = WebAssembly.Module.exports(module)
  assert.ok(exports.some(entry => entry.name === '_start' && entry.kind === 'function'), 'Missing command entry point')
  assert.ok(exports.some(entry => entry.name === 'memory' && entry.kind === 'memory'), 'Missing linear memory')
  return imports
}

function makeManifest(bytes) {
  return {
    format: 'chronolog-wasm-app/v1',
    name: 'chronolog-filter',
    version: '1.0.0',
    profile: 'wasi-proc-v3',
    abi: 'wasi_snapshot_preview1',
    module: { path: modulePath, sha256: hash(bytes), size: bytes.byteLength },
    source: { path: sourcePath, sha256: hash(readFileSync(join(apps, sourcePath))) },
    build: {
      toolchain: toolchain.name,
      version: toolchain.version,
      host: toolchain.host,
      archiveSha256: toolchain.archive.sha256,
      toolchainSha256: hash(readFileSync(toolchainPath)),
      recipeSha256: recipeHash,
      flags: toolchain.flags,
    },
    imports: inspect(bytes),
  }
}

function check() {
  const bytes = readFileSync(join(apps, modulePath))
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  assert.deepEqual(manifest, makeManifest(bytes), 'Artifact, source, recipe or toolchain differs from the pinned manifest; rebuild explicitly')
  console.log(`Verified ${manifest.name}: ${bytes.byteLength} bytes, sha256:${manifest.module.sha256}`)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${basename(command)} failed (${result.status ?? result.signal})`)
}

async function fetchSdk(destination) {
  if (process.platform !== 'linux' || process.arch !== 'x64')
    throw new Error('The pinned reproducible toolchain currently targets Linux x86_64; use a Linux build host')
  const archive = join(destination, basename(new URL(toolchain.archive.url).pathname))
  mkdirSync(destination, { recursive: true })
  let bytes
  if (existsSync(archive)) bytes = readFileSync(archive)
  else {
    const response = await fetch(toolchain.archive.url, { signal: AbortSignal.timeout(120_000) })
    if (!response.ok) throw new Error(`WASI SDK download failed: HTTP ${response.status}`)
    bytes = new Uint8Array(await response.arrayBuffer())
  }
  assert.equal(bytes.byteLength, toolchain.archive.size, 'WASI SDK archive size mismatch')
  assert.equal(hash(bytes), toolchain.archive.sha256, 'WASI SDK archive hash mismatch')
  // Save only verified bytes, and never trust a previously extracted toolchain.
  writeFileSync(archive, bytes)
  const sdk = join(destination, toolchain.archive.directory)
  rmSync(sdk, { recursive: true, force: true })
  run('tar', ['-xzf', archive, '-C', destination])
  return sdk
}

function compile(sdk, /** @type {{ verifyOnly?: any }} */ { verifyOnly }) {
  const clang = join(sdk, toolchain.compiler)
  if (!existsSync(clang)) throw new Error(`WASI SDK compiler missing: ${clang}`)
  const version = spawnSync(clang, ['--version'], { encoding: 'utf8' })
  if (version.error) throw version.error
  assert.equal(version.status, 0, 'Unable to identify WASI SDK compiler')
  assert.ok(version.stdout.startsWith(`clang version ${toolchain.compilerVersion} `), 'Use the pinned WASI SDK compiler')
  assert.equal(hash(readFileSync(clang)), toolchain.compilerSha256, 'Compiler differs from the pinned SDK')
  assert.equal(hash(readFileSync(join(sdk, toolchain.linker))), toolchain.linkerSha256, 'Linker differs from the pinned SDK')
  mkdirSync(join(apps, 'artifacts'), { recursive: true })
  const temporaryDirectory = mkdtempSync(join(apps, 'artifacts', '.build-'))
  const temporary = join(temporaryDirectory, 'chronolog-filter.wasm')
  try {
    run(clang, [
      ...toolchain.flags,
      `--sysroot=${join(sdk, 'share/wasi-sysroot')}`,
      '-ffile-prefix-map=.=.',
      '-fdebug-prefix-map=.=.',
      sourcePath,
      '-o', temporary,
    ], { cwd: apps, env: { ...process.env, SOURCE_DATE_EPOCH: '0', LC_ALL: 'C', TZ: 'UTC', TMPDIR: temporaryDirectory } })
    const bytes = readFileSync(temporary)
    const manifest = makeManifest(bytes)
    if (verifyOnly) {
      assert.deepEqual(bytes, readFileSync(join(apps, modulePath)), 'Recompiled module differs from the committed artifact')
      assert.deepEqual(manifest, JSON.parse(readFileSync(manifestPath, 'utf8')), 'Recompiled provenance differs from the committed manifest')
      console.log(`Reproduced ${manifest.name} byte for byte (${bytes.byteLength} bytes)`)
    } else {
      writeFileSync(join(apps, modulePath), bytes)
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
      console.log(`Built ${manifest.name}: ${bytes.byteLength} bytes, sha256:${manifest.module.sha256}`)
    }
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true })
  }
}

const argv = process.argv.slice(2)
let command = 'build'
let sdk = process.env.WASI_SDK_PATH
let fetchDirectory
for (let index = 0; index < argv.length; ++index) {
  const argument = argv[index]
  if (argument === '--check') command = 'check'
  else if (argument === '--verify-build') command = 'verify-build'
  else if (argument === '--sdk') {
    if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('--sdk requires a directory')
    sdk = resolve(argv[++index])
  } else if (argument === '--fetch-sdk') {
    if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error('--fetch-sdk requires a cache directory')
    fetchDirectory = resolve(argv[++index])
  } else if (argument === '--help') {
    console.log('Usage: node scripts/build-wasm-apps.mjs [--check | --verify-build] [--sdk DIR | --fetch-sdk CACHE]\nDefault: compile and update the artifact and manifest. --check is offline; --verify-build compares a fresh build.\nWASI_SDK_PATH may supply an existing SDK. --fetch-sdk downloads and verifies the pinned Linux x86_64 archive.')
    process.exit(0)
  } else throw new Error(`Unknown argument: ${argument}`)
}
if (command === 'check') {
  if (fetchDirectory || sdk && argv.includes('--sdk')) throw new Error('--check does not use a toolchain')
  check()
} else {
  if (fetchDirectory) sdk = await fetchSdk(fetchDirectory)
  if (!sdk) throw new Error('Set WASI_SDK_PATH, pass --sdk DIR, or use --fetch-sdk CACHE')
  compile(resolve(sdk), { verifyOnly: command === 'verify-build' })
}

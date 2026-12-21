#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const lock = JSON.parse(readFileSync(join(here, 'source-lock.json'), 'utf8'))
const toolchain = JSON.parse(readFileSync(join(root, 'packages/wasm-apps/toolchain.json'), 'utf8'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const importNames = bytes => WebAssembly.Module.imports(new WebAssembly.Module(bytes))
  .map(({ module, name, kind }) => `${module}.${name}:${kind}`)
let work, sdk
let builtKernel = false
for (let index = 2; index < process.argv.length; ++index) {
  const flag = process.argv[index]
  if (flag === '--help') {
    console.log('Usage: node experiments/linux-wasm/probe.mjs --work DIR --sdk DIR [--built-kernel]\nBuilds native C probes and boots them under the pinned upstream host. By default downloads a content-pinned published kernel when absent. --built-kernel uses the verified output of kernel-build.mjs in DIR. Requires Node 24+, git, GNU make, and pinned SDK25. Generated artifacts stay in DIR, outside this repository.')
    process.exit(0)
  }
  if (flag === '--built-kernel') {
    builtKernel = true
    continue
  }
  if (!['--work', '--sdk'].includes(flag) || !process.argv[index + 1] || process.argv[index + 1].startsWith('--'))
    throw new Error(`Unknown or incomplete option: ${flag}`)
  if (flag === '--work') work = resolve(process.argv[++index])
  else sdk = resolve(process.argv[++index])
}
if (!work || !sdk) throw new Error('Provide --work DIR and --sdk DIR; see --help')
const withinRoot = relative(root, work)
assert.ok(withinRoot === '..' || withinRoot.startsWith(`..${sep}`), 'Keep third-party source and generated artifacts outside this repository')
mkdirSync(work, { recursive: true })

function run(command, args, options = {}) {
  const { logPath, ...spawnOptions } = options
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...spawnOptions })
  if (logPath) writeFileSync(logPath, `${result.stdout ?? ''}${result.stderr ?? ''}`)
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(`${command} failed (${result.status ?? result.signal}):\n${`${result.stdout ?? ''}${result.stderr ?? ''}`.slice(-12000)}`)
  return result.stdout.trim()
}

function checkout(source, name) {
  const directory = join(work, name)
  if (!existsSync(directory)) {
    mkdirSync(directory)
    run('git', ['init', directory])
    run('git', ['-C', directory, 'remote', 'add', 'origin', source.url])
    run('git', ['-C', directory, 'fetch', '--depth', '1', 'origin', source.commit])
    run('git', ['-C', directory, 'checkout', '--detach', 'FETCH_HEAD'])
  }
  assert.equal(run('git', ['-C', directory, 'rev-parse', 'HEAD']), source.commit, `${name}: source pin mismatch`)
  assertCleanSource(directory, name)
  return directory
}

function assertCleanSource(directory, name) {
  assert.equal(run('git', ['-C', directory, 'diff', '--name-only', 'HEAD']), '', `${name}: modified tracked source`)
  // No exclude flags: ignored build objects and additional source are rejected.
  assert.equal(run('git', ['-C', directory, 'ls-files', '--others']), '',
    `${name}: untracked or ignored source-tree files; choose a fresh --work directory`)
}

function transpile(source, destination) {
  mkdirSync(destination, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const input = join(source, entry.name)
    if (entry.isDirectory()) transpile(input, join(destination, entry.name))
    else if (entry.name.endsWith('.ts')) {
      const code = stripTypeScriptTypes(readFileSync(input, 'utf8'), { mode: 'transform', sourceMap: false })
        .replace(/((?:from\s*|import\s*\(\s*)["'][^"']+)\.ts(["'])/g, '$1.js$2')
      writeFileSync(join(destination, entry.name.replace(/\.ts$/, '.js')), code)
    }
  }
}

function cpio(entries) {
  const parts = []
  let inode = 1
  const pad = length => Buffer.alloc((4 - length % 4) % 4)
  for (const entry of [...entries, { name: 'TRAILER!!!', mode: 0 }]) {
    const data = entry.data ?? Buffer.alloc(0)
    const name = Buffer.from(`${entry.name}\0`)
    const fields = [inode++, entry.mode, 0, 0, 1, 0, data.length, 0, 0,
      entry.deviceMajor ?? 0, entry.deviceMinor ?? 0, name.length, 0]
    const header = Buffer.from('070701' + fields.map(value => value.toString(16).padStart(8, '0')).join(''))
    parts.push(header, name, pad(header.length + name.length), data, pad(data.length))
  }
  return Buffer.concat(parts)
}

const compiler = join(sdk, toolchain.compiler)
assert.equal(sha256(readFileSync(join(root, 'packages/wasm-apps/toolchain.json'))), lock.probeCompiler.descriptorSha256,
  'Toolchain descriptor differs from the spike pin')
assert.equal(sha256(readFileSync(compiler)), toolchain.compilerSha256, 'Compiler differs from pinned SDK25')
assert.equal(sha256(readFileSync(join(sdk, toolchain.linker))), toolchain.linkerSha256, 'Linker differs from pinned SDK25')
const distro = checkout(lock.sources.tomblDistro, 'tombl-distro')
const musl = checkout(lock.sources.tomblMusl, 'tombl-musl')
assert.ok(!existsSync(join(musl, 'config.mak')), 'Use an unconfigured musl checkout for this recipe')
const builtins = join(sdk, lock.probeCompiler.builtins.path)
assert.equal(sha256(readFileSync(builtins)), lock.probeCompiler.builtins.sha256, 'Compiler builtins differ from pinned SDK25')
let kernelEvidence = { origin: 'upstream-published-artifact', ...lock.bootArtifact }
if (builtKernel) {
  const recordBytes = readFileSync(join(work, 'kernel-result.json'))
  const record = JSON.parse(recordBytes.toString('utf8'))
  assert.equal(record.format, 'chronolog-linux-wasm-kernel-build/v1', 'Unexpected kernel build record')
  assert.deepEqual(record.source, lock.sources.tomblKernel, 'Built kernel source pin mismatch')
  assert.equal(record.sourceLockSha256, sha256(readFileSync(join(here, 'source-lock.json'))), 'Rebuild kernel after source-lock changes')
  assert.equal(record.recipeSha256, sha256(readFileSync(join(here, 'kernel-build.mjs'))), 'Rebuild kernel after recipe changes')
  assert.equal(record.compilerSha256, toolchain.compilerSha256, 'Built kernel compiler mismatch')
  assert.equal(record.linkerSha256, toolchain.linkerSha256, 'Built kernel linker mismatch')
  assert.equal(record.buildIsolation?.freshOutputDirectory, true, 'Built kernel must use a fresh output directory')
  kernelEvidence = {
    origin: 'local-source-build',
    sha256: record.artifact.sha256,
    size: record.artifact.size,
    source: record.source,
    buildRecordSha256: sha256(recordBytes),
    configurationSha256: record.configuration.sha256,
    customSections: record.customSections,
  }
}
const kernelFile = join(work, builtKernel ? 'kernel-build/vmlinux.wasm' : 'tombl-vmlinux.wasm')
if (!existsSync(kernelFile)) {
  if (builtKernel) throw new Error('Run kernel-build.mjs before --built-kernel')
  const response = await fetch(lock.bootArtifact.url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`Kernel fetch failed: HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(bytes.byteLength, lock.bootArtifact.size, 'Kernel artifact size mismatch')
  assert.equal(sha256(bytes), lock.bootArtifact.sha256, 'Kernel artifact hash mismatch')
  writeFileSync(kernelFile, bytes)
}
const kernelBytes = readFileSync(kernelFile)
assert.equal(kernelBytes.byteLength, kernelEvidence.size, 'Kernel artifact size mismatch')
assert.equal(sha256(kernelBytes), kernelEvidence.sha256, 'Kernel artifact hash mismatch')

const runtime = join(work, 'runtime')
const kernelPackage = join(runtime, 'kernel')
const bytesPackage = join(runtime, 'node_modules/@lowland/bytes')
transpile(join(distro, 'packages/kernel/src'), join(kernelPackage, 'dist'))
transpile(join(distro, 'packages/bytes/src'), join(bytesPackage, 'dist'))
writeFileSync(join(kernelPackage, 'package.json'), '{"type":"module"}\n')
copyFileSync(join(distro, 'packages/bytes/package.json'), join(bytesPackage, 'package.json'))
copyFileSync(join(distro, 'packages/bytes/LICENSE'), join(bytesPackage, 'LICENSE'))
copyFileSync(kernelFile, join(kernelPackage, 'vmlinux.wasm'))

const flags = [
  '--target=wasm32-unknown-unknown', '-std=c11', '-O2', '-g0', '-fno-ident',
  '-ffreestanding', '-nostdlib', '-Wall', '-Wextra', '-Werror', '-matomics', '-mbulk-memory',
  '-Wl,--no-entry', '-Wl,--import-memory', '-Wl,--shared-memory',
  '-Wl,--max-memory=16777216', '-Wl,--export-table', '-Wl,--table-base=3',
  '-Wl,-z,stack-size=65536', '-Wl,--strip-all',
]
const programPath = join(work, 'probe.wasm')
run(compiler, [...flags, 'probe.c', '-o', programPath], {
  cwd: here, env: { ...process.env, SOURCE_DATE_EPOCH: '0', LC_ALL: 'C', TZ: 'UTC', TMPDIR: work },
})
const program = readFileSync(programPath)
const imports = WebAssembly.Module.imports(new WebAssembly.Module(program))
assert.deepEqual(imports, [
  { module: 'env', name: 'memory', kind: 'memory' },
  { module: 'linux', name: 'syscall', kind: 'function' },
])
const { user_module_imports_supported } = await import(pathToFileURL(join(kernelPackage, 'dist/wasm.js')).href)
assert.ok(user_module_imports_supported(new WebAssembly.Module(program), program, 'i32'))
const wasiFilter = readFileSync(join(root, 'packages/wasm-apps/artifacts/chronolog-filter.wasm'))
assert.equal(user_module_imports_supported(new WebAssembly.Module(wasiFilter), wasiFilter, 'i32'), false,
  'A WASI module must not be accepted as a native Linux executable')
writeFileSync(join(work, 'initramfs.cpio'), cpio([
  { name: 'dev', mode: 0o040755 },
  { name: 'dev/console', mode: 0o020600, deviceMajor: 5, deviceMinor: 1 },
  { name: 'init', mode: 0o100755, data: program },
]))
function boot(profile) {
  const logName = builtKernel ? `kernel-built-${profile}-boot.log` : profile === 'raw' ? 'boot.log' : 'musl-boot.log'
  const output = run(process.execPath, [join(here, 'boot-probe.mjs'), work, profile], {
    timeout: 30_000, logPath: join(work, logName),
  })
  const resultLine = output.split('\n').find(line => line.startsWith('CHRONOLOG_SPIKE_RESULT '))
  assert.ok(resultLine, 'Probe did not report a result')
  return JSON.parse(resultLine.slice('CHRONOLOG_SPIKE_RESULT '.length))
}
const rawChecks = boot('raw')

const buildEnvironment = { ...process.env, SOURCE_DATE_EPOCH: '0', LC_ALL: 'C', TZ: 'UTC', TMPDIR: work }
const muslBuild = mkdtempSync(join(work, 'musl-build-'))
const muslMakeArgs = [
  '-f', join(musl, 'Makefile'), `srcdir=${musl}`,
  'ARCH=wasm32', `CC=${compiler}`, `AR=${join(sdk, 'bin/llvm-ar')}`, `RANLIB=${join(sdk, 'bin/llvm-ranlib')}`,
  'CFLAGS=--target=wasm32 -matomics -mbulk-memory -g0 -fno-ident',
]
run('make', ['-j8', ...muslMakeArgs, 'lib/libc.a', 'lib/crt1.o'], {
  cwd: muslBuild, env: buildEnvironment, logPath: join(work, 'musl-sdk25-build.log'),
})
const sysroot = join(muslBuild, 'sysroot')
run('make', [...muslMakeArgs, `prefix=${sysroot}`, 'install-headers'], {
  cwd: muslBuild, env: buildEnvironment, logPath: join(work, 'musl-headers.log'),
})
const muslFlags = [
  ...flags.filter(flag => flag !== '-ffreestanding'),
  '-D__linux__', '-D__unix__', '-mllvm', '-wasm-enable-sjlj',
  '-isystem', join(sysroot, 'include'), '-Wl,--export=_start',
]
function compileMusl(source, name) {
  const output = join(work, name)
  run(compiler, [...muslFlags, join(muslBuild, 'lib/crt1.o'), source, join(muslBuild, 'lib/libc.a'), builtins, '-o', output],
    { env: buildEnvironment })
  const bytes = readFileSync(output)
  assert.ok(user_module_imports_supported(new WebAssembly.Module(bytes), bytes, 'i32'), `${name}: unexpected ABI`)
  return bytes
}
const muslProgram = compileMusl(join(here, 'musl-probe.c'), 'musl-probe.wasm')
const muslFilter = compileMusl(join(root, 'packages/wasm-apps/src/chronolog-filter.c'), 'musl-filter.wasm')
writeFileSync(join(work, 'musl-initramfs.cpio'), cpio([
  { name: 'dev', mode: 0o040755 },
  { name: 'dev/console', mode: 0o020600, deviceMajor: 5, deviceMinor: 1 },
  { name: 'init', mode: 0o100755, data: muslProgram },
  { name: 'filter', mode: 0o100755, data: muslFilter },
]))
const muslChecks = boot('musl')
assertCleanSource(distro, 'tombl-distro')
assertCleanSource(musl, 'tombl-musl')
const result = {
  format: 'chronolog-linux-wasm-spike-result/v1',
  node: process.version,
  sourceLockSha256: sha256(readFileSync(join(here, 'source-lock.json'))),
  recipeSha256: sha256(readFileSync(fileURLToPath(import.meta.url))),
  bootRecipeSha256: sha256(readFileSync(join(here, 'boot-probe.mjs'))),
  compilerSha256: toolchain.compilerSha256,
  flags,
  program: { sha256: sha256(program), size: program.byteLength, sourceSha256: sha256(readFileSync(join(here, 'probe.c'))), imports },
  kernel: kernelEvidence,
  runtimeSource: lock.sources.tomblDistro,
  sourceCleanliness: { tracked: true, untracked: true, ignored: true, checkedBeforeAndAfterBuild: true },
  checks: { ...rawChecks, wasiAbiRejected: true },
  rejectedWasiProgram: { sha256: sha256(wasiFilter), size: wasiFilter.byteLength, imports: importNames(wasiFilter) },
  musl: {
    source: lock.sources.tomblMusl,
    staticLibrary: { sha256: sha256(readFileSync(join(muslBuild, 'lib/libc.a'))), size: readFileSync(join(muslBuild, 'lib/libc.a')).byteLength },
    build: {
      freshOutputDirectory: true,
      targets: ['lib/libc.a', 'lib/crt1.o'],
      cflags: '--target=wasm32 -matomics -mbulk-memory -g0 -fno-ident',
      applicationFlags: muslFlags.map(flag => flag.replace(sysroot, '$MUSL_SYSROOT')),
    },
    program: { sha256: sha256(muslProgram), size: muslProgram.byteLength, sourceSha256: sha256(readFileSync(join(here, 'musl-probe.c'))), imports: importNames(muslProgram) },
    filter: { sha256: sha256(muslFilter), size: muslFilter.byteLength, sourceSha256: sha256(readFileSync(join(root, 'packages/wasm-apps/src/chronolog-filter.c'))), imports: importNames(muslFilter) },
    checks: muslChecks,
  },
}
writeFileSync(join(work, builtKernel ? 'result-built.json' : 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
console.log(JSON.stringify(result, null, 2))

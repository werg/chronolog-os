#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Build native signal reentry against the separately audited entry-exec kernel.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, '../..')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--work', '--kernel-work', '--runtime-source', '--sdk'].includes(flag) && value && !value.startsWith('--'),
    'Usage: node kernel-exec-reentry-fixture.mjs --work PATH --kernel-work PATH --runtime-source PATH --sdk PATH')
  assert.equal(options[flag], undefined)
  options[flag] = resolve(value)
}
assert.ok(Object.keys(options).length === 4)
const work = options['--work'], kernelWork = options['--kernel-work'], runtimeSource = options['--runtime-source'], sdk = options['--sdk']
const location = relative(root, work)
assert.ok(location === '..' || location.startsWith(`..${sep}`), 'Generated fixtures belong outside the repository')
assert.notEqual(work, kernelWork)
mkdirSync(work, { recursive: true })

const sourceLockBytes = readFileSync(join(here, 'entry-exec-source-lock.json'))
const sourceLock = JSON.parse(sourceLockBytes.toString('utf8'))
const baseLock = JSON.parse(readFileSync(join(here, 'source-lock.json'), 'utf8'))
const kernelBuildBytes = readFileSync(join(kernelWork, 'entry-exec-kernel-result.json'))
const kernelBuild = JSON.parse(kernelBuildBytes.toString('utf8'))
assert.equal(kernelBuild.format, 'chronolog-linux-wasm-entry-exec-kernel-build/v1')
assert.equal(kernelBuild.sourceProvenance.sourceLockSha256, hash(sourceLockBytes))
assert.equal(kernelBuild.sourceProvenance.recipeSha256, hash(readFileSync(join(here, 'kernel-entry-exec-build.mjs'))))
assert.equal(kernelBuild.sourceProvenance.patchSha256, hash(readFileSync(join(here, sourceLock.patch.file))))
assert.deepEqual(kernelBuild.abi, sourceLock.abi)
assert.equal(kernelBuild.configuration.contextTrackingUser, true)
assert.equal(kernelBuild.configuration.forcedUserContextTrackingCompiled, true)
assert.equal(kernelBuild.configuration.irqAndRcuChecksCompiled, true)
const kernelBytes = readFileSync(join(kernelWork, 'entry-exec-kernel-build/vmlinux.wasm'))
assert.equal(hash(kernelBytes), '349d54f749fd4aea43eb0fd34ed0788eeee848f6797432a8e232661b6475d246')
assert.equal(hash(kernelBytes), kernelBuild.artifact.sha256)
assert.equal(kernelBytes.length, kernelBuild.artifact.size)

const descriptor = readFileSync(join(root, 'packages/wasm-apps/toolchain.json'))
const toolchain = JSON.parse(descriptor.toString('utf8'))
assert.equal(hash(descriptor), kernelBuild.toolchain.descriptorSha256)
for (const name of ['compiler', 'linker']) assert.equal(hash(readFileSync(join(sdk, toolchain[name]))), toolchain[`${name}Sha256`])
const flags = ['--target=wasm32-unknown-unknown', '-std=c11', '-O2', '-g0', '-fno-ident',
  '-ffreestanding', '-nostdlib', '-Wall', '-Wextra', '-Werror', '-matomics', '-mbulk-memory',
  '-Wl,--no-entry', '-Wl,--import-memory', '-Wl,--shared-memory', '-Wl,--max-memory=16777216',
  '-Wl,--export-table', '-Wl,--table-base=3', '-Wl,-z,stack-size=65536', '-Wl,--strip-all']
const env = { PATH: process.env.PATH, ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
  SOURCE_DATE_EPOCH: '0', LC_ALL: 'C', TZ: 'UTC', TMPDIR: work }
const compiled = spawnSync(join(sdk, toolchain.compiler), [...flags, 'exec-reentry-probe.c', '-o', join(work, 'probe.wasm')],
  { cwd: here, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024 })
if (compiled.error) throw compiled.error
assert.equal(compiled.status, 0, compiled.stderr)
const userBytes = readFileSync(join(work, 'probe.wasm'))
assert.equal(hash(userBytes), 'b0b88309463b40b44c82d4b8eecdf419bcb38798707aaaad1c7296b3d6342d4b',
  'Changed native signal program requires a new fixture audit')
const userModule = new WebAssembly.Module(userBytes)
assert.deepEqual(WebAssembly.Module.imports(userModule), [
  { module: 'env', name: 'memory', kind: 'memory' }, { module: 'linux', name: 'syscall', kind: 'function' },
])
const userMemory = new WebAssembly.Memory({ initial: 2, maximum: 256, shared: true })
const stateAddress = /** @type {any} */ (new WebAssembly.Instance(userModule, { env: { memory: userMemory },
  linux: { syscall: () => { throw new Error('Probe initializer must not invoke a syscall') } },
})).exports.probe_state_address()
assert.equal(stateAddress, 1104)
assert.equal(new DataView(userMemory.buffer).getUint32(1140, true), 2)

const replacementCompiled = spawnSync(join(sdk, toolchain.compiler), [...flags, 'exec-replacement-probe.c', '-o', join(work, 'replacement.wasm')],
  { cwd: here, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024 })
if (replacementCompiled.error) throw replacementCompiled.error
assert.equal(replacementCompiled.status, 0, replacementCompiled.stderr)
const replacementBytes = readFileSync(join(work, 'replacement.wasm'))
assert.equal(hash(replacementBytes), '37cafc6c03e03c6ee61f532508211013e2147215344518895ea3754ab4117341')
assert.notEqual(hash(replacementBytes), hash(userBytes), 'Exec requires a distinct pinned application')
const replacementModule = new WebAssembly.Module(replacementBytes)
assert.deepEqual(WebAssembly.Module.imports(replacementModule), WebAssembly.Module.imports(userModule))
const replacementMemory = new WebAssembly.Memory({ initial: 2, maximum: 256, shared: true })
const replacementStateAddress = /** @type {any} */ (new WebAssembly.Instance(replacementModule, { env: { memory: replacementMemory },
  linux: { syscall: () => { throw new Error('Replacement initializer must not invoke a syscall') } },
})).exports.probe_state_address()
assert.equal(replacementStateAddress, 1024)
assert.equal(new DataView(replacementMemory.buffer).getUint32(1040, true), 2)

const kernelModule = new WebAssembly.Module(kernelBytes)
const kernelImports = { env: { memory: new WebAssembly.Memory({ initial: 512, maximum: 512, shared: true }) } }
for (const item of WebAssembly.Module.imports(kernelModule)) {
  if (item.kind === 'memory') continue
  assert.equal(item.kind, 'function')
  kernelImports[item.module] ??= {}
  kernelImports[item.module][item.name] = () => { throw new Error(`Debug address initializer called ${item.module}.${item.name}`) }
}
const debugStateAddress = /** @type {any} */ (new WebAssembly.Instance(kernelModule, kernelImports)).exports.entry_debug_address()
assert.equal(debugStateAddress, 407824)

const parts = []
let inode = 1
const pad = length => Buffer.alloc((4 - length % 4) % 4)
for (const entry of [{ name: 'init', mode: 0o100755, data: userBytes },
  { name: 'replacement', mode: 0o100755, data: replacementBytes }, { name: 'TRAILER!!!', mode: 0 }]) {
  const data = entry.data ?? Buffer.alloc(0), name = Buffer.from(`${entry.name}\0`)
  const fields = [inode++, entry.mode, 0, 0, 1, 0, data.length, 0, 0, 0, 0, name.length, 0]
  const header = Buffer.from('070701' + fields.map(value => value.toString(16).padStart(8, '0')).join(''))
  parts.push(header, name, pad(header.length + name.length), data, pad(data.length))
}
const initcpio = Buffer.concat(parts)
writeFileSync(join(work, 'initramfs.cpio'), initcpio)
mkdirSync(join(work, 'kernel-build'), { recursive: true })
copyFileSync(join(kernelWork, 'entry-exec-kernel-build/vmlinux.wasm'), join(work, 'kernel-build/vmlinux.wasm'))

const git = args => {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', runtimeSource, ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}
const assertRuntimeSource = () => {
  assert.equal(git(['rev-parse', 'HEAD']), baseLock.sources.tomblDistro.commit)
  assert.equal(git(['diff', '--name-only', 'HEAD']), '', 'Native boot helpers have modified source')
  assert.equal(git(['ls-files', '--others']), '', 'Native boot helpers have additional or ignored source')
}
assertRuntimeSource()
const runtimeFiles = []
function transpile(source, destination) {
  mkdirSync(destination, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const input = join(source, entry.name)
    if (entry.isDirectory()) transpile(input, join(destination, entry.name))
    else if (entry.name.endsWith('.ts')) {
      const bytes = readFileSync(input)
      const code = stripTypeScriptTypes(bytes.toString('utf8'), { mode: 'transform', sourceMap: false })
        .replace(/((?:from\s*|import\s*\(\s*)["'][^"']+)\.ts(["'])/g, '$1.js$2')
      const output = join(destination, entry.name.replace(/\.ts$/, '.js'))
      writeFileSync(output, code)
      runtimeFiles.push({ sourcePath: relative(runtimeSource, input), sourceSha256: hash(bytes),
        path: relative(work, output), sha256: hash(code), size: Buffer.byteLength(code) })
    }
  }
}
const kernelPackage = join(work, 'runtime/kernel'), bytesPackage = join(work, 'runtime/node_modules/@lowland/bytes')
transpile(join(runtimeSource, 'packages/kernel/src'), join(kernelPackage, 'dist'))
transpile(join(runtimeSource, 'packages/bytes/src'), join(bytesPackage, 'dist'))
writeFileSync(join(kernelPackage, 'package.json'), '{"type":"module"}\n')
copyFileSync(join(runtimeSource, 'packages/bytes/package.json'), join(bytesPackage, 'package.json'))
copyFileSync(join(runtimeSource, 'packages/bytes/LICENSE'), join(bytesPackage, 'LICENSE'))
copyFileSync(join(kernelWork, 'entry-exec-kernel-build/vmlinux.wasm'), join(kernelPackage, 'vmlinux.wasm'))
assertRuntimeSource()

const result = {
  format: 'chronolog-linux-exec-reentry-fixture/v1', recipeSha256: hash(readFileSync(fileURLToPath(import.meta.url))),
  sourceLockSha256: hash(sourceLockBytes), kernelBuildResultSha256: hash(kernelBuildBytes), kernelBuild,
  kernel: { sha256: hash(kernelBytes), size: kernelBytes.length, debugStateAddress,
    debugStateFields: sourceLock.abi.debugState.fields, export: sourceLock.abi.interruptExport, signature: sourceLock.abi.signature },
  compilerSha256: toolchain.compilerSha256, linkerSha256: toolchain.linkerSha256,
  user: { sha256: hash(userBytes), size: userBytes.length, sourceSha256: hash(readFileSync(join(here, 'exec-reentry-probe.c'))),
    stateAddress, initializerAddress: 1140,
    stateWords: ['parentReady', 'parentSpins', 'clonePid', 'oldReady', 'oldSpins', 'alarmEnter', 'usrEnter', 'usrWork', 'oldResumed'], flags },
  replacement: { sha256: hash(replacementBytes), size: replacementBytes.length,
    sourceSha256: hash(readFileSync(join(here, 'exec-replacement-probe.c'))),
    stateAddress: replacementStateAddress, initializerAddress: 1040,
    stateWords: ['marker', 'pid', 'work', 'done'], flags },
  initcpio: { sha256: hash(initcpio), size: initcpio.length },
  runtime: { source: baseLock.sources.tomblDistro, files: runtimeFiles },
}
writeFileSync(join(work, 'exec-reentry-fixture-result.json'), JSON.stringify(result, null, 2) + '\n')
writeFileSync(join(work, 'entry-exec-kernel-result.json'), kernelBuildBytes)
process.stdout.write(JSON.stringify(result, null, 2) + '\n')

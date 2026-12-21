#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Build the private-memory, endless-parent application against the reviewed kernel.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--work', '--kernel-work', '--base-work', '--sdk'].includes(flag) && value && !value.startsWith('--'),
    'Usage: node kernel-private-preemption-fixture.mjs --work PATH --kernel-work PATH --base-work PATH --sdk PATH')
  assert.equal(options[flag], undefined)
  options[flag] = resolve(value)
}
assert.ok(options['--work'] && options['--kernel-work'] && options['--base-work'] && options['--sdk'])
const work = options['--work'], kernelWork = options['--kernel-work'], baseWork = options['--base-work'], sdk = options['--sdk']
assert.notEqual(work, baseWork, 'Keep this fixture separate from the baseline')
assert.notEqual(work, kernelWork, 'Keep this fixture separate from the shared-memory gate')
const location = relative(root, work)
assert.ok(location === '..' || location.startsWith(`..${sep}`), 'Generated fixtures belong outside the repository')

const sourceLockBytes = readFileSync(join(here, 'preemption-source-lock.json'))
const sourceLock = JSON.parse(sourceLockBytes.toString('utf8'))
const kernelBuildBytes = readFileSync(join(kernelWork, 'preemption-kernel-result.json'))
const kernelBuild = JSON.parse(kernelBuildBytes.toString('utf8'))
const published = JSON.parse(readFileSync(join(here, 'preemption-kernel-observed-result.json'), 'utf8'))
// The published observation appends a WAT inventory that is deliberately not
// part of the builder's output record or a runtime qualification claim.
const { generatedWatAudit, ...publishedBuild } = published
const semanticBuild = (/** @type {{ hostCompilerVersion?: any, makeVersion?: any, [key: string]: any }} */ { hostCompilerVersion, makeVersion, ...record }) => record
assert.equal(kernelBuild.format, 'chronolog-linux-wasm-preemption-kernel-build/v1')
assert.deepEqual(semanticBuild(kernelBuild), semanticBuild(publishedBuild),
  'Reviewed kernel source/configuration/tool/output identity changed')
assert.equal(kernelBuild.sourceProvenance.sourceLockSha256, hash(sourceLockBytes))
assert.equal(kernelBuild.sourceProvenance.recipeSha256, hash(readFileSync(join(here, 'kernel-preemption-build.mjs'))))
assert.equal(kernelBuild.sourceProvenance.patchSha256, hash(readFileSync(join(here, sourceLock.patch.file))))
assert.deepEqual(kernelBuild.abi, sourceLock.abi)
const kernelBytes = readFileSync(join(kernelWork, 'preemption-kernel-build/vmlinux.wasm'))
assert.equal(hash(kernelBytes), kernelBuild.artifact.sha256)
assert.equal(kernelBytes.length, kernelBuild.artifact.size)
assert.equal(sourceLock.abi.interruptExport, 'interrupt_user')
assert.equal(sourceLock.abi.signature, '() -> ()')
assert.ok(WebAssembly.Module.exports(new WebAssembly.Module(kernelBytes))
  .some(entry => entry.name === sourceLock.abi.interruptExport && entry.kind === 'function'))

const descriptor = readFileSync(join(root, 'packages/wasm-apps/toolchain.json'))
const toolchain = JSON.parse(descriptor.toString('utf8'))
assert.equal(hash(descriptor), kernelBuild.toolchain.descriptorSha256)
assert.equal(hash(readFileSync(join(sdk, toolchain.compiler))), toolchain.compilerSha256)
assert.equal(hash(readFileSync(join(sdk, toolchain.linker))), toolchain.linkerSha256)
mkdirSync(work, { recursive: true })
const flags = ['--target=wasm32-unknown-unknown', '-std=c11', '-O2', '-g0', '-fno-ident',
  '-ffreestanding', '-nostdlib', '-Wall', '-Wextra', '-Werror', '-matomics', '-mbulk-memory',
  '-Wl,--no-entry', '-Wl,--import-memory', '-Wl,--shared-memory', '-Wl,--max-memory=16777216',
  '-Wl,--export-table', '-Wl,--table-base=3', '-Wl,-z,stack-size=65536', '-Wl,--strip-all']
const env = { PATH: process.env.PATH, ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
  SOURCE_DATE_EPOCH: '0', LC_ALL: 'C', TZ: 'UTC', TMPDIR: work }
const compiled = spawnSync(join(sdk, toolchain.compiler), [...flags, 'private-preemption-probe.c', '-o', join(work, 'probe.wasm')],
  { cwd: here, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024 })
if (compiled.error) throw compiled.error
assert.equal(compiled.status, 0, compiled.stderr)
const userBytes = readFileSync(join(work, 'probe.wasm'))
assert.equal(hash(userBytes), '4c27862977b365de5bdeb7fb2ac136ea1ea2d6a8c1deff95c013fea3e9b37adc',
  'Changed CPU-loop application requires a new fixture audit')
const userModule = new WebAssembly.Module(userBytes)
assert.deepEqual(WebAssembly.Module.imports(userModule), [
  { module: 'env', name: 'memory', kind: 'memory' }, { module: 'linux', name: 'syscall', kind: 'function' },
])
const stateAddress = /** @type {any} */ (new WebAssembly.Instance(userModule, {
  env: { memory: new WebAssembly.Memory({ initial: 2, maximum: 256, shared: true }) },
  linux: { syscall: () => { throw new Error('Probe initializer must not invoke a syscall') } },
})).exports.probe_state_address()
assert.equal(stateAddress, 1024)
const parts = []
let inode = 1
const pad = length => Buffer.alloc((4 - length % 4) % 4)
for (const entry of [{ name: 'init', mode: 0o100755, data: userBytes }, { name: 'TRAILER!!!', mode: 0 }]) {
  const data = entry.data ?? Buffer.alloc(0), name = Buffer.from(`${entry.name}\0`)
  const fields = [inode++, entry.mode, 0, 0, 1, 0, data.length, 0, 0, 0, 0, name.length, 0]
  const header = Buffer.from('070701' + fields.map(value => value.toString(16).padStart(8, '0')).join(''))
  parts.push(header, name, pad(header.length + name.length), data, pad(data.length))
}
const initcpio = Buffer.concat(parts)
assert.equal(hash(initcpio), 'f9c2332f1f38960026b56d262cd99bd509a5676b10db1f2d1c90b4f412885e21')
writeFileSync(join(work, 'initramfs.cpio'), initcpio)
mkdirSync(join(work, 'kernel-build'), { recursive: true })
copyFileSync(join(kernelWork, 'preemption-kernel-build/vmlinux.wasm'), join(work, 'kernel-build/vmlinux.wasm'))
cpSync(join(baseWork, 'runtime'), join(work, 'runtime'), { recursive: true })
copyFileSync(join(kernelWork, 'preemption-kernel-build/vmlinux.wasm'), join(work, 'runtime/kernel/vmlinux.wasm'))

const result = {
  format: 'chronolog-linux-private-preemption-fixture/v1',
  recipeSha256: hash(readFileSync(fileURLToPath(import.meta.url))), sourceLockSha256: hash(sourceLockBytes),
  kernelBuildResultSha256: hash(kernelBuildBytes), kernelBuild,
  kernel: { sha256: hash(kernelBytes), size: kernelBytes.length, export: sourceLock.abi.interruptExport,
    signature: sourceLock.abi.signature },
  compilerSha256: toolchain.compilerSha256, linkerSha256: toolchain.linkerSha256,
  user: { sha256: hash(userBytes), size: userBytes.length, sourceSha256: hash(readFileSync(join(here, 'private-preemption-probe.c'))),
    stateAddress, stateWords: ['parentReady', 'parentSpins', 'childStarted', 'childWork', 'childDone', 'clonePid'],
    childIterations: 65536, privateMemory: true, endlessParent: true, flags },
  initcpio: { sha256: hash(initcpio), size: initcpio.length },
}
writeFileSync(join(work, 'private-preemption-fixture-result.json'), JSON.stringify(result, null, 2) + '\n')
writeFileSync(join(work, 'preemption-kernel-result.json'), kernelBuildBytes)
process.stdout.write(JSON.stringify(result, null, 2) + '\n')

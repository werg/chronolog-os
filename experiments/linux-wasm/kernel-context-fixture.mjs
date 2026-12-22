// SPDX-License-Identifier: MIT
// Shared offline assembly and provenance checks for the pinned context-tracking
// kernel. Each qualification lane binds a distinct C module and initramfs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sourceBytes = name => readFileSync(new URL(name, import.meta.url))
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value
const semanticHash = value => hash(JSON.stringify(sorted(value)))
const configurationSha256 = '40269e1f5e0d993160151ac8a1454714697658447f89cc028a403d83f8bdd771'
const flags = ['--target=wasm32-unknown-unknown', '-std=c11', '-O2', '-g0', '-fno-ident',
  '-ffreestanding', '-nostdlib', '-Wall', '-Wextra', '-Werror', '-matomics', '-mbulk-memory',
  '-Wl,--no-entry', '-Wl,--import-memory', '-Wl,--shared-memory', '-Wl,--max-memory=16777216',
  '-Wl,--export-table', '-Wl,--table-base=3', '-Wl,-z,stack-size=65536', '-Wl,--strip-all']
Object.freeze(flags)

export function contextRecord(name, source, buildBytes, pins, layout, expected) {
  const contextBytes = sourceBytes('context-source-lock.json')
  const lock = JSON.parse(contextBytes.toString('utf8'))
  const preemptionBytes = sourceBytes('preemption-source-lock.json')
  const preemption = JSON.parse(preemptionBytes.toString('utf8'))
  const baseBytes = sourceBytes('source-lock.json')
  const toolchainBytes = sourceBytes('../../packages/wasm-apps/toolchain.json')
  const build = JSON.parse(buildBytes.toString('utf8'))
  assert.equal(build.format, 'chronolog-linux-wasm-context-kernel/v1')
  // Only the observed host versions and JSON encoding are nonsemantic.
  const { hostCompilerVersion, makeVersion, ...semantic } = build
  assert.equal(typeof hostCompilerVersion, 'string')
  assert.equal(typeof makeVersion, 'string')
  assert.equal(semanticHash(semantic), 'adbed7fa384924d2cb30c3ded19acded4cfeccaa0053c652d5e893b00be8a746',
    'Changed context build provenance requires a new audit')
  assert.equal(build.sourceCommit, preemption.kernel.commit)
  assert.equal(build.tree, lock.tree)
  assert.equal(lock.baseTree, preemption.kernel.patchedTree)
  assert.equal(build.contextLockSha256, hash(contextBytes))
  assert.equal(lock.preemptionLockSha256, hash(preemptionBytes))
  assert.equal(preemption.baseSourceLockSha256, hash(baseBytes))
  assert.equal(preemption.patch.sha256, hash(sourceBytes('preemption-kernel.patch')))
  assert.equal(lock.patch.sha256, hash(sourceBytes('context-kernel.patch')))
  assert.equal(build.patchSha256, lock.patch.sha256)
  assert.equal(build.recipeSha256, hash(sourceBytes('kernel-context-build.mjs')))
  assert.equal(build.toolchainSha256, hash(toolchainBytes))
  assert.equal(build.toolchainSha256, JSON.parse(baseBytes.toString('utf8')).probeCompiler.descriptorSha256)
  assert.deepEqual(build.configuration.enabled, lock.requiredConfiguration)
  assert.equal(build.configuration.sha256, configurationSha256)
  assert.deepEqual(build.auditWords, lock.auditWords)
  assert.equal(build.kernel.sha256, pins.kernel)
  assert.equal(build.kernel.size, source.kernel.byteLength)
  for (const key of Object.keys(pins)) assert.equal(hash(source[key]), pins[key], `Changed ${name} fixture: ${key}`)
  for (const section of ['.linux.sections', '.linux.initramfs']) {
    const entries = WebAssembly.Module.customSections(new WebAssembly.Module(source.kernel), section)
    assert.equal(entries.length, 1)
    assert.equal(hash(new Uint8Array(entries[0])), build.kernel.sections[section])
  }
  const fixture = {
    format: `chronolog-linux-wasm-${name}-fixture/v1`,
    recipeSha256: hash(sourceBytes(`kernel-${name}-fixture.mjs`)),
    sourceSha256: hash(sourceBytes(`${name}-probe.c`)), contextLockSha256: hash(contextBytes),
    commonRecipeSha256: hash(sourceBytes('kernel-context-fixture.mjs')),
    sourceHashes: pins, configurationSha256, flags,
    auditWords: build.auditWords, ...layout,
    waitCounts: { wait32: 26, wait64: 2, notify: 2331 },
  }
  assert.equal(semanticHash(fixture), expected,
    `Changed ${name} fixture provenance requires a new audit`)
  return { ...fixture, buildSha256: hash(buildBytes) }
}

export function contextFixtureBinding(name, work, source, record) {
  const buildBytes = readFileSync(join(work, 'context-kernel-result.json'))
  const fixtureBytes = readFileSync(join(work, `${name}-fixture-result.json`))
  const result = record(source, buildBytes)
  assert.deepEqual(JSON.parse(fixtureBytes.toString('utf8')), result, `${name} fixture provenance changed`)
  return { name, ...result, buildResultSha256: hash(fixtureBytes),
    bindingSha256: hash(sourceBytes(`kernel-${name}-binding.mjs`)) }
}

export async function buildContextFixture(name, record) {
  const here = dirname(fileURLToPath(import.meta.url))
  const root = resolve(here, '../..')
  const options = {}
  for (let index = 2; index < process.argv.length; index += 2) {
    const flag = process.argv[index], value = process.argv[index + 1]
    assert.ok(['--work', '--kernel-work', '--base-work', '--sdk'].includes(flag) && value && !value.startsWith('--'),
      `Usage: node kernel-${name}-fixture.mjs --work PATH --kernel-work PATH --base-work PATH --sdk PATH`)
    assert.equal(options[flag], undefined)
    options[flag] = resolve(value)
  }
  const work = options['--work'], kernelWork = options['--kernel-work'], baseWork = options['--base-work'], sdk = options['--sdk']
  assert.ok(work && kernelWork && baseWork && sdk)
  assert.equal(new Set([work, kernelWork, baseWork]).size, 3)
  const location = relative(root, work)
  assert.ok(location === '..' || location.startsWith(`..${sep}`), 'Generated fixtures belong outside the repository')
  const toolchain = JSON.parse(readFileSync(join(root, 'packages/wasm-apps/toolchain.json'), 'utf8'))
  for (const name of ['compiler', 'linker']) {
    assert.equal(createHash('sha256').update(readFileSync(join(sdk, toolchain[name]))).digest('hex'), toolchain[`${name}Sha256`])
  }
  mkdirSync(work, { recursive: true })
  const compiled = spawnSync(join(sdk, toolchain.compiler), [...flags, `${name}-probe.c`, '-o', join(work, 'probe.wasm')], {
    cwd: here, env: { PATH: process.env.PATH, SOURCE_DATE_EPOCH: '0', LC_ALL: 'C', TZ: 'UTC', TMPDIR: work },
    timeout: 60_000, encoding: 'utf8',
  })
  if (compiled.error) throw compiled.error
  assert.equal(compiled.status, 0, compiled.stderr)
  const user = readFileSync(join(work, 'probe.wasm'))
  const kernel = readFileSync(join(kernelWork, 'context-kernel-build/vmlinux.wasm'))
  const buildBytes = readFileSync(join(kernelWork, 'context-kernel-result.json'))
  const parts = []
  const pad = length => Buffer.alloc((4 - length % 4) % 4)
  let inode = 1
  for (const entry of [{ name: 'init', mode: 0o100755, data: user }, { name: 'TRAILER!!!', mode: 0 }]) {
    const data = entry.data ?? Buffer.alloc(0), name = Buffer.from(`${entry.name}\0`)
    const fields = [inode++, entry.mode, 0, 0, 1, 0, data.length, 0, 0, 0, 0, name.length, 0]
    const header = Buffer.from('070701' + fields.map(value => value.toString(16).padStart(8, '0')).join(''))
    parts.push(header, name, pad(header.length + name.length), data, pad(data.length))
  }
  const initcpio = Buffer.concat(parts)
  const result = record({ kernel, user, initcpio }, buildBytes)
  const reject = () => { throw new Error(`${name} fixture initializer attempted a host service`) }
  const userModule = new WebAssembly.Module(user)
  assert.deepEqual(WebAssembly.Module.imports(userModule), [
    { module: 'env', name: 'memory', kind: 'memory' }, { module: 'linux', name: 'syscall', kind: 'function' },
  ])
  const userMemory = new WebAssembly.Memory({ initial: 2, maximum: 256, shared: true })
  const app = new WebAssembly.Instance(userModule, { env: { memory: userMemory }, linux: { syscall: reject } })
  assert.equal(/** @type {any} */ (app).exports.probe_state_address(), result.stateAddress)
  assert.equal(new DataView(userMemory.buffer).getUint32(result.userInitializerAddress, true), 2)
  const { read_wasm_memories } = await import(pathToFileURL(join(baseWork, 'runtime/kernel/dist/wasm_binary.js')).href)
  const initial = Number(read_wasm_memories(kernel).imports[0].type.minimum)
  const imports = { env: { memory: new WebAssembly.Memory({ initial, maximum: 512, shared: true }) } }
  const module = new WebAssembly.Module(kernel)
  for (const item of WebAssembly.Module.imports(module)) {
    if (item.kind === 'function') (imports[item.module] ??= {})[item.name] = reject
  }
  // Never call an unrewound auxiliary export on a live or suspended instance.
  assert.equal(/** @type {any} */ (new WebAssembly.Instance(module, imports)).exports.context_audit_address(), result.auditAddress)
  mkdirSync(join(work, 'kernel-build'), { recursive: true })
  copyFileSync(join(kernelWork, 'context-kernel-build/vmlinux.wasm'), join(work, 'kernel-build/vmlinux.wasm'))
  cpSync(join(baseWork, 'runtime'), join(work, 'runtime'), { recursive: true })
  copyFileSync(join(kernelWork, 'context-kernel-build/vmlinux.wasm'), join(work, 'runtime/kernel/vmlinux.wasm'))
  writeFileSync(join(work, 'initramfs.cpio'), initcpio)
  writeFileSync(join(work, 'context-kernel-result.json'), buildBytes)
  writeFileSync(join(work, `${name}-fixture-result.json`), JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result, null, 2))
}

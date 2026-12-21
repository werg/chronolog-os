#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Debug overlay on the frozen Linux logical-preemption source tree.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const digest = file => hash(readFileSync(file))
const load = file => JSON.parse(readFileSync(file, 'utf8'))
const contextPath = join(here, 'context-source-lock.json')
const lock = load(contextPath)
const preemptionPath = join(here, 'preemption-source-lock.json')
const preemption = load(preemptionPath)
const base = load(join(here, 'source-lock.json'))
const toolchainPath = join(root, 'packages/wasm-apps/toolchain.json')
const toolchain = load(toolchainPath)
const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--work', '--base-work', '--sdk', '--jobs', '--context-source'].includes(flag) && value && !value.startsWith('--'),
    'Usage: node kernel-context-build.mjs --work PATH --base-work PATH --sdk PATH [--jobs N] [--context-source EXACT_PATCHED_TREE]')
  assert.equal(options[flag], undefined)
  options[flag] = value
}
assert.ok(options['--work'] && options['--base-work'] && options['--sdk'])
const work = resolve(options['--work']), baseline = resolve(options['--base-work']), sdk = resolve(options['--sdk'])
const location = relative(root, work)
assert.ok(location === '..' || location.startsWith(`..${sep}`), 'Generated artifacts belong outside this repository')
assert.notEqual(work, baseline)
const jobs = Number(options['--jobs'] ?? 8)
assert.ok(Number.isSafeInteger(jobs) && jobs > 0 && jobs <= 64)
assert.equal(lock.format, 'chronolog-linux-wasm-context-source/v1')
assert.equal(lock.preemptionLockSha256, digest(preemptionPath))
assert.equal(lock.baseTree, preemption.kernel.patchedTree)
assert.equal(digest(join(here, lock.patch.file)), lock.patch.sha256)
assert.equal(digest(join(here, preemption.patch.file)), preemption.patch.sha256)
assert.equal(digest(join(here, preemption.baseSourceLock)), preemption.baseSourceLockSha256)
assert.equal(digest(toolchainPath), base.probeCompiler.descriptorSha256)
assert.equal(digest(sdk + '.tar.gz'), toolchain.archive.sha256)
for (const name of ['compiler', 'linker']) assert.equal(digest(join(sdk, toolchain[name])), toolchain[`${name}Sha256`])
mkdirSync(work, { recursive: true })

const normalized = {
  SOURCE_DATE_EPOCH: '0', KBUILD_BUILD_TIMESTAMP: '1970-01-01T00:00:00Z', KBUILD_BUILD_USER: 'chronolog',
  KBUILD_BUILD_HOST: 'chronolog', KBUILD_BUILD_VERSION: '1', LC_ALL: 'C', TZ: 'UTC',
}
/** @type {Record<string, string>} */
const env = { ...normalized, PATH: process.env.PATH, TMPDIR: work, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
function run(command, args, log) {
  const result = spawnSync(command, args, { env, encoding: 'utf8', timeout: 900_000, maxBuffer: 64 * 1024 * 1024 })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (log) writeFileSync(join(work, log), output)
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} failed (${result.status}):\n${output.slice(-8000)}`)
  return result.stdout.trim()
}
let source
const git = (...args) => run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', '-C', source, ...args])
if (options['--context-source']) {
  // Optional reuse of an already staged, exact debug source tree. This path
  // never applies either patch or writes anything to the source checkout.
  source = resolve(options['--context-source'])
} else {
  const preparation = JSON.parse(run(process.execPath, [join(here, 'kernel-preemption-build.mjs'),
    '--work', work, '--source', join(baseline, 'tombl-linux'), '--sdk-archive', sdk + '.tar.gz', '--prepare-only']))
  assert.equal(preparation.format, 'chronolog-linux-wasm-preemption-preparation/v1')
  source = preparation.sourceDirectory
  assert.equal(git('write-tree'), lock.baseTree)
  // The zero-context overlay binds both full Git trees and every file mode.
  git('apply', '--index', '--unidiff-zero', '--whitespace=error-all', join(here, lock.patch.file))
}
function checkTree() {
  assert.equal(git('rev-parse', 'HEAD'), preemption.kernel.commit)
  assert.equal(git('rev-parse', 'HEAD^{tree}'), preemption.kernel.baseTree)
  assert.equal(git('write-tree'), lock.tree)
  assert.deepEqual(git('diff', '--cached', '--name-only', lock.baseTree).split('\n'), lock.patch.files)
  assert.equal(git('diff', '--name-only'), '')
  assert.equal(git('ls-files', '--others'), '')
}
checkTree()
const tools = mkdtempSync(join(work, 'context-tools-'))
for (const tool of base.kernelHostTools) {
  const archive = join(baseline, tool.name + '.deb')
  assert.equal(digest(archive), tool.sha256)
  run('dpkg-deb', ['-x', archive, tools])
}
env.PATH = `${join(tools, 'usr/bin')}:${env.PATH}`
env.BISON_PKGDATADIR = join(tools, 'usr/share/bison')
env.M4 = join(tools, 'usr/bin/m4')
const build = mkdtempSync(join(work, 'context-build-'))
const args = ['-C', source, `O=${build}`, `LLVM=${join(sdk, 'bin')}/`, 'HOSTCC=gcc',
  `LOCALVERSION=${lock.localVersion}`, 'RUSTC=false', 'BINDGEN=false', 'PAHOLE=false']
run('make', [...args, 'defconfig'], 'context-config.log')
const helper = 'arch/wasm/scripts/sections.pl'
mkdirSync(dirname(join(build, helper)), { recursive: true })
copyFileSync(join(source, helper), join(build, helper))
run('make', [...args, `-j${jobs}`, 'vmlinux.wasm'], 'context-build.log')
checkTree()
const config = readFileSync(join(build, '.config'), 'utf8')
const enabled = name => config.split('\n').includes(`CONFIG_${name}=y`)
for (const name of lock.requiredConfiguration) assert.ok(enabled(name), `Effective kernel config dropped CONFIG_${name}`)
const optional = Object.fromEntries(['LOCKDEP', 'PROVE_RCU', 'DEBUG_ENTRY', 'TRACE_IRQFLAGS'].map(name => [name, enabled(name)]))
const kernel = readFileSync(join(build, 'vmlinux.wasm'))
const module = new WebAssembly.Module(kernel)
for (const name of ['interrupt_user', 'context_audit_address']) {
  assert.ok(WebAssembly.Module.exports(module).some(item => item.kind === 'function' && item.name === name))
}
const sections = {}
for (const [name, file] of [['.linux.sections', 'arch/wasm/sections.json'], ['.linux.initramfs', 'usr/initramfs_inc_data']]) {
  const [value, ...extra] = WebAssembly.Module.customSections(module, name)
  assert.ok(value && !extra.length)
  assert.equal(hash(new Uint8Array(value)), digest(join(build, file)))
  sections[name] = digest(join(build, file))
}
const record = {
  format: 'chronolog-linux-wasm-context-kernel/v1', sourceCommit: preemption.kernel.commit,
  contextLockSha256: digest(contextPath), tree: lock.tree, patchSha256: lock.patch.sha256,
  recipeSha256: digest(fileURLToPath(import.meta.url)), toolchainSha256: digest(toolchainPath),
  normalized, hostCompilerVersion: run('gcc', ['--version']).split('\n')[0], makeVersion: run('make', ['--version']).split('\n')[0],
  configuration: { sha256: hash(config), enabled: lock.requiredConfiguration, optional },
  kernel: { sha256: hash(kernel), size: kernel.length, sections }, auditWords: lock.auditWords,
}
const published = join(work, 'context-kernel-build')
mkdirSync(published, { recursive: true })
copyFileSync(join(build, 'vmlinux.wasm'), join(build, 'published.wasm'))
renameSync(join(build, 'published.wasm'), join(published, 'vmlinux.wasm'))
writeFileSync(join(build, 'context-kernel-result.json'), JSON.stringify(record, null, 2) + '\n')
renameSync(join(build, 'context-kernel-result.json'), join(work, 'context-kernel-result.json'))
console.log(JSON.stringify(record, null, 2))

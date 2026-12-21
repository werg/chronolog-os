#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const lock = JSON.parse(readFileSync(join(here, 'source-lock.json'), 'utf8'))
const descriptor = readFileSync(join(root, 'packages/wasm-apps/toolchain.json'))
const toolchain = JSON.parse(descriptor.toString('utf8'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
let work, sdk
let jobs = 8
for (let index = 2; index < process.argv.length; ++index) {
  const flag = process.argv[index]
  if (flag === '--help') {
    console.log('Usage: node experiments/linux-wasm/kernel-build.mjs --work DIR --sdk DIR [--jobs N]\nBuilds the pinned Linux/Wasm default kernel with SDK25. Requires Linux x86_64, Node 24+, git, GNU make, GCC with host headers, Perl, and dpkg-deb. Downloads pinned host generators into DIR; no system installation. DIR must be outside this repository.')
    process.exit(0)
  }
  if (!['--work', '--sdk', '--jobs'].includes(flag) || !process.argv[index + 1] || process.argv[index + 1].startsWith('--'))
    throw new Error(`Unknown or incomplete option: ${flag}`)
  if (flag === '--work') work = resolve(process.argv[++index])
  else if (flag === '--sdk') sdk = resolve(process.argv[++index])
  else jobs = Number(process.argv[++index])
}
if (!work || !sdk) throw new Error('Provide --work DIR and --sdk DIR; see --help')
assert.ok(Number.isInteger(jobs) && jobs >= 1 && jobs <= 64, '--jobs must be an integer from 1 through 64')
assert.equal(process.platform, 'linux', 'The pinned host generators target Linux')
assert.equal(process.arch, 'x64', 'The pinned host generators target x86_64')
const inside = relative(root, work)
assert.ok(inside === '..' || inside.startsWith(`..${sep}`), 'Keep generated kernel files outside this repository')
mkdirSync(work, { recursive: true })

function run(command, args, options = {}) {
  const { logPath, ...spawnOptions } = options
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...spawnOptions })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (logPath) writeFileSync(logPath, output)
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.signal}):\n${output.slice(-12000)}`)
  return result.stdout.trim()
}

function assertCleanSource() {
  assert.equal(run('git', ['-C', source, 'diff', '--name-only', 'HEAD']), '', 'Kernel has modified tracked source')
  // Without exclude flags, ls-files includes ignored files as well. Generated
  // headers, localversion files, and extra source must not enter this build.
  assert.equal(run('git', ['-C', source, 'ls-files', '--others']), '',
    'Kernel source contains untracked or ignored files; choose a fresh --work directory')
}

assert.equal(sha256(descriptor), lock.probeCompiler.descriptorSha256, 'Toolchain descriptor differs from the spike pin')
assert.equal(sha256(readFileSync(join(sdk, toolchain.compiler))), toolchain.compilerSha256, 'Compiler differs from pinned SDK25')
assert.equal(sha256(readFileSync(join(sdk, toolchain.linker))), toolchain.linkerSha256, 'Linker differs from pinned SDK25')
const source = join(work, 'tombl-linux')
const pin = lock.sources.tomblKernel
if (!existsSync(source)) {
  mkdirSync(source)
  run('git', ['init', source])
  run('git', ['-C', source, 'remote', 'add', 'origin', pin.url])
  run('git', ['-C', source, 'fetch', '--depth', '1', 'origin', pin.commit])
  run('git', ['-C', source, 'checkout', '--detach', 'FETCH_HEAD'])
}
assert.equal(run('git', ['-C', source, 'rev-parse', 'HEAD']), pin.commit, 'Kernel source pin mismatch')
assertCleanSource()
const sparse = spawnSync('git', ['-C', source, 'config', '--get', 'core.sparseCheckout'], { encoding: 'utf8' })
if (sparse.status === 0 && sparse.stdout.trim() === 'true') run('git', ['-C', source, 'sparse-checkout', 'disable'])

const archives = await Promise.all(lock.kernelHostTools.map(async tool => {
  const path = join(work, `${tool.name}.deb`)
  let bytes
  if (existsSync(path)) bytes = readFileSync(path)
  else {
    const response = await fetch(tool.url, { signal: AbortSignal.timeout(60_000) })
    if (!response.ok) throw new Error(`${tool.name} fetch failed: HTTP ${response.status}`)
    bytes = new Uint8Array(await response.arrayBuffer())
  }
  assert.equal(bytes.byteLength, tool.size, `${tool.name} archive size mismatch`)
  assert.equal(sha256(bytes), tool.sha256, `${tool.name} archive hash mismatch`)
  writeFileSync(path, bytes)
  return path
}))
const hostTools = mkdtempSync(join(work, 'host-tools-'))
for (const archive of archives) run('dpkg-deb', ['-x', archive, hostTools])

// Never trust cached objects, generated headers, makefiles, or tool binaries.
// Keep prior output intact; only the validated artifact is published below.
const build = mkdtempSync(join(work, 'kernel-build-'))
const normalizedEnvironment = {
  SOURCE_DATE_EPOCH: '0',
  KBUILD_BUILD_TIMESTAMP: '1970-01-01T00:00:00Z',
  KBUILD_BUILD_USER: 'chronolog',
  KBUILD_BUILD_HOST: 'chronolog',
  KBUILD_BUILD_VERSION: '1',
  LC_ALL: 'C',
  TZ: 'UTC',
}
const env = {
  ...process.env,
  ...normalizedEnvironment,
  PATH: `${join(hostTools, 'usr/bin')}:${process.env.PATH}`,
  BISON_PKGDATADIR: join(hostTools, 'usr/share/bison'),
  M4: join(hostTools, 'usr/bin/m4'),
  TMPDIR: work,
}
// These unused optional host tools still affect Kconfig feature/version probes.
// The audited default build has no Rust or BTF, so fix their absent state.
const disabledHostTools = { RUSTC: 'false', BINDGEN: 'false', PAHOLE: 'false' }
const args = ['-C', source, `O=${build}`, `LLVM=${join(sdk, 'bin')}/`, 'HOSTCC=gcc',
  ...Object.entries(disabledHostTools).map(([name, value]) => `${name}=${value}`)]
run('make', [...args, 'defconfig'], { env, logPath: join(work, 'kernel-sdk25-config.log') })
// The pinned architecture recipe invokes this source helper relative to O=.
// Supply an exact copy in generated output without changing kernel source.
const helper = 'arch/wasm/scripts/sections.pl'
mkdirSync(dirname(join(build, helper)), { recursive: true })
copyFileSync(join(source, helper), join(build, helper))
run('make', [...args, `-j${jobs}`, 'vmlinux.wasm'], {
  env, timeout: 600_000, logPath: join(work, 'kernel-sdk25-build-final.log'),
})
assertCleanSource()

const artifact = readFileSync(join(build, 'vmlinux.wasm'))
const module = new WebAssembly.Module(artifact)
const sections = readFileSync(join(build, 'arch/wasm/sections.json'))
const initramfs = readFileSync(join(build, 'usr/initramfs_inc_data'))
for (const [name, bytes] of /** @type {[string, Buffer][]} */ ([['.linux.sections', sections], ['.linux.initramfs', initramfs]])) {
  const embedded = WebAssembly.Module.customSections(module, name)
  assert.equal(embedded.length, 1, `Missing/duplicate kernel custom section ${name}`)
  assert.equal(sha256(new Uint8Array(embedded[0])), sha256(bytes), `${name} differs from its generated input`)
}
const result = {
  format: 'chronolog-linux-wasm-kernel-build/v1',
  source: pin,
  sourceLockSha256: sha256(readFileSync(join(here, 'source-lock.json'))),
  recipeSha256: sha256(readFileSync(fileURLToPath(import.meta.url))),
  compilerSha256: toolchain.compilerSha256,
  linkerSha256: toolchain.linkerSha256,
  hostCompilerVersion: run('gcc', ['--version']).split('\n')[0],
  makeVersion: run('make', ['--version']).split('\n')[0],
  normalizedEnvironment,
  sourceCleanliness: { tracked: true, untracked: true, ignored: true, checkedBeforeAndAfterBuild: true },
  buildIsolation: { freshOutputDirectory: true, freshHostToolExtraction: true, disabledHostTools },
  target: 'vmlinux.wasm',
  configuration: { name: 'defconfig', sha256: sha256(readFileSync(join(build, '.config'))) },
  buildWorkaround: { generatedCopyOf: helper, sha256: sha256(readFileSync(join(source, helper))), sourceModified: false },
  customSections: {
    '.linux.sections': { sha256: sha256(sections), size: sections.byteLength },
    '.linux.initramfs': { sha256: sha256(initramfs), size: initramfs.byteLength },
  },
  artifact: {
    sha256: sha256(artifact), size: artifact.byteLength,
    imports: WebAssembly.Module.imports(module).map(({ module, name, kind }) => `${module}.${name}:${kind}`),
  },
}
const published = join(work, 'kernel-build')
mkdirSync(published, { recursive: true })
const pendingArtifact = join(build, 'published-vmlinux.wasm')
copyFileSync(join(build, 'vmlinux.wasm'), pendingArtifact)
renameSync(pendingArtifact, join(published, 'vmlinux.wasm'))
const pendingRecord = join(build, 'kernel-result.json')
writeFileSync(pendingRecord, `${JSON.stringify(result, null, 2)}\n`)
renameSync(pendingRecord, join(work, 'kernel-result.json'))
console.log(JSON.stringify(result, null, 2))

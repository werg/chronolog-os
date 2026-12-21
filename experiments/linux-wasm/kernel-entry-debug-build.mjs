#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Separate source/configuration pin for effective USER/IRQ/RCU entry checks.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const lockBytes = readFileSync(join(here, 'entry-debug-source-lock.json'))
const lock = JSON.parse(lockBytes.toString('utf8'))
const baseLockBytes = readFileSync(join(here, lock.baseSourceLock))
const baseLock = JSON.parse(baseLockBytes.toString('utf8'))
const descriptor = readFileSync(join(root, 'packages/wasm-apps/toolchain.json'))
const toolchain = JSON.parse(descriptor.toString('utf8'))
const patchPath = join(here, lock.patch.file)
const patch = readFileSync(patchPath)
let work, sdkArchive, sourceCache
let jobs = 8
let prepareOnly = false
for (let index = 2; index < process.argv.length; ++index) {
  const flag = process.argv[index]
  if (flag === '--help') {
    console.log('Usage: node experiments/linux-wasm/kernel-entry-debug-build.mjs --work DIR --sdk-archive FILE [--source DIR] [--jobs N] [--prepare-only]\nBuilds a separately pinned Linux/Wasm user-interrupt experiment. Requires Linux x86_64, Node 24+, git, tar, GNU make, GCC with host headers, Perl, and dpkg-deb. --source optionally supplies a clean checkout of the exact base commit. Every run creates fresh patched source, toolchain extraction, and build output outside this repository. --prepare-only validates/materializes the exact source tree without extracting tools or compiling.')
    process.exit(0)
  }
  if (flag === '--prepare-only') { prepareOnly = true; continue }
  if (!['--work', '--sdk-archive', '--source', '--jobs'].includes(flag) ||
      !process.argv[index + 1] || process.argv[index + 1].startsWith('--')) throw new Error(`Unknown or incomplete option: ${flag}`)
  if (flag === '--work') work = resolve(process.argv[++index])
  else if (flag === '--sdk-archive') sdkArchive = resolve(process.argv[++index])
  else if (flag === '--source') sourceCache = resolve(process.argv[++index])
  else jobs = Number(process.argv[++index])
}
if (!work || !sdkArchive) throw new Error('Provide --work DIR and --sdk-archive FILE; see --help')
assert.ok(Number.isInteger(jobs) && jobs >= 1 && jobs <= 64, '--jobs must be an integer from 1 through 64')
assert.equal(process.platform, 'linux', 'The pinned host generators target Linux')
assert.equal(process.arch, 'x64', 'The pinned host generators target x86_64')
const inside = relative(root, work)
assert.ok(inside === '..' || inside.startsWith(`..${sep}`), 'Keep generated files outside this repository')
assert.equal(lock.format, 'chronolog-linux-wasm-entry-debug-source/v1')
assert.equal(sha256(baseLockBytes), lock.baseSourceLockSha256, 'Base source/tool pin changed')
assert.equal(lock.kernel.commit, baseLock.sources.tomblKernel.commit, 'Base kernel commit changed')
assert.equal(lock.kernel.url, baseLock.sources.tomblKernel.url, 'Base kernel source changed')
assert.equal(sha256(patch), lock.patch.sha256, 'Kernel patch hash mismatch')
assert.equal(sha256(descriptor), baseLock.probeCompiler.descriptorSha256, 'Toolchain descriptor changed')
const sdkBytes = readFileSync(sdkArchive)
assert.equal(sdkBytes.byteLength, toolchain.archive.size, 'SDK archive size mismatch')
assert.equal(sha256(sdkBytes), toolchain.archive.sha256, 'SDK archive hash mismatch')
mkdirSync(work, { recursive: true })

// Host generator libraries/OS remain an observed base environment, not a fully
// content-pinned container. Remove build overrides so ambient make/git options
// cannot select an unrecorded source tree, configuration, or compiler command.
const inheritedEnvironment = ['PATH', 'HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
const cleanEnvironment = Object.fromEntries(inheritedEnvironment
  .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]))
Object.assign(cleanEnvironment, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C', TZ: 'UTC' })
function run(command, args, options = {}) {
  const { logPath, ...spawnOptions } = options
  const result = spawnSync(command, args, {
    env: cleanEnvironment, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...spawnOptions,
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (logPath) writeFileSync(logPath, output)
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.signal}):\n${output.slice(-12000)}`)
  return result.stdout.trim()
}
const git = (directory, args) => run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.autocrlf=false', '-C', directory, ...args])
function assertNoExtraSource(directory) {
  // No exclude flags: ignored as well as ordinary untracked files are rejected.
  assert.equal(git(directory, ['ls-files', '--others']), '', 'Source contains untracked or ignored files')
  assert.equal(git(directory, ['diff', '--name-only']), '', 'Source worktree differs from its pinned index')
}
function assertBase(directory) {
  assert.equal(git(directory, ['rev-parse', 'HEAD']), lock.kernel.commit, 'Base source commit mismatch')
  assert.equal(git(directory, ['rev-parse', 'HEAD^{tree}']), lock.kernel.baseTree, 'Base source tree mismatch')
  assert.equal(git(directory, ['write-tree']), lock.kernel.baseTree, 'Base source has staged modifications')
  assertNoExtraSource(directory)
}
function assertPatched(directory) {
  assert.equal(git(directory, ['rev-parse', 'HEAD']), lock.kernel.commit, 'Patched source base changed')
  assert.equal(git(directory, ['write-tree']), lock.kernel.patchedTree, 'Patched tree is not the exact authorized tree')
  assertNoExtraSource(directory)
  for (const file of lock.patch.files) {
    assert.equal(sha256(readFileSync(join(directory, file.path))), file.patchedSha256, `Patched source hash differs: ${file.path}`)
  }
}

sourceCache ??= join(work, 'tombl-linux-base')
if (!existsSync(sourceCache)) {
  mkdirSync(sourceCache)
  git(sourceCache, ['init', '--template='])
  git(sourceCache, ['remote', 'add', 'origin', lock.kernel.url])
  git(sourceCache, ['fetch', '--depth', '1', '--no-tags', 'origin', lock.kernel.commit])
  git(sourceCache, ['checkout', '--detach', lock.kernel.commit])
}
assertBase(sourceCache)
const source = mkdtempSync(join(work, 'entry-debug-source-'))
// The fresh clone can share immutable base objects. All patched objects/index
// entries belong to this clone; the provided base checkout is never modified.
run('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '--shared', '--no-hardlinks', '--no-checkout',
  '--no-tags', '--template=', sourceCache, source])
git(source, ['checkout', '--detach', lock.kernel.commit])
assertBase(source)
for (const file of lock.patch.files) {
  const path = join(source, file.path)
  if (file.baseSha256 === null) assert.ok(!existsSync(path), `Unexpected existing patch target: ${file.path}`)
  else assert.equal(sha256(readFileSync(path)), file.baseSha256, `Base source hash differs: ${file.path}`)
}
git(source, ['apply', '--index', '--whitespace=error-all', patchPath])
assertPatched(source)
assertBase(sourceCache)
const sourceProvenance = {
  commit: lock.kernel.commit, baseTree: lock.kernel.baseTree, patchedTree: lock.kernel.patchedTree,
  patchSha256: lock.patch.sha256, sourceLockSha256: sha256(lockBytes),
  baseSourceLockSha256: sha256(baseLockBytes), recipeSha256: sha256(readFileSync(fileURLToPath(import.meta.url))),
  patchedFiles: lock.patch.files,
}
if (prepareOnly) {
  console.log(JSON.stringify({ format: 'chronolog-linux-wasm-entry-debug-preparation/v1',
    sourceProvenance, sourceDirectory: source, compiled: false }, null, 2))
  process.exit(0)
}

const sdkExtraction = mkdtempSync(join(work, 'entry-debug-sdk-'))
run('tar', ['-xzf', sdkArchive, '-C', sdkExtraction])
const sdk = join(sdkExtraction, toolchain.archive.directory)
assert.equal(sha256(readFileSync(join(sdk, toolchain.compiler))), toolchain.compilerSha256, 'Extracted compiler hash differs')
assert.equal(sha256(readFileSync(join(sdk, toolchain.linker))), toolchain.linkerSha256, 'Extracted linker hash differs')
const archives = await Promise.all(baseLock.kernelHostTools.map(async tool => {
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
const hostTools = mkdtempSync(join(work, 'entry-debug-host-tools-'))
for (const archive of archives) run('dpkg-deb', ['-x', archive, hostTools])
const build = mkdtempSync(join(work, 'entry-debug-build-'))
const normalizedEnvironment = {
  SOURCE_DATE_EPOCH: '0', KBUILD_BUILD_TIMESTAMP: '1970-01-01T00:00:00Z', KBUILD_BUILD_USER: 'chronolog',
  KBUILD_BUILD_HOST: 'chronolog', KBUILD_BUILD_VERSION: '1', LC_ALL: 'C', TZ: 'UTC',
}
const env = { ...cleanEnvironment, ...normalizedEnvironment,
  PATH: `${join(hostTools, 'usr/bin')}:${cleanEnvironment.PATH}`,
  BISON_PKGDATADIR: join(hostTools, 'usr/share/bison'), M4: join(hostTools, 'usr/bin/m4'), TMPDIR: work,
}
const disabledHostTools = { RUSTC: 'false', BINDGEN: 'false', PAHOLE: 'false' }
const args = ['-C', source, `O=${build}`, `LLVM=${join(sdk, 'bin')}/`, 'HOSTCC=gcc',
  `LOCALVERSION=${lock.configuration.localVersion}`,
  ...Object.entries(disabledHostTools).map(([name, value]) => `${name}=${value}`)]
run('make', [...args, 'defconfig'], { env, logPath: join(build, 'configure.log') })
const configured = readFileSync(join(build, '.config'), 'utf8')
for (const name of lock.configuration.required) assert.ok(configured.split('\n').includes(`CONFIG_${name}=y`),
  `Required kernel entry check did not survive Kconfig: ${name}`)
const helper = 'arch/wasm/scripts/sections.pl'
mkdirSync(dirname(join(build, helper)), { recursive: true })
copyFileSync(join(source, helper), join(build, helper))
run('make', [...args, `-j${jobs}`, 'vmlinux.wasm'], { env, timeout: 600_000, logPath: join(build, 'build.log') })
assertPatched(source)
assertBase(sourceCache)

const artifact = readFileSync(join(build, 'vmlinux.wasm'))
const module = new WebAssembly.Module(artifact)
assert.ok(WebAssembly.Module.exports(module).some(item => item.name === lock.abi.interruptExport && item.kind === 'function'),
  'Built kernel lacks the interrupt_user function export')
assert.ok(WebAssembly.Module.exports(module).some(item => item.name === lock.abi.debugState.addressExport && item.kind === 'function'),
  'Built kernel lacks the debug-state address export')
const sections = readFileSync(join(build, 'arch/wasm/sections.json'))
const initramfs = readFileSync(join(build, 'usr/initramfs_inc_data'))
for (const [name, bytes] of /** @type {[string, Buffer][]} */ ([['.linux.sections', sections], ['.linux.initramfs', initramfs]])) {
  const embedded = WebAssembly.Module.customSections(module, name)
  assert.equal(embedded.length, 1, `Missing/duplicate kernel custom section ${name}`)
  assert.equal(sha256(new Uint8Array(embedded[0])), sha256(bytes), `${name} differs from its generated input`)
}
const config = readFileSync(join(build, '.config'))
const result = {
  format: 'chronolog-linux-wasm-entry-debug-kernel-build/v1', sourceProvenance,
  abi: lock.abi,
  toolchain: { descriptorSha256: sha256(descriptor), archiveSha256: toolchain.archive.sha256,
    freshArchiveExtraction: true, compilerSha256: toolchain.compilerSha256, linkerSha256: toolchain.linkerSha256 },
  hostCompilerVersion: run('gcc', ['--version']).split('\n')[0], makeVersion: run('make', ['--version']).split('\n')[0],
  normalizedEnvironment,
  sourceValidation: { exactBaseAndPatchedTree: true, noWorktreeChangesBeyondPinnedIndex: true,
    noUntrackedOrIgnoredFiles: true, checkedBeforeAndAfterBuild: true, originalCheckoutUnmodified: true },
  buildIsolation: { freshSourceDirectory: true, freshOutputDirectory: true, freshHostToolExtraction: true, disabledHostTools },
  configuration: { name: lock.configuration.base, sha256: sha256(config), localVersion: lock.configuration.localVersion,
    contextTrackingUser: /^CONFIG_CONTEXT_TRACKING_USER=y$/m.test(config.toString()),
    userContextTrackingQualified: false, required: lock.configuration.required,
    forcedUserContextTrackingCompiled: true, irqAndRcuChecksCompiled: true },
  buildWorkaround: { generatedCopyOf: helper, sha256: sha256(readFileSync(join(source, helper))), sourceModified: false },
  customSections: { '.linux.sections': { sha256: sha256(sections), size: sections.byteLength },
    '.linux.initramfs': { sha256: sha256(initramfs), size: initramfs.byteLength } },
  artifact: { sha256: sha256(artifact), size: artifact.byteLength,
    imports: WebAssembly.Module.imports(module).map(({ module, name, kind }) => `${module}.${name}:${kind}`),
    exports: WebAssembly.Module.exports(module).map(({ name, kind }) => `${name}:${kind}`) },
  qualifications: { kernelCompiled: true, transparentPreemptionExecuted: false, signalCallbacks: false, execRetirement: false },
}
const published = join(work, 'entry-debug-kernel-build')
mkdirSync(published, { recursive: true })
const pendingArtifact = join(build, 'published-vmlinux.wasm')
copyFileSync(join(build, 'vmlinux.wasm'), pendingArtifact)
renameSync(pendingArtifact, join(published, 'vmlinux.wasm'))
const pendingRecord = join(build, 'entry-debug-kernel-result.json')
writeFileSync(pendingRecord, `${JSON.stringify(result, null, 2)}\n`)
renameSync(pendingRecord, join(work, 'entry-debug-kernel-result.json'))
// Full generated WAT/config/log files stay in the fresh output directory for
// audit; the stable artifact is replaced only after all validations succeeded.
console.log(JSON.stringify({ ...result, buildDirectory: build }, null, 2))

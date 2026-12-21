// SPDX-License-Identifier: MIT
// This new audit is independent of every previously published compiler lane.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value
const semanticKernel = (/** @type {{ hostCompilerVersion?: any, makeVersion?: any, [key: string]: any }} */ { hostCompilerVersion, makeVersion, ...record }) => {
  assert.equal(typeof hostCompilerVersion, 'string'); assert.equal(typeof makeVersion, 'string')
  return record
}
export const execReentryPins = Object.freeze({
  kernel: '349d54f749fd4aea43eb0fd34ed0788eeee848f6797432a8e232661b6475d246',
  user: 'b0b88309463b40b44c82d4b8eecdf419bcb38798707aaaad1c7296b3d6342d4b',
  replacement: '37cafc6c03e03c6ee61f532508211013e2147215344518895ea3754ab4117341',
  initcpio: 'bf04b57de254fafcfbfb0080092e13c68df168f37522f4bd508f1ab9f222b6f9',
})
const provenanceSha256 = "5e105cf60e5de4fb6536df91da930b2e0c83b8b4bfbfe592655c531017f8a7a9"
const kernelBuildSemanticSha256 = "f1270f111d023647e663c03670ff7c32f5bac85ba0e8a3bebefb65f8f8095357"

export async function bindExecReentryFixture(work, source) {
  const bytes = await readFile(join(work, 'exec-reentry-fixture-result.json'))
  const build = JSON.parse(bytes.toString('utf8'))
  assert.equal(build.format, 'chronolog-linux-exec-reentry-fixture/v1')
  const semantic = { ...build, kernelBuild: semanticKernel(build.kernelBuild) }
  delete semantic.kernelBuildResultSha256
  assert.equal(hash(JSON.stringify(sorted(semantic))), provenanceSha256, 'Changed exec-reentry provenance requires a new audit')
  for (const [name, expected] of Object.entries(execReentryPins)) {
    assert.equal(hash(source[name]), expected)
    assert.equal(build[name].sha256, expected)
    assert.equal(build[name].size, source[name].length)
  }
  const recordBytes = await readFile(join(work, 'entry-exec-kernel-result.json'))
  assert.equal(hash(recordBytes), build.kernelBuildResultSha256)
  const kernelBuild = JSON.parse(recordBytes.toString('utf8'))
  assert.deepEqual(kernelBuild, build.kernelBuild)
  assert.equal(hash(JSON.stringify(sorted(semanticKernel(kernelBuild)))), kernelBuildSemanticSha256)
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const sourceFiles = []
  const readSource = async (path, expected) => {
    const data = await readFile(join(root, path)), sha256 = hash(data)
    if (expected !== undefined) assert.equal(sha256, expected, `Changed native reentry source: ${path}`)
    sourceFiles.push({ path, sha256, size: data.length })
    return data
  }
  await readSource('experiments/linux-wasm/kernel-exec-reentry-fixture.mjs', build.recipeSha256)
  await readSource('experiments/linux-wasm/exec-reentry-probe.c', build.user.sourceSha256)
  await readSource('experiments/linux-wasm/exec-replacement-probe.c', build.replacement.sourceSha256)
  const lock = JSON.parse((await readSource('experiments/linux-wasm/entry-exec-source-lock.json', build.sourceLockSha256)).toString('utf8'))
  await readSource('experiments/linux-wasm/source-lock.json', lock.baseSourceLockSha256)
  await readSource(`experiments/linux-wasm/${lock.patch.file}`, lock.patch.sha256)
  await readSource('experiments/linux-wasm/kernel-entry-exec-build.mjs', kernelBuild.sourceProvenance.recipeSha256)
  assert.equal(lock.kernel.patchedTree, kernelBuild.sourceProvenance.patchedTree)
  assert.deepEqual(kernelBuild.abi, lock.abi)
  assert.deepEqual(kernelBuild.configuration.required, lock.configuration.required)
  const published = JSON.parse((await readSource('experiments/linux-wasm/entry-exec-kernel-observed-result.json')).toString('utf8'))
  const { generatedWatAudit, ...publishedBuild } = published
  assert.deepEqual(semanticKernel(publishedBuild), semanticKernel(kernelBuild))
  assert.deepEqual(generatedWatAudit.kernelWaitInventory, { wait32: 26, wait64: 2, notify: 2331 })
  assert.equal(generatedWatAudit.debugStateAddress, build.kernel.debugStateAddress)
  const tools = JSON.parse((await readSource('packages/wasm-apps/toolchain.json', kernelBuild.toolchain.descriptorSha256)).toString('utf8'))
  assert.equal(tools.compilerSha256, build.compilerSha256)
  assert.equal(tools.linkerSha256, build.linkerSha256)
  for (const file of build.runtime.files) {
    const data = await readFile(join(work, file.path))
    assert.equal(hash(data), file.sha256, `Changed pinned native boot helper: ${file.path}`)
    assert.equal(data.length, file.size)
  }
  return { name: 'exec-reentry', userInitializerAddress: build.user.initializerAddress, replacementInitializerAddress: build.replacement.initializerAddress,
    interruptAbi: lock.abi, buildResultSha256: hash(bytes), buildResultBase64: bytes.toString('base64'),
    provenanceSha256, build, sourceFiles, buildRecordSha256: hash(recordBytes),
    buildRecordBase64: recordBytes.toString('base64'), buildRecord: kernelBuild,
    buildRecordSemanticSha256: kernelBuildSemanticSha256, configurationSha256: kernelBuild.configuration.sha256 }
}

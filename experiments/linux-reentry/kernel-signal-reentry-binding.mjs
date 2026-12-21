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
export const signalReentryPins = Object.freeze({
  kernel: '834131716f33eddb5223e2b4f5b403499d44059f8164aa6da000469e92de519d',
  user: '141b9b4faa4906d8126d436b30dd88c88b47307074469cbb374f878880b5aa4a',
  initcpio: '7781f584d6396f2fd460172c9adc1253923b0d71658920000abed201826c95c0',
})
const provenanceSha256 = "2e3e502d4ea180c5f5f6fd80b53bbd60d642c3ca33fd138a4423fc145d2e7aee"
const kernelBuildSemanticSha256 = "f49d4e243b618f796e001b84844c45b978c05584a497e025e4eef4812fe7885e"

export async function bindSignalReentryFixture(work, source) {
  const bytes = await readFile(join(work, 'signal-reentry-fixture-result.json'))
  const build = JSON.parse(bytes.toString('utf8'))
  assert.equal(build.format, 'chronolog-linux-signal-reentry-fixture/v1')
  const semantic = { ...build, kernelBuild: semanticKernel(build.kernelBuild) }
  delete semantic.kernelBuildResultSha256
  assert.equal(hash(JSON.stringify(sorted(semantic))), provenanceSha256, 'Changed signal-reentry provenance requires a new audit')
  for (const [name, expected] of Object.entries(signalReentryPins)) {
    assert.equal(hash(source[name]), expected)
    assert.equal(build[name].sha256, expected)
    assert.equal(build[name].size, source[name].length)
  }
  const recordBytes = await readFile(join(work, 'entry-debug-kernel-result.json'))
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
  await readSource('experiments/linux-wasm/kernel-signal-reentry-fixture.mjs', build.recipeSha256)
  await readSource('experiments/linux-wasm/signal-reentry-probe.c', build.user.sourceSha256)
  const lock = JSON.parse((await readSource('experiments/linux-wasm/entry-debug-source-lock.json', build.sourceLockSha256)).toString('utf8'))
  await readSource('experiments/linux-wasm/source-lock.json', lock.baseSourceLockSha256)
  await readSource(`experiments/linux-wasm/${lock.patch.file}`, lock.patch.sha256)
  await readSource('experiments/linux-wasm/kernel-entry-debug-build.mjs', kernelBuild.sourceProvenance.recipeSha256)
  assert.equal(lock.kernel.patchedTree, kernelBuild.sourceProvenance.patchedTree)
  assert.deepEqual(kernelBuild.abi, lock.abi)
  assert.deepEqual(kernelBuild.configuration.required, lock.configuration.required)
  const published = JSON.parse((await readSource('experiments/linux-wasm/entry-debug-kernel-observed-result.json')).toString('utf8'))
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
  return { name: 'signal-reentry', userInitializerAddress: build.user.initializerAddress,
    interruptAbi: lock.abi, buildResultSha256: hash(bytes), buildResultBase64: bytes.toString('base64'),
    provenanceSha256, build, sourceFiles, buildRecordSha256: hash(recordBytes),
    buildRecordBase64: recordBytes.toString('base64'), buildRecord: kernelBuild,
    buildRecordSemanticSha256: kernelBuildSemanticSha256, configurationSha256: kernelBuild.configuration.sha256 }
}

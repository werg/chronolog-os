// SPDX-License-Identifier: MIT
// Offline composition of pinned wait lowering and Chronolog's native meter.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const pins = {
  kernel: 'eb32452d41c9c4389fcfdebe7dc1f8abc397e0cf8153f0f3c80c4b64d8bd77a2',
  user: 'b30bee2391245399ce384804b0b36c90a6fc44a7b0191b9baa0a13a6ffea26c6',
  initcpio: 'f85882ad20d2d59721df09a858d060b38a05008c1e6d1928143718bad5169c06',
}
const preemptionPins = {
  kernel: 'd7d32fe57c616b51d50317eb165fd64cc8679579e16b30793a7dad1cad55fd3c',
  user: '678923e80209534dd9310bce49be07ab62f4612052f6ec5f4e2b7dd4d1d1805c',
  initcpio: '17f17f4507fc406e610600dfcedbeabc807dbac4db45b91a043c3a6dbc4d3c63',
}
const preemptionProvenanceHash = '273cbd10924069449ca6da892f8ff8322e5943568c38307f47f209fdaf13ca9e'
const preemptionKernelBuildHash = 'f969a32d092134f615c53505861cadaa252c916e529f8a95287fcc2ec3631a81'
const privatePreemptionPins = {
  kernel: preemptionPins.kernel,
  user: '4c27862977b365de5bdeb7fb2ac136ea1ea2d6a8c1deff95c013fea3e9b37adc',
  initcpio: 'f9c2332f1f38960026b56d262cd99bd509a5676b10db1f2d1c90b4f412885e21',
}
const privatePreemptionProvenanceHash = 'cffcd0f1c09acee2ae6a09dd116c26915d83fb3476bc55bef8102623493d4a5c'
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value

function semanticKernelBuild(record) {
  assert.equal(typeof record.hostCompilerVersion, 'string')
  assert.equal(typeof record.makeVersion, 'string')
  const semantic = { ...record }
  delete semantic.hostCompilerVersion; delete semantic.makeVersion
  return semantic
}

async function bindPreemptionFixture(work, source, fixture) {
  const privateMemory = fixture === 'private-preemption'
  const fixturePins = privateMemory ? privatePreemptionPins : preemptionPins
  const provenanceHash = privateMemory ? privatePreemptionProvenanceHash : preemptionProvenanceHash
  const bytes = await readFile(join(work, privateMemory ? 'private-preemption-fixture-result.json' : 'preemption-fixture-result.json'))
  const build = JSON.parse(bytes.toString('utf8'))
  assert.equal(build.format, privateMemory ? 'chronolog-linux-private-preemption-fixture/v1' : 'chronolog-linux-logical-preemption-fixture/v1')
  // Only the nested record's encoding and declared host-version observations
  // may vary. Every other field, including unknown additions, remains pinned.
  const semantic = { ...build, kernelBuild: semanticKernelBuild(build.kernelBuild) }
  delete semantic.kernelBuildResultSha256
  assert.equal(hash(JSON.stringify(sorted(semantic))), provenanceHash,
    'Changed logical-preemption provenance requires a new audit')
  for (const name of ['kernel', 'user', 'initcpio']) {
    assert.equal(build[name].sha256, fixturePins[name])
    assert.equal(build[name].size, source[name].length)
  }
  const buildRecord = await readFile(join(work, 'preemption-kernel-result.json'))
  assert.equal(hash(buildRecord), build.kernelBuildResultSha256, 'Changed logical-preemption kernel build record')
  const kernelBuild = JSON.parse(buildRecord.toString('utf8'))
  assert.equal(kernelBuild.format, 'chronolog-linux-wasm-preemption-kernel-build/v1')
  assert.deepEqual(kernelBuild, build.kernelBuild, 'Fixture and kernel provenance disagree')
  assert.equal(hash(JSON.stringify(sorted(semanticKernelBuild(kernelBuild)))), preemptionKernelBuildHash,
    'Changed logical-preemption kernel build semantics require a new audit')

  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const sourceFiles = []
  const readSource = async (path, expected) => {
    const content = await readFile(join(root, path))
    const sha256 = hash(content)
    if (expected !== undefined) assert.equal(sha256, expected, `Changed logical-preemption source: ${path}`)
    sourceFiles.push({ path, sha256, size: content.length })
    return content
  }
  await readSource(privateMemory ? 'experiments/linux-wasm/kernel-private-preemption-fixture.mjs' : 'experiments/linux-wasm/kernel-preemption-fixture.mjs', build.recipeSha256)
  await readSource(privateMemory ? 'experiments/linux-wasm/private-preemption-probe.c' : 'experiments/linux-wasm/preemption-probe.c', build.user.sourceSha256)
  const sourceLock = JSON.parse((await readSource('experiments/linux-wasm/preemption-source-lock.json', build.sourceLockSha256)).toString('utf8'))
  assert.equal(sourceLock.format, 'chronolog-linux-wasm-preemption-source/v1')
  assert.equal(sourceLock.baseSourceLock, 'source-lock.json')
  assert.equal(sourceLock.patch.file, 'preemption-kernel.patch')
  const provenance = kernelBuild.sourceProvenance
  const baseLock = JSON.parse((await readSource('experiments/linux-wasm/source-lock.json', sourceLock.baseSourceLockSha256)).toString('utf8'))
  await readSource('experiments/linux-wasm/preemption-kernel.patch', sourceLock.patch.sha256)
  await readSource('experiments/linux-wasm/kernel-preemption-build.mjs', provenance.recipeSha256)
  assert.deepEqual(provenance, {
    commit: sourceLock.kernel.commit, baseTree: sourceLock.kernel.baseTree, patchedTree: sourceLock.kernel.patchedTree,
    patchSha256: sourceLock.patch.sha256, sourceLockSha256: build.sourceLockSha256,
    baseSourceLockSha256: sourceLock.baseSourceLockSha256, recipeSha256: provenance.recipeSha256,
    patchedFiles: sourceLock.patch.files,
  })
  assert.equal(sourceLock.kernel.commit, baseLock.sources.tomblKernel.commit)
  assert.equal(sourceLock.kernel.url, baseLock.sources.tomblKernel.url)
  assert.deepEqual(kernelBuild.abi, sourceLock.abi)
  assert.equal(build.kernel.export, 'interrupt_user')
  assert.equal(build.kernel.export, sourceLock.abi.interruptExport)
  assert.equal(build.kernel.signature, sourceLock.abi.signature)
  assert.equal(kernelBuild.artifact.sha256, preemptionPins.kernel)
  assert.equal(kernelBuild.artifact.size, source.kernel.length)
  assert.equal(kernelBuild.configuration.name, sourceLock.configuration.base)
  assert.equal(kernelBuild.configuration.localVersion, sourceLock.configuration.localVersion)
  assert.equal(kernelBuild.configuration.userContextTrackingQualified, sourceLock.configuration.userContextTrackingQualified)
  const toolchain = JSON.parse((await readSource('packages/wasm-apps/toolchain.json', kernelBuild.toolchain.descriptorSha256)).toString('utf8'))
  assert.equal(kernelBuild.toolchain.descriptorSha256, baseLock.probeCompiler.descriptorSha256)
  assert.equal(kernelBuild.toolchain.archiveSha256, toolchain.archive.sha256)
  assert.equal(kernelBuild.toolchain.compilerSha256, toolchain.compilerSha256)
  assert.equal(kernelBuild.toolchain.linkerSha256, toolchain.linkerSha256)
  assert.equal(build.compilerSha256, toolchain.compilerSha256)
  assert.equal(build.linkerSha256, toolchain.linkerSha256)
  // The fixture helper consumes the published observation too. Its added WAT
  // inventory is evidence, while its complete build semantics must still match.
  const published = JSON.parse((await readSource('experiments/linux-wasm/preemption-kernel-observed-result.json')).toString('utf8'))
  const { generatedWatAudit, ...publishedBuild } = published
  assert.deepEqual(semanticKernelBuild(publishedBuild), semanticKernelBuild(kernelBuild))
  return { name: fixture, userInitializerAddress: privateMemory ? 1048 : 1052, interruptAbi: sourceLock.abi,
    buildResultSha256: hash(bytes), buildResultBase64: bytes.toString('base64'),
    provenanceSha256: provenanceHash, build, sourceFiles,
    buildRecordSha256: hash(buildRecord), buildRecordBase64: buildRecord.toString('base64'),
    buildRecord: kernelBuild, buildRecordSemanticSha256: preemptionKernelBuildHash,
    configurationSha256: kernelBuild.configuration.sha256 }
}

const limits = {
  kernel: { maxMemoryBytes: 32 * 1024 * 1024, stackMemoryBytes: 1024 * 1024, constructorFuelLimit: 2_000_000 },
  user: { maxMemoryBytes: 16 * 1024 * 1024, stackMemoryBytes: 4 * 65_536, constructorFuelLimit: 100_000 },
}

export async function prepareAutomaticUserProbe(work, binaryenPath, compilerPath, {
  cacheOnly = false, fixture = 'native-user',
} = {}) {
  assert.ok(['native-user', 'logical-preemption', 'private-preemption', 'signal', 'exec'].includes(fixture), 'Unknown audited native fixture')
  work = resolve(work)
  binaryenPath = resolve(binaryenPath)
  compilerPath = resolve(compilerPath)
  const compilerRoot = resolve(dirname(compilerPath), '../..')
  const packageInfo = JSON.parse(await readFile(join(dirname(binaryenPath), 'package.json'), 'utf8'))
  assert.equal(packageInfo.name, 'binaryen'); assert.equal(packageInfo.version, '123.0.0')
  const source = {
    kernel: new Uint8Array(await readFile(join(work, 'kernel-build/vmlinux.wasm'))),
    user: new Uint8Array(await readFile(join(work, 'probe.wasm'))),
    initcpio: new Uint8Array(await readFile(join(work, 'initramfs.cpio'))),
  }
  const fixtureBinding = fixture === 'native-user' ? { name: fixture, userInitializerAddress: 1412 }
    : fixture === 'signal' ? await (await import('./kernel-signal-binding.mjs')).signalFixtureBinding(work, source)
    : fixture === 'exec' ? await (await import('./kernel-exec-binding.mjs')).execFixtureBinding(work, source)
    : await bindPreemptionFixture(work, source, fixture)
  const sourceHashes = fixture === 'native-user' ? pins : fixture === 'private-preemption' ? privatePreemptionPins
    : fixture === 'signal' || fixture === 'exec' ? fixtureBinding.sourceHashes : preemptionPins
  for (const [name, bytes] of Object.entries(source)) assert.equal(hash(bytes), sourceHashes[name], `Changed ${name} fixture requires a new audit`)
  const binaryenHash = hash(await readFile(binaryenPath))
  const recipeHash = hash(await readFile(fileURLToPath(import.meta.url)))
  const canonicalRoot = join(compilerRoot, 'packages/canonical/src')
  const canonicalFiles = (await readdir(canonicalRoot, { recursive: true }))
    .filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts')).sort()
  const compilerPaths = [compilerPath, join(compilerRoot, 'packages/materializer/src/wasm-instrumentation.ts'),
    ...canonicalFiles.map(name => join(canonicalRoot, name)),
    ...['packages/canonical/package.json', 'package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'tsconfig.base.json']
      .map(path => join(compilerRoot, path))]
  const compilerSources = []
  const inventoryPath = join(compilerRoot, 'tools/prototypes/native-program-inventory.mjs')
  const hasInventory = (await readdir(dirname(inventoryPath))).includes('native-program-inventory.mjs')
  if (fixture === 'signal' || fixture === 'exec') {
    assert.ok(hasInventory, 'Context qualification requires independent prepared-state inventory')
  }
  if (hasInventory) compilerPaths.push(inventoryPath)
  for (const path of compilerPaths) compilerSources.push({ path: relative(compilerRoot, path), hash: hash(await readFile(path)) })
  const cachePath = join(work, 'kernel-auto-programs.json')
  let manifest
  try {
    const cached = JSON.parse(await readFile(cachePath, 'utf8'))
    if (cached.recipeHash === recipeHash && cached.binaryenHash === binaryenHash &&
        JSON.stringify(cached.sourceHashes) === JSON.stringify(sourceHashes) &&
        JSON.stringify(cached.fixture) === JSON.stringify(fixtureBinding) &&
        JSON.stringify(cached.compilerSources) === JSON.stringify(compilerSources) &&
        JSON.stringify(cached.limits) === JSON.stringify(limits)) manifest = cached
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (!manifest) {
    assert.ok(!cacheOnly, 'AUTOMATIC_PREPARED_ARTIFACT_STALE: run the bounded offline preparation again')
    const { default: binaryen } = await import(pathToFileURL(binaryenPath).href)
    const { register } = await import(pathToFileURL(join(compilerRoot, 'node_modules/tsx/dist/esm/api/index.mjs')).href)
    const unregister = register()
    let compiler
    try { compiler = await import(pathToFileURL(compilerPath).href) } finally { await unregister() }
    const programs = {}
    for (const name of ['kernel', 'user']) {
      let module = binaryen.readBinary(source[name])
      module.setFeatures(binaryen.Features.All)
      if (name === 'kernel') {
        module.addFunctionImport('chronolog_wait_probe_wait32', 'chronolog_wait_probe', 'wait32',
          binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i64]), binaryen.i32)
        module.addFunctionImport('chronolog_wait_probe_wait64', 'chronolog_wait_probe', 'wait64',
          binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i64, binaryen.i64]), binaryen.i32)
        module.addFunctionImport('chronolog_wait_probe_notify', 'chronolog_wait_probe', 'notify',
          binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32)
        let text = module.emitText()
        module.dispose()
        const counts = { wait32: 0, wait64: 0, notify: 0 }
        const total = [...text.matchAll(/^\s*\(memory\.atomic\.(?:wait32|wait64|notify)\b/gm)].length
        text = text.replace(/^(\s*)\(memory\.atomic\.(wait32|wait64|notify)(?: offset=(\d+))?$/gm,
          (_match, indent, kind, offset) => {
            counts[kind]++
            return `${indent}(call $chronolog_wait_probe_${kind} (i32.const ${offset ?? 0})`
          })
        assert.deepEqual(counts, fixtureBinding.waitCounts ?? { wait32: 26, wait64: 2, notify: 2331 })
        assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), total)
        module = binaryen.parseText(text)
        module.setFeatures(binaryen.Features.All)
      } else {
        module.addFunctionImport('chronolog_user_initializer_wait32', 'chronolog_user_initializer', 'wait32',
          binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i64]), binaryen.i32)
        module.addFunctionImport('chronolog_user_initializer_notify', 'chronolog_user_initializer', 'notify',
          binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32)
        let text = module.emitText()
        module.dispose()
        const counts = { wait32: 0, notify: 0 }
        const total = [...text.matchAll(/^\s*\(memory\.atomic\.(?:wait32|wait64|notify)\b/gm)].length
        text = text.replace(/^(\s*)\(memory\.atomic\.(wait32|notify)(?: offset=(\d+))?$/gm,
          (_match, indent, kind, offset) => {
            counts[kind]++
            return `${indent}(call $chronolog_user_initializer_${kind} (i32.const ${offset ?? 0})`
          })
        assert.deepEqual(counts, { wait32: 1, notify: 1 })
        assert.equal(total, 2)
        module = binaryen.parseText(text)
        module.setFeatures(binaryen.Features.All)
      }
      const mutable = []
      for (let index = 0; index < module.getNumGlobals(); index++) {
        const info = binaryen.getGlobalInfo(module.getGlobalByIndex(index))
        if (!info.mutable) continue
        assert.equal(info.type, binaryen.i32)
        const exported = `chronolog_auto_original_${index}`
        module.addGlobalExport(info.name, exported)
        mutable.push({ internal: info.name, exported })
      }
      const normalized = new Uint8Array(module.emitBinary())
      module.dispose()
      const normalizedHash = hash(normalized)
      await writeFile(join(work, `kernel-auto-${name}-normalized.wasm`), normalized)
      await writeFile(join(work, `kernel-auto-${name}-compile-options.json`), JSON.stringify({
        expectedSourceHash: normalizedHash, originalGlobals: mutable, ...limits[name],
      }, null, 2) + '\n')
      let compiled
      try {
        compiled = await compiler.compilePinnedNativeWasmContinuation(normalized, {
          expectedSourceHash: normalizedHash, originalGlobals: mutable, ...limits[name],
        }, { onStage: stage => process.stdout.write(`Preparing ${name}: ${stage}\n`) })
      } catch (error) { throw new Error(`Native ${name} compiler: ${String(error)}`, { cause: error }) }
      const { bytes, ...metadata } = compiled
      const file = `kernel-auto-${name}.wasm`
      await writeFile(join(work, file), bytes)
      programs[name] = { ...metadata, sourceHash: sourceHashes[name], normalizedHash,
        hash: hash(bytes), size: bytes.length, file }
    }
    manifest = { format: 'chronolog-native-automatic-probe-programs/v1', recipeHash, binaryenHash,
      binaryenVersion: packageInfo.version, sourceHashes, fixture: fixtureBinding, compilerSources, limits, programs }
    await writeFile(cachePath, JSON.stringify(manifest, null, 2) + '\n')
  }
  const programs = {}
  assert.equal(manifest.format, 'chronolog-native-automatic-probe-programs/v1')
  assert.deepEqual(Object.keys(manifest.programs).sort(), ['kernel', 'user'])
  const inventory = hasInventory ? await import(pathToFileURL(inventoryPath).href) : null
  for (const [name, metadata] of Object.entries(manifest.programs)) {
    assert.equal(metadata.file, `kernel-auto-${name}.wasm`, 'Unexpected prepared artifact name')
    assert.equal(metadata.sourceHash, sourceHashes[name], 'Unexpected prepared source identity')
    assert.equal(metadata.maxMemoryBytes, limits[name].maxMemoryBytes)
    assert.equal(metadata.stackPages * 65_536, limits[name].stackMemoryBytes)
    assert.equal(metadata.constructorFuelLimit, limits[name].constructorFuelLimit)
    const bytes = new Uint8Array(await readFile(join(work, metadata.file)))
    assert.equal(hash(bytes), metadata.hash, 'Corrupt automatic compiler cache')
    if (inventory) {
      assert.ok(metadata.inventory, 'Missing prepared state inventory')
      inventory.validateNativeContinuationInventory(metadata, bytes)
    }
    programs[name] = { ...metadata, bytes, source: source[name], module: new WebAssembly.Module(bytes) }
  }
  return { manifest, programs, initcpio: source.initcpio, sourceKernel: source.kernel }
}

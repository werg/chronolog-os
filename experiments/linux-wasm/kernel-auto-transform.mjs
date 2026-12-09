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
const limits = {
  kernel: { maxMemoryBytes: 32 * 1024 * 1024, stackMemoryBytes: 1024 * 1024, constructorFuelLimit: 2_000_000 },
  user: { maxMemoryBytes: 16 * 1024 * 1024, stackMemoryBytes: 4 * 65_536, constructorFuelLimit: 100_000 },
}

export async function prepareAutomaticUserProbe(work, binaryenPath, compilerPath, { cacheOnly = false } = {}) {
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
  for (const [name, bytes] of Object.entries(source)) assert.equal(hash(bytes), pins[name], `Changed ${name} fixture requires a new audit`)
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
  for (const path of compilerPaths) compilerSources.push({ path: relative(compilerRoot, path), hash: hash(await readFile(path)) })
  const cachePath = join(work, 'kernel-auto-programs.json')
  let manifest
  try {
    const cached = JSON.parse(await readFile(cachePath, 'utf8'))
    if (cached.recipeHash === recipeHash && cached.binaryenHash === binaryenHash &&
        JSON.stringify(cached.sourceHashes) === JSON.stringify(pins) &&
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
        assert.deepEqual(counts, { wait32: 26, wait64: 2, notify: 2331 })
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
      programs[name] = { ...metadata, sourceHash: pins[name], normalizedHash,
        hash: hash(bytes), size: bytes.length, file }
    }
    manifest = { format: 'chronolog-native-automatic-probe-programs/v1', recipeHash, binaryenHash,
      binaryenVersion: packageInfo.version, sourceHashes: pins, compilerSources, limits, programs }
    await writeFile(cachePath, JSON.stringify(manifest, null, 2) + '\n')
  }
  const programs = {}
  for (const [name, metadata] of Object.entries(manifest.programs)) {
    const bytes = new Uint8Array(await readFile(join(work, metadata.file)))
    assert.equal(hash(bytes), metadata.hash, 'Corrupt automatic compiler cache')
    programs[name] = { ...metadata, bytes, source: source[name], module: new WebAssembly.Module(bytes) }
  }
  return { manifest, programs, initcpio: source.initcpio, sourceKernel: source.kernel }
}

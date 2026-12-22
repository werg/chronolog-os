// SPDX-License-Identifier: MIT
// Offline compiler for one content-pinned real-kernel/raw-C experiment.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const pins = {
  kernel: 'eb32452d41c9c4389fcfdebe7dc1f8abc397e0cf8153f0f3c80c4b64d8bd77a2',
  user: 'b30bee2391245399ce384804b0b36c90a6fc44a7b0191b9baa0a13a6ffea26c6',
  initcpio: 'f85882ad20d2d59721df09a858d060b38a05008c1e6d1928143718bad5169c06',
}
const passKeys = [
  'asyncify-imports', 'asyncify-ignore-imports', 'asyncify-ignore-indirect', 'asyncify-onlylist',
  'asyncify-whitelist', 'asyncify-removelist', 'asyncify-blacklist', 'asyncify-addlist',
  'asyncify-propagate-addlist', 'asyncify-relocatable', 'asyncify-asserts', 'asyncify-verbose',
  'asyncify-memory', 'asyncify-in-secondary-memory', 'asyncify-secondary-memory-size',
]

export async function prepareNativeUserProbe(work, compilerPath) {
  compilerPath = resolve(compilerPath)
  const packageInfo = JSON.parse(await readFile(join(dirname(compilerPath), 'package.json'), 'utf8'))
  assert.equal(packageInfo.name, 'binaryen')
  assert.equal(packageInfo.version, '123.0.0')
  const source = {
    kernel: new Uint8Array(await readFile(join(work, 'kernel-build/vmlinux.wasm'))),
    user: new Uint8Array(await readFile(join(work, 'probe.wasm'))),
    initcpio: new Uint8Array(await readFile(join(work, 'initramfs.cpio'))),
  }
  for (const [name, bytes] of Object.entries(source)) assert.equal(hash(bytes), pins[name], `Changed ${name} fixture requires a new audit`)
  const compilerHash = hash(await readFile(compilerPath))
  const recipeHash = hash(await readFile(fileURLToPath(import.meta.url)))
  const cachePath = join(work, 'kernel-user-programs.json')
  let manifest
  try {
    const cached = JSON.parse(await readFile(cachePath, 'utf8'))
    if (cached.recipeHash === recipeHash && cached.compilerHash === compilerHash &&
        JSON.stringify(cached.sourceHashes) === JSON.stringify(pins)) manifest = cached
  } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error }
  if (!manifest) {
    const { default: binaryen } = await import(pathToFileURL(compilerPath).href)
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
        text = ''
      }
      // The exact kernel and user fixture both normalize all passive data in
      // their start function and have static tables. No generic admission here.
      const mutable = []
      for (let index = 0; index < module.getNumGlobals(); index++) {
        const info = binaryen.getGlobalInfo(module.getGlobalByIndex(index))
        if (!info.mutable) continue
        assert.equal(info.type, binaryen.i32)
        const exported = `chronolog_probe_original_${index}`
        module.addGlobalExport(info.name, exported)
        mutable.push({ internal: info.name, exported })
      }
      const before = new WebAssembly.Module(module.emitBinary())
      const imports = WebAssembly.Module.imports(before).filter(item => item.kind === 'function')
        .map(item => `${item.module}.${item.name}`)
      const saved = passKeys.map(key => [key, binaryen.getPassArgument(key)])
      const optimize = binaryen.getOptimizeLevel(), shrink = binaryen.getShrinkLevel(), debug = binaryen.getDebugInfo()
      const stackPages = name === 'kernel' ? 16 : 4
      try {
        for (const key of passKeys) binaryen.setPassArgument(key, null)
        binaryen.setPassArgument('asyncify-imports', imports.join(','))
        binaryen.setPassArgument('asyncify-in-secondary-memory', '1')
        binaryen.setPassArgument('asyncify-secondary-memory-size', String(stackPages))
        binaryen.setOptimizeLevel(0); binaryen.setShrinkLevel(0); binaryen.setDebugInfo(false)
        module.runPasses(['asyncify'])
        module.addMemoryExport('asyncify_memory', 'chronolog_probe_stack')
        const globals = []
        for (let index = 0; index < module.getNumGlobals(); index++) {
          const info = binaryen.getGlobalInfo(module.getGlobalByIndex(index))
          if (!info.mutable) continue
          assert.equal(info.type, binaryen.i32)
          const exported = `chronolog_probe_saved_${index}`
          module.addGlobalExport(info.name, exported)
          globals.push(exported)
        }
        assert.ok(module.validate(), `Invalid transformed ${name}`)
        const bytes = new Uint8Array(module.emitBinary())
        const file = `kernel-user-${name}.wasm`
        await writeFile(join(work, file), bytes)
        programs[name] = { sourceHash: pins[name], hash: hash(bytes), size: bytes.length, file, globals, mutable, stackPages }
      } finally {
        for (const [key, value] of saved) binaryen.setPassArgument(key, value)
        binaryen.setOptimizeLevel(optimize); binaryen.setShrinkLevel(shrink); binaryen.setDebugInfo(debug)
        module.dispose()
      }
    }
    manifest = { format: 'chronolog-native-user-probe-programs/v1', recipeHash, compilerHash,
      binaryenVersion: packageInfo.version, sourceHashes: pins, programs }
    await writeFile(cachePath, JSON.stringify(manifest, null, 2) + '\n')
  }
  const programs = {}
  for (const [name, metadata] of Object.entries(manifest.programs)) {
    const bytes = new Uint8Array(await readFile(join(work, metadata.file)))
    assert.equal(hash(bytes), metadata.hash, 'Corrupt offline compiler cache')
    programs[name] = { ...metadata, bytes, source: source[name], module: new WebAssembly.Module(bytes) }
  }
  return { manifest, programs, initcpio: source.initcpio, sourceKernel: source.kernel }
}

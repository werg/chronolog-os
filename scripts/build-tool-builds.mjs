#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Make the one-shot builds (lowered and metered, Chronolog's `wasiProcV3Build`) of the image's
// large coding tools and of Clang, once, at pack time:
//   node scripts/build-tool-builds.mjs
// Writes packages/nix-autoport/artifacts/tool-builds/<CAS root>.wasm (image files, packed into the
// OS image archive) and packages/nix-autoport/tool-builds.json (committed): each build by its key,
// with the tool, source SHA-256, memory, lowering, byte count and CAS root. Image preparation pins
// those roots (`tool.builds`) without building or storing anything; hosts store them
// (`storeOsImageBuilds`) and devices fetch the one a run takes (packages/wasm-os/src/os.mjs).
// scripts/pack-os-image.mjs runs this first. Needs the tools installed and Clang fetched
// (scripts/fetch-clang-image.mjs), else their builds are left out and those tools build on first use.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ContentAddressedStore, MemoryBytesStore, putBlobDag, wasiProcV3Build, wasiProcV3BuildKey } from '@chronolog/peer-session/kernel'
import { imageToolBuildSources, TOOL_BUILDS_DIR } from '../packages/wasm-os/src/os.mjs'
import { TOOL_BUILDS_FORMAT, toolBuildsIndex } from '../packages/wasm-os/src/wasi-package.mjs'
import { IMAGE_DIR } from './fetch-os-image.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/**
 * Build every program `sources` lists (`imageToolBuildSources`) for each of its lowerings, write the
 * builds below `dir`/artifacts/tool-builds/ (removing builds no longer made) and their index to
 * `dir`/tool-builds.json; returns the index. `build` and `buildKey` are the kernel's.
 */
export async function buildToolBuilds(/** @type {{ dir?: any, sources?: any, build?: any, buildKey?: any, log?: any }} */ { dir = IMAGE_DIR, sources, build = wasiProcV3Build, buildKey = wasiProcV3BuildKey, log = () => {} } = {}) {
  sources ??= await imageToolBuildSources({ dir })
  const out = join(dir, 'artifacts', TOOL_BUILDS_DIR)
  mkdirSync(out, { recursive: true })
  const programs = {}
  for (const { name, bytes, maxMemoryBytes, lowerings } of sources) {
    const sourceHash = sha256(bytes)
    for (const lowering of lowerings) {
      const key = buildKey(sourceHash, { maxMemoryBytes, lowering })
      if (Object.hasOwn(programs, key)) continue
      let built
      try { built = build(bytes, { maxMemoryBytes, lowering }) }
      catch (cause) { throw new Error(`TOOL_BUILD_FAILED:${name}:${lowering}: ${/** @type {{ message?: string } | null | undefined} */ (cause)?.message ?? cause}`, { cause }) }
      // The root a device reads the build by, as `putBlobDag` stores it anywhere
      const { hash: root } = await putBlobDag(new ContentAddressedStore({ store: new MemoryBytesStore() }), built, 'public')
      writeFileSync(join(out, `${root}.wasm`), built)
      programs[key] = { tool: name, sourceHash, maxMemoryBytes, lowering, bytes: built.byteLength, root }
      log(`${name} ${lowering}: ${(built.byteLength / 2 ** 20).toFixed(1)} MiB -> ${key.slice(0, 12)}`)
    }
  }
  for (const file of readdirSync(out)) {
    if (!Object.values(programs).some(program => file === `${program.root}.wasm`)) rmSync(join(out, file), { force: true })
  }
  const sorted = Object.fromEntries(Object.keys(programs).sort().map(key => [key, programs[key]]))
  const index = toolBuildsIndex({ format: TOOL_BUILDS_FORMAT, dir: TOOL_BUILDS_DIR, programs: sorted })
  if (!index) throw new Error('TOOL_BUILDS_INDEX_INVALID')
  writeFileSync(join(dir, 'tool-builds.json'), JSON.stringify(index, null, 1) + '\n')
  return index
}

if (process.argv[1] === import.meta.filename) {
  if (!existsSync(join(IMAGE_DIR, 'preinstalled.json'))) throw new Error(`TOOL_BUILDS_NO_IMAGE:${IMAGE_DIR}`)
  const index = await buildToolBuilds({ log: line => console.log(line) })
  console.log(`wrote ${Object.keys(index.programs).length} builds and packages/nix-autoport/tool-builds.json`)
}

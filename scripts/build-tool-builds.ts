#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Make the one-shot builds (lowered and metered, Chronolog's `wasiProcV3Build`) of the image's
// large coding tools, once, at pack time:
//   node scripts/build-tool-builds.mjs
// Writes packages/nix-autoport/artifacts/tool-builds/<CAS root>.wasm (image files, packed into the
// OS image archive) and packages/nix-autoport/tool-builds.json (committed): each build by its key,
// with the tool, source SHA-256, memory, byte count and CAS root. Image preparation pins
// those roots (`tool.builds`) without building or storing anything; hosts store them
// (`storeOsImageBuilds`) and devices fetch the one a run takes (packages/wasm-os/src/os.mjs).
// scripts/pack-os-image.mjs runs this first. A tool that is not installed is left out, and builds on
// first use.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ContentAddressedStore, MemoryBytesStore, putBlobDag, wasiProcV3Build } from '@chronolog/peer-session/kernel'
import { imageToolBuildSources, TOOL_BUILDS_DIR } from '../packages/wasm-os/src/os.ts'
import { TOOL_BUILDS_FORMAT, toolBuildKey, toolBuildsIndex, toolLowering } from '../packages/wasm-os/src/wasi-package.ts'
import { IMAGE_DIR } from './fetch-os-image.ts'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/**
 * Build every program `sources` lists (`imageToolBuildSources`), write the
 * builds below `dir`/artifacts/tool-builds/ (removing builds no longer made) and their index to
 * `dir`/tool-builds.json; returns the index. `build` is the kernel's.
 */
export async function buildToolBuilds({ dir = IMAGE_DIR, sources, build = wasiProcV3Build, log = () => {} }: { dir?: any, sources?: any, build?: any, log?: any } = {}) {
  sources ??= imageToolBuildSources()
  const out = join(dir, 'artifacts', TOOL_BUILDS_DIR)
  mkdirSync(out, { recursive: true })
  const programs: Record<string, { tool: string, sourceHash: string, maxMemoryBytes: number | undefined, bytes: number, root: string }> = {}
  for (const { name, bytes, maxMemoryBytes } of sources) {
    const key = toolBuildKey(bytes, maxMemoryBytes)
    if (Object.hasOwn(programs, key)) continue
    let built
    try { built = build(bytes, { maxMemoryBytes, lowering: toolLowering(bytes) }) }
    catch (cause) { throw new Error(`TOOL_BUILD_FAILED:${name}: ${(cause as { message?: string } | null | undefined)?.message ?? cause}`, { cause }) }
    // The root a device reads the build by, as `putBlobDag` stores it anywhere
    const { hash: root } = await putBlobDag(new ContentAddressedStore({ store: new MemoryBytesStore() }), built, 'public')
    writeFileSync(join(out, `${root}.wasm`), built)
    programs[key] = { tool: name, sourceHash: sha256(bytes), maxMemoryBytes, bytes: built.byteLength, root }
    log(`${name}: ${(built.byteLength / 2 ** 20).toFixed(1)} MiB -> ${key.slice(0, 12)}`)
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

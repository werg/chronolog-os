// SPDX-License-Identifier: MIT
// Browser-safe: the image's Bun (packages/bun) as /usr/bin/bun and bunx. It is there as a job only: the form for single
// commands would add 82 MB to the image.
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { withCasBatch } from './internal/util.ts'
import { BUN_LIMITS } from './program-limits.ts'
import { putWasiToolPackage, toolLimits } from './wasi-package.ts'

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'
type ProgramLimits = import('./wasi-package.ts').ProgramLimits

/** `bun.json`, the index of the packed Bun runtime. */
export interface BunImageIndex {
  format: string
  dir: string
  files: Record<string, string> // path below `dir` -> its SHA-256
  limits: ProgramLimits
  bun: string
}

export const BUN_IMAGE_FORMAT = 'chronolog-os-bun-image/v1'
export const BUN_COMMANDS = Object.freeze(['bun', 'bunx'])
export const BUN_PROGRAM = 'bin/bun.wasm'
export { BUN_LIMITS }
export const BUN_IMAGE_REQUIRED = Object.freeze([BUN_PROGRAM])

/** The index, or an error naming what is invalid or missing. */
export function bunImageIndex(index: BunImageIndex): BunImageIndex {
  if (index?.format !== BUN_IMAGE_FORMAT || typeof index.dir !== 'string' || typeof index.bun !== 'string' ||
      !index.files || typeof index.files !== 'object') throw new Error('BUN_IMAGE_INDEX_INVALID')
  const lacks = BUN_IMAGE_REQUIRED.find(path => !Object.hasOwn(index.files, path))
  if (lacks !== undefined) throw new Error(`BUN_IMAGE_FILE_MISSING:${lacks}`)
  toolLimits(index.limits)
  return index
}

/**
 * Store the image's Bun in `cas` and return `{ command: pkgRef }` for BUN_COMMANDS. `continuation` is its job program, stored.
 */
export async function bunImagePackages(cas: ContentAddressedStore, { index, readFile, continuation = null }: {
  index: BunImageIndex
  readFile: (path: string) => Uint8Array | Promise<Uint8Array>
  continuation?: string | null
}): Promise<Record<string, string>> {
  const { dir, limits, bun } = bunImageIndex(index)
  const bytes = await readFile(`${dir}/${BUN_PROGRAM}`)
  return withCasBatch(cas, async (store: ContentAddressedStore) => {
    const wasmRef = casRef((await putBlobDag(store, bytes, 'public')).hash)
    const { ref } = await putWasiToolPackage(store, {
      name: 'bun',
      version: bun,
      wasmRef,
      binName: 'bun',
      commands: BUN_COMMANDS,
      limits,
      builds: null,
      continuation,
      description: `Bun ${bun}`,
    })
    return Object.fromEntries(BUN_COMMANDS.map(command => [command, ref]))
  })
}

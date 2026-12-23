// Handwritten because postprocess.mjs is hashed into the published image's recipe, so it cannot carry JSDoc.

import type { Dropped, OutputBinary, OutputManifest } from '../wasm-os/src/nix/binary.mjs'
export type { Dropped, OutputBinary, OutputManifest }

export function fileKind(bytes: Uint8Array): 'wasm' | 'elf' | 'script' | null

export function wasmSections(bytes: Uint8Array): {
  sections: { id: number, name?: string }[]
  imports: string[]
  functionNames: string[]
  usesExceptions: boolean
}

export function elfInfo(bytes: Uint8Array): { machine: number | null, static: boolean, reason?: string }

export function rewriteStorePaths(bytes: Uint8Array, options: {
  ownPaths: readonly string[]
  carried: ReadonlySet<string>
  prefix: string
  commands?: boolean
}): { bytes: Uint8Array, rewritten: string[], unresolved: string[] }

export function sortExecutables(binDir: string, target: string): {
  candidates: { name: string, bytes: Uint8Array, path: string }[]
  dropped: Dropped[]
}

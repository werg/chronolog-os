// SPDX-License-Identifier: MIT
// What a converted output's `autoport.json` says, and what kind of file a program is.
// packages/nix-autoport/postprocess.mjs writes that file; it runs alone inside the Nix build, so it has
// readers of its own.

export type Dropped = { name: string, reason: string, interpreter?: string, detail?: string }
/** One entry of `binaries`: a converted program (with its `file`), or an alias of one. */
export interface OutputBinary {
  name: string
  aliasOf?: string
  kind?: string
  sourceSha256?: string
  sourceBytes?: number
  compatStubs?: string[]
  limits?: { maxMemoryBytes: number } // the memory it needs, where an OS command's usual is too little
  file?: string
  sha256?: string
  bytes?: number
}
/** `autoport.json`. */
export interface OutputManifest {
  format: string
  target: string
  attr: string
  pname: string
  version: string
  nixpkgsRev: string
  overlaySha256: string
  primary: string | null
  binaries: OutputBinary[]
  dropped: Dropped[]
  data: { root: string, dirs: string[], files: number, bytes: number, prefix: string } | null
  storePaths: { rewritten: string[], unresolved: string[] }
}

/** `wasm`, `elf` or `script` from the first bytes, else null. */
export function fileKind(bytes: Uint8Array): 'wasm' | 'elf' | 'script' | null {
  const starts = (...magic: number[]) => magic.every((byte, i) => bytes[i] === byte)
  return starts(0, 0x61, 0x73, 0x6d) ? 'wasm' : starts(0x7f, 0x45, 0x4c, 0x46) ? 'elf' : starts(0x23, 0x21) ? 'script' : null
}

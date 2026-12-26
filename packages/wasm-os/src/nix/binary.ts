// SPDX-License-Identifier: MIT
// What a converted output's `autoport.json` says, and the little of the Wasm and ELF formats needed
// to check its files. packages/nix-autoport/postprocess.mjs writes that file; it runs alone inside the Nix build,
// so it has readers of its own.

export type Dropped = { name: string, reason: string, interpreter?: string, detail?: string }
/** One entry of `binaries`: a converted program (with its `file`), or an alias of one. */
export interface OutputBinary {
  name: string
  aliasOf?: string
  kind?: 'wasm' | 'elf'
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

/** An ELF file's machine, and whether it is static: no program interpreter, no shared libraries. */
export function elfInfo(bytes: Uint8Array): { machine: number | null, static: boolean, reason?: string } {
  if (bytes[4] !== 2 || bytes[5] !== 1) return { machine: null, static: false, reason: 'not a 64-bit little-endian ELF' }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const machine = view.getUint16(18, true)
  const headers = Number(view.getBigUint64(32, true))
  const size = view.getUint16(54, true)
  for (let i = 0; i < view.getUint16(56, true); i++) {
    const at = headers + i * size
    const type = view.getUint32(at, true)
    if (type === 3) return { machine, static: false, reason: 'has a program interpreter (dynamically linked)' }
    if (type !== 2) continue
    const start = Number(view.getBigUint64(at + 8, true)), end = start + Number(view.getBigUint64(at + 32, true))
    for (let entry = start; entry + 16 <= end; entry += 16) {
      const tag = view.getBigInt64(entry, true)
      if (tag === 0n) break
      if (tag === 1n) return { machine, static: false, reason: 'needs shared libraries (DT_NEEDED)' }
    }
  }
  return { machine, static: true }
}

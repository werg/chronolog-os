// SPDX-License-Identifier: MIT
// What a converted output's `autoport.json` says, and the little of the Wasm and ELF formats needed
// to check its files. packages/nix-autoport/postprocess.mjs writes that file; it runs alone inside the Nix build,
// so it has readers of its own.

/** @typedef {{ name: string, reason: string, interpreter?: string, detail?: string }} Dropped */
/**
 * One entry of `binaries`: a converted program (with its `file`), or an alias of one.
 * @typedef {object} OutputBinary
 * @property {string} name
 * @property {string} [aliasOf]
 * @property {'wasm' | 'elf'} [kind]
 * @property {string} [sourceSha256]
 * @property {number} [sourceBytes]
 * @property {'wasm-eh-v1' | null} [exceptions]
 * @property {string[]} [compatStubs]
 * @property {string} [forkBuild] the Chronolog whose `compileWasmFork` prepared a program that calls `fork`
 * @property {{ maxMemoryBytes: number }} [limits] the memory it needs, where an OS command's usual is too little
 * @property {string} [file]
 * @property {string} [sha256]
 * @property {number} [bytes]
 */
/**
 * `autoport.json`.
 * @typedef {object} OutputManifest
 * @property {string} format
 * @property {string} target
 * @property {string} attr
 * @property {string} pname
 * @property {string} version
 * @property {string} nixpkgsRev
 * @property {string} overlaySha256
 * @property {string | null} primary
 * @property {OutputBinary[]} binaries
 * @property {Dropped[]} dropped
 * @property {{ root: string, dirs: string[], files: number, bytes: number, prefix: string } | null} data
 * @property {{ rewritten: string[], unresolved: string[] }} storePaths
 */

/** `wasm`, `elf` or `script` from the first bytes, else null. @param {Uint8Array} bytes @returns {'wasm' | 'elf' | 'script' | null} */
export function fileKind(bytes) {
  const starts = (/** @type {number[]} */ ...magic) => magic.every((byte, i) => bytes[i] === byte)
  return starts(0, 0x61, 0x73, 0x6d) ? 'wasm' : starts(0x7f, 0x45, 0x4c, 0x46) ? 'elf' : starts(0x23, 0x21) ? 'script' : null
}

/** Whether a Wasm module has a tag section, so uses Wasm exceptions. @param {Uint8Array} bytes */
export function usesWasmExceptions(bytes) {
  let at = 8
  while (at < bytes.length) {
    const id = bytes[at++]
    if (id === 13) return true
    let size = 0, shift = 0, byte
    do { byte = bytes[at++] ?? 0; size += (byte & 0x7f) * 2 ** shift; shift += 7 } while (byte & 0x80)
    at += size
  }
  return false
}

/** An ELF file's machine, and whether it is static: no program interpreter, no shared libraries. @param {Uint8Array} bytes @returns {{ machine: number | null, static: boolean, reason?: string }} */
export function elfInfo(bytes) {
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

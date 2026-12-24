// SPDX-License-Identifier: MIT
// A program that stops and goes on, as the image keeps it: `<name>.continuation.wasm` with its
// manifest `<name>.continuation.json`. The module is followed by a section of its own with what a
// device goes on from a stop with (`prepared`: the source the module was made from), which engines
// pass over. `moduleBytes` in the manifest is where the module itself ends.

/** @import { WasmContinuationProgram } from '@chronolog/peer-session/kernel' */
/** @typedef {Omit<WasmContinuationProgram, 'bytes' | 'prepared'> & { moduleBytes: number }} ContinuationManifest */

const NAME = new TextEncoder().encode('chronolog.prepared')
/** The section's id, its size in five bytes, and its name with the length. */
const HEADER = 7 + NAME.length

/** @param {WasmContinuationProgram} program @returns {{ wasm: Uint8Array<ArrayBuffer>, manifest: ContinuationManifest }} */
export function continuationFile({ bytes, prepared, ...rest }) {
  const wasm = new Uint8Array(bytes.length + HEADER + prepared.length), size = 1 + NAME.length + prepared.length
  wasm.set(bytes)
  wasm.set([0, ...[0, 7, 14, 21].map(shift => size >>> shift & 0x7f | 0x80), size >>> 28, NAME.length], bytes.length)
  wasm.set(NAME, bytes.length + 7)
  wasm.set(prepared, bytes.length + HEADER)
  return { wasm, manifest: { ...rest, moduleBytes: bytes.length } }
}

/**
 * The program of a file and its manifest. Its hashes are checked where a device compiles it.
 * @param {ContinuationManifest} manifest @param {Uint8Array} wasm @param {string} [name]
 * @returns {WasmContinuationProgram}
 */
export function readContinuationFile({ moduleBytes: at, ...rest }, wasm, name = '') {
  if (!Number.isSafeInteger(at) || at + HEADER > wasm.length || wasm[at] !== 0 || NAME.some((byte, i) => wasm[at + 7 + i] !== byte)) {
    throw new Error(`CONTINUATION_FILE_INVALID:${name}: made for another Chronolog, or damaged; build the image's job programs again`)
  }
  return { ...rest, bytes: wasm.subarray(0, at), prepared: wasm.subarray(at + HEADER) }
}

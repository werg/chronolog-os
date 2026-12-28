// SPDX-License-Identifier: MIT
// The small program that the proof tests prove. The prover takes only programs that use their
// arguments, standard input and the two outputs, so the tests make their own.
import binaryen from 'binaryen'

export function assemble(text: string): Uint8Array {
  const module = binaryen.parseText(text)
  try {
    return module.emitBinary()
  } finally {
    module.dispose()
  }
}

/** Writes its standard input (at most 1 KiB) in capitals. */
export const SHOUT = assemble(`(module
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start") (local $at i32) (local $length i32) (local $byte i32)
    (i32.store (i32.const 0) (i32.const 64))
    (i32.store (i32.const 4) (i32.const 1024))
    (drop (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)))
    (local.set $length (i32.load (i32.const 8)))
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $at) (local.get $length)))
        (local.set $byte (i32.load8_u offset=64 (local.get $at)))
        (if (i32.lt_u (i32.sub (local.get $byte) (i32.const 97)) (i32.const 26))
          (then (i32.store8 offset=64 (local.get $at) (i32.sub (local.get $byte) (i32.const 32)))))
        (local.set $at (i32.add (local.get $at) (i32.const 1)))
        (br $next)))
    (i32.store (i32.const 4) (local.get $length))
    (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 12)))))`)

/** Asks for its environment, as a C program does when it begins. */
export const ASKS_ENVIRONMENT = assemble(`(module
  (import "wasi_snapshot_preview1" "environ_sizes_get" (func $sizes (param i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start") (drop (call $sizes (i32.const 0) (i32.const 4)))))`)

/** Asks for the time, which the prover has no proof of. */
export const ASKS_TIME = assemble(`(module
  (import "wasi_snapshot_preview1" "clock_time_get" (func $now (param i32 i64 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start") (drop (call $now (i32.const 0) (i64.const 1) (i32.const 0)))))`)

/** A copy of a bundle with one of its blobs replaced, under the replacement's own reference. */
export async function replaceBlob<T extends { certificate: object, blobs: Readonly<Record<string, string>> }>(bundle: T, ref: string, bytes: Uint8Array): Promise<T> {
  const { casRef, ContentAddressedStore, MemoryBytesStore, putBlobDag } = await import('@chronolog/peer-session/kernel')
  const changed = casRef((await putBlobDag(new ContentAddressedStore({ store: new MemoryBytesStore() }), bytes, 'public')).hash)
  const { [ref]: _, ...blobs } = bundle.blobs
  return {
    ...bundle,
    certificate: JSON.parse(JSON.stringify(bundle.certificate).replaceAll(ref, changed)),
    blobs: { ...blobs, [changed]: Buffer.from(bytes).toString('base64') },
  }
}

/** The same bytes with one bit flipped near their end. */
export function flipped(base64: string): Uint8Array {
  const bytes = new Uint8Array(Buffer.from(base64, 'base64'))
  bytes[bytes.length - 9]! ^= 1
  return bytes
}

// SPDX-License-Identifier: MIT

/** Read the last flushed VirtIO GPU frame from a device snapshot (RAM excluded). */
export function readScanout(snapshot) {
  if (!(snapshot instanceof Uint8Array)) throw new TypeError('SCANOUT_EXPECTED_BYTES')
  if (snapshot.byteLength === 0) return null

  const view = new DataView(snapshot.buffer, snapshot.byteOffset, snapshot.byteLength)
  let offset = 0
  function take(length) {
    const start = offset
    offset += length
    if (offset > view.byteLength) throw new RangeError('SCANOUT_TRUNCATED')
    return start
  }
  const u32 = () => view.getUint32(take(4), true)
  const skipBytes = () => take(u32())
  function skipTransport() {
    take(8 + 6 * 4) // Driver features and six transport registers.
    take(u32() * (4 + 1 + 3 * 8 + 4)) // Queue size, ready, three addresses and last index.
  }

  take(8)
  const magic = String.fromCharCode(...snapshot.subarray(0, 8))
  switch (magic) {
    case 'CRVSNP05':
      // snapshot.rs: profile, RAM size, PC, mode, integer and FP registers, FCSR.
      take(1 + 2 * 8 + 1 + 64 * 8 + 4)
      take((24 + 4 + 16) * 8) // CSRs and PMP registers.
      take(9 + 5 + 1) // Reservation, halt and WFI.
      take(4 + 2 * 8 + (32 + 6) * 4) // CLINT and PLIC.
      break
    case 'CA64SNP1':
      // arm64/snapshot.rs: RAM size, integer registers, PC, flags, EL, SPs and SIMD/FP.
      take((1 + 32 + 1) * 8 + 2 * 4 + 2 + 2 * 8 + 32 * 16 + 2 * 4)
      take(31 * 8 + 5 + 1) // System registers, halt and WFI.
      take(4 * 4 + 4 * 8) // Fixed GIC registers.
      skipBytes() // Interrupt priorities.
      skipBytes() // Interrupt targets.
      take(4 * 4) // GIC configuration registers.
      take(u32() * 4) // Active interrupt stack.
      break
    default:
      throw new Error('SCANOUT_BAD_MAGIC')
  }

  // snapshot.rs: UART RX and TX FIFOs and five one-byte registers.
  skipBytes()
  skipBytes()
  take(5)

  skipTransport() // VirtIO 9P.
  if (view.getUint8(take(1)) !== 0) {
    take(4) // In-flight request head.
    skipBytes() // In-flight request payload.
    take(u32() * (8 + 4)) // Response descriptor address and length.
  }
  skipTransport() // VirtIO RNG.
  skipTransport() // VirtIO GPU.
  const width = u32()
  const height = u32()
  take(4) // Current resource ID can change independently of the last flush.
  const sequence = view.getBigUint64(take(8), true)
  const length = u32()
  const start = take(length)
  if (length === 0) return null
  if (width * height * 4 !== length) throw new Error('SCANOUT_BAD_DIMENSIONS')
  const pixels = new Uint8Array(snapshot.subarray(start, start + length))
  return { width, height, sequence, pixels }
}

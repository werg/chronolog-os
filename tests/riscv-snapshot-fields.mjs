// SPDX-License-Identifier: MIT
// A RISC-V machine checkpoint's device snapshot (packages/riscv-core/src/snapshot.rs,
// serialize_device_snapshot), decoded into named fields, so two checkpoints that should agree are
// compared field by field and a mismatch names the first field that differs (a register, a CSR,
// the snapshot format) instead of two opaque hashes.
import { readFileSync } from 'node:fs'

const SNAPSHOT_RS = new URL('../packages/riscv-core/src/snapshot.rs', import.meta.url)

/** The snapshot format this checkout's source writes (`SNAP_MAGIC`, such as `CRVSNP06`). */
export function sourceSnapshotMagic() {
  const found = /const SNAP_MAGIC: &\[u8; 8\] = b"([A-Z0-9]{8})";/u.exec(readFileSync(SNAPSHOT_RS, 'utf8'))
  if (!found) throw new Error('SNAP_MAGIC not found in ' + SNAPSHOT_RS.pathname)
  return found[1]
}

/** The bytes of a checkpoint's `snapshot` (`cas:sha256-…`): its paged-blob manifest, then its pages. */
export async function snapshotBytes(cas, ref) {
  const hash = String(ref).replace(/^cas:sha256-/u, '')
  const manifest = JSON.parse(new TextDecoder().decode((await cas.get(hash, 'public')).bytes))
  const pages = []
  const walk = async (nodeHash, depth) => {
    const node = await cas.get(nodeHash, 'public')
    if (depth === 0) pages.push(node.bytes)
    else for (const link of node.links) await walk(link, depth - 1)
  }
  await walk(manifest.treeRoot, manifest.depth)
  const out = new Uint8Array(pages.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const page of pages) { out.set(page, at); at += page.length }
  return out.subarray(0, manifest.byteLength)
}

const CSRS = ['mstatus', 'medeleg', 'mideleg', 'mie', 'mtvec', 'mscratch', 'mepc', 'mcause', 'mtval', 'mip', 'stvec',
  'sscratch', 'sepc', 'scause', 'stval', 'satp', 'mcounteren', 'scounteren', 'menvcfg', 'senvcfg', 'mcountinhibit',
  'stimecmp', 'mcycle', 'minstret']

/**
 * `[[field, value]]` in serialization order: the format, the CPU (pc, privilege mode, x0-x31,
 * f0-f31, fcsr, the CSRs, PMP, reservation, halt, wfi), CLINT and PLIC, then the devices that
 * follow (UART, VirtIO, vmgenid) as one hex field. Values are strings, so any two compare exactly.
 */
export function snapshotFields(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const fields = []
  let at = 0
  const field = (name, size, read) => {
    if (at + size > bytes.length) { fields.push([name, 'truncated']); at = bytes.length; return }
    fields.push([name, read(at)])
    at += size
  }
  const u8 = name => field(name, 1, i => String(view.getUint8(i)))
  const u32 = name => field(name, 4, i => String(view.getUint32(i, true)))
  const u64 = name => field(name, 8, i => '0x' + view.getBigUint64(i, true).toString(16))
  field('format', 8, i => new TextDecoder().decode(bytes.subarray(i, i + 8)))
  u8('profile'); u64('ramSize'); u64('pc'); u8('mode')
  for (let i = 0; i < 32; i++) u64(`x${i}`)
  for (let i = 0; i < 32; i++) u64(`f${i}`)
  u32('fcsr')
  for (const name of CSRS) u64(name)
  for (let i = 0; i < 4; i++) u64(`pmpcfg${i}`)
  for (let i = 0; i < 16; i++) u64(`pmpaddr${i}`)
  u8('reservation.set'); u64('reservation.addr'); u8('halted.set'); u32('halted.code'); u8('wfi')
  u32('clint.msip'); u64('clint.mtimecmp'); u64('clint.mtime')
  for (let i = 0; i < 32; i++) u32(`plic.priority${i}`)
  for (const name of ['pending', 'enable_m', 'enable_s', 'threshold_m', 'threshold_s', 'claimed']) u32(`plic.${name}`)
  fields.push(['devices (uart, virtio, vmgenid)', Buffer.from(bytes.subarray(at)).toString('hex')])
  return fields
}

/** The first field where two snapshots differ, as `{ field, a, b }`, or null when they are equal. */
export function firstSnapshotDifference(a, b) {
  const fa = snapshotFields(a), fb = snapshotFields(b)
  for (let i = 0; i < Math.max(fa.length, fb.length); i++) {
    const [name, va] = fa[i] ?? [fb[i][0], 'absent']
    const vb = fb[i]?.[1] ?? 'absent'
    if (va !== vb) return { field: name, a: va, b: vb }
  }
  return null
}

//! What a machine boots from: the guest profiles, the kernel command lines and the BOOT_LINUX
//! bundle the emulator's `cm_boot` takes. Booting itself happens only in a derivation
//! (`packages/vm`'s `boot` command); this module only describes and packs the inputs.

import { resolve } from 'node:path'

const DEFAULT_LINUX_DIR = resolve(import.meta.dirname, '../../../artifacts/linux')

/** Profile names -> the emulator's profile ids. */
export const GUEST_PROFILES = Object.freeze({
  'rv64gc-lp64d': 1,
  'rv32ima-soft': 2,
  /** ARMv8.0-A + FP/AdvSIMD + LSE + CRC32, EL0/EL1, GICv2 + generic timer, PSCI (deterministic). */
  aarch64: 3,
  arm64: 3,
})

/** Is `profile` an AArch64 guest? */
export function isArm64Profile(/** @type {string} */ profile) {
  return /** @type {Partial<Record<string, number>>} */ (GUEST_PROFILES)[profile] === 3
}

/**
 * Encode a BOOT_LINUX bundle `[fw_len][img_len][initrd_len][args_len][fw][img][initrd][args]`
 * (little-endian u32 lengths). AArch64 needs no firmware.
 */
export function encodeBootBundle(/** @type {{ fwJump?: Uint8Array, kernelImage: Uint8Array, initrd?: Uint8Array, bootargs: string }} */ { fwJump = new Uint8Array(0), kernelImage, initrd = new Uint8Array(0), bootargs }) {
  const argsBytes = new TextEncoder().encode(bootargs)
  const out = new Uint8Array(16 + fwJump.byteLength + kernelImage.byteLength + initrd.byteLength + argsBytes.byteLength)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, fwJump.byteLength, true)
  dv.setUint32(4, kernelImage.byteLength, true)
  dv.setUint32(8, initrd.byteLength, true)
  dv.setUint32(12, argsBytes.byteLength, true)
  let p = 16
  out.set(fwJump, p); p += fwJump.byteLength
  out.set(kernelImage, p); p += kernelImage.byteLength
  out.set(initrd, p); p += initrd.byteLength
  out.set(argsBytes, p)
  return out
}

/**
 * The kernel command line per guest ISA. Machines are headless (no framebuffer: `virtio_gpu.modeset=0`);
 * a run's only console is its command's output.
 */
export function defaultBootargs(/** @type {string} */ profile = 'rv64gc-lp64d') {
  return isArm64Profile(profile)
    ? 'console=ttyS0 earlycon=uart8250,mmio,0x10000000 rdinit=/init swiotlb=noforce virtio_gpu.modeset=0'
    : 'console=ttyS0 earlycon=sbi rdinit=/init virtio_gpu.modeset=0'
}

/** `riscv64` or `aarch64` for the names people use. */
export function normalizeArch(/** @type {string} */ arch = 'riscv64') {
  const a = String(arch).toLowerCase()
  if (a === 'arm64' || a === 'aarch64') return 'aarch64'
  if (a === 'riscv64' || a === 'rv64' || a === 'riscv') return 'riscv64'
  throw new Error(`UNSUPPORTED_ARCH:${arch}`)
}

/**
 * The boot artifacts this checkout builds for an architecture (`artifacts/linux` by default):
 * `{ arch, profile, profileId, fwPath, imgPath, initrdPath, bootargs }`.
 */
export function linuxBootArtifacts(/** @type {{ arch?: string, linuxDir?: string, initrdFile?: string | null }} */ { arch = 'riscv64', linuxDir = DEFAULT_LINUX_DIR, initrdFile = null } = {}) {
  const a = normalizeArch(arch)
  const profile = a === 'aarch64' ? 'aarch64' : 'rv64gc-lp64d'
  const paths = a === 'aarch64'
    ? { fwPath: null, imgPath: resolve(linuxDir, 'Image-arm64'), initrdPath: resolve(linuxDir, initrdFile ?? 'alpine-aarch64-initramfs.cpio') }
    : { fwPath: resolve(linuxDir, 'fw_jump.bin'), imgPath: resolve(linuxDir, 'Image'), initrdPath: resolve(linuxDir, initrdFile ?? 'alpine-riscv64-initramfs.cpio') }
  return { arch: a, profile, profileId: GUEST_PROFILES[profile], ...paths, bootargs: defaultBootargs(profile) }
}

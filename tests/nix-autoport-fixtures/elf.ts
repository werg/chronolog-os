// SPDX-License-Identifier: MIT
// write(1, "hello\n", 6); exit(0) as a one-segment RV64 ELF, optionally with a PT_INTERP header.
export function staticElf({ machine = 243, interp = false } = {}) {
  const I = (imm: number, rs1: number, rd: number) => ((imm & 0xfff) << 20) | (rs1 << 15) | (rd << 7) | 0x13
  const code = [I(1, 0, 10), 0x00000597, I(32, 11, 11), I(6, 0, 12), I(64, 0, 17), 0x73, I(0, 0, 10), I(93, 0, 17), 0x73]
  const text = Buffer.concat([Buffer.from(new Uint32Array(code).buffer), Buffer.from('hello\n')])
  const phnum = interp ? 2 : 1
  const header = 64 + 56 * phnum
  const base = 0x10000
  const elf = Buffer.alloc(header + text.length)
  elf.write('\x7fELF', 0, 'latin1')
  elf.set([2, 1, 1], 4)
  elf.writeUInt16LE(2, 16); elf.writeUInt16LE(machine, 18); elf.writeUInt32LE(1, 20)
  elf.writeBigUInt64LE(BigInt(base + header), 24); elf.writeBigUInt64LE(64n, 32)
  elf.writeUInt16LE(64, 52); elf.writeUInt16LE(56, 54); elf.writeUInt16LE(phnum, 56)
  const ph = (at: number, type: number, flags: number, offset: number, size: number) => {
    elf.writeUInt32LE(type, at); elf.writeUInt32LE(flags, at + 4); elf.writeBigUInt64LE(BigInt(offset), at + 8)
    elf.writeBigUInt64LE(BigInt(base + offset), at + 16); elf.writeBigUInt64LE(BigInt(base + offset), at + 24)
    elf.writeBigUInt64LE(BigInt(size), at + 32); elf.writeBigUInt64LE(BigInt(size), at + 40); elf.writeBigUInt64LE(0x1000n, at + 48)
  }
  ph(64, 1, 5, 0, elf.length)
  if (interp) ph(120, 3, 4, header + text.length - 6, 6)
  text.copy(elf, header)
  return new Uint8Array(elf)
}

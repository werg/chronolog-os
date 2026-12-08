//! Reproducible RV64GC / RV32IMA ELF loader + minimal RISC-V guest program builders.

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46]

/** Parse an ELF64 (RV64GC) or ELF32 (RV32IMA) executable and return loadable PT_LOAD segments + entry PC. */
export function parseRiscvElf(bytes) {
  if (bytes.byteLength < 52 || ELF_MAGIC.some((b, i) => bytes[i] !== b)) {
    throw new Error('ELF_BAD_MAGIC')
  }
  const eiClass = bytes[4] // 1 = ELF32, 2 = ELF64
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const machine = dv.getUint16(18, true)
  if (machine !== 243) throw new Error(`ELF_NOT_RISCV:${machine}`) // EM_RISCV = 243

  const segments = []
  if (eiClass === 2) {
    const entry = dv.getBigUint64(24, true)
    const phoff = Number(dv.getBigUint64(32, true))
    const phentsize = dv.getUint16(54, true)
    const phnum = dv.getUint16(56, true)
    for (let i = 0; i < phnum; i++) {
      const off = phoff + i * phentsize
      const pType = dv.getUint32(off, true)
      if (pType !== 1) continue // PT_LOAD
      const pOffset = Number(dv.getBigUint64(off + 8, true))
      const pPaddr = dv.getBigUint64(off + 24, true)
      const pFilesz = Number(dv.getBigUint64(off + 32, true))
      const pMemsz = Number(dv.getBigUint64(off + 40, true))
      const data = new Uint8Array(pMemsz)
      data.set(bytes.subarray(pOffset, pOffset + pFilesz), 0)
      segments.push({ paddr: pPaddr, data })
    }
    return { profile: 'rv64gc-lp64d', entry, segments }
  }
  if (eiClass === 1) {
    const entry = BigInt(dv.getUint32(24, true))
    const phoff = dv.getUint32(28, true)
    const phentsize = dv.getUint16(42, true)
    const phnum = dv.getUint16(44, true)
    for (let i = 0; i < phnum; i++) {
      const off = phoff + i * phentsize
      const pType = dv.getUint32(off, true)
      if (pType !== 1) continue
      const pOffset = dv.getUint32(off + 4, true)
      const pPaddr = BigInt(dv.getUint32(off + 12, true))
      const pFilesz = dv.getUint32(off + 16, true)
      const pMemsz = dv.getUint32(off + 20, true)
      const data = new Uint8Array(pMemsz)
      data.set(bytes.subarray(pOffset, pOffset + pFilesz), 0)
      segments.push({ paddr: pPaddr, data })
    }
    return { profile: 'rv32ima-soft', entry, segments }
  }
  throw new Error(`ELF_UNSUPPORTED_CLASS:${eiClass}`)
}

function packWords(words) {
  const out = new Uint8Array(words.length * 4)
  const dv = new DataView(out.buffer)
  for (let i = 0; i < words.length; i++) dv.setUint32(i * 4, words[i] >>> 0, true)
  return out
}

/** Build a deterministic RISC-V guest program that writes `message` to UART (0x1000_0000) and halts cleanly. */
export function buildUartPrintProgram(message) {
  const words = [0x1000_00b7] // lui x1, 0x10000 (UART_BASE)
  for (const b of new TextEncoder().encode(message)) {
    words.push(((b & 0xfff) << 20) | (2 << 7) | 0x13) // addi x2, x0, b
    words.push((2 << 20) | (1 << 15) | 0x23)          // sb x2, 0(x1)
  }
  words.push(
    0x0010_01b7, // lui x3, 0x100 (TEST_FINISHER_BASE)
    0x0000_5237, // lui x4, 5
    0x5552_0213, // addi x4, x4, 0x555 (FINISHER_PASS)
    0x0041_a023, // sw x4, 0(x3)
  )
  return packWords(words)
}

/**
 * Build a deterministic RV64GC program that arms CLINT `mtimecmp = wakeAt`, enables MIE.MTIE,
 * executes `WFI` to park the machine cleanly, and on timer interrupt prints `"WOKE"` and halts!
 */
export function buildWfiTimerSleepProgram(wakeAt = 500) {
  const imm = wakeAt & 0xfff
  return packWords([
    0x0000_0297, // 0x00: auipc x5, 0
    0x0302_8293, // 0x04: addi x5, x5, 0x30 (trap handler)
    0x3052_9073, // 0x08: csrrw x0, mtvec, x5
    0x0200_4337, // 0x0c: lui x6, 0x02004 (CLINT mtimecmp)
    (imm << 20) | (7 << 7) | 0x13, // 0x10: addi x7, x0, wakeAt
    0x0073_3023, // 0x14: sd x7, 0(x6)
    0x0800_0393, // 0x18: addi x7, x0, 0x80 (MTIE)
    0x3043_a073, // 0x1c: csrrs x0, mie, x7
    0x0080_0393, // 0x20: addi x7, x0, 0x08 (MSTATUS.MIE)
    0x3003_a073, // 0x24: csrrs x0, mstatus, x7
    0x1050_0073, // 0x28: wfi
    0xffdf_f06f, // 0x2c: j 0x28
    // +0x30 trap handler: emit "WOKE" and halt
    0x1000_00b7,
    (87 << 20) | (2 << 7) | 0x13, 0x0020_8023, // 'W'
    (79 << 20) | (2 << 7) | 0x13, 0x0020_8023, // 'O'
    (75 << 20) | (2 << 7) | 0x13, 0x0020_8023, // 'K'
    (69 << 20) | (2 << 7) | 0x13, 0x0020_8023, // 'E'
    0x0010_01b7, 0x0000_5237, 0x5552_0213, 0x0041_a023,
  ])
}

/**
 * Build a deterministic RV64GC program that reads `vmgenid[0..7]` and deterministic RNG from `0x1000_4000`,
 * writes the 16 raw bytes to UART, and halts — proving forked guests get distinct entropy!
 */
export function buildVmgenidReaderProgram() {
  const words = [
    0x1000_42b7, // lui x5, 0x10004 (VMGENID_BASE)
    0x1000_00b7, // lui x1, 0x10000 (UART_BASE)
    0x0002_b303, // ld x6, 0(x5)   (vmgenid low 8 bytes)
    0x0182_b383, // ld x7, 24(x5)  (deterministic RNG u64)
  ]
  for (let i = 0; i < 8; i++) {
    words.push(0x0060_8023) // sb x6, 0(x1)
    words.push((8 << 20) | (6 << 15) | (5 << 12) | (6 << 7) | 0x13) // srli x6, x6, 8
  }
  for (let i = 0; i < 8; i++) {
    words.push(0x0070_8023) // sb x7, 0(x1)
    words.push((8 << 20) | (7 << 15) | (5 << 12) | (7 << 7) | 0x13) // srli x7, x7, 8
  }
  words.push(0x0010_01b7, 0x0000_5237, 0x5552_0213, 0x0041_a023)
  return packWords(words)
}

/** Build a deterministic RV64GC tight arithmetic benchmark loop (`iterations` iterations) for MIPS measurement. */
export function buildBenchmarkLoopProgram(iterations = 50_000) {
  const hi = (iterations + 0x800) >>> 12
  const lo = iterations - (hi << 12)
  return packWords([
    ((hi & 0xfffff) << 12) | (5 << 7) | 0x37,             // lui x5, hi
    ((lo & 0xfff) << 20) | (5 << 15) | (5 << 7) | 0x13,   // addi x5, x5, lo
    0x0010_0313,                                           // addi x6, x0, 1
    // loop (+0x0c): 4 instructions per iteration
    0x0063_0333,                                           // add x6, x6, x6
    0x0013_4313,                                           // xori x6, x6, 1
    0xfff2_8293,                                           // addi x5, x5, -1
    0xfe02_9ae3,                                           // bne x5, x0, -12
    // halt
    0x0010_01b7, 0x0000_5237, 0x5552_0213, 0x0041_a023,
  ])
}

/**
 * Build a deterministic RV64I interactive UART echo + persistent RAM history program.
 * Polls NS16550A UART LSR (+5 bit 0), echoes every RX byte to TX (+0), increments a 64-bit
 * counter at `0x8001_0000` (page 1), and appends each byte into RAM so every input quantum
 * deterministically mutates both UART output and persistent 64 KiB `MerklePageFile` state!
 */
export function buildUartEchoProgram() {
  return packWords([
    0x1000_00b7, // 0x00: lui x1, 0x10000 (UART_BASE)
    0x0001_0417, // 0x04: auipc x8, 0x10 (0x8001_0004)
    0xffc4_0413, // 0x08: addi x8, x8, -4 (0x8001_0000 = page 1)
    // loop (0x0c):
    0x0050_c103, // 0x0c: lbu x2, 5(x1)  (UART LSR)
    0x0011_7113, // 0x10: andi x2, x2, 1 (Data Ready)
    0xfe01_0ce3, // 0x14: beq x2, x0, -8 (spin at 0x0c until RX byte or cycle budget)
    0x0000_c183, // 0x18: lbu x3, 0(x1)  (UART RX byte)
    0x0030_8023, // 0x1c: sb x3, 0(x1)   (UART TX echo)
    0x0004_3203, // 0x20: ld x4, 0(x8)   (load 64-bit counter from page 1)
    0x0012_0213, // 0x24: addi x4, x4, 1 (counter++)
    0x0044_3023, // 0x28: sd x4, 0(x8)   (store counter to page 1)
    0x0044_02b3, // 0x2c: add x5, x8, x4 (0x8001_0000 + counter)
    0x0032_83a3, // 0x30: sb x3, 7(x5)   (store echoed byte in RAM page 1)
    0xfd9f_f06f, // 0x34: jal x0, -40    (jump to 0x0c)
  ])
}

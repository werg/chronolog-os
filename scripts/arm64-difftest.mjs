#!/usr/bin/env node
/**
 * Differential-test the AArch64 core against QEMU, instruction by instruction.
 *
 *   npm run difftest:arm64 -- [--host] [--seed N] [--count 40] [--len 400] [--only int,mem,branch,fp,simd] [--keep DIR] [-v]
 *
 * 1. Generates `count` random EL0 programs (seeded, reproducible) from instruction templates, over
 *    register/memory contents rich in edge cases (0, -1, INT_MIN, NaNs, infinities, denormals...),
 *    with a random FPCR (rounding mode / FZ / DN) in half of them.
 * 2. A `chronolog-linux-builder` container (or local binutils and qemu-user with --host) assembles, links (text at RAM_BASE, data 1 MiB above),
 *    disassembles and runs each under `qemu-aarch64 -cpu neoverse-n1 -one-insn-per-tb -d cpu,fpu`.
 * 3. `arm64_difftest` (Rust) replays each trace against `Arm64Machine`, comparing the full register
 *    file after every instruction and the data region at exit; prints one line per distinct
 *    divergent instruction form. Exit code 1 on any divergence.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ownedTempDir } from './owned-temp-dir.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const CORE = join(ROOT, 'packages', 'riscv-core')
const IMAGE = process.env.CHRONOLOG_BUILDER_IMAGE ?? 'chronolog-linux-builder'
const DATA_SIZE = 4096

const { values: opt } = parseArgs({
  options: {
    host: { type: 'boolean', default: false },
    seed: { type: 'string', default: String(1 + Date.now() % 1_000_000) },
    count: { type: 'string', default: '40' },
    len: { type: 'string', default: '400' },
    only: { type: 'string', default: 'int,mem,branch,fp,simd' },
    keep: { type: 'string' },
    verbose: { type: 'boolean', short: 'v', default: false },
  },
})

// ---------------------------------------------------------------------------------------------
// Deterministic PRNG + helpers
// ---------------------------------------------------------------------------------------------
let rngState = (Number(opt.seed) >>> 0) || 1
function rnd() {
  rngState ^= rngState << 13; rngState >>>= 0
  rngState ^= rngState >>> 17
  rngState ^= rngState << 5; rngState >>>= 0
  return rngState / 2 ** 32
}
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1))
const pick = a => a[int(0, a.length - 1)]
const chance = p => rnd() < p

// x26 (index), x27 (base), x28 (data base) are reserved for addressing.
const xd = () => `x${int(0, 25)}`
const wd = () => `w${int(0, 25)}`
const xs = () => (chance(0.05) ? 'xzr' : `x${pick([...Array(26).keys(), 29, 30])}`)
const ws = () => (chance(0.05) ? 'wzr' : `w${pick([...Array(26).keys(), 29, 30])}`)
const vr = () => int(0, 31)
const COND = ['eq', 'ne', 'cs', 'cc', 'mi', 'pl', 'vs', 'vc', 'hi', 'ls', 'ge', 'lt', 'gt', 'le', 'al']
const SHIFT = ['lsl', 'lsr', 'asr']

function bitmaskImm(width) {
  const sizes = [2, 4, 8, 16, 32, 64].filter(e => e <= width)
  const e = pick(sizes)
  const ones = int(1, e - 1)
  const rot = int(0, e - 1)
  const mask = (1n << BigInt(e)) - 1n
  let elt = (1n << BigInt(ones)) - 1n
  elt = ((elt >> BigInt(rot)) | (elt << BigInt(e - rot))) & mask
  let v = 0n
  for (let i = 0; i < width; i += e) v |= elt << BigInt(i)
  return `#0x${v.toString(16)}`
}

// ---------------------------------------------------------------------------------------------
// Instruction templates (each returns one or more assembly lines)
// ---------------------------------------------------------------------------------------------
const both = f => () => (chance(0.5) ? f(xd, xs, 64) : f(wd, ws, 32))

const INT = [
  both((d, s, w) => `${pick(['add', 'adds', 'sub', 'subs'])} ${d()}, ${s()}, ${s()}, ${pick(SHIFT)} #${int(0, w - 1)}`),
  // (register 31 is SP in the immediate form: use only general registers there)
  both((d, s, w) => `${pick(['add', 'adds', 'sub', 'subs'])} ${d()}, ${w === 64 ? 'x' : 'w'}${int(0, 25)}, #${int(0, 4095)}${chance(0.3) ? ', lsl #12' : ''}`),
  () => `${pick(['add', 'adds', 'sub', 'subs'])} ${xd()}, x${int(0, 25)}, w${int(0, 30)}, ${pick(['uxtb', 'uxth', 'uxtw', 'sxtb', 'sxth', 'sxtw'])} #${int(0, 4)}`,
  () => `${pick(['add', 'adds', 'sub', 'subs'])} ${xd()}, x${int(0, 25)}, x${int(0, 30)}, ${pick(['uxtx', 'sxtx'])} #${int(0, 4)}`,
  both((d, s) => `${pick(['adc', 'adcs', 'sbc', 'sbcs'])} ${d()}, ${s()}, ${s()}`),
  both((d, s, w) => `${pick(['and', 'orr', 'eor', 'bic', 'orn', 'eon', 'ands', 'bics'])} ${d()}, ${s()}, ${s()}, ${pick([...SHIFT, 'ror'])} #${int(0, w - 1)}`),
  both((d, s, w) => `${pick(['and', 'orr', 'eor', 'ands'])} ${d()}, ${s()}, ${bitmaskImm(w)}`),
  both((d, s, w) => `${pick(['movz', 'movn', 'movk'])} ${d()}, #${int(0, 65535)}, lsl #${16 * int(0, w / 16 - 1)}`),
  both((d, s, w) => `${pick(['ubfm', 'sbfm', 'bfm'])} ${d()}, ${s()}, #${int(0, w - 1)}, #${int(0, w - 1)}`),
  both((d, s, w) => `extr ${d()}, ${s()}, ${s()}, #${int(0, w - 1)}`),
  both((d, s) => `${pick(['csel', 'csinc', 'csinv', 'csneg'])} ${d()}, ${s()}, ${s()}, ${pick(COND)}`),
  both((d, s) => `${pick(['ccmp', 'ccmn'])} ${s()}, ${s()}, #${int(0, 15)}, ${pick(COND)}`),
  both((d, s) => `${pick(['ccmp', 'ccmn'])} ${s()}, #${int(0, 31)}, #${int(0, 15)}, ${pick(COND)}`),
  both((d, s) => `${pick(['madd', 'msub'])} ${d()}, ${s()}, ${s()}, ${s()}`),
  () => `${pick(['smaddl', 'umaddl', 'smsubl', 'umsubl'])} ${xd()}, ${ws()}, ${ws()}, ${xs()}`,
  () => `${pick(['smulh', 'umulh'])} ${xd()}, ${xs()}, ${xs()}`,
  both((d, s) => `${pick(['udiv', 'sdiv', 'lslv', 'lsrv', 'asrv', 'rorv'])} ${d()}, ${s()}, ${s()}`),
  both((d, s) => `${pick(['clz', 'cls', 'rbit', 'rev', 'rev16'])} ${d()}, ${s()}`),
  () => `rev32 ${xd()}, ${xs()}`,
  () => `${pick(['crc32b', 'crc32h', 'crc32w', 'crc32cb', 'crc32ch', 'crc32cw'])} ${wd()}, ${ws()}, ${ws()}`,
  () => `${pick(['crc32x', 'crc32cx'])} ${wd()}, ${ws()}, ${xs()}`,
  () => `${pick(['adr', 'adrp'])} ${xd()}, .`,
  () => [`msr nzcv, ${xs()}`, `mrs ${xd()}, nzcv`],
  both((d, s) => `${pick(['cset', 'csetm'])} ${d()}, ${pick(COND.slice(0, 14))}`),
]

const memAt = (size, span = 256) => {
  const off = int(1024, 3072) & ~(size - 1)
  return { setup: `add x27, x28, #${off}`, imm: () => (int(-span, span - 1) & ~(size - 1)) }
}
const ST = [['strb', 'w', 1], ['strh', 'w', 2], ['str', 'w', 4], ['str', 'x', 8]]
const LD = [['ldrb', 'w', 1], ['ldrh', 'w', 2], ['ldr', 'w', 4], ['ldr', 'x', 8], ['ldrsb', 'w', 1], ['ldrsb', 'x', 1], ['ldrsh', 'w', 2], ['ldrsh', 'x', 2], ['ldrsw', 'x', 4]]
const regOf = (k, d) => `${k}${d ? int(0, 25) : pick([...Array(26).keys(), 29, 30])}`
const LSE_OPS = ['ldadd', 'ldclr', 'ldeor', 'ldset', 'ldsmax', 'ldsmin', 'ldumax', 'ldumin', 'swp']
const ORD = ['', 'a', 'l', 'al']

const MEM = [
  () => { const [op, k, sz] = pick([...LD, ...ST]); const m = memAt(sz); const st = op.startsWith('st'); return [m.setup, `${op} ${regOf(k, !st)}, [x27, #${Math.abs(m.imm()) & (4095 * sz) & ~(sz - 1)}]`] },
  () => { const [op, k, sz] = pick([...LD, ...ST]); const m = memAt(sz); const st = op.startsWith('st'); return [m.setup, `${op.replace(/^(ld|st)r/, '$1ur')} ${regOf(k, !st)}, [x27, #${int(-256, 255)}]`.replace('ldurs', 'ldurs')] },
  () => { const [op, k, sz] = pick([...LD, ...ST]); const m = memAt(sz); const st = op.startsWith('st'); return [m.setup, `${op} ${regOf(k, !st)}, [x27, #${int(-32, 31) * sz}]!`] },
  () => { const [op, k, sz] = pick([...LD, ...ST]); const m = memAt(sz); const st = op.startsWith('st'); return [m.setup, `${op} ${regOf(k, !st)}, [x27], #${int(-32, 31) * sz}`] },
  () => {
    const [op, k, sz] = pick([...LD, ...ST]); const st = op.startsWith('st')
    const sh = Math.log2(sz)
    const idx = int(1024 >> sh, (4000 >> sh) - 1)
    const ext = pick([`, lsl #${sh}`, '', `, uxtw #${sh}`, ', sxtw'])
    const index = ext.includes('xtw') ? 'w26' : 'x26'
    const scaled = ext.includes('#') || sh === 0
    return [`mov x26, #${scaled ? idx : idx << sh}`, `${op} ${regOf(k, !st)}, [x28, ${index}${ext}]`]
  },
  () => { const [k, sz] = pick([['x', 8], ['w', 4]]); const m = memAt(sz); const op = pick(['ldp', 'stp']); const a = int(0, 25); let b = int(0, 25); if (b === a) b = (a + 1) % 26; return [m.setup, `${op} ${k}${a}, ${k}${b}, [x27, #${int(-16, 15) * sz}]${pick(['', '!'])}`] },
  () => { const m = memAt(4); const a = int(0, 25); const b = (a + 1) % 26; return [m.setup, `ldpsw x${a}, x${b}, [x27, #${int(-16, 15) * 4}]`] },
  () => { const [k, sz] = pick([['q', 16], ['d', 8], ['s', 4], ['h', 2], ['b', 1]]); const m = memAt(sz); return [m.setup, `${pick(['ldr', 'str'])} ${k}${vr()}, [x27, #${int(0, 15) * sz}]`] },
  () => { const [k, sz] = pick([['q', 16], ['d', 8], ['s', 4]]); const m = memAt(sz); const a = vr(); return [m.setup, `${pick(['ldp', 'stp'])} ${k}${a}, ${k}${(a + 1) % 32}, [x27, #${int(-8, 7) * sz}]`] },
  () => { const [k, sz] = pick([['x', 8], ['w', 4]]); const m = memAt(sz); const a = int(0, 12); return [m.setup, `${pick(['ldxr', 'ldaxr', 'ldar'])} ${k}${a}, [x27]`, `${pick(['stxr', 'stlxr'])} w${a + 13}, ${k}${int(0, 12)}, [x27]`] },
  () => { const [k, sz] = pick([['x', 8], ['w', 4]]); const m = memAt(sz); return [m.setup, `stlr ${k}${int(0, 25)}, [x27]`] },
  () => {
    const [k, sz, suf] = pick([['x', 8, ''], ['w', 4, ''], ['w', 2, 'h'], ['w', 1, 'b']])
    const m = memAt(sz)
    return [m.setup, `${pick(LSE_OPS)}${pick(ORD)}${suf} ${k}${int(0, 25)}, ${k}${int(0, 25)}, [x27]`]
  },
  () => { const [k, sz] = pick([['x', 8], ['w', 4]]); const m = memAt(sz); return [m.setup, `cas${pick(ORD)} ${k}${int(0, 25)}, ${k}${int(0, 25)}, [x27]`] },
  () => { const m = memAt(16); const a = 2 * int(0, 6); const b = 2 * int(7, 12); return [m.setup, `casp${pick(ORD)} x${a}, x${a + 1}, x${b}, x${b + 1}, [x27]`] },
]

const BRANCH = [
  () => [`b.${pick(COND)} 1f`, pick(INT)(), '1:'].flat(),
  () => [`${pick(['cbz', 'cbnz'])} ${chance(0.5) ? xs() : ws()}, 1f`, pick(INT)(), '1:'].flat(),
  () => [`${pick(['tbz', 'tbnz'])} ${xs()}, #${int(0, 63)}, 1f`, pick(INT)(), '1:'].flat(),
  () => ['bl 1f', '1:'],
  () => ['adr x26, 1f', pick(['br x26', 'blr x26']), 'nop', '1:'],
]

const FP_T = () => (chance(0.5) ? 'd' : 's')
const FP = [
  () => { const t = FP_T(); return `${pick(['fadd', 'fsub', 'fmul', 'fdiv', 'fmax', 'fmin', 'fmaxnm', 'fminnm', 'fnmul', 'fabd'])} ${t}${vr()}, ${t}${vr()}, ${t}${vr()}` },
  () => { const t = FP_T(); return `${pick(['fmadd', 'fmsub', 'fnmadd', 'fnmsub'])} ${t}${vr()}, ${t}${vr()}, ${t}${vr()}, ${t}${vr()}` },
  () => { const t = FP_T(); return `${pick(['fsqrt', 'fabs', 'fneg', 'fmov', 'frintn', 'frintp', 'frintm', 'frintz', 'frinta', 'frintx', 'frinti'])} ${t}${vr()}, ${t}${vr()}` },
  () => (chance(0.5) ? `fcvt d${vr()}, s${vr()}` : `fcvt s${vr()}, d${vr()}`),
  () => `${pick(['fcvtzs', 'fcvtzu', 'fcvtns', 'fcvtnu', 'fcvtas', 'fcvtau', 'fcvtms', 'fcvtmu', 'fcvtps', 'fcvtpu'])} ${chance(0.5) ? xd() : wd()}, ${FP_T()}${vr()}`,
  () => { const x = chance(0.5); return `${pick(['fcvtzs', 'fcvtzu'])} ${x ? xd() : wd()}, ${FP_T()}${vr()}, #${int(1, x ? 64 : 32)}` },
  () => `${pick(['scvtf', 'ucvtf'])} ${FP_T()}${vr()}, ${chance(0.5) ? xs() : ws()}`,
  () => { const x = chance(0.5); return `${pick(['scvtf', 'ucvtf'])} ${FP_T()}${vr()}, ${x ? xs() : ws()}, #${int(1, x ? 64 : 32)}` },
  () => { const t = FP_T(); return chance(0.8) ? `${pick(['fcmp', 'fcmpe'])} ${t}${vr()}, ${t}${vr()}` : `${pick(['fcmp', 'fcmpe'])} ${t}${vr()}, #0.0` },
  () => { const t = FP_T(); return `${pick(['fccmp', 'fccmpe'])} ${t}${vr()}, ${t}${vr()}, #${int(0, 15)}, ${pick(COND)}` },
  () => { const t = FP_T(); return `fcsel ${t}${vr()}, ${t}${vr()}, ${t}${vr()}, ${pick(COND)}` },
  () => pick([`fmov ${xd()}, d${vr()}`, `fmov d${vr()}, ${xs()}`, `fmov ${wd()}, s${vr()}`, `fmov s${vr()}, ${ws()}`, `fmov ${xd()}, v${vr()}.d[1]`, `fmov v${vr()}.d[1], ${xs()}`]),
  () => `fmov ${FP_T()}${vr()}, #${pick(['1.0', '-2.5', '0.5', '3.0', '0.125', '31.0', '-0.1875', '15.5'])}`,
]

const ARR_I = ['8b', '16b', '4h', '8h', '2s', '4s', '2d']
const ARR_NO2D = ['8b', '16b', '4h', '8h', '2s', '4s']
const ARR_F = ['2s', '4s', '2d']
const v3 = (ops, arrs) => () => { const a = pick(arrs); return `${pick(ops)} v${vr()}.${a}, v${vr()}.${a}, v${vr()}.${a}` }
const v2 = (ops, arrs) => () => { const a = pick(arrs); return `${pick(ops)} v${vr()}.${a}, v${vr()}.${a}` }
const esize = a => ({ b: 8, h: 16, s: 32, d: 64 })[a.at(-1)]

const SIMD = [
  v3(['add', 'sub', 'cmeq', 'cmgt', 'cmhi', 'cmge', 'cmhs', 'cmtst', 'uqadd', 'sqadd', 'uqsub', 'sqsub', 'ushl', 'sshl', 'addp'], ARR_I),
  v3(['mul', 'mla', 'mls', 'umax', 'umin', 'smax', 'smin', 'uabd', 'sabd', 'urhadd', 'srhadd', 'uhadd', 'shadd', 'umaxp', 'uminp'], ARR_NO2D),
  v3(['and', 'orr', 'eor', 'bic', 'orn', 'bsl', 'bit', 'bif'], ['8b', '16b']),
  v3(['zip1', 'zip2', 'uzp1', 'uzp2', 'trn1', 'trn2'], ARR_I),
  v3(['fadd', 'fsub', 'fmul', 'fdiv', 'fmax', 'fmin', 'fmaxnm', 'fminnm', 'fmla', 'fmls', 'fcmeq', 'fcmge', 'fcmgt', 'faddp', 'fabd'], ARR_F),
  v2(['abs', 'neg', 'cmeq', 'cmlt', 'cmgt'], ARR_I).call.bind(() => { const a = pick(ARR_I); const op = pick(['abs', 'neg', 'cmeq', 'cmlt', 'cmgt', 'cmge', 'cmle']); return op.startsWith('cm') ? `${op} v${vr()}.${a}, v${vr()}.${a}, #0` : `${op} v${vr()}.${a}, v${vr()}.${a}` }),
  v2(['fabs', 'fneg', 'fsqrt', 'frintn', 'frintz', 'frintm', 'frintp', 'frinta', 'fcvtzs', 'fcvtzu', 'scvtf', 'ucvtf'], ARR_F),
  v2(['cnt', 'not', 'rbit'], ['8b', '16b']),
  v2(['rev64'], ARR_NO2D), v2(['rev32'], ['8b', '16b', '4h', '8h']), v2(['rev16'], ['8b', '16b']),
  () => { const a = pick(ARR_I); const s = int(0, esize(a) - 1); return `shl v${vr()}.${a}, v${vr()}.${a}, #${s}` },
  () => { const a = pick(ARR_I); return `${pick(['ushr', 'sshr', 'ursra', 'usra', 'ssra', 'srshr', 'urshr'])} v${vr()}.${a}, v${vr()}.${a}, #${int(1, esize(a))}` },
  () => { const [n, w] = pick([['8b', '8h'], ['4h', '4s'], ['2s', '2d']]); return `${pick(['shrn', 'rshrn'])} v${vr()}.${n}, v${vr()}.${w}, #${int(1, esize(n))}` },
  () => { const [n, w] = pick([['8b', '8h'], ['4h', '4s'], ['2s', '2d']]); return `${pick(['xtn', 'sqxtn', 'uqxtn', 'sqxtun'])} v${vr()}.${n}, v${vr()}.${w}` },
  () => { const [w, n] = pick([['8h', '8b'], ['4s', '4h'], ['2d', '2s']]); return `${pick(['ushll', 'sshll'])} v${vr()}.${w}, v${vr()}.${n}, #${int(0, esize(n) - 1)}` },
  () => { const [w, n] = pick([['8h', '8b'], ['4s', '4h'], ['2d', '2s']]); return `${pick(['uaddl', 'saddl', 'usubl', 'ssubl', 'umull', 'smull', 'umlal', 'smlal', 'uabdl'])} v${vr()}.${w}, v${vr()}.${n}, v${vr()}.${n}` },
  () => { const [w, n] = pick([['8h', '16b'], ['4s', '8h'], ['2d', '4s']]); return `${pick(['uaddl2', 'umull2', 'smull2', 'ushll2'])} v${vr()}.${w}, v${vr()}.${n}, ${pick(['ushll2']).length && 'v' + vr() + '.' + n}`.replace(/ushll2 (\S+), (\S+), \S+$/, (m, a, b) => `ushll2 ${a}, ${b}, #1`) },
  () => { const a = pick(['8b', '16b', '4h', '8h', '4s']); return `${pick(['addv', 'umaxv', 'uminv', 'smaxv', 'sminv'])} ${({ b: 'b', h: 'h', s: 's' })[a.at(-1)]}${vr()}, v${vr()}.${a}` },
  () => { const a = pick(['8b', '16b', '4h', '8h', '4s']); return `${pick(['uaddlv', 'saddlv'])} ${({ b: 'h', h: 's', s: 'd' })[a.at(-1)]}${vr()}, v${vr()}.${a}` },
  () => { const a = pick(['8b', '16b']); return `ext v${vr()}.${a}, v${vr()}.${a}, v${vr()}.${a}, #${int(0, a === '8b' ? 7 : 15)}` },
  () => { const a = pick(['8b', '16b']); return `tbl v${vr()}.${a}, {v${vr()}.16b}, v${vr()}.${a}` },
  () => { const [a, n, x] = pick([['16b', 16, 'w'], ['8h', 8, 'w'], ['4s', 4, 'w'], ['2d', 2, 'x']]); return pick([`dup v${vr()}.${a}, v${vr()}.${a.at(-1)}[${int(0, n - 1)}]`, `dup v${vr()}.${a}, ${x}${int(0, 30)}`]) },
  () => { const [t, n] = pick([['b', 16], ['h', 8], ['s', 4], ['d', 2]]); return pick([`mov v${vr()}.${t}[${int(0, n - 1)}], v${vr()}.${t}[${int(0, n - 1)}]`, `mov v${vr()}.${t}[${int(0, n - 1)}], ${t === 'd' ? 'x' : 'w'}${int(0, 30)}`]) },
  () => { const [t, n, x] = pick([['b', 16, 'w'], ['h', 8, 'w'], ['s', 4, 'w'], ['d', 2, 'x']]); return pick([`umov ${x}${int(0, 25)}, v${vr()}.${t}[${int(0, n - 1)}]`, ...(t === 'd' ? [] : [`smov x${int(0, 25)}, v${vr()}.${t}[${int(0, n - 1)}]`])]) },
  () => pick([`movi v${vr()}.16b, #${int(0, 255)}`, `movi v${vr()}.4s, #${int(0, 255)}, lsl #${8 * int(0, 3)}`, `mvni v${vr()}.8h, #${int(0, 255)}`, `movi v${vr()}.2d, #0xff00ff0000ffff00`, `movi d${vr()}, #0xffff00000000ffff`]),
  () => { const t = pick(['d', 's']); return `${pick(['fmul', 'fmla', 'fmls'])} v${vr()}.${t === 'd' ? '2d' : '4s'}, v${vr()}.${t === 'd' ? '2d' : '4s'}, v${int(0, 15)}.${t}[${int(0, t === 'd' ? 1 : 3)}]` },
  () => `${pick(['add', 'sub', 'cmeq', 'cmgt', 'ushl', 'sshl'])} d${vr()}, d${vr()}, d${vr()}`,
  () => `${pick(['ushr', 'sshr', 'shl'])} d${vr()}, d${vr()}, #${int(1, 63)}`,
]

const CATS = { int: INT, mem: MEM, branch: BRANCH, fp: FP, simd: SIMD }

// ---------------------------------------------------------------------------------------------
// Program assembly
// ---------------------------------------------------------------------------------------------
const INT_EDGES = [0n, 1n, 2n, 0xffffffffffffffffn, 0x8000000000000000n, 0x7fffffffffffffffn, 0x80000000n, 0x7fffffffn, 0xffffffffn, 0x100000000n, 0xffffffff80000000n, 0xffn, 0x80n, 0xffffn, 0x8000n, 63n, 64n, 31n, 32n]
const F64_EDGES = [0x0000000000000000n, 0x8000000000000000n, 0x7ff0000000000000n, 0xfff0000000000000n, 0x7ff8000000000000n, 0x7ff4000000000000n, 0xfff8000000000001n, 0x0000000000000001n, 0x000fffffffffffffn, 0x3ff0000000000000n, 0xbff8000000000000n, 0x4340000000000000n, 0x43e0000000000000n, 0xc3e0000000000000n, 0x41dfffffffc00000n, 0x3fe0000000000000n, 0x3fe8000000000000n, 0x4004000000000000n]
const F32_EDGES = [0x00000000, 0x80000000, 0x7f800000, 0xff800000, 0x7fc00000, 0x7fa00000, 0x00000001, 0x007fffff, 0x3f800000, 0xbfc00000, 0x4b000000, 0x5f000000, 0xdf000000, 0x4f000000, 0x3f000000, 0x3f400000, 0x40200000]
const rand64 = () => (BigInt(Math.floor(rnd() * 2 ** 32)) << 32n) | BigInt(Math.floor(rnd() * 2 ** 32))

function dataRegion() {
  const buf = new DataView(new ArrayBuffer(DATA_SIZE))
  // [0, 512): 32 V registers; lanes mix f64 / f32 edge cases and random bits.
  for (let off = 0; off < 512; off += 8) {
    const r = rnd()
    if (r < 0.35) buf.setBigUint64(off, pick(F64_EDGES) ^ (chance(0.3) ? BigInt(int(0, 3)) : 0n), true)
    else if (r < 0.7) { buf.setUint32(off, pick(F32_EDGES), true); buf.setUint32(off + 4, pick(F32_EDGES), true) }
    else buf.setBigUint64(off, rand64(), true)
  }
  // [512, 760): x0..x25, x26 (unused), x29, x30 initial values.
  for (let off = 512; off < 760; off += 8) buf.setBigUint64(off, chance(0.5) ? pick(INT_EDGES) : chance(0.5) ? BigInt(int(0, 4096)) : rand64(), true)
  // [760, 4096): random memory, with some edge-case words.
  for (let off = 760; off < DATA_SIZE; off += 8) buf.setBigUint64(off, chance(0.2) ? pick([...INT_EDGES, ...F64_EDGES]) : rand64(), true)
  return new Uint8Array(buf.buffer)
}

function program(len, cats) {
  const lines = ['.arch armv8.2-a+crc+lse', '.data', '.balign 4096', 'data:']
  const data = dataRegion()
  for (let i = 0; i < DATA_SIZE; i += 16) lines.push(`  .byte ${Array.from(data.subarray(i, i + 16)).join(',')}`)
  lines.push('.text', '.globl _start', '_start:', '  adrp x28, data', '  add x28, x28, :lo12:data')
  for (let q = 0; q < 32; q += 2) lines.push(`  ldp q${q}, q${q + 1}, [x28, #${q * 16}]`)
  lines.push('  add x27, x28, #512')
  for (let r = 0; r < 26; r += 2) lines.push(`  ldp x${r}, x${r + 1}, [x27, #${r * 8}]`)
  lines.push('  ldp x29, x30, [x27, #224]')
  if (chance(0.5)) {
    const fpcr = (int(0, 3) << 22) | (chance(0.3) ? 1 << 24 : 0) | (chance(0.3) ? 1 << 25 : 0)
    lines.push(`  movz x26, #${fpcr >>> 16}, lsl #16`, '  msr fpcr, x26')
  }
  lines.push(`  movz x26, #${int(0, 15) << 12}, lsl #16`, '  msr nzcv, x26')
  for (let i = 0; i < len; i++) for (const l of [pick(pick(cats))()].flat()) lines.push(l.endsWith(':') ? l : `  ${l}`)
  lines.push('  mov x0, #1', '  mov x1, x28', `  mov x2, #${DATA_SIZE}`, '  mov x8, #64', '  svc #0', '  mov x0, #0', '  mov x8, #93', '  svc #0', '')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------------------------
// Drive: generate -> docker (as/ld/objdump/qemu) -> Rust checker
// ---------------------------------------------------------------------------------------------
const cats = opt.only.split(',').map(c => {
  if (!CATS[c]) throw new Error(`unknown category ${c} (int,mem,branch,fp,simd)`)
  return CATS[c]
})
for (const name of ['count', 'len', 'seed']) {
  const value = Number(opt[name])
  if (!Number.isSafeInteger(value) || value <= 0 || value > 0xffffffff) throw new Error(`invalid ${name}: ${opt[name]}`)
}
const work = opt.keep ? resolve(opt.keep) : ownedTempDir('arm64-difftest-')
const count = Number(opt.count)
for (let i = 0; i < count; i++) {
  const dir = join(work, `case${String(i).padStart(3, '0')}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'prog.S'), program(Number(opt.len), cats))
}

const inner = [
  'set -e',
  'for d in ./case*; do',
  '  aarch64-linux-gnu-as "$d/prog.S" -o "$d/prog.o" 2> "$d/as.err" || { echo "ASSEMBLY FAILED: $d"; head -5 "$d/as.err"; exit 2; }',
  '  aarch64-linux-gnu-ld -static -Ttext=0x80000000 -Tdata=0x80100000 "$d/prog.o" -o "$d/prog"',
  '  aarch64-linux-gnu-objdump -d --no-show-raw-insn "$d/prog" > "$d/prog.dis"',
  '  qemu-aarch64 -cpu neoverse-n1 -one-insn-per-tb -d cpu,fpu,nochain -D "$d/prog.log" "$d/prog" > "$d/prog.out"',
  'done',
  ...(opt.host ? [] : [`chown -R ${/** @type {() => number} */ (process.getuid)()}:${/** @type {() => number} */ (process.getgid)()} /w`]),
].join('\n')
if (opt.host) execFileSync('sh', ['-c', inner], { cwd: work, stdio: 'inherit' })
else execFileSync('docker', ['run', '--rm', '-v', `${work}:/w`, '-w', '/w', IMAGE, 'sh', '-c', inner], { stdio: 'inherit' })

const env = { ...process.env, PATH: `${join(homedir(), '.cargo', 'bin')}:${process.env.PATH}` }
execFileSync('cargo', ['build', '--locked', '--release', '--no-default-features', '--quiet', '--bin', 'arm64_difftest', '--manifest-path', join(CORE, 'Cargo.toml')], { stdio: 'inherit', env })
const bin = join(CORE, 'target', 'release', 'arm64_difftest')
console.log(`seed ${opt.seed}: ${count} programs x ${opt.len} templates [${opt.only}] in ${work}`)
const res = spawnSync(bin, [...(opt.verbose ? ['-v'] : []), work], { stdio: 'inherit' })
if (!opt.keep) rmSync(work, { recursive: true, force: true })
process.exit(res.status ?? 1)

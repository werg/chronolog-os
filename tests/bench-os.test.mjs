// SPDX-License-Identifier: MIT
// The OS benchmark's gate: budgets fail on a regression in a deterministic counter and on a result
// without a budget, a JIT that retires no instructions is reported as broken rather than fast, and
// the RISC-V hot loops are the programs their comments describe.
import test from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { computeCasHash, decodeKernelCbor, encodeKernelCbor, perfCounters, resetPerfCounters } from '@chronolog/peer-session'
import { HOT_LOOPS, checkBudgets, hotLoopProgram, makeBudgets, parseJitStats, perfReport } from '../scripts/bench-os.mjs'

const run = () => ({
  'shell-echo': {
    wallMs: 45, usage: { wasmOps: 49707 },
    counters: { finalityWaits: 0, store: { putBytes: 0 }, hostStore: { putBytes: 0 }, perf: { 'mldsa65.sign': 1, 'vm.reduce': 2 } },
  },
  'riscv-loop-jit': { wallMs: 115, cycles: 50_000_000, mips: 434, snapshotSha256: 'ab', jitStats: { insns: 50_077_423 } },
  'riscv-loop-machine-exit-jit': { variant: 'machine-exit', wallMs: 50, cycles: 50_000_000, mips: 1000, snapshotSha256: 'ef', jitStats: { insns: 49_843_000 } },
  'riscv-loop-machine-jit': { variant: 'machine', wallMs: 300, cycles: 50_000_000, mips: 160, snapshotSha256: '01', jitStats: { insns: 0 } },
  'vm-create-image': { wallMs: 900, boots: 0, firstCommandMs: 400 },
})

test('budgets made from a run pass on it and fail on the nearest regression', () => {
  const budgets = { scenarios: makeBudgets(run()) }
  assert.deepEqual(checkBudgets(budgets, run()), [])
  assert.deepEqual(budgets.scenarios['shell-echo'].usage, { wasmOps: { max: 49707 } })

  const more = run()
  more['shell-echo'].usage.wasmOps = 49708
  more['shell-echo'].counters.finalityWaits = 1
  more['shell-echo'].counters.perf['mldsa65.sign'] = 2
  more['shell-echo'].counters.perf['vm.reduce'] = 4
  // A second signature stays within the 10 % headroom of 1, rounded up; two more reductions do not
  assert.deepEqual(checkBudgets(budgets, more), [
    'shell-echo.usage.wasmOps: 49708 > max 49707',
    'shell-echo.counters.finalityWaits: 1 != 0',
    'shell-echo.counters.perf.vm.reduce: 4 > max 3',
  ])

  // A machine made from a booted image that boots again fails, however fast
  const booted = run()
  booted['vm-create-image'].boots = 1
  assert.deepEqual(checkBudgets(budgets, booted), ['vm-create-image.boots: 1 != 0'])

  const broken = run()
  broken['riscv-loop-jit'].jitStats.insns = 0
  broken['riscv-loop-jit'].snapshotSha256 = 'cd'
  broken['riscv-loop-machine-exit-jit'].jitStats.insns = 0
  assert.deepEqual(checkBudgets(budgets, broken), [
    'riscv-loop-jit.snapshotSha256: "cd" != "ab"',
    'riscv-loop-jit.jitStats.insns: 0 < min 45000000',
    'riscv-loop-machine-exit-jit.jitStats.insns: 0 < min 44858700',
  ])
  // The JIT need not retire the loop it cannot compile (M-mode loads and stores)
  assert.equal(budgets.scenarios['riscv-loop-machine-jit'].jitStats, undefined)

  // A group that was not selected is skipped; a metric missing from a run that was selected is not
  const partial = run()
  Reflect.deleteProperty(partial, 'riscv-loop-jit')
  Reflect.deleteProperty(partial, 'riscv-loop-machine-exit-jit')
  Reflect.deleteProperty(partial, 'riscv-loop-machine-jit')
  Reflect.deleteProperty(partial['shell-echo'], 'usage')
  assert.deepEqual(checkBudgets(budgets, partial), ['shell-echo.usage.wasmOps: missing (budget {"max":49707})'])

  // A result with no budget is no evidence: it fails rather than passing unchecked
  const extra = run()
  extra['riscv-loop-bare-jit'] = { variant: 'bare', wallMs: 600, cycles: 50_000_000, mips: 85, snapshotSha256: '23', jitStats: { insns: 40_951_957 } }
  assert.deepEqual(checkBudgets(budgets, extra), ['riscv-loop-bare-jit: no budget'], 'a result without a budget fails the check')
  assert.deepEqual(checkBudgets({ scenarios: {} }, run()), Object.keys(run()).map(name => name + ': no budget'), 'an empty budget file passes nothing')
})

test('JIT statistics are summed per process and a JIT that ran nothing shows 0 instructions', () => {
  assert.deepEqual(parseJitStats(''), { compiles: 0, compileMs: 0, calls: 0, insns: 0, bails: 0, engines: 0 })
  const text = 'noise\n[JIT_STATS] compiles=3 compile_ms=11.7 calls=9102944 insns=40951975 bails=9102942 avg_insns_per_call=4.5\n' +
    '[JIT_STATS] compiles=0 compile_ms=0.0 calls=0 insns=0 bails=0 avg_insns_per_call=0.0\n'
  assert.deepEqual(parseJitStats(text), { compiles: 3, compileMs: 11.7, calls: 9102944, insns: 40951975, bails: 9102942, engines: 2 })
  assert.equal(parseJitStats('[JIT_STATS] compiles=0 compile_ms=0.0 calls=0 insns=0 bails=0 avg_insns_per_call=0.0').insns, 0)
})

test('the hot loop enters S-mode under Sv39 and loops on an 11-instruction body', () => {
  const bytes = hotLoopProgram()
  const words = Array.from({ length: bytes.length / 4 }, (_, i) => new DataView(bytes.buffer).getUint32(i * 4, true))
  const hex = w => w.toString(16).padStart(8, '0')
  assert.equal(hex(words[0]), '00001117', 'auipc sp, 1')
  assert.equal(hex(words[11]), '180e9073', 'csrw satp, t4')
  assert.equal(hex(words[12]), '12000073', 'sfence.vma')
  assert.equal(hex(words[19]), '30200073', 'mret')
  const body = words.slice(22, 33).map(hex)
  assert.deepEqual(body, [
    '00150513', // addi a0, a0, 1
    '00a5c5b3', // xor a1, a1, a0
    '00359613', // slli a2, a1, 3
    '00c686b3', // add a3, a3, a2
    '00d13023', // sd a3, 0(sp)
    '00013703', // ld a4, 0(sp)
    '0ff77713', // andi a4, a4, 255
    '40e787b3', // sub a5, a5, a4
    '02a78833', // mul a6, a5, a0
    '010888b3', // add a7, a7, a6
    'fc051ce3', // bnez a0, loop (-40)
  ])
})

const wordsOf = bytes => Array.from({ length: bytes.length / 4 }, (_, i) => new DataView(bytes.buffer).getUint32(i * 4, true).toString(16).padStart(8, '0'))

test('the M-mode and bare loops share the prologue but stay in M-mode or leave paging off', () => {
  const sv39 = wordsOf(hotLoopProgram('sv39'))
  const machine = wordsOf(hotLoopProgram('machine'))
  const bare = wordsOf(hotLoopProgram('bare'))
  const exit = wordsOf(hotLoopProgram('machine-exit'))
  // machine: no satp write, no mret; the same 11-instruction body with a store and a load
  assert.deepEqual(machine.filter((w, i) => w !== sv39[i]).length, 2)
  assert.equal(machine[11], '00000013', 'nop instead of csrw satp')
  assert.equal(machine[19], '00000013', 'nop instead of mret')
  // bare: S-mode (mret) with satp left 0
  assert.equal(bare[11], '00000013')
  assert.equal(bare[19], '30200073')
  assert.deepEqual(bare.slice(22), sv39.slice(22))
  // machine-exit: an ALU loop that branches back while a0 % 256 != 0, then stores and loads
  assert.equal(exit[19], '00000013')
  assert.deepEqual(exit.slice(30, 36), [
    '0ff57f93', // andi t6, a0, 255
    'fc0f9ee3', // bnez t6, loop (-36)
    '00d13023', // sd a3, 0(sp)
    '00013703', // ld a4, 0(sp)
    '00e8c8b3', // xor a7, a7, a4
    'fcdff06f', // j loop (-52)
  ])
  assert.ok(!exit.slice(22, 32).some(w => w.endsWith('23') || w.endsWith('03')), 'no load or store in the hot block')
  assert.deepEqual(Object.entries(HOT_LOOPS).map(([v, l]) => [v, l.jit, l.result('jit')]), [
    ['sv39', true, 'riscv-loop-jit'],
    ['machine', false, 'riscv-loop-machine-jit'],
    ['machine-exit', true, 'riscv-loop-machine-exit-jit'],
    ['bare', true, 'riscv-loop-bare-jit'],
  ])
  assert.throws(() => hotLoopProgram('user'), /unknown hot loop user/u)
})

test('the checked-in budgets cover the Desktop window and forbid waiting for finality', () => {
  const { scenarios } = JSON.parse(readFileSync(new URL('../scripts/bench-os-budgets.json', import.meta.url), 'utf8'))
  for (const name of ['window-open', 'window-keystroke']) {
    assert.deepEqual(scenarios[name].counters.finalityWaits, { equal: 0 })
    assert.ok(scenarios[name].wallMs.max > 0)
  }
})

test('fresh-device startup on a shared image has a separate time and byte budget', () => {
  const { scenarios } = JSON.parse(readFileSync(new URL('../scripts/bench-os-budgets.json', import.meta.url), 'utf8'))
  assert.ok(scenarios['prepare-os-image'].counters.store.putBytes.max > 0)
  const startup = scenarios['create-os-shared']
  assert.equal(startup.counters.finalityWaits.equal, 0)
  assert.ok(startup.wallMs.max <= 5424)
  assert.ok(startup.counters.hostStore.putBytes.max < 933532)
})

test('the shell-only cold start retains its pre-image time ceiling', () => {
  const { scenarios } = JSON.parse(readFileSync(new URL('../scripts/bench-os-budgets.json', import.meta.url), 'utf8'))
  const shell = scenarios['create-os-shell']
  assert.ok(shell, 'missing isolated shell budget')
  assert.ok(shell.wallMs.max <= 5424)
  assert.ok(scenarios['create-os-warm'].wallMs.max <= 469)
  assert.equal(shell.counters.finalityWaits.equal, 0)
  assert.ok(shell.counters.store.putBytes.max < scenarios['create-os-cold'].counters.store.putBytes.max)
  const over = { 'create-os-shell': { wallMs: 5425 } }
  assert.ok(checkBudgets({ scenarios }, over).some(reason => reason.startsWith('create-os-shell.wallMs:')))
})

test('a counter nothing counted is a measured 0, under the name Chronolog counts it by', () => {
  resetPerfCounters()
  const none = perfReport(perfCounters())
  assert.equal(none['cbor.decode.bytes'], 0)
  assert.equal(none['sha256Sync.bytes'], 0)
  const budgets = { scenarios: { prepare: { counters: { perf: { 'cbor.decode.bytes': { max: 100 } } } } } }
  assert.deepEqual(checkBudgets(budgets, { prepare: { counters: { perf: none } } }), [])

  computeCasHash(new Uint8Array(200))
  const encoded = encodeKernelCbor('counted')
  decodeKernelCbor(encoded)
  const counted = perfReport(perfCounters())
  assert.ok(counted['sha256Sync.bytes'] > 200)
  assert.equal(counted['cbor.decode.bytes'], encoded.length)
  assert.deepEqual(checkBudgets(budgets, { prepare: { counters: { perf: { ...counted, 'cbor.decode.bytes': 101 } } } }),
    ['prepare.counters.perf.cbor.decode.bytes: 101 > max 100'])
  // A 0 makes no budget: the same scenario does the work from a cold cache
  const made = makeBudgets({ prepare: { counters: { finalityWaits: 0, store: {}, hostStore: {}, perf: none } } })
  assert.deepEqual(made.prepare.counters?.perf, {})
})

// SPDX-License-Identifier: MIT
// What a Chronolog OS user waits for, measured: OS creation (cold and warm), the first shell
// answer, shell round trips, a package install, a window (proc-tree process) open and keystroke,
// RISC-V hot loops per engine and, with --vm, a Linux boot to its ready line per engine and a
// machine made twice (booted, then from the booted image).
//
//   node scripts/bench-os.mjs [--scenarios os,os-shell,os-shared,riscv-loop] [--engines wasm,interp,jit] [--vm] [--jets]
//        [--loops sv39,machine,machine-exit,bare] [--rounds 9] [--output bench.json] [--check default|file] [--update-budgets default|file]
//        [--profile-dir dir]
//
// Each group runs in a fresh process (cold numbers stay cold; JIT statistics are per process).
// Deterministic counters (fuel, guest instructions, CAS bytes, signatures, host calls) are the
// regression signal; wall times are reported with the machine's load average and only fail
// --check past a generous ceiling. Every OS flow runs on a log whose notary key nobody holds, so
// nothing ever becomes final: a flow that waited for finality would time out, and any call to
// `finalized()` is counted and must stay 0.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { cpus, freemem, loadavg, totalmem } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { ownedTempDir } from './owned-temp-dir.mjs'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const DEFAULT_BUDGETS = resolve(import.meta.dirname, 'bench-os-budgets.json')
const OP_TIMEOUT_MS = 120_000
export const HOT_LOOP_CYCLES = 50_000_000

const median = xs => {
  const s = xs.toSorted((a, b) => a - b)
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null
}
const round2 = x => Math.round(x * 100) / 100
const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex')

/** `promise`, or a failure naming `what` once it has been pending `ms`: a wait for finality never ends here. */
async function bounded(promise, what, ms = OP_TIMEOUT_MS) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`BENCH_UNBOUNDED:${what} still pending after ${ms} ms (a finality wait?)`)), ms)
    })])
  } finally {
    clearTimeout(timer)
  }
}

/** The perf counters a budget can name. */
const COUNTER_KEYS = ['mldsa65.sign', 'mldsa65.verify', 'sha256Sync.bytes', 'cbor.decode.bytes', 'vm.reduce', 'vm.image.restore']

/**
 * The counters a scenario reports: Chronolog's without the timings. Chronolog names a counter only
 * once it is counted, so each budgetable one starts at 0: work not done (preparing an image from a
 * warm pack hashes and decodes nothing) is a measured 0, not a missing metric.
 */
export function perfReport(/** @type {Record<string, number>} */ counted) {
  return {
    ...Object.fromEntries(COUNTER_KEYS.map(k => [k, 0])),
    ...Object.fromEntries(Object.entries(counted).filter(([k]) => !k.endsWith('.ms'))),
  }
}

// ---------------------------------------------------------------------------------------------
// OS scenarios (one process: cold creation first, then the warm paths)
// ---------------------------------------------------------------------------------------------

export async function osGroup(/** @type {{ rounds?: any, shared?: boolean, shellOnly?: boolean }} */ { rounds, shared = false, shellOnly = false }) {
  const tImport = performance.now()
  const [{ LogApplicationSession, LogService, createLog, createLogIdentity, notaryPolicy, perfCounters, resetPerfCounters },
    { contentInStore }, { MemoryBytesStore, ContentAddressedStore }, { bindOsTopic }, os, pkgs, procTree] = await Promise.all([
    import('@chronolog/peer-session'), import('@chronolog/peer-session/log-service'), import('@chronolog/records'), import('../packages/wasm-os/src/os-browser.mjs'),
    import('../packages/wasm-os/src/os.mjs'), import('../packages/wasm-os/src/packages.mjs'),
    import('../packages/wasm-os/src/proc-tree.mjs'),
  ])
  const importMs = performance.now() - tImport

  /** A byte store that counts what the session reads and writes. */
  class CountingStore extends MemoryBytesStore {
    constructor() { super(); this.c = { gets: 0, getBytes: 0, puts: 0, putBytes: 0 } }
    async get(key) { const v = await super.get(key); this.c.gets++; this.c.getBytes += v?.byteLength ?? 0; return v }
    async put(key, bytes) { this.c.puts++; this.c.putBytes += bytes.byteLength; return super.put(key, bytes) }
    async putMany(entries) { for (const e of entries) { this.c.puts++; this.c.putBytes += e.value?.byteLength ?? 0 } return super.putMany(entries) }
    async conditionalBatch(cond, changes, o) {
      for (const ch of changes) if (ch.value) { this.c.puts++; this.c.putBytes += ch.value.byteLength }
      return super.conditionalBatch(cond, changes, o)
    }
    async compareAndSwap(key, expected, next, o) { this.c.puts++; this.c.putBytes += next?.byteLength ?? 0; return super.compareAndSwap(key, expected, next, o) }
    async putAllIfEmpty(entries) { for (const e of entries) { this.c.puts++; this.c.putBytes += e.value?.byteLength ?? 0 } return super.putAllIfEmpty(entries) }
    snapshot() { return { ...this.c } }
  }

  const finality = { waits: 0 }
  /** Count every finality wait an OS flow makes through the app or an operation handle. */
  function countFinality(app) {
    const submit = app.submit.bind(app)
    app.submit = async (...args) => {
      const op = await submit(...args)
      if (op && typeof op.finalized === 'function') {
        const f = op.finalized.bind(op)
        op.finalized = (...a) => { finality.waits++; return f(...a) }
      }
      return op
    }
    if (typeof app.finalized === 'function') {
      const f = app.finalized.bind(app)
      app.finalized = (...a) => { finality.waits++; return f(...a) }
    }
    return app
  }

  let store = new CountingStore()
  const hostStore = new CountingStore()
  const identity = createLogIdentity()
  const neverAnchors = notaryPolicy(createLogIdentity().id)
  const results = {}
  let scenarioStart = null
  // --profile-dir: one CPU profile per scenario (open in Chrome DevTools or summarise by self time)
  const profileDir = process.env.BENCH_PROFILE_DIR || null
  let inspector = null, profiling = null
  if (profileDir) {
    const { Session } = await import('node:inspector/promises')
    inspector = new Session()
    inspector.connect()
    await inspector.post('Profiler.enable')
    await inspector.post('Profiler.setSamplingInterval', { interval: 200 })
  }
  async function begin(name) {
    resetPerfCounters()
    finality.waits = 0
    scenarioStart = { store: store.snapshot(), host: hostStore.snapshot() }
    if (inspector) { profiling = name; await inspector.post('Profiler.start') }
  }
  async function counters() {
    if (inspector && profiling) {
      const { profile } = await inspector.post('Profiler.stop')
      writeFileSync(resolve(/** @type {string} */ (profileDir), profiling + '.cpuprofile'), JSON.stringify(profile))
      profiling = null
    }
    const d = (a, b) => Object.fromEntries(Object.keys(a).map(k => [k, a[k] - b[k]]))
    const pick = perfReport(perfCounters())
    return {
      finalityWaits: finality.waits,
      store: d(store.snapshot(), scenarioStart.store),
      hostStore: d(hostStore.snapshot(), scenarioStart.host),
      perf: pick,
    }
  }

  // --- cold: log creation, app open, createOs, first command (time to first shell answer)
  let image, sharedContent
  if (shared) {
    // A deployment prepares the image once. The device starts with a distinct empty store.
    await begin('prepare-os-image')
    const start = performance.now()
    const cas = new ContentAddressedStore({ store })
    image = (await os.osImageRoot(/** @type {any} each vendored package declares its own copy of the class */ (cas))).ref
    const held = await cas.reachable([image.slice('cas:sha256-'.length)])
    sharedContent = contentInStore({ store, whole: async hashes => hashes.map(hash => held.has(hash)) })
    results['prepare-os-image'] = { wallMs: round2(performance.now() - start), counters: await counters() }
    store = new CountingStore()
  }
  const host = new LogService({ identity: createLogIdentity(), store: hostStore, ...(sharedContent === undefined ? {} : { content: [sharedContent] }) })
  const scenario = shellOnly ? 'create-os-shell' : shared ? 'create-os-shared' : 'create-os-cold'
  await begin(scenario)
  const t0 = performance.now()
  const genesis = await createLog(host, {
    finality: neverAnchors, creator: identity, creatorAccountId: 'bench',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'procs', 'os/dev', 'os/warm', 'os/inst'] }],
  })
  const app = countFinality(await LogApplicationSession.open({
    genesis, identity, host, store, syncIntervalMs: 0, derive: { policy: { mode: 'execute' }, attest: true },
  }))
  await app.sync()
  const tLog = performance.now()
  // The drive, bound as every OS binds it: native path policy against the accounts of os/dev
  assert.equal(await bindOsTopic(app, 'vfs', { accountsTopic: 'os/dev' }), true)
  const tVfs = performance.now()
  await bounded(os.createOs(app, shellOnly ? { name: 'dev', packages: {} } : { name: 'dev', image }), 'createOs')
  const tCreate = performance.now()
  results[scenario] = {
    wallMs: round2(tCreate - tVfs),
    phases: { importMs: round2(importMs), logOpenMs: round2(tLog - t0), vfsBindMs: round2(tVfs - tLog), createOsMs: round2(tCreate - tVfs) },
    counters: await counters(),
  }
  if (shellOnly) {
    await app.close()
    return results
  }
  const prompt = shared ? 'first-prompt-shared' : 'first-prompt'
  await begin(prompt)
  const first = await bounded(os.runOnOs(app, { name: 'dev', cmd: 'echo ready' }), 'first command')
  const tFirst = performance.now()
  assert.equal(first.result?.stdout, 'ready\n', first.code)
  results[prompt] = {
    wallMs: round2(tFirst - tCreate),
    // From process start: Node startup, imports, log creation, createOs and the first command
    ...(shared ? { sinceDeviceStartMs: round2(tFirst - t0) } : { sinceProcessStartMs: round2(process.uptime() * 1000) }),
    usage: first.result.usage,
    counters: await counters(),
  }

  if (shared) {
    await app.close()
    return results
  }

  // --- warm createOs: a second OS on the same store (the shell and reducer are already in CAS)
  await begin('create-os-warm')
  const tw = performance.now()
  await bounded(os.createOs(app, { name: 'warm' }), 'createOs warm')
  results['create-os-warm'] = { wallMs: round2(performance.now() - tw), counters: await counters() }

  // --- shell round trips: read-only commands answer from a simulation (no log write)
  const shellCases = {
    'shell-echo': { cmd: 'echo hello', stdout: 'hello\n' },
    'shell-ls': { cmd: 'ls /mnt', check: out => assert.match(out, /\bd\b/u) },
    'shell-pipeline': { cmd: 'printf "b\\na\\nc\\n" | sort | head -n 2 | wc -l', stdout: '2\n' },
  }
  // A directory for ls (a committed write)
  const mk = await bounded(os.runOnOs(app, { name: 'dev', cmd: 'mkdir -p d && echo x > d/f' }), 'mkdir')
  assert.equal(mk.result?.exitCode, 0, mk.result?.stderr ?? mk.code)
  for (const [name, spec] of Object.entries(shellCases)) {
    const millis = []
    let usage = null
    let c = null
    for (let r = 0; r < rounds + 1; r++) {
      if (r === 1) await begin(name)
      const t = performance.now()
      const op = await bounded(os.runOnOs(app, { name: 'dev', cmd: spec.cmd }), name)
      const ms = performance.now() - t
      assert.equal(op.result?.exitCode, 0, op.result?.stderr ?? op.code)
      if (spec.stdout !== undefined) assert.equal(op.result.stdout, spec.stdout)
      else spec.check(op.result.stdout)
      assert.equal(op.ephemeral, true, name + ' should answer without a log write')
      usage ??= op.result.usage
      assert.deepEqual(op.result.usage, usage, 'inconsistent metering for ' + name)
      if (r > 0) millis.push(ms)
    }
    c = await counters()
    results[name] = { wallMs: round2(median(millis)), samples: millis.length, usage, counters: perRound(c, rounds) }
  }

  // --- a committed shell write (sign, fold, sync), the drive changes
  {
    const millis = []
    let usage = null
    for (let r = 0; r < rounds + 1; r++) {
      if (r === 1) await begin('shell-write')
      const t = performance.now()
      const op = await bounded(os.runOnOs(app, { name: 'dev', cmd: `echo ${r % 2} > /mnt/w.txt` }), 'shell-write')
      const ms = performance.now() - t
      assert.equal(op.result?.exitCode, 0, op.result?.stderr ?? op.code)
      assert.equal(op.ephemeral, false)
      usage ??= op.result.usage
      if (r > 0) millis.push(ms)
    }
    results['shell-write'] = { wallMs: round2(median(millis)), samples: millis.length, usage, counters: perRound(await counters(), rounds) }
  }

  // --- package install: hot-install jq into os/inst, then its first run
  await bounded(os.createOs(app, { name: 'inst' }), 'createOs inst')
  {
    const jq = pkgs.readStarterPackageBytes('jq')
    assert.ok(jq, 'no starter package jq')
    await begin('install')
    const t = performance.now()
    await bounded(os.installOsPackage(app, { name: 'inst', pkgName: 'jq', wasmBytes: jq }), 'installOsPackage')
    const tInstalled = performance.now()
    const run = await bounded(os.runOnOs(app, { name: 'inst', cmd: 'echo \'{"a":[1,2,3]}\' | jq -c ".a | add"' }), 'jq first run')
    const tRun = performance.now()
    assert.equal(run.result?.stdout, '6\n', run.result?.stderr ?? run.code)
    results['install'] = {
      wallMs: round2(tInstalled - t), firstRunMs: round2(tRun - tInstalled), packageBytes: jq.byteLength,
      usage: run.result.usage, counters: await counters(),
    }
  }

  // --- window open: the Desktop's proc-tree topic (this package's program, as Tendriller binds it),
  // a TUI process spawned with its first quantum; then keystrokes into the first window while
  // all of them stay open (every process lives in the one `procs` topic state)
  {
    const tuiProg = procTree.readInteractiveAppProgram('pi')
    assert.ok(tuiProg, 'no interactive app pi')
    const { descriptorRef: desc } = await procTree.bindProcTree(app, {
      programs: [{ name: 'pi', compiledProgram: tuiProg, maxMemoryBytes: tuiProg.maxMemoryBytes, maxFuel: 30_000_000 }],
    })
    const spawn = pid => procTree.spawnProc(app, {
      pid, descriptorRef: desc, argv: ['pi', '/mnt/shared'], tty: { cols: 80, rows: 24, raw: true },
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 30_000_000, quantumFuel: 20_000_000 },
      permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
    })
    const first = await bounded(spawn('win-0'), 'spawnProc')
    assert.match(first.stdout, /80x24/u)
    const opens = []
    await begin('window-open')
    for (let r = 1; r <= rounds; r++) {
      const t = performance.now()
      const p = await bounded(spawn('win-' + r), 'spawnProc')
      opens.push(performance.now() - t)
      assert.equal(p.status, 'waiting')
      assert.match(p.stdout, /80x24/u)
    }
    results['window-open'] = { wallMs: round2(median(opens)), samples: opens.length, counters: perRound(await counters(), rounds) }
    const keys = []
    await begin('window-keystroke')
    for (let r = 0; r < rounds; r++) {
      const t = performance.now()
      const k = await bounded(procTree.deliverToProc(app, { pid: 'win-0', kind: 'stdin', data: '/model alpha\r', step: true }), 'deliverToProc')
      keys.push(performance.now() - t)
      assert.equal(k.status, 'waiting')
      assert.match(k.stdoutDelta.replace(/\x1b\[[?\d;]*[A-Za-z]/gu, ''), /Switched model to alpha/u)
    }
    const procs = await app.query('procs', null)
    results['window-keystroke'] = {
      wallMs: round2(median(keys)), samples: keys.length, openWindows: rounds + 1,
      procsStateBytes: JSON.stringify(procs).length, counters: perRound(await counters(), rounds),
    }
  }

  await app.close()
  return results
}

/** Divide counters measured over `n` rounds by `n` (they are per-round deterministic). */
function perRound(c, n) {
  const div = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? round2(v / n) : div(v)]))
  return { ...div(c), finalityWaits: c.finalityWaits }
}

// ---------------------------------------------------------------------------------------------
// RISC-V hot loops at the reset vector (S-mode under Sv39, M-mode, bare S-mode), a fixed cycle count
// ---------------------------------------------------------------------------------------------

/** RV64 encoders for the handful of instructions the loops need. */
const R = (f7, rs2, rs1, f3, rd, op) => (f7 << 25 | rs2 << 20 | rs1 << 15 | f3 << 12 | rd << 7 | op) >>> 0
const I = (imm, rs1, f3, rd, op) => ((imm & 0xfff) << 20 | rs1 << 15 | f3 << 12 | rd << 7 | op) >>> 0
const S = (imm, rs2, rs1, f3, op) => ((imm >> 5 & 0x7f) << 25 | rs2 << 20 | rs1 << 15 | f3 << 12 | (imm & 0x1f) << 7 | op) >>> 0
const B = (imm, rs2, rs1, f3) => ((imm >> 12 & 1) << 31 | (imm >> 5 & 0x3f) << 25 | rs2 << 20 | rs1 << 15 | f3 << 12 | (imm >> 1 & 0xf) << 8 | (imm >> 11 & 1) << 7 | 0x63) >>> 0
const U = (imm20, rd, op) => (imm20 << 12 | rd << 7 | op) >>> 0
const J = imm => ((imm >> 20 & 1) << 31 | (imm >> 1 & 0x3ff) << 21 | (imm >> 11 & 1) << 20 | (imm >> 12 & 0xff) << 12 | 0x6f) >>> 0

const CSRW = (csr, rs1) => I(csr, rs1, 1, 0, 0x73)
const NOP = I(0, 0, 0, 0, 0x13)

/**
 * Hot-loop variants, each a program at the reset vector run for a fixed cycle count. `jit` says
 * whether the JIT must retire the loop: a JIT run of such a variant that retires 0 instructions is
 * `jitBroken` and fails `--check`.
 *
 * - `sv39`: S-mode under Sv39 paging (an identity gigapage), as a kernel runs; a store and a load
 *   every iteration go through the JIT's TLB fast path.
 * - `machine`: the same loop left in M-mode. The JIT has no M-mode RAM path and refuses a region
 *   whose entry block loads or stores, so this loop runs interpreted under every engine.
 * - `machine-exit`: an M-mode ALU loop that stores and loads in a cold block every 256 iterations,
 *   the shape of a firmware or replay loop. d0c5082 leaves that block out of the JIT region, so
 *   the branch to it exits to the interpreter; before, the whole region was refused.
 * - `bare`: the `sv39` loop in S-mode with paging off. The JIT retires the ALU instructions, but
 *   every load or store leaves JIT code (one bail per iteration).
 */
export const HOT_LOOPS = {
  sv39: { jit: true, result: engine => `riscv-loop-${engine}` },
  machine: { jit: false, result: engine => `riscv-loop-machine-${engine}` },
  'machine-exit': { jit: true, result: engine => `riscv-loop-machine-exit-${engine}` },
  bare: { jit: true, result: engine => `riscv-loop-bare-${engine}` },
}

/**
 * The loop program for `variant`. Every variant shares a 22-word prologue, which builds the Sv39
 * root table and `mret`s to S-mode at word 20 (`sv39`); `bare` leaves `satp` 0 and the M-mode
 * variants fall through instead of `mret`. The `sv39`, `machine` and `bare` body is 11
 * instructions: ALU, shift, multiply, a store and a load, a taken branch. The final device
 * snapshot (registers, counters) must match across engines.
 */
export function hotLoopProgram(variant = 'sv39') {
  if (!Object.hasOwn(HOT_LOOPS, variant)) throw new Error(`unknown hot loop ${variant}`)
  const [sp, t0, t1, t2, t3, t4, t5, t6, a0, a1, a2, a3, a4, a5, a6, a7] = [2, 5, 6, 7, 28, 29, 30, 31, 10, 11, 12, 13, 14, 15, 16, 17]
  const paging = variant === 'sv39'
  const supervisor = variant === 'sv39' || variant === 'bare'
  const words = [
    U(1, sp, 0x17), // 0:  auipc sp, 1          scratch slot one page above the code
    U(2, t3, 0x17), // 4:  auipc t3, 2
    I(12, t3, 5, t3, 0x13), // 8:  srli t3, t3, 12
    I(12, t3, 1, t3, 0x13), // 12: slli t3, t3, 12   root page table, two pages above the code
    U(0x20000, t2, 0x37), // 16: lui t2, 0x20000   PPN 0x80000 << 10
    I(0xcf, t2, 0, t2, 0x13), // 20: addi t2, t2, 0xcf  V R W X A D
    S(16, t2, t3, 3, 0x23), // 24: sd t2, 16(t3)     VPN[2] = 2: identity-map 0x80000000
    I(12, t3, 5, t4, 0x13), // 28: srli t4, t3, 12
    I(8, 0, 0, t5, 0x13), // 32: li t5, 8
    I(60, t5, 1, t5, 0x13), // 36: slli t5, t5, 60
    R(0, t5, t4, 6, t4, 0x33), // 40: or t4, t4, t5      satp = Sv39 | root
    paging ? CSRW(0x180, t4) : NOP, // 44: csrw satp, t4
    0x12000073, // 48: sfence.vma
    U(0, t0, 0x17), // 52: auipc t0, 0
    I(28, t0, 0, t0, 0x13), // 56: addi t0, t0, 28   (-> 80, after mret)
    CSRW(0x341, t0), // 60: csrw mepc, t0
    U(1, t1, 0x37), // 64: lui t1, 1
    I(-2048, t1, 0, t1, 0x13), // 68: addi t1, t1, -2048 (0x800: MPP = S)
    CSRW(0x300, t1), // 72: csrw mstatus, t1
    supervisor ? 0x30200073 : NOP, // 76: mret
    I(0, 0, 0, a0, 0x13), // 80: li a0, 0
    I(7, 0, 0, a3, 0x13), // 84: li a3, 7
  ]
  if (variant === 'machine-exit') {
    words.push(
      // loop:
      I(1, a0, 0, a0, 0x13), // addi a0, a0, 1
      R(0, a0, a1, 4, a1, 0x33), // xor a1, a1, a0
      I(3, a1, 1, a2, 0x13), // slli a2, a1, 3
      R(0, a2, a3, 0, a3, 0x33), // add a3, a3, a2
      I(255, a3, 7, a4, 0x13), // andi a4, a3, 255
      R(0x20, a4, a5, 0, a5, 0x33), // sub a5, a5, a4
      R(1, a0, a5, 0, a6, 0x33), // mul a6, a5, a0
      R(0, a6, a7, 0, a7, 0x33), // add a7, a7, a6
      I(255, a0, 7, t6, 0x13), // andi t6, a0, 255
      B(-(9 * 4), 0, t6, 1), // bnez t6, loop
      // every 256th iteration:
      S(0, a3, sp, 3, 0x23), // sd a3, 0(sp)
      I(0, sp, 3, a4, 0x03), // ld a4, 0(sp)
      R(0, a4, a7, 4, a7, 0x33), // xor a7, a7, a4
      J(-(13 * 4)), // j loop
    )
  } else {
    words.push(
      // loop:
      I(1, a0, 0, a0, 0x13), // addi a0, a0, 1
      R(0, a0, a1, 4, a1, 0x33), // xor a1, a1, a0
      I(3, a1, 1, a2, 0x13), // slli a2, a1, 3
      R(0, a2, a3, 0, a3, 0x33), // add a3, a3, a2
      S(0, a3, sp, 3, 0x23), // sd a3, 0(sp)
      I(0, sp, 3, a4, 0x03), // ld a4, 0(sp)
      I(255, a4, 7, a4, 0x13), // andi a4, a4, 255
      R(0x20, a4, a5, 0, a5, 0x33), // sub a5, a5, a4
      R(1, a0, a5, 0, a6, 0x33), // mul a6, a5, a0
      R(0, a6, a7, 0, a7, 0x33), // add a7, a7, a6
      B(-(10 * 4), 0, a0, 1), // bne a0, x0, loop
    )
  }
  words.push(0x0000006f) // j .  (never reached: a0 never wraps within the run)
  const out = new Uint8Array(words.length * 4)
  const dv = new DataView(out.buffer)
  words.forEach((w, i) => dv.setUint32(i * 4, w, true))
  return out
}

export async function riscvLoopGroup(/** @type {{ engine?: any, cycles?: any, variant?: string }} */ { engine, cycles, variant = 'sv39' }) {
  const [{ ContentAddressedStore, MemoryBytesStore, MerklePageFile }, { encodeBootBundle }, reactor, jetMod] = await Promise.all([
    import('@chronolog/records'), import('../packages/riscv-core/ts/boot.mjs'),
    import('../packages/riscv-core/ts/reactor.mjs'), import('../packages/riscv-core/ts/riscv-jet.mjs'),
  ])
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const bundle = encodeBootBundle({ fwJump: hotLoopProgram(variant), kernelImage: new Uint8Array(0), bootargs: '' })
  const ramSize = 64 * 1024 * 1024
  const counters = { pageReads: 0, pageWrites: 0, hostPageCalls: 0 }
  let machine
  if (engine === 'wasm') {
    const m = new reactor.ReactorMachine({ cas, profile: 1, ramSize })
    machine = {
      boot: b => m.boot(b), step: n => m.step({ maxCycles: n }).stop.kind, cycles: () => /** @type {any} */ (m.x).cm_cycles(),
      snapshot: () => m.snapshot(), close() {}, usage: () => m.usage,
    }
  } else {
    const addon = jetMod.loadRiscvJetAddon()
    if (!addon) throw new Error('BENCH_NO_RISCV_JET: run npm run build:riscv-jet')
    let file = null
    const pages = {
      open() {
        file = new MerklePageFile({ dbRoot: null, cas, partition: 'public', pageSize: 4096, onMissingCas: h => { throw new Error('missing ' + h) } })
        return 1
      },
      read(_h, offset, u8) { counters.hostPageCalls++; counters.pageReads++; file.readInto(offset >>> 0, u8); return u8.byteLength },
      write(_h, offset, u8) { counters.hostPageCalls++; counters.pageWrites++; file.writeFrom(offset >>> 0, u8); return u8.byteLength },
      commit() { return file.commit() },
      close() { return 0 },
    }
    const h = addon.create(pages)
    const rc = addon.init(h, new Uint8Array(0), 1, ramSize)
    if (rc !== 0) throw new Error('BENCH_JET_INIT:' + rc)
    machine = {
      boot: b => { const r = addon.boot(h, b); if (r !== 0) throw new Error('BENCH_JET_BOOT:' + r) },
      step: n => addon.step(h, n, 0), cycles: () => addon.cycles(h),
      snapshot: () => new Uint8Array(addon.snapshot(h)), close: () => addon.close(h), usage: () => counters,
    }
  }
  machine.boot(bundle)
  // A short warm-up step so the JIT has compiled the loop before the timed run
  machine.step(100_000)
  const c0 = BigInt(machine.cycles())
  const t = performance.now()
  machine.step(cycles)
  const ms = performance.now() - t
  const retired = BigInt(machine.cycles()) - c0
  const name = HOT_LOOPS[variant].result(engine)
  assert.equal(Number(retired), cycles, `${name}: the machine stopped early`)
  const snapshot = sha256Hex(machine.snapshot())
  const usage = machine.usage()
  machine.close()
  return {
    [name]: {
      variant, wallMs: round2(ms), cycles: Number(retired), mips: round2(Number(retired) / ms / 1000),
      snapshotSha256: snapshot, counters: { ...usage },
    },
  }
}

// ---------------------------------------------------------------------------------------------
// Linux boot to the image's ready line, in the derivation a `vm/<name>` boot runs (opt-in: minutes)
// ---------------------------------------------------------------------------------------------

export async function vmBootGroup(/** @type {{ engine?: any }} */ { engine }) {
  const [{ ContentAddressedStore, MemoryBytesStore }, { JetRegistry, QuickJsSandbox }, { DEFAULT_RUNTIME_MANIFEST }, machines, jetMod] = await Promise.all([
    import('@chronolog/records'), import('@chronolog/materializer'), import('@chronolog/protocol'),
    import('../packages/vm/src/machines.mjs'), import('../packages/riscv-core/ts/riscv-jet.mjs'),
  ])
  /** @type {any} each vendored package declares its own ContentAddressedStore class */
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 512 * 1024 * 1024 })
  const { emulator, host, hostImports: std } = await machines.installMachineHost(cas)
  const { bytes, profile } = machines.linuxBootBundle()
  const bundle = await machines.putBootBundle(cas, bytes)
  const registry = new JetRegistry()
  let opens = 0
  if (engine !== 'wasm') {
    const jet = jetMod.registerRiscvMachineJet(registry, emulator)
    assert.ok(jet, 'native RV64 jet must register')
    const invoke = jet.invoke
    jet.invoke = (...args) => { opens++; return invoke(...args) }
  }
  const sandbox = new QuickJsSandbox({ jetRegistry: registry, auditMode: engine === 'wasm' })
  const users = [{ principal: 'alice', user: 'alice', uid: 1001 }]
  /** @param {any} inputs @returns {Promise<any>} the invocation's result: `{ ok, value }` or `{ ok: false, code, detail }` */
  const derive = inputs => sandbox.invoke({
    imports: { ...std, 'chronolog/machine-host': host }, builtins: DEFAULT_RUNTIME_MANIFEST.builtins,
    machine: { emulators: [emulator], maxRamBytes: 1 << 30 }, moduleSpecifier: 'chronolog/machine-host', exportName: 'default',
    method: 'derive', logId: 'a'.repeat(64), state: null,
    payload: { inputs, context: { drive: null, users }, emulator: `cas:sha256-${emulator}` },
    tx: { logId: 'a'.repeat(64), opId: inputs.opId, author: 'c'.repeat(64), authorTimestampMs: inputs.timeMs, clockMs: inputs.timeMs, operationId: inputs.opId },
    topics: {}, cas, casPartition: 'public', readOnly: false,
    maxMemoryBytes: 256 * 1024 * 1024, maxFuel: 1_000_000_000, reportUsage: true,
  })
  try {
    const t = performance.now()
    const boot = await derive({ boot: { bundle, ramSize: 256 * 1024 * 1024, profile }, timeMs: 1_700_000_000_000, author: 'a'.repeat(64), opId: 'b'.repeat(64), maxCycles: 200_000_000_000 })
    const bootMs = performance.now() - t
    assert.ok(boot.ok, boot.code + ' ' + boot.detail)
    assert.match(boot.value.output.result.stdout, /CHRONOLOG_ALPINE_READY/u)
    assert.equal(opens > 0, engine !== 'wasm', 'the selected engine must have run the boot')
    // A shell command with a drive write on the booted image (restore, run, write back)
    const machine = boot.value.output.machine
    const t2 = performance.now()
    const cmd = await derive({
      machine, command: { cmd: 'echo hello > /mnt/bench.txt; cat /mnt/bench.txt', account: users[0] },
      timeMs: 1_700_000_010_000, author: 'a'.repeat(64), opId: 'd'.repeat(64), maxCycles: 20_000_000_000, keep: true,
    })
    const cmdMs = performance.now() - t2
    assert.ok(cmd.ok, cmd.code + ' ' + cmd.detail)
    assert.equal(cmd.value.output.result.stdout, 'hello\n', cmd.value.output.result.stderr)
    return {
      [`vm-boot-${engine}`]: { wallMs: round2(bootMs), usage: boot.usage, machine: { ramRoot: machine?.ramRoot ?? null } },
      [`vm-command-${engine}`]: { wallMs: round2(cmdMs), usage: cmd.usage, machine: { ramRoot: cmd.value.output.machine?.ramRoot ?? null } },
    }
  } finally {
    sandbox.dispose()
  }
}

/**
 * `createMachine` twice in one session, as a page makes its machines: the first boots Linux in the
 * `boot` derivation, the second has the same boot key and starts from the first's image (`image`
 * command, no boot). Counts the boot derivations each runs; the second must run none.
 */
export async function vmCreateGroup() {
  const [{ LogApplicationSession, LogService, createLog, createLogIdentity, notaryPolicy }, { MemoryBytesStore }, { QuickJsSandbox, seedStandardModules },
    machines, { osBuiltins }] = await Promise.all([
    import('@chronolog/peer-session'), import('@chronolog/records'), import('@chronolog/materializer'),
    import('../packages/vm/src/machines.mjs'), import('../packages/vm/src/db.mjs'),
  ])
  /** @type {any} peer-session and materializer each declare their own ReducerSandbox */
  const sandbox = new QuickJsSandbox({ builtins: /** @type {any} each vendored package declares its own copy of the class */ (osBuiltins()) })
  const counter = { boots: 0 }
  const counted = new Proxy(sandbox, {
    get(target, key) {
      if (key === 'invoke') return input => { if (input.method === 'derive' && input.payload?.inputs?.boot) counter.boots++; return target.invoke(input) }
      const v = target[key]
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const neverAnchors = notaryPolicy(createLogIdentity().id)
  const genesis = await createLog(host, { finality: neverAnchors, creator: identity, creatorAccountId: 'bench', domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'vm/a', 'vm/b'] }] })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: counted, derive: { policy: { mode: 'execute' }, attest: true } })
  try {
    await app.sync()
    const std = await seedStandardModules(app.cas)
    assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { takesFrom: COMMAND_SENDERS, allowPublicWrite: true } })).ok, true)
    await app.sync()
    const results = {}
    for (const [name, result, expected] of [['a', 'vm-create-boot', 'boot'], ['b', 'vm-create-image', 'image']]) {
      const before = counter.boots
      const t = performance.now()
      const made = await bounded(machines.createMachine(app, { name }), 'createMachine ' + name, 600_000)
      results[result] = { wallMs: round2(performance.now() - t), boots: counter.boots - before }
      assert.equal(made.bootedFrom, expected)
    }
    const t = performance.now()
    const r = await bounded(machines.runOnMachine(app, { name: 'b', cmd: 'echo warm', accountName: 'bench' }), 'first command on the reused image')
    assert.equal(r.result?.stdout, 'warm\n', JSON.stringify(r))
    results['vm-create-image'].firstCommandMs = round2(performance.now() - t)
    return results
  } finally {
    await app.close()
    sandbox.dispose()
  }
}

// ---------------------------------------------------------------------------------------------
// Parent: fresh processes, environment, budgets
// ---------------------------------------------------------------------------------------------

const ENGINES = {
  wasm: {},
  interp: { CHRONOLOG_NO_JIT: '1' },
  jit: {},
}

/** One image pack cache per run, empty at its start: a pack left by earlier work would make the cold OS a warm one. */
let imageCache = ''
function runChild(group, args, env = {}) {
  imageCache ||= ownedTempDir('bench-os-images-')
  const r = spawnSync(process.execPath, [process.argv[1], '--child', group, ...args], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20,
    env: { ...process.env, CHRONOLOG_JIT_STATS: '1', CHRONOLOG_IMAGE_CACHE: imageCache, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (r.status !== 0) {
    process.stderr.write(r.stderr ?? '')
    throw new Error(`BENCH_CHILD_FAILED:${group} ${args.join(' ')} (status ${r.status}, signal ${r.signal})`)
  }
  return { result: JSON.parse(/** @type {string} */ (r.stdout.trim().split('\n').at(-1))), stderr: r.stderr }
}

/** `[JIT_STATS] compiles=.. compile_ms=.. calls=.. insns=.. bails=..` lines, summed. */
export function parseJitStats(text) {
  const sum = { compiles: 0, compileMs: 0, calls: 0, insns: 0, bails: 0, engines: 0 }
  for (const m of text.matchAll(/\[JIT_STATS\] compiles=(\d+) compile_ms=([\d.]+) calls=(\d+) insns=(\d+) bails=(\d+)/gu)) {
    sum.engines++
    sum.compiles += Number(m[1]); sum.compileMs += Number(m[2]); sum.calls += Number(m[3]); sum.insns += Number(m[4]); sum.bails += Number(m[5])
  }
  sum.compileMs = round2(sum.compileMs)
  return sum
}

function environment() {
  let commit = null
  try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim() } catch {}
  const [l1, l5, l15] = loadavg()
  return {
    node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, cpus: cpus().length,
    loadavg: [round2(l1), round2(l5), round2(l15)], freeMemGiB: round2(freemem() / 2 ** 30), totalMemGiB: round2(totalmem() / 2 ** 30),
    commit, affinity: process.env.BENCH_AFFINITY ?? null,
    // Wall times taken with a 1-minute load average above half the CPU count are labelled heavy.
    heavyLoad: l1 > cpus().length / 2,
  }
}

/** Walk `budget` against `actual`: `{ max }`, `{ min }`, `{ equal }` leaves; returns failure strings. */
export function checkBudgets(budgets, results) {
  const failures = []
  const walk = (b, a, path) => {
    if (b && typeof b === 'object' && ('max' in b || 'min' in b || 'equal' in b)) {
      if (a === undefined || a === null) { failures.push(`${path}: missing (budget ${JSON.stringify(b)})`); return }
      if ('max' in b && !(a <= b.max)) failures.push(`${path}: ${a} > max ${b.max}`)
      if ('min' in b && !(a >= b.min)) failures.push(`${path}: ${a} < min ${b.min}`)
      if ('equal' in b && JSON.stringify(a) !== JSON.stringify(b.equal)) failures.push(`${path}: ${JSON.stringify(a)} != ${JSON.stringify(b.equal)}`)
      return
    }
    for (const [k, v] of Object.entries(b)) {
      if (k.startsWith('$')) continue
      walk(v, a?.[k], path ? `${path}.${k}` : k)
    }
  }
  // A scenario group that was not selected (say vm-boot without --vm) is not a failure
  for (const [name, b] of Object.entries(budgets.scenarios)) if (results[name] !== undefined) walk(b, results[name], name)
  // A result that ran without a budget is not evidence that it met one
  for (const name of Object.keys(results)) if (!Object.hasOwn(budgets.scenarios, name)) failures.push(`${name}: no budget`)
  return failures
}

const headroom = (v, f = 1.5) => Math.ceil(v * f)

/** Budgets from a run: counters +50 %, so that a step up shows and ordinary growth doesn't; wall times a loose 3x ceiling. */
export function makeBudgets(results) {
  const scenarios = {}
  for (const [name, r] of Object.entries(results)) {
    const b = {}
    if (typeof r.wallMs === 'number') b.wallMs = { max: Math.max(200, headroom(r.wallMs, 3)) }
    if (typeof r.sinceDeviceStartMs === 'number') b.sinceDeviceStartMs = { max: headroom(r.sinceDeviceStartMs, 3) }
    if (typeof r.usage?.wasmOps === 'number') b.usage = { wasmOps: { max: headroom(r.usage.wasmOps) } }
    if (r.counters?.finalityWaits !== undefined) {
      b.counters = { finalityWaits: { equal: 0 }, perf: {} }
      // A counter that stayed 0 gets no budget: a warm image pack must not forbid a cold one's work
      for (const k of COUNTER_KEYS) if (r.counters.perf?.[k] > 0) b.counters.perf[k] = { max: headroom(r.counters.perf[k]) }
      for (const s of ['store', 'hostStore']) if (typeof r.counters[s]?.putBytes === 'number') b.counters[s] = { putBytes: { max: headroom(r.counters[s].putBytes) } }
    }
    if (typeof r.procsStateBytes === 'number') b.procsStateBytes = { max: headroom(r.procsStateBytes) }
    // A machine made from a booted image boots nothing
    if (typeof r.boots === 'number') b.boots = { equal: r.boots }
    if (name.startsWith('riscv-loop-')) {
      b.cycles = { equal: r.cycles }
      b.snapshotSha256 = { equal: r.snapshotSha256 }
      b.mips = { min: Math.floor(r.mips / 4) }
      // A loop the JIT must retire keeps 90 % of what it retired (at most the cycle count)
      if (name.endsWith('-jit') && HOT_LOOPS[r.variant ?? 'sv39'].jit) {
        b.jitStats = { insns: { min: Math.floor(Math.min(r.cycles, r.jitStats?.insns ?? r.cycles) * 0.9) } }
      }
    }
    if (name.startsWith('vm-boot-') || name.startsWith('vm-command-')) {
      b.machine = { ramRoot: { equal: r.machine.ramRoot } }
      if (name.startsWith('vm-boot-') && name.endsWith('-jit')) b.jitStats = { insns: { min: 1 } }
    }
    scenarios[name] = b
  }
  return scenarios
}

async function main() {
  const { values } = parseArgs({ options: {
    scenarios: { type: 'string', default: 'os,os-shell,os-shared,riscv-loop' },
    engines: { type: 'string', default: 'wasm,interp,jit' },
    loops: { type: 'string', default: Object.keys(HOT_LOOPS).join(',') },
    vm: { type: 'boolean', default: false },
    jets: { type: 'boolean', default: false },
    rounds: { type: 'string', default: '9' },
    cycles: { type: 'string', default: String(HOT_LOOP_CYCLES) },
    output: { type: 'string' },
    check: { type: 'string' },
    'profile-dir': { type: 'string' },
    'update-budgets': { type: 'string' },
    help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('node scripts/bench-os.mjs [--scenarios os,os-shell,os-shared,riscv-loop,jet-workers] [--engines wasm,interp,jit] [--vm] [--jets] [--loops sv39,machine,machine-exit,bare] [--rounds 9] [--cycles N] [--output f.json] [--check default|file] [--update-budgets default|file] [--profile-dir dir]')
    return
  }
  const groups = values.scenarios.split(',').filter(Boolean)
  if (values.vm && !groups.includes('vm-boot')) groups.push('vm-boot')
  if (values.vm && !groups.includes('vm-create')) groups.push('vm-create')
  const engines = values.engines.split(',').filter(Boolean)
  for (const e of engines) assert.ok(Object.hasOwn(ENGINES, e), `unknown engine ${e} (wasm|interp|jit)`)
  const loops = values.loops.split(',').filter(Boolean)
  for (const v of loops) assert.ok(Object.hasOwn(HOT_LOOPS, v), `unknown loop ${v} (${Object.keys(HOT_LOOPS).join('|')})`)
  const env = environment()
  const results = {}
  for (const group of groups) {
    if (['os', 'os-shell', 'os-shared'].includes(group)) {
      // Canonical Wasm unless --jets: the counters are then the same wherever the native jets are built
      const jets = values.jets ? {} : { CHRONOLOG_JETS: '0' }
      Object.assign(results, runChild(group, ['--rounds', values.rounds], { ...jets, ...(values['profile-dir'] ? { BENCH_PROFILE_DIR: resolve(values['profile-dir']) } : {}) }).result)
    } else if (group === 'vm-create') {
      // This process's image index only: the first machine always boots
      Object.assign(results, runChild('vm-create', [], { CHRONOLOG_VM_IMAGE_INDEX: '0' }).result)
    } else if (group === 'jet-workers') {
      Object.assign(results, runChild('jet-workers', [], {}).result)
    } else if (group === 'riscv-loop' || group === 'vm-boot') {
      // One process per loop variant and engine, so JIT statistics are per variant
      const runs = group === 'vm-boot' ? [{ args: [], jitRequired: true, kinds: ['vm-boot', 'vm-command'] }]
        : loops.map(v => ({ args: ['--cycles', values.cycles, '--loop', v], jitRequired: HOT_LOOPS[v].jit, kinds: [HOT_LOOPS[v].result('').slice(0, -1)] }))
      for (const run of runs) {
        for (const engine of engines) {
          const { result, stderr } = runChild(group, ['--engine', engine, ...run.args], ENGINES[engine])
          const stats = parseJitStats(stderr)
          for (const r of Object.values(result)) {
            if (engine !== 'wasm') r.jitStats = stats
            if (engine === 'jit') {
              // A JIT that retires no instructions is broken, not fast.
              assert.ok(stats.engines > 0, `${group}/jit: no JIT statistics were reported`)
              if (run.jitRequired && stats.insns === 0) r.jitBroken = true
            }
          }
          Object.assign(results, result)
        }
        // Engines must agree on the machine state they reach (the canonical engine is wasm)
        for (const kind of run.kinds) {
          const snaps = engines.map(e => results[`${kind}-${e}`]?.snapshotSha256 ?? results[`${kind}-${e}`]?.machine?.ramRoot).filter(Boolean)
          if (snaps.length > 1) assert.ok(snaps.every(s => s === snaps[0]), `${kind}: engines reached different machine states ${JSON.stringify(snaps)}`)
        }
      }
    } else {
      throw new Error(`unknown scenario group ${group}`)
    }
  }
  const report = { format: 'chronolog-os-bench/v1', environment: env, endEnvironment: environment(), results }
  const json = JSON.stringify(report, null, 2) + '\n'
  if (values.output) writeFileSync(values.output, json)
  process.stdout.write(json)
  if (values['update-budgets']) {
    const file = values['update-budgets'] === 'default' ? DEFAULT_BUDGETS : values['update-budgets']
    let previous = { scenarios: {} }
    try { previous = JSON.parse(readFileSync(file, 'utf8')) } catch {}
    const budgets = {
      $comment: 'Generated by node scripts/bench-os.mjs --update-budgets; see docs/PERFORMANCE.md. Counters are deterministic; wall times are loose ceilings measured under load.',
      $measured: { environment: env, date: new Date().toISOString().slice(0, 10) },
      scenarios: { ...previous.scenarios, ...makeBudgets(results) },
    }
    writeFileSync(file, JSON.stringify(budgets, null, 2) + '\n')
    console.error('bench-os: wrote budgets to ' + file)
  }
  if (values.check) {
    const budgets = JSON.parse(readFileSync(values.check === 'default' ? DEFAULT_BUDGETS : values.check, 'utf8'))
    const failures = checkBudgets(budgets, results)
    for (const r of Object.entries(results)) if (r[1].jitBroken) failures.push(`${r[0]}: the JIT retired 0 instructions`)
    if (failures.length) {
      console.error('bench-os: budget check FAILED\n  ' + failures.join('\n  '))
      process.exitCode = 1
    } else {
      console.error('bench-os: all budgets met')
    }
  }
}

async function jetWorkersGroup() {
  const { Worker } = await import('node:worker_threads')
  const workerUrl = new URL('../tests/fixtures/jet-worker.mjs', import.meta.url)
  const runInWorker = (task, options) => new Promise((resolveDone, rejectDone) => {
    const w = new Worker(workerUrl, { workerData: { task, options } })
    w.on('message', msg => {
      if ('error' in msg) rejectDone(new Error(msg.error))
      else if ('done' in msg) { resolveDone(msg.done); void w.terminate() }
    })
    w.on('error', rejectDone)
    w.on('exit', code => { if (code !== 0) rejectDone(new Error('worker exited ' + code)) })
  })
  const tWasi = performance.now()
  const wasiRuns = await Promise.all([runInWorker('runWasiHello', { jet: true }), runInWorker('runWasiHello', { jet: true })])
  const wasiWallMs = round2(performance.now() - tWasi)
  const tRiscv = performance.now()
  const riscvRuns = await Promise.all([runInWorker('runRiscv', { native: true }), runInWorker('runRiscv', { native: true })])
  const riscvWallMs = round2(performance.now() - tRiscv)
  return {
    'jet-workers-wasi': { wallMs: wasiWallMs, workers: wasiRuns.length, instances: wasiRuns.reduce((s, r) => s + r.instances, 0) },
    'jet-workers-riscv': { wallMs: riscvWallMs, workers: riscvRuns.length, jitted: riscvRuns.reduce((s, r) => s + r.jitted, 0) },
  }
}

async function childMain() {
  const { values } = parseArgs({ allowPositionals: true, options: {
    child: { type: 'string' }, rounds: { type: 'string', default: '9' }, engine: { type: 'string', default: 'wasm' },
    cycles: { type: 'string', default: String(HOT_LOOP_CYCLES) }, loop: { type: 'string', default: 'sv39' },
  } })
  let result
  if (['os', 'os-shell', 'os-shared'].includes(values.child ?? '')) result = await osGroup({ rounds: Number(values.rounds), shared: values.child === 'os-shared', shellOnly: values.child === 'os-shell' })
  else if (values.child === 'riscv-loop') result = await riscvLoopGroup({ engine: values.engine, cycles: Number(values.cycles), variant: values.loop })
  else if (values.child === 'vm-boot') result = await vmBootGroup({ engine: values.engine })
  else if (values.child === 'vm-create') result = await vmCreateGroup()
  else if (values.child === 'jet-workers') result = await jetWorkersGroup()
  else throw new Error('unknown child ' + values.child)
  process.stdout.write(JSON.stringify(result) + '\n')
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain && process.argv[2] === '--child') await childMain()
else if (isMain) await main()

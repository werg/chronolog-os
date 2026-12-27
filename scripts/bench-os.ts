// SPDX-License-Identifier: MIT
// What a Chronolog OS user waits for, measured: OS creation (cold and warm), the first shell
// answer, shell round trips, a package install, and a window (proc-tree process) open and keystroke.
//
//   node scripts/bench-os.ts [--scenarios os,os-shell,os-shared] [--rounds 9] [--output bench.json]
//        [--check default|file] [--update-budgets default|file] [--profile-dir dir]
//
// Each group runs in a fresh process (cold numbers stay cold). Deterministic counters (fuel, CAS
// bytes, signatures, host calls) are the regression signal; wall times are reported with the
// machine's load average and only fail --check past a generous ceiling. Every OS flow runs on a log
// whose notary key nobody holds, so nothing ever becomes final: a flow that waited for finality
// would time out, and any call to `finalized()` is counted and must stay 0.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { cpus, freemem, loadavg, totalmem } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { ownedTempDir } from './owned-temp-dir.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

const ROOT = resolve(import.meta.dirname, '..')
const DEFAULT_BUDGETS = resolve(import.meta.dirname, 'bench-os-budgets.json')
const OP_TIMEOUT_MS = 120_000

const median = (xs: readonly number[]): number | null => {
  const s = xs.toSorted((a, b) => a - b)
  return s.length ? ((s[(s.length - 1) >> 1] ?? 0) + (s[s.length >> 1] ?? 0)) / 2 : null
}
const round2 = (x: number) => Math.round(x * 100) / 100

/** `promise`, or a failure naming `what` once it has been pending `ms`: a wait for finality never ends here. */
async function bounded<T>(promise: Promise<T>, what: string, ms = OP_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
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
export function perfReport(counted: Record<string, number>) {
  return {
    ...Object.fromEntries(COUNTER_KEYS.map(k => [k, 0])),
    ...Object.fromEntries(Object.entries(counted).filter(([k]) => !k.endsWith('.ms'))),
  }
}

// ---------------------------------------------------------------------------------------------
// OS scenarios (one process: cold creation first, then the warm paths)
// ---------------------------------------------------------------------------------------------

export async function osGroup({ rounds = 9, shared = false, shellOnly = false }: { rounds?: number, shared?: boolean, shellOnly?: boolean }) {
  const tImport = performance.now()
  const [{ LogApplicationSession, LogService, createLog, createLogIdentity, notaryPolicy, perfCounters, resetPerfCounters },
    { contentInStore }, { MemoryBytesStore, ContentAddressedStore }, { bindOsTopic }, os, pkgs, procTree] = await Promise.all([
    import('@chronolog/peer-session'), import('@chronolog/peer-session/log-service'), import('@chronolog/records'), import('../packages/wasm-os/src/os-browser.ts'),
    import('../packages/wasm-os/src/os.ts'), import('../packages/wasm-os/src/packages.ts'),
    import('../packages/wasm-os/src/proc-tree.ts'),
  ])
  const importMs = performance.now() - tImport

  /** A byte store that counts what the session reads and writes. */
  type MemStore = InstanceType<typeof MemoryBytesStore>
  class CountingStore extends MemoryBytesStore {
    c: { gets: number, getBytes: number, puts: number, putBytes: number }
    constructor() { super(); this.c = { gets: 0, getBytes: 0, puts: 0, putBytes: 0 } }
    override async get(key: string) { const v = await super.get(key); this.c.gets++; this.c.getBytes += v?.byteLength ?? 0; return v }
    override async put(key: string, bytes: Uint8Array) { this.c.puts++; this.c.putBytes += bytes.byteLength; return super.put(key, bytes) }
    override async putMany(entries: Parameters<MemStore['putMany']>[0]) { for (const e of entries) { this.c.puts++; this.c.putBytes += e.value?.byteLength ?? 0 } return super.putMany(entries) }
    override async conditionalBatch(
      cond: Parameters<MemStore['conditionalBatch']>[0],
      changes: Parameters<MemStore['conditionalBatch']>[1],
      o?: Parameters<MemStore['conditionalBatch']>[2],
    ) {
      for (const ch of changes) if (ch.value) { this.c.puts++; this.c.putBytes += ch.value.byteLength }
      return super.conditionalBatch(cond, changes, o)
    }
    override async compareAndSwap(
      key: Parameters<MemStore['compareAndSwap']>[0],
      expected: Parameters<MemStore['compareAndSwap']>[1],
      next: Parameters<MemStore['compareAndSwap']>[2],
      o?: Parameters<MemStore['compareAndSwap']>[3],
    ) { this.c.puts++; this.c.putBytes += next?.byteLength ?? 0; return super.compareAndSwap(key, expected, next, o) }
    override async putAllIfEmpty(entries: Parameters<MemStore['putAllIfEmpty']>[0]) { for (const e of entries) { this.c.puts++; this.c.putBytes += e.value?.byteLength ?? 0 } return super.putAllIfEmpty(entries) }
    snapshot() { return { ...this.c } }
  }

  const finality = { waits: 0 }
  /** Count every finality wait an OS flow makes through the app or an operation handle. */
  function countFinality<T extends { submit: (submission: never) => Promise<unknown> }>(app: T): T {
    const submit = (app.submit as (...args: unknown[]) => Promise<unknown>).bind(app)
    ;(app as unknown as { submit: (...args: unknown[]) => Promise<unknown> }).submit = async (...args: unknown[]) => {
      const op = await submit(...args)
      if (op && typeof op === 'object' && 'finalized' in op && typeof op.finalized === 'function') {
        const f = op.finalized.bind(op)
        ;(op as { finalized: (...a: unknown[]) => unknown }).finalized = (...a: unknown[]) => { finality.waits++; return f(...a) }
      }
      return op
    }
    if ('finalized' in app && typeof app.finalized === 'function') {
      const f = (app.finalized as (...a: unknown[]) => unknown).bind(app)
      ;(app as { finalized?: (...a: unknown[]) => unknown }).finalized = (...a: unknown[]) => { finality.waits++; return f(...a) }
    }
    return app
  }

  let store = new CountingStore()
  const hostStore = new CountingStore()
  const identity = createLogIdentity()
  const neverAnchors = notaryPolicy(createLogIdentity().id)
  const results: Record<string, Record<string, unknown>> = {}
  let scenarioStart: { store: ReturnType<CountingStore['snapshot']>, host: ReturnType<CountingStore['snapshot']> } | null = null
  // --profile-dir: one CPU profile per scenario (open in Chrome DevTools or summarise by self time)
  const profileDir = process.env.BENCH_PROFILE_DIR || null
  let inspector: import('node:inspector/promises').Session | null = null, profiling: string | null = null
  if (profileDir) {
    const { Session } = await import('node:inspector/promises')
    inspector = new Session()
    inspector.connect()
    await inspector.post('Profiler.enable')
    await inspector.post('Profiler.setSamplingInterval', { interval: 200 })
  }
  async function begin(name: string) {
    resetPerfCounters()
    finality.waits = 0
    scenarioStart = { store: store.snapshot(), host: hostStore.snapshot() }
    if (inspector) { profiling = name; await inspector.post('Profiler.start') }
  }
  async function counters() {
    if (inspector && profiling) {
      const { profile } = await inspector.post('Profiler.stop')
      writeFileSync(resolve((profileDir as string), profiling + '.cpuprofile'), JSON.stringify(profile))
      profiling = null
    }
    const d = (a: Record<string, number>, b: Record<string, number>) => Object.fromEntries(Object.keys(a).map(k => [k, (a[k] ?? 0) - (b[k] ?? 0)]))
    const pick = perfReport(perfCounters())
    return {
      finalityWaits: finality.waits,
      store: d(store.snapshot(), scenarioStart!.store),
      hostStore: d(hostStore.snapshot(), scenarioStart!.host),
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
    const root = await os.osImageRoot(cas as unknown as Parameters<typeof os.osImageRoot>[0])
    image = root.ref
    // It serves the builds the image pins too, so that no device makes them
    const builds = await os.storeOsImageBuilds(cas as unknown as Parameters<typeof os.storeOsImageBuilds>[0])
    const held = await cas.reachable([image, ...builds].map(ref => ref.replace(/^cas:sha256-/u, '')))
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
    genesis, identity, host, store, syncIntervalMs: 0, derive: { policy: { mode: 'execute' }, attest: 'all' },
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
  const shellCases: Record<string, { cmd: string; stdout: string } | { cmd: string; check: (out: string) => void }> = {
    'shell-echo': { cmd: 'echo hello', stdout: 'hello\n' },
    'shell-ls': { cmd: 'ls /mnt', check: (out: string) => assert.match(out, /\bd\b/u) },
    'shell-pipeline': { cmd: 'printf "b\\na\\nc\\n" | sort | head -n 2 | wc -l', stdout: '2\n' },
  }
  // A directory for ls (a committed write)
  const mk = await bounded(os.runOnOs(app, { name: 'dev', cmd: 'mkdir -p d && echo x > d/f' }), 'mkdir')
  assert.equal(mk.result?.exitCode, 0, mk.result?.stderr ?? mk.code)
  for (const [name, spec] of Object.entries(shellCases)) {
    const millis: number[] = []
    let usage = null
    let c: Awaited<ReturnType<typeof counters>> | null = null
    for (let r = 0; r < rounds + 1; r++) {
      if (r === 1) await begin(name)
      const t = performance.now()
      const op = await bounded(os.runOnOs(app, { name: 'dev', cmd: spec.cmd }), name)
      const ms = performance.now() - t
      assert.equal(op.result?.exitCode, 0, op.result?.stderr ?? op.code)
      if ('stdout' in spec) assert.equal(op.result.stdout, spec.stdout)
      else spec.check(op.result.stdout)
      assert.equal(op.ephemeral, true, name + ' should answer without a log write')
      usage ??= op.result.usage
      assert.deepEqual(op.result.usage, usage, 'inconsistent metering for ' + name)
      if (r > 0) millis.push(ms)
    }
    c = await counters()
    results[name] = { wallMs: round2(median(millis) ?? 0), samples: millis.length, usage, counters: perRound(c, rounds) }
  }

  // --- a committed shell write (sign, fold, sync), the drive changes
  {
    const millis: number[] = []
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
    results['shell-write'] = { wallMs: round2(median(millis) ?? 0), samples: millis.length, usage, counters: perRound(await counters(), rounds) }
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
    const spawn = (pid: string) => procTree.spawnProc(app, {
      pid, descriptorRef: desc, argv: ['pi', '/mnt/shared'], tty: { cols: 80, rows: 24, raw: true },
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 30_000_000, quantumFuel: 20_000_000 },
      permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
    })
    const first = await bounded(spawn('win-0'), 'spawnProc')
    assert.ok(first)
    assert.match(first.stdout, /80x24/u)
    const opens: number[] = []
    await begin('window-open')
    for (let r = 1; r <= rounds; r++) {
      const t = performance.now()
      const p = await bounded(spawn('win-' + r), 'spawnProc')
      opens.push(performance.now() - t)
      assert.ok(p)
      assert.equal(p.status, 'waiting')
      assert.match(p.stdout, /80x24/u)
    }
    results['window-open'] = { wallMs: round2(median(opens) ?? 0), samples: opens.length, counters: perRound(await counters(), rounds) }
    const keys: number[] = []
    await begin('window-keystroke')
    for (let r = 0; r < rounds; r++) {
      const t = performance.now()
      const k = await bounded(procTree.deliverToProc(app, { pid: 'win-0', kind: 'stdin', data: '/model alpha\r', step: true }), 'deliverToProc')
      keys.push(performance.now() - t)
      assert.ok(k)
      assert.equal(k.status, 'waiting')
      assert.match(k.stdoutDelta.replace(/\x1b\[[?\d;]*[A-Za-z]/gu, ''), /Switched model to alpha/u)
    }
    const procs = await app.query('procs', null)
    results['window-keystroke'] = {
      wallMs: round2(median(keys) ?? 0), samples: keys.length, openWindows: rounds + 1,
      procsStateBytes: JSON.stringify(procs).length, counters: perRound(await counters(), rounds),
    }
  }

  await app.close()
  return results
}

/** Divide counters measured over `n` rounds by `n` (they are per-round deterministic). */
function perRound(c: Record<string, unknown>, n: number) {
  const div = (o: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? round2(v / n) : div(v as Record<string, unknown>)]))
  return { ...div(c), finalityWaits: c.finalityWaits }
}

// ---------------------------------------------------------------------------------------------
// Parent: fresh processes, environment, budgets
// ---------------------------------------------------------------------------------------------

/** One image pack cache per run, empty at its start: a pack left by earlier work would make the cold OS a warm one. */
let imageCache = ''
function runChild(group: string, args: string[], env: Record<string, string> = {}) {
  imageCache ||= ownedTempDir('bench-os-images-')
  const scriptPath = process.argv[1]
  if (!scriptPath) throw new Error('BENCH_SCRIPT_PATH_MISSING')
  const r = spawnSync(process.execPath, [scriptPath, '--child', group, ...args], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20,
    env: { ...process.env, CHRONOLOG_IMAGE_CACHE: imageCache, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (r.status !== 0) {
    process.stderr.write(r.stderr ?? '')
    throw new Error(`BENCH_CHILD_FAILED:${group} ${args.join(' ')} (status ${r.status}, signal ${r.signal})`)
  }
  return { result: JSON.parse((r.stdout.trim().split('\n').at(-1) as string)), stderr: r.stderr }
}

function environment() {
  let commit: string | null = null
  try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim() } catch {}
  const [l1 = 0, l5 = 0, l15 = 0] = loadavg()
  return {
    node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, cpus: cpus().length,
    loadavg: [round2(l1), round2(l5), round2(l15)], freeMemGiB: round2(freemem() / 2 ** 30), totalMemGiB: round2(totalmem() / 2 ** 30),
    commit, affinity: process.env.BENCH_AFFINITY ?? null,
    // Wall times taken with a 1-minute load average above half the CPU count are labelled heavy.
    heavyLoad: l1 > cpus().length / 2,
  }
}

/** Walk `budget` against `actual`: `{ max }`, `{ min }`, `{ equal }` leaves; returns failure strings. */
export function checkBudgets(budgets: { scenarios: Record<string, unknown> }, results: Record<string, unknown>) {
  const failures: string[] = []
  const walk = (b: unknown, a: unknown, path: string) => {
    if (b && typeof b === 'object' && ('max' in b || 'min' in b || 'equal' in b)) {
      const rule = b as { max?: number; min?: number; equal?: unknown }
      if (a === undefined || a === null) { failures.push(`${path}: missing (budget ${JSON.stringify(b)})`); return }
      if ('max' in rule && rule.max !== undefined && !((a as number) <= rule.max)) failures.push(`${path}: ${a} > max ${rule.max}`)
      if ('min' in rule && rule.min !== undefined && !((a as number) >= rule.min)) failures.push(`${path}: ${a} < min ${rule.min}`)
      if ('equal' in rule && JSON.stringify(a) !== JSON.stringify(rule.equal)) failures.push(`${path}: ${JSON.stringify(a)} != ${JSON.stringify(rule.equal)}`)
      return
    }
    if (!b || typeof b !== 'object') return
    const actualObj = (a && typeof a === 'object') ? (a as Record<string, unknown>) : undefined
    for (const [k, v] of Object.entries(b)) {
      if (k.startsWith('$')) continue
      walk(v, actualObj?.[k], path ? `${path}.${k}` : k)
    }
  }
  for (const [name, b] of Object.entries(budgets.scenarios)) if (results[name] !== undefined) walk(b, results[name], name)
  // A result that ran without a budget is not evidence that it met one
  for (const name of Object.keys(results)) if (!Object.hasOwn(budgets.scenarios, name)) failures.push(`${name}: no budget`)
  return failures
}

const headroom = (v: number, f = 1.5) => Math.ceil(v * f)

interface BenchScenarioResult {
  wallMs?: number
  sinceDeviceStartMs?: number
  usage?: { wasmOps?: number }
  counters?: {
    finalityWaits?: number
    perf?: Record<string, number>
    store?: { putBytes?: number }
    hostStore?: { putBytes?: number }
  }
  procsStateBytes?: number
}

/** Budgets from a run: counters +50 %, so that a step up shows and ordinary growth doesn't; wall times a loose 3x ceiling. */
export function makeBudgets(results: Record<string, BenchScenarioResult>) {
  const scenarios: Record<string, Record<string, unknown>> = {}
  for (const [name, r] of Object.entries(results)) {
    const b: Record<string, unknown> = {}
    if (typeof r.wallMs === 'number') b.wallMs = { max: Math.max(200, headroom(r.wallMs, 3)) }
    if (typeof r.sinceDeviceStartMs === 'number') b.sinceDeviceStartMs = { max: headroom(r.sinceDeviceStartMs, 3) }
    if (typeof r.usage?.wasmOps === 'number') b.usage = { wasmOps: { max: headroom(r.usage.wasmOps) } }
    if (r.counters?.finalityWaits !== undefined) {
      const perf: Record<string, { max: number }> = {}
      const counters: Record<string, unknown> = { finalityWaits: { equal: 0 }, perf }
      // A counter that stayed 0 gets no budget: a warm image pack must not forbid a cold one's work
      for (const k of COUNTER_KEYS) {
        const val = r.counters.perf?.[k]
        if (val !== undefined && val > 0) perf[k] = { max: headroom(val) }
      }
      for (const s of ['store', 'hostStore'] as const) {
        const putBytes = r.counters[s]?.putBytes
        if (typeof putBytes === 'number') counters[s] = { putBytes: { max: headroom(putBytes) } }
      }
      b.counters = counters
    }
    if (typeof r.procsStateBytes === 'number') b.procsStateBytes = { max: headroom(r.procsStateBytes) }
    scenarios[name] = b
  }
  return scenarios
}

async function main() {
  const { values } = parseArgs({ options: {
    scenarios: { type: 'string', default: 'os,os-shell,os-shared' },
    rounds: { type: 'string', default: '9' },
    output: { type: 'string' },
    check: { type: 'string' },
    'profile-dir': { type: 'string' },
    'update-budgets': { type: 'string' },
    help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('node scripts/bench-os.ts [--scenarios os,os-shell,os-shared] [--rounds 9] [--output f.json] [--check default|file] [--update-budgets default|file] [--profile-dir dir]')
    return
  }
  const groups = values.scenarios.split(',').filter(Boolean)
  const env = environment()
  const results = {}
  for (const group of groups) {
    if (['os', 'os-shell', 'os-shared'].includes(group)) {
      Object.assign(results, runChild(group, ['--rounds', values.rounds], { ...(values['profile-dir'] ? { BENCH_PROFILE_DIR: resolve(values['profile-dir']) } : {}) }).result)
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
      $comment: 'Generated by node scripts/bench-os.ts --update-budgets; see docs/PERFORMANCE.md. Counters are deterministic; wall times are loose ceilings measured under load.',
      $measured: { environment: env, date: new Date().toISOString().slice(0, 10) },
      scenarios: { ...previous.scenarios, ...makeBudgets(results) },
    }
    writeFileSync(file, JSON.stringify(budgets, null, 2) + '\n')
    console.error('bench-os: wrote budgets to ' + file)
  }
  if (values.check) {
    const budgets = JSON.parse(readFileSync(values.check === 'default' ? DEFAULT_BUDGETS : values.check, 'utf8'))
    const failures = checkBudgets(budgets, results)
    if (failures.length) {
      console.error('bench-os: budget check FAILED\n  ' + failures.join('\n  '))
      process.exitCode = 1
    } else {
      console.error('bench-os: all budgets met')
    }
  }
}

async function childMain() {
  const { values } = parseArgs({ allowPositionals: true, options: {
    child: { type: 'string' }, rounds: { type: 'string', default: '9' },
  } })
  let result
  if (['os', 'os-shell', 'os-shared'].includes(values.child ?? '')) result = await osGroup({ rounds: Number(values.rounds), shared: values.child === 'os-shared', shellOnly: values.child === 'os-shell' })
  else throw new Error('unknown child ' + values.child)
  process.stdout.write(JSON.stringify(result) + '\n')
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain && process.argv[2] === '--child') await childMain()
else if (isMain) await main()

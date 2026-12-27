// suite.mts <results.json> [-j N] [-w seconds] [-f fuel] [-m MiB] [-k regex] <directory or directory/file.js>…
// Node's own tests on Chronolog's kernel. SUITE_NODE: the built program; SUITE_DATA: its data folder; SUITE_TESTS: edgejs/test.
// Its imports are chronolog's packages: copy it into a chronolog checkout and run it there, with Node 24:
//   cp suite.mts $CHRONOLOG/tools/.suite.mts && cd $CHRONOLOG && SUITE_NODE=$NODE_BUILD/build/edge SUITE_DATA=$NODE_BUILD/data \
//     SUITE_TESTS=$NODE_BUILD/edgejs/test SUITE_SHELL=<chronolog-shell.wasm> node --import tsx tools/.suite.mts results.json -j 6 \
//     parallel sequential es-module module-hooks async-hooks
// SUITE_SHELL provides sh and the commands tests start (without it those tests fail). --resume goes on from a results file.
// Each result: status, the first error line, the end of stderr, ms. A worker takes up to -m MiB: give the run a memory limit
// that kills one process and not all (systemd: -p MemoryMax=8G -p OOMPolicy=continue).
// The program is compiled once in each of N worker processes and then runs test after test; the first process only hands
// out names and ends a worker that is over the wall limit.
import { fork, type ChildProcess } from 'node:child_process'
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { basename, join } from 'node:path'

const SUITE_NODE = process.env.SUITE_NODE!, SUITE_DATA = process.env.SUITE_DATA!, SUITE_TESTS = process.env.SUITE_TESTS!
/** Directories of the test tree that are in the package: what tests of the run directories read. */
const MOUNTED = ['common', 'fixtures', 'parallel', 'sequential', 'es-module', 'module-hooks', 'async-hooks', 'node-api', 'js-native-api', 'sqlite', 'wasi']

/** What cannot apply here, by name or flag: it is not run and is counted as left out. */
const LEFT_OUT: [RegExp, string][] = [
  [/(^|\/)test-(inspector|debugger)(-|\.)|--inspect|--expose-inspector/, 'inspector protocol'],
  [/(^|\/)test-quic-|--experimental-quic/, 'quic'],
  [/(^|\/)test-benchmark-/, "needs Node's benchmark/ directory"],
  [/(^|\/)test-(snapshot|single-executable)|--snapshot|--build-snapshot/, 'V8 snapshot'],
  [/--allow-natives-syntax/, "V8's %-functions"],
  [/(^|\/)test-(cluster-)?.*-(windows|win32|darwin|macos)(-|\.)/, 'Windows or macOS'],
]

export interface Result { status: 'pass' | 'fail' | 'skip' | 'out' | 'timeout'; why?: string; error?: string; stderr?: string; code?: number; ms?: number; fuel?: number }
interface Job { name: string; flags: string[]; env: Record<string, string> }

function header(source: string): { flags: string[]; env: Record<string, string> } {
  const flags: string[] = [], env: Record<string, string> = {}
  for (const m of source.matchAll(/^\/\/ Flags: (.*)$/gm)) flags.push(...m[1]!.trim().split(/\s+/))
  for (const m of source.matchAll(/^\/\/ Env: (.*)$/gm)) for (const kv of m[1]!.trim().split(/\s+/)) { const i = kv.indexOf('='); if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1) }
  return { flags, env }
}

function firstError(stderr: string, stdout: string): string {
  const lines = (stderr.trim() ? stderr : stdout).split('\n').map(l => l.trim()).filter(Boolean)
  const found = lines.find(l => /^✖ (?!failing tests)/.test(l) && !/passed/.test(l)) ?? lines.find(l => /^(Uncaught )?([A-Za-z]*Error\b|AssertionError)|^Error:|^\w*Error \[|Assertion failed|^panic|abort|unreachable/.test(l))
    ?? lines.find(l => !l.startsWith('✔') && /error|fail|cannot|not a function|not defined/i.test(l)) ?? lines[0] ?? ''
  return found.slice(0, 300)
}

async function worker(fuel: number, mem: number): Promise<void> {
  const { executeWasiProcV3 } = await import('@chronolog/materializer')
  const { casRef, ContentAddressedStore, MemoryBytesStore, putBlobDag, putPackageDag, putTreeDag, readBlobDag } = await import('@chronolog/records')
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxChunkBytes: 64 << 20 })
  const read = (dir: string, files: Record<string, Uint8Array>, at: string): void => {
    for (const n of readdirSync(join(dir, at))) { const p = at ? `${at}/${n}` : n; let s; try { s = statSync(join(dir, p)) } catch { continue } if (s.isDirectory()) read(dir, files, p); else files[p] = new Uint8Array(readFileSync(join(dir, p))) }
  }
  const bytes = new Uint8Array(readFileSync(SUITE_NODE)), program = casRef((await putBlobDag(cas, bytes, 'public')).hash)
  const pack = async (name: string, files: Record<string, Uint8Array>): Promise<string> => {
    const { ref: libRoot } = await putTreeDag(cas, files, 'public')
    return (await putPackageDag(cas, { runtime: 'wasi-proc-v3', files: { [`bin/${name}.wasm`]: bytes }, tool: { bin: { [name]: `bin/${name}.wasm` }, libRoot, limits: { maxMemoryBytes: mem * 1048576 } } } as never, 'public')).ref
  }
  const data: Record<string, Uint8Array> = {}; read(SUITE_DATA, data, '')
  const tests: Record<string, Uint8Array> = {}
  // Laid out as Node's repository is (test/…), which is also where a test is run from
  for (const dir of MOUNTED) if (existsSync(join(SUITE_TESTS, dir))) read(join(SUITE_TESTS, '..'), tests, `${basename(SUITE_TESTS)}/${dir}`)
  const packages: Record<string, string> = { node: await pack('node', data), nodetest: await pack('nodetest', tests) }
  // The OS has a shell and its commands: tests start them. By the file bin/sh.wasm it knows its own packages
  const shell = process.env.SUITE_SHELL ? new Uint8Array(readFileSync(process.env.SUITE_SHELL)) : null
  if (shell) for (const name of ['sh', 'bash', 'cat', 'echo', 'ls', 'pwd', 'sleep', 'printf', 'grep', 'head', 'true', 'false', 'env', 'wc', 'sort', 'mkdir', 'rm', 'cp', 'mv', 'ln', 'chmod', 'touch', 'tail', 'tr', 'sed', 'kill', 'test', 'seq', 'od', 'cut', 'uname', 'tee', 'yes', 'cmp', 'find', 'xargs', 'awk', 'dirname', 'basename']) packages[name] = (await putPackageDag(cas, { runtime: 'wasi-proc-v3', files: { 'bin/sh.wasm': shell }, tool: { bin: { [name]: 'bin/sh.wasm' }, limits: { maxMemoryBytes: mem * 1048576 } } } as never, 'public')).ref
  process.on('message', async (job: Job) => {
    const t0 = performance.now()
    let result: Result
    try {
      const env = { UID: '0', HOME: '/tmp', PATH: '/usr/bin', EDGE_EXEC_PATH: '/pkg/node', EDGEJS_LIB_DIR: '/pkg/node/lib/node-lib', EDGE_ICU_DATA: '/pkg/node/lib/icu', NODE_TEST_DIR: '/tmp', ...job.env }
      const { output } = await executeWasiProcV3({ cas: cas as never, partition: 'public', context: {}, inputs: { args: ['node', ...job.flags, `/pkg/nodetest/lib/test/${job.name}`], cwd: '/pkg/nodetest/lib', env, timeMs: Date.now() },
        descriptor: { format: 'chronolog-wasi-process-descriptor/v4', profile: 'wasi-proc-v3', program, packages, maxMemoryBytes: mem * 1048576, maxFuel: fuel, processes: 'posix-processes-v1' } as never })
      const o = output as Record<string, unknown>
      const text = async (inline: unknown, ref: unknown) => ref ? Buffer.from(await readBlobDag(cas, String(ref).replace('cas:sha256-', '') as never, 'public' as never) as Uint8Array).toString() : String(inline ?? '')
      const stdout = await text(o.stdout, o.stdoutRef), stderr = await text(o.stderr, o.stderrRef)
      const skipped = stdout.match(/^1\.\.0 # Skipped: (.*)$/m)
      if (o.exitCode === 0 && skipped) result = { status: 'skip', why: skipped[1]!.slice(0, 200) }
      else if (o.exitCode === 0) result = { status: 'pass' }
      else {
        // node:test reports on stdout: its failures are what is wanted then
        const at = stdout.indexOf('failing tests:'), said = at >= 0 ? stdout.slice(at) + stderr : stderr || stdout
        result = { status: 'fail', code: o.exitCode as number, error: o.exitCode === undefined ? `rejected: ${JSON.stringify(o).slice(0, 400)}` : firstError(stderr, stdout) || `exit ${o.exitCode}`, stderr: said.length > 6000 ? said.slice(0, 4000) + '\n…\n' + said.slice(-2000) : said }
      }
      if (typeof o.fuelUsed === 'number') result.fuel = o.fuelUsed
    } catch (e) { result = { status: 'fail', error: `host: ${String((e as Error)?.message ?? e).slice(0, 300)}`, stderr: String((e as Error)?.stack ?? e).slice(0, 3000) } }
    result.ms = Math.round(performance.now() - t0)
    process.send!({ name: job.name, result })
  })
  process.send!({ ready: true })
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2), out = argv.shift()!, targets: string[] = []
  let jobs = 4, wall = 60, fuel = 100_000_000_000, mem = 2048, only: RegExp | null = null, resume = false
  while (argv.length) {
    const a = argv.shift()!
    if (a === '-j') jobs = +argv.shift()!; else if (a === '-w') wall = +argv.shift()!; else if (a === '-f') fuel = +argv.shift()!; else if (a === '-m') mem = +argv.shift()!
    else if (a === '--resume') resume = true; else if (a === '-k') only = new RegExp(argv.shift()!); else if (a.startsWith('@')) targets.push(...readFileSync(a.slice(1), 'utf8').split('\n').filter(Boolean)); else targets.push(a)
  }
  const results: Record<string, Result> = {}, queue: Job[] = []
  // --resume: what the results file holds is not run again
  if (resume && existsSync(out)) Object.assign(results, JSON.parse(readFileSync(out, 'utf8')))
  for (const t of targets) {
    const names = statSync(join(SUITE_TESTS, t)).isDirectory()
      ? (readdirSync(join(SUITE_TESTS, t), { recursive: true }) as string[]).filter(n => /(^|\/)test[^/]*\.(js|mjs|cjs)$/.test(n)).map(n => `${t}/${n}`).sort()
      : [t]
    for (const name of names) {
      if (results[name] || (only && !only.test(name))) continue
      const { flags, env } = header(readFileSync(join(SUITE_TESTS, name), 'utf8'))
      const left = LEFT_OUT.find(([re]) => re.test(name) || flags.some(f => re.test(f)))
      if (left) results[name] = { status: 'out', why: left[1] }
      else if (/^(node-api|js-native-api)\//.test(name)) results[name] = { status: 'out', why: 'needs a compiled addon' }
      else queue.push({ name, flags, env })
    }
  }
  const total = queue.length
  let done = 0, saved = Date.now()
  const save = () => writeFileSync(out, JSON.stringify(Object.fromEntries(Object.entries(results).sort()), null, 1))
  await new Promise<void>(finish => {
    let live = 0
    const start = () => {
      live++
      const child: ChildProcess = fork(process.argv[1]!, ['--worker', String(fuel), String(mem)], { execArgv: process.execArgv, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
      let current: Job | undefined, timer: NodeJS.Timeout | undefined, gone = false, ran = 0
      const end = (why?: Result) => {
        if (gone) return
        gone = true; clearTimeout(timer); child.kill('SIGKILL'); live--
        if (current && why) { results[current.name] = why; done++ }
        if (queue.length) start(); else if (!live) finish()
      }
      const next = () => {
        current = queue.shift()
        if (!current) return end()
        // A worker is replaced now and then: what it keeps of past runs must not add up
        timer = setTimeout(() => end({ status: 'timeout', error: `over ${wall} s`, ms: wall * 1000 }), wall * 1000)
        child.send(current)
      }
      child.on('message', (m: { ready?: true; name?: string; result?: Result }) => {
        if (m.result) {
          clearTimeout(timer); results[m.name!] = m.result; done++; current = undefined; ran++
          if (done % 100 === 0) console.log(`${done}/${total} ${new Date().toISOString().slice(11, 19)}`, count(results))
          if (Date.now() - saved > 20_000) { save(); saved = Date.now() }
          if (ran >= 200 && queue.length) return end()
        }
        next()
      })
      child.on('exit', (code, signal) => end({ status: 'fail', error: `host: worker ended (${signal ?? code})` }))
    }
    if (!total) return finish()
    for (let i = 0; i < Math.min(jobs, total); i++) start()
  })
  save()
  console.log(out, count(results))
}
const count = (results: Record<string, Result>) => JSON.stringify(Object.values(results).reduce((n, r) => (n[r.status] = (n[r.status] ?? 0) + 1, n), {} as Record<string, number>))
const at = process.argv.indexOf('--worker')
if (at > 0) await worker(+process.argv[at + 1]!, +process.argv[at + 2]!); else await main()

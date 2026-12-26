#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// CPython's own test suite on the image's CPython, to find system functions the OS lacks or gets
// wrong. A tool for a person, not a check of this repository: nothing keeps a list of what passes.
//
//   node scripts/cpython-tests.ts [options] module[:-Name,-Name...] ...
//
// A module is `os` or `test_os`; `os:-FDTests` leaves out every test whose id contains a name.
// Each runs under unittest in its own sandboxed process (wasi-proc-v3, posix-processes-v1) with the
// test resources regrtest leaves off by default (cpu, network, ...) left off. A run the runtime
// refuses (out of fuel, deadlock, a trap) returns no output, so the module is then run one class at
// a time, and a refused class one test at a time, to name the tests that do it.
//
// --as-wasi       leave CPython's own "not on WASI" skips in place
// --compile       compile every function that can be (chronolog_hot) at its first call, the standard library's too
// --python DIR    another build of the interpreter, in place of the image's: bin/python3.wasm and lib/
// --lib-test DIR  the Lib/ directory holding test/ (else the source is downloaded and checked)
// --json FILE     every result, with tracebacks
// --fuel N        fuel of one run
// --per-class     run each unittest TestCase class in its own fresh process
// --seconds N     how long bisecting a refused module (or --per-class) may go on
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { ContentAddressedStore, MemoryBytesStore, casRef, decodePackageNode, decodeTreeNode, encodePackageNode, encodeTreeNode, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { readBlobDag } from '@chronolog/records'
import { PYTHON_DRIVERS } from '../packages/wasm-os/src/cpython.ts'
import { PYTHON_IMAGE_FORMAT, pythonImagePackages } from '../packages/wasm-os/src/preinstalled.ts'
import { PYTHON_EXECUTABLE, PYTHON_FUEL, pythonEnv } from '../packages/wasm-os/src/jobs.ts'
import { PREINSTALLED_DIR, preinstalledPackages, requireImageFiles } from '../packages/wasm-os/src/os.ts'

/** SHA-256 of python.org's Python-<version>.tar.xz, as nixpkgs pins it for python313. */
const SOURCES = { '3.13.18': 'abb0102e6d4ae027509bcb82327d9dd85515b44a3ba8ad538cfc5e9847029f68' }
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

const { values: options, positionals } = parseArgs({ allowPositionals: true, options: {
  'lib-test': { type: 'string' }, 'as-wasi': { type: 'boolean' }, compile: { type: 'boolean' }, 'per-class': { type: 'boolean' }, python: { type: 'string' }, materializer: { type: 'string' }, json: { type: 'string' }, fuel: { type: 'string' }, seconds: { type: 'string' },
} })
if (positionals.length === 0) throw new Error('usage: node scripts/cpython-tests.ts [--lib-test DIR] [--python DIR] [--materializer FILE] [--json FILE] [--fuel N] [--per-class] module...')
const { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } = options.materializer
  ? await import(pathToFileURL(resolve(options.materializer)).href)
  : await import('@chronolog/materializer')

/** The directory holding test/, from the source of the image's own version. */
async function libTest(version: string) {
  if (options['lib-test']) return resolve(options['lib-test'])
  const lib = join(ROOT, '.cpython-tests', version)
  if (existsSync(join(lib, 'test'))) return lib
  const digest = (SOURCES as Record<string, string>)[version]
  if (!digest) throw new Error(`no source digest for CPython ${version}: add it to SOURCES, from nixpkgs`)
  const response = await fetch(`https://www.python.org/ftp/python/${version}/Python-${version}.tar.xz`)
  if (!response.ok) throw new Error(`download: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('the downloaded source does not have the pinned SHA-256')
  const staging = `${lib}.${process.pid}`
  mkdirSync(join(staging, 'out'), { recursive: true })
  writeFileSync(join(staging, 'source.tar.xz'), bytes)
  execFileSync('tar', ['-xJf', join(staging, 'source.tar.xz'), '-C', join(staging, 'out'), '--strip-components=3', `Python-${version}/Lib/test`])
  mkdirSync(lib, { recursive: true })
  try { renameSync(join(staging, 'out'), join(lib, 'test')) } catch (error) { if (!existsSync(join(lib, 'test'))) throw error }
  rmSync(staging, { recursive: true, force: true })
  return lib
}

/** The regular files below `dir`, by path below it; links are left out. */
function files(dir: string, prefix = '', into: Record<string, Uint8Array> = {}) {
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) { if (entry.name !== '__pycache__') files(dir, path, into) }
    else if (entry.isFile() && statSync(join(dir, path)).size < 16 * 1024 * 1024) into[path] = new Uint8Array(readFileSync(join(dir, path)))
  }
  return into
}

// Runs in the sandbox. It writes one record a line to a descriptor of its own, past what tests do
// with sys.stdout.
const RUNNER = `
import os, sys, json, unittest
OUT = os.dup(1)
def emit(*record):
    data = ('\\x1e' + json.dumps(record) + '\\n').encode('utf-8', 'backslashreplace')
    while data:
        data = data[os.write(OUT, data):]
module, mode, *names = sys.argv[1:]
os.makedirs('/tmp/work', exist_ok=True)
os.makedirs(os.environ['HOME'], exist_ok=True)
os.chdir('/tmp/work')
from test import support
support.use_resources = []
support.verbose = 0
# CPython's tests skip much on WASI without trying it: no subprocesses, no /dev/null. This system
# has its own process layer, threads, and local sockets, so unless --as-wasi, those guards are answered as on Unix.
if os.environ.get('CPYTEST_AS_WASI') != '1':
    support.is_wasi = support.is_emscripten = False
    support.has_subprocess_support = True
    support.has_socket_support = True
    try:
        from test.support import threading_helper
        threading_helper.can_start_thread = True
    except Exception:
        pass

if os.environ.get('CPYTEST_COMPILE') == '1':
    import chronolog_hot
    chronolog_hot._LIBRARY = ('<frozen ', '/pkg/python3/lib/python3.13/chronolog_', '/pkg/python3/lib/python3.13/dis.py')
    chronolog_hot.enable(1)

class Result(unittest.TextTestResult):
    def record(self, test, status, detail=''):
        emit(status, test.id(), str(detail)[-3000:])
    def startTest(self, test):
        super().startTest(test)
        self.bad = False
    def addSuccess(self, test):
        super().addSuccess(test)
        self.record(test, 'pass')
    def addError(self, test, err):
        super().addError(test, err)
        self.record(test, 'error', self.errors[-1][1])
    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.record(test, 'fail', self.failures[-1][1])
    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        self.record(test, 'skip', reason)
    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self.record(test, 'pass')
    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test)
        self.record(test, 'fail', 'unexpected success')
    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is not None and not self.bad:
            self.bad = True
            failed = issubclass(err[0], test.failureException)
            self.record(test, 'fail' if failed else 'error', (self.failures if failed else self.errors)[-1][1])

def flatten(suite):
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from flatten(test)
        else:
            yield test

try:
    loaded = unittest.defaultTestLoader.loadTestsFromName('test.' + module)
except unittest.SkipTest as e:
    emit('skip', module, str(e))
    emit('done')
    raise SystemExit(0)
tests = list(flatten(loaded))
excluded = [n[1:] for n in names if n.startswith('-')]
wanted = [n for n in names if not n.startswith('-')]
tests = [t for t in tests if not any(n in t.id() for n in excluded)
         and (not wanted or any(t.id() == n or t.id().startswith(n + '.') for n in wanted))]
if mode == 'list':
    for t in tests:
        emit('listed', t.id())
else:
    runner = unittest.TextTestRunner(stream=sys.stderr, resultclass=Result, verbosity=0, buffer=False)
    runner.run(unittest.TestSuite(tests))
    jit = sys.modules.get('chronolog_jit')
    if jit is not None:
        emit('compiled', ' '.join(jit.stats()['functions']), jit.stats()['runs'])
emit('done')
`

requireImageFiles()
const version = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8')).python.version
const lib = await libTest(version)
const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 512 * 1024 * 1024 }) as unknown as Parameters<typeof preinstalledPackages>[0] & Parameters<typeof putTreeDag>[0] & Parameters<typeof putPackageDag>[0] & Parameters<typeof readBlobDag>[0] & {
  get(hash: string, partition: string): Promise<{ bytes?: Uint8Array }>
  put(bytes: Uint8Array, links: readonly string[], partition: string): Promise<string>
}
const packages = await preinstalledPackages(cas)
// As an OS does: `sh` is the installed bash
if (packages.bash !== undefined) packages.sh ??= packages.bash
if (options.python) {
  const dir = resolve(options.python)
  const slot = { ...files(dir, 'bin'), ...files(dir, 'lib') }
  for (const [path, bytes] of Object.entries(PYTHON_DRIVERS)) slot['lib/' + path] = bytes
  const { source } = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8')).python
  const index = { format: PYTHON_IMAGE_FORMAT, libraries: [],
    python: { dir: 'python3', version, source, files: Object.fromEntries(Object.keys(slot).map(path => [path, ''])) } }
  const builtPython = (await pythonImagePackages(cas, { index, readFile: async path => {
    const bytes = slot[path.slice('python3/'.length)]
    if (!bytes) throw new Error(`Missing python slot file: ${path}`)
    return bytes
  } })).python3
  if (builtPython) packages.python3 = builtPython
}
const testTreeRef = (await putTreeDag(cas, files(lib), 'public')).ref
packages.cpytest = (await putPackageDag(cas, {
  name: 'cpytest', version, runtime: 'wasi-proc-v3',
  files: { 'manifest.json': JSON.stringify({ format: 'chronolog-lib-tree/v1', name: 'cpytest', version }) },
  tool: { libRoot: testTreeRef, description: `CPython ${version}'s test package` },
}, 'public')).ref
// Also mount test/ directly at /pkg/python3/lib/pythonX.Y/test so child processes started with
// -E -S (ignoring PYTHONPATH and site.py, e.g. TestFlags.test_flags) find the test package.
{
  const testTree = decodeTreeNode(((await cas.get(testTreeRef.slice(11), 'public'))!.bytes as Uint8Array))
  const python3Ref = packages.python3
  if (!python3Ref) throw new Error('Missing python3 package')
  const pyPkg = decodePackageNode(((await cas.get(python3Ref.slice(11), 'public'))!.bytes as Uint8Array))
  const pyLib = decodeTreeNode(((await cas.get((pyPkg.tool?.libRoot as string).slice(11), 'public'))!.bytes as Uint8Array))
  const pyDir = `python${version.split('.').slice(0, 2).join('.')}`
  const mergedEntries = { ...pyLib.entries }
  for (const [path, ref] of Object.entries(testTree.entries)) mergedEntries[`${pyDir}/${path}`] = ref
  const mergedLib = encodeTreeNode({ format: 'chronolog-tree/v1', entries: mergedEntries })
  const mergedLibRef = casRef(await cas.put(mergedLib.bytes, mergedLib.links, 'public'))
  const mergedPkg = encodePackageNode({ ...pyPkg, tool: { ...pyPkg.tool, libRoot: mergedLibRef } })
  const mergedPkgRef = casRef(await cas.put(mergedPkg.bytes, mergedPkg.links, 'public'))
  packages.python3 = packages.python = packages.py = mergedPkgRef
}
const env = { ...pythonEnv(), UID: '1000', USER: 'alice', LOGNAME: 'alice', HOME: '/tmp/home' }
env.PYTHONPATH += ':/pkg/cpytest/lib'
if (options['as-wasi']) Object.assign(env, { CPYTEST_AS_WASI: '1' })
if (options.compile) Object.assign(env, { CPYTEST_COMPILE: '1' })
const fuel = Number(options.fuel ?? PYTHON_FUEL)

/** One sandboxed process: its records, or why the runtime refused it. */
async function run(module: string, mode: 'run' | 'list', names: string[]) {
  const started = performance.now()
  const result = await executeWasiProcV3({
    cas: cas as unknown as Parameters<(typeof import('@chronolog/materializer'))['executeWasiProcV3']>[0]['cas'], partition: 'public', context: {},
    inputs: { args: [PYTHON_EXECUTABLE, '-c', RUNNER, module, mode, ...names], env, timeMs: 1_765_720_000_000 },
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: packages.python3,
      packages, processes: 'posix-processes-v1', maxMemoryBytes: 2 * 1024 ** 3, maxFuel: fuel },
  }) as unknown as { output?: Record<string, unknown> } & Record<string, unknown>
  const output = (result.output ?? result) as Record<string, unknown> & { usage?: { wasmOps?: number }; rejected?: unknown; exitCode?: number }
  const seconds = (performance.now() - started) / 1000
  const used = Number(output.usage?.wasmOps ?? 0)
  const stream = async (name: string) => output[name + 'Ref']
    ? Buffer.from((await readBlobDag(cas as unknown as Parameters<typeof readBlobDag>[0], String(output[name + 'Ref']).slice(11), 'public') as Uint8Array)).toString()
    : String(output[name] ?? '')
  if (output.rejected !== undefined) return { refused: String(output.rejected), records: [], seconds, fuel: used }
  const records = (await stream('stdout')).split('\n').filter(line => line.startsWith('\x1e')).map(line => JSON.parse(line.slice(1)))
  if (records.at(-1)?.[0] !== 'done') {
    return { refused: `exit ${output.exitCode} before the end: ${(await stream('stderr')).slice(-1500)}`, records, seconds, fuel: used }
  }
  return { refused: undefined, records, seconds, fuel: used }
}

/** A module's results; a refused run (or --per-class) is split into classes, then tests. */
async function module(spec: string) {
  const [given = '', rest = ''] = spec.split(':')
  const name = given.startsWith('test_') ? given : 'test_' + given
  const excluded = rest.split(',').filter(Boolean)
  const total = { fuel: 0, seconds: 0 }
  const results = ([] as string[][])
  const one = async (mode: 'run' | 'list', names: string[]) => {
    const out = await run(name, mode, [...names, ...excluded])
    total.fuel += out.fuel
    total.seconds += out.seconds
    return out
  }
  const runClasses = async (ids: string[], deadline: number) => {
    const classes = Map.groupBy(ids, id => id.slice(0, id.lastIndexOf('.')))
    for (const [cls, members] of classes) {
      if (performance.now() > deadline) { results.push(...members.map(id => ['notrun', id, 'out of bisecting time'])); continue }
      const out = await one('run', [cls])
      if (out.refused === undefined) { results.push(...out.records.slice(0, -1)); continue }
      results.push(...out.records)
      const seenClass = new Set(out.records.map(r => r[1]))
      for (const id of members.filter(id => !seenClass.has(id))) {
        if (performance.now() > deadline) { results.push(['notrun', id, 'out of bisecting time']); continue }
        const single = await one('run', [id])
        results.push(...single.refused === undefined ? single.records.slice(0, -1) : [['refused', id, single.refused]])
      }
    }
  }
  if (options['per-class']) {
    const listed = await one('list', [])
    if (listed.refused !== undefined) return { name, ...total, results, refused: listed.refused }
    results.push(...listed.records.filter(r => r[0] !== 'listed' && r[0] !== 'done'))
    const ids = listed.records.filter(r => r[0] === 'listed').map(r => r[1])
    const deadline = options.seconds !== undefined ? performance.now() + Number(options.seconds) * 1000 : Infinity
    await runClasses(ids, deadline)
    return { name, ...total, results, refused: undefined }
  }
  const whole = await one('run', [])
  if (whole.refused === undefined) results.push(...whole.records.slice(0, -1))
  else {
    results.push(...whole.records)
    const listed = await one('list', [])
    if (listed.refused !== undefined) return { name, ...total, results, refused: listed.refused }
    const seen = new Set(results.map(r => r[1]))
    const ids = listed.records.filter(r => r[0] === 'listed').map(r => r[1]).filter(id => !seen.has(id))
    const deadline = performance.now() + Number(options.seconds ?? '300') * 1000
    await runClasses(ids, deadline)
  }
  return { name, ...total, results, refused: whole.refused }
}

const all: { results: string[][]; refused: string | undefined; fuel: number; seconds: number; name: string; }[] = []
for (const spec of positionals) {
  const out = await module(spec)
  all.push(out)
  const compiled = out.results.filter(r => r[0] === 'compiled')
  out.results = out.results.filter(r => r[0] !== 'compiled')
  for (const [, names = '', runs = ''] of compiled) console.log(`  compiled: ${names.slice(0, 400)}; ${runs} calls ran compiled`)
  const count = (status: string) => out.results.filter(r => r[0] === status).length
  const skips = out.results.filter(r => r[0] === 'skip')
  console.log(`${out.name}: run ${out.results.length - skips.length - count('notrun')} passed ${count('pass')} failed ${count('fail')} errors ${count('error')}`
    + ` refused ${count('refused')} notrun ${count('notrun')} skipped ${skips.length} fuel ${out.fuel} seconds ${out.seconds.toFixed(1)}`
    + (out.refused ? ` [whole module: ${out.refused.trim().slice(-900)}]` : ''))
  for (const [reason, group] of Map.groupBy(skips, r => r[2] ?? '')) console.log(`  skip x${group.length}: ${reason.slice(0, 200)}`)
  for (const [status = '', id = '', detail = ''] of out.results) {
    if (status === 'pass' || status === 'skip' || status === 'notrun') continue
    console.log(`  ${status.toUpperCase()} ${id.replace('test.' + out.name + '.', '')}: ${detail.trim().split('\n').at(-1)?.slice(0, 220)}`)
  }
  if (options.json) writeFileSync(options.json, JSON.stringify(all))
}

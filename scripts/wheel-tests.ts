#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The own test suite of a package of the image's wheelhouse (numpy, scipy, pandas), run by pytest in the
// sandbox on the image's CPython. The wheels hold their tests. A tool for a person, not a check of this
// repository: nothing keeps a list of what passes.
//
//   node scripts/wheel-tests.ts --with DIR [options] numpy/_core/tests/test_umath.py ...
//
// Each file is one process (wasi-proc-v3, posix-processes-v1). A run the runtime refuses (out of fuel,
// a trap) returns no output, so its tests are then run by halves, down to the tests that do it.
//
// --with DIR    wheels to add: pytest and what it needs, and for numpy a hypothesis without native code:
//               pip download --no-deps --only-binary=:all: --platform any --abi none --python-version 3.13
//                 -d DIR pytest pluggy iniconfig hypothesis==6.142.2 sortedcontainers attrs
// --list        only name the package's test files
// --marks EXPR  which tests, as pytest's -m (default: not slow)
// --json FILE   every result, with tracebacks
// --fuel N      fuel of one run
// --seconds N   how long halving a refused file may go on
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { ContentAddressedStore, MemoryBytesStore, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { readBlobDag } from '@chronolog/records'
import { extractZipEntries } from '../packages/wasm-os/src/env.ts'
import { PYTHON_EXECUTABLE, PYTHON_FUEL, pythonEnv } from '../packages/wasm-os/src/jobs.ts'
import { PREINSTALLED_DIR, preinstalledPackages, requireImageFiles } from '../packages/wasm-os/src/os.ts'

const { values: options, positionals } = parseArgs({ allowPositionals: true, options: {
  with: { type: 'string' }, list: { type: 'boolean' }, marks: { type: 'string', default: 'not slow' }, json: { type: 'string' },
  fuel: { type: 'string' }, seconds: { type: 'string', default: '600' },
} })
if (positionals.length === 0 || (!options.with && !options.list)) throw new Error('usage: node scripts/wheel-tests.ts --with DIR file... | --list package...')

requireImageFiles()
/** site-packages with the image's wheels, then the given ones, laid out as pip does. */
const site = ({} as Record<string, Uint8Array>)
for (const dir of [join(PREINSTALLED_DIR, 'artifacts/python-wheels'), ...options.with ? [resolve(options.with)] : []]) {
  for (const name of readdirSync(dir).filter(name => name.endsWith('.whl'))) {
    for (const [path, bytes] of Object.entries(extractZipEntries(readFileSync(join(dir, name)), { maxBytes: 1024 ** 3 }))) {
      const scheme = /^[^/]+\.data\/([^/]+)\//u.exec(path)
      if (!scheme) site[path] = bytes
      else if (scheme[1] === 'purelib' || scheme[1] === 'platlib') site[path.slice(scheme[0].length)] = bytes
    }
  }
}
if (options.list) {
  const named = positionals.map(name => name + '/')
  console.log(Object.keys(site).filter(path => /\/tests\/(?:.*\/)?test_[^/]+\.py$/u.test(path) && named.some(name => path.startsWith(name))).sort().join('\n'))
  process.exit(0)
}

// Runs in the sandbox: one record a line, past what the tests do with sys.stdout.
const RUNNER = `
import os, sys, json
OUT = os.dup(1)
def emit(*record):
    data = ('\\x1e' + json.dumps(record) + '\\n').encode('utf-8', 'backslashreplace')
    while data:
        data = data[os.write(OUT, data):]
path, first, last, marks = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
os.makedirs(os.environ['HOME'], exist_ok=True)
os.makedirs('/tmp/work', exist_ok=True)
os.chdir('/tmp/work')
import pytest
class Records:
    @pytest.hookimpl(trylast=True)
    def pytest_collection_modifyitems(self, items):
        emit('collected', len(items))
        if last >= 0:
            items[:] = items[first:last]
    def pytest_collectreport(self, report):
        if report.failed:
            emit('error', report.nodeid, str(report.longrepr)[-3000:])
        elif report.skipped:
            emit('skip', report.nodeid, str(report.longrepr[2]))
    def pytest_runtest_logreport(self, report):
        if report.skipped:
            emit('xfail' if hasattr(report, 'wasxfail') else 'skip', report.nodeid, getattr(report, 'wasxfail', '') or str(report.longrepr[2]))
        elif report.failed:
            emit('fail' if report.when == 'call' else 'error', report.nodeid, str(report.longrepr)[-3000:])
        elif report.when == 'call':
            emit('pass', report.nodeid)
code = pytest.main(['-q', '-p', 'no:cacheprovider', '--rootdir=/pkg/site/lib/' + path.split('/')[0], '-m', marks, '/pkg/site/lib/' + path], plugins=[Records()])
emit('done', int(code))
`

const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 1024 ** 3 }) as unknown as Parameters<typeof preinstalledPackages>[0] & Parameters<typeof putTreeDag>[0] & Parameters<typeof putPackageDag>[0] & Parameters<typeof readBlobDag>[0] & Parameters<typeof executeWasiProcV3>[0]['cas']
const packages = await preinstalledPackages(cas)
if (packages.bash !== undefined) packages.sh ??= packages.bash
packages.site = (await putPackageDag(cas, {
  name: 'site', version: '1', runtime: 'wasi-proc-v3',
  files: { 'manifest.json': JSON.stringify({ format: 'chronolog-lib-tree/v1', name: 'site', version: '1' }) },
  tool: { libRoot: (await putTreeDag(cas, site, 'public')).ref, description: 'the wheels under test' },
}, 'public')).ref
const env = { ...pythonEnv(), UID: '1000', USER: 'alice', LOGNAME: 'alice', HOME: '/tmp/home', NPY_AVAILABLE_MEM: '512MB' }
env.PYTHONPATH = '/pkg/site/lib' + (env.PYTHONPATH ? ':' + env.PYTHONPATH : '')

/** One sandboxed process over the tests from `first` to `last` of a file (-1: all). */
async function run(path: string, first = 0, last = -1) {
  const python3Ref = packages.python3
  if (!python3Ref) throw new Error('Missing python3 package')
  const result = await executeWasiProcV3({
    cas, partition: 'public', context: {},
    inputs: { args: [PYTHON_EXECUTABLE, '-c', RUNNER, path, String(first), String(last), options.marks], env, timeMs: 1_765_720_000_000 },
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: python3Ref,
      packages, processes: 'posix-processes-v1', maxMemoryBytes: 2 * 1024 ** 3, maxFuel: Number(options.fuel ?? PYTHON_FUEL) },
  }) as { output?: Record<string, unknown> } & Record<string, unknown>
  const output = (result.output ?? result) as Record<string, unknown> & { usage?: { wasmOps?: number }; rejected?: unknown; exitCode?: number }
  const fuel = Number(output.usage?.wasmOps ?? 0)
  if (output.rejected !== undefined) return { refused: String(output.rejected), records: [], fuel }
  const stream = async (name: string) => output[name + 'Ref']
    ? Buffer.from((await readBlobDag(cas, String(output[name + 'Ref']).slice(11), 'public') as Uint8Array)).toString()
    : String(output[name] ?? '')
  const records = (await stream('stdout')).split('\x1e').slice(1).map(part => JSON.parse(part.slice(0, part.indexOf('\n'))))
  const refused = records.at(-1)?.[0] === 'done' ? undefined : `exit ${output.exitCode} before the end: ${(await stream('stderr')).slice(-1500)}`
  return { refused, records, fuel }
}

const all: { path: string, fuel: number, runs: number, results: unknown[][] }[] = []
for (const path of positionals) {
  const started = performance.now(), deadline = started + Number(options.seconds) * 1000
  const results: unknown[][] = []
  let fuel = 0, runs = 0
  const over = async (first = 0, last = -1) => {
    if (runs > 0 && performance.now() > deadline) return results.push(['notrun', `${path} ${first}-${last}`, 'out of time'])
    const out = await run(path, first, last)
    runs++
    fuel += out.fuel
    if (out.refused === undefined) return results.push(...out.records.filter(([status]) => status !== 'done' && status !== 'collected'))
    if (last < 0) last = Number((await run(path, 0, 0)).records.find(([status]) => status === 'collected')?.[1] ?? 0)
    if (last - first <= 1) return results.push(['refused', `${path} test ${first}`, out.refused])
    const middle = (first + last) >> 1
    await over(first, middle)
    await over(middle, last)
  }
  await over()
  all.push({ path, fuel, runs, results })
  const count = (status: string) => results.filter(r => r[0] === status).length
  console.log(`${path}: passed ${count('pass')} failed ${count('fail')} errors ${count('error')} refused ${count('refused')} notrun ${count('notrun')}`
    + ` skipped ${count('skip')} xfailed ${count('xfail')} runs ${runs} fuel ${fuel} seconds ${((performance.now() - started) / 1000).toFixed(1)}`)
  for (const [status, id, detail] of results) {
    if (['pass', 'skip', 'xfail'].includes(String(status))) continue
    console.log(`  ${String(status).toUpperCase()} ${String(id).split('::').slice(1).join('::') || String(id)}: ${String(detail).trim().split('\n').findLast(line => line.startsWith('E ') || !line.startsWith(' '))?.slice(0, 260)}`)
  }
  if (options.json) writeFileSync(options.json, JSON.stringify(all))
}

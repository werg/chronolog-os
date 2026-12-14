// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, parseCasRef, putPackageDag, putTreeDag } from '@chronolog/records'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { lockEnv, applyEnv } from '../packages/wasm-os/src/env.mjs'
import { executeWasiProcV3, seedStandardModules, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { CPYTHON_WASI, putCPythonWasiPackage } from '../packages/wasm-os/src/cpython.mjs'
import { quickSettlement } from './helpers.mjs'

test('CPython builder checks its pinned digest before opening the ZIP or invoking a compiler', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  await assert.rejects(putCPythonWasiPackage(cas, { archive: Uint8Array.of(80, 75), precompile: true }), /DIGEST_MISMATCH/)
})

const file = process.env.CPYTHON_WASI_ZIP
test('CPython imports from the immutable stdlib and a separate library mount, then writes a guest file', {
  skip: file ? false : 'Set CPYTHON_WASI_ZIP to the pinned CPython WASI release archive',
}, async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 128 * 1024 * 1024 })
  const archive = await readFile(file)
  await assert.rejects(putCPythonWasiPackage(cas, { archive, libraries: ['../mnt'] }), /LIBRARY_NAME/)
  const precompile = process.env.CPYTHON_PRECOMPILE === '1'
  const python = await putCPythonWasiPackage(cas, { archive, libraries: ['demo'], precompile })
  assert.equal(python.manifest.version, CPYTHON_WASI.version)
  assert.equal(python.manifest.tool.libRoot, python.libRoot)
  assert.ok(python.wasmBytes < 8 * 1024 * 1024)
  assert.ok((await cas.get(python.hash)).links.includes(parseCasRef(python.libRoot)))
  const tree = await putTreeDag(cas, { 'demo.py': 'answer = sum(range(100))' })
  const demo = await putPackageDag(cas, {
    name: 'demo', runtime: 'wasi-proc-v3', files: { 'manifest.json': '{}' }, tool: { libRoot: tree.ref },
  })
  const code = [
    'import sys, json, chronolog, demo',
    'assert sys.version_info[:3] == (3, 13, 17)',
    'chronolog.write_file("/tmp/data", json.dumps(dict(total=demo.answer)))',
    'print(chronolog.read_file("/tmp/data").decode())',
  ].join('\n')
  const run = () => executeWasiProcV3({
    cas, partition: 'public', context: {}, inputs: { args: ['python3', '-c', code] },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: python.ref,
      packages: { python3: python.ref, demo: demo.ref },
      maxMemoryBytes: 64 * 1024 * 1024, maxFuel: precompile ? 500_000_000 : 3_000_000_000,
    },
  })
  const result = await run()
  assert.equal(result.output.exitCode, 0, JSON.stringify(result.output))
  assert.equal(result.output.stdout, '{"total": 4950}\n')
  assert.deepEqual(result.output.commands, [])
  assert.deepEqual(await run(), result)
})

// Exercise the real shell's default 500M ceiling and the durable drive, in
// addition to the direct descriptor above with its higher source-only budget.
test('a locked CPython command reads CSV and commits JSON to the signed drive', {
  skip: file && process.env.CPYTHON_PRECOMPILE === '1' ? false : 'Requires CPYTHON_WASI_ZIP and CPYTHON_PRECOMPILE=1',
}, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'dev' })
  const genesis = await createLog(host, { settlement: quickSettlement(host),
    creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  const bound = await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })
  assert.equal(bound.ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })
  const lock = await lockEnv({
    format: 'chronolog-env/v1',
    packages: { python3: 'cpython:' + CPYTHON_WASI.version },
    seeds: {
      '/mnt/data.csv': 'id,qty\n"a,b",3\nc,4\n',
      '/mnt/report.py': [
        'import csv, json, chronolog',
        'with open("/mnt/data.csv", newline="") as source:',
        '    rows = list(csv.DictReader(source))',
        'report = {"ids": [row["id"] for row in rows], "qty": sum(int(row["qty"]) for row in rows)}',
        'chronolog.write_file("/mnt/out.json", json.dumps(report))',
      ].join('\n'),
    },
  }, { cas: app.cas, cpython: { archive: await readFile(file), precompile: true } })
  assert.equal((await applyEnv(app, { lock })).changed, true)
  const report = await runOnOs(app, { name: 'dev', cmd: 'python3 /mnt/report.py' })
  assert.equal(report.result?.exitCode, 0, report.result?.stderr ?? report.code)
  assert.equal(report.ephemeral, false)
  assert.equal((await applyEnv(app, { lock })).changed, false)
  const read = await runOnOs(app, { name: 'dev', cmd: 'cat out.json' })
  assert.equal(read.result?.exitCode, 0, read.result?.stderr ?? read.code)
  assert.deepEqual(JSON.parse(read.result.stdout), { ids: ['a,b', 'c'], qty: 7 })
})

test('pinned Python preset imports libraries and runs pytest on a guest file', {
  timeout: 240000,
  skip: process.env.CHRONOLOG_PYTHON_LIBS !== '1' && 'set CHRONOLOG_PYTHON_LIBS=1 and install Python 3.13',
}, async () => {
  const { ENV_PRESETS } = await import('../packages/wasm-os/src/env.mjs')
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 256 * 1024 * 1024 })
  const fetchFn = async url => {
    if (url === CPYTHON_WASI.url && file) return new Response(await readFile(file))
    if (process.env.CHRONOLOG_WHEEL_CACHE) {
      return new Response(await readFile(process.env.CHRONOLOG_WHEEL_CACHE + '/' + new URL(url).pathname.split('/').at(-1)))
    }
    return fetch(url)
  }
  const lock = await lockEnv(ENV_PRESETS.python, { cas, fetchFn, cpython: { precompile: true } })
  const packages = Object.fromEntries(Object.entries(lock.packages).map(([name, pkg]) => [name, pkg.ref]))
  const code = [
    'import yaml, jinja2, pytest, sympy',
    'assert sympy.sqrt(4) == 2',
    'assert yaml.safe_load("x: 7") == {"x": 7}',
    'assert jinja2.Template("hello {{ name }}").render(name="world") == "hello world"',
    'with open("/tmp/test_guest.py", "w") as f: f.write("def test_guest(): assert 3 + 4 == 7\\n")',
    'raise SystemExit(pytest.main(["-q", "/tmp/test_guest.py"]))',
  ].join('\n')
  const result = await executeWasiProcV3({
    cas, partition: 'public', context: {}, inputs: { args: ['python3', '-c', code], env: { PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1' } },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: packages.python3,
      packages, maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 18_000_000_000,
    },
  })
  assert.equal(result.output.exitCode, 0, JSON.stringify(result.output).slice(-2000))
  assert.match(result.output.stdout, /1 passed/u)
})

// IPython 9 and its pure dependencies, pinned in python-libs.json. Jedi, pexpect and psutil are left out.
const IPYTHON_LIBS = ['asttokens', 'decorator', 'executing', 'ipython', 'ipython-pygments-lexers',
  'matplotlib-inline', 'prompt-toolkit', 'pure-eval', 'pygments', 'stack-data', 'traitlets', 'wcwidth']
const ipythonGate = {
  timeout: 240000,
  skip: process.env.CHRONOLOG_PYTHON_LIBS !== '1' && 'set CHRONOLOG_PYTHON_LIBS=1, CHRONOLOG_WHEEL_CACHE and install Python 3.13',
}

async function lockIPython() {
  const { ENV_MANIFEST_FORMAT } = await import('../packages/wasm-os/src/env.mjs')
  const { pythonPackages } = await import('../packages/wasm-os/src/python-libs.mjs')
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 256 * 1024 * 1024 })
  const fetchFn = async url => {
    if (url === CPYTHON_WASI.url && file) return new Response(await readFile(file))
    if (process.env.CHRONOLOG_WHEEL_CACHE) {
      return new Response(await readFile(process.env.CHRONOLOG_WHEEL_CACHE + '/' + new URL(url).pathname.split('/').at(-1)))
    }
    return fetch(url)
  }
  const manifest = { format: ENV_MANIFEST_FORMAT, runtime: 'wasm-os', packages: {
    python3: 'cpython:' + CPYTHON_WASI.version,
    ...Object.fromEntries(IPYTHON_LIBS.map(name => [name, pythonPackages[name]])),
  } }
  const lock = await lockEnv(manifest, { cas, fetchFn, cpython: { precompile: true } })
  const packages = Object.fromEntries(Object.entries(lock.packages).map(([name, pkg]) => [name, pkg.ref]))
  return (args, stdin = '', intentId = 'a'.repeat(64)) => executeWasiProcV3({
    cas, partition: 'public', context: {},
    inputs: { args, stdin, intentId, timeMs: 1_765_720_000_000, env: { HOME: '/tmp', NO_COLOR: '1' } },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: packages.python3,
      packages, maxMemoryBytes: 128 * 1024 * 1024, maxFuel: 12_000_000_000,
    },
  })
}

test('an IPython session keeps state across cells, recovers from an error and stops at exit', ipythonGate, async () => {
  const run = await lockIPython()
  const input = [
    'x = 6*7', 'x', 'for i in range(2):', '    print(i * x)', '', 'len?', '%timeit -n2 -r1 sum(range(10))',
    '1/0', 'x + 1', 'name = input("who? ")', 'ada', 'name.upper()', 'import random; random.random()', 'exit', 'x * 100',
  ].join('\n') + '\n'
  const { output } = await run(['python3', '-m', 'chronolog_ipython'], input)
  assert.equal(output.exitCode, 0, JSON.stringify(output).slice(-2000))
  const out = output.stdout
  assert.match(out, /^Python 3\.13\.17\nIPython 9\.19\.1 on Chronolog OS/u)
  assert.match(out, /In \[2\]: Out\[2\]: 42\n/u, 'the second cell sees the first cell\'s variable')
  assert.match(out, /\.\.\.: 0\n42\n/u, 'a block runs once its blank line completes it')
  assert.match(out, /Signature: len\(obj, \/\)/u)
  assert.match(out, /per loop \(mean ± std\. dev\. of 1 run, 2 loops each\)/u)
  assert.match(out, /ZeroDivisionError: division by zero/u)
  assert.match(out, /Out\[\d+\]: 43\n/u, 'state survives a failed cell')
  assert.match(out, /who\? \nIn \[\d+\]: Out\[\d+\]: 'ADA'\n/u, 'a cell\'s input() takes the next line')
  assert.match(out, /Out\[\d+\]: 0\.\d+\n/u)
  assert.doesNotMatch(out, /4200/u, 'input after exit does not run')
  const again = await run(['python3', '-m', 'chronolog_ipython'], input)
  assert.equal(again.output.stdout, out, 'the same operation replays the same session')
  const other = await run(['python3', '-m', 'chronolog_ipython'], input, 'b'.repeat(64))
  assert.notEqual(other.output.stdout.match(/Out\[\d+\]: (0\.\d+)/u)[1], out.match(/Out\[\d+\]: (0\.\d+)/u)[1],
    'randomness comes from the operation')
})

test('IPython cells return notebook MIME bundles, and the terminal IPython app runs', ipythonGate, async () => {
  const run = await lockIPython()
  const code = [
    'import json, chronolog_ipython as k',
    'cells = [k.execute("x = 6*7"), k.execute("from IPython.display import HTML, display\\ndisplay(HTML(\\"<b>hi</b>\\"))\\nprint(\\"out\\")\\nx"), k.execute("y = 1/0")]',
    'print(json.dumps(cells))',
  ].join('\n')
  const { output } = await run(['python3', '-c', code])
  assert.equal(output.exitCode, 0, output.stderr)
  const [first, second, failed] = JSON.parse(output.stdout)
  assert.deepEqual(first, { status: 'ok', execution_count: 1, stdout: '', stderr: '', outputs: [] })
  assert.equal(second.stdout, 'out\n', 'the Out[n] line becomes the execute_result bundle')
  assert.deepEqual(second.outputs.map(o => [o.type, o.data['text/html'] ?? o.data['text/plain']]),
    [['display_data', '<b>hi</b>'], ['execute_result', '42']])
  assert.deepEqual([failed.status, failed.error], ['error', { ename: 'ZeroDivisionError', evalue: 'division by zero' }])
  const app = await run(['python3', '-m', 'IPython', '--simple-prompt', '--no-banner', '--colors=nocolor'], 'x = 6*7\nx\nexit\n')
  assert.equal(app.output.exitCode, 0, app.output.stderr)
  assert.match(app.output.stdout, /Out\[2\]: 42/u)
})

test('direct install and signed release use the same Python source digests', async () => {
  const { default: pins } = await import('../packages/wasm-os/src/python-libs.json', { with: { type: 'json' } })
  const { default: build } = await import('../packages/core/python-sources.json', { with: { type: 'json' } })
  assert.deepEqual(Object.fromEntries(pins.map(({ name, version, url, sha256 }) => [name, { version, url, sha256 }])), build)
})

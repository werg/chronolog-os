// SPDX-License-Identifier: MIT
// The image's CPython (python.json) is the OS's one Python, built from source (scripts/build-python-image.ts
// copies it from the nix image): an environment locks it as `image:python3`, and every
// mounted library (/pkg/<name>/lib) is on its path. IPython runs one-shot from the same image.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { decodePackageNode, decodeTreeNode } from '@chronolog/peer-session/kernel'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { createOs, PREINSTALLED_DIR, preinstalledPython, runOnOs } from '../packages/wasm-os/src/os.ts'
import { ENV_PRESETS, importLibraryTreeToCas, lockEnv, applyEnv, pythonLibraryDirs } from '../packages/wasm-os/src/env.ts'
import { PYTHON_DRIVERS } from '../packages/wasm-os/src/cpython.ts'
import { putWasiToolPackage } from '../packages/wasm-os/src/wasi-package.ts'
import { executeWasiProcV3, seedStandardModules, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { quickSettlement } from './helpers.ts'
import type { WasiRunOutput } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

const PYTHON_VERSION = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8')).python.version

const newCas = () => new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 256 * 1024 * 1024 }) as unknown as Parameters<typeof preinstalledPython>[0]

test('the image\'s Python puts the libraries its environment names on its path, last, and a command package\'s lib is never named', async () => {
  const cas = newCas() as unknown as Parameters<typeof executeWasiProcV3>[0]['cas']
  const { packages: image } = await preinstalledPython(cas as unknown as Parameters<typeof preinstalledPython>[0])
  const demo = await importLibraryTreeToCas(cas as unknown as Parameters<typeof importLibraryTreeToCas>[0], { name: 'demo', files: { 'demo.py': 'answer = sum(range(100))\n' } })
  const tool = await putWasiToolPackage(cas as unknown as Parameters<typeof putWasiToolPackage>[0], { name: 'tool', wasmBytes: Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0), libFiles: { 'shadow.py': 'x = 1\n' } })
  const packages = { python3: present(image.python3), demo: demo.ref, tool: tool.ref }
  // What a lock names (lockEnv): the library, not the package with a command
  const libdirs = await pythonLibraryDirs(cas as unknown as Parameters<typeof pythonLibraryDirs>[0], packages)
  assert.equal(libdirs, '/pkg/demo/lib')
  const code = [
    'import sys, json, chronolog, demo',
    `assert sys.version_info[:3] == (${PYTHON_VERSION.split('.').join(', ')})`,
    'chronolog.write_file("/tmp/data", json.dumps(dict(total=demo.answer)))',
    'print(chronolog.read_file("/tmp/data").decode())',
    'print(sys.path[-1], "/pkg/tool/lib" in sys.path)',
  ].join('\n')
   // `output` is open JSON, read by field
  const run = (env: Record<string, string>) => executeWasiProcV3({
    cas: cas as Parameters<typeof executeWasiProcV3>[0]['cas'], partition: 'public', context: {}, inputs: { args: ['python3', '-c', code], env },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: present(image.python3),
      packages,
      maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 1_000_000_000,
    },
  }) as Promise<{ output: WasiRunOutput }>
  const result = await run({ CHRONOLOG_PYTHON_LIBDIRS: libdirs })
  assert.equal(result.output.exitCode, 0, JSON.stringify(result.output))
  assert.equal(result.output.stdout, '{"total": 4950}\n/pkg/demo/lib False\n')
  assert.deepEqual(result.output.commands, [])
  assert.deepEqual(await run({ CHRONOLOG_PYTHON_LIBDIRS: libdirs }), result)
  // A mounted library the environment does not name is not on the path: Python never looks
  const unnamed = await run({})
  assert.match(unnamed.output.stderr ?? '', /ModuleNotFoundError: No module named 'demo'/u)
})

test('the image\'s Python names the few files of its library that a start reads, so a device brings those and not the library', async () => {
  const cas = newCas(), { packages } = await preinstalledPython(cas)
  const at = async (ref: string) => present(await cas.get(ref.slice('cas:sha256-'.length), 'public')).bytes
  const { files, tool } = decodePackageNode(await at(present(packages.python3)))
  const library = decodeTreeNode(await at(present(tool?.libRoot))).entries
  const named = new TextDecoder().decode(await at(present(files['start-files']))).trim().split('\n')
  // (A name that is not there does no harm: this says that the list was made from this image: scripts/note-start-files.ts)
  const there = named.filter(path => library[path] !== undefined)
  assert.ok(there.length > 0.9 * named.length, `${there.length} of ${named.length}`)
  assert.ok(there.length > 100 && there.length < Object.keys(library).length / 3, `${there.length} of ${Object.keys(library).length}`)
})

/** A log with an OS `dev` and its drive. */
async function openOs(t: { after(run: () => unknown): void }) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'dev',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })
  return app
}

// The real shell's ceiling and the durable drive.
test('the image\'s Python starts from bytecode alone, and ours is of the source it ships', async () => {
  const cas = newCas() as unknown as Parameters<typeof executeWasiProcV3>[0]['cas']
  const { packages: { python3: rawPython3 } } = await preinstalledPython(cas as unknown as Parameters<typeof preinstalledPython>[0])
  const python3 = present(rawPython3)
  const python: (args: string[]) => Promise<{ exitCode: number, stdout: string, stderr: string }> = async args => ((await executeWasiProcV3({
    cas: cas as unknown as Parameters<typeof executeWasiProcV3>[0]['cas'], partition: 'public', context: {}, inputs: { args: ['python3', ...args], env: {} },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: python3,
      packages: { python3 },
      maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 1_000_000_000,
    },
  })) as unknown as { output: { exitCode: number, stdout: string, stderr: string } }).output
  const start = await python(['-v', '-c', 'pass'])
  assert.equal(start.exitCode, 0, start.stderr)
  assert.match(start.stderr, /code object from '\/pkg\/python3\/lib\/python3\.13\/__pycache__\/sitecustomize\.cpython-313\.pyc'/u)
  assert.doesNotMatch(start.stderr, /code object from \S+\.py$/mu, 'a start compiled a source')
  // The bytecode is not checked against its source when it is read, so a stale one would run
  const stale = await python(['-c', `import importlib.util as util
for name in ${JSON.stringify(Object.keys(PYTHON_DRIVERS).map(path => '/pkg/python3/lib/' + path))}:
    with open(name, 'rb') as source, open(util.cache_from_source(name), 'rb') as made:
        if made.read(16)[8:] != util.source_hash(source.read()): print(name)`])
  assert.deepEqual([stale.exitCode, stale.stdout, stale.stderr], [0, '', ''], 'stale: node scripts/build-python-image.ts --drivers')
})

test('an environment locks the image\'s Python, and its command reads CSV and commits JSON to the signed drive', { timeout: 300_000 }, async t => {
  const app = await openOs(t)
  const lock = await lockEnv({
    format: 'chronolog-env/v1',
    packages: { python3: 'image:python3' },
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
  }, { cas: app.cas })
  assert.deepEqual(lock.packages.python3, { ref: (await preinstalledPython(app.cas)).packages.python3, source: 'image:python3', version: PYTHON_VERSION },
    'the same /pkg/python3 an OS runs')
  assert.equal((await applyEnv(app, { lock })).changed, true)
  const report = await runOnOs(app, { name: 'dev', cmd: 'python3 /mnt/report.py' })
  assert.equal(report.result?.exitCode, 0, report.result?.stderr ?? report.code)
  assert.equal(report.ephemeral, false)
  assert.equal((await applyEnv(app, { lock })).changed, false)
  const read = await runOnOs(app, { name: 'dev', cmd: 'cat out.json' })
  assert.equal(read.result?.exitCode, 0, read.result?.stderr ?? read.code)
  assert.deepEqual(JSON.parse(read.result.stdout), { ids: ['a,b', 'c'], qty: 7 })
})

// The pinned archives come from PyPI, or from CHRONOLOG_WHEEL_CACHE (packages/core/python.ts <dir>
// fills one); the image's own Python compiles their bytecode.
const wheelCache = process.env.CHRONOLOG_WHEEL_CACHE
test('the python preset mounts its pinned libraries, and a command imports them and runs pytest with no pip', { timeout: 600_000 }, async t => {
  const { readFile } = await import('node:fs/promises')
  const app = await openOs(t)
  const fetchFn = async (url: string | URL | Request, init?: RequestInit) => wheelCache
    ? new Response(await readFile(wheelCache + '/' + new URL(String(url)).pathname.split('/').at(-1)))
    : fetch(url, init)
  const lock = await lockEnv({ ...ENV_PRESETS.python, seeds: { '/mnt/check.py': [
    'import yaml, jinja2, pytest, sympy',
    'assert sympy.sqrt(4) == 2',
    'assert yaml.safe_load("x: 7") == {"x": 7}',
    'assert jinja2.Template("hello {{ name }}").render(name="world") == "hello world"',
    'with open("/tmp/test_guest.py", "w") as f: f.write("def test_guest(): assert 3 + 4 == 7\\n")',
    'raise SystemExit(pytest.main(["-q", "/tmp/test_guest.py"]))',
  ].join('\n') } }, { cas: app.cas, fetchFn, precompile: true })
  assert.equal(present(lock.packages.python3).source, 'image:python3')
  assert.equal((await applyEnv(app, { lock })).changed, true)
  const run = await runOnOs(app, { name: 'dev', cmd: 'python3 /mnt/check.py' })
  assert.equal(run.result?.exitCode, 0, JSON.stringify(run.result ?? run.code).slice(-2000))
  assert.match(run.result.stdout, /1 passed/u)
})

/** One-shot runs of the image's Python with its libraries (IPython's) mounted. */
async function imageIPython(): Promise<(args: string[], stdin?: string, intentId?: string) => Promise<{ output: WasiRunOutput }>> {
  const cas = newCas() as unknown as Parameters<typeof executeWasiProcV3>[0]['cas']
  const { packages } = await preinstalledPython(cas as unknown as Parameters<typeof preinstalledPython>[0])
  return (args, stdin = '', intentId = 'a'.repeat(64)) => executeWasiProcV3({
    cas: cas as unknown as Parameters<typeof executeWasiProcV3>[0]['cas'], partition: 'public', context: {},
    inputs: { args, stdin, intentId, timeMs: 1_765_720_000_000, env: { HOME: '/tmp', NO_COLOR: '1' } },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', processes: 'posix-processes-v1', program: present(packages.python3),
      packages, maxMemoryBytes: 128 * 1024 * 1024, maxFuel: 12_000_000_000,
    },
  }) as Promise<{ output: WasiRunOutput }>
}
const ipythonGate = { timeout: 240000 }

test('an IPython session keeps state across cells, recovers from an error and stops at exit', ipythonGate, async () => {
  const run = await imageIPython()
  const input = [
    'x = 6*7', 'x', 'for i in range(2):', '    print(i * x)', '',
    '1/0', 'x + 1', 'name = input("who? ")', 'ada', 'name.upper()', 'import random; random.random()', 'exit', 'x * 100',
  ].join('\n') + '\n'
  const { output } = await run(['python3', '-m', 'chronolog_ipython'], input)
  assert.equal(output.exitCode, 0, JSON.stringify(output).slice(-2000))
  const out = output.stdout ?? ''
  assert.ok(out.startsWith(`Python ${PYTHON_VERSION}\nIPython 9.19.1 on Chronolog OS`), out.slice(0, 200))
  assert.match(out, /In \[2\]: Out\[2\]: 42\n/u, 'the second cell sees the first cell\'s variable')
  assert.match(out, /\.\.\.: 0\n42\n/u, 'a block runs once its blank line completes it')
  assert.match(out, /ZeroDivisionError: division by zero/u)
  assert.match(out, /Out\[\d+\]: 43\n/u, 'state survives a failed cell')
  assert.match(out, /who\? \nIn \[\d+\]: Out\[\d+\]: 'ADA'\n/u, 'a cell\'s input() takes the next line')
  assert.match(out, /Out\[\d+\]: 0\.\d+\n/u)
  assert.doesNotMatch(out, /4200/u, 'input after exit does not run')
  const again = await run(['python3', '-m', 'chronolog_ipython'], input)
  assert.equal(again.output.stdout, out, 'the same operation replays the same session')
  const other = await run(['python3', '-m', 'chronolog_ipython'], input, 'b'.repeat(64))
  assert.notEqual(other.output.stdout?.match(/Out\[\d+\]: (0\.\d+)/u)?.[1], out.match(/Out\[\d+\]: (0\.\d+)/u)?.[1],
    'randomness comes from the operation')
})

test('IPython cells return notebook MIME bundles', ipythonGate, async () => {
  const run = await imageIPython()
  const code = [
    'import json, chronolog_ipython as k',
    'cells = [k.execute("x = 6*7"), k.execute("from IPython.display import HTML, display\\ndisplay(HTML(\\"<b>hi</b>\\"))\\nprint(\\"out\\")\\nx"), k.execute("y = 1/0")]',
    'print(json.dumps(cells))',
  ].join('\n')
  const { output } = await run(['python3', '-c', code])
  assert.equal(output.exitCode, 0, output.stderr ?? '')
  const [first, secondRaw, failedRaw] = JSON.parse(output.stdout ?? '') as { status: string, execution_count: number, stdout: string, stderr: string, outputs: { type: string, data: Record<string, string> }[], error?: unknown }[]
  const second = present(secondRaw), failed = present(failedRaw)
  assert.deepEqual(first, { status: 'ok', execution_count: 1, stdout: '', stderr: '', outputs: [] })
  assert.equal(second.stdout, 'out\n', 'the Out[n] line becomes the execute_result bundle')
  assert.deepEqual(second.outputs.map(o => [o.type, o.data['text/html'] ?? o.data['text/plain']]),
    [['display_data', '<b>hi</b>'], ['execute_result', '42']])
  assert.deepEqual([failed.status, failed.error], ['error', { ename: 'ZeroDivisionError', evalue: 'division by zero' }])
})

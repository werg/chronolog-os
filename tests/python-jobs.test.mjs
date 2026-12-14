// SPDX-License-Identifier: MIT
// Python on the terminal: `python` is CPython's REPL as a resumable process, `input()` waits for
// the terminal, Ctrl-C raises KeyboardInterrupt, `ipython` is the IPython session, and each input
// gets one budget. Forks at a
// prompt diverge; a runaway input is refused and the session keeps its last checkpoint. The
// notebook kernel runs on the same process program.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CPYTHON_WASI, cpythonWasm } from '../packages/wasm-os/src/cpython.mjs'
import { lockEnv, ENV_MANIFEST_FORMAT } from '../packages/wasm-os/src/env.mjs'
import { pythonPackages } from '../packages/wasm-os/src/python-libs.mjs'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.mjs'
import { IPYTHON_LIBS, putJobProgram } from '../packages/wasm-os/src/jobs.mjs'
import { forkProc } from '../packages/wasm-os/src/proc-tree.mjs'
import { createKernelSession, procTreeKernelTransport } from '../packages/wasm-os/src/notebook-kernel.mjs'
import { buildJobProgram, PYTHON_JOB_STACK_BYTES, pythonJobs } from '../scripts/build-job-programs.mjs'
import { buildPythonImage } from '../scripts/build-python-image.mjs'
import { pythonImagePackages } from '../packages/wasm-os/src/preinstalled.mjs'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { openJobOs, plain } from './job-helpers.mjs'

const archivePath = process.env.CPYTHON_WASI_ZIP
const gate = {
  timeout: 900_000,
  skip: !(archivePath && process.env.CHRONOLOG_PYTHON_LIBS === '1') &&
    'set CPYTHON_WASI_ZIP to the pinned CPython WASI release and CHRONOLOG_PYTHON_LIBS=1, and install Python 3.13',
}
// A small per-input budget, so the runaway test refuses quickly. IPython starts with the real one.
const REPL_FUEL = 1_500_000_000

let shared = null
/** The CPython job program (the committed build, else built now) and the pinned packages. */
function python() {
  shared ??= (async () => {
    const archive = await readFile(archivePath)
    const committed = join(PREINSTALLED_DIR, 'jobs/cpython-python3.continuation')
    const program = existsSync(committed + '.wasm')
      ? { ...JSON.parse(readFileSync(committed + '.json', 'utf8')), bytes: new Uint8Array(readFileSync(committed + '.wasm')) }
      : await buildJobProgram(new Uint8Array(cpythonWasm(archive)), { stackMemoryBytes: PYTHON_JOB_STACK_BYTES })
    return { archive, program }
  })()
  return shared
}

async function pythonOs(t, { fuel = REPL_FUEL } = {}) {
  const { archive, program } = await python()
  return openJobOs(t, async cas => {
    const fetchFn = async url => url === CPYTHON_WASI.url ? new Response(archive) : process.env.CHRONOLOG_WHEEL_CACHE
      ? new Response(await readFile(join(process.env.CHRONOLOG_WHEEL_CACHE, new URL(url).pathname.split('/').at(-1))))
      : fetch(url)
    const lock = await lockEnv({ format: ENV_MANIFEST_FORMAT, runtime: 'wasm-os', packages: {
      python3: 'cpython:' + CPYTHON_WASI.version, ...Object.fromEntries(IPYTHON_LIBS.map(name => [name, pythonPackages[name]])),
    } }, { cas, fetchFn, cpython: { precompile: true } })
    const packages = Object.fromEntries(Object.entries(lock.packages).map(([name, pkg]) => [name, pkg.ref]))
    const descriptor = await putJobProgram(cas, program, { packages })
    // The image's entries, with this OS's budget for the REPL.
    const entries = pythonJobs('unused', 'unused')
    return {
      python: { descriptor, argv: entries.python.argv, env: entries.python.env, maxFuel: fuel },
      ipython: { descriptor, argv: entries.ipython.argv, env: entries.ipython.env, maxFuel: entries.ipython.maxFuel },
    }
  })
}

test('the pinned release fills the image slot reproducibly, and python3 runs from it with the Chronolog modules', gate, async () => {
  const archive = await readFile(archivePath)
  const { index, files } = await buildPythonImage({ archive, libraryNames: [] })
  assert.deepEqual((await buildPythonImage({ archive, libraryNames: [] })).index, index, 'a rebuild gives the same files')
  assert.equal(index.python.source.kind, 'cpython-wasi-release')
  assert.equal(index.python.source.sha256, CPYTHON_WASI.sha256)
  assert.ok(index.python.files['lib/python3.13/__pycache__/os.cpython-313.pyc'], 'the standard library is precompiled')
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 128 * 1024 * 1024 })
  const packages = await pythonImagePackages(cas, { index, readFile: async path => files.has(path) ? new Uint8Array(Buffer.from(files.get(path))) : null })
  const result = await executeWasiProcV3({
    cas, partition: 'public', context: {},
    inputs: { args: ['py', '-c', 'import sys, chronolog, chronolog_kernel, chronolog_ipython; print(sys.prefix, sys.version_info[:3], sys.flags.utf8_mode, chronolog.sha256("hi")[:8])'] },
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: packages.py, packages,
      maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 1_000_000_000 },
  })
  assert.equal(result.output.exitCode, 0, JSON.stringify(result.output))
  assert.equal(result.output.stdout, '/pkg/python3 (3, 13, 17) 1 8f434346\n')
})

test('python is a CPython REPL whose state survives a fork at its prompt, and the branches diverge', gate, async t => {
  const g = await pythonOs(t)
  const started = await g.exec(['python'], 'py')
  assert.equal(started.status, 'waiting', JSON.stringify(started).slice(-1500))
  assert.equal(started.waitReason, 'stdin')
  assert.match(plain(started.stdout), /Python 3\.13\.17[\s\S]*>>> $/u)
  await g.send('py', 'x = 6 * 7\r')
  const fork = await forkProc(g.app, { pid: 'py', childPid: 'py-fork' })
  assert.equal(fork.status, 'waiting')
  await g.send('py', 'x += 1\r')
  await g.send('py-fork', 'x -= 1\r')
  assert.match(plain((await g.send('py', 'x\r')).stdoutDelta), /\b43\b/u, 'the original keeps its own x')
  assert.match(plain((await g.send('py-fork', 'x\r')).stdoutDelta), /\b41\b/u, 'the fork keeps its own x')
  const exited = await g.send('py', 'raise SystemExit(3)\r')
  assert.equal(exited.status, 'exited')
  assert.equal(exited.exitCode, 3)
})

test('a script waits in input() for the terminal, and forks of the waiting script answer differently', gate, async t => {
  const g = await pythonOs(t)
  await g.writeFile('/report.py', [
    'results = [sum(range(n + 1)) == n * (n + 1) // 2 for n in range(1, 51)]',
    'print(f"Ran {len(results)} tests")',
    'answer = input("Output format [csv/json]? ").strip()',
    'print("json" if answer == "json" else "csv", sum(results))',
  ].join('\n') + '\n')
  const waiting = await g.exec(['python', '/mnt/report.py'], 'report')
  assert.equal(waiting.status, 'waiting', JSON.stringify(waiting).slice(-1500))
  assert.match(plain(waiting.stdout), /Ran 50 tests\s+Output format \[csv\/json\]\? $/u)
  await forkProc(g.app, { pid: 'report', childPid: 'report-json' })
  const csv = await g.send('report', 'csv\r')
  const json = await g.send('report-json', 'json\r')
  assert.deepEqual([csv.status, csv.exitCode, json.status, json.exitCode], ['exited', 0, 'exited', 0])
  assert.match(plain(csv.stdoutDelta), /csv 50/u)
  assert.match(plain(json.stdoutDelta), /json 50/u)
})

test('Ctrl-C raises KeyboardInterrupt in the REPL and in input(), and the session goes on', gate, async t => {
  const g = await pythonOs(t)
  await g.exec(['python'], 'py')
  await g.send('py', 'x = 42\r')
  const prompt = await g.send('py', '\x03')
  assert.equal(prompt.status, 'waiting')
  assert.match(plain(prompt.stdoutDelta), /KeyboardInterrupt\s+>>> $/u, 'at the prompt')
  assert.match(plain((await g.send('py', 'name = input("who? ")\r')).stdoutDelta), /who\? $/u)
  const asked = await g.send('py', '\x03')
  assert.equal(asked.status, 'waiting')
  assert.match(plain(asked.stdoutDelta), /Traceback[\s\S]*KeyboardInterrupt\s+>>> $/u, 'inside input()')
  assert.match(plain((await g.send('py', 'x\r')).stdoutDelta), /\b42\b/u, 'the session keeps its state')
  await g.writeFile('/ask.py', 'try:\n    input("go? ")\nexcept KeyboardInterrupt:\n    print("stopped")\n    raise SystemExit(130)\n')
  await g.exec(['python', '/mnt/ask.py'], 'ask')
  const stopped = await g.send('ask', '\x03')
  assert.deepEqual([stopped.status, stopped.exitCode], ['exited', 130])
  assert.match(plain(stopped.stdoutDelta), /stopped/u, 'a script catches it')
})

test('a runaway input is refused and the REPL keeps its last checkpoint', gate, async t => {
  const g = await pythonOs(t)
  await g.exec(['python'], 'py')
  const before = await g.send('py', 'x = 1\r')
  const outcomes = await g.preview('py', 'while True: pass\r')
  assert.ok(outcomes.some(o => o.outcome !== 'accepted'), 'an input that exhausts its budget is refused: ' + JSON.stringify(outcomes))
  assert.equal((await g.proc('py')).stateRoot, before.stateRoot, 'nothing was committed')
  assert.match(plain((await g.send('py', 'x + 1\r')).stdoutDelta), /\b2\b/u, 'the session goes on from its last checkpoint')
})

test('ipython runs cells on the terminal, input() waits inside a cell, and %timeit ends', gate, async t => {
  const g = await pythonOs(t)
  const started = await g.exec(['ipython'], 'ipy')
  assert.equal(started.status, 'waiting', JSON.stringify(started).slice(-1500))
  assert.match(plain(started.stdout), /IPython 9\.19\.1 on Chronolog OS[\s\S]*In \[1\]: $/u)
  await g.send('ipy', 'x = 6 * 7\r')
  assert.match(plain((await g.send('ipy', 'x\r')).stdoutDelta), /Out\[2\]: 42/u)
  const asked = await g.send('ipy', 'name = input("who? ")\r')
  assert.equal(asked.status, 'waiting')
  assert.match(plain(asked.stdoutDelta), /who\? $/u)
  await g.send('ipy', 'ada\r')
  assert.match(plain((await g.send('ipy', 'name.upper()\r')).stdoutDelta), /'ADA'/u)
  // The clock advances with the fuel each input uses, so timeit's calibration ends.
  const timed = await g.send('ipy', '%timeit sum(range(100))\r')
  assert.match(plain(timed.stdoutDelta), /per loop \(mean ± std\. dev\. of \d+ runs?, [\d,]+ loops? each\)/u)
  assert.equal((await g.send('ipy', 'exit\r')).status, 'exited')
})

test('a notebook kernel runs on the same CPython process program, and a forked notebook forks it', gate, async t => {
  const g = await pythonOs(t)
  const descriptorRef = g.app.session.authority.latest().registers.bindings.get('os/dev').config.jobs.python.descriptor
  const transport = procTreeKernelTransport(g.app, { simulate: input => g.app.simulate(input) })
  // The default cell budget (PYTHON_FUEL) runs the kernel with IPython mounted.
  const kernel = window => createKernelSession({ transport, window, descriptorRef })
  const text = reply => reply.outputs.map(out => out.text ?? out.data?.['text/plain'] ?? out.evalue).join('')
  const original = kernel('win-1'), copy = kernel('win-2')
  const setup = await original.execute({ cell: 'c1', source: 'walk = 10' })
  const forked = await copy.execute({ named: setup.kernel, cell: 'c2', source: 'walk = walk + 5\nwalk' })
  assert.equal(forked.decision, 'fork', 'a forked notebook forks its kernel')
  assert.notEqual(forked.kernel.pid, setup.kernel.pid)
  assert.equal(text(forked.reply), '15')
  const kept = await original.execute({ named: setup.kernel, cell: 'c2', source: 'walk = walk - 3\nwalk' })
  assert.equal(text(kept.reply), '7')
  assert.equal(text((await copy.execute({ named: forked.kernel, cell: 'c3', source: 'walk' })).reply), '15')
})

// SPDX-License-Identifier: MIT
// The notebook kernel driver on the pinned CPython 3.13 WASI build, with all
// requests on stdin at once. The JS side reads every reply with the same
// parser the Desktop uses. Forks and stale runs: tests/notebook-kernel.test.mjs.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { putCPythonWasiPackage, CPYTHON_WASI } from '../packages/wasm-os/src/cpython.mjs'
import { KERNEL_ARGS, encodeKernelRequest, kernelReply, parseKernelFrames } from '../packages/wasm-os/src/notebook-kernel.mjs'

const file = process.env.CPYTHON_WASI_ZIP
const precompile = process.env.CPYTHON_PRECOMPILE === '1'

const cells = [
  ['setup', 'import csv, io, random\nrows = list(csv.DictReader(io.StringIO("city,temp\\nOslo,4\\nRome,19\\n")))\nlen(rows)'],
  ['stream', 'import sys\nprint("mean", sum(int(r["temp"]) for r in rows) / len(rows))\nprint("careful", file=sys.stderr)\nprint("done")'],
  ['rich', [
    'class Chart:',
    '    def _repr_svg_(self): return \'<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>\'',
    '    def _repr_png_(self): return b"\\x89PNG"',
    '    def _repr_json_(self): return {"rows": len(rows)}',
    'class Table:',
    '    def _repr_html_(self): return "<table><tr><td>Oslo</td></tr></table>"',
    'display(Chart())',
    'Table()',
  ].join('\n')],
  ['error', 'def walk(n):\n    return 1 / n\nwalk(0)'],
  ['after-error', 'rows[1]["city"]'],
  ['exit', 'raise SystemExit(3)'],
  ['input', 'input("name? ")'],
  ['random', 'random.random()'],
  ['silent', '42;'],
]

async function runKernel(cas, python, stdin, intentId = 'a'.repeat(64), env = {}) {
  const { output } = await executeWasiProcV3({
    cas, partition: 'public', context: {},
    inputs: { args: [...KERNEL_ARGS], stdin, intentId, timeMs: 1_765_720_000_000, env },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: python.ref,
      packages: { python3: python.ref }, maxMemoryBytes: 64 * 1024 * 1024,
      maxFuel: precompile ? 1_500_000_000 : 4_000_000_000,
    },
  })
  return output
}

test('the kernel driver runs cells on CPython WASI and answers with nbformat outputs', {
  timeout: 240000,
  skip: file ? false : 'Set CPYTHON_WASI_ZIP to the pinned CPython WASI release archive',
}, async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 128 * 1024 * 1024 })
  const python = await putCPythonWasiPackage(cas, { archive: await readFile(file), precompile })
  const stdin = cells.map(([cell, source], i) => encodeKernelRequest({ id: 'r' + i, cell, source })).join('') + 'not json\n'
  const output = await runKernel(cas, python, stdin)
  assert.equal(output.exitCode, 0, JSON.stringify(output).slice(-2000))
  const frames = parseKernelFrames(output.stdout)
  assert.deepEqual(frames[0], { type: 'ready', implementation: 'python', python: CPYTHON_WASI.version, execution_count: 0 },
    'without IPython mounted, the standard library runs the cells')
  // Each reply, read as the Desktop reads a kernel that waits for its next line.
  const reply = i => kernelReply({ status: 'waiting', waitReason: 'stdin', stdoutDelta: output.stdout }, 'r' + i)
  const [setup, stream, rich, error, after, exit, input, random, silent] = cells.map((_, i) => reply(i))
  assert.deepEqual(setup.outputs, [{ output_type: 'execute_result', execution_count: 1, data: { 'text/plain': '2' }, metadata: {} }])
  assert.deepEqual(stream.outputs, [
    { output_type: 'stream', name: 'stdout', text: 'mean 11.5\n' },
    { output_type: 'stream', name: 'stderr', text: 'careful\n' },
    { output_type: 'stream', name: 'stdout', text: 'done\n' },
  ], 'streams keep the order the cell wrote them in')
  assert.deepEqual(rich.outputs.map(out => [out.output_type, Object.keys(out.data).sort()]), [
    ['display_data', ['application/json', 'image/png', 'image/svg+xml', 'text/plain']],
    ['execute_result', ['text/html', 'text/plain']],
  ])
  assert.equal(rich.outputs[0].data['image/png'], 'iVBORw==')
  assert.deepEqual(rich.outputs[0].data['application/json'], { rows: 2 })
  assert.equal(rich.executionCount, 3)
  assert.equal(error.status, 'error')
  assert.deepEqual([error.ename, error.evalue], ['ZeroDivisionError', 'division by zero'])
  const traceback = error.outputs.at(-1).traceback.join('\n')
  assert.match(traceback, /File "<cell \[4\]>", line 3/u)
  assert.match(traceback, /in walk\n {4}return 1 \/ n/u, 'the traceback shows the cell\'s own lines')
  assert.doesNotMatch(traceback, /chronolog_kernel/u, 'the driver\'s frames are not shown')
  assert.deepEqual(after.outputs[0].data, { 'text/plain': "'Rome'" }, 'state survives a failed cell')
  assert.deepEqual([exit.status, exit.ename], ['error', 'SystemExit'], 'SystemExit ends the cell, not the kernel')
  assert.match(input.evalue, /input\(\) cannot wait inside a cell/u)
  assert.match(random.outputs[0].data['text/plain'], /^0\.\d+$/u)
  assert.deepEqual([silent.executionCount, silent.outputs], [9, []], 'a trailing semicolon hides the result')
  assert.equal(frames.at(-1).type, 'refused')
  // Re-execution: the same operation gives the same outputs; another operation
  // draws other random numbers.
  assert.equal((await runKernel(cas, python, stdin)).stdout, output.stdout)
  const other = await runKernel(cas, python, stdin, 'b'.repeat(64))
  assert.notDeepEqual(kernelReply({ status: 'waiting', waitReason: 'stdin', stdoutDelta: other.stdout }, 'r7').outputs, random.outputs)
})

// IPython 9 and its pure dependencies, as tests/cpython.test.mjs pins them.
const IPYTHON_LIBS = ['asttokens', 'decorator', 'executing', 'ipython', 'ipython-pygments-lexers',
  'matplotlib-inline', 'prompt-toolkit', 'pure-eval', 'pygments', 'stack-data', 'traitlets', 'wcwidth']

test('with IPython mounted the kernel runs cells in an InteractiveShell', {
  timeout: 240000,
  skip: process.env.CHRONOLOG_PYTHON_LIBS !== '1' && 'set CHRONOLOG_PYTHON_LIBS=1, CHRONOLOG_WHEEL_CACHE and install Python 3.13',
}, async () => {
  const { ENV_MANIFEST_FORMAT, lockEnv } = await import('../packages/wasm-os/src/env.mjs')
  const { pythonPackages } = await import('../packages/wasm-os/src/python-libs.mjs')
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 256 * 1024 * 1024 })
  const fetchFn = async url => {
    if (url === CPYTHON_WASI.url && file) return new Response(await readFile(file))
    if (process.env.CHRONOLOG_WHEEL_CACHE)
      return new Response(await readFile(process.env.CHRONOLOG_WHEEL_CACHE + '/' + new URL(url).pathname.split('/').at(-1)))
    return fetch(url)
  }
  const lock = await lockEnv({ format: ENV_MANIFEST_FORMAT, runtime: 'wasm-os', packages: {
    python3: 'cpython:' + CPYTHON_WASI.version,
    ...Object.fromEntries(IPYTHON_LIBS.map(name => [name, pythonPackages[name]])),
  } }, { cas, fetchFn, cpython: { precompile: true } })
  const packages = Object.fromEntries(Object.entries(lock.packages).map(([name, pkg]) => [name, pkg.ref]))
  const requests = [
    ['a', 'x = 6*7\nx'],
    ['b', 'from IPython.display import HTML, display\ndisplay(HTML("<b>hi</b>"))\nprint("out")\nx + 1'],
    ['c', '%timeit -n2 -r1 sum(range(10))'],
    ['d', '1/0'],
  ]
  const { output } = await executeWasiProcV3({
    cas, partition: 'public', context: {},
    inputs: { args: [...KERNEL_ARGS], intentId: 'a'.repeat(64), timeMs: 1_765_720_000_000, env: { HOME: '/tmp', NO_COLOR: '1' },
      stdin: requests.map(([cell, source], i) => encodeKernelRequest({ id: 'r' + i, cell, source })).join('') },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: packages.python3,
      packages, maxMemoryBytes: 128 * 1024 * 1024, maxFuel: 12_000_000_000,
    },
  })
  assert.equal(output.exitCode, 0, JSON.stringify(output).slice(-2000))
  assert.equal(parseKernelFrames(output.stdout)[0].implementation, 'ipython')
  const reply = i => kernelReply({ status: 'waiting', waitReason: 'stdin', stdoutDelta: output.stdout }, 'r' + i)
  assert.equal(reply(0).outputs[0].data['text/plain'], '42')
  assert.deepEqual(reply(1).outputs.map(out => out.output_type === 'stream' ? out.text : out.data['text/html'] ?? out.data['text/plain']),
    ['<b>hi</b>', 'out\n', '43'], 'display, print and the result keep their order')
  assert.match(reply(2).outputs[0].text, /per loop/u)
  assert.equal(reply(3).ename, 'ZeroDivisionError')
  assert.ok(reply(3).outputs.at(-1).traceback.length > 1)
})

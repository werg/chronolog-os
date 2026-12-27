// SPDX-License-Identifier: MIT
// The notebook kernel driver on the image's CPython 3.13 (the committed python.json), with all
// requests on stdin at once. The JS side reads every reply with the same
// parser the Desktop uses. Forks and stale runs: tests/notebook-kernel.test.ts.
import assert from 'node:assert/strict'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROCESSES_V1 } from '@chronolog/materializer'
import { KERNEL_ARGS, createKernelSession, encodeKernelRequest, kernelReply, parseKernelFrames, procTreeKernelTransport, type KernelName, type KernelReply } from '../packages/wasm-os/src/notebook-kernel.ts'
import type { OsApp, OsConfig } from '../packages/wasm-os/src/shapes.ts'
import { imagePythonPackages, openJobOs, pythonJobProgram } from './job-helpers.ts'
import { PYTHON_FUEL, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.ts'
import { createHash } from 'node:crypto'
import { kernelRunOf, replyText } from '../packages/wasm-os/src/kernel-runs.ts'
import { present } from './present.ts'

/** The CPython release the image was built from (its python.json). */
const imagePythonVersion = () => JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8')).python.version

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

async function runKernel(cas: Parameters<typeof executeWasiProcV3>[0]['cas'], python3: string, stdin: string, intentId = 'a'.repeat(64), env: Record<string, string> = {}) {
  const { output } = (await executeWasiProcV3({
    cas, partition: 'public', context: {},
    inputs: { args: [...KERNEL_ARGS], stdin, intentId, timeMs: 1_765_720_000_000, env },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: python3,
      packages: { python3 }, maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 1_500_000_000,
    },
  }) as unknown as { output: { exitCode: number, stdout: string, [key: string]: unknown } })
  return output
}

test('the kernel driver runs cells on the image\'s CPython and answers with nbformat outputs', {
  timeout: 240000,
}, async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 128 * 1024 * 1024 }) as unknown as Parameters<typeof executeWasiProcV3>[0]['cas']
  // Only /pkg/python3: the image's libraries (IPython among them) are not mounted.
  const python = present((await imagePythonPackages(cas as unknown as Parameters<typeof imagePythonPackages>[0])).python3)
  const stdin = cells.map(([cell, source], i) => encodeKernelRequest({ id: 'r' + i, cell: present(cell), source: present(source) })).join('') + 'not json\n'
  const output = await runKernel(cas, python, stdin)
  assert.equal(output.exitCode, 0, JSON.stringify(output).slice(-2000))
  const frames = parseKernelFrames(output.stdout)
  assert.deepEqual(frames[0], { type: 'ready', implementation: 'python', python: imagePythonVersion(), execution_count: 0 },
    'without IPython mounted, the standard library runs the cells')
  // Each reply, read as the Desktop reads a kernel that waits for its next line.
  const reply = (i: number) => present(kernelReply({ status: 'waiting', waitReason: 'stdin', stdoutDelta: output.stdout }, 'r' + i))
  const [setup, stream, rich, error, after, exit, input, random, silent] = cells.map((_, i) => reply(i))
  assert.deepEqual(present(setup).outputs, [{ output_type: 'execute_result', execution_count: 1, data: { 'text/plain': '2' }, metadata: {} }])
  assert.deepEqual(present(stream).outputs, [
    { output_type: 'stream', name: 'stdout', text: 'mean 11.5\n' },
    { output_type: 'stream', name: 'stderr', text: 'careful\n' },
    { output_type: 'stream', name: 'stdout', text: 'done\n' },
  ], 'streams keep the order the cell wrote them in')
  const richVal = present(rich)
  assert.deepEqual(richVal.outputs.map(out => [out.output_type, Object.keys(present(out.data)).sort()]), [
    ['display_data', ['application/json', 'image/png', 'image/svg+xml', 'text/plain']],
    ['execute_result', ['text/html', 'text/plain']],
  ])
  assert.equal(present(present(richVal.outputs[0]).data)['image/png'], 'iVBORw==')
  assert.deepEqual(present(present(richVal.outputs[0]).data)['application/json'], { rows: 2 })
  assert.equal(richVal.executionCount, 3)
  const errorVal = present(error)
  assert.equal(errorVal.status, 'error')
  assert.deepEqual([errorVal.ename, errorVal.evalue], ['ZeroDivisionError', 'division by zero'])
  const traceback = present(present(errorVal.outputs.at(-1)).traceback).join('\n')
  assert.match(traceback, /File "<cell \[4\]>", line 3/u)
  assert.match(traceback, /in walk\n {4}return 1 \/ n/u, 'the traceback shows the cell\'s own lines')
  assert.doesNotMatch(traceback, /chronolog_kernel/u, 'the driver\'s frames are not shown')
  assert.deepEqual(present(present(after).outputs[0]).data, { 'text/plain': "'Rome'" }, 'state survives a failed cell')
  const exitVal = present(exit)
  assert.deepEqual([exitVal.status, exitVal.ename], ['error', 'SystemExit'], 'SystemExit ends the cell, not the kernel')
  assert.match(present(present(input).evalue), /input\(\) cannot wait inside a cell/u)
  const randomVal = present(random)
  assert.match((present(present(randomVal.outputs[0]).data)['text/plain'] as string), /^0\.\d+$/u)
  const silentVal = present(silent)
  assert.deepEqual([silentVal.executionCount, silentVal.outputs], [9, []], 'a trailing semicolon hides the result')
  assert.equal(present(frames.at(-1)).type, 'refused')
  // Re-execution: the same operation gives the same outputs; another operation
  // draws other random numbers.
  assert.equal((await runKernel(cas, python, stdin)).stdout, output.stdout)
  const other = await runKernel(cas, python, stdin, 'b'.repeat(64))
  assert.notDeepEqual(kernelReply({ status: 'waiting', waitReason: 'stdin', stdoutDelta: other.stdout }, 'r7').outputs, randomVal.outputs)
})

test('with the image\'s libraries mounted the kernel runs cells in an InteractiveShell', {
  timeout: 240000,
}, async () => {
  // each vendored package declares its own copy of the store class
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 256 * 1024 * 1024 }) as unknown as Parameters<typeof executeWasiProcV3>[0]['cas']
  const packages = await imagePythonPackages(cas as unknown as Parameters<typeof imagePythonPackages>[0])
  const requests = [
    ['a', 'x = 6*7\nx'],
    ['b', 'from IPython.display import HTML, display\ndisplay(HTML("<b>hi</b>"))\nprint("out")\nx + 1'],
    ['c', '%timeit -n2 -r1 sum(range(10))'],
    ['d', '1/0'],
  ]
  const { output } = (await executeWasiProcV3({
    cas, partition: 'public', context: {},
    inputs: { args: [...KERNEL_ARGS], intentId: 'a'.repeat(64), timeMs: 1_765_720_000_000, env: { HOME: '/tmp', NO_COLOR: '1' },
      stdin: requests.map(([cell, source], i) => encodeKernelRequest({ id: 'r' + i, cell: present(cell), source: present(source) })).join('') },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: present(packages.python3), processes: WASI_PROC_V3_PROCESSES_V1,
      packages, maxMemoryBytes: 128 * 1024 * 1024, maxFuel: 12_000_000_000,
    },
  }) as unknown as { output: { exitCode: number, stdout: string, [key: string]: unknown } })
  assert.equal(output.exitCode, 0, JSON.stringify(output).slice(-2000))
  assert.equal(present(parseKernelFrames(output.stdout)[0]).implementation, 'ipython')
  const reply = (i: number) => present(kernelReply({ status: 'waiting', waitReason: 'stdin', stdoutDelta: output.stdout }, 'r' + i))
  assert.equal(present(present(reply(0).outputs[0]).data)['text/plain'], '42')
  assert.deepEqual(reply(1).outputs.map(out => out.output_type === 'stream' ? out.text : present(out.data)['text/html'] ?? present(out.data)['text/plain']),
    ['<b>hi</b>', 'out\n', '43'], 'display, print and the result keep their order')
  assert.match((present(reply(2).outputs[0]).text as string), /per loop/u)
  assert.equal(reply(3).ename, 'ZeroDivisionError')
  assert.ok(present(present(reply(3).outputs.at(-1)).traceback).length > 1)
})

test('two peers collaboratively share and continue a real CPython notebook kernel across yielded multi-quantum steps', {
  timeout: 240000,
}, async t => {
  const QUANTUM_FUEL = 100_000_000
  const g = await openJobOs(t, async cas => {
    const packages = await imagePythonPackages(cas as unknown as Parameters<typeof imagePythonPackages>[0])
    const descriptor = await putJobProgram(cas, pythonJobProgram(), { packages: { python3: present(packages.python3) }, maxFuel: PYTHON_FUEL })
    return { python: { descriptor, maxFuel: PYTHON_FUEL } }
  })
  assert.ok(g.app.session.authority)

  const osCfg = present(g.app.session.authority.latest().registers.bindings.get('os/dev')).config as OsConfig
  const pyJob = present(present(osCfg.jobs).python)
  const descriptorRef = typeof pyJob === 'string' ? pyJob : pyJob.descriptor
  const makeKernel = (app: OsApp, win: string) => createKernelSession({
    transport: procTreeKernelTransport(app, { simulate: input => app.simulate!(input) }),
    window: win, descriptorRef, cellFuel: PYTHON_FUEL, quantumFuel: QUANTUM_FUEL,
  })
  const text = (reply: KernelReply | null | undefined) => (reply?.outputs ?? []).map(out => {
    if (out.output_type === 'stream') return out.text
    if (out.output_type === 'error') return `${out.ename}: ${out.evalue}`
    return String(out.data?.['text/plain'] ?? '')
  }).join('')

  // Peer A spawns the shared CPython kernel and sets state
  const peerA = makeKernel(g.app, 'shared-nb')
  const first = await peerA.execute({ cell: 'c1', source: 'x = 40\nx', requestId: 'run-c1' })
  assert.ok(first.reply)
  assert.equal(text(first.reply), '40')
  // The process tree records the run: its signer, and the digest of the reply the cell shows
  const recorded = present(kernelRunOf(await g.app.query('procs', { query: 'get', arguments: { pid: first.kernel.pid } }), 'run-c1'))
  const sha = (input: string) => createHash('sha256').update(input).digest('hex')
  assert.deepEqual([recorded?.cell, recorded?.source, recorded?.reply], ['c1', sha('x = 40\nx'), sha(replyText(first.reply.outputs))],
    "the real process tree records the run's source and reply")
  assert.equal(typeof recorded.fact, 'string', 'and the fact that delivered it')

  // Peer A kicks off a multi-quantum loop that yields after its first quantum
  const kicked = await peerA.execute({
    named: first.kernel,
    cell: 'c2',
    source: 'acc = 0\nfor i in range(2000000):\n    acc += i\nx = x + 2\nx',
    maxQuanta: 16,
    yieldAfterFirst: true,
  })
  assert.equal(kicked.yielded, true, 'the long real CPython loop must yield cleanly on quantumFuel')
  // Peer B (separate session & store) catches up and continues Peer A's exact CPython checkpoint
  const peerBApp = await g.open({ policy: { mode: 'execute' }, attest: 'all' })
  await peerBApp.caughtUp()
  const peerB = makeKernel(peerBApp, 'shared-nb')
  const cont = await peerB.continueRun({ pid: kicked.kernel.pid, requestId: kicked.requestId, cell: 'c2', maxQuanta: 16 })
  assert.ok(cont.steps >= 1, 'Peer B cooperatively stepped the real CPython kernel')
  assert.equal(text(cont.reply), '42')

  // Peer B continues on the exact same live CPython kernel, inheriting Peer A's variables
  const third = await peerB.execute({ named: cont.kernel as KernelName, cell: 'c3', source: 'x + 8' })
  assert.equal(text(third.reply), '50', 'Peer B inherits Peer A heap state from the shared CPython checkpoint')

  // A reply longer than a step's output (a plot) shows whole (notebook-long-reply.test.ts)
  const plot = await peerB.execute({ named: third.kernel, cell: 'c4',
    source: "class Plot:\n    def _repr_html_(self): return 'x' * 150_000\nPlot()" })
  assert.equal(present(present(plot.reply).outputs[0]).data?.['text/html'], 'x'.repeat(150_000))
})

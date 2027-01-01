// SPDX-License-Identifier: MIT
// The Notebook's plots, %pip progress, points in time and published pages: plots move to the
// shared drive by sha256 and come back only as they were; a cell's progress is what the kernel
// itself reported; "as of" names a state between cells; a published page runs nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  KERNEL_PROTOCOL, createKernelSession, kernelPending, kernelPointAt, kernelProgress, kernelReply, summarizeProgress,
  type KernelError, type KernelProc, type KernelTransport, type KernelUpdate,
} from '../packages/wasm-os/src/notebook-kernel.ts'
import { INLINE_OUTPUT_BYTES, OUTPUT_FILES, externalizeOutputs, inlineOutputs, outputFiles, outputValue, type NotebookOutput } from '../packages/wasm-os/src/notebook-outputs.ts'
import type { ProcHalt, ProcWaitReason } from '../packages/wasm-os/src/shapes.ts'
import { notebookPageHtml, PUBLISHED_POLICY } from '../scripts/desktop-apps/notebook-publish.ts'
import { imagePython } from './image-python.ts'
import { present } from './present.ts'

const MARK = '\x1e' + KERNEL_PROTOCOL + ' '
const frame = (value: unknown) => MARK + JSON.stringify(value) + '\n'
const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const root = (n: number) => 'cas:sha256-' + sha(String(n))

test('a large plot moves to the drive by its sha256 and comes back only as it was', async () => {
  const png = randomBytes(INLINE_OUTPUT_BYTES)
  const svg = '<svg xmlns="http://www.w3.org/2000/svg">' + '<g/>'.repeat(3000) + '</svg>'
  const outputs = [
    { output_type: 'stream', name: 'stdout', text: 'drawn\n' },
    { output_type: 'display_data', data: { 'image/png': png.toString('base64'), 'text/plain': '<Figure 1>' }, metadata: { width: 3 } },
    { output_type: 'display_data', data: { 'image/png': png.toString('base64') }, metadata: {} },
    { output_type: 'execute_result', execution_count: 2, data: { 'image/svg+xml': svg, 'text/plain': 'chart' }, metadata: {} },
    { output_type: 'display_data', data: { 'image/png': 'aGk=', 'text/plain': 'tiny' }, metadata: {} },
  ]
  const { outputs: kept, files } = await externalizeOutputs(outputs)
  assert.deepEqual(files.map(file => file.path), [
    `/shared/.notebook-outputs/${sha(png)}.png`, `/shared/.notebook-outputs/${sha(Buffer.from(svg))}.svg`,
  ], 'the same plot twice is one file')
  assert.deepEqual(kept[1], { output_type: 'display_data', data: { 'text/plain': '<Figure 1>' },
    metadata: { width: 3, [OUTPUT_FILES]: { 'image/png': { path: present(files[0]).path, sha256: sha(png), bytes: png.length } } } })
  assert.equal(present(present(kept[2]).data)['text/plain'], 'Image', 'an output keeps a text representation')
  assert.deepEqual(kept[0], outputs[0])
  assert.deepEqual(kept[4], outputs[4], 'a small output stays in the document')
  assert.ok(JSON.stringify(kept).length < 2048, 'the document keeps references, not plots')

  const [mime, ref] = present(outputFiles(present(kept[1]))[0])
  assert.equal(await outputValue(mime, ref, new Uint8Array(png)), png.toString('base64'))
  const tampered = Buffer.from(png)
  tampered[0] = present(tampered[0]) ^ 1
  await assert.rejects(outputValue(mime, ref, new Uint8Array(tampered)), (error: KernelError) => error.code === 'output:mismatch',
    'a stored output that does not match its reference is refused')
  assert.deepEqual(outputFiles({ output_type: 'display_data', data: {}, metadata: { [OUTPUT_FILES]: { 'image/png': { ...ref, path: '/shared/../x' } } } } as NotebookOutput), [], 'a path stays on the drive')

  const drive = new Map(files.map(file => [file.path, file.bytes]))
  assert.deepEqual(await inlineOutputs(kept, async path => drive.get(path) ?? null), outputs.map(output =>
    output === outputs[2] ? { ...output, data: { ...output.data, 'text/plain': 'Image' } } : output), 'an export carries the plots again')
  const partial = await inlineOutputs(kept, async () => null)
  assert.deepEqual(outputFiles(partial[1]).map(([name]) => name), ['image/png'], 'a file that cannot be read stays a reference')
})

test('an output that is no base64 stays in the document, and a fetched address may be no good URL', async () => {
  const outputs = [{ output_type: 'display_data', data: { 'image/png': '!'.repeat(INLINE_OUTPUT_BYTES * 2), 'text/plain': 'broken' }, metadata: {} }]
  assert.deepEqual(await externalizeOutputs(outputs), { outputs, files: [] })
  const events = [{ event: 'fetch', url: 'https://e.test/100%.whl' }, { event: 'fetched', url: 'https://e.test/100%.whl', bytes: 3 }]
  assert.deepEqual(summarizeProgress(events as Parameters<typeof summarizeProgress>[0]).wheels, [{ file: '100%.whl', bytes: 3 }])
})

test('a cell\'s progress is the requests the kernel reported, and the reply is still its last frame', async () => {
  const id = 'r1'
  const proc = (stdout: string, waitReason: ProcWaitReason): KernelProc => ({ status: 'waiting', waitReason, step: 3, stdout, stdoutDelta: stdout })
  const fetch = (url: string) => frame({ type: 'progress', id, cell: 'c', event: 'fetch', url })
  const fetched = (url: string, bytes: number) => frame({ type: 'progress', id, cell: 'c', event: 'fetched', url, status: 200, bytes })
  const index = 'https://pypi.org/simple/tinyhello/'
  const wheel = 'https://files.pythonhosted.org/packages/x/tinyhello-1.0-py3-none-any.whl#sha256=ab'
  const waiting = proc(fetch(index) + fetched(index, 512) + fetch(wheel) + frame({ type: 'progress', id: 'other', event: 'fetch', url: 'x' }), 'http:2')
  assert.deepEqual(kernelProgress(waiting, id).map(event => event.event), ['fetch', 'fetched', 'fetch'], 'only this run\'s frames')
  assert.deepEqual(summarizeProgress(kernelProgress(waiting, id)),
    { requests: 2, wheels: [], bytes: 512, waiting: 'tinyhello-1.0-py3-none-any.whl', failed: [] })

  const reply = { type: 'execute_reply', id, cell: 'c', status: 'ok', execution_count: 4,
    outputs: [{ output_type: 'stream', name: 'stdout', text: 'Successfully installed tinyhello-1.0\n' }] }
  const done = proc(waiting.stdout + fetched(wheel, 2048) + frame(reply), 'stdin')
  done.stdoutDelta = fetched(wheel, 2048) + frame(reply)
  assert.equal(present(kernelReply(done, id)).executionCount, 4)
  const summary = summarizeProgress(kernelProgress(done, id))
  assert.deepEqual(summary.wheels, [{ file: 'tinyhello-1.0-py3-none-any.whl', bytes: 2048 }])
  // The session reports each new step while the cell waits for its receipts, then the summary.
  const heard: (string | number | null)[][] = []
  const transport: KernelTransport = {
    get: async () => ({ status: 'waiting', waitReason: 'stdin', step: 2, checkpointRoot: root(2), incarnation: 1, stdout: '' }),
    async apply(_updates: KernelUpdate[], { check }) { const after = { ...waiting, pid: 'k' }; check({ k: after }); return { k: after } },
    async settled(_pid, { onStep, fromStep } = {}) {
      assert.equal(fromStep, 3)
      onStep?.({ ...waiting, step: 4, stdout: waiting.stdout + fetched(wheel, 2048) })
      onStep?.({ ...done, step: 5 })
      return { ...done, step: 5 }
    },
  }
  const session = createKernelSession({ transport, window: 'w', descriptorRef: 'cas:sha256-' + 'a'.repeat(64), newId: () => id })
  const named = { pid: 'k', window: 'w', step: 2, checkpointRoot: root(2), incarnation: 1 }
  const result = await session.execute({ named, cell: 'c', source: '%pip install tinyhello', requestId: id,
    onProgress: progress => heard.push([(progress as Extract<typeof progress, { requests: unknown }>).requests, (progress as Extract<typeof progress, { requests: unknown }>).wheels.length, (progress as Extract<typeof progress, { requests: unknown }>).waiting]) })
  assert.ok(result.fetches)
  assert.deepEqual(heard, [[2, 0, 'tinyhello-1.0-py3-none-any.whl'], [2, 1, null]], 'once per step that reported something new')
  assert.deepEqual(result.fetches.wheels, summary.wheels)
})

test('a cell whose processes have more to do is committed and answered by the step that finishes it', async () => {
  // Yielded by a step that used the cell's whole budget, it is not on its way (refused as kernel:budget)
  const halt: Required<ProcHalt> = { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 1000, quantumFuel: 1000, onSuspend: 'checkpoint' }
  assert.equal(kernelPending({ status: 'yielded', waitReason: 'quantum', halt, fuelUsed: '12' }), true)
  assert.equal(kernelPending({ status: 'yielded', waitReason: 'quantum', halt, fuelUsed: '1000' }), false)
  const id = 'r1'
  const reply = frame({ type: 'execute_reply', id, cell: 'c', status: 'ok', execution_count: 2,
    outputs: [{ output_type: 'stream', name: 'stdout', text: 'a.txt\n' }] })
  const waiting: KernelProc = { pid: 'k', status: 'yielded', waitReason: 'quantum', step: 3, stdout: '', stdoutDelta: '' }
  const settledCalls: [string, unknown][] = []
  const transport: KernelTransport = {
    get: async () => ({ pid: 'k', status: 'waiting', waitReason: 'stdin', step: 2, checkpointRoot: root(2), incarnation: 1, stdout: '' }),
    async apply(_updates: KernelUpdate[], { check }) { check({ k: waiting }); return { k: waiting } },
    async settled(pid, options) {
      settledCalls.push([pid, options?.fromStep])
      return { pid: 'k', status: 'waiting', waitReason: 'stdin', step: 6, checkpointRoot: root(6), incarnation: 1, stdout: reply, stdoutDelta: reply }
    },
  }
  const session = createKernelSession({ transport, window: 'w', descriptorRef: 'cas:sha256-' + 'a'.repeat(64), newId: () => id })
  const result = await session.execute({ named: { pid: 'k', window: 'w', step: 2, checkpointRoot: root(2), incarnation: 1 },
    cell: 'c', source: 'import subprocess; print(subprocess.run(["ls"], capture_output=True).stdout.decode())', requestId: id })
  assert.deepEqual(settledCalls, [['k', 3]], 'committed, then it waits for the processes to finish')
  assert.equal(result.reply?.executionCount, 2)
  assert.equal(result.kernel.step, 6)
  const { settled: _settled, ...without } = transport
  await assert.rejects(createKernelSession({ transport: without, window: 'w', descriptorRef: 'cas:sha256-' + 'a'.repeat(64), newId: () => id })
    .execute({ named: { pid: 'k', window: 'w', step: 2, checkpointRoot: root(2), incarnation: 1 }, cell: 'c', source: 'x', requestId: id }),
  (error: KernelError) => error.code === 'kernel:http', 'a transport that cannot wait says so')
})

test('as of a time names the last state between cells, never a cell waiting mid-way', () => {
  const ready = frame({ type: 'ready', implementation: 'ipython', python: '3.13.17' })
  const reply = (n: number) => frame({ type: 'execute_reply', id: 'r' + n, cell: 'c', status: 'ok', execution_count: n, outputs: [] })
  const waitingFetch = frame({ type: 'progress', id: 'r3', event: 'fetch', url: 'https://pypi.org/simple/x/' })
  const proc = { pid: 'k', incarnation: 2, step: 5, stepHistory: [
    { step: 1, timeMs: 1000, checkpointRoot: root(1), stdout: ready },
    { step: 2, timeMs: 2000, checkpointRoot: root(2), stdout: ready + reply(1) },
    { step: 3, timeMs: 3000, checkpointRoot: root(3), stdout: ready + reply(1) + waitingFetch },
    { step: 4, timeMs: 4000, checkpointRoot: root(4), stdout: ready + reply(1) + waitingFetch + reply(3) },
    { step: 5, timeMs: 5000, checkpointRoot: null, stdout: ready + reply(1) + waitingFetch + reply(3) },
  ] }
  assert.deepEqual(kernelPointAt(proc, 3500), { pid: 'k', incarnation: 2, step: 2, checkpointRoot: root(2), timeMs: 2000 },
    'a step that waits for a receipt is mid-cell')
  assert.equal(present(kernelPointAt(proc, 4500)).step, 4)
  assert.equal(present(kernelPointAt(proc, 9000)).step, 4, 'a step without a checkpoint cannot be forked')
  assert.equal(kernelPointAt(proc, 999), null, 'nothing kept that early')
})

test('ending a kernel signs a SIGKILL only when the tree shows it ended, and an ended kernel is left alone', async () => {
  const applied: KernelUpdate[][] = []
  const tree: Record<string, KernelProc> = { 'nb-w-asof-1': { pid: 'nb-w-asof-1', status: 'waiting' }, 'nb-w-asof-2': { pid: 'nb-w-asof-2', status: 'killed' } }
  let kills = true
  const transport: KernelTransport = {
    get: async (pid: string) => tree[pid] ?? null,
    async apply(updates: KernelUpdate[], { check }) {
      const pid = present(updates[0]).input.arguments.pid as string
      check({ [pid]: { ...tree[pid], status: kills ? 'killed' : present(tree[pid]).status } })
      applied.push(updates)
      tree[pid] = { ...tree[pid], status: 'killed' }
      return { [pid]: tree[pid] }
    },
  }
  const session = createKernelSession({ transport, window: 'w-asof', descriptorRef: null })
  kills = false
  await assert.rejects(session.end('nb-w-asof-1'), (error: KernelError) => error.code === 'kernel:end', 'a signal that does not end it is not signed')
  assert.deepEqual(applied, ([] as typeof applied))
  kills = true
  assert.equal(await session.end('nb-w-asof-1'), true)
  assert.deepEqual(applied.map(updates => updates.map(update => [update.command, update.input.arguments])),
    [[['signal', { pid: 'nb-w-asof-1', signal: 'SIGKILL' }]]], 'ending a kernel is a SIGKILL')
  assert.equal(await session.end('nb-w-asof-2'), false, 'already ended')
  assert.equal(await session.end('nb-w-asof-3'), false, 'gone')
  assert.equal(applied.length, 1)
})

test('a published page shows the cells and their outputs and runs nothing', () => {
  const doc = {
    kernel: { pid: 'nb-w-1', step: 7 },
    cells: [
      { id: 'a', cell_type: 'markdown', source: '# Sales <script>x</script>' },
      { id: 'b', cell_type: 'code', source: 'print("<b>")', execution_count: 3,
        run: { by: 'Mallory', pid: 'nb-w-1', request: 'r1', at: Date.UTC(2026, 11, 14, 9, 30) },
        outputs: [
          { output_type: 'stream', name: 'stdout', text: '\x1b[31m<b>\x1b[0m\n' },
          { output_type: 'display_data', data: { 'image/png': 'aGk=', 'text/plain': '<Figure 1>' }, metadata: {} },
          { output_type: 'display_data', data: { 'text/plain': 'gone' }, metadata: { [OUTPUT_FILES]: { 'image/png': {} } } },
          { output_type: 'display_data', data: { 'text/html': '<b onclick="x()">hi</b>' }, metadata: {} },
        ] },
    ],
  }
  const page = notebookPageHtml(doc, { title: 'Sales', publishedAt: Date.UTC(2026, 11, 14, 10, 0), by: 'Ana', signers: { b: 'Ana' },
    markdown: (text: string) => '<p>' + text + '</p>', sanitize: (html: string) => html.replace(/<script>.*?<\/script>/gu, '').replace(/ on\w+="[^"]*"/gu, '') })
  assert.ok(page.includes(`content="${PUBLISHED_POLICY}"`))
  assert.match(PUBLISHED_POLICY, /^default-src 'none';/u)
  assert.doesNotMatch(page, /<script/u, 'nothing on the page runs')
  assert.ok(page.includes('A snapshot published 2026-12-14 10:00 UTC by Ana.'))
  assert.ok(page.includes('kernel process nb-w-1 at state 7'))
  assert.ok(page.includes('[3] · ran by Ana at 2026-12-14 09:30 UTC'), 'the signer the Desktop read from the run\'s record names who ran it')
  assert.doesNotMatch(page, /Mallory/u, 'a name the document claims is not shown')
  assert.ok(page.includes('print(&quot;&lt;b&gt;&quot;)'), 'sources are escaped')
  assert.ok(page.includes('<pre class="stdout">&lt;b&gt;\n</pre>'), 'terminal colors are dropped and text is escaped')
  assert.ok(page.includes('src="data:image/png;base64,aGk="'))
  assert.ok(page.includes('A stored plot that was not available when this page was published.'))
  assert.ok(page.includes('<b>hi</b>'), 'HTML outputs are cleaned as the notebook cleans them')
})

test('the CPython driver reports pip\'s requests at once, draws open figures and names missing libraries', async () => {
  const driver = readFileSync(new URL('../packages/wasm-os/src/chronolog_kernel.py', import.meta.url), 'utf8')
  // Stand-ins for chronolog_pip (its reporter) and matplotlib.pyplot (two open figures).
  const harness = String.raw`
import io, json, sys, types
driver = types.ModuleType('chronolog_kernel')
exec(sys.stdin.read(), driver.__dict__)
pip = types.ModuleType('chronolog_pip')
pip.reporter = None
def report(**event):
    if pip.reporter: pip.reporter(event)
pip.report = report
sys.modules['chronolog_pip'] = pip
pyplot = types.ModuleType('matplotlib.pyplot')
figures = {1: b'PNG-1', 2: b'PNG-2'}
class Figure:
    def __init__(self, n): self.n = n
    def savefig(self, out, format, bbox_inches): out.write(figures[self.n])
pyplot.get_fignums = lambda: sorted(figures)
pyplot.figure = Figure
pyplot.close = lambda which: figures.clear()
out = io.StringIO()
sys.__stdout__ = out
kernel = driver.Kernel()
cell = 'import chronolog_pip, sys\nchronolog_pip.report(event="fetch", url="https://pypi.org/simple/x/")\nprint("after")'
first = driver.handle(kernel, json.dumps({'id': 'r1', 'op': 'execute', 'cell': 'c1', 'source': cell}))
sys.modules['matplotlib.pyplot'] = pyplot
second = driver.handle(kernel, json.dumps({'id': 'r2', 'op': 'execute', 'cell': 'c2', 'source': '1'}))
# This OS has no matplotlib (whatever the host has): the import fails as a missing module does.
class Absent:
    def find_spec(self, name, path=None, target=None):
        if name.split('.')[0] == 'matplotlib':
            raise ModuleNotFoundError("No module named %r" % name, name=name)
for name in [name for name in sys.modules if name.split('.')[0] == 'matplotlib']:
    del sys.modules[name]
sys.meta_path.insert(0, Absent())
third = driver.handle(kernel, json.dumps({'id': 'r3', 'op': 'execute', 'cell': 'c3', 'source': 'import matplotlib'}))
print(json.dumps({'written': out.getvalue(), 'first': first, 'second': second, 'third': third, 'reporter_cleared': pip.reporter is None, 'open': len(figures)}))
`
  const stdout = await imagePython(harness, { stdin: driver })
  const result = JSON.parse(present(stdout.trim().split('\n').at(-1)))
  assert.ok(result.written.startsWith(MARK) && result.written.endsWith('\n') && result.written.split('\n').length === 2,
    'one progress frame, written while the cell ran')
  assert.deepEqual(JSON.parse(result.written.slice(MARK.length)), { event: 'fetch', url: 'https://pypi.org/simple/x/', type: 'progress', id: 'r1', cell: 'c1' })
  assert.equal(result.reporter_cleared, true, 'the reporter belongs to one cell')
  assert.deepEqual(result.first.outputs, [{ output_type: 'stream', name: 'stdout', text: 'after\n' }], 'progress is not a cell output')
  assert.deepEqual(result.second.outputs.filter((item: { output_type: string }) => item.output_type === 'display_data').map((item: { data: unknown }) => item.data),
    [{ 'image/png': Buffer.from('PNG-1').toString('base64'), 'text/plain': '<Figure 1>' },
      { 'image/png': Buffer.from('PNG-2').toString('base64'), 'text/plain': '<Figure 2>' }], 'each open figure, in order')
  assert.equal(result.open, 0, 'and then closed')
  assert.equal(result.third.status, 'error')
  assert.match(result.third.outputs[0].traceback.at(-1), /^matplotlib is not installed in this OS\. Run %pip install matplotlib/u)
})

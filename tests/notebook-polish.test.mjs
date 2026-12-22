// SPDX-License-Identifier: MIT
// The Notebook's plots, %pip progress, points in time and published pages: plots move to the
// shared drive by sha256 and come back only as they were; a cell's progress is what the kernel
// itself reported; "as of" names a state between cells; a published page runs nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  KERNEL_PROTOCOL, createKernelSession, kernelPending, kernelPointAt, kernelProgress, kernelReply, summarizeProgress,
} from '../packages/wasm-os/src/notebook-kernel.mjs'
import { INLINE_OUTPUT_BYTES, OUTPUT_FILES, externalizeOutputs, inlineOutputs, outputFiles, outputValue } from '../packages/wasm-os/src/notebook-outputs.mjs'
import { notebookPageHtml, PUBLISHED_POLICY } from '../scripts/desktop-apps/notebook-publish.mjs'
import { installResult, linkedCell, peerActivityText, progressText } from '../scripts/desktop-apps/notebook-status.mjs'
import { installDesktopBridge } from '../scripts/desktop-apps/bridge.mjs'
import vm from 'node:vm'
import { PREVIEW_HEIGHT, PREVIEW_WIDTH, drawPreview, plotUrl, previewModel } from '../scripts/desktop-apps/notebook-preview.mjs'
import { present } from './present.mjs'

const MARK = '\x1e' + KERNEL_PROTOCOL + ' '
const frame = value => MARK + JSON.stringify(value) + '\n'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const root = n => 'cas:sha256-' + sha(String(n))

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
    metadata: { width: 3, [OUTPUT_FILES]: { 'image/png': { path: files[0].path, sha256: sha(png), bytes: png.length } } } })
  assert.equal(present(kept[2].data)['text/plain'], 'Image', 'an output keeps a text representation')
  assert.deepEqual(kept[0], outputs[0])
  assert.deepEqual(kept[4], outputs[4], 'a small output stays in the document')
  assert.ok(JSON.stringify(kept).length < 2048, 'the document keeps references, not plots')

  const [[mime, ref]] = outputFiles(kept[1])
  assert.equal(await outputValue(mime, ref, new Uint8Array(png)), png.toString('base64'))
  const tampered = Buffer.from(png)
  tampered[0] ^= 1
  await assert.rejects(outputValue(mime, ref, new Uint8Array(tampered)), (/** @type {any} */ error) => error.code === 'output:mismatch',
    'a stored output that does not match its reference is refused')
  assert.deepEqual(outputFiles(/** @type {any} only the metadata */ ({ metadata: { [OUTPUT_FILES]: { 'image/png': { ...ref, path: '/shared/../x' } } } })), [], 'a path stays on the drive')

  const drive = new Map(files.map(file => [file.path, file.bytes]))
  assert.deepEqual(await inlineOutputs(kept, async path => drive.get(path) ?? null), outputs.map(output =>
    output === outputs[2] ? { ...output, data: { ...output.data, 'text/plain': 'Image' } } : output), 'an export carries the plots again')
  const partial = await inlineOutputs(kept, async () => null)
  assert.deepEqual(outputFiles(partial[1]).map(([name]) => name), ['image/png'], 'a file that cannot be read stays a reference')
})

test('a cell\'s progress is the requests the kernel reported, and the reply is still its last frame', async () => {
  const id = 'r1'
  const proc = (stdout, waitReason) => /** @type {any} a partial process */ ({ status: 'waiting', waitReason, step: 3, stdout, stdoutDelta: stdout })
  const fetch = url => frame({ type: 'progress', id, cell: 'c', event: 'fetch', url })
  const fetched = (url, bytes) => frame({ type: 'progress', id, cell: 'c', event: 'fetched', url, status: 200, bytes })
  const index = 'https://pypi.org/simple/tinyhello/'
  const wheel = 'https://files.pythonhosted.org/packages/x/tinyhello-1.0-py3-none-any.whl#sha256=ab'
  const waiting = proc(fetch(index) + fetched(index, 512) + fetch(wheel) + frame({ type: 'progress', id: 'other', event: 'fetch', url: 'x' }), 'http:2')
  assert.deepEqual(kernelProgress(waiting, id).map(event => event.event), ['fetch', 'fetched', 'fetch'], 'only this run\'s frames')
  assert.deepEqual(summarizeProgress(kernelProgress(waiting, id)),
    { requests: 2, wheels: [], bytes: 512, waiting: 'tinyhello-1.0-py3-none-any.whl', failed: [] })
  assert.equal(progressText(summarizeProgress(kernelProgress(waiting, id))),
    'Waiting for the owner\'s browser to fetch tinyhello-1.0-py3-none-any.whl · 512 bytes so far')

  const reply = { type: 'execute_reply', id, cell: 'c', status: 'ok', execution_count: 4,
    outputs: [{ output_type: 'stream', name: 'stdout', text: 'Successfully installed tinyhello-1.0\n' }] }
  const done = proc(waiting.stdout + fetched(wheel, 2048) + frame(reply), 'stdin')
  done.stdoutDelta = fetched(wheel, 2048) + frame(reply)
  assert.equal(kernelReply(done, id).executionCount, 4)
  const summary = summarizeProgress(kernelProgress(done, id))
  assert.deepEqual(summary.wheels, [{ file: 'tinyhello-1.0-py3-none-any.whl', bytes: 2048 }])
  assert.equal(installResult(reply.outputs, summary),
    'Installed tinyhello-1.0. Downloaded 1 wheel (3 KB) through the owner\'s browser.')
  assert.equal(installResult([{ output_type: 'stream', name: 'stdout', text: 'Requirement already satisfied: tinyhello in /x\n' }], null),
    'Already installed: tinyhello.')
  assert.equal(installResult([{ output_type: 'stream', name: 'stdout', text: '42\n' }], null), null, 'an ordinary cell says nothing')

  // The session reports each new step while the cell waits for its receipts, then the summary.
  const heard = []
  const transport = {
    get: async () => ({ status: 'waiting', waitReason: 'stdin', step: 2, checkpointRoot: root(2), incarnation: 1, stdout: '' }),
    async apply(updates, /** @type {{ check?: any }} */ { check }) { const after = { ...waiting, pid: 'k' }; check({ k: after }); return { k: after } },
    async settled(pid, /** @type {{ onStep?: any, fromStep?: any }} */ { onStep, fromStep }) {
      assert.equal(fromStep, 3)
      onStep({ ...waiting, step: 4, stdout: waiting.stdout + fetched(wheel, 2048) })
      onStep({ ...done, step: 5 })
      return { ...done, step: 5 }
    },
  }
  const session = createKernelSession({ transport: /** @type {any} a partial fake */ (transport), window: 'w', descriptorRef: 'cas:sha256-' + 'a'.repeat(64), newId: () => id })
  const named = { pid: 'k', window: 'w', step: 2, checkpointRoot: root(2), incarnation: 1 }
  const result = await session.execute({ named, cell: 'c', source: '%pip install tinyhello', requestId: id,
    onProgress: progress => heard.push([/** @type {Extract<typeof progress, { requests: unknown }>} a fetch report */ (progress).requests, /** @type {Extract<typeof progress, { requests: unknown }>} */ (progress).wheels.length, /** @type {Extract<typeof progress, { requests: unknown }>} */ (progress).waiting]) })
  assert.ok(result.fetches)
  assert.deepEqual(heard, [[2, 0, 'tinyhello-1.0-py3-none-any.whl'], [2, 1, null]], 'once per step that reported something new')
  assert.deepEqual(result.fetches.wheels, summary.wheels)
})

test('a cell whose processes wait on pipes is committed and answered by the step that finishes it', async () => {
  assert.equal(kernelPending({ status: 'waiting', waitReason: 'pipe' }), true)
  assert.equal(kernelPending({ status: 'yielded', waitReason: 'quantum' }), true)
  // Left yielded by a pipe wake (its last step waited on the pipe) it is on its way; yielded by a
  // step that used the cell's whole budget it is not (the cell is refused as kernel:budget)
  const halt = /** @type {any} a partial halt */ ({ mode: 'quantum', quantumFuel: 1000 })
  assert.equal(kernelPending({ status: 'yielded', waitReason: 'quantum', halt, fuelUsed: '12' }), true)
  assert.equal(kernelPending({ status: 'yielded', waitReason: 'quantum', halt, fuelUsed: '1000' }), false)
  assert.equal(kernelPending({ status: 'waiting', waitReason: 'http:3' }), true)
  assert.equal(kernelPending({ status: 'waiting', waitReason: 'stdin' }), false)
  const id = 'r1'
  const reply = frame({ type: 'execute_reply', id, cell: 'c', status: 'ok', execution_count: 2,
    outputs: [{ output_type: 'stream', name: 'stdout', text: 'a.txt\n' }] })
  const waiting = { pid: 'k', status: 'waiting', waitReason: 'pipe', step: 3, stdout: '', stdoutDelta: '' }
  const settledCalls = []
  const transport = {
    get: async () => ({ pid: 'k', status: 'waiting', waitReason: 'stdin', step: 2, checkpointRoot: root(2), incarnation: 1, stdout: '' }),
    async apply(updates, /** @type {{ check?: any }} */ { check }) { check({ k: waiting }); return { k: waiting } },
    async settled(pid, options) {
      settledCalls.push([pid, options.fromStep])
      return { pid: 'k', status: 'waiting', waitReason: 'stdin', step: 6, checkpointRoot: root(6), incarnation: 1, stdout: reply, stdoutDelta: reply }
    },
  }
  const session = createKernelSession({ transport: /** @type {any} a partial fake */ (transport), window: 'w', descriptorRef: 'cas:sha256-' + 'a'.repeat(64), newId: () => id })
  const result = await session.execute({ named: { pid: 'k', window: 'w', step: 2, checkpointRoot: root(2), incarnation: 1 },
    cell: 'c', source: 'import subprocess; print(subprocess.run(["ls"], capture_output=True).stdout.decode())', requestId: id }).catch(error => error)
  assert.equal(result.code, undefined, 'a cell that waits on its processes is not refused')
  assert.deepEqual(settledCalls, [['k', 3]], 'committed, then it waits for the processes to finish')
  assert.equal(result.reply.executionCount, 2)
  assert.equal(result.kernel.step, 6)
  const { settled, ...without } = transport
  await assert.rejects(createKernelSession({ transport: /** @type {any} a partial fake */ (without), window: 'w', descriptorRef: 'cas:sha256-' + 'a'.repeat(64), newId: () => id })
    .execute({ named: { pid: 'k', window: 'w', step: 2, checkpointRoot: root(2), incarnation: 1 }, cell: 'c', source: 'x', requestId: id }),
  (/** @type {any} */ error) => error.code === 'kernel:http', 'a transport that cannot wait says so')
})

test('as of a time names the last state between cells, never a cell waiting mid-way', () => {
  const ready = frame({ type: 'ready', implementation: 'ipython', python: '3.13.17' })
  const reply = n => frame({ type: 'execute_reply', id: 'r' + n, cell: 'c', status: 'ok', execution_count: n, outputs: [] })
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
  const applied = /** @type {{ command: string, input: { arguments: unknown } }[][]} */ ([])
  const tree = { 'nb-w-asof-1': { pid: 'nb-w-asof-1', status: 'waiting' }, 'nb-w-asof-2': { pid: 'nb-w-asof-2', status: 'killed' } }
  let kills = true
  const transport = {
    get: async pid => tree[pid] ?? null,
    async apply(updates, /** @type {{ check?: any }} */ { check }) {
      const pid = updates[0].input.arguments.pid
      check({ [pid]: { ...tree[pid], status: kills ? 'killed' : tree[pid].status } })
      applied.push(updates)
      tree[pid] = { ...tree[pid], status: 'killed' }
      return { [pid]: tree[pid] }
    },
  }
  const session = createKernelSession({ transport, window: 'w-asof', descriptorRef: null })
  kills = false
  await assert.rejects(session.end('nb-w-asof-1'), (/** @type {any} */ error) => error.code === 'kernel:end', 'a signal that does not end it is not signed')
  assert.deepEqual(applied, /** @type {typeof applied} */ ([]))
  kills = true
  assert.equal(await session.end('nb-w-asof-1'), true)
  assert.deepEqual(applied.map(updates => updates.map(update => [update.command, update.input.arguments])),
    [[['signal', { pid: 'nb-w-asof-1', signal: 'SIGKILL' }]]], 'ending a kernel is a SIGKILL')
  assert.equal(await session.end('nb-w-asof-2'), false, 'already ended')
  assert.equal(await session.end('nb-w-asof-3'), false, 'gone')
  assert.equal(applied.length, 1)
})

test('the save picture is the last cell that ran with its output, or its plot', () => {
  const code = (id, count, source, outputs = []) => ({ id, cell_type: 'code', source, execution_count: count, outputs, metadata: {} })
  const stream = text => ({ output_type: 'stream', name: 'stdout', text })
  assert.equal(previewModel({ cells: [code('a', null, 'x = 1'), { id: 'm', cell_type: 'markdown', source: '# t' }] }), null, 'nothing ran: no picture')

  const doc = { cells: [
    code('late', 7, 'for i in range(9):\n  print(i)\n# a\n# b\n# c\n# d', [stream('0\n1\n2\n3\n4\n5\n6\n7\n')]),
    code('early', 3, 'plt.plot([1, 2])', [{ output_type: 'display_data', data: { 'image/png': 'aGk=', 'text/plain': '<Figure 1>' }, metadata: {} }]),
  ] }
  assert.deepEqual(previewModel(doc), { kind: 'cell', count: 7, source: ['for i in range(9):', '  print(i)', '# a', '# b', '# c'],
    output: ['0', '1', '2', '3', '4', '5'], error: false }, 'the highest execution count, not the last cell in the page')
  doc.cells[0].execution_count = 1
  assert.deepEqual(previewModel(doc), { kind: 'plot', count: 3, mime: 'image/png', value: 'aGk=' })
  assert.equal(plotUrl(previewModel(doc)), 'data:image/png;base64,aGk=')

  const sha = 'b'.repeat(64)
  doc.cells[1].outputs = [{ output_type: 'display_data', data: { 'text/plain': '<Figure 1>' },
    metadata: { [OUTPUT_FILES]: { 'image/svg+xml': { path: `/shared/.notebook-outputs/${sha}.svg`, sha256: sha, bytes: 10 } } } }]
  assert.equal(present(previewModel(doc)).kind, 'cell', 'a stored plot this window has not read is shown as its text')
  assert.deepEqual(previewModel(doc, key => key === sha ? '<svg/>' : undefined), { kind: 'plot', count: 3, mime: 'image/svg+xml', value: '<svg/>' })
  doc.cells[1].outputs = [{ output_type: 'error', ename: 'NameError', evalue: "name 'plt' is not defined", traceback: [] }]
  assert.deepEqual(present(previewModel(doc)).output, ["NameError: name 'plt' is not defined"])
  assert.equal(present(previewModel(doc)).error, true)

  // Drawn on any 2D context: here one that records its calls.
  const calls = []
  const context = new Proxy({}, { get: (target, name) => name in target ? target[name] : (...args) => calls.push([name, ...args]),
    set: (target, name, value) => { calls.push([String(name) + '=', value]); return true } })
  drawPreview(context, previewModel(doc))
  assert.deepEqual(calls[1], ['fillRect', 0, 0, PREVIEW_WIDTH, PREVIEW_HEIGHT])
  assert.deepEqual(calls.filter(call => call[0] === 'fillText').map(call => call[1]), ['[3]', 'plt.plot([1, 2])', "NameError: name 'plt' is not defined"])
  assert.ok(calls.some(call => call[0] === 'fillStyle=' && call[1] === '#b3261e'), 'an error is drawn as one')
  calls.length = 0
  drawPreview(context, { kind: 'plot', count: 3, mime: 'image/png', value: 'aGk=' }, /** @type {any} a partial fake image: only its size is read */ ({ width: 640, height: 480 }))
  assert.deepEqual(calls.find(call => call[0] === 'drawImage').slice(2), [54, 26, 277, 208], 'the plot fits, its aspect kept')
})

// The bridge as a Desktop frame runs it (its source text), against a stub document; `port` is the Desktop's end.
function frameBridge(t) {
  const element = tagName => ({ tagName, hidden: false, children: /** @type {unknown[]} */ ([]), attrs: {}, style: {}, getAttribute(k) { return this.attrs[k] ?? null },
    setAttribute(k, v) { this.attrs[k] = String(v) }, append(...nodes) { this.children.push(...nodes) } })
  const document = { title: 'Notebook', readyState: 'complete', documentElement: element('HTML'), head: null, body: element('BODY'),
    querySelector: () => ({}), createElement: element }
  // set when the bridge posts its end of the channel
  /** @type {MessagePort | undefined} */
  let sent
  const window = { name: JSON.stringify({ protocol: 'chronolog-desktop/1', token: 't', branch: 'b', origin: 'https://desk.example', title: 'Notebook' }),
    document, MessageChannel, JSON, String, Error, Map, Set, Uint8Array, Promise, Number, location: { pathname: '/' }, addEventListener() {}, setTimeout, clearTimeout,
    parent: { postMessage(message, origin, ports) { sent = ports[0] } } }
  window.window = window
  vm.runInNewContext(`(${installDesktopBridge})()`, window)
  const port = present(sent)
  const said = []
  port.onmessage = (/** @type {{ data?: any }} */ { data }) => said.push(data)
  // An open port keeps the test process alive, so it closes however the test ends.
  t.after(() => port.close())
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  return { desktop: window.chronologDesktop, port, said, settle }
}

test('a cell link opens at its cell, and a cell asks the Desktop for its link', async t => {
  const cells = [{ id: 'load' }, { id: 'walk' }]
  assert.equal(linkedCell(cells, 'walk'), cells[1])
  assert.equal(linkedCell(cells, 0), cells[0])
  for (const missing of ['nope', 2, -1, 1.5, null]) assert.equal(linkedCell(cells, missing), null)

  const { desktop, port, said, settle } = frameBridge(t)
  const plain = frameBridge(t)
  const asked = []
  port.postMessage({ type: 'reveal', cell: 'walk' })
  await settle()
  assert.deepEqual(said.filter(m => m.type === 'revealed'), [], 'a link that arrives first waits for the app')
  desktop.register({ save: () => new Uint8Array(), restore() {}, reveal: cell => { asked.push(cell); return linkedCell(cells, cell) !== null } })
  await settle()
  port.postMessage({ type: 'reveal', cell: 5 })
  port.postMessage({ type: 'reveal', cell: '../walk' })
  await settle()
  assert.deepEqual(said.filter(m => m.type === 'revealed'), [
    { type: 'revealed', cell: 'walk', found: true }, { type: 'revealed', cell: 5, found: false }, { type: 'revealed', cell: null, found: false },
  ], 'the Desktop hears whether the cell exists')
  assert.deepEqual(asked, ['walk', 5])
  desktop.link('walk')
  desktop.link(1)
  assert.throws(() => desktop.link('a b'), /Invalid link target/u)
  await settle()
  assert.deepEqual(said.filter(m => m.type === 'link'), [{ type: 'link', cell: 'walk' }, { type: 'link', cell: 1 }])

  plain.desktop.register({ save: () => new Uint8Array(), restore() {} })
  plain.port.postMessage({ type: 'reveal', cell: 0 })
  await plain.settle()
  assert.deepEqual(plain.said.filter(m => m.type === 'revealed'), [{ type: 'revealed', cell: 0, found: false }], 'an app that cannot reveal says not found')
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
    markdown: text => '<p>' + text + '</p>', sanitize: html => html.replace(/<script>.*?<\/script>/gu, '').replace(/ on\w+="[^"]*"/gu, '') })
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

test('the CPython driver reports pip\'s requests at once, draws open figures and names missing libraries', () => {
  assert.ok(python(), 'this test runs the driver on the host python3')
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
  const run = spawnSync(present(python()), ['-I', '-c', harness], { input: driver, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  const result = JSON.parse(present(run.stdout.trim().split('\n').at(-1)))
  assert.ok(result.written.startsWith(MARK) && result.written.endsWith('\n') && result.written.split('\n').length === 2,
    'one progress frame, written while the cell ran')
  assert.deepEqual(JSON.parse(result.written.slice(MARK.length)), { event: 'fetch', url: 'https://pypi.org/simple/x/', type: 'progress', id: 'r1', cell: 'c1' })
  assert.equal(result.reporter_cleared, true, 'the reporter belongs to one cell')
  assert.deepEqual(result.first.outputs, [{ output_type: 'stream', name: 'stdout', text: 'after\n' }], 'progress is not a cell output')
  assert.deepEqual(result.second.outputs.filter(item => item.output_type === 'display_data').map(item => item.data),
    [{ 'image/png': Buffer.from('PNG-1').toString('base64'), 'text/plain': '<Figure 1>' },
      { 'image/png': Buffer.from('PNG-2').toString('base64'), 'text/plain': '<Figure 2>' }], 'each open figure, in order')
  assert.equal(result.open, 0, 'and then closed')
  assert.equal(result.third.status, 'error')
  assert.match(result.third.outputs[0].traceback.at(-1), /^matplotlib is not installed in this OS\. Run %pip install matplotlib/u)
})

function python() {
  for (const name of ['python3.13', 'python3']) if (spawnSync(name, ['-c', 'pass']).status === 0) return name
  return null
}

test('a cell shows what its device downloads, and nothing once there is nothing to show', () => {
  const none = { requests: 0, wheels: [], bytes: 0, waiting: null, failed: [] }
  assert.equal(progressText({ ...none, download: { received: 12e6, total: null, fraction: null, text: 'Downloading · 12 MB so far' } }),
    'Downloading · 12 MB so far', 'the download shows while it runs')
  assert.equal(progressText(none), '', 'a finished download leaves no note')
  assert.equal(progressText({ event: 'quantum', steps: 2, maxQuanta: 8 }), 'Computing… step 2 of 8 (checkpointed for peers)')
  assert.match(progressText({ ...none, waiting: 'numpy.whl', waitingForOtherOwner: true }), /kernel owner's browser to fetch numpy\.whl/u)
  assert.equal(peerActivityText({ running: { by: 'Ada', cell: 'c2' } }, [{ id: 'c1' }, { id: 'c2' }]), 'Ada is running cell 2…')
  assert.equal(peerActivityText({ state: 'yielded', step: 7 }), 'paused mid-computation at state 7 — any peer can continue')
  assert.equal(peerActivityText({ state: 'waiting_http', waiting: 'scipy.whl', waitingForOtherOwner: true }), "waiting for kernel owner's browser (scipy.whl)")
})

test('the notebook view imports every preview helper it calls, so the Desktop save picture renders', () => {
  // Regression: preview() called previewModel, plotUrl and drawPreview without importing them,
  // so each save picture threw a ReferenceError inside the sandboxed document.
  const preview = readFileSync(new URL('../scripts/desktop-apps/notebook-preview.mjs', import.meta.url), 'utf8')
  const view = readFileSync(new URL('../scripts/desktop-apps/notebook-view.mjs', import.meta.url), 'utf8')
  const exported = [...preview.matchAll(/^export (?:const|function) (\w+)/gm)].map(match => match[1])
  const line = view.match(/^import \{([^}]*)\} from '\.\/notebook-preview\.mjs'/m)
  const imported = new Set((line?.[1] ?? '').split(',').map(name => name.trim()).filter(Boolean))
  const used = exported.filter(name => new RegExp(`\\b${name}\\b`).test(view.replace(line?.[0] ?? '', '')))
  assert.deepEqual(used.filter(name => !imported.has(name)), [])
  assert.ok(used.includes('previewModel') && used.includes('drawPreview'), 'the view draws its save picture with the shared helpers')
})

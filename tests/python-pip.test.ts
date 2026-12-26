// SPDX-License-Identifier: MIT
// pip on Chronolog OS: the image's pip installs into the user site on the shared drive
// (/mnt/shared/.venv), from the image's wheelhouse (/pkg/wheels) offline and from PyPI through the
// owner's HTTP egress, so `pip list`, `freeze`, `show` and `uninstall` work, the next Python imports
// what it installed, and IPython's %pip runs in process. Wheels for other platforms are refused with
// a message that says why, and so are source-only projects on an image that cannot build them.
//
// The first test runs the committed image's CPython once (no device). The others need the built
// CPython job program: a job and a notebook kernel fetch from a stand-in PyPI whose
// responses become the owner's receipts, and a trusting replica reads the same results.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { ContentAddressedStore, MemoryBytesStore, putTreeDag } from '@chronolog/records'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.ts'
import { PYTHON_FUEL, PYTHON_USER_BASE, pythonEnv, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { createEgressGateway } from '../packages/wasm-os/src/http.ts'
import { createKernelSession, procTreeKernelTransport } from '../packages/wasm-os/src/notebook-kernel.ts'
import { openSandbox } from '../packages/wasm-os/src/sandbox.ts'
import { pythonJobs } from '../scripts/build-job-programs.ts'
import { continuationProgram, imagePythonPackages, openJobOs, osDevConfig } from './job-helpers.ts'
import type { WasiRunOutput } from './helpers.ts'
import type { ProcView } from '../packages/wasm-os/src/shapes.ts'
import { present } from './present.ts'

// --- Fixture wheels: stored zip files with a RECORD, as a build backend writes them. ---
function zip(entries: [string, Uint8Array][]) {
  const local: Buffer[] = [], central: Buffer[] = []
  let offset = 0
  for (const [name, data] of entries) {
    const path = Buffer.from(name), crc = crc32(data)
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x21, 12)
    head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(path.length, 26)
    local.push(head, path, Buffer.from(data))
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x21, 14)
    entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(path.length, 28)
    entry.writeUInt32LE(offset, 42)
    central.push(entry, path)
    offset += 30 + path.length + data.length
  }
  const size = central.reduce((n, b) => n + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...local, ...central, end]))
}
const recordHash = (data: Uint8Array) => 'sha256=' + createHash('sha256').update(data).digest('base64url')
function wheel(name: string, version: string, tag: string): [string, Uint8Array<ArrayBuffer>] {
  const info = `${name}-${version}.dist-info`
  const files: [string, Buffer][] = [
    [`${name}/__init__.py`, Buffer.from(`def hello():\n    return "hello from ${name}"\n`)],
    [`${info}/METADATA`, Buffer.from(`Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`)],
    [`${info}/WHEEL`, Buffer.from(`Wheel-Version: 1.0\nGenerator: chronolog-test\nRoot-Is-Purelib: ${tag.endsWith('-none-any')}\nTag: ${tag}\n`)],
  ]
  const record = files.map(([path, data]) => `${path},${recordHash(data)},${data.length}\n`).join('') + `${info}/RECORD,,\n`
  return [`${name}-${version}-${tag}.whl`, zip([...files, [`${info}/RECORD`, Buffer.from(record)]])]
}
const WASI_TAG = 'cp313-cp313-wasi_0_0_0_wasm32'
const [tinyName, tinyWheel] = wheel('tinyhello', '1.0', 'py3-none-any')

// --- The image's Python: python.json, which ships pip. ---
const gate = { timeout: 900_000 }
const imagePackages = (cas: ContentAddressedStore) => imagePythonPackages(cas as unknown as Parameters<typeof imagePythonPackages>[0])

/** One run of the image's python3 with `packages` mounted; the drive writes are its commands. */
async function python(cas: ContentAddressedStore, packages: Record<string, string>, source: string) {
  const result = await executeWasiProcV3({
    cas: cas as unknown as Parameters<typeof executeWasiProcV3>[0]['cas'], partition: 'public', context: {},
    inputs: { args: ['python3', '-c', source], env: { ...pythonEnv(), UID: '1000', HOME: '/mnt/home/alice' } },
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: present(packages.python3), packages,
      maxMemoryBytes: 256 * 1024 * 1024, maxFuel: PYTHON_FUEL },
  })
  const out = (result.output ?? result) as WasiRunOutput
  return { exitCode: out.exitCode, stdout: out.stdout ?? '', stderr: out.stderr ?? '', commands: out.commands ?? [] }
}

const SITE = `${PYTHON_USER_BASE}/lib/python3.13/site-packages`

test('pip installs the wheelhouse offline into the user site, lists, freezes, shows and uninstalls, and refuses what cannot load here', gate, async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 512 * 1024 * 1024 })
  const packages = await imagePackages(cas)
  const [numName, numWheel] = wheel('fakenum', '1.0', WASI_TAG)
  const [binName, binWheel] = wheel('binonly', '1.0', 'cp313-cp313-manylinux_2_17_x86_64')
  // The wheelhouse: a wasm32-wasi build and a pure wheel. Elsewhere, other platforms' builds.
  // DX12's layout: the wheels with their PEP 658 metadata, the simple/ pages and wheelhouse.json.
  packages.wheels = (await putTreeDag(cas, { [numName]: numWheel, [tinyName]: tinyWheel,
    [`${numName}.metadata`]: 'Metadata-Version: 2.1\nName: fakenum\nVersion: 1.0\n', 'simple/index.html': '<a href="fakenum/">fakenum</a>',
    'simple/fakenum/index.html': `<a href="../../${numName}">${numName}</a>`, 'wheelhouse.json': '{"format":"chronolog-wheelhouse/v1"}' }, 'public')).ref
  packages.elsewhere = (await putTreeDag(cas, { [binName]: binWheel, 'srconly-1.0.tar.gz': new Uint8Array(20) }, 'public')).ref
  const script = `import chronolog_pip as pip, sys
print('install', pip.main(['install', 'fakenum', 'tinyhello']))
import fakenum, tinyhello
print(fakenum.hello(), '|', tinyhello.__file__)
pip.main(['list'])
pip.main(['show', 'tinyhello'])
print('uninstall', pip.main(['uninstall', '-y', 'tinyhello']))
pip.main(['freeze'])
for name in ['binonly', 'srconly']:
    print(name, pip.main(['install', '--no-index', '--find-links', '/pkg/elsewhere', name]))
`
  const run = await python(cas, packages, script)
  assert.equal(run.exitCode, 0, run.stderr)
  const { stdout, stderr } = run
  assert.match(stdout, /^Successfully installed fakenum-1\.0 tinyhello-1\.0$/mu, 'both come from the wheelhouse, with no index asked')
  assert.match(stdout, /^install 0$/mu)
  assert.ok(stdout.includes(`hello from fakenum | ${SITE}/tinyhello/__init__.py`), 'the same process imports what it installed, from the user site')
  for (const line of [/^fakenum +1\.0$/mu, /^tinyhello +1\.0$/mu, /^pip +26\.3\.1$/mu, /^ipython +\d/mu, /^traitlets +\d/mu]) {
    assert.match(stdout, line, 'pip list shows what pip installed and the image libraries, through their dist-info')
  }
  assert.match(stdout, new RegExp(`^Location: ${SITE.replace(/\./gu, '\\.')}$`, 'mu'))
  assert.match(stdout, /^uninstall 0$/mu)
  const frozen = stdout.slice(stdout.indexOf('uninstall 0'))
  assert.match(frozen, /^fakenum==1\.0$/mu, 'freeze lists what is installed')
  assert.doesNotMatch(frozen, /^tinyhello==/mu, 'and not what was uninstalled')
  assert.match(stdout, /^binonly 1$/mu)
  assert.match(stdout, /^srconly 1$/mu)
  assert.match(stderr, /There is no wasm32-wasi build of binonly: its wheels are for other platforms/u)
  // This image cannot build sdists (chronolog_pip.source_builds names why; tests/pip-source-builds.test.ts has each case).
  assert.match(stderr, /srconly has only a source distribution\. Building it (?:makes a compiled module, which this Python cannot load|needs Python's C headers|runs its build backend in a separate process|needs a C compiler)[^\n]*, so only wheels install here\./u)
  assert.ok(run.commands.some(c => c.command === 'writeFile' && c.arguments?.path === '/shared/.venv/lib/python3.13/site-packages/fakenum/__init__.py'),
    'the install is files on the shared drive')
  // The run is a function of its inputs: a replay writes the same files and prints the same.
  const again = await python(cas, packages, script)
  assert.equal(again.stdout, stdout)
  assert.deepEqual(again.commands, run.commands)
})

// --- Through the device: a stand-in PyPI behind the owner's egress gateway. ---
const program = join(PREINSTALLED_DIR, 'jobs/cpython-python3.continuation')
const deviceGate = { timeout: 1_800_000 }
const WHEEL_URL = `https://files.pythonhosted.org/packages/fixture/${tinyName}`
const INDEX_URL = 'https://pypi.org/simple/tinyhello/'
function pypi() {
  const sha = createHash('sha256').update(tinyWheel).digest('hex')
  const routes = {
    [INDEX_URL]: () => new Response(`<!DOCTYPE html><html><body><a href="${WHEEL_URL}#sha256=${sha}">${tinyName}</a></body></html>`,
      { headers: { 'content-type': 'text/html' } }),
    [WHEEL_URL]: () => new Response(tinyWheel, { headers: { 'content-type': 'application/octet-stream' } }),
  }
  const calls: string[] = []
  const fetchFn = async (url: string | URL | Request, _init?: RequestInit) => {
    calls.push(String(url))
    return routes[String(url)]?.() ?? new Response('not found', { status: 404 })
  }
  return Object.assign(fetchFn, { calls })
}

async function pipOs(t: test.TestContext) {
  const g = await openJobOs(t, async cas => {
    const packages = await imagePackages(cas as unknown as ContentAddressedStore)
    const descriptor = await putJobProgram(cas, continuationProgram(program), { packages, maxFuel: PYTHON_FUEL })
    const entries = pythonJobs('unused', 'unused') as Record<string, { argv: string[], env: Record<string, string>, maxFuel: number }>
    const entry = (name: string) => {
      const e = present(entries[name])
      return { descriptor, argv: e.argv, env: e.env, maxFuel: e.maxFuel }
    }
    return { python: entry('python'), pip: entry('pip') }
  })
  const fetchFn = pypi()
  const gateway = createEgressGateway(g.app, { owner: 'alice', watchFiles: false, fetchFn, approve: async () => ('origin' as const) })
  t.after(() => gateway.stop())
  /** The owner's device releasing what waits, as the owner's page does. */
  const release = async () => {
    await gateway.tick()
    await gateway.idle()
    await g.app.sync()
  }
  /** Release requests and run slices until the process `pid` satisfies `done`. */
  const until = async (pid: string, done: (proc: ProcView | null | undefined) => boolean) => {
    for (let round = 0; round < Math.ceil(PYTHON_FUEL / 1_000_000_000) + 32; round++) {
      const proc = await g.proc(pid)
      if (done(proc)) return proc
      // A job runs in slices (os-topic.ts JOB_SLICE_FUEL, 1 G fuel each): a yielded one gets its
      // next slice, and one sleeping until a deadline is woken at it, as the device that shows it
      // does; one that waits for a receipt gets its requests released.
      if (await g.step(pid) === null) await release()
    }
    const { status, waitReason, exitCode, fuelUsed, step, stderr } = await g.proc(pid) ?? {}
    assert.fail(`${pid} did not finish: ${JSON.stringify({ status, waitReason, exitCode, fuelUsed, step, stderr: String(stderr ?? '').slice(-400) })}`)
  }
  return { ...g, fetchFn, gateway, until }
}
const trusting = (g: Awaited<ReturnType<typeof pipOs>>) => g.open({ policy: { mode: 'trust', trustedSigners: new Set([g.identity.id]), threshold: 1 } })

test('pip install in a job fetches from PyPI through the owner\'s receipts; pip list and a new Python see it, and so does a trusting replica', deviceGate, async t => {
  const g = await pipOs(t)
  await g.exec(['pip', 'install', 'tinyhello'], 'pip-1', { operationId: 'exec.pip-1' })
  const installed = present(await g.until('pip-1', proc => proc?.status === 'exited')) as ProcView
  assert.equal(installed.exitCode, 0, installed.stderr)
  assert.match(installed.stdout ?? '', /Successfully installed tinyhello-1\.0/u)
  assert.deepEqual(g.fetchFn.calls, [INDEX_URL, WHEEL_URL], 'the index page, then the wheel; each fetched once, by the owner')
  const site = SITE.replace(/^\/mnt/u, '')
  const source = await g.file(`${site}/tinyhello/__init__.py`)
  assert.equal(source.text, 'def hello():\n    return "hello from tinyhello"\n', 'the wheel is unpacked on the shared drive')

  await g.exec(['pip', 'list'], 'pip-2', { operationId: 'exec.pip-2' })
  const listed = present(await g.until('pip-2', proc => proc?.status === 'exited')) as ProcView
  assert.match(listed.stdout ?? '', /^tinyhello +1\.0\r?$/mu)
  await g.exec(['python', '-c', 'import tinyhello; print(tinyhello.hello())'], 'py-1', { operationId: 'exec.py-1' })
  assert.match(present(await g.until('py-1', proc => proc?.status === 'exited')).stdout as string, /hello from tinyhello/u)

  // The receipts are in the log: a trusting replica reads the same process and files, fetching nothing.
  const truster = await trusting(g)
  t.after(() => truster.close())
  await truster.caughtUp()
  for (const pid of ['pip-1', 'pip-2', 'py-1']) {
    const [mine, theirs] = [await g.proc(pid), await g.proc(pid, truster)]
    assert.equal(theirs.stateRoot, mine.stateRoot, pid)
    assert.equal(theirs.stdout, mine.stdout, pid)
  }
  assert.deepEqual(await g.file(`${site}/tinyhello/__init__.py`, truster), source)
  assert.equal(g.fetchFn.calls.length, 2)
})

test('%pip in a notebook kernel waits for the receipts, the next cell imports it, a fork sees it, and a trusting replica agrees', deviceGate, async t => {
  const g = await pipOs(t)
  const descriptorRef = (present(osDevConfig(g.app).jobs).python as import('../packages/wasm-os/src/shapes.ts').JobSpec).descriptor
  const transport = procTreeKernelTransport(g.app, { simulate: input => g.app.simulate(input) })
  const kernel = (window: string) => createKernelSession({ transport, window, descriptorRef })
  const text = (reply: import('../packages/wasm-os/src/notebook-kernel.ts').KernelReply | null | undefined) => (reply?.outputs ?? []).map(out => {
    if (out.output_type === 'stream') return out.text
    if (out.output_type === 'error') return out.evalue
    return String(out.data?.['text/plain'] ?? '')
  }).join('')
  const notebook = kernel('nb-1')
  // The owner's device releases requests beside the cell, which waits for its receipts.
  // Use the same change-driven gateway as the page. A polling sync can
  // continually queue another sync while the kernel drains its current one.
  g.gateway.start()
  const pip = await notebook.execute({ cell: 'c1', source: '%pip install tinyhello' })
  assert.ok(pip.reply)
  assert.equal(pip.reply.status, 'ok', text(pip.reply))
  assert.match(text(pip.reply), /Successfully installed tinyhello-1\.0/u)
  const imported = await notebook.execute({ named: pip.kernel, cell: 'c2', source: 'import tinyhello\ntinyhello.hello()' })
  assert.equal(text(imported.reply), "'hello from tinyhello'")
  // A fork after the install has it: the files are on the drive, the import is in the kernel's memory.
  const copy = await kernel('nb-2').execute({ named: imported.kernel, cell: 'c3', source: 'tinyhello.hello().upper()' })
  assert.equal(copy.decision, 'fork')
  assert.equal(text(copy.reply), "'HELLO FROM TINYHELLO'")
  const truster = await trusting(g)
  t.after(() => truster.close())
  await truster.caughtUp()
  for (const pid of [imported.kernel.pid, copy.kernel.pid]) {
    const [mine, theirs] = [await g.proc(pid), await g.proc(pid, truster)]
    assert.equal(theirs.stateRoot, mine.stateRoot, pid)
  }
  assert.deepEqual(g.fetchFn.calls, [INDEX_URL, WHEEL_URL], 'fetched once, by the owner; the replica replays the receipts')
})

test('a forked sandbox\'s kernel runs cells, and a cell that waits for HTTP finishes when its receipt is delivered to the fork', { ...deviceGate, timeout: 600_000 }, async t => {
  const g = await pipOs(t)
  const sb = await openSandbox(g.app, { name: 'dev' })
  const fork = await sb.fork()
  const branch = fork.branch
  // The owner's device releasing what waits on the fork, with its own session and approval.
  const gateway = createEgressGateway(g.app, { branch, owner: 'alice', watchFiles: false, fetchFn: g.fetchFn, approve: async () => ('origin' as const) })
  t.after(() => gateway.stop())
  gateway.start()

  const kernel = fork.kernel()
  const plain = await kernel.run('x = 6 * 7\nx')
  assert.ok(plain.reply)
  assert.equal(present(present(plain.reply.outputs[0]).data)['text/plain'], '42')
  const pip = await kernel.run('%pip install tinyhello')
  assert.ok(pip.reply)
  assert.equal(pip.reply.status, 'ok', JSON.stringify(pip.reply))
  assert.deepEqual(g.fetchFn.calls, [INDEX_URL, WHEEL_URL])
  const imported = await kernel.run('import tinyhello\ntinyhello.hello()')
  assert.ok(imported.reply)
  assert.equal(present(present(imported.reply.outputs[0]).data)['text/plain'], "'hello from tinyhello'")
  assert.equal(await g.app.query('procs', { query: 'get', arguments: { pid: kernel.pid } }), null, 'the parent has no such kernel')
})

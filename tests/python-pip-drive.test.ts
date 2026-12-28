// SPDX-License-Identifier: MIT
// %pip install numpy in a notebook kernel of the dynamic interpreter: pip unpacks numpy and
// scipy-openblas32 from the image's wheelhouse (/pkg/wheels, offline) into the shared venv on the
// drive (/mnt/shared/.venv), and the next cell imports numpy, which loads OpenBLAS with dlopen.
// pip links each wheel's files (about a thousand) from the image's unpacked copy, so the step
// stages one drive writeTree whose file list names the image's blobs, far below the step's 64 KiB
// output bound, and pip writes only its own records. A second peer
// that executes the steps itself imports numpy in a kernel of its own, and so does a peer that
// opens the log afresh with an empty store and takes the steps' signed results. Nearest refusal: before the install, the import fails.
//
// The host holds the packages and the builds the interpreter pins, as it holds the OS image: each
// peer takes the builds of the modules it loads (python.json `jobBuilds`) and compiles only one the
// committed image has no build of. The interpreter's job program is the image's too, when the
// image was made from the same interpreter. After a change of either, this test compiles what
// changed, the interpreter once and the modules on every peer.
//
// Needs PYTHON_DYNAMIC_IMAGE and PYTHON_WHEELHOUSE (nix build .#autoport.python.image.dynamic and
// .#autoport.python.wheelhouse), the committed Python libraries (pip, IPython), the Chronolog pin
// with the /dev/chronolog link call and one writeTree for many files (06fdd5f2), and a /tmp in
// resident processes (DX24w), which IPython and pip need.
import test from 'node:test'
import assert from 'node:assert/strict'
import { present } from './present.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ContentAddressedStore, decodeTreeNode, MemoryBytesStore, parseCasRef, putWasiImage } from '@chronolog/peer-session/kernel'
import { librariesPth, PYTHON_LIBRARIES_PTH } from '../packages/wasm-os/src/cpython.ts'
import { PYTHON_FUEL, PYTHON_USER_BASE, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { createKernelSession, procTreeKernelTransport, type KernelReply } from '../packages/wasm-os/src/notebook-kernel.ts'
import type { JobSpec, OsApp } from '../packages/wasm-os/src/shapes.ts'
import { PREINSTALLED_DIR, storeImageBuilds } from '../packages/wasm-os/src/os.ts'
import { PYTHON_IMAGE_FORMAT, pythonImagePackages } from '../packages/wasm-os/src/preinstalled.ts'
import { imageSlot, readWheelhouse } from '../packages/image/python.ts'
import { interpreterJobProgram, openJobOs, sharedImageContent, osDevConfig } from './job-helpers.ts'

const imageDir = process.env.PYTHON_DYNAMIC_IMAGE
const wheelhouseDir = process.env.PYTHON_WHEELHOUSE
assert.ok(imageDir, 'set PYTHON_DYNAMIC_IMAGE to the output of nix build .#autoport.python.image.dynamic')
assert.ok(wheelhouseDir, 'set PYTHON_WHEELHOUSE to the output of nix build .#autoport.python.wheelhouse')

const committed = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8'))
const SITE = `${PYTHON_USER_BASE}/lib/python3.13/site-packages`
// pip unpacks numpy and OpenBLAS (7 MB of wheels, about 940 files) in one cell: more than a
// cell's usual fuel, as in the runtime test's pip run.
const CELL_FUEL = 8 * PYTHON_FUEL
const timeout = 3_600_000

/**
 * The packages a kernel mounts, as packages/image/python.ts lays them out: the dynamic
 * interpreter as /pkg/python3, the committed libraries (pip, IPython) and the wheelhouse at
 * /pkg/wheels. Returns them and the interpreter's bytes as shipped there.
 */
async function imagePackages(cas: ContentAddressedStore) {
  const slot = imageSlot(present(imageDir))
  slot.files['lib/' + PYTHON_LIBRARIES_PTH] = librariesPth(committed.libraries.map((lib: { name: string }) => lib.name))
  const house = readWheelhouse(present(wheelhouseDir))
  const listed = (files: Record<string, unknown>) => Object.fromEntries(Object.keys(files).map(path => [path, '']))
  const index = {
    format: PYTHON_IMAGE_FORMAT,
    python: { dir: 'python3', version: slot.version, source: slot.source, files: listed(slot.files) },
    libraries: committed.libraries,
    wheelhouse: { dir: 'python-wheels', source: house.source, files: listed(house.files) },
    jobBuilds: committed.jobBuilds,
  }
  const readFile = async (path: string) => {
    if (path.startsWith('python3/')) return new Uint8Array(present(slot.files[path.slice('python3/'.length)]))
    if (path.startsWith('python-wheels/')) return new Uint8Array(present(house.files[path.slice('python-wheels/'.length)]))
    return new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts', path)))
  }
  const map = await pythonImagePackages(cas, { index, readFile })
  assert.ok(map.python3 && map.pip && map.wheels && map['wheel-files'], Object.keys(map).join(','))
  return { packages: map, wasm: new Uint8Array(present(slot.files['bin/python3.wasm'])) }
}

const text = (reply: KernelReply | null | undefined) => (reply?.outputs ?? []).map(out => {
  if (out.output_type === 'stream') return out.text
  if (out.output_type === 'error') return `${out.ename}: ${out.evalue}`
  return String(out.data?.['text/plain'] ?? '')
}).join('')

test('%pip install numpy puts the wheels in the shared venv on the drive; the next cell, a second peer and a fresh peer import it', { timeout }, async t => {
  const shared = new MemoryBytesStore(), cas = new ContentAddressedStore({ store: shared })
  const { packages, wasm } = await imagePackages(cas)
  const wheelFiles = decodeTreeNode(present(await cas.get(parseCasRef(present(packages['wheel-files'])), 'public')).bytes).entries
  const builds = (Object.values(committed.jobBuilds.programs) as { root: string }[]).map(program => program.root)
  await storeImageBuilds(cas, builds)
  const descriptor = await putJobProgram(cas, await interpreterJobProgram(wasm), { image: await putWasiImage(cas, packages), maxFuel: CELL_FUEL })
  // Applying the linked files to the drive is metered separately from Python.
  const g = await openJobOs(t, () => ({ python: { descriptor, maxFuel: CELL_FUEL } }),
    { shared: await sharedImageContent(shared, { roots: builds, descriptors: [descriptor] }) })
  // The Desktop starts with a shared directory. Without a drive root a
  // process has only its private overlay and cannot link files into a drive.
  const seeded = await (await g.app.submit({ updates: [{
    topic: 'vfs', command: 'mkdir', input: { command: 'mkdir', arguments: { path: '/shared' } },
  }] })).materialized()
  assert.equal(seeded.outcome, 'accepted')
  await g.app.sync()
  const descriptorRef = (present(osDevConfig(g.app).jobs).python as JobSpec).descriptor
  const kernel = (app: OsApp, window: string) => createKernelSession({
    transport: procTreeKernelTransport(app, { simulate: input => app.simulate!(input) }), window, descriptorRef, cellFuel: CELL_FUEL,
  })

  // Nearest refusal: before the install, numpy is nowhere on the path.
  const notebook = kernel(g.app, 'nb-1')
  const before = await notebook.execute({ cell: 'c0', source: 'import numpy' })
  assert.ok(before.reply)
  assert.equal(before.reply.status, 'error', text(before.reply))
  assert.match(text(before.reply), /ModuleNotFoundError[^\n]*numpy/u)

  const pip = await notebook.execute({ named: before.kernel, cell: 'c1', source: '%pip install numpy' })
  assert.ok(pip.reply)
  assert.equal(pip.reply.status, 'ok', text(pip.reply))
  assert.match(text(pip.reply), /Successfully installed [^\n]*\bnumpy-2\.5\.4\b/u)
  assert.match(text(pip.reply), /Successfully installed [^\n]*\bscipy[-_]openblas32-0\.3\.33\b/u)
  // Linked from the image's unpacked wheels, not written: the drive names the image's blobs.
  assert.match(text(pip.reply), /Linking numpy-2\.5\.4-[^ ]+\.whl from the image \(\d{3,} files\)/u)
  assert.match(text(pip.reply), /Linking scipy_openblas32-0\.3\.33-[^ ]+\.whl from the image \(\d+ files\)/u)
  const source = 'import numpy, sys\nprint(numpy.__file__, "scipy_openblas32._openblas" in sys.modules)\nfloat(numpy.ones(64) @ numpy.arange(64.0))'
  const imported = await notebook.execute({ named: pip.kernel, cell: 'c2', source })
  assert.ok(imported.reply)
  assert.equal(imported.reply.status, 'ok', text(imported.reply))
  assert.equal(text(imported.reply), `${SITE}/numpy/__init__.py True\n2016.0`)

  // The files are on the drive, each step's as one writeTree, including the bytecode shipped in the wheel.
  const site = SITE.replace(/^\/mnt/u, '')
  const names = async (app: OsApp, path: string) => (await app.query('vfs', { query: 'readdir', arguments: { path } }) as { path: string }[]).map(entry => entry.path.split('/').at(-1))
  assert.ok((await names(g.app, `${site}/numpy/linalg`)).includes('_umath_linalg.cpython-313-wasm32-wasi-threads.so'))
  assert.ok((await names(g.app, `${site}/scipy_openblas32`)).includes('_openblas.cpython-313-wasm32-wasi-threads.so'))
  // A freshly compiled file would have its own pages instead of the wheel's blob reference.
  const cache = 'numpy/__pycache__'
  const shipped = Object.entries(wheelFiles).filter(([path]) => /^numpy-[^/]+\.whl\/numpy\/__pycache__\/[^/]+\.pyc$/u.test(path))
  assert.ok(shipped.length > 0, 'the wheel ships bytecode')
  assert.deepEqual((await names(g.app, `${site}/${cache}`)).sort(), shipped.map(([path]) => path.split('/').at(-1)).sort())
  for (const [member, ref] of shipped) {
    const path = `${site}/${member.slice(member.indexOf('/') + 1)}`
    const file = await g.app.query('vfs', { query: 'readRange', arguments: { path } })
    assert.equal(file.ref, ref, `pip links the original bytecode at ${path}`)
  }

  // A second peer that executes every step itself, and a kernel of its own there.
  const other = await g.open({ policy: { mode: 'execute' } })
  let open = true
  t.after(() => open && other.close())
  await other.caughtUp()
  assert.equal((await other.query('procs', { query: 'get', arguments: { pid: imported.kernel.pid } })).stateRoot,
    (await g.proc(imported.kernel.pid)).stateRoot)
  const second = await kernel(other, 'nb-2').execute({ cell: 'c3', source })
  assert.ok(second.reply)
  assert.equal(second.reply.status, 'ok', text(second.reply))
  assert.equal(text(second.reply), `${SITE}/numpy/__init__.py True\n2016.0`)

  // Reopened with an empty store by a peer that believes who submitted, as the desktop's devices do:
  // it reads the log afresh, takes the steps that were claimed, and imports numpy in a kernel of its own.
  open = false
  // A device claims what it ran where somebody needs it, or after a while: now, as the last one there does once it is quiet.
  // Left to the timer, the next peer may find nothing claimed
  await g.app.session.publishAttestations()
  await g.app.sync()
  // What a step came to can be 14 MB, which goes to the host after the write. Whoever finds only the claim runs the step, as
  // one that costs less to run than to bring: nobody claims that.
  await other.session.publishContent([...new Set(other.session.derivationAnswers().flatMap(answer => [answer.outputRoot, answer.readsRoot]).map(root => parseCasRef(root)))])
  await other.close()
  const reopened = await g.open({ policy: { mode: 'trust', trustedSigners: '*', threshold: 1 } })
  t.after(() => reopened.close())
  await reopened.caughtUp()
  assert.ok(reopened.session.derivationAnswers().some(answer => answer.basis === 'claimed'))
  assert.equal((await reopened.query('procs', { query: 'get', arguments: { pid: imported.kernel.pid } })).stateRoot,
    (await g.proc(imported.kernel.pid)).stateRoot)
  const third = await kernel(reopened, 'nb-3').execute({ cell: 'c4', source })
  assert.ok(third.reply)
  assert.equal(third.reply.status, 'ok', text(third.reply))
  assert.equal(text(third.reply), `${SITE}/numpy/__init__.py True\n2016.0`)
  await g.app.sync()
  assert.equal((await reopened.query('procs', { query: 'get', arguments: { pid: second.kernel.pid } })).stateRoot,
    (await g.proc(second.kernel.pid)).stateRoot)
})

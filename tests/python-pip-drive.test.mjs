// SPDX-License-Identifier: MIT
// %pip install numpy in a notebook kernel of the dynamic interpreter: pip unpacks numpy and
// scipy-openblas32 from the image's wheelhouse (/pkg/wheels, offline) into the shared venv on the
// drive (/mnt/shared/.venv), and the next cell imports numpy, which loads OpenBLAS with dlopen.
// pip links each wheel's files (about a thousand) from the image's unpacked copy, so the step
// stages one drive writeTree whose file list names the image's blobs, far below the step's 64 KiB
// output bound, and pip writes only its own records. A second peer
// that executes the steps itself imports numpy in a kernel of its own, and so does a peer that
// opens the log afresh with an empty store. Nearest refusal: before the install, the import fails.
//
// Needs PYTHON_DYNAMIC_IMAGE and PYTHON_WHEELHOUSE (nix build .#autoport.python.image.dynamic and
// .#autoport.python.wheelhouse), the committed Python libraries (pip, IPython), the Chronolog pin
// with the /dev/chronolog link call and one writeTree for many files (06fdd5f2), and a /tmp in
// resident processes (DX24w), which IPython and pip need.
import test from 'node:test'
import assert from 'node:assert/strict'
import { present } from './present.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeTreeNode, parseCasRef } from '@chronolog/records'
import { STANDARD_MODULE_SOURCES } from '@chronolog/materializer'
import { librariesPth, PYTHON_LIBRARIES_PTH } from '../packages/wasm-os/src/cpython.mjs'
import { PYTHON_FUEL, PYTHON_LIMITS, PYTHON_USER_BASE, putJobProgram } from '../packages/wasm-os/src/jobs.mjs'
import { createKernelSession, procTreeKernelTransport } from '../packages/wasm-os/src/notebook-kernel.mjs'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.mjs'
import { PYTHON_IMAGE_FORMAT, pythonImagePackages } from '../packages/wasm-os/src/preinstalled.mjs'
import { buildJobProgram, PYTHON_JOB_STACK_BYTES } from '../scripts/build-job-programs.mjs'
import { imageSlot, readWheelhouse } from '../scripts/build-python-image.mjs'
import { openJobOs, osDevConfig } from './job-helpers.mjs'

const imageDir = process.env.PYTHON_DYNAMIC_IMAGE
const wheelhouseDir = process.env.PYTHON_WHEELHOUSE
assert.ok(imageDir, 'set PYTHON_DYNAMIC_IMAGE to the output of nix build .#autoport.python.image.dynamic')
assert.ok(wheelhouseDir, 'set PYTHON_WHEELHOUSE to the output of nix build .#autoport.python.wheelhouse')
assert.ok(STANDARD_MODULE_SOURCES['chronolog/vfs'].includes("action === 'writeTree'"),
  'needs the Chronolog pin whose drive has writeTree and whose runs stage many files as one (06fdd5f2)')

const SITE = `${PYTHON_USER_BASE}/lib/python3.13/site-packages`
// pip unpacks numpy and OpenBLAS (7 MB of wheels, about 940 files) in one cell: more than a
// cell's usual fuel, as in the runtime test's pip run.
const CELL_FUEL = 8 * PYTHON_FUEL
const timeout = 3_600_000

/**
 * The packages a kernel mounts, as build-python-image.mjs --from lays them out: the dynamic
 * interpreter as /pkg/python3, the committed libraries (pip, IPython) and the wheelhouse at
 * /pkg/wheels. Returns them and the interpreter's bytes as shipped there.
 */
async function imagePackages(cas) {
  const committed = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8'))
  const slot = imageSlot(imageDir)
  assert.equal(slot.exceptions, 'wasm-eh-v1')
  slot.files['lib/' + PYTHON_LIBRARIES_PTH] = librariesPth(committed.libraries.map(lib => lib.name))
  const house = readWheelhouse(wheelhouseDir)
  const listed = files => Object.fromEntries(Object.keys(files).map(path => [path, '']))
  const index = {
    format: PYTHON_IMAGE_FORMAT,
    python: { dir: 'python3', version: slot.version, exceptions: slot.exceptions, source: slot.source, files: listed(slot.files) },
    libraries: committed.libraries,
    wheelhouse: { dir: 'python-wheels', source: house.source, files: listed(house.files) },
  }
  const readFile = async path => {
    if (path.startsWith('python3/')) return new Uint8Array(slot.files[path.slice('python3/'.length)])
    if (path.startsWith('python-wheels/')) return new Uint8Array(house.files[path.slice('python-wheels/'.length)])
    return new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts', path)))
  }
  const map = await pythonImagePackages(cas, { index, readFile, exceptions: 'wasm-eh-v1' })
  assert.ok(map.python3 && map.pip && map.wheels && map['wheel-files'], Object.keys(map).join(','))
  return { packages: map, wasm: new Uint8Array(slot.files['bin/python3.wasm']) }
}

const text = reply => reply.outputs.map(out => out.text ?? out.data?.['text/plain'] ?? `${out.ename}: ${out.evalue}`).join('')

test('%pip install numpy puts the wheels in the shared venv on the drive; the next cell, a second peer and a fresh peer import it', { timeout }, async t => {
  // Applying the linked files to the drive is metered separately from Python.
  let wheelFiles
  const g = await openJobOs(t, async cas => {
    const { packages, wasm } = await imagePackages(cas)
    wheelFiles = decodeTreeNode(present(await cas.get(parseCasRef(packages['wheel-files']), 'public')).bytes).entries
    // numpy and OpenBLAS need more than a job's usual 64 MiB: the memory a one-shot Python gets.
    const program = await buildJobProgram(wasm, { stackMemoryBytes: PYTHON_JOB_STACK_BYTES, maxMemoryBytes: PYTHON_LIMITS.maxMemoryBytes })
    const descriptor = await putJobProgram(cas, program, { packages, maxFuel: CELL_FUEL })
    return { python: { descriptor, maxFuel: CELL_FUEL } }
  }, { factFuel: 16_000_000 })
  // The Desktop starts with a shared directory. Without a drive root a
  // process has only its private overlay and cannot link files into a drive.
  const seeded = await (await g.app.submit({ updates: [{
    topic: 'vfs', command: 'mkdir', input: { command: 'mkdir', arguments: { path: '/shared' } },
  }] })).materialized()
  assert.equal(seeded.outcome, 'accepted')
  await g.app.sync()
  const descriptorRef = osDevConfig(g.app).jobs.python.descriptor
  const kernel = (app, window) => createKernelSession({
    transport: procTreeKernelTransport(app, { simulate: input => app.simulate(input) }), window, descriptorRef, cellFuel: CELL_FUEL,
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
  const names = async (app, path) => (await app.query('vfs', { query: 'readdir', arguments: { path } })).map(entry => entry.path.split('/').at(-1))
  assert.ok((await names(g.app, `${site}/numpy/linalg`)).includes('_umath_linalg.cpython-313-wasm32-wasi.so'))
  assert.ok((await names(g.app, `${site}/scipy_openblas32`)).includes('_openblas.cpython-313-wasm32-wasi.so'))
  // A freshly compiled file would have its own pages instead of the wheel's blob reference.
  const cache = 'numpy/__pycache__'
  const shipped = Object.entries(present(wheelFiles)).filter(([path]) => /^numpy-[^/]+\.whl\/numpy\/__pycache__\/[^/]+\.pyc$/u.test(path))
  assert.equal(shipped.length, 14)
  assert.deepEqual((await names(g.app, `${site}/${cache}`)).sort(), shipped.map(([path]) => path.split('/').at(-1)).sort())
  for (const [member, ref] of shipped) {
    const path = `${site}/${member.slice(member.indexOf('/') + 1)}`
    const file = await g.app.query('vfs', { query: 'readRange', arguments: { path } })
    assert.equal(file.ref, ref, `pip links the original bytecode at ${path}`)
  }

  // A second peer that executes every step itself, and a kernel of its own there.
  const other = await g.open({ policy: { mode: 'execute' }, attest: true })
  let open = true
  t.after(() => open && other.close())
  await other.caughtUp()
  assert.equal((await other.query('procs', { query: 'get', arguments: { pid: imported.kernel.pid } })).stateRoot,
    (await g.proc(imported.kernel.pid)).stateRoot)
  const second = await kernel(other, 'nb-2').execute({ cell: 'c3', source })
  assert.ok(second.reply)
  assert.equal(second.reply.status, 'ok', text(second.reply))
  assert.equal(text(second.reply), `${SITE}/numpy/__init__.py True\n2016.0`)

  // Reopened: a peer with an empty store reads the log afresh, and imports numpy too.
  open = false
  await other.close()
  const reopened = await g.open({ policy: { mode: 'execute' }, attest: true })
  t.after(() => reopened.close())
  await reopened.caughtUp()
  const third = await kernel(reopened, 'nb-3').execute({ cell: 'c4', source })
  assert.ok(third.reply)
  assert.equal(third.reply.status, 'ok', text(third.reply))
  assert.equal(text(third.reply), `${SITE}/numpy/__init__.py True\n2016.0`)
  await g.app.sync()
  assert.equal((await reopened.query('procs', { query: 'get', arguments: { pid: second.kernel.pid } })).stateRoot,
    (await g.proc(second.kernel.pid)).stateRoot)
})

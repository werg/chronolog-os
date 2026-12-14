// SPDX-License-Identifier: MIT
// The image's Python slot: an interpreter image (DX12's `mkImage` layout) fills it as it is, with
// the Chronolog modules added and libc `raise` exported for Ctrl-C; the index mounts one
// interpreter as python3, python and py, and each library at /pkg/<name>/lib. The committed image,
// once built, matches its index and appears among the preinstalled packages with its jobs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ContentAddressedStore, MemoryBytesStore, decodePackageNode, decodeTreeNode, parseCasRef } from '@chronolog/records'
import { PREINSTALLED_DIR, preinstalledJobs, preinstalledPackages } from '../packages/wasm-os/src/os.mjs'
import { PYTHON_COMMANDS, PYTHON_IMAGE_FORMAT, pythonImagePackages } from '../packages/wasm-os/src/preinstalled.mjs'
import { IPYTHON_LIBS, pythonEnv } from '../packages/wasm-os/src/jobs.mjs'
import { buildPythonImage } from '../scripts/build-python-image.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const newCas = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
const pkgNode = async (cas, ref) => decodePackageNode((await cas.get(parseCasRef(ref))).bytes)

/** A stand-in interpreter: `raise` named in the name section (`names`) or exported (`exported`). */
async function interpreter({ names = false, exported = false } = {}) {
  const { default: binaryen } = await import('binaryen')
  const module = binaryen.parseText(`(module (memory (export "memory") 1)
    (func $raise ${exported ? '(export "raise")' : ''} (param i32) (result i32) (i32.const 0))
    (func (export "_start") (drop (call $raise (i32.const 2)))))`)
  const debug = binaryen.getDebugInfo()
  try {
    binaryen.setDebugInfo(names)
    return module.emitBinary()
  } finally {
    binaryen.setDebugInfo(debug)
    module.dispose()
  }
}

function imageDir(t, wasm, { exceptions = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'python-image-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'bin'))
  mkdirSync(join(dir, 'lib/python3.13/site-packages/numpy'), { recursive: true })
  writeFileSync(join(dir, 'bin/python3.wasm'), wasm)
  writeFileSync(join(dir, 'lib/python3.13/os.py'), 'sep = "/"\n')
  writeFileSync(join(dir, 'lib/python3.13/site-packages/numpy/__init__.py'), '__version__ = "2.3.0"\n')
  writeFileSync(join(dir, 'python-image.json'), JSON.stringify({ format: 'chronolog-python-image/v1', name: 'numpy', python: '3.13',
    prefix: '/pkg/python3', exceptions, wasm: { sha256: sha256(wasm) }, packages: [{ pname: 'numpy', version: '2.3.0' }] }))
  return dir
}

const reader = files => async path => files.has(path) ? new Uint8Array(Buffer.from(files.get(path))) : null

test('an interpreter image fills the slot as it is, with the Chronolog modules added and raise exported', async t => {
  const { index, files } = await buildPythonImage({ from: imageDir(t, await interpreter({ names: true })), libraryNames: [] })
  assert.equal(index.format, PYTHON_IMAGE_FORMAT)
  assert.deepEqual(index.python.source, { kind: 'python-image', name: 'numpy', wasmSha256: index.python.source.wasmSha256, packages: ['numpy@2.3.0'] })
  assert.deepEqual(Object.keys(index.python.files), ['bin/python3.wasm', 'lib/python3.13/chronolog.py', 'lib/python3.13/chronolog_ipython.py',
    'lib/python3.13/chronolog_kernel.py', 'lib/python3.13/os.py', 'lib/python3.13/site-packages/numpy/__init__.py'])
  const wasm = files.get('python3/bin/python3.wasm')
  assert.ok(WebAssembly.Module.exports(new WebAssembly.Module(wasm)).some(e => e.name === 'raise'), 'raise is exported from the name section')
  assert.equal(WebAssembly.Module.customSections(new WebAssembly.Module(wasm), 'name').length, 0, 'custom sections are stripped')
  for (const [path, digest] of Object.entries(index.python.files)) assert.equal(sha256(files.get(`python3/${path}`)), digest, path)
  // An interpreter that already exports raise keeps it; one with no raise at all is refused.
  assert.ok((await buildPythonImage({ from: imageDir(t, await interpreter({ exported: true })), libraryNames: [] })).files.has('python3/bin/python3.wasm'))
  await assert.rejects(buildPythonImage({ from: imageDir(t, await interpreter()), libraryNames: [] }), /PYTHON_IMAGE_NO_RAISE/u,
    'an interpreter Ctrl-C cannot reach is refused')
})

test('the index mounts one interpreter as python3, python and py and each library at its name', async t => {
  const built = await buildPythonImage({ from: imageDir(t, await interpreter({ exported: true })), libraryNames: [] })
  const files = new Map(built.files)
  files.set('python-libs/demo/lib/demo/__init__.py', 'answer = 42\n')
  const index = { ...built.index, libraries: [{ name: 'demo', version: '1.0', dir: 'python-libs/demo',
    files: { 'lib/demo/__init__.py': sha256('answer = 42\n') } }] }
  const cas = newCas()
  const map = await pythonImagePackages(cas, { index, readFile: reader(files) })
  assert.deepEqual(Object.keys(map).sort(), ['demo', ...PYTHON_COMMANDS].sort())
  assert.equal(map.python, map.python3)
  assert.equal(map.py, map.python3)
  const python = await pkgNode(cas, map.python3)
  assert.equal(python.name, 'python3')
  assert.deepEqual(python.tool.bin, { python3: 'bin/python3.wasm', python: 'bin/python3.wasm', py: 'bin/python3.wasm' })
  assert.deepEqual(python.tool.env, pythonEnv())
  const lib = decodeTreeNode((await cas.get(parseCasRef(python.tool.libRoot))).bytes)
  assert.deepEqual(Object.keys(lib.entries).sort(), Object.keys(index.python.files).filter(p => p.startsWith('lib/')).map(p => p.slice(4)).sort(),
    'lib/ is the library root, mounted at /pkg/python3/lib')
  const demo = await pkgNode(cas, map.demo)
  assert.ok(demo.tool.libRoot)
  assert.deepEqual(await pythonImagePackages(newCas(), { index, readFile: reader(files) }), map, 'the same index gives the same packages')

  // An interpreter that needs the exception profile is left out of an OS without it.
  const eh = { ...index, python: { ...index.python, exceptions: 'wasm-eh-v1' } }
  assert.deepEqual(Object.keys(await pythonImagePackages(newCas(), { index: eh, readFile: reader(files) })), ['demo'],
    'an interpreter that needs the exception profile is left out of an OS without it')
  assert.equal((await pythonImagePackages(newCas(), { index: eh, readFile: reader(files), exceptions: 'wasm-eh-v1' })).python3, map.python3)
  await assert.rejects(pythonImagePackages(newCas(), { index: { ...index, format: 'other' }, readFile: reader(files) }), /PYTHON_IMAGE_INDEX_INVALID/u)
  files.delete('python3/lib/python3.13/os.py')
  await assert.rejects(pythonImagePackages(newCas(), { index, readFile: reader(files) }), /PYTHON_IMAGE_FILE_MISSING:python3\/lib\/python3\.13\/os\.py/u)
})

const committed = join(PREINSTALLED_DIR, 'python.json')
test('the committed Python image matches its index, and the OS preinstalls it with its jobs', {
  timeout: 300_000, skip: !existsSync(committed) && 'build it: node scripts/build-python-image.mjs (CPYTHON_WASI_ZIP)',
}, async () => {
  const index = JSON.parse(readFileSync(committed, 'utf8'))
  for (const { dir, files } of [index.python, ...index.libraries]) {
    for (const [path, digest] of Object.entries(files)) assert.equal(sha256(readFileSync(join(PREINSTALLED_DIR, 'artifacts', dir, path))), digest, `${dir}/${path}`)
  }
  assert.deepEqual(index.libraries.map(lib => lib.name), IPYTHON_LIBS)
  const cas = newCas()
  const packages = await preinstalledPackages(cas)
  for (const name of [...PYTHON_COMMANDS, ...IPYTHON_LIBS]) assert.ok(packages[name], `/pkg/${name} is preinstalled`)
  const jobs = await preinstalledJobs(cas)
  if (existsSync(join(PREINSTALLED_DIR, 'jobs/cpython-python3.continuation.wasm'))) {
    for (const name of ['python3', 'python', 'ipython']) assert.ok(jobs[name], `${name} is a job`)
    assert.deepEqual(jobs.ipython.argv, ['python3', '-m', 'chronolog_ipython'])
  }
})

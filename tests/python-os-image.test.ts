// SPDX-License-Identifier: MIT
// The image's Python slot: an interpreter image (DX12's `mkImage` layout) fills it as it is, with
// the Chronolog modules added and libc `raise` exported for Ctrl-C, and the index records the
// CPython source build it came from and its linking;
// the index mounts one interpreter as python3, python and py, and each library at /pkg/<name>/lib.
// The committed image,
// once built, matches its index and appears among the preinstalled packages with its jobs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { crc32, deflateRawSync } from 'node:zlib'
import { join } from 'node:path'
import { ContentAddressedStore, MemoryBytesStore, computeBlobDagHash, decodePackageNode, decodeTreeNode, parseCasRef, readBlobDag } from '@chronolog/peer-session/kernel'
import { wasiProcV3Build, wasiProcV3BuildKey, wasiProcV3BuildSource } from '@chronolog/materializer'
import { PREINSTALLED_DIR, preinstalledJobs, preinstalledPackages, requireImageFiles } from '../packages/wasm-os/src/os.ts'
import { PYTHON_COMMANDS, PYTHON_IMAGE_FORMAT, pythonImagePackages, wheelFilesTree } from '../packages/wasm-os/src/preinstalled.ts'
import { PYTHON_IMAGE_LIBS, PYTHON_LIMITS, pythonEnv } from '../packages/wasm-os/src/jobs.ts'
import { buildPythonImage, imageSlot, readWheelhouse } from '../scripts/build-python-image.ts'
import { PYTHON_DRIVERS } from '../packages/wasm-os/src/cpython.ts'
import { extractZipEntries } from '../packages/wasm-os/src/env.ts'
import { checkPythonImage } from '../scripts/check-wasm-os-package.ts'
import { tempDir } from './temp-dir.ts'
import { present } from './present.ts'

const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const newCas = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
const pkgNode = async (cas: ContentAddressedStore, ref: string) => decodePackageNode(present(await cas.get(parseCasRef(ref))).bytes)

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

/** What default.nix's mkImage writes as the image's `source`. */
const PROVENANCE = Object.freeze({ kind: 'cpython-source-build',
  cpython: { version: '3.13.18', source: { urls: ['https://www.python.org/ftp/python/3.13.18/Python-3.13.18.tar.xz'], hash: 'sha256-AAAA' },
    patches: ['cpython-processes.patch', 'cpython-ctypes.patch'], build: '/nix/store/aaaa-chronolog-cpython-wasi-3.13.18' },
  sdk: { version: '34.0', build: '/nix/store/bbbb-wasi-sdk-34.0' }, libffi: '/nix/store/cccc-chronolog-libffi-wasi-0.1.0',
  posix: '/nix/store/dddd-chronolog-posix-wasi-sdk-0.1.0', zlib: '/nix/store/eeee-chronolog-zlib-wasi-1.3.2' })

function imageDir(t: test.TestContext, wasm: Uint8Array, { linking = { mode: 'static' }, source = PROVENANCE }: { linking?: { mode: string }, source?: typeof PROVENANCE | null } = {}) {
  const dir = tempDir(t, 'python-image-')
  mkdirSync(join(dir, 'bin'))
  mkdirSync(join(dir, 'lib/python3.13/site-packages/numpy'), { recursive: true })
  writeFileSync(join(dir, 'bin/python3.wasm'), wasm)
  writeFileSync(join(dir, 'lib/python3.13/os.py'), 'sep = "/"\n')
  writeFileSync(join(dir, 'lib/python3.13/site-packages/numpy/__init__.py'), '__version__ = "2.3.0"\n')
  writeFileSync(join(dir, 'python-image.json'), JSON.stringify({ format: 'chronolog-python-image/v1', name: 'numpy', python: '3.13',
    prefix: '/pkg/python3', linking, ...(source !== null && { source }), wasm: { sha256: sha256(wasm) },
    packages: [{ pname: 'numpy', version: '2.3.0' }] }))
  return dir
}

const reader = (files: Map<string, Uint8Array | string>): import('../packages/wasm-os/src/preinstalled.ts').ImageReader =>
  async path => {
    const value = files.get(path)
    if (value === undefined) throw new Error(`missing image file: ${path}`)
    return new Uint8Array(Buffer.from(value))
  }

test('an interpreter image fills the slot as it is, with the Chronolog modules added and raise exported', async t => {
  const { index, files } = await buildPythonImage({ from: imageDir(t, await interpreter({ names: true })), libraryNames: [] })
  assert.equal(index.format, PYTHON_IMAGE_FORMAT)
  assert.deepEqual(index.python.source, { ...PROVENANCE, image: 'numpy', wasmSha256: index.python.source.wasmSha256, packages: ['numpy@2.3.0'] },
    'the index names the CPython source build the image came from')
  assert.equal(index.python.version, '3.13.18', 'the version is the CPython release built')
  assert.equal(index.python.linking, 'static')
  const wasm = present(files.get('python3/bin/python3.wasm'))
  assert.ok(WebAssembly.Module.exports(new WebAssembly.Module(new Uint8Array(wasm))).some(e => e.name === 'raise'), 'raise is exported from the name section')
  assert.equal(WebAssembly.Module.customSections(new WebAssembly.Module(new Uint8Array(wasm)), 'name').length, 0, 'custom sections are stripped')
  for (const [path, digest] of Object.entries(index.python.files)) assert.equal(sha256(present(files.get(`python3/${path}`))), digest, path)
  // An interpreter that already exports raise keeps it; one with no raise at all is refused.
  assert.ok((await buildPythonImage({ from: imageDir(t, await interpreter({ exported: true })), libraryNames: [] })).files.has('python3/bin/python3.wasm'))
  await assert.rejects(buildPythonImage({ from: imageDir(t, await interpreter()), libraryNames: [] }), /PYTHON_IMAGE_NO_RAISE/u,
    'an interpreter Ctrl-C cannot reach is refused')
})

test('every Chronolog module the slot adds is bytes, and a slot with a file that is not bytes is refused', async t => {
  // A string would be written to disk whole but packed empty by a reader that copies it into a
  // Uint8Array: the chronolog module shipped with no names (python-wheels-runtime's pip link)
  for (const [path, bytes] of Object.entries(PYTHON_DRIVERS)) {
    assert.ok(bytes instanceof Uint8Array && bytes.length > 0, path)
    assert.equal(new Uint8Array(bytes).length, bytes.length, path)
  }
  const dir = imageDir(t, await interpreter({ exported: true }))
  assert.equal(present(imageSlot(dir).files['lib/python3.13/chronolog.py']).length, present(PYTHON_DRIVERS['python3.13/chronolog.py']).length)
  assert.throws(() => imageSlot(dir, { drivers: { ...PYTHON_DRIVERS, 'python3.13/chronolog.py': 'def link(source, target): pass\n' as unknown as Uint8Array } }), // deliberately not bytes
    /PYTHON_IMAGE_FILE_NOT_BYTES:lib\/python3\.13\/chronolog\.py/u, 'a slot file that is not bytes is refused')
})

test('the index mounts one interpreter as python3, python and py and each library at its name', async t => {
  const built = await buildPythonImage({ from: imageDir(t, await interpreter({ exported: true })), libraryNames: [] })
  const files = new Map((built.files as Map<string, Uint8Array | string>))
  files.set('python-libs/demo/lib/demo/__init__.py', 'answer = 42\n')
  const index = { ...built.index, libraries: [{ name: 'demo', version: '1.0', dir: 'python-libs/demo',
    files: { 'lib/demo/__init__.py': sha256('answer = 42\n') } }] }
  const cas = newCas()
  const map = await pythonImagePackages(cas, { index, readFile: reader(files) })
  assert.deepEqual(Object.keys(map).sort(), ['demo', ...PYTHON_COMMANDS].sort())
  assert.equal(map.python, map.python3)
  assert.equal(map.py, map.python3)
  const python = await pkgNode(cas, present(map.python3))
  assert.ok(python.tool)
  assert.ok(python.tool.libRoot)
  assert.equal(python.name, 'python3')
  assert.deepEqual(python.tool.bin, { python3: 'bin/python3.wasm', python: 'bin/python3.wasm', py: 'bin/python3.wasm' })
  assert.deepEqual(python.tool.env, pythonEnv())
  const lib = decodeTreeNode(present((await cas.get(parseCasRef(python.tool.libRoot)))).bytes)
  assert.deepEqual(Object.keys(lib.entries).sort(), Object.keys(index.python.files).filter(p => p.startsWith('lib/')).map(p => p.slice(4)).sort(),
    'lib/ is the library root, mounted at /pkg/python3/lib')
  const demo = await pkgNode(cas, present(map.demo))
  assert.ok(demo.tool)
  assert.ok(demo.tool.libRoot)
  // A wheelhouse is DX12's directory as it is, at /pkg/wheels, where pip looks first.
  const dir = tempDir(t, 'wheelhouse-')
  const wheel = 'demo-1.0-cp313-cp313-wasi_0_0_0_wasm32.whl'
  const house = { [wheel]: 'wheel bytes', [`${wheel}.metadata`]: 'Metadata-Version: 2.1\nName: demo\nVersion: 1.0\n',
    'simple/index.html': '<a href="demo/">demo</a>', 'simple/demo/index.html': `<a href="../../${wheel}#sha256=${sha256('wheel bytes')}">${wheel}</a>` }
  const pins = { format: 'chronolog-wheelhouse/v1', python: '3.13', platform: 'wasi-0.0.0-wasm32', bytes: 11,
    wheels: [{ name: 'demo', version: '1.0', file: wheel, sha256: sha256('wheel bytes'), bytes: 11, tags: ['cp313-cp313-wasi_0_0_0_wasm32'],
      requires: [], metadataSha256: sha256(house[`${wheel}.metadata`]) }] }
  const write = (extra = {}) => {
    for (const [path, text] of Object.entries({ ...house, 'wheelhouse.json': JSON.stringify(pins), ...extra })) {
      mkdirSync(join(dir, path, '..'), { recursive: true })
      writeFileSync(join(dir, path), text)
    }
  }
  write()
  const read = readWheelhouse(dir)
  assert.deepEqual(Object.keys(read.files).sort(), [wheel, `${wheel}.metadata`, 'simple/demo/index.html', 'simple/index.html', 'wheelhouse.json'])
  for (const [path, bytes] of Object.entries(read.files)) files.set(`python-wheels/${path}`, bytes)
  const houseCas = newCas()
  const housed = await pythonImagePackages(houseCas, { index: { ...index, wheelhouse: { dir: 'python-wheels', source: read.source,
    files: Object.fromEntries(Object.entries(read.files).map(([path, bytes]) => [path, sha256(bytes)])) } }, readFile: reader(files) })
  assert.deepEqual(Object.keys(housed).sort(), ['demo', ...PYTHON_COMMANDS, 'wheels'].sort())
  assert.equal(housed.python3, map.python3)
  assert.deepEqual(Object.keys(decodeTreeNode(present((await houseCas.get(parseCasRef(present(housed.wheels))))).bytes).entries).sort(),
    [wheel, `${wheel}.metadata`, 'simple/demo/index.html', 'simple/index.html', 'wheelhouse.json'], 'the wheelhouse is mounted as it is')
  // A wheel that does not match its pin is refused on copy.
  write({ [wheel]: 'other bytes' })
  assert.throws(() => readWheelhouse(dir), /PYTHON_IMAGE_WHEEL_MISMATCH/u, 'a wheel is copied only as pinned')
})

/** A zip of `entries` ([name, bytes, deflate?]), as a wheel builder writes one. */
function zip(entries: [string, string, boolean?][]) {
  const local: Buffer[] = [], central: Buffer[] = []
  let offset = 0
  for (const [name, text, deflate] of entries) {
    const data = Buffer.from(text), packed = deflate ? deflateRawSync(data) : data, path = Buffer.from(name)
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(deflate ? 8 : 0, 8)
    head.writeUInt32LE(crc32(data), 14); head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(path.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(deflate ? 8 : 0, 10)
    entry.writeUInt32LE(crc32(data), 16); entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(path.length, 28)
    entry.writeUInt32LE(offset, 42)
    local.push(head, path, packed)
    central.push(entry, path)
    offset += 30 + path.length + packed.length
  }
  const size = central.reduce((n, b) => n + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...local, ...central, end]))
}

test('the index names each one-shot build next to its source\'s digest, and the interpreter package pins it lazily', async t => {
  const { index, files } = await buildPythonImage({ from: imageDir(t, await interpreter({ exported: true })), libraryNames: [], builds: true })
  const source = new Uint8Array(present(files.get('python3/bin/python3.wasm')))
  const maxMemoryBytes = PYTHON_LIMITS.maxMemoryBytes
  const key = wasiProcV3BuildKey(wasiProcV3BuildSource(source, 'static'), { maxMemoryBytes, lowering: 'static' })
  const build = wasiProcV3Build(source, { maxMemoryBytes, lowering: 'static' })
  const root = computeBlobDagHash(build)
  // A build is what a run makes of the source, named by its key, next to the source's digest
  assert.equal(present(index.builds).maxMemoryBytes, maxMemoryBytes)
  assert.deepEqual(present(index.builds).programs, { [key]: { lowering: 'static', source: 'python3/bin/python3.wasm', sourceSha256: sha256(source), root } },
    'the build is lowered as a run lowers it')
  assert.deepEqual(new Uint8Array(present(files.get(`python-builds/${key}.wasm`))), build)
  assert.equal(present(index.builds).files[`${key}.wasm`], sha256(build))
  // The interpreter package pins it, and does not link it: no closure or prefetch of it carries it
  const cas = newCas()
  const read: string[] = []
  const readFile = async (path: string) => { read.push(path); return reader(files)(path) }
  const ref = present((await pythonImagePackages(cas, { index, readFile })).python3)
  const node = present(await cas.get(parseCasRef(ref)))
  assert.deepEqual(present(decodePackageNode(node.bytes).tool).builds, { [key]: `cas:sha256-${root}` }, 'the interpreter package pins its builds')
  assert.ok(!(await cas.reachable([parseCasRef(ref)])).has(root))
  assert.ok(read.includes(`python-builds/${key}.wasm`))
  // A store that holds the build does not read it again
  read.length = 0
  assert.equal((await pythonImagePackages(cas, { index, readFile })).python3, ref)
  assert.ok(!read.some(path => path.startsWith('python-builds/')), 'a store that holds the build does not read it again')
  // A build file that is not the build the index names is refused
  const changed = new Map(files)
  changed.set(`python-builds/${key}.wasm`, Buffer.concat([Buffer.from(build), Buffer.of(0)]))
  await assert.rejects(pythonImagePackages(newCas(), { index, readFile: reader(changed) }), /PYTHON_IMAGE_BUILD_MISMATCH/u,
    'a build file that is not the named build is refused')
})

test('packing refuses a Python image with a file that is not the one python.json lists', async t => {
  const { index, files } = await buildPythonImage({ from: imageDir(t, await interpreter({ exported: true })), libraryNames: [] })
  const image = tempDir(t, 'python-package-')
  writeFileSync(join(image, 'python.json'), JSON.stringify(index))
  for (const [path, bytes] of files) {
    mkdirSync(join(image, 'artifacts', path, '..'), { recursive: true })
    writeFileSync(join(image, 'artifacts', path), bytes)
  }
  checkPythonImage(image)
  writeFileSync(join(image, 'artifacts', 'python3', 'bin', 'python3.wasm'), 'tampered')
  assert.throws(() => checkPythonImage(image), /Python image file drift/u)
})

test('a wheel is read whatever its size beyond what is inflated: the ceiling counts the selected entries', () => {
  const wheel = zip([['pkg/_ext.so', 'x'.repeat(10)], ['pkg/data.py', 'y'.repeat(100), true]])
  assert.throws(() => extractZipEntries(wheel, { maxBytes: 50 }), /^Error: ZIP_TOO_LARGE:pkg\/data\.py$/u, 'more than the ceiling is refused as ZIP_TOO_LARGE')
  let selected
  assert.doesNotThrow(() => {
    selected = extractZipEntries(wheel, { maxBytes: 50, select: path => path.endsWith('.so') })
  }, 'the ceiling counts the selected entries')
  assert.deepEqual(Object.keys(present(selected)), ['pkg/_ext.so'])
  assert.deepEqual(Object.keys(extractZipEntries(wheel)).sort(), ['pkg/_ext.so', 'pkg/data.py'])
})

test('the wheelhouse is also mounted unpacked, for pip to link: each wheel whole but its RECORD, or not at all', async () => {
  const source = 'def hello():\n    return "hello"\n'.repeat(40)
  const wheels = {
    'demo-1.0-py3-none-any.whl': zip([['demo/', ''], ['demo/__init__.py', source, true], ['demo/data.bin', '\x00\x01'],
      ['demo-1.0.dist-info/METADATA', 'Name: demo\nVersion: 1.0\n', true], ['demo-1.0.dist-info/RECORD', 'demo/__init__.py,,\n']]),
    // Files for other places than site-packages: pip writes them itself.
    'scripted-1.0-py3-none-any.whl': zip([['scripted/__init__.py', ''], ['scripted-1.0.data/scripts/run', '#!python\n']]),
    'broken-1.0-py3-none-any.whl': new TextEncoder().encode('not a zip'),
    'demo-1.0-py3-none-any.whl.metadata': 'Name: demo\n',
  }
  const cas = newCas()
  const ref = present(await wheelFilesTree(cas, wheels as unknown as Record<string, Uint8Array>))
  const { entries } = decodeTreeNode(present((await cas.get(parseCasRef(ref)))).bytes)
  assert.deepEqual(Object.keys(entries).sort(), ['demo-1.0-py3-none-any.whl/demo-1.0.dist-info/METADATA',
    'demo-1.0-py3-none-any.whl/demo/__init__.py', 'demo-1.0-py3-none-any.whl/demo/data.bin'],
  'each wheel whole but its RECORD; one with a .data directory, or that does not read, not at all')
  const read = async (path: string) => new TextDecoder().decode(present(await readBlobDag(cas, parseCasRef(present(entries[path])), 'public')))
  assert.equal(await read('demo-1.0-py3-none-any.whl/demo/__init__.py'), source, 'a deflated file, inflated')
  assert.equal(await read('demo-1.0-py3-none-any.whl/demo/data.bin'), '\x00\x01', 'a stored file, as it is')
  assert.equal(await wheelFilesTree(newCas(), wheels as unknown as Record<string, Uint8Array>), ref, 'the same wheels give the same tree')
  // A member whose bytes do not inflate to the size the archive states leaves its wheel out.
  const misstated = zip([['cut/__init__.py', source, true]])
  const view = new DataView(misstated.buffer)
  const central = view.getUint32(misstated.length - 22 + 16, true)
  view.setUint32(central + 24, source.length + 1, true)
  assert.equal(await wheelFilesTree(newCas(), { 'cut-1.0-py3-none-any.whl': misstated }), null)
})

test('the Python image matches its index, and the OS preinstalls it with its jobs', { timeout: 300_000 }, async () => {
  requireImageFiles()
  const index = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8'))
  for (const [path, bytes] of Object.entries(PYTHON_DRIVERS)) {
    assert.equal(index.python.files['lib/' + path], sha256(bytes), 'stale Python driver: ' + path)
  }
  for (const { dir, files } of [index.python, ...index.libraries]) {
    for (const [path, digest] of Object.entries(files)) assert.equal(sha256(readFileSync(join(PREINSTALLED_DIR, 'artifacts', dir, path))), digest, `${dir}/${path}`)
  }
  const cas = newCas()
  const packages = await preinstalledPackages(cas)
  for (const name of [...PYTHON_COMMANDS, ...PYTHON_IMAGE_LIBS]) assert.ok(packages[name], `/pkg/${name} is preinstalled`)
  const jobs = await preinstalledJobs(cas)
  for (const name of ['python3', 'python', 'ipython', 'pip', 'pip3']) assert.ok(jobs[name], `${name} is a job`)
})

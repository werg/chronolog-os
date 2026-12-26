// SPDX-License-Identifier: MIT
// The image has the builds a Python job takes of the extension modules it loads
// (scripts/build-python-job-builds.ts: artifacts/python-job-builds/, python.json `jobBuilds`), so
// no device compiles numpy for its notebook. A small image with one extension module: the build
// is the one a device would make, the interpreter package pins it, a host stores it, and the script
// makes it again only for other limits. (python-pinned-builds.test.ts runs a job of the real image.)
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import binaryen from 'binaryen'
import { compileWasmContinuationSide, sideBuildKey, WASM_CONTINUATION_COMPILER } from '@chronolog/materializer'
import { ContentAddressedStore, decodePackageNode, MemoryBytesStore, parseCasRef, putWasmContinuationProgram } from '@chronolog/peer-session/kernel'
import { storeImageBuilds } from '../packages/wasm-os/src/os.ts'
import { PYTHON_IMAGE_FORMAT, pythonInterpreterPackage } from '../packages/wasm-os/src/preinstalled.ts'
import { refreshPythonJobBuilds } from '../scripts/build-python-job-builds.ts'
import { namedImageFiles } from '../scripts/fetch-os-image.ts'
import { present } from './present.ts'
import { tempDir } from './temp-dir.ts'

const dir = tempDir(test, 'python-job-builds-')
/** A side module: its `dylink.0` section (no memory, no table), then a function that calls its main. */
function sideModule() {
  const module = binaryen.parseText('(module (import "env" "memory" (memory 1)) (import "env" "f" (func $f (result i32))) (func (export "g") (result i32) (i32.add (call $f) (i32.const 1))))')
  const wasm = module.emitBinary(), section = [8, ...Buffer.from('dylink.0'), 1, 4, 0, 0, 0, 0]
  module.dispose()
  return new Uint8Array([...wasm.subarray(0, 8), 0, section.length, ...section, ...wasm.subarray(8)])
}
const MODULE = sideModule()
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const newCas = () => new ContentAddressedStore({ store: new MemoryBytesStore() }) as unknown as Parameters<typeof storeImageBuilds>[0] & Parameters<typeof pythonInterpreterPackage>[0] & ContentAddressedStore
const main = { maxMemoryBytes: 64 << 20, stackMemoryBytes: 1 << 20, maxCounterBytes: 32,
  profile: { compiler: WASM_CONTINUATION_COMPILER, polls: 'io+fuel' } } as unknown as Parameters<typeof compileWasmContinuationSide>[0]
const job = (manifest: unknown) => writeFileSync(join(dir, 'jobs/python.json'), JSON.stringify(manifest))
const readIndex = () => JSON.parse(readFileSync(join(dir, 'python.json'), 'utf8'))

for (const path of ['jobs', 'artifacts/python3/bin', 'artifacts/python3/lib']) mkdirSync(join(dir, path), { recursive: true })
job(main)
writeFileSync(join(dir, 'jobs.json'), JSON.stringify({ programs: { python3: { file: 'jobs/python.wasm' } } }))
writeFileSync(join(dir, 'artifacts/python3/bin/python3.wasm'), '\0asm')
writeFileSync(join(dir, 'artifacts/python3/lib/hello.so'), MODULE)
writeFileSync(join(dir, 'python.json'), JSON.stringify({ format: PYTHON_IMAGE_FORMAT, libraries: [],
  python: { dir: 'python3', version: '3.13.0', files: { 'bin/python3.wasm': sha256('\0asm'), 'lib/hello.so': sha256(MODULE) } } }))

test('the image\'s build of an extension module is the one a job would make; the interpreter pins it and a host stores it', async () => {
  const { programs } = await refreshPythonJobBuilds({ dir })
  const own = await putWasmContinuationProgram(newCas(), compileWasmContinuationSide(main, MODULE), 'public')
  const key = sideBuildKey(main, sha256(MODULE))
  assert.deepEqual(programs, { [key]: { source: 'python3/lib/hello.so', sourceSha256: sha256(MODULE), root: parseCasRef(own) } })

  const cas = newCas(), readFile = async (path: string) => new Uint8Array(readFileSync(join(dir, 'artifacts', path)))
  const ref = await pythonInterpreterPackage(cas, { index: readIndex(), readFile })
  assert.deepEqual(decodePackageNode(present(await cas.get(parseCasRef(ref), 'public')).bytes).tool?.builds, { [key]: own })
  assert.equal(await cas.get(parseCasRef(own), 'public'), null, 'preparing the image stores no job build')
  assert.deepEqual(await storeImageBuilds(cas, [parseCasRef(own)], { dir }), [parseCasRef(own)])
  assert.deepEqual(await storeImageBuilds(cas, [parseCasRef(own)], { dir }), [], 'a held build is not stored again')
  for (const type of ['wasm', 'json']) assert.ok(namedImageFiles(dir).get(`artifacts/python-job-builds/${key}.${type}`), 'the image archive carries it')
})

test('a build is kept until the job\'s limits change, and a file that is not the build is refused', async () => {
  const before = readIndex().jobBuilds, [key, { root }] = present((Object.entries(before.programs) as [string, { root: string }][])[0])
  const refuse = async () => { throw new Error('compiled again') }
  assert.deepEqual(await refreshPythonJobBuilds({ dir, compile: refuse }), before)
  job({ ...main, maxMemoryBytes: 128 << 20 })
  await assert.rejects(refreshPythonJobBuilds({ dir, compile: refuse }), /compiled again/u)
  job(main)

  appendFileSync(join(dir, 'artifacts/python-job-builds', `${key}.wasm`), '\0')
  await assert.rejects(storeImageBuilds(newCas(), [root], { dir }), { message: `IMAGE_BUILD_MISMATCH:${key}` })
  rmSync(join(dir, 'artifacts/python-job-builds', `${key}.wasm`))
  await assert.rejects(storeImageBuilds(newCas(), [root], { dir }), { message: `IMAGE_BUILD_FILE_MISSING:python-job-builds/${key}.wasm` })
})

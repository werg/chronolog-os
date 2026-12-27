// SPDX-License-Identifier: MIT
// The image has the builds a Python job takes of the extension modules it loads
// (packages/image: artifacts/python-job-builds/, python.json `jobBuilds`), so
// no device compiles numpy for its notebook. A small image with one extension module: the build
// is the one a device would make, the interpreter package pins it, and a host stores it. (python-pinned-builds.test.ts runs a job of the real image.)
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
import { forms } from '../packages/image/prepare.ts'
import { pythonForms } from '../packages/image/python.ts'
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
const readIndex = () => JSON.parse(readFileSync(join(dir, 'python.json'), 'utf8'))

for (const path of ['jobs', 'artifacts/python3/bin', 'artifacts/python3/lib']) mkdirSync(join(dir, path), { recursive: true })
const INTERPRETER = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
writeFileSync(join(dir, 'jobs/python.json'), JSON.stringify(main))
writeFileSync(join(dir, 'artifacts/python3/bin/python3.wasm'), INTERPRETER)
writeFileSync(join(dir, 'artifacts/python3/lib/hello.so'), MODULE)
writeFileSync(join(dir, 'python.json'), JSON.stringify({ format: PYTHON_IMAGE_FORMAT, libraries: [],
  python: { dir: 'python3', version: '3.13.0', files: { 'bin/python3.wasm': sha256(INTERPRETER), 'lib/hello.so': sha256(MODULE) } } }))

/** What the steps of packages/image/default.nix make of the module, put in the image. */
async function made() {
  await forms.tool(join(dir, 'artifacts/python3/bin/python3.wasm'), 'python', join(dir, 'made/interpreter'))
  await forms.modules(join(dir, 'artifacts/python3/lib'), join(dir, 'jobs/python.json'), join(dir, 'made/modules'))
  const { jobBuilds } = pythonForms({ build: join(dir, 'made/interpreter'), modules: [{ prepared: join(dir, 'made/modules') }] }, dir)
  writeFileSync(join(dir, 'python.json'), JSON.stringify({ ...readIndex(), jobBuilds }))
  return jobBuilds
}

test('the image\'s build of an extension module is the one a job would make; the interpreter pins it and a host stores it', async () => {
  const { programs, files } = await made()
  const own = await putWasmContinuationProgram(newCas(), compileWasmContinuationSide(main, MODULE), 'public')
  const key = sideBuildKey(main, sha256(MODULE))
  assert.deepEqual(programs, { [key]: { source: 'python3/lib/hello.so', sourceSha256: sha256(MODULE), root: parseCasRef(own) } })

  const cas = newCas(), readFile = async (path: string) => new Uint8Array(readFileSync(join(dir, 'artifacts', path)))
  const ref = await pythonInterpreterPackage(cas, { index: readIndex(), readFile })
  assert.deepEqual(decodePackageNode(present(await cas.get(parseCasRef(ref), 'public')).bytes).tool?.builds, { [key]: own })
  assert.equal(await cas.get(parseCasRef(own), 'public'), null, 'preparing the image stores no job build')
  assert.deepEqual(await storeImageBuilds(cas, [parseCasRef(own)], { dir }), [parseCasRef(own)])
  assert.deepEqual(await storeImageBuilds(cas, [parseCasRef(own)], { dir }), [], 'a held build is not stored again')
  assert.deepEqual(files, Object.fromEntries(['json', 'wasm'].map(type => [`${key}.${type}`, sha256(readFileSync(join(dir, `artifacts/python-job-builds/${key}.${type}`)))])))
})

test('a file that is not the build is refused', async () => {
  const [key, { root }] = present((Object.entries(readIndex().jobBuilds.programs) as [string, { root: string }][])[0])
  appendFileSync(join(dir, 'artifacts/python-job-builds', `${key}.wasm`), '\0')
  await assert.rejects(storeImageBuilds(newCas(), [root], { dir }), { message: `IMAGE_BUILD_MISMATCH:${key}` })
  rmSync(join(dir, 'artifacts/python-job-builds', `${key}.wasm`))
  await assert.rejects(storeImageBuilds(newCas(), [root], { dir }), { message: `IMAGE_BUILD_FILE_MISSING:python-job-builds/${key}.wasm` })
})

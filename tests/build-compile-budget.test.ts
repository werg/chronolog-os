// SPDX-License-Identifier: MIT
// The builds refuse what Chronolog would refuse to compile (`wasi:module_too_complex`): a job
// program's command (scripts/build-job-programs.ts) and the Python image's interpreter and
// extension modules, in its slot and inside its wheels (scripts/build-python-image.ts), each
// with a function whose locals times blocks pass WASM_COMPILE_BUDGET. One just under passes. The
// image is checked in what a run compiles (the one-shot build, lowered and metered), which may
// pass the budget where the module does not.
import test from 'node:test'
import assert from 'node:assert/strict'
import { WASM_COMPILE_BUDGET, wasmCompileCost } from '@chronolog/peer-session/kernel'
import { assertCompileBudget } from '../scripts/build-job-programs.ts'
import { auditCompileBudget, pythonModuleBuilds } from '../scripts/build-python-image.ts'

const LOCALS = 5000

const leb = (n: number) => { const out: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b) } while (n); return out }
const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body]

/** A module whose one function has LOCALS i32 locals and `blocks` empty blocks, or loops if `loops`; a side module (with dylink.0) if `side`. */
function module(blocks: number, { side = false, loops = false } = {}) {
  const body = [1, ...leb(LOCALS), 0x7f]
  for (let i = 0; i < blocks; i++) body.push(loops ? 0x03 : 0x02, 0x40, 0x0b)
  body.push(0x0b)
  const dylink = side ? section(0, [8, ...Buffer.from('dylink.0'), 1, 4, 0, 0, 0, 0]) : []
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...dylink,
    ...section(1, [1, 0x60, 0, 0]), ...section(3, [1, 0]), ...section(10, [1, ...leb(body.length), ...body])])
}
const over = module(Math.ceil(WASM_COMPILE_BUDGET / LOCALS) + 1)
const under = module(Math.floor(WASM_COMPILE_BUDGET / LOCALS))
// Under the budget as it is, and over it once built: a loop asks whether to stop, which takes blocks around it
const half = (blocks: number) => Math.floor(WASM_COMPILE_BUDGET / LOCALS / blocks)
const builtOver = module(half(2), { loops: true }), builtOverSide = module(half(2), { side: true, loops: true })
const builtUnder = module(half(4)), builtUnderSide = module(half(4), { side: true })

/** A stored zip of `files`. */
function zip(files: [string, Uint8Array][]) {
  const local: Uint8Array[] = [], central: Buffer[] = [], end = Buffer.alloc(22)
  let offset = 0
  for (const [member, data] of files) {
    const name = Buffer.from(member), header = Buffer.alloc(30), cd = Buffer.alloc(46)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    cd.writeUInt32LE(0x02014b50)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt32LE(offset, 42)
    local.push(header, name, data)
    central.push(cd, name)
    offset += header.length + name.length + data.length
  }
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(Buffer.concat(central).length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, end])
}

test('a job program build refuses a command over the compile budget and names it', () => {
  assert.throws(() => assertCompileBudget(over, 'JOBS_PROGRAM_TOO_COMPLEX', 'artifacts/x/bin/x'),
    /JOBS_PROGRAM_TOO_COMPLEX:artifacts\/x\/bin\/x:/u, 'the build refuses a function over the compile budget')
  assert.doesNotThrow(() => assertCompileBudget(under, 'JOBS_PROGRAM_TOO_COMPLEX', 'artifacts/x/bin/x'))
})

test('the Python image refuses an interpreter, a slot module or a wheel module whose build is over the budget', () => {
  const house = (files: Record<string, Uint8Array>) => ({ files: { 'demo-1-cp313-cp313-wasi_0_0_0_wasm32.whl': zip(Object.entries(files)), 'wheelhouse.json': Buffer.from('{}') } })
  const audit = (slot: { linking?: string, files: Record<string, Uint8Array> }, wheels: ReturnType<typeof house> | null) => auditCompileBudget(pythonModuleBuilds({ linking: slot.linking ?? '', files: slot.files }, wheels, { maxMemoryBytes: 1 << 20 }))
  assert.equal(wasmCompileCost(builtOver), null, 'the module itself is under the budget')
  const dynamic = { linking: 'dynamic', files: { 'bin/python3.wasm': builtUnder, 'lib/python3.13/os.py': Buffer.from('') } }
  audit(dynamic, house({ 'demo/_x.cpython-313-wasm32-wasi-threads.so': builtUnderSide, 'demo/__init__.py': Buffer.from('') }))
  audit(dynamic, null)
  assert.throws(() => audit({ files: { 'bin/python3.wasm': builtOver } }, null),
    /^Error: PYTHON_IMAGE_TOO_COMPLEX:python3\/bin\/python3\.wasm:function_0:/u, 'the interpreter as a run compiles it')
  assert.throws(() => audit({ ...dynamic, files: { ...dynamic.files, 'lib/python3.13/site-packages/m.cpython-313-wasm32-wasi-threads.so': builtOverSide } }, null),
    /PYTHON_IMAGE_MODULE_REJECTED:python3\/lib\/python3\.13\/site-packages\/m\.cpython-313-wasm32-wasi-threads\.so:WASM_MODULE_REJECTED:compile_cost:/u, "the slot's side modules too: the build itself refuses them")
  assert.throws(() => audit(dynamic, house({ 'demo/_x.cpython-313-wasm32-wasi-threads.so': builtOverSide })),
    /PYTHON_IMAGE_MODULE_REJECTED:python-wheels\/demo-1-cp313-cp313-wasi_0_0_0_wasm32\.whl!demo\/_x\.cpython-313-wasm32-wasi-threads\.so:WASM_MODULE_REJECTED:compile_cost:/u,
    'every side module inside a wheel')
})

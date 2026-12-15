// SPDX-License-Identifier: MIT
// The builds refuse what Chronolog would refuse to compile (`wasi:module_too_complex`): a job
// program's command (scripts/build-job-programs.mjs) and the Python image's interpreter and
// extension modules, in its slot and inside its wheels (scripts/build-python-image.mjs), each
// with a function whose locals times blocks pass WASM_COMPILE_BUDGET. One just under passes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { WASM_COMPILE_BUDGET, wasmCompileCost } from '@chronolog/peer-session/kernel'
import { assertCompileBudget } from '../scripts/build-job-programs.mjs'
import { auditCompileBudget } from '../scripts/build-python-image.mjs'

const LOCALS = 5000

const leb = n => { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b) } while (n); return out }
const section = (id, body) => [id, ...leb(body.length), ...body]

/** A module whose one function has LOCALS i32 locals and `blocks` empty blocks. */
function module(blocks) {
  const body = [1, ...leb(LOCALS), 0x7f]
  for (let i = 0; i < blocks; i++) body.push(0x02, 0x40, 0x0b)
  body.push(0x0b)
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [1, 0x60, 0, 0]), ...section(3, [1, 0]), ...section(10, [1, ...leb(body.length), ...body])])
}
const over = module(Math.ceil(WASM_COMPILE_BUDGET / LOCALS) + 1)
const under = module(Math.floor(WASM_COMPILE_BUDGET / LOCALS))

/** A stored zip of `files`. */
function zip(files) {
  const local = [], central = [], end = Buffer.alloc(22)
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

test('the fixtures sit either side of the budget', () => {
  assert.ok(new WebAssembly.Module(under) && new WebAssembly.Module(over), 'both are valid modules')
  assert.deepEqual(wasmCompileCost(over), { functionIndex: 0, locals: LOCALS, blocks: Math.ceil(WASM_COMPILE_BUDGET / LOCALS) + 1 })
  assert.equal(wasmCompileCost(under), null)
})

test('a job program build refuses a command over the compile budget and names it', () => {
  assert.throws(() => assertCompileBudget(over, 'JOBS_PROGRAM_TOO_COMPLEX', 'artifacts/x/bin/x'),
    new RegExp(`^Error: JOBS_PROGRAM_TOO_COMPLEX:artifacts/x/bin/x:function_0:locals_${LOCALS}:blocks_\\d+ .*-O2 or wasm-opt --coalesce-locals`, 'u'))
  assert.doesNotThrow(() => assertCompileBudget(under, 'JOBS_PROGRAM_TOO_COMPLEX', 'artifacts/x/bin/x'))
})

test('the Python image refuses an interpreter, a slot module or a wheel module over the budget', () => {
  const house = files => ({ files: { 'demo-1-cp313-cp313-wasi_0_0_0_wasm32.whl': zip(Object.entries(files)), 'wheelhouse.json': Buffer.from('{}') } })
  const fine = { files: { 'bin/python3.wasm': under, 'lib/python3.13/os.py': Buffer.from('') } }
  auditCompileBudget(fine, house({ 'demo/_x.cpython-313-wasm32-wasi.so': under, 'demo/__init__.py': Buffer.from('') }))
  auditCompileBudget(fine, null)
  assert.throws(() => auditCompileBudget({ files: { 'bin/python3.wasm': over } }, null), /^Error: PYTHON_IMAGE_TOO_COMPLEX:bin\/python3\.wasm:function_0:/u)
  assert.throws(() => auditCompileBudget({ files: { ...fine.files, 'lib/python3.13/site-packages/m.cpython-313-wasm32-wasi.so': over } }, null),
    /PYTHON_IMAGE_TOO_COMPLEX:lib\/python3\.13\/site-packages\/m\.cpython-313-wasm32-wasi\.so:/u)
  assert.throws(() => auditCompileBudget(fine, house({ 'demo/_x.cpython-313-wasm32-wasi.so': over })),
    /PYTHON_IMAGE_TOO_COMPLEX:demo-1-cp313-cp313-wasi_0_0_0_wasm32\.whl\/demo\/_x\.cpython-313-wasm32-wasi\.so:function_0:/u)
})

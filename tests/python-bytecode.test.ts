// SPDX-License-Identifier: MIT
// Python bytecode for builds (`chronolog env lock --precompile`, scripts/build-python-image.ts) is
// compiled by the image's own CPython (packages/wasm-os/src/python-node.ts): no Python on the host.
import assert from 'node:assert/strict'
import test from 'node:test'
import { pythonBytecode } from '../packages/wasm-os/src/python-libs.ts'
import { imagePython } from './image-python.ts'
import { present } from './present.ts'
import { tempDir } from './temp-dir.ts'

const PYC = '__pycache__/demo.cpython-313.pyc'
// A sum this long nests the compiler more deeply than a metered run may call
const DEEP = 'a = 1\ntotal = ' + 'a + '.repeat(2000) + 'a\n'

/** The bytecode kept in a directory of this test's own, so that every file is compiled. */
function ownCache(t: test.TestContext) {
  const before = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = tempDir(t, 'python-bytecode-')
  t.after(() => { if (before === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = before })
}

test('the image\'s Python runs the bytecode it compiled, and a file has the same bytes alone, among others and kept', async t => {
  ownCache(t)
  const source = Buffer.from('VALUE = 1\n')
  const { demo } = await pythonBytecode({ demo: { 'demo.py': source } })
  const among = await pythonBytecode({ other: { 'deep.py': Buffer.from(DEEP), 'demo.py': source }, demo: { 'demo.py': source } })
  assert.deepEqual(among.demo, demo)
  // Hash-based and unchecked: the import takes it even beside a source that says otherwise
  const printed = await imagePython('import demo, deep\nprint(demo.VALUE, deep.total)', { files: {
    'demo.py': 'VALUE = 2\n', [PYC]: present(present(demo)[PYC]),
    'deep.py': '', '__pycache__/deep.cpython-313.pyc': present(present(among.other)['__pycache__/deep.cpython-313.pyc']),
  } })
  assert.equal(printed, '1 2001\n')
})

test('a source that does not compile is refused by name, and nothing of that run is kept', async t => {
  ownCache(t)
  const good = { 'good.py': Buffer.from('x = 1\n') }
  await assert.rejects(pythonBytecode({ demo: { ...good, 'bad.py': Buffer.from('def (:\n') } }),
    /PYTHON_PRECOMPILE_FAILED:[^]*\/pkg\/demo\/lib\/bad\.py/u)
  const { demo } = await pythonBytecode({ demo: good })
  assert.equal(present(present(demo)['__pycache__/good.cpython-313.pyc']).readUInt32LE(4), 1, 'hash-based, unchecked')
})

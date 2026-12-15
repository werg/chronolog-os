// SPDX-License-Identifier: MIT
// When pip builds a source distribution on Chronolog OS (packages/wasm-os/src/chronolog_pip.py):
// only when the OS has everything a build needs (an interpreter that loads extension modules, its
// C headers, processes for the build backend, the image's cc), and then with the OS's compiler,
// wheels first, and fixed wheel times. Otherwise pip installs wheels only, and a source-only
// project fails with a message that names the missing piece. These checks run chronolog_pip in the
// host's Python with each piece taken away in turn; tests/python-sdist-build.test.mjs (group
// python-build) builds a real sdist with pip inside the OS.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { guestCompiler } from '../packages/nix-autoport/python/image.mjs'

const SOURCE = readFileSync(new URL('../packages/wasm-os/src/chronolog_pip.py', import.meta.url), 'utf8')
const dir = mkdtempSync(join(tmpdir(), 'pip-builds-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
const compiler = join(dir, 'cc')
writeFileSync(compiler, '')
writeFileSync(join(dir, 'chronolog_pip.py'), SOURCE)

// Load the module, take away `missing`, configure pip as its import would, and report.
const PROBE = `
import importlib.machinery, json, os, sys, sysconfig
sys.path.insert(0, sys.argv[1])
for key in list(os.environ):
    if key.startswith('PIP_') or key in ('CC', 'CXX', 'LDSHARED', 'LDCXXSHARED', 'AR', 'CFLAGS', 'SOURCE_DATE_EPOCH'):
        del os.environ[key]
os.environ['PIP_FIND_LINKS'] = '/nowhere'   # so patch() does not list the wheelhouse (no pip here)
os.environ.update(json.loads(sys.argv[3]))
import chronolog_pip as pip
pip.COMPILER = sys.argv[2]
missing = sys.argv[4]
if missing == 'dlopen':
    importlib.machinery.EXTENSION_SUFFIXES.clear()
elif missing == 'headers':
    sysconfig.get_path = lambda name, *a, **k: '/nowhere'
elif missing == 'processes':
    sys.modules['_posixsubprocess'] = None
elif missing == 'compiler':
    pip.COMPILER = '/nowhere/cc'
from types import SimpleNamespace
pip.patch('pip', SimpleNamespace(_EAGER_IMPORTS=set()))
pip._skipped['srconly'] = [('sdist', 'srconly-1.0.tar.gz')]
keys = ['PIP_ONLY_BINARY', 'PIP_PREFER_BINARY', 'CC', 'CXX', 'LDSHARED', 'LDCXXSHARED', 'AR', 'CFLAGS', 'SOURCE_DATE_EPOCH']
print(json.dumps({'reason': pip.source_builds(), 'env': {k: os.environ.get(k) for k in keys}, 'refusal': pip.refusal('srconly')}))
`
function probe(missing = '', env = {}) {
  const child = spawnSync('python3', ['-I', '-c', PROBE, dir, compiler, JSON.stringify(env), missing], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout)
}

test('with everything a build needs, pip builds sdists with the OS\'s compiler, wheels first, and the user\'s own settings win', () => {
  const ready = probe()
  assert.equal(ready.reason, null)
  assert.deepEqual(ready.env, {
    PIP_ONLY_BINARY: null, PIP_PREFER_BINARY: '1', CC: 'cc', CXX: 'c++', LDSHARED: 'cc -shared', LDCXXSHARED: 'c++ -shared',
    AR: 'ar', CFLAGS: '-g0 -fPIC', SOURCE_DATE_EPOCH: '315532800',
  })
  const own = probe('', { CC: 'clang', CFLAGS: '-O1', PIP_ONLY_BINARY: ':all:' })
  assert.deepEqual([own.env.CC, own.env.CFLAGS, own.env.LDSHARED, own.env.PIP_ONLY_BINARY], ['clang', '-O1', 'cc -shared', ':all:'])
  assert.equal(own.refusal, 'srconly has only a source distribution. Building it was turned off (PIP_ONLY_BINARY), so only wheels install here.')
})

test('nearest refusals: without any one piece, pip installs wheels only and says which piece is missing', () => {
  const expected = {
    dlopen: 'makes a compiled module, which this Python cannot load (it has no dlopen)',
    headers: "needs Python's C headers, which this Python does not have",
    processes: 'runs its build backend in a separate process, which this Python cannot start',
    compiler: "needs a C compiler, and this OS has none (the image's clang adds cc)",
  }
  for (const [missing, reason] of Object.entries(expected)) {
    const run = probe(missing)
    assert.equal(run.reason, reason, missing)
    assert.deepEqual(run.env, { PIP_ONLY_BINARY: ':all:', PIP_PREFER_BINARY: null, CC: null, CXX: null, LDSHARED: null,
      LDCXXSHARED: null, AR: null, CFLAGS: null, SOURCE_DATE_EPOCH: null }, `pip builds sdists only when the OS has every piece a build needs (missing ${missing})`)
    assert.equal(run.refusal, `srconly has only a source distribution. Building it ${reason}, so only wheels install here.`)
  }
})

test('the dynamic image\'s sysconfig names the OS\'s compiler, not the build machine\'s wasi-sdk', () => {
  const sdk = '/nix/store/x-wasi-sdk-34.0'
  const data = `build_time_vars = {'AR': '${sdk}/bin/llvm-ar',\n 'CC': '${sdk}/bin/clang',\n 'CXX': '${sdk}/bin/clang++',\n` +
    ` 'LDSHARED': '${sdk}/bin/clang -shared',\n 'LDCXXSHARED': '${sdk}/bin/clang++ -shared',\n` +
    ` 'CONFIG_ARGS': "'CC=${sdk}/bin/clang' '--host=wasm32-wasip1'",\n 'OTHER': '/opt/clang'}`
  assert.equal(guestCompiler(data, sdk), "build_time_vars = {'AR': 'ar',\n 'CC': 'cc',\n 'CXX': 'c++',\n" +
    " 'LDSHARED': 'cc -shared',\n 'LDCXXSHARED': 'c++ -shared',\n" +
    ` 'CONFIG_ARGS': "'CC=${sdk}/bin/clang' '--host=wasm32-wasip1'",\n 'OTHER': '/opt/clang'}`, 'only whole values change; the configure record stays as it was')
})

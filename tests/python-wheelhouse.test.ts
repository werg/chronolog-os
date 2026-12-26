// SPDX-License-Identifier: MIT
// The wheelhouse ships each wheel with its bytecode (packages/nix-autoport/python/wheelhouse.py):
// pip on the guest compiles nothing and the image's mounts are read-only, so without it every
// import compiled its sources. Each installed .py outside tests gets a hash-based, unchecked .pyc
// from the builder's python3.13, as the image's standard library does, listed in RECORD; the
// rewritten wheel has the same bytes on every build. Runs wheelhouse.py in the image's CPython (the
// version the nix build runs it in), with `packaging` from the image's own wheels.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { imagePython } from './image-python.ts'
import { present } from './present.ts'

const SCRIPT = readFileSync(new URL('../packages/nix-autoport/python/wheelhouse.py', import.meta.url), 'utf8')

// Writes `demo` 1.0 into DIR/in (a source file, a test, a package's own .pyc, a script and a
// purelib file under .data), builds the wheelhouse into DIR/a and again into DIR/b, and prints what
// the first wheel holds and whether the second has the same bytes.
const PROBE = String.raw`
import csv, hashlib, importlib.util, io, json, os, runpy, struct, sys, zipfile
sys.path += ['/pkg/wheel-files/' + name for name in os.listdir('/pkg/wheel-files') if name.startswith('packaging-')]
script, root, out = sys.argv[1], sys.argv[2], 'a'
os.makedirs(os.path.join(root, 'in'), exist_ok=True)
wheel = os.path.join(root, 'in', 'demo-1.0-py3-none-any.whl')
files = {'demo/__init__.py': 'VALUE = 1\n', 'demo/tests/test_x.py': 'def test(): pass\n', 'demo/test_y.py': 'x = 1\n',
         'demo/own.py': 'x = 2\n', 'demo/__pycache__/own.cpython-313.pyc': 'kept',
         'demo-1.0.data/purelib/extra.py': 'y = 3\n', 'demo-1.0.data/scripts/tool.py': 'print(1)\n',
         'demo-1.0.dist-info/METADATA': 'Metadata-Version: 2.1\nName: demo\nVersion: 1.0\n',
         'demo-1.0.dist-info/WHEEL': 'Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n'}
with zipfile.ZipFile(wheel, 'w') as z:
    for path, text in files.items():
        z.writestr(path, text)
    z.writestr('demo-1.0.dist-info/RECORD', ''.join(f'{p},,\n' for p in files) + 'demo-1.0.dist-info/RECORD,,\n')
def build(out):
    sys.argv = [script, '--out', os.path.join(root, out), wheel]
    stdout, sys.stdout = sys.stdout, sys.stderr
    runpy.run_path(script, run_name='__main__')
    sys.stdout = stdout
    return open(os.path.join(root, out, 'demo-1.0-py3-none-any.whl'), 'rb').read()
first = build('a')
built = os.path.join(root, out, 'demo-1.0-py3-none-any.whl')
with zipfile.ZipFile(built) as z:
    names = z.namelist()
    pyc = {}
    for n in names:
        if n.endswith('.pyc'):
            data = z.read(n)
            pyc[n] = data.decode('latin-1') if data == b'kept' else {
                'magic': data[:4] == importlib.util.MAGIC_NUMBER, 'flags': struct.unpack('<I', data[4:8])[0],
                'hash': data[8:16] == importlib.util.source_hash(z.read(n.replace('__pycache__/', '').replace('.cpython-313.pyc', '.py')))}
    record = [row for row in csv.reader(io.StringIO(z.read('demo-1.0.dist-info/RECORD').decode()))]
    times = sorted({z.getinfo(n).date_time for n in names})
doc = json.load(open(os.path.join(root, out, 'wheelhouse.json')))
print(json.dumps({'names': names, 'pyc': pyc, 'record': record, 'times': times, 'sha256': hashlib.sha256(first).hexdigest(),
                  'entry': doc['wheels'][0], 'compiler': doc['compiler'], 'again': build('b') == first}))
`

test('each installed source file of a wheel gets hash-based bytecode in the wheel and its RECORD; the same inputs give the same bytes', async () => {
  const stdout = await imagePython(PROBE, { files: { 'wheelhouse.py': SCRIPT }, args: ['/tmp/test/wheelhouse.py', '/tmp/test/house'] })
  const run = JSON.parse(present(stdout.trim().split('\n').at(-1)))
  const compiled = { magic: true, flags: 1, hash: true }
  for (const header of Object.values(run.pyc) as ('kept' | { flags: number })[]) {
    if (header !== 'kept') assert.equal(header.flags, 1, 'hash-based, unchecked bytecode')
  }
  assert.deepEqual(run.pyc, {
    'demo/__pycache__/__init__.cpython-313.pyc': compiled,
    'demo/__pycache__/own.cpython-313.pyc': 'kept',
    'demo-1.0.data/purelib/__pycache__/extra.cpython-313.pyc': compiled,
  }, 'sources outside tests, below site-packages; a shipped .pyc is kept; no scripts')
  const rows: Record<string, [string, string]> = Object.fromEntries((run.record as [string, string, string][]).map(([path, hash, size]) => [path, [hash, size]]))
  for (const path of Object.keys(run.pyc)) assert.ok(path in rows, `RECORD lists ${path}`)
  assert.match(present(rows['demo/__pycache__/__init__.cpython-313.pyc'])[0], /^sha256=[A-Za-z0-9_-]{43}$/u)
  assert.equal(run.record.at(-1)[0], 'demo-1.0.dist-info/RECORD', 'RECORD names itself last')
  assert.equal((run.record as [string][]).filter(([path]) => path === 'demo-1.0.dist-info/RECORD').length, 1)
  assert.deepEqual(run.times, [[1980, 1, 1, 0, 0, 0]])
  assert.equal(run.entry.bytecode, 2)
  assert.match(run.compiler, /^3\.13\./u)
  assert.equal(run.entry.sha256, run.sha256, 'wheelhouse.json pins the rewritten wheel')
  assert.equal(run.again, true, 'a second build writes the same bytes')
})

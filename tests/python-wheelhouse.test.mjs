// SPDX-License-Identifier: MIT
// The wheelhouse ships each wheel with its bytecode (packages/nix-autoport/python/wheelhouse.py):
// pip on the guest compiles nothing and the image's mounts are read-only, so without it every
// import compiled its sources. Each installed .py outside tests gets a hash-based, unchecked .pyc
// from the builder's python3.13, as the image's standard library does, listed in RECORD; the
// rewritten wheel has the same bytes on every build. Runs wheelhouse.py in the host's python3.13
// (with `packaging`), as the nix build does in its own.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ownedTempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

const SCRIPT = new URL('../packages/nix-autoport/python/wheelhouse.py', import.meta.url).pathname
const dirs = []
test.after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })

// Writes `demo` 1.0 into DIR/in (a source file, a test, a package's own .pyc, a script and a
// purelib file under .data), builds the wheelhouse into DIR/<out>, and prints what the wheel holds.
const PROBE = String.raw`
import csv, importlib.util, io, json, os, struct, subprocess, sys, zipfile
script, root, out, source = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
os.makedirs(os.path.join(root, 'in'), exist_ok=True)
wheel = os.path.join(root, 'in', 'demo-1.0-py3-none-any.whl')
files = {'demo/__init__.py': source, 'demo/tests/test_x.py': 'def test(): pass\n', 'demo/test_y.py': 'x = 1\n',
         'demo/own.py': 'x = 2\n', 'demo/__pycache__/own.cpython-313.pyc': 'kept',
         'demo-1.0.data/purelib/extra.py': 'y = 3\n', 'demo-1.0.data/scripts/tool.py': 'print(1)\n',
         'demo-1.0.dist-info/METADATA': 'Metadata-Version: 2.1\nName: demo\nVersion: 1.0\n',
         'demo-1.0.dist-info/WHEEL': 'Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n'}
with zipfile.ZipFile(wheel, 'w') as z:
    for path, text in files.items():
        z.writestr(path, text)
    z.writestr('demo-1.0.dist-info/RECORD', ''.join(f'{p},,\n' for p in files) + 'demo-1.0.dist-info/RECORD,,\n')
done = subprocess.run([sys.executable, '-I', script, '--out', os.path.join(root, out), wheel], capture_output=True, text=True)
if done.returncode:
    print(json.dumps({'error': done.stderr.strip().splitlines()[-1]}))
    sys.exit(0)
if sys.version_info[:2] != (3, 13):
    # A missing compiler check must fail the refusal assertion before decoding foreign bytecode.
    print(json.dumps({'error': ''}))
    sys.exit(0)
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
print(json.dumps({'names': names, 'pyc': pyc, 'record': record, 'times': times, 'bytes': open(built, 'rb').read().hex(),
                  'entry': doc['wheels'][0], 'compiler': doc['compiler']}))
`

function build(root, out, source = 'VALUE = 1\n', python = 'python3.13') {
  const child = spawnSync(python, ['-I', '-B', '-c', PROBE, SCRIPT, root, out, source], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(present(child.stdout.trim().split('\n').at(-1)))
}

const hasPython313 = spawnSync('python3.13', ['-c', 'import packaging'], { encoding: 'utf8' }).status === 0

test('each installed source file of a wheel gets hash-based bytecode in the wheel and its RECORD; the same inputs give the same bytes', () => {
  assert.ok(hasPython313, 'python3.13 with packaging on PATH (the builder\'s Python)')
  const root = ownedTempDir('wheelhouse-')
  dirs.push(root)
  const run = build(root, 'a')
  const compiled = { magic: true, flags: 1, hash: true }
  for (const header of Object.values(run.pyc)) {
    if (header !== 'kept') assert.equal(header.flags, 1, 'hash-based, unchecked bytecode')
  }
  assert.deepEqual(run.pyc, {
    'demo/__pycache__/__init__.cpython-313.pyc': compiled,
    'demo/__pycache__/own.cpython-313.pyc': 'kept',
    'demo-1.0.data/purelib/__pycache__/extra.cpython-313.pyc': compiled,
  }, 'sources outside tests, below site-packages; a shipped .pyc is kept; no scripts')
  const rows = Object.fromEntries(run.record.map(([path, hash, size]) => [path, [hash, size]]))
  for (const path of Object.keys(run.pyc)) assert.ok(path in rows, `RECORD lists ${path}`)
  assert.match(rows['demo/__pycache__/__init__.cpython-313.pyc'][0], /^sha256=[A-Za-z0-9_-]{43}$/u)
  assert.equal(run.record.at(-1)[0], 'demo-1.0.dist-info/RECORD', 'RECORD names itself last')
  assert.equal(run.record.filter(([path]) => path === 'demo-1.0.dist-info/RECORD').length, 1)
  assert.deepEqual(run.times, [[1980, 1, 1, 0, 0, 0]])
  assert.equal(run.entry.bytecode, 2)
  assert.match(run.compiler, /^3\.13\./u)
  assert.equal(run.entry.sha256, createHash('sha256').update(readFileSync(join(root, 'a', 'demo-1.0-py3-none-any.whl'))).digest('hex'),
    'wheelhouse.json pins the rewritten wheel')
  assert.equal(build(root, 'b').bytes, run.bytes, 'a second build writes the same bytes')
})

test('nearest refusals: a source that does not compile, and a builder that is not CPython 3.13', () => {
  assert.ok(hasPython313, 'python3.13 with packaging on PATH (the builder\'s Python)')
  const root = ownedTempDir('wheelhouse-')
  dirs.push(root)
  assert.match(build(root, 'bad', 'def broken(:\n').error, /^WHEELHOUSE_COMPILE:demo-1\.0-py3-none-any\.whl:demo\/__init__\.py: /u)
  const other = ['python3.14', 'python3.12', 'python3'].find(py =>
    spawnSync(py, ['-c', 'import sys, packaging; sys.exit(sys.version_info[:2] == (3, 13))']).status === 0)
  assert.ok(other, 'another CPython with packaging on PATH')
  assert.match(build(root, 'other', 'VALUE = 1\n', other).error, /^WHEELHOUSE_COMPILER: bytecode for the guest needs CPython 3\.13/u)
})

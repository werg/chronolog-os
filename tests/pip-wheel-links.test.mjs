// SPDX-License-Identifier: MIT
// pip links an image's wheel instead of writing it (packages/wasm-os/src/chronolog_pip.py): a wheel
// from the wheelhouse whose files the image also has unpacked (/pkg/wheel-files/<wheel>) is linked
// into site-packages with one chronolog.link call, and pip writes only what it makes itself
// (RECORD, INSTALLER, REQUESTED) and any file it must mark executable. Where the link is refused (a
// one-shot run), and for any other wheel, pip writes every file. These checks run chronolog_pip and
// the image's pip in the host's Python, with a stand-in chronolog.link that copies the files;
// tests/python-pip-drive.test.mjs (group python-dynamic) installs numpy with the real call.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const SOURCE = readFileSync(new URL('../packages/wasm-os/src/chronolog_pip.py', import.meta.url), 'utf8')
const PIP_LIB = new URL('../packages/nix-autoport/artifacts/python-libs/pip/lib', import.meta.url).pathname

// A wheelhouse with one wheel and its files unpacked beside it, a stand-in chronolog module, and
// pip's own install_wheel, patched as sitecustomize patches it. Prints what happened as JSON. In
// mode 'guarded' it installs as \`pip install\` does: pip imports what it lists first, then refuses
// every import until the install ends, so nothing (not even this probe) imports chronolog before.
const PROBE = `
import json, os, sys, zipfile
root, pip_lib, mode = sys.argv[1], sys.argv[2], sys.argv[3]
sys.path[:0] = [root, pip_lib]
import chronolog_pip
chronolog_pip.WHEELHOUSE = os.path.join(root, 'pkg', 'wheels')
chronolog_pip.WHEEL_FILES = os.path.join(root, 'pkg', 'wheel-files')
chronolog_pip.DRIVE = os.path.join(root, 'mnt') + os.sep
import contextlib
guard = contextlib.nullcontext()
if mode == 'guarded':
    import pip
    chronolog_pip.patch('pip', pip)
    from pip._internal.commands import install as install_command
    install_command._eagerly_import_modules((*install_command._INTERNAL_EAGER_IMPORTS, *pip._EAGER_IMPORTS))
    guard = install_command._prevent_further_imports()
name = 'demo-1.0-py3-none-any.whl'
files = {'demo/__init__.py': 'def hello():\\n    return "hello"\\n', 'demo/tool.sh': '#!/bin/sh\\n',
         'demo-1.0.dist-info/METADATA': 'Metadata-Version: 2.1\\nName: demo\\nVersion: 1.0\\n',
         'demo-1.0.dist-info/WHEEL': 'Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n'}
house = chronolog_pip.WHEELHOUSE if mode != 'elsewhere' else os.path.join(root, 'elsewhere')
os.makedirs(house)
wheel = os.path.join(house, name)
with zipfile.ZipFile(wheel, 'w') as z:
    for path, text in files.items():
        info = zipfile.ZipInfo(path, (1980, 1, 1, 0, 0, 0))
        if path.endswith('.sh'):
            info.external_attr = 0o100755 << 16
        z.writestr(info, text)
    z.writestr('demo-1.0.dist-info/RECORD', ''.join(f'{p},,\\n' for p in files) + 'demo-1.0.dist-info/RECORD,,\\n')
for path, text in files.items():
    target = os.path.join(chronolog_pip.WHEEL_FILES, name, path)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, 'w') as f:
        f.write(text)

calls, linked = [], []
def link(source, target):  # chronolog.link, as the stand-in module calls it
    calls.append([os.path.relpath(source, root), os.path.relpath(target, root)])
    if mode == 'refused':
        raise sys.modules['chronolog'].ChronologError('chronolog:unavailable')
    count = 0
    for top, _dirs, names in os.walk(source):
        for n in names:
            src = os.path.join(top, n)
            dst = os.path.join(target, os.path.relpath(src, source))
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(src, 'rb') as a, open(dst, 'wb') as b:
                b.write(a.read())
            os.utime(dst, (0, 0))  # a write by pip would leave a later time
            linked.append(os.path.relpath(src, source))
            count += 1
    return count

import pip._internal.operations.install.wheel as wheel_module
chronolog_pip.patch('pip._internal.operations.install.wheel', wheel_module)
from pip._internal.models.scheme import Scheme
site = os.path.join(root, 'mnt', 'shared', 'site')
scheme = Scheme(platlib=site, purelib=site, headers=os.path.join(root, 'h'), scripts=os.path.join(root, 'bin'), data=os.path.join(root, 'd'))
if mode == 'guarded':
    # pip's resolver reads the wheel's metadata before it installs
    from pip._internal.metadata import FilesystemWheel, get_wheel_distribution
    get_wheel_distribution(FilesystemWheel(wheel), 'demo')
with guard:
    wheel_module.install_wheel('demo', wheel, scheme, 'demo', pycompile=False, requested=True)
installed = sorted(os.path.relpath(os.path.join(t, n), site) for t, _d, ns in os.walk(site) for n in ns)
rewritten = sorted(p for p in linked if os.stat(os.path.join(site, p)).st_mtime != 0)
with open(os.path.join(site, 'demo-1.0.dist-info', 'RECORD')) as f:
    record = sorted(line.split(',')[0] for line in f.read().splitlines())
contents = {p: open(os.path.join(site, p)).read() for p in files}
print(json.dumps({'calls': calls, 'installed': installed, 'rewritten': rewritten, 'record': record,
                  'same': contents == files, 'executable': os.access(os.path.join(site, 'demo/tool.sh'), os.X_OK)}))
`
const dirs = []
test.after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })
function probe(mode) {
  const root = mkdtempSync(join(tmpdir(), 'pip-links-'))
  dirs.push(root)
  writeFileSync(join(root, 'chronolog_pip.py'), SOURCE)
  writeFileSync(join(root, 'chronolog.py'), 'import sys\n\n\nclass ChronologError(RuntimeError):\n    pass\n\n\n'
    + 'def link(source, target):\n    return sys.modules["__main__"].link(source, target)\n')
  const child = spawnSync('python3', ['-I', '-B', '-c', PROBE, root, PIP_LIB, mode], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout.trim().split('\n').at(-1))
}

const INSTALLED = ['demo-1.0.dist-info/INSTALLER', 'demo-1.0.dist-info/METADATA', 'demo-1.0.dist-info/RECORD',
  'demo-1.0.dist-info/REQUESTED', 'demo-1.0.dist-info/WHEEL', 'demo/__init__.py', 'demo/tool.sh']

test('a wheel from the wheelhouse is linked from the image: pip writes only its own records and the executable file', () => {
  const run = probe('linked')
  assert.deepEqual(run.calls, [['pkg/wheel-files/demo-1.0-py3-none-any.whl', 'mnt/shared/site']], 'one link of the wheel\'s files')
  assert.deepEqual(run.installed, INSTALLED)
  assert.deepEqual(run.rewritten, ['demo/tool.sh'], 'pip left the linked files as the link put them, but marks the executable one')
  assert.equal(run.executable, true)
  assert.equal(run.same, true)
  assert.deepEqual(run.record, INSTALLED, 'RECORD names every installed file, linked or written')
})

test('pip imports what the link needs before it installs: inside pip\'s import guard the wheel is still linked', () => {
  const run = probe('guarded')
  assert.deepEqual(run.calls, [['pkg/wheel-files/demo-1.0-py3-none-any.whl', 'mnt/shared/site']], 'one link of the wheel\'s files')
  assert.deepEqual(run.installed, INSTALLED)
  assert.deepEqual(run.rewritten, ['demo/tool.sh'])
})

test('nearest refusals: a refused link, or a wheel from elsewhere, and pip writes every file', () => {
  const refused = probe('refused')
  assert.equal(refused.calls.length, 1, 'the link was asked for')
  assert.deepEqual([refused.installed, refused.record, refused.same], [INSTALLED, INSTALLED, true])
  const elsewhere = probe('elsewhere')
  assert.deepEqual(elsewhere.calls, [], 'a wheel that is not the image\'s is not linked')
  assert.deepEqual([elsewhere.installed, elsewhere.same], [INSTALLED, true])
})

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
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { requireImageFiles } from '../packages/wasm-os/src/os.mjs'
import { ownedTempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

const SOURCE = readFileSync(new URL('../packages/wasm-os/src/chronolog_pip.py', import.meta.url), 'utf8')
requireImageFiles()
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
    if not set(chronolog_pip.EAGER_IMPORTS).issubset(pip._EAGER_IMPORTS):
        raise AssertionError('pip must preload the wheel link imports')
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
  const root = ownedTempDir('pip-links-')
  dirs.push(root)
  writeFileSync(join(root, 'chronolog_pip.py'), SOURCE)
  writeFileSync(join(root, 'chronolog.py'), 'import sys\n\n\nclass ChronologError(RuntimeError):\n    pass\n\n\n'
    + 'def link(source, target):\n    return sys.modules["__main__"].link(source, target)\n')
  const child = spawnSync('python3', ['-I', '-B', '-c', PROBE, root, PIP_LIB, mode], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(present(child.stdout.trim().split('\n').at(-1)))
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

// pip's command line with chronolog_pip's settings installs a wheel that ships its bytecode (as the
// wheelhouse's do, nix-autoport python/wheelhouse.py): the wheel's .pyc stay as they are and pip
// compiles nothing. pip reads an environment value as the value of the option's destination, so
// `PIP_NO_COMPILE=1` (a store_false option) turned compiling on: every install parsed every source.
const CLI = `
import json, os, sys, zipfile
root, pip_lib, target = sys.argv[1], sys.argv[2], sys.argv[3]
sys.path[:0] = [root, pip_lib]
import chronolog_pip
chronolog_pip.WHEELHOUSE = os.path.join(root, 'no-wheelhouse')
import pip
chronolog_pip.patch('pip', pip)
wheel = os.path.join(root, 'demo-1.0-py3-none-any.whl')
files = {'demo/__init__.py': b'VALUE = 1\\n', 'demo/__pycache__/__init__.cpython-313.pyc': b'shipped bytecode',
         'demo-1.0.dist-info/METADATA': b'Metadata-Version: 2.1\\nName: demo\\nVersion: 1.0\\n',
         'demo-1.0.dist-info/WHEEL': b'Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n'}
with zipfile.ZipFile(wheel, 'w') as z:
    for path, data in files.items():
        z.writestr(zipfile.ZipInfo(path, (1980, 1, 1, 0, 0, 0)), data)
    z.writestr('demo-1.0.dist-info/RECORD', ''.join(f'{p},,\\n' for p in files) + 'demo-1.0.dist-info/RECORD,,\\n')
from pip._internal.cli.main import main
status = main(['install', '-q', '--no-index', '--no-deps', '--target', target, wheel])
pyc = {}
for dirpath, _, names in os.walk(target):
    for n in names:
        if n.endswith('.pyc'):
            path = os.path.join(dirpath, n)
            pyc[os.path.relpath(path, target)] = open(path, 'rb').read().decode('latin-1')
print(json.dumps({'status': status, 'compile': os.environ.get('PIP_COMPILE'), 'pyc': pyc}))
`

function installWithCli() {
  const root = ownedTempDir('pip-compile-')
  dirs.push(root)
  writeFileSync(join(root, 'chronolog_pip.py'), SOURCE)
  // Only what the run needs: none of the host's own PIP_* settings.
  const child = spawnSync('python3', ['-I', '-B', '-c', CLI, root, PIP_LIB, join(root, 'target')],
    { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root } })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(present(child.stdout.trim().split('\n').at(-1)))
}

test('pip keeps the bytecode a wheel ships and compiles none', () => {
  const run = installWithCli()
  assert.equal(run.status, 0)
  assert.equal(run.compile, '0', 'pip compiles nothing')
  assert.deepEqual(run.pyc, { 'demo/__pycache__/__init__.cpython-313.pyc': 'shipped bytecode' })
})

// pip reads index pages, metadata and wheels one address after another; chronolog_pip asks for them
// together. The stand-in device answers each request the packages below need, and keeps them.
const TOGETHER = `
import hashlib, io, json, os, sys, zipfile
root, pip_lib, target, mode = sys.argv[1:5]
sys.path[:0] = [root, pip_lib]
import chronolog, chronolog_pip
chronolog_pip.WHEELHOUSE = os.path.join(root, 'no-wheelhouse')
needs = {'top': ['left>=1', 'right', 'extra-only; extra == "x"'], 'left': ['shared<2'], 'right': ['shared', 'leaf'], 'shared': [], 'leaf': []}
pages = {}
for name, wants in needs.items():
    links = []
    for version in ('1.0', '2.0') if name == 'shared' else ('1.0',):
        info = f'{name}-{version}.dist-info'
        metadata = f'Metadata-Version: 2.1\\nName: {name}\\nVersion: {version}\\n' + ''.join(f'Requires-Dist: {w}\\n' for w in wants)
        files = {f'{name}/__init__.py': '', f'{info}/METADATA': metadata, f'{info}/WHEEL': 'Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n'}
        data = io.BytesIO()
        with zipfile.ZipFile(data, 'w') as z:
            for path, text in files.items():
                z.writestr(zipfile.ZipInfo(path, (1980, 1, 1, 0, 0, 0)), text)
            z.writestr(f'{info}/RECORD', ''.join(f'{p},,\\n' for p in files) + f'{info}/RECORD,,\\n')
        url = f'https://files.example/{name}-{version}-py3-none-any.whl'
        pages[url], pages[url + '.metadata'] = data.getvalue(), metadata.encode()
        sha = hashlib.sha256(metadata.encode()).hexdigest()
        links.append(f'<a href="{url}#sha256={hashlib.sha256(data.getvalue()).hexdigest()}" data-core-metadata="sha256={sha}">{name}-{version}-py3-none-any.whl</a>')
    pages[f'https://pypi.org/simple/{name}/'] = ('<!DOCTYPE html><html><body>' + ''.join(links) + '</body></html>').encode()
asked = []
def exchange(payload):  # what /dev/chronolog answers
    request = payload['request']
    urls = [request['url'], *request.get('also', ())]
    asked.append([url.rsplit('/simple/')[-1].rsplit('/', 1)[-1] or url.rsplit('/', 2)[-2] for url in urls])
    if mode == 'halves' and len(urls) > 1:
        return b'{"error":"http:undeliverable"}\\n'
    parts, body = [], b''
    for at, url in enumerate(urls):
        if mode == 'deferred' and at:
            parts.append({'error': 'http:deferred'})
            continue
        found = pages.get(url)
        parts.append({'status': 404 if found is None else 200, 'headers': {'content-type': 'text/html'}, 'length': len(found or b'')})
        body += found or b''
    value = {**parts[0]} if len(urls) == 1 else {'parts': parts, 'length': len(body)}
    return json.dumps({'value': value}).encode() + b'\\n' + body
chronolog._exchange = exchange
import importlib
import pip
chronolog_pip.patch('pip', pip)
for name in ('cli.index_command', 'models.search_scope', 'network.session', 'network.download', 'index.collector', 'index.package_finder', 'resolution.resolvelib.resolver'):
    chronolog_pip.patch('pip._internal.' + name, importlib.import_module('pip._internal.' + name))
from pip._internal.cli.main import main
status = main(['install', '-q', '--target', target, 'top' if mode != 'missing' else 'nothing'])
print(json.dumps({'status': status, 'asked': asked, 'installed': sorted(n for n in os.listdir(target) if n.endswith('.dist-info')) if os.path.isdir(target) else []}))
`
function together(mode) {
  const root = ownedTempDir('pip-together-')
  dirs.push(root)
  writeFileSync(join(root, 'chronolog_pip.py'), SOURCE)
  writeFileSync(join(root, 'chronolog.py'), readFileSync(new URL('../packages/wasm-os/src/chronolog.py', import.meta.url), 'utf8'))
  const child = spawnSync('python3', ['-I', '-B', '-c', TOGETHER, root, PIP_LIB, join(root, 'target'), mode], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  return { ...JSON.parse(present(child.stdout.trim().split('\n').at(-1))), stderr: child.stderr }
}

test('pip asks together for the pages, the metadata and the wheels of a tree, and decides as it does alone', () => {
  const run = together('together')
  assert.equal(run.status, 0, run.stderr)
  const tree = ['leaf-1.0.dist-info', 'left-1.0.dist-info', 'right-1.0.dist-info', 'shared-1.0.dist-info', 'top-1.0.dist-info']
  assert.deepEqual(run.installed, tree, 'the shared package both can use')
  const metadata = name => `${name}-1.0-py3-none-any.whl.metadata`
  assert.deepEqual(run.asked.slice(0, -1), [['top'], [metadata('top')], ['left', 'right'], ['left', 'right'].map(metadata),
    ['shared', 'leaf'], ['shared', 'leaf'].map(metadata)])
  assert.deepEqual(run.asked.at(-1).sort(), ['leaf', 'left', 'right', 'shared', 'top'].map(name => `${name}-1.0-py3-none-any.whl`), 'every wheel in one request')
  // Nearest cases: a receipt with room for one answer, a process that takes one, and a package nobody has
  for (const mode of ['deferred', 'halves']) assert.deepEqual([together(mode).status, together(mode).installed], [0, tree], mode)
  const missing = together('missing')
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /No matching distribution found for nothing/u)
})

// SPDX-License-Identifier: MIT
// The image's C/C++ toolchain (packages/nix-autoport/clang, packed by scripts/build-clang-image.mjs
// into clang.json): cc compiles and links in the OS, the result installs as a command and runs, C++
// throws and catches, a static library links, the same build gives the same bytes in another
// operation, a compile error is refused with clang's diagnostic and exit status, and `cc -shared`
// makes a side module that passes the wheel audit (packages/nix-autoport/python/wheel.mjs).
// Needs the image's clang.json and artifacts/clang/; without them every test here fails. Running
// `./hello` and the commands c++, g++ and clang++ also need the Chronolog pin with demo-run-io
// 7afcbae0 (`+` in names, posix_spawn of a drive path, cold runs that load a package tree at a
// time) and a rebuilt chronolog-shell.wasm.
// The dynamic main and library built here also need demo-flagship eb5a0549 and abe05d85 (the
// resumable compiler, and dlopen in resident processes) and the job builder ported to it.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { contentInStore } from '@chronolog/peer-session/log-service'
import { ContentAddressedStore, MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, osImageRoot, PREINSTALLED_DIR, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { installOsPackageFromVfs } from '../packages/wasm-os/src/install-built.mjs'
import { sideModuleInfo } from './python-recipe.mjs'
import { quickSettlement } from './helpers.mjs'
import { runPromptJob } from './dlopen-helpers.mjs'
import { present } from './present.mjs'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.mjs'

assert.ok(existsSync(join(PREINSTALLED_DIR, 'clang.json')) && existsSync(join(PREINSTALLED_DIR, 'artifacts', 'clang', 'bin', 'llvm.wasm')),
  'the image has no Clang: run scripts/fetch-clang-image.mjs (or build it: scripts/build-clang-image.mjs)')

// Publish the full toolchain once. Every test starts with its own log
// and an empty device store, loading the packages the command reads.
let image, sharedContent
test.before(async () => {
  const store = new MemoryBytesStore()
  const cas = new ContentAddressedStore({ store })
  image = (await osImageRoot(cas)).ref
  const held = await cas.reachable([image.slice('cas:sha256-'.length)])
  sharedContent = contentInStore({ store, whole: async hashes => hashes.map(hash => held.has(hash)) })
}, { timeout: 300_000 })

async function openOs(t) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), content: [sharedContent] })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: identity, creatorAccountId: 'builder',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }] })
  const open = async () => {
    const store = new MemoryBytesStore()
    // The store's defaults: a cold run loads the toolchain (75 MB of Clang, 74 MB of headers and
    // libraries) a package tree at a time and holds it for the run (maxRetainedBytes, 512 MiB).
    const app = await LogApplicationSession.open({ genesis, identity, host, store, syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' }, attest: false } })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await app.sync()
  await createOs(app, { name: 'dev', image })
  const sh = async (cmd, { stdin = null, files = {} } = {}) => {
    const put = Object.entries(files).map(([path, text]) => `printf '%s' '${Buffer.from(text).toString('base64')}' | base64 -d > ${path}`)
    const run = await runOnOs(app, { name: 'dev', cmd: [...put, cmd].join(' && '), ...(stdin !== null ? { stdin } : {}) })
    assert.ok(run.result, run.code)
    return run.result
  }
  return { app, open, sh }
}

const HELLO = '#include <stdio.h>\n#include <unistd.h>\nint main(int argc, char **argv) {\n  printf("hello from %s, %d args\\n", argv[0], argc);\n  return isatty(5) ? 9 : 3;\n}\n'

test('cc compiles and links C in the OS; the program installs as a command, runs, and rebuilds to the same bytes', { timeout: 600_000 }, async t => {
  const { app, sh } = await openOs(t)
  const built = await sh('cd /mnt && cc -O2 hello.c -o hello && sha256sum hello', { files: { '/mnt/hello.c': HELLO } })
  assert.equal(built.exitCode, 0, built.stderr)
  const sha256 = built.stdout.trim().split(/\s+/u)[0]
  assert.match(sha256, /^[0-9a-f]{64}$/u)
  // The same build in another operation, from another directory, writes the same bytes: no
  // build path, time or randomness reaches the output.
  const again = await sh('mkdir -p /mnt/b && cp /mnt/hello.c /mnt/b/ && cd /mnt/b && cc -O2 hello.c -o hello && sha256sum hello')
  assert.equal(again.stdout.trim().split(/\s+/u)[0], sha256)

  // The linked file runs by its path, before anyone installs it.
  const direct = await sh('cd /mnt && ./hello x')
  assert.deepEqual([direct.stdout, direct.exitCode], ['hello from ./hello, 2 args\n', 3])

  await installOsPackageFromVfs(app, { name: 'dev', pkgName: 'hello-c', path: '/mnt/hello', sha256 })
  const ran = await sh('hello-c a b')
  assert.equal(ran.stdout, 'hello from hello-c, 3 args\n')
  assert.equal(ran.exitCode, 3)

  // Separate compiles, a static library and a link: the steps a Makefile runs.
  const lib = await sh('cd /mnt && cc -c add.c -o add.o && cc -c mul.c -o mul.o && ar rcs libm2.a add.o mul.o && ' +
    'nm libm2.a && cc main.c -L. -lm2 -o calc && sha256sum calc', { files: {
    '/mnt/m2.h': 'int add(int, int);\nint mul(int, int);\n',
    '/mnt/add.c': '#include "m2.h"\nint add(int a, int b) { return a + b; }\n',
    '/mnt/mul.c': '#include "m2.h"\nint mul(int a, int b) { int r = 0; for (int i = 0; i < b; i++) r = add(r, a); return r; }\n',
    '/mnt/main.c': '#include <stdio.h>\n#include "m2.h"\nint main(void) { printf("%d\\n", mul(6, 7)); return 0; }\n',
  } })
  assert.equal(lib.exitCode, 0, lib.stderr)
  assert.match(lib.stdout, /T add\b[\s\S]*T mul\b/u, 'nm lists the archive members\' symbols')
  await installOsPackageFromVfs(app, { name: 'dev', pkgName: 'calc', path: '/mnt/calc', sha256: present(lib.stdout.trim().split('\n').at(-1)).split(/\s+/u)[0] })
  assert.equal((await sh('calc')).stdout, '42\n')
})

test('a compile error is refused with clang\'s diagnostic and exit status 1, and writes no output', { timeout: 300_000 }, async t => {
  const { sh } = await openOs(t)
  const failed = await sh('cd /mnt && cc bad.c -o bad; echo "status=$?"; ls bad', {
    files: { '/mnt/bad.c': 'int main(void) { return missing; }\n' } })
  assert.match(failed.stdout, /^status=1$/mu)
  assert.match(failed.stderr, /bad\.c:1:\d+: error: use of undeclared identifier 'missing'/u)
  assert.match(failed.stderr, /No such file|cannot access/u, 'no output file')
  // A link error (an undefined function) is refused the same way, by wasm-ld.
  const unlinked = await sh('cd /mnt && cc nolink.c -o nolink; echo "status=$?"', {
    files: { '/mnt/nolink.c': 'int nowhere(void);\nint main(void) { return nowhere(); }\n' } })
  assert.match(unlinked.stdout, /^status=1$/mu)
  assert.match(unlinked.stderr, /undefined symbol: nowhere/u)
  assert.match(unlinked.stderr, /^cc: hint: nothing you linked defines nowhere\. /mu)
})

test('C++ with exceptions compiles in the OS and runs as a command', { timeout: 600_000 }, async t => {
  const { app, sh } = await openOs(t)
  const source = '#include <iostream>\n#include <stdexcept>\n#include <vector>\n' +
    'int main() {\n  std::vector<int> v{1, 2, 3};\n  try { v.at(7); } catch (const std::out_of_range &) { std::cout << "out of range" << std::endl; }\n' +
    '  try { throw std::runtime_error("thrown"); } catch (const std::exception &e) { std::cout << "caught " << e.what() << std::endl; }\n  return 0;\n}\n'
  const built = await sh('cd /mnt && c++ -O2 ex.cpp -o ex && sha256sum ex', { files: { '/mnt/ex.cpp': source } })
  assert.equal(built.exitCode, 0, built.stderr)
  await installOsPackageFromVfs(app, { name: 'dev', pkgName: 'ex', path: '/mnt/ex', sha256: built.stdout.trim().split(/\s+/u)[0] })
  const ran = await sh('ex')
  assert.equal(ran.stdout, 'out of range\ncaught thrown\n')
  assert.equal(ran.exitCode, 0)
  // clang++, g++ and cc --driver-mode=g++ are the same C++ compiler: the same bytes.
  const same = await sh('cd /mnt && clang++ -O2 ex.cpp -o ex && sha256sum ex && g++ -O2 ex.cpp -o ex && sha256sum ex && cc --driver-mode=g++ -O2 ex.cpp -o ex && sha256sum ex')
  assert.equal(same.exitCode, 0, same.stderr)
  assert.deepEqual(same.stdout.trim().split('\n').map(line => line.split(/\s+/u)[0]), Array(3).fill(built.stdout.trim().split(/\s+/u)[0]))
})

test('cc -shared makes a side module the wheel audit accepts', { timeout: 300_000 }, async t => {
  const { sh } = await openOs(t)
  const ext = '#include <stdio.h>\n#include <math.h>\nvolatile double k = 2, exponent = 0.5;\n' +
    '__attribute__((visibility("default"))) void *PyInit_ext(void) { printf("%f\\n", pow(k, exponent)); return 0; }\n' +
    '__attribute__((constructor)) static void loaded(void) { puts("loaded"); }\n'
  // The flags setuptools and meson add: -lm, -pthread and GNU ld options wasm-ld lacks are dropped.
  const built = await sh('cd /mnt && cc -shared -O2 ext.c -o ext.so -lm -pthread -Wl,--as-needed -Wl,-soname,ext.so && base64 ext.so',
    { files: { '/mnt/ext.c': ext } })
  assert.equal(built.exitCode, 0, built.stderr)
  assert.equal(built.stderr, '', 'no experimental-feature warnings')
  const so = new Uint8Array(Buffer.from(built.stdout.replace(/\s+/gu, ''), 'base64'))
  const info = sideModuleInfo(so, { name: 'ext.so', init: 'PyInit_ext' })
  assert.deepEqual(info.needs, ['pow', 'printf', 'puts'])
  assert.equal(info.exceptions, null)
  assert.equal(createHash('sha256').update(so).digest('hex'), info.sha256)
})

test('Python calls the functions of an extension with as many arguments as they take', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)
  // Declared as C lets one declare them, with too few parameters or too many. NumPy has both kinds.
  const loose = `#include <Python.h>
static long kept = 7;
static PyObject *none(void) { return PyUnicode_FromString("none"); }
static PyObject *one(PyObject *self) { return PyUnicode_FromString("one"); }
static PyObject *three(PyObject *self, PyObject *arg, PyObject *kwargs) { return PyUnicode_FromFormat("three %R %s", arg, kwargs ? "more" : "NULL"); }
static PyObject *plain(PyObject *self, PyObject *arg) { return PyUnicode_FromFormat("plain %R", arg); }
static PyMethodDef functions[] = {
  {"none", (PyCFunction)(void (*)(void))none, METH_NOARGS}, {"one", (PyCFunction)(void (*)(void))one, METH_NOARGS},
  {"named", (PyCFunction)(void (*)(void))plain, METH_VARARGS | METH_KEYWORDS}, {"three", (PyCFunction)(void (*)(void))three, METH_O},
  {"plain", plain, METH_O}, {0}};
static PyObject *get(PyObject *self) { return PyLong_FromLong(kept); }
static int set(PyObject *self, PyObject *value) {
  if (!value) { PyErr_SetString(PyExc_TypeError, "it stays"); return -1; }
  kept = PyLong_AsLong(value);
  return kept == -1 && PyErr_Occurred() ? -1 : 0;
}
static PyGetSetDef attributes[] = {{"kept", (getter)(void (*)(void))get, (setter)(void (*)(void))set}, {0}};
static PyMethodDef methods[] = {{"one", (PyCFunction)(void (*)(void))one, METH_NOARGS}, {"three", (PyCFunction)(void (*)(void))three, METH_VARARGS}, {0}};
static PyTypeObject Thing = {PyVarObject_HEAD_INIT(NULL, 0) .tp_name = "loose.Thing", .tp_basicsize = sizeof(PyObject), .tp_flags = Py_TPFLAGS_DEFAULT,
  .tp_new = PyType_GenericNew, .tp_getset = attributes, .tp_methods = methods};
static struct PyModuleDef module = {PyModuleDef_HEAD_INIT, "loose", NULL, -1, functions};
PyMODINIT_FUNC PyInit_loose(void) {
  PyObject *m = PyModule_Create(&module);
  return m && PyModule_AddType(m, &Thing) == 0 ? m : NULL;
}
`
  // Often enough that the interpreter puts its specialised instructions in the place of the first ones
  const program = `import loose, copy
for turn in range(100):
    said = [loose.none(), loose.one(), loose.named(1, a=2), loose.three(3), loose.plain(4)]
    thing = loose.Thing()
    said += [thing.one(), thing.three(5, 6), thing.kept]
    thing.kept = turn
print(said, thing.kept)
for wrong in 'loose.one(1)', 'loose.plain()', 'thing.one(1)', 'del thing.kept', 'thing.kept = "x"':
    try: exec(wrong)
    except TypeError as e: print(e)
`
  const out = await sh('cd /mnt && cc -shared -O2 -I/pkg/python3/include/python3.13 loose.c -o loose.so && python3 use.py',
    { files: { '/mnt/loose.c': loose, '/mnt/use.py': program } })
  assert.equal(out.exitCode, 0, JSON.stringify(out).slice(0, 2000))
  assert.deepEqual(out.stdout.trimEnd().split('\n'), [
    "['none', 'one', 'plain (1,)', 'three 3 NULL', 'plain 4', 'one', 'three (5, 6) NULL', 98] 99",
    'loose.one() takes no arguments (1 given)', 'loose.plain() takes exactly one argument (0 given)', 'Thing.one() takes no arguments (1 given)',
    'it stays', "'str' object cannot be interpreted as an integer",
  ])
})

test('cc builds a dynamic main and cc -shared its library; the main runs as a job and loads the library while it runs', { timeout: 900_000 }, async t => {
  const { sh } = await openOs(t)
  const source = name => readFileSync(new URL(`./fixtures/dlopen-job/${name}`, import.meta.url), 'utf8')
  // The flags of Chronolog's docs/WASI_DYNAMIC_LINKING.md: the main exports everything it links and
  // imports the dl calls from the host; the library is cc -shared's side module.
  const built = await sh('cd /mnt && cc -Oz main.c -o main.wasm -Wl,--export-all -Wl,--export-table -Wl,--growable-table ' +
    '-Wl,--allow-undefined-file=chronolog-dl.syms -Wl,-u,aligned_alloc && cc -shared -Oz libprompt.c -o libprompt.so && echo built', {
    files: { '/mnt/main.c': source('main.c'), '/mnt/libprompt.c': source('libprompt.c'), '/mnt/chronolog-dl.syms': source('chronolog-dl.syms') } })
  assert.equal(built.exitCode, 0, built.stderr)
  assert.equal(built.stdout, 'built\n')
  const bytes = async path => new Uint8Array(Buffer.from((await sh(`base64 ${path}`)).stdout.replace(/\s+/gu, ''), 'base64'))
  const main = await bytes('/mnt/main.wasm')
  const lib = await bytes('/mnt/libprompt.so')
  assert.equal(sideModuleInfo(lib, { name: 'libprompt.so' }).exceptions, null)
  await runPromptJob(t, { main, lib })
})

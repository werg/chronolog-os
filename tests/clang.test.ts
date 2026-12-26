// SPDX-License-Identifier: MIT
// The image's C/C++ toolchain (packages/nix-autoport/clang, packed by scripts/build-clang-image.ts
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
import { createOs, osImageRoot, PREINSTALLED_DIR, runOnOs } from '../packages/wasm-os/src/os.ts'
import { installOsPackageFromVfs } from '../packages/wasm-os/src/install-built.ts'
import { sideModuleInfo } from './python-recipe.ts'
import { quickSettlement } from './helpers.ts'
import { runPromptJob } from './dlopen-helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

assert.ok(existsSync(join(PREINSTALLED_DIR, 'clang.json')) && existsSync(join(PREINSTALLED_DIR, 'artifacts', 'clang', 'bin', 'llvm.wasm')),
  'the image has no Clang: run scripts/fetch-clang-image.ts (or build it: scripts/build-clang-image.ts)')

// Publish the full toolchain once. Every test starts with its own log
// and an empty device store, loading the packages the command reads.
let image: string
let sharedContent: ReturnType<typeof contentInStore>
test.before(async () => {
  const store = new MemoryBytesStore()
  const cas = new ContentAddressedStore({ store })
  image = (await osImageRoot(cas)).ref
  const held = await cas.reachable([image.slice('cas:sha256-'.length)])
  sharedContent = contentInStore({ store, whole: async hashes => hashes.map(hash => held.has(hash)) })
}, { timeout: 300_000 })

async function openOs(t: { after(run: () => unknown): void }) {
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
  const sh = async (cmd: string, { stdin = null, files = {} as Record<string, string | Uint8Array> }: { stdin?: string | null, files?: Record<string, string | Uint8Array> } = {}) => {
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

test("a link of C++ named C's library directories first, as CMake does, still finds the exceptions", { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)
  const files = {
    '/mnt/half.c': 'int half(int n) { return n / 2; }\n',
    '/mnt/main.cc': `#include <cstdio>
#include <stdexcept>
extern "C" int half(int);
int main() {
  try { if (half(4) == 2) throw std::runtime_error("half"); } catch (const std::exception &e) { printf("caught %s\\n", e.what()); }
}
`,
  }
  // CMake reads the directories from the linker's call that each compiler shows
  const dirs = await sh('cd /mnt && cc -v half.c -Wl,--no-entry -o half.wasm 2>&1 | tr " " "\\n" | tr -d \'"\' | grep "^-L/pkg/" | sort -u', { files })
  assert.match(dirs.stdout, /noeh/u, JSON.stringify(dirs).slice(0, 2000))
  const named = dirs.stdout.trim().split('\n')
  const out = await sh(`cd /mnt && cc -c half.c && c++ -c main.cc && c++ ${named.join(' ')} main.o half.o -o one && c++ ${named.map(dir => '-L ' + dir.slice(2)).join(' ')} main.o half.o -o two && ./one && ./two`)
  assert.equal(out.stdout, 'caught half\ncaught half\n', JSON.stringify(out).slice(0, 2000))
  // A directory of the program's own is searched as before, and one that holds no such library is an error
  const own = await sh('cd /mnt && mkdir lib && ar rcs lib/libhalf.a half.o && c++ main.o -Llib -lhalf -o three && ./three; c++ main.o -L. -lhalf -o four; echo "exit $?"')
  assert.match(own.stdout, /^caught half\nexit [1-9]/u, JSON.stringify(own).slice(0, 2000))
})

// What packages/wasi-posix/tests/threads-test.c prints on Linux (glibc 2.43), and its exit status
const THREADS = {
  join: '8000 8000 8428 7\n0', reads: 'line 0\nline 1\nline 2\n0', waits: '-1 1\n0\n1\n0 1\n0',
  leave: 'pushed\nkey\nleft\nthe first, then the last\nat exit\n0',
  cancel: 'cleaned\nc 1\ncleaned\ns 1\ncleaned\nr 1\ncleaned\nn 1\ncleaned\nt 1\nnot yet\ncleaned\nd 1\n0',
  signals: '0\n-1 1 1\n1 0\nsigwait 1\n1 0\n1\n1 1\n0', fork: 'before child 9 1 1003\nbefore 4\n1\n0',
  c11: 'once\n1\n1\n0', attributes: 'starts 1 0 1048576\nrenamed\nstarts starts\n0',
  timers: '0 10 -1 1 1 1 1 0\n1 1 20000 20000 5 0\n1 1 3\n0 142 142 142 1\n0', shared: '0 0 0\nturn of 2\nturn of 1\nturn of 0\n60 3\n0',
  named: '1 1 2 1 1 1\n2 0 1 3 7 1 1\n0 0 0\n0', heap: '0 1 1 1\n36\n0',
}

// The same of packages/wasi-posix/tests/sockets-test.c
const SOCKETS = {
  tcp: '0 0 0 1\n10 11 12 0',
  unix: '1 0 1 1 0 0 0 1 1 1 0 1\n11 5 11 hello there 1 1 1 3 0 1\n1 0 0 0 1 1 0 0 0 0',
  pair: '0 0 IBM 0 1 137\n2 on 1 0 three 1 1 1 1\n0',
  udp: '5 ping 1 1 agai\n0',
  waits: '1 1 0 1 1 0 1 1 1 0 1 1 1 1 1 1 1\n0',
  limits: '0 0 0 1 0 1 1\n1 1 1 1 abc de\n1 1 1 1 1 1 3 \n0',
  names: '0 127.0.0.1 80 1 0 localhost 80 0.0.0.0 1 443 0 127\n0',
  told: '0 1 0 1 0 0.0.0.0 0 127.0.0.1 127.0.0.1\n0 0 4 0 4 peer 1\n0',
  child: '3 0 1 1 1 1 5 1 1 0 1 7\n0',
  gone: '0 1111 1011 1111 0 1011\n1111 1111 1 1 1 1\n0',
  rights: 'pipe:file\n0',
  passing: "1 'a' 0\n3 'bcd' 1\n1 2 'ef' 2 cut\n1 4 0 pipe\n2 'on' 2 short\n3 'two' 0\n5 0\n5 2 'to' 1\n1 1 1\n0",
  empty: '0 0 1 0 0 1 1 1 1 1 1\n::1.2.3.4 ::1 :: ::2 ::0.1.0.0 1:: 0:0:1:: fe80::1:0:0:1 2:127.0.0.1:80 10:::1:80 10:::1:80 2:127.0.0.1:80 noname \n0',
}

// What packages/wasi-posix/tests/{cpu,groups,fifo}-test.c print on Linux
const AS_LINUX = {
  cpu: `prof 1 1
virt 1
asleep 1
real 1
fsize 10 -1 1 1
lift 0
nofile 19 1 1
`,
  groups: `1 1 1 1 
1 1 1 1 1 1 0 0 1015 1015 1 
1 1 1 
5 1 1 
1 1 
1009 
`,
  fifo: `mkfifo ok
a: fifo 640 0
again File exists
nowhere No such file or directory
mknod ok
b: fifo 600 0
chmod ok
b: fifo 640 0
l: fifo 640 0
came <one><two>, end -1, 3
read 0, 0
write end No such device or address
read end ok, 0
poll 0 none
empty Resource temporarily unavailable
write 5, poll 1 data, read 5
left: poll 1 end, read 0
nobody reads: Broken pipe
both 3 2 1
the same file 1, fifo 1, size 0
renamed ok
another No such device or address
unlinked ok, still 1
signal: Interrupted system call
gone No such device or address
directory Not a directory
exclusive File exists
3 names, ok
`,
}

test('processor time, process groups and FIFOs are as on Linux', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)
  const names = Object.keys(AS_LINUX) as (keyof typeof AS_LINUX)[]
  const c = await sh(`cd /mnt && for c in ${names.join(' ')}; do echo "== $c"; cc -O2 -Wall -Werror $c.c -o $c && ./$c; echo $?; done`,
    { files: Object.fromEntries(names.map(name => [`/mnt/${name}.c`, readFileSync(new URL(`../packages/wasi-posix/tests/${name}-test.c`, import.meta.url), 'utf8')])) })
  assert.equal(c.stdout, names.map(name => `== ${name}\n${AS_LINUX[name]}0\n`).join(''), JSON.stringify(c).slice(0, 2000))
})

test('programs of one job talk over sockets as on Linux', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)
  const names = Object.keys(SOCKETS) as (keyof typeof SOCKETS)[]
  const c = await sh(`cd /mnt && cc -O2 -Wall -Werror -pthread s.c -o s -lpthread && for c in ${names.join(' ')}; do echo "== $c"; ./s $c; echo $?; done; ./s other; echo $?`,
    { files: { '/mnt/s.c': readFileSync(new URL('../packages/wasi-posix/tests/sockets-test.c', import.meta.url), 'utf8') } })
  assert.equal(c.exitCode, 0, JSON.stringify(c).slice(0, 2000))
  assert.equal(c.stdout, names.map(name => `== ${name}\n${SOCKETS[name]}\n`).join('') + '64\n')
})

test('programs with threads build and do what they do on Linux, in C and in C++', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)
  const names = Object.keys(THREADS) as (keyof typeof THREADS)[]
  const c = await sh(`cd /mnt && cc -O2 -Wall -Werror -pthread t.c -o t -lpthread && for c in ${names.join(' ')}; do echo "== $c"; ./t $c; echo $?; done; ./t other; echo $?`,
    { files: { '/mnt/t.c': readFileSync(new URL('../packages/wasi-posix/tests/threads-test.c', import.meta.url), 'utf8') } })
  assert.equal(c.exitCode, 0, JSON.stringify(c).slice(0, 2000))
  assert.equal(c.stdout, names.map(name => `== ${name}\n${THREADS[name]}\n`).join('') + '64\n')
  const cxx = await sh('cd /mnt && c++ -O2 -std=c++20 t.cc -o tt && ./tt', { files: { '/mnt/t.cc': `
#include <condition_variable>
#include <future>
#include <iostream>
#include <mutex>
#include <thread>
#include <vector>
struct Leaves { ~Leaves() { std::cout << "left\\n"; } };
static thread_local Leaves leaves;
int main() {
  std::mutex m; std::condition_variable changed; std::vector<int> given; bool done = false; int sum = 0;
  std::thread takes([&] {
    for (std::unique_lock l(m);;) {
      changed.wait(l, [&] { return done || !given.empty(); });
      if (given.empty()) return;
      sum += given.back(); given.pop_back();
    }
  });
  std::vector<std::thread> gives;
  for (int i = 1; i <= 4; i++) gives.emplace_back([&, i] { std::lock_guard l(m); given.push_back(i); changed.notify_one(); });
  for (auto &t : gives) t.join();
  { std::lock_guard l(m); done = true; }
  changed.notify_all(); takes.join();
  std::cout << sum << "\\n" << std::async(std::launch::async, [] { (void)&leaves; return 42; }).get() << "\\n";
  try { (void)std::async(std::launch::async, []() -> int { throw std::runtime_error("thrown in a thread"); }).get(); }
  catch (const std::exception &e) { std::cout << e.what() << "\\n"; }
}
` } })
  assert.deepEqual([cxx.exitCode, cxx.stdout], [0, '10\nleft\n42\nthrown in a thread\n'], JSON.stringify(cxx).slice(0, 2000))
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
  const source = (name: string) => readFileSync(new URL(`./fixtures/dlopen-job/${name}`, import.meta.url), 'utf8')
  const built = await sh('cd /mnt && cc -Oz main.c -o main.wasm && cc -shared -Oz libprompt.c -o libprompt.so && echo built', {
    files: { '/mnt/main.c': source('main.c'), '/mnt/libprompt.c': source('libprompt.c') } })
  assert.equal(built.exitCode, 0, built.stderr)
  assert.equal(built.stdout, 'built\n')
  const bytes = async (path: string) => new Uint8Array(Buffer.from((await sh(`base64 ${path}`)).stdout.replace(/\s+/gu, ''), 'base64'))
  const main = await bytes('/mnt/main.wasm')
  const lib = await bytes('/mnt/libprompt.so')
  assert.equal(sideModuleInfo(lib, { name: 'libprompt.so' }).exceptions, null)
  await runPromptJob(t, { main, lib })
})

test('strip changes a program and a library in place and keeps their modes; what cc makes has the modes the umask leaves', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)
  const out = await sh(`cd /mnt && cc -g hello.c -o hello && chmod 750 hello && before=$(wc -c < hello) && strip hello && [ $(wc -c < hello) -lt $before ] && ./hello; echo "exit $?"
cc -g -c hello.c && ar rcs libh.a hello.o && strip -g libh.a && ar t libh.a && stat -c '%a %n' hello libh.a && umask 077 && cc -c hello.c -o private.o && cc hello.c -o private && stat -c '%a %n' private.o private`, { files: { '/mnt/hello.c': HELLO } })
  assert.deepEqual([out.stdout, out.stderr], ['hello from ./hello, 1 args\nexit 3\nhello.o\n750 hello\n644 libh.a\n600 private.o\n700 private\n', ''])
})

test('a link reads only what it needs of the libraries, so an empty program costs little to make and is small', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)
  const files = { '/mnt/e.c': 'int main(void) { return 0; }\n' }
  const compiled = await sh('cd /mnt && cc -c e.c', { files }), linked = await sh('cd /mnt && cc e.o -o e && wc -c < e')
  assert.deepEqual([compiled.exitCode, linked.exitCode], [0, 0], linked.stderr)
  assert.ok(Number(linked.stdout) < 60_000, linked.stdout)
  assert.ok(linked.usage && compiled.usage)
  assert.ok(linked.usage.wasmOps < 4 * compiled.usage.wasmOps, `${linked.usage.wasmOps} to link, ${compiled.usage.wasmOps} to compile`)
})

test('cc compiles several files in one call; an error in one leaves the others compiled and tells all errors', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)
  const out = await sh(`cd /mnt && for i in $(seq 66); do echo "int f$i(void) { return $i; }" > f$i.c; done && cc -c f*.c && cc -o main main.c f*.c && ./main
cc -fsyntax-only main.c f1.c && rm f1.o f2.o && cc -c f1.c bad.c f2.c worse.c -O1; echo "exit $?"; ls f1.o f2.o bad.o; ls /tmp`, { files: {
    '/mnt/main.c': '#include <stdio.h>\nint f1(void), f66(void);\nint main(void) { printf("%d\\n", f1() + f66()); return 0; }\n',
    '/mnt/bad.c': 'int bad(void) { return no_such; }\n', '/mnt/worse.c': 'int worse(void) { return none_either; }\n',
  } })
  assert.equal(out.stdout, '67\nexit 1\nf1.o\nf2.o\n', JSON.stringify(out).slice(0, 2000))
  assert.match(out.stderr, /bad\.c:1:\d+: error: use of undeclared identifier 'no_such'[^]*worse\.c:1:\d+: error: use of undeclared identifier 'none_either'/u)
})

test('a program linked with a shared library has what it needs of it in itself', { timeout: 900_000 }, async t => {
  const { sh } = await openOs(t)
  const files = {
    '/mnt/z.c': `#include <stdlib.h>
static int made; __attribute__((constructor)) static void start(void) { made = 7; }
_Thread_local int per = 3;
int zadd(int a) { return a + made + per; }
int zheap(void) { char *p = malloc(10); int r = p != 0; free(p); return r; }
`,
    '/mnt/y.c': 'int zadd(int); int ytwice(int a) { return 2 * zadd(a); }\n',
    '/mnt/m.c': `#include <stdio.h>
int zadd(int), ytwice(int), zheap(void);
int main(void) { printf("%d %d %d\\n", zadd(1), ytwice(1), zheap()); return 0; }
`,
  }
  // With options of GNU's linker that this one has not; by its path, by -l, and one library that needs the other
  const out = await sh(`cd /mnt && cc -O2 -fPIC -c z.c y.c m.c && cc -shared -Wl,-soname,libz.so.1 -Wl,--version-script,z.map -Wl,-z,relro,-z,now -Xlinker -rpath -Xlinker /mnt -o libz.so.1.3 z.o -lc && ln -s libz.so.1.3 libz.so &&
cc -shared -o liby.so y.o -L. -lz && cc -o m1 m.o libz.so.1.3 liby.so && cc -o m2 m.o -L. -ly -lz && cc -o m3 m.o -L. -ly &&
rm lib*.so* && ./m1 && ./m2 && ./m3 && ls /tmp`, { files })
  assert.equal(out.exitCode, 0, JSON.stringify(out).slice(0, 2000))
  assert.equal(out.stdout, '11 22 1\n11 22 1\n11 22 1\n')
  // A library made elsewhere has no objects: the link is refused
  const other = await sh('cd /mnt && cc -O2 -fPIC -c y.c m.c && cc -c z.c && wasm-ld -shared --experimental-pic -o libz.so z.o; cc -o m m.o y.o -L. -lz', { files })
  assert.notEqual(other.exitCode, 0)
})

test('each thread has its own thread_local variables of a library, also a thread that was there before it', { timeout: 900_000 }, async t => {
  const { sh } = await openOs(t)
  const out = await sh('cd /mnt && c++ -O2 -shared lib.cc -o lib.so && mv lib.so first.so && c++ -O2 -shared lib.cc -o lib.so && cmp first.so lib.so && cc -O2 -c main.c && c++ main.o -o main && ./main ./lib.so && cc -O2 alone.c -o alone && ls -l alone | tr -s " " | cut -d" " -f5', {
    files: { // wasm-ld's own list of where the variables are used crashes on a function from outside that is held and not called
      '/mnt/lib.cc': `extern "C" int abs(int); extern "C" __attribute__((visibility("default"))) int (*held())(int) { return abs; }
#include <cstdio>
#include <string>
static thread_local int first = 7, only[1000];
struct Name { std::string text = "n"; ~Name() { printf("gone %s %d\\n", text.c_str(), first); fflush(stdout); } };
static thread_local Name name;
alignas(64) static thread_local char wide[64];
extern "C" __attribute__((visibility("default"))) int count(const char *add) {
  name.text += add; only[999]++; return ++first * 1000 + only[999] * 10 + (__UINTPTR_TYPE__)wide % 64;
}
`, '/mnt/main.c': `#include <dlfcn.h>
#include <pthread.h>
#include <stdio.h>
static pthread_barrier_t b; static int (*count)(const char *);
static void *work(void *a) {
  pthread_barrier_wait(&b); pthread_barrier_wait(&b); /* it was there before the library */
  int last = 0; for (int i = 0; i < 3; i++) last = count(a);
  return (void *)(long)last;
}
int main(int n, char **v) {
  pthread_t t[2]; void *r;
  pthread_barrier_init(&b, 0, 3);
  for (int i = 0; i < 2; i++) pthread_create(&t[i], 0, work, i ? "b" : "a");
  pthread_barrier_wait(&b);
  void *lib = dlopen(v[1], RTLD_NOW); if (!lib) { puts(dlerror()); return 1; }
  count = (int (*)(const char *))dlsym(lib, "count");
  printf("%d\\n", count("m")); fflush(stdout);
  pthread_barrier_wait(&b);
  for (int i = 0; i < 2; i++) { pthread_join(t[i], &r); printf("%ld\\n", (long)r); }
  printf("%d\\n", count("m")); fflush(stdout);
  return n - 2;
}
`,
      '/mnt/alone.c': '#include <stdio.h>\nint main(void) { puts("alone"); }\n' } })
  assert.equal(out.exitCode, 0, JSON.stringify(out).slice(0, 2000))
  // What g++ and glibc print
  assert.match(out.stdout, /^8010\ngone naaa 10\ngone nbbb 10\n10030\n10030\n9020\ngone nmm 9\n\d+\n$/u)
  assert.ok(Number(out.stdout.trimEnd().split('\n').at(-1)) < 500_000, 'a program that loads nothing does not have all of libc')
})

test('exceptions go through a C++ library, its own and those of the program that loads it, in each thread', { timeout: 900_000 }, async t => {
  const { sh } = await openOs(t)
  const out = await sh('cd /mnt && c++ -O2 -shared lib.cc -o lib.so && c++ -O2 main.cc -o main && ./main ./lib.so', {
    files: { '/mnt/lib.cc': `#include <cstdio>
#include <stdexcept>
#include <string>
struct Gone { ~Gone() { puts("  unwound"); } };
static void fail(int n) { Gone g; if (n > 0) throw std::runtime_error("no " + std::to_string(n)); if (n < 0) throw n; }
extern "C" __attribute__((visibility("default"))) int guarded(int n, void (*then)(int)) {
  try { fail(n); then(n); return 0; }
  catch (const std::exception &e) { printf("  library: %s\\n", e.what()); return 1; }
  catch (int code) { printf("  library: int %d\\n", code); if (code == -2) throw; return 2; }
}
`, '/mnt/main.cc': `#include <cstdio>
#include <dlfcn.h>
#include <stdexcept>
#include <thread>
typedef int (*guarded_t)(int, void (*)(int));
static void then(int) { throw std::logic_error("from the program"); }
static void calm(int) { puts("  calm"); }
int main(int, char **argv) {
  void *lib = dlopen(argv[1], RTLD_NOW);
  if (!lib) { puts(dlerror()); return 1; }
  auto guarded = (guarded_t)dlsym(lib, "guarded");
  auto all = [&] {
    printf("%d\\n", guarded(3, calm)); printf("%d\\n", guarded(-1, calm)); printf("%d\\n", guarded(0, calm)); printf("%d\\n", guarded(0, then));
    try { guarded(-2, calm); } catch (int code) { printf("program: %d\\n", code); }
  };
  all(); std::thread(all).join(); puts("end");
}
` } })
  assert.equal(out.exitCode, 0, JSON.stringify(out).slice(0, 2000))
  // What g++ and glibc print
  const one = ['  unwound', '  library: no 3', '1', '  unwound', '  library: int -1', '2', '  unwound', '  calm', '0', '  unwound', '  library: from the program', '1',
    '  unwound', '  library: int -2', 'program: -2']
  assert.deepEqual(out.stdout.trimEnd().split('\n'), [...one, ...one, 'end'])
})

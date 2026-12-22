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
import { ContentAddressedStore, MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, osImageRoot, PREINSTALLED_DIR, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { installOsPackageFromVfs } from '../packages/wasm-os/src/install-built.mjs'
import { CLANG_LIMITS } from '../packages/wasm-os/src/clang-image.mjs'
import { sideModuleInfo } from './python-recipe.mjs'
import { quickSettlement } from './helpers.mjs'
import { runPromptJob } from './dlopen-helpers.mjs'
import { present } from './present.mjs'

assert.ok(existsSync(join(PREINSTALLED_DIR, 'clang.json')) && existsSync(join(PREINSTALLED_DIR, 'artifacts', 'clang', 'bin', 'llvm.wasm')),
  'the image has no Clang: run scripts/fetch-clang-image.mjs (or build it: scripts/build-clang-image.mjs)')

// Clang needs more than an ordinary command: about 40 MiB of memory for a C++ compile, and
// 0.4 G (C hello) to 6 G (C++ with iostream) fuel. The image's manifest gives its packages these
// limits (`tool.limits`), which Chronolog applies to every run of cc and the llvm tools.
assert.deepEqual(JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'clang.json'), 'utf8')).limits, CLANG_LIMITS)

// Publish the full toolchain once. Every test starts with its own log
// and an empty device store, loading the packages the command reads.
let image, sharedContent
test.before(async () => {
  const store = new MemoryBytesStore()
  const cas = new ContentAddressedStore({ store })
  image = (await osImageRoot(cas, { exceptions: 'wasm-eh-v1' })).ref
  const held = await cas.reachable([image.slice('cas:sha256-'.length)])
  sharedContent = { store, holdsWhole: async hash => held.has(hash) }
}, { timeout: 300_000 })

async function openOs(t) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), sharedContent })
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
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
  await app.sync()
  await createOs(app, { name: 'dev', image, exceptions: 'wasm-eh-v1' })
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
  assert.doesNotMatch(failed.stderr, /cc: hint:/u, 'an error with no known cause gets no hint')
  assert.doesNotMatch(failed.stderr + unlinked.stderr, /\x1b\[/u, 'no colour when standard error is not a terminal')
  // The commonest mistakes get a plain hint after Clang's or wasm-ld's own diagnostic (tests/cc-hints.test.mjs
  // has every case); CLICOLOR_FORCE colours both, as the Desktop's terminal asks.
  const mistakes = await sh('cd /mnt && cc noinclude.c -o noinclude; cc nomain.c -o nomain; CLICOLOR_FORCE=1 cc noheader.c -o noheader; true', {
    files: { '/mnt/noinclude.c': 'int main(void) { printf("hi\\n"); return 0; }\n', '/mnt/nomain.c': 'int helper(void) { return 1; }\n',
      '/mnt/noheader.c': '#include "missing.h"\nint main(void) { return 0; }\n' } })
  assert.match(mistakes.stderr, /noinclude\.c:1:\d+: error: call to undeclared library function 'printf'/u)
  assert.match(mistakes.stderr, /^cc: hint: add #include <stdio\.h> at the top of the file: it declares printf\.$/mu)
  assert.match(mistakes.stderr, /undefined symbol: (?:main|__main_argc_argv|__main_void)\b/u)
  assert.match(mistakes.stderr, /^cc: hint: there is no main function\. /mu)
  assert.match(mistakes.stderr, /\x1b\[[0-9;]*m[^\n]*fatal error: [^\n]*'missing\.h' file not found/u, 'Clang\'s colours')
  assert.ok(mistakes.stderr.includes('\x1b[1mcc: \x1b[1;36mhint:\x1b[0m there is no header missing.h'), mistakes.stderr)
})

test('C++ with exceptions compiles in the OS and runs as a command of an OS with wasm-eh-v1', { timeout: 600_000 }, async t => {
  const { app, sh } = await openOs(t)
  const source = '#include <iostream>\n#include <stdexcept>\n#include <vector>\n' +
    'int main() {\n  std::vector<int> v{1, 2, 3};\n  try { v.at(7); } catch (const std::out_of_range &) { std::cout << "out of range" << std::endl; }\n' +
    '  try { throw std::runtime_error("thrown"); } catch (const std::exception &e) { std::cout << "caught " << e.what() << std::endl; }\n  return 0;\n}\n'
  const built = await sh('cd /mnt && c++ -O2 ex.cpp -o ex && sha256sum ex', { files: { '/mnt/ex.cpp': source } })
  assert.equal(built.exitCode, 0, built.stderr)
  await installOsPackageFromVfs(app, { name: 'dev', pkgName: 'ex', path: '/mnt/ex', sha256: built.stdout.trim().split(/\s+/u)[0], exceptions: 'wasm-eh-v1' })
  const ran = await sh('ex')
  assert.equal(ran.stdout, 'out of range\ncaught thrown\n')
  assert.equal(ran.exitCode, 0)
  // clang++, g++ and cc --driver-mode=g++ are the same C++ compiler: the same bytes.
  const same = await sh('cd /mnt && clang++ -O2 ex.cpp -o ex && sha256sum ex && g++ -O2 ex.cpp -o ex && sha256sum ex && cc --driver-mode=g++ -O2 ex.cpp -o ex && sha256sum ex')
  assert.equal(same.exitCode, 0, same.stderr)
  assert.deepEqual(same.stdout.trim().split('\n').map(line => line.split(/\s+/u)[0]), Array(3).fill(built.stdout.trim().split(/\s+/u)[0]))
  // -fno-exceptions refuses a throw at compile time.
  const refused = await sh('cd /mnt && c++ -fno-exceptions -c ex.cpp -o ex.o; echo "status=$?"')
  assert.match(refused.stdout, /^status=1$/mu)
  assert.match(refused.stderr, /cannot use 'try' with exceptions disabled/u)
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
  // Without -shared the same source is an executable without main: refused by the linker.
  const exe = await sh('cd /mnt && cc ext.c -o ext; echo "status=$?"')
  assert.match(exe.stdout, /^status=1$/mu)
  assert.match(exe.stderr, /undefined symbol: (main\b|__main_argc_argv)/u)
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

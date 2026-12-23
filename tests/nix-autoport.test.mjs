// SPDX-License-Identifier: MIT
// nixpkgs -> Chronolog OS conversion, without Nix: the check classifier on real eval output, build
// failure triage, the source scanner, bin/ sorting, store path rewriting and output validation.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { classify, scanSourceTree } from '../packages/nix-autoport/check.mjs'
import { buildFailure, failedDrvPath, symbolCategory, validateOutput } from '../packages/wasm-os/src/nix/convert.mjs'
import { judgeRun } from '../packages/wasm-os/src/nix/smoke.mjs'
import { rewriteStorePaths, sortExecutables, wasmSections } from '../packages/nix-autoport/postprocess.mjs'
import { staticElf } from './nix-autoport-fixtures/elf.mjs'
import { wasmEhGuest } from './wasm-eh-fixture.mjs'
import { ownedTempDir, tempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

const facts = JSON.parse(readFileSync(new URL('./nix-autoport-fixtures/check-facts.json', import.meta.url), 'utf8')).attrs
const verdictOf = (attr, extra = {}) => classify({ attr, ...facts[attr], ...extra })
const kinds = list => list.map(b => b.kind)

test('check verdicts from real nixpkgs eval output and source scans', () => {
  const hello = verdictOf('hello')
  assert.equal(hello.verdict, 'wasi-A', 'GNU hello needs nothing beyond Preview 1')
  assert.deepEqual(hello.targets.wasi.blockers, [])
  assert.ok(hello.targets.rv64.ok, 'it also evaluates as a static rv64 build')

  const gawk = verdictOf('gawk')
  assert.equal(gawk.verdict, 'rv64-static', 'gawk falls back to a static Linux build')
  assert.deepEqual(kinds(gawk.targets.wasi.blockers), ['processes', 'termios', 'network'], 'gawk spawns, uses terminals and sockets')
  assert.ok(gawk.targets.wasi.notes.some(n => n.includes('meta.platforms')), 'platform metadata is reported, not obeyed')

  const cowsay = verdictOf('cowsay')
  assert.deepEqual(kinds(cowsay.targets.wasi.blockers), ['script-only'], 'cowsay is a Perl program')
  assert.match(cowsay.targets.wasi.blockers[0].detail, /perl/)

  assert.deepEqual(kinds(verdictOf('micro').targets.wasi.blockers), ['go'], 'Go modules are not cross-compiled to wasip1')
  const microGo = verdictOf('micro', { goWasip1: true })
  assert.equal(microGo.verdict, 'wasi-A', 'pure-Go modules convert directly to wasip1 when enabled')
  assert.ok(microGo.targets.wasi.notes.some(n => n.includes('GOOS=wasip1')), 'Go wasip1 note recorded')
  assert.ok(kinds(verdictOf('nano').targets.wasi.blockers).includes('threads'), 'threads block WASI')
  assert.equal(verdictOf('nano').targets.wasi.blockers[0].detail, 'guest closure has ncurses', 'ncurses in the guest closure means terminals')

  const lua = verdictOf('lua5_4')
  assert.deepEqual(kinds(lua.targets.wasi.blockers), ['termios', 'processes'])
  assert.deepEqual(kinds(lua.targets.wasi.needs), ['exceptions'], 'setjmp/longjmp needs the wasm-eh-v1 profile')
  const withPosix = verdictOf('lua5_4', { posix: true })
  assert.deepEqual(withPosix.targets.wasi, lua.targets.wasi, 'the plain WASI target is predicted without the POSIX layer')
  const posix = present(withPosix.targets['wasi-posix'])
  assert.deepEqual(kinds(posix.needs).sort(), ['exceptions', 'posix-processes', 'posix-termios'],
    'a linked POSIX layer turns terminals and processes into needs; setjmp still needs wasm-eh-v1')
  assert.deepEqual(posix.blockers, [])
  assert.equal(withPosix.verdict, 'wasi-posix')
  const { hits } = facts.lua5_4.scan
  const noSetjmp = verdictOf('lua5_4', { posix: true, scan: { ...facts.lua5_4.scan, hits: { ...hits, setjmp: { count: 0, files: [] } } } })
  assert.deepEqual(kinds(present(noSetjmp.targets['wasi-posix']).needs).sort(), ['posix-processes', 'posix-termios'], 'only setjmp asks for exceptions')
  // Both are in the OS image, built from this target.
  const nano = verdictOf('nano', { posix: true }), gawkPosix = verdictOf('gawk', { posix: true })
  assert.deepEqual([nano.verdict, kinds(present(nano.targets['wasi-posix']).limits)], ['wasi-posix', ['threads']], 'nano works without its thread')
  assert.deepEqual([gawkPosix.verdict, kinds(present(gawkPosix.targets['wasi-posix']).limits)], ['wasi-posix', ['network']], 'gawk works but for /inet')
  assert.equal(verdictOf('cowsay', { posix: true }).verdict, 'rv64-static', 'a script needs its interpreter, not the POSIX layer')
  assert.equal(verdictOf('lua5_4').targets['wasi-posix'], undefined, 'no POSIX target without the library')

  assert.equal(verdictOf('figlet').verdict, 'wasi-A', 'ioctl window-size code behind #ifdef is not a terminal dependency')
  assert.equal(verdictOf('sqlite').verdict, 'rv64-static', 'the sqlite shell calls system()')

  const unevaluated = classify({ attr: 'nope', wasi: /** @type {any} an unevaluated target */ ({ error: 'attribute missing' }), rv64: /** @type {any} */ ({ error: 'attribute missing' }) })
  assert.equal(unevaluated.verdict, 'no')
  assert.equal(classify({ attr: 'x', wasi: { ...facts.hello.wasi, broken: true }, rv64: { ...facts.hello.rv64, available: false }, scan: facts.hello.scan }).verdict,
    'no', 'broken and platform-excluded packages convert to nothing')
})

test('build failures are triaged into blocker categories', () => {
  assert.deepEqual(buildFailure(`gnused-static-wasm32-unknown-wasip1> pipe.c:48:3: error: "This platform lacks a pipe function, and Gnulib doesn't provide a replacement."
error: builder for '/nix/store/1sdavh3a06cxw2fcn7z6d7i83nhrcb3n-gnused-static-wasm32-unknown-wasip1-4.10.drv' failed with exit code 2;`, 'gnused'),
  { dependency: null, kind: 'gnulib-missing', category: 'processes', detail: 'pipe' })
  const ncurses = buildFailure(`ncurses-static-wasm32-unknown-wasip1> configure: error: No termio/termios/sgtty found
error: builder for '/nix/store/7ibks2h0xpy2j98brlxi4f29f0x0qab9-ncurses-static-wasm32-unknown-wasip1-6.6.drv' failed with exit code 1;`, 'less')
  assert.deepEqual([ncurses.category, ncurses.dependency], ['termios', 'ncurses-6.6'], 'a failing dependency is named')
  assert.equal(buildFailure("sqlite-static-wasm32-unknown-wasip1> wasm-ld: error: /build/shell.o: undefined symbol: system", 'sqlite').category, 'processes')
  assert.equal(buildFailure("busybox> include/libbb.h:20:10: fatal error: 'netdb.h' file not found", 'busybox').category, 'network')
  assert.equal(buildFailure("quickjs> qjsc.c:33:10: fatal error: 'sys/wait.h' file not found", 'quickjs').category, 'processes')
  const scripts = buildFailure('chronolog-autoport-wasi-cowsay> AUTOPORT_NO_EXECUTABLES [{"name":"cowsay","reason":"script","interpreter":"/nix/store/x/bin/perl"}]', 'cowsay')
  assert.deepEqual([scripts.kind, scripts.category], ['script-only', 'script-only'])
  assert.equal(symbolCategory('tcgetattr'), 'termios')
  assert.equal(symbolCategory('pthread_create'), 'threads')
  assert.equal(symbolCategory('qsort_r'), 'posix-gap')
  assert.equal(
    failedDrvPath("error: builder for '/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-chronolog-autoport-wasi-foo.drv' failed\nFor full logs, run 'nix log /nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-foo-1.0.drv'."),
    '/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-foo-1.0.drv',
    'extracts failing drv path from nix log hint',
  )
})

test('the source scanner counts program call sites, not tests or gnulib replacements', () => {
  const root = ownedTempDir('autoport-scan-')
  try {
    const put = (path, text) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text) }
    put('pkg-1.0/src/main.c', '#include <setjmp.h>\nint main(void) { if (fork() == 0) return 0; /* popen( in a comment */ jmp_buf b; return setjmp(b); }\n')
    put('pkg-1.0/src/tty.c', 'void raw(void) { struct termios t; tcgetattr(0, &t); }\n#ifdef TIOCGWINSZ\nint w;\n#endif\n')
    put('pkg-1.0/tests/t.c', 'int t(void) { return system("true"); }\n')
    put('pkg-1.0/lib/spawn-pipe.c', '/* Copyright (C) Free Software Foundation, Inc. */\nint p(int *fd) { return pipe(fd); }\n')
    put('pkg-1.0/lib/own.c', 'int own(void) { return kill(1, 0); }\n')
    put('pkg-1.0/lib/glthread/threadlib.c', '/* Copyright (C) Free Software Foundation, Inc. */\nint t(void) { return pthread_create(0, 0, 0, 0); }\n')
    const scan = scanSourceTree(root)
    assert.equal(scan.files, 5, 'tests are skipped')
    assert.equal(scan.gnulibFiles, 2, 'gnulib modules one directory down (glthread/) are replacements too')
    assert.equal(scan.hits.threads.count, 0)
    assert.deepEqual([scan.hits.processes.count, scan.hits.processes.files], [2, ['pkg-1.0/lib/own.c', 'pkg-1.0/src/main.c']])
    assert.equal(scan.hits.termios.count, 1, 'a guarded window-size ioctl is not counted')
    assert.equal(scan.hits.setjmp.count, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Hand-encoded modules: a valid command, then one each with SIMD, shared memory and legacy EH.
const section = (id, payload) => [id, payload.length, ...payload]
const string = value => [value.length, ...Buffer.from(value)]
function command({ body = [0x0b], memory = [0, 1], tag = false } = {}) {
  const code = [0, ...body]
  return Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 0, 0]),
    ...section(3, [1, 0]),
    ...section(5, [1, ...memory]),
    ...(tag ? section(13, [1, 0, 0]) : []),
    ...section(7, [2, ...string('memory'), 2, 0, ...string('_start'), 0, 0]),
    ...section(10, [1, code.length, ...code]))
}
const MODULES = {
  good: command(),
  simd: command({ body: [0xfd, 0x0c, ...new Array(16).fill(0), 0x1a, 0x0b] }),
  threads: command({ memory: [0x03, 1, 1], body: [0x41, 0, 0xfe, 0x10, 2, 0, 0x1a, 0x0b] }),
  legacyEh: command({ tag: true, body: [0x06, 0x40, 0x07, 0, 0x0b, 0x0b] }),
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function outputDir(files, { target = 'wasi', exceptions = {} } = {}) {
  const dir = ownedTempDir('autoport-out-')
  mkdirSync(join(dir, 'bin'))
  const binaries = []
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(dir, 'bin', name), bytes)
    binaries.push({ name, file: `bin/${name}`, sha256: sha256(bytes), bytes: bytes.length, exceptions: exceptions[name] ?? null })
  }
  writeFileSync(join(dir, 'autoport.json'), JSON.stringify({ format: 'chronolog-autoport-output/v1', target, attr: 't', pname: 't', version: '1',
    primary: Object.keys(files)[0], binaries, dropped: [], data: null, storePaths: { rewritten: [], unresolved: [] } }))
  return dir
}

test('validation admits a Preview 1 command and either exception form under its profile, and rejects SIMD, threads and scripts', t => {
  const check = (files, opts) => {
    const dir = outputDir(files, opts)
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    return validateOutput(dir)
  }
  const good = check({ good: MODULES.good })
  assert.equal(good.ok, true, JSON.stringify(good))
  assert.deepEqual(good.binaries, [{ name: 'good', bytes: MODULES.good.length, errors: [], exceptions: null }])
  for (const kind of ['simd', 'threads']) {
    const bad = check({ [kind]: MODULES[kind] })
    assert.equal(bad.ok, false, `${kind} must be rejected`)
    assert.match(bad.binaries[0].errors.join(), /^ADMISSION:/u, `${kind} is refused by the runtime's admission`)
  }
  // Chronolog lowers both exception forms to plain Wasm before metering (wasi-sdk links legacy
  // try/catch from its C++ runtime with try_table from its compiler)
  const legacy = check({ eh: MODULES.legacyEh }, { exceptions: { eh: 'wasm-eh-v1' } })
  assert.equal(legacy.ok, true, 'legacy try/catch is admitted under wasm-eh-v1: ' + JSON.stringify(legacy.binaries))
  assert.equal(check({ eh: MODULES.legacyEh }).binaries[0].errors[0], 'BIN_EXCEPTIONS_MISMATCH', 'legacy try/catch needs the profile recorded too')
  const exnref = check({ eh: wasmEhGuest() }, { exceptions: { eh: 'wasm-eh-v1' } })
  assert.equal(exnref.ok, true, 'try_table/exnref is admitted under wasm-eh-v1')
  assert.equal(check({ eh: wasmEhGuest() }).binaries[0].errors[0], 'BIN_EXCEPTIONS_MISMATCH', 'the profile a module needs must be recorded')
  const script = check({ good: MODULES.good, helper: Buffer.from('#!/bin/sh\necho hi\n') })
  assert.equal(script.ok, false, 'a script in bin/ fails validation')
  assert.deepEqual(present(script.binaries.find(b => b.name === 'helper')).errors, ['BIN_SCRIPT'], 'a script in bin/ is reported as a script')
  const tampered = outputDir({ good: MODULES.good })
  t.after(() => rmSync(tampered, { recursive: true, force: true }))
  writeFileSync(join(tampered, 'bin', 'good'), MODULES.simd)
  assert.deepEqual(validateOutput(tampered).binaries[0].errors, ['BIN_DIGEST_MISMATCH'], 'a changed binary no longer matches its recorded digest')
  assert.deepEqual(check({ good: MODULES.good }, { target: 'rv64' }).binaries[0].errors, ['BIN_NOT_ELF'], 'an rv64 output holds ELF files only')
  assert.equal(check({ hello: staticElf() }, { target: 'rv64' }).ok, true, 'a static RISC-V ELF is admitted')
  assert.deepEqual(check({ hello: staticElf({ machine: 62 }) }, { target: 'rv64' }).binaries[0].errors, ['ELF_MACHINE:62'], 'an x86-64 ELF is refused')
  assert.match(check({ hello: staticElf({ interp: true }) }, { target: 'rv64' }).binaries[0].errors.join(), /^ELF_NOT_STATIC:/u,
    'a dynamically linked ELF is refused')
})

test('a program that refuses --version itself has started; one that was killed or says nothing has not', () => {
  const run = (/** @type {number} */ exitCode, stderr = 'usage: lha [-]{axelvupdmct}') => judgeRun({ exitCode, stdout: '', stderr }).pass
  assert.deepEqual([run(0, ''), run(2), run(255)], [true, true, true])
  assert.deepEqual([run(255, ''), run(127), run(137)], [false, false, false])
})

test('conversion drops scripts from bin/ and rewrites carried store paths at equal length', t => {
  const dir = tempDir(t, 'autoport-bin-')
  writeFileSync(join(dir, 'figlet'), MODULES.good)
  writeFileSync(join(dir, 'figlist'), '#!/nix/store/0000000000000000000000000000000a-bash-5.3/bin/sh\nls\n')
  writeFileSync(join(dir, 'README'), 'not a program\n')
  writeFileSync(join(dir, '['), MODULES.good)
  const { candidates, dropped } = sortExecutables(dir, 'wasi')
  assert.deepEqual(candidates.map(c => c.name), ['figlet'])
  assert.deepEqual(dropped.map(d => [d.name, d.reason]), [['README', 'unknown file format'], ['[', 'not a command name'], ['figlist', 'script']])
  assert.equal(dropped[2].interpreter, '/nix/store/0000000000000000000000000000000a-bash-5.3/bin/sh')
  assert.deepEqual(sortExecutables(dir, 'rv64').candidates, [], 'a wasm file is not an rv64 executable')

  const own = '/nix/store/371rn24yn3m8l276xz14laazfgl69hdb-figlet-static-wasm32-unknown-wasip1-2.2.5'
  const other = '/nix/store/niqsa6mxqsyax9lzbm261a2ml6m71vb6-perl-5.42.3'
  const text = `\0${own}/share/figlet\0${own}/share/locale\0${other}/bin/perl\0`
  const out = rewriteStorePaths(Buffer.from(text, 'latin1'), { ownPaths: [own], carried: new Set(['figlet']), prefix: '/pkg/figlet/lib' })
  const rewritten = Buffer.from(out.bytes).toString('latin1')
  assert.equal(rewritten.length, text.length, 'string literals keep their size')
  assert.equal(rewritten.split('\0')[1], '/pkg/figlet/lib' + '/'.repeat(own.length - 15) + '/share/figlet', 'padding is extra slashes')
  assert.deepEqual(out.rewritten, [`${own}/share/figlet`])
  assert.deepEqual(out.unresolved, [own, other].sort(), 'uncarried data and other packages stay reported')
  const bash = '/nix/store/niqsa6mxqsyax9lzbm261a2ml6m71vb6-bash-5.3'
  const commands = rewriteStorePaths(Buffer.from(`\0${bash}/bin/bash\0${other}/bin/perl\0${other}/bin\0`, 'latin1'),
    { ownPaths: [own], carried: new Set(), prefix: '/pkg/figlet/lib', commands: true })
  const [, shell, perl, binDir] = Buffer.from(commands.bytes).toString('latin1').split('\0')
  assert.equal(shell, '/bin/sh'.padStart(bash.length + 9, '/'), 'the shell is the one the OS has')
  assert.equal(perl, '/bin/perl'.padStart(other.length + 9, '/'))
  assert.equal(binDir, `${other}/bin`, 'a directory names no command')
  assert.deepEqual(commands.unresolved, [other])
  assert.equal(wasmSections(wasmEhGuest()).usesExceptions, true)
  assert.equal(wasmSections(MODULES.good).usesExceptions, false)
})

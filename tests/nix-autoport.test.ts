// SPDX-License-Identifier: MIT
// nixpkgs -> Chronolog OS conversion, without Nix: the check classifier on real eval output, bin/
// sorting, store path rewriting and output validation.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { classify } from '../packages/nix-autoport/check.ts'
import { validateOutput } from '../packages/wasm-os/src/nix/convert.ts'
import { rewriteStorePaths, sortExecutables } from '../packages/nix-autoport/postprocess.mjs'
import { staticElf } from './nix-autoport-fixtures/elf.ts'
import { wasmEhGuest } from './wasm-eh-fixture.ts'
import { ownedTempDir, tempDir } from './temp-dir.ts'
import { present } from './present.ts'

const facts = JSON.parse(readFileSync(new URL('./nix-autoport-fixtures/check-facts.json', import.meta.url), 'utf8')).attrs
const verdictOf = (attr: string, extra: Record<string, unknown> = {}) => classify({ attr, ...facts[attr], ...extra })
const kinds = (list: { kind: string }[]) => list.map(b => b.kind)

test('check verdicts from real nixpkgs eval output and source scans', () => {
  const hello = verdictOf('hello')
  assert.equal(hello.verdict, 'wasi-A', 'GNU hello needs nothing beyond Preview 1')
  assert.deepEqual(hello.targets.wasi.blockers, [])
  const gawk = verdictOf('gawk')
  assert.equal(gawk.verdict, 'rv64-static', 'gawk falls back to a static Linux build')
  assert.deepEqual(kinds(gawk.targets.wasi.blockers), ['processes', 'termios', 'network'], 'gawk spawns, uses terminals and sockets')
  const cowsay = verdictOf('cowsay')
  assert.deepEqual(kinds(cowsay.targets.wasi.blockers), ['script-only'], 'cowsay is a Perl program')
  assert.deepEqual(kinds(verdictOf('micro').targets.wasi.blockers), ['go'], 'Go modules are not cross-compiled to wasip1')
  const lua = verdictOf('lua5_4', { posix: true })
  assert.equal(lua.verdict, 'wasi-posix', 'a linked POSIX layer turns terminals and processes into needs')
  assert.deepEqual(kinds(present(lua.targets['wasi-posix']).needs).sort(), ['posix-processes', 'posix-termios'])
  assert.equal(verdictOf('cowsay', { posix: true }).verdict, 'rv64-static', 'a script needs its interpreter, not the POSIX layer')
  assert.equal(verdictOf('figlet').verdict, 'wasi-A', 'ioctl window-size code behind #ifdef is not a terminal dependency')

  const unevaluated = classify({ attr: 'nope', wasi: { error: 'attribute missing' }, rv64: { error: 'attribute missing' } } as Parameters<typeof classify>[0])
  assert.equal(unevaluated.verdict, 'no')
  assert.equal(classify({ attr: 'x', wasi: { ...facts.hello.wasi, broken: true }, rv64: { ...facts.hello.rv64, available: false }, scan: facts.hello.scan }).verdict,
    'no', 'broken and platform-excluded packages convert to nothing')
})

// Hand-encoded modules: a valid command, then one each with SIMD, relaxed SIMD, shared memory and legacy EH.
const section = (id: number, payload: number[]) => [id, payload.length, ...payload]
const string = (value: string) => [value.length, ...Buffer.from(value)]
function command({ body = [0x0b], memory = [0, 1], tag = false }: { body?: number[], memory?: number[], tag?: boolean } = {}) {
  const code = [0, ...body]
  return Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 0, 0]),
    ...section(3, [1, 0]),
    ...section(5, [1, ...memory]),
    ...(tag ? section(13, [1, 0, 0]) : []),
    ...section(7, [2, ...string('memory'), 2, 0, ...string('_start'), 0, 0]),
    ...section(10, [1, code.length, ...code]))
}
const VECTOR = [0xfd, 0x0c, ...new Array(16).fill(0)]
const MODULES: Record<string, Uint8Array> = {
  good: command(),
  simd: command({ body: [...VECTOR, 0x1a, 0x0b] }),
  // i8x16.relaxed_swizzle: what it answers for an index past the end is the machine's choice
  relaxedSimd: command({ body: [...VECTOR, ...VECTOR, 0xfd, 0x80, 0x02, 0x1a, 0x0b] }),
  threads: command({ memory: [0x03, 1, 1], body: [0x41, 0, 0xfe, 0x10, 2, 0, 0x1a, 0x0b] }),
  legacyEh: command({ tag: true, body: [0x06, 0x40, 0x07, 0, 0x0b, 0x0b] }),
}
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function outputDir(files: Record<string, Uint8Array>, { target = 'wasi' } = {}) {
  const dir = ownedTempDir('autoport-out-')
  mkdirSync(join(dir, 'bin'))
  const binaries: { name: string, file: string, sha256: string, bytes: number }[] = []
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(dir, 'bin', name), bytes)
    binaries.push({ name, file: `bin/${name}`, sha256: sha256(bytes), bytes: bytes.length })
  }
  writeFileSync(join(dir, 'autoport.json'), JSON.stringify({ format: 'chronolog-autoport-output/v1', target, attr: 't', pname: 't', version: '1',
    primary: Object.keys(files)[0], binaries, dropped: [], data: null, storePaths: { rewritten: [], unresolved: [] } }))
  return dir
}

test('validation admits a Preview 1 command with SIMD and either exception form, and rejects relaxed SIMD, scripts, and threads without the POSIX layer', t => {
  const check = (files: Record<string, Uint8Array>, opts?: { target?: string }) => {
    const dir = outputDir(files, opts)
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    return validateOutput(dir)
  }
  const goodBytes = present(MODULES.good), simdBytes = present(MODULES.simd), threadsBytes = present(MODULES.threads), legacyEhBytes = present(MODULES.legacyEh)
  const good = check({ good: goodBytes })
  assert.equal(good.ok, true, JSON.stringify(good))
  assert.deepEqual(good.binaries, [{ name: 'good', bytes: goodBytes.length, errors: [] }])
  const simd = check({ simd: simdBytes })
  assert.equal(simd.ok, true, 'SIMD is admitted: ' + JSON.stringify(simd.binaries))
  for (const kind of ['relaxedSimd', 'threads']) {
    const bad = check({ [kind]: present(MODULES[kind]) })
    assert.equal(bad.ok, false, `${kind} must be rejected`)
    // Threads wait and wake through calls that only the POSIX layer's programs may make
    assert.match(present(bad.binaries[0]).errors.join(), kind === 'threads' ? /ABI:Forbidden host import: wasi_ext\.futex_/u : /ADMISSION:/u, `why ${kind} is refused`)
  }
  const threads = check({ threads: threadsBytes }, { target: 'wasi-posix' })
  assert.equal(threads.ok, true, JSON.stringify(threads.binaries))
  // Chronolog lowers both exception forms to plain Wasm before metering (wasi-sdk links legacy
  // try/catch from its C++ runtime with try_table from its compiler)
  const legacy = check({ eh: legacyEhBytes })
  assert.equal(legacy.ok, true, 'legacy try/catch is admitted: ' + JSON.stringify(legacy.binaries))
  const exnref = check({ eh: wasmEhGuest() })
  assert.equal(exnref.ok, true, 'try_table/exnref is admitted')
  const script = check({ good: goodBytes, helper: Buffer.from('#!/bin/sh\necho hi\n') })
  assert.equal(script.ok, false, 'a script in bin/ fails validation')
  assert.deepEqual(present(script.binaries.find(b => b.name === 'helper')).errors, ['BIN_SCRIPT'], 'a script in bin/ is reported as a script')
  const tampered = outputDir({ good: goodBytes })
  t.after(() => rmSync(tampered, { recursive: true, force: true }))
  writeFileSync(join(tampered, 'bin', 'good'), simdBytes)
  assert.deepEqual(present(validateOutput(tampered).binaries[0]).errors, ['BIN_DIGEST_MISMATCH'], 'a changed binary no longer matches its recorded digest')
  assert.deepEqual(present(check({ good: goodBytes }, { target: 'rv64' }).binaries[0]).errors, ['BIN_NOT_ELF'], 'an rv64 output holds ELF files only')
  assert.equal(check({ hello: staticElf() }, { target: 'rv64' }).ok, true, 'a static RISC-V ELF is admitted')
  assert.match(present(check({ hello: staticElf({ interp: true }) }, { target: 'rv64' }).binaries[0]).errors.join(), /^ELF_NOT_STATIC:/u,
    'a dynamically linked ELF is refused')
})

test('conversion drops scripts from bin/ and rewrites carried store paths at equal length', t => {
  const dir = tempDir(t, 'autoport-bin-')
  const goodBytes = present(MODULES.good)
  writeFileSync(join(dir, 'figlet'), goodBytes)
  writeFileSync(join(dir, 'figlist'), '#!/nix/store/0000000000000000000000000000000a-bash-5.3/bin/sh\nls\n')
  writeFileSync(join(dir, 'README'), 'not a program\n')
  writeFileSync(join(dir, '['), goodBytes)
  const { candidates, dropped } = sortExecutables(dir, 'wasi')
  assert.deepEqual(candidates.map(c => c.name), ['figlet'])
  assert.deepEqual(dropped.map(d => [d.name, d.reason]), [['README', 'unknown file format'], ['[', 'not a command name'], ['figlist', 'script']])
  assert.equal(present(dropped[2]).interpreter, '/nix/store/0000000000000000000000000000000a-bash-5.3/bin/sh')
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
})

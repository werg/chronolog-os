// SPDX-License-Identifier: MIT
// The image's cc driver (packages/nix-autoport/clang/driver.c) passes Clang's and wasm-ld's
// diagnostics on, coloured when its standard error wants colour, and after a failed build adds a
// plain hint for the commonest mistakes. The driver is plain POSIX C, so this test builds it
// natively with the host's C compiler, pointed at a stand-in for /pkg/llvm that answers with
// canned diagnostics, and checks what the driver makes of them. The real toolchain's diagnostics
// are checked in the OS by tests/clang.test.mjs (the clang group).
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const DRIVER = new URL('../packages/nix-autoport/clang/driver.c', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'cc-hints-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))

// The stand-in for /pkg/llvm: records each call's arguments, and answers a `-###` plan, a -cc1
// compile and a link with what the environment says.
const LLVM = join(dir, 'llvm')
writeFileSync(LLVM, `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
case " $* " in
  *" -### "*) printf '%b' "$FAKE_PLAN" >&2; exit "\${FAKE_PLAN_RC:-0}" ;;
  *" -cc1 "*|*" -c "*|*" -fsyntax-only "*) printf '%b' "$FAKE_COMPILE" >&2; exit "\${FAKE_COMPILE_RC:-0}" ;;
  *) printf '%b' "$FAKE_LINK" >&2; exit "\${FAKE_LINK_RC:-0}" ;;
esac
`)
chmodSync(LLVM, 0o755)
const CC = join(dir, 'cc')
execFileSync('cc', ['-O0', '-w', `-DLLVM="${LLVM}"`, '-o', CC, DRIVER])

const PLAN = ' "" "clang" "-cc1" "-o" "/tmp/hello-1.o" "hello.c"\\n "/pkg/llvm/bin/wasm-ld" "-o" "hello" "/tmp/hello-1.o"\\n'
let calls = 0
/** Run `cc args` with the stand-in's answers in `fake` and the environment in `env`. */
function cc(args, { fake = {}, env = {} } = {}) {
  const log = join(dir, `log-${++calls}`)
  writeFileSync(log, '')
  const run = spawnSync(CC, args, { cwd: dir, argv0: 'cc', encoding: 'utf8',
    env: { PATH: process.env.PATH, FAKE_LOG: log, FAKE_PLAN: PLAN, ...fake, ...env } })
  return { status: run.status, stderr: run.stderr, calls: readFileSync(log, 'utf8').trim().split('\n') }
}
const hints = stderr => stderr.split('\n').filter(line => line.startsWith('cc: hint: '))

test('a missing header, a function used before its header, no main and an undefined symbol each get a plain hint', () => {
  const header = cc(['-c', 'hello.c'], { fake: { FAKE_COMPILE: "hello.c:1:10: fatal error: 'stdoi.h' file not found\\n", FAKE_COMPILE_RC: '1' } })
  assert.equal(header.status, 1)
  assert.ok(header.stderr.startsWith("hello.c:1:10: fatal error: 'stdoi.h' file not found\n"), 'Clang\'s own diagnostic comes first, unchanged')
  assert.deepEqual(hints(header.stderr), ["cc: hint: there is no header stdoi.h in this OS's C library or in any -I folder. Check its name; for a header of your own, add -I<folder>."])

  const undeclared = cc(['-c', 'hello.c'], { fake: { FAKE_COMPILE_RC: '1', FAKE_COMPILE:
    "hello.c:2:3: error: call to undeclared library function 'printf' with type 'int (const char *, ...)'; ISO C99 and later do not support implicit function declarations\\n" +
    "hello.c:3:3: error: call to undeclared function 'greet'; ISO C99 and later do not support implicit function declarations\\n" } })
  assert.deepEqual(hints(undeclared.stderr), [
    'cc: hint: add #include <stdio.h> at the top of the file: it declares printf.',
    'cc: hint: greet is used before anything declares it. Include the header that declares it, or declare it above its first use.',
  ])

  // A link: the driver asks for the plan, runs the compile, then wasm-ld fails.
  const noMain = cc(['hello.c', '-o', 'hello'], { fake: { FAKE_LINK_RC: '1', FAKE_LINK:
    'wasm-ld: error: /pkg/cc/lib/sysroot/lib/wasm32-wasip1/libc.a(__main_void.o): undefined symbol: __main_argc_argv\\n' +
    'wasm-ld: error: /tmp/hello-1.o: undefined symbol: nowhere\\n' } })
  assert.equal(noMain.status, 1)
  assert.equal(noMain.calls.length, 3, 'plan, compile, link')
  assert.match(noMain.stderr, /undefined symbol: __main_argc_argv\n/u)
  assert.deepEqual(hints(noMain.stderr), [
    'cc: hint: there is no main function. A program starts at int main(void) or int main(int argc, char **argv). To build a library instead, use cc -c (an object file) or cc -shared (a library to load).',
    'cc: hint: nothing you linked defines nowhere. Add the .c file that defines it to the command (cc main.c other.c), or the library that has it (-l<name>).',
  ])

  // The plan itself fails: an input that is not there.
  const missing = cc(['helo.c', '-o', 'hello'], { fake: { FAKE_PLAN: "clang: error: no such file or directory: 'helo.c'\\n", FAKE_PLAN_RC: '1' } })
  assert.equal(missing.status, 1)
  assert.deepEqual(hints(missing.stderr), ['cc: hint: there is no helo.c in this folder. Check the name, or run ls to see what is here.'])
  const library = cc(['hello.c', '-lfoo'], { fake: { FAKE_LINK: 'wasm-ld: error: unable to find library -lfoo\\n', FAKE_LINK_RC: '1' } })
  assert.deepEqual(hints(library.stderr), ['cc: hint: this OS has no library foo. libm and libdl are part of its C library; for another library, build it here first and pass -L<folder>.'])
})

test('nearest refusals: a success with a warning, and an error with no known cause, get no hint', () => {
  const warned = cc(['-c', 'hello.c'], { fake: { FAKE_COMPILE: "hello.c:2:7: warning: unused variable 'x' [-Wunused-variable]\\n" } })
  assert.equal(warned.status, 0)
  assert.equal(warned.stderr, "hello.c:2:7: warning: unused variable 'x' [-Wunused-variable]\n", 'the warning, passed on')
  const other = cc(['-c', 'bad.c'], { fake: { FAKE_COMPILE: "bad.c:1:25: error: use of undeclared identifier 'missing'\\n", FAKE_COMPILE_RC: '1' } })
  assert.equal(other.status, 1)
  assert.deepEqual(hints(other.stderr), [])
  // A hint on a success would be noise: the same undeclared-function text as a warning (C89).
  const c89 = cc(['-std=c89', '-c', 'hello.c'], { fake: { FAKE_COMPILE: "hello.c:2:3: warning: implicit declaration of function 'printf'\\n" } })
  assert.equal(c89.status, 0)
  assert.deepEqual(hints(c89.stderr), [], 'cc hints only after a failed build')
})

test('colour: CLICOLOR_FORCE turns it on for Clang and wasm-ld, NO_COLOR and the caller\'s own flag win, and hints match through it', () => {
  const RED = "\\033[1mhello.c:2:3: \\033[0;1;31merror: \\033[0m\\033[1mcall to undeclared library function '\\033[0;1mstrlen\\033[1m' with type 'unsigned long (const char *)'\\033[0m\\n"
  const forced = cc(['hello.c', '-o', 'hello'], { env: { CLICOLOR_FORCE: '1' }, fake: { FAKE_COMPILE: RED, FAKE_COMPILE_RC: '1' } })
  assert.ok(forced.calls[0].includes('-fcolor-diagnostics') && forced.calls[0].includes('-Wl,--color-diagnostics'), forced.calls[0])
  assert.equal(forced.status, 1)
  assert.ok(forced.stderr.includes('\x1b[0;1;31merror: '), 'Clang\'s colours are passed on')
  assert.ok(forced.stderr.endsWith('\x1b[1mcc: \x1b[1;36mhint:\x1b[0m add #include <string.h> at the top of the file: it declares strlen.\n'), JSON.stringify(forced.stderr))
  for (const [env, args] of [[{ CLICOLOR_FORCE: '1', NO_COLOR: '1' }, ['-c', 'hello.c']], [{ CLICOLOR_FORCE: '0' }, ['-c', 'hello.c']],
    [{ CLICOLOR_FORCE: '1' }, ['-fno-color-diagnostics', '-c', 'hello.c']], [{ TERM: 'xterm' }, ['-c', 'hello.c']]]) {
    const plain = cc(args, { env, fake: { FAKE_COMPILE: "hello.c:1:10: fatal error: 'x.h' file not found\\n", FAKE_COMPILE_RC: '1' } })
    assert.equal(plain.calls[0].split(' ').filter(arg => arg === '-fcolor-diagnostics').length, 0, JSON.stringify(env))
    assert.equal(hints(plain.stderr).length, 1, 'an uncoloured hint')
  }
})

test('C++ searches the matching wasi-sdk headers unless the caller disables them', () => {
  const plan = (...args) => cc(['--driver-mode=g++', ...args, 'main.cpp']).calls[0]
  assert.match(plan(), /-isystem \/pkg\/clang\/lib\/sysroot\/include\/wasm32-wasip1\/eh\/c\+\+\/v1 /u)
  assert.match(plan('-fno-exceptions'), /\/noeh\/c\+\+\/v1 /u)
  for (const flag of ['-nostdinc', '-nostdinc++', '-nostdlibinc']) assert.doesNotMatch(plan(flag), /\/c\+\+\/v1 /u)
  assert.doesNotMatch(cc(['main.c']).calls[0], /\/c\+\+\/v1 /u)
})

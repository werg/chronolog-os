// SPDX-License-Identifier: MIT
// C++ exceptions in foreground jobs: Chronolog's compiler (compileWasmContinuation, which the job
// builder uses) lowers Wasm exception handling to plain Wasm before it instruments a program, so a
// C++ program throws and catches across its waits for terminal input. The process forks while an
// exception unwinds, each copy continues its own exception, an escaping rethrow is refused, and
// replicas that execute or trust the steps reach the same processes. The program is
// tests/fixtures/cxx-exceptions; the image's Lua uses setjmp/longjmp as Wasm exceptions.
// Needs the Chronolog pin with demo-flagship eb5a0549 (the shipped compiler with exception lowering)
// and the job builder ported to it (scripts/build-job-programs.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileWasmContinuation } from '@chronolog/peer-session/kernel'
import { putJobProgram } from '../packages/wasm-os/src/jobs.mjs'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.mjs'
import { forkProc, spawnProc, stepProc } from '../packages/wasm-os/src/proc-tree.mjs'
import { buildJobProgram, terminalCommands } from '../scripts/build-job-programs.mjs'
import { openJobOs, osDevConfig, plain } from './job-helpers.mjs'
import { present } from './present.mjs'

const source = new Uint8Array(readFileSync(new URL('./fixtures/cxx-exceptions/main.wasm', import.meta.url)))
const permissions = /** @type {import('../packages/wasm-os/src/shapes.mjs').ProcPermissions} */ ({ compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' })

test('the fixture uses Wasm exceptions, and the job program has none left', async () => {
  assert.equal(createHash('sha256').update(source).digest('hex'), '4f18007a55f7405889e4ba44d03f394084a331dd8a8774bc074a870d1d2bc986')
  assert.ok(WebAssembly.validate(source))
  const compiled = await buildJobProgram(source)
  // A tag section (id 13) is what an exception-handling module carries; the lowered program has none.
  const sections = bytes => {
    const ids = []
    let at = 8
    while (at < bytes.length) {
      ids.push(bytes[at++])
      let size = 0, shift = 0, b
      do { b = bytes[at++]; size |= (b & 0x7f) << shift; shift += 7 } while (b & 0x80)
      at += size
    }
    return ids
  }
  assert.ok(sections(source).includes(13), 'the source has a tag section')
  assert.ok(!sections(compiled.bytes).includes(13), 'the job program has no tag section')
  // The exception in flight is a mutable i64 global, kept by every checkpoint.
  assert.ok(compiled.globals.filter(g => g.type === 'i64').length >= 2, JSON.stringify(compiled.globals))
  // The program records the profile a process builds its side modules with: it stops at waits and
  // at the first fuel check after each quantum's fuel (a job runs in slices).
  assert.equal(compiled.profile?.polls, 'io+fuel', JSON.stringify(compiled.profile))
  // The same source compiles to the same program.
  assert.equal((await buildJobProgram(source)).moduleHash, compiled.moduleHash)
})

test('a terminal program built with wasm-eh-v1 gets a job that requires its own command, and a name is its first package\'s', async () => {
  const { default: binaryen } = await import('binaryen')
  const wasm = tty => {
    const module = binaryen.parseText(`(module ${tty ? '(import "wasi_ext" "tty_get" (func (param i32) (result i32)))' : ''}
      (memory (export "memory") 1) (func (export "_start")))`)
    try { return module.emitBinary() } finally { module.dispose() }
  }
  const binaries = { 'less/less': wasm(true), 'nano/nano': wasm(true), 'lua5_4/lua': wasm(false), 'lua5_1/lua': wasm(true), 'gawk/gawk': wasm(true) }
  const image = { packages: [
    { attr: 'less', commands: [{ name: 'less', exceptions: 'wasm-eh-v1' }] },
    { attr: 'nano', commands: [{ name: 'nano' }, { name: 'rnano', aliasOf: 'nano' }] },
    { attr: 'lua5_4', commands: [{ name: 'lua', exceptions: 'wasm-eh-v1' }] },
    { attr: 'lua5_1', commands: [{ name: 'lua', exceptions: 'wasm-eh-v1' }] },
    { attr: 'gawk', commands: [{ name: 'awk', aliasOf: 'gawk', exceptions: 'wasm-eh-v1' }] },
  ] }
  const jobs = terminalCommands(image, (attr, binary) => binaries[`${attr}/${binary}`])
  // Nearest other command: `lua` is the first package's (lua5_4, no terminal), as the image mounts
  // it, so the second's terminal build gets no job under that name.
  assert.equal(jobs.some(job => job.name === 'lua'), false, 'a name is its first package\'s')
  assert.deepEqual(jobs.map(({ name, attr, binary, requires }) => ({ name, attr, binary, requires })), [
    { name: 'less', attr: 'less', binary: 'less', requires: ['less'] },
    { name: 'nano', attr: 'nano', binary: 'nano', requires: undefined },
    { name: 'rnano', attr: 'nano', binary: 'nano', requires: undefined },
    { name: 'awk', attr: 'gawk', binary: 'gawk', requires: ['awk'] },
  ], 'an exception-handling terminal program is a job only where its command is mounted')
})

test('a C++ job throws and catches across terminal waits, forks mid-unwind, and replays', { timeout: 240_000 }, async t => {
  const g = await openJobOs(t, async cas => ({ cxx: await putJobProgram(cas, await buildJobProgram(source)) }))
  const started = present(await g.exec(['cxx'], 'cxx', { permissions }))
  assert.equal(started.status, 'waiting')
  assert.match(plain(started.stdout), /start\? $/u)

  // deep() throws; the destructor of its Guard waits for a line while the exception unwinds.
  const unwinding = await g.send('cxx', 'go\r')
  assert.equal(unwinding.status, 'waiting')
  assert.match(plain(unwinding.stdoutDelta), /cleanup\? $/u)

  // A fork taken mid-unwind continues the same exception with its own input.
  const fork = present(await forkProc(g.app, { pid: 'cxx', childPid: 'cxx-fork' }))
  assert.equal(fork.status, 'waiting')
  assert.match(plain((await g.send('cxx', 'parent\r')).stdoutDelta), /cleanup:parent\n?.*caught\? $/su)
  assert.match(plain((await g.send('cxx-fork', 'child\r')).stdoutDelta), /cleanup:child\n?.*caught\? $/su)

  // The handler waited with the exception caught; it then finishes, and libc++'s runtime throws and catches.
  const exited = await g.send('cxx', 'ok\r')
  assert.equal(exited.status, 'exited')
  assert.equal(exited.exitCode, 0)
  assert.match(plain(exited.stdoutDelta), /caught:5:ok\n?.*what:from libc\+\+/su)
  assert.doesNotMatch(plain(exited.stdout), /unreachable|caught:bad/u)

  // Nearest refusal: a rethrow that escapes main traps, and the step is refused, never signed.
  const refused = await g.preview('cxx-fork', '!\r')
  assert.equal(refused[0].outcome, 'rejected')
  assert.equal(refused[0].reason, 'proc:wasi:wasm_continuation_guest_trap')
  const fine = await g.send('cxx-fork', 'fine\r')
  assert.equal(fine.exitCode, 0)
  assert.match(plain(fine.stdoutDelta), /caught:5:fine\n?.*what:from libc\+\+/su)

  // Replicas that execute every step and that trust the signed claims reach the same processes.
  for (const derive of /** @type {import('./helpers.mjs').DeriveOptions[]} */ ([{ policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: new Set([g.identity.publicKeyHex]), threshold: 1 } }])) {
    const replica = await g.open(derive)
    try {
      await replica.caughtUp()
      for (const [pid, done] of [['cxx', exited], ['cxx-fork', fine]]) {
        const again = await g.proc(pid, replica)
        assert.equal(again.exitCode, 0, pid)
        assert.equal(again.stdout, done.stdout, pid)
        assert.equal(again.stateRoot, done.stateRoot, pid)
      }
    } finally {
      await replica.close()
    }
  }
})

test('stopped every few hundred instructions, a C++ program resumes mid-unwind with the same output and work', { timeout: 300_000 }, async t => {
  // `polls: 'fuel'` stops at fuel checks too, so a quantum can end between a throw and its handler,
  // where the exception in flight is the lowered global.
  const g = await openJobOs(t, async cas => ({
    cxx: await putJobProgram(cas, await compileWasmContinuation(source, { maxMemoryBytes: 16 << 20, allowWasi: true })),
  }))
  const descriptorRef = (await g.app.query('os/dev', { query: 'environment' }))?.jobs?.cxx ??
    osDevConfig(g.app).jobs.cxx
  const run = async (pid, quantumFuel) => {
    let proc = present(await spawnProc(g.app, { pid, descriptorRef, argv: ['cxx'], stdin: 'go\nquantum\nok\n', permissions,
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 400_000_000, quantumFuel } }))
    while (proc.status === 'yielded' || proc.status === 'ready') proc = present(await stepProc(g.app, { pid, proc }))
    return proc
  }
  const whole = present(await run('whole', 400_000_000))
  assert.equal(whole.status, 'exited')
  assert.equal(whole.exitCode, 0)
  assert.equal(whole.stdout, 'start? cleanup? cleanup:quantum\ncaught? caught:5:ok\nwhat:from libc++\n')
  const quanta = Math.max(150, Math.floor(Number(whole.fuelUsed) / 300))
  const sliced = present(await run('sliced', quanta))
  assert.equal(sliced.stdout, whole.stdout)
  assert.equal(sliced.exitCode, 0)
  assert.equal(sliced.fuelUsed, whole.fuelUsed, 'the same work across checkpoint restores')
  assert.ok(sliced.step > 50, `${sliced.step} quanta of ${quanta} fuel`)
})

test("the image's Lua, built with setjmp/longjmp as Wasm exceptions, runs as a job and recovers from errors", { timeout: 240_000 }, async t => {
  const lua = new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts', 'lua5_4', 'bin', 'lua')))
  const g = await openJobOs(t, async cas => ({ lua: await putJobProgram(cas, await buildJobProgram(lua)) }))
  const started = present(await g.exec(['lua'], 'lua', { permissions }))
  assert.equal(started.status, 'waiting')
  assert.match(plain(started.stdout), /Lua 5\.4/u)
  // error() longjmps out of the call; pcall catches it, and the REPL reports an uncaught one and goes on.
  assert.match(plain((await g.send('lua', "print(pcall(error, 'boom'))\r")).stdoutDelta), /false\s+boom/u)
  assert.match(plain((await g.send('lua', "error('loud')\r")).stdoutDelta), /loud/u)
  const fork = present(await forkProc(g.app, { pid: 'lua', childPid: 'lua-fork' }))
  assert.equal(fork.status, 'waiting')
  assert.match(plain((await g.send('lua-fork', 'print(6*7)\r')).stdoutDelta), /\b42\b/u)
  assert.match(plain((await g.send('lua', 'print(select(2, pcall(function() local t = nil; return t.x end)))\r')).stdoutDelta),
    /attempt to index a nil value/u)
  const exited = await g.send('lua', 'os.exit(3)\r')
  assert.equal(exited.status, 'exited')
  assert.equal(exited.exitCode, 3)
})

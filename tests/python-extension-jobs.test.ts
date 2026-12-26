// SPDX-License-Identifier: MIT
// A C extension in a CPython job: the dynamic interpreter (`.#autoport.python.image.dynamic`, the
// one side modules load into) runs as a resumable process, and a tiny extension built by the pyext
// toolchain (tests/fixtures/python-extension) is imported from the drive, written there after the
// process started. Its ask() calls input() from C, so the process waits with the extension's frame
// on the stack; a fork taken there and the original both resume with their own input and the
// module's own state. A file that is not a side module fails the import with an ImportError and the
// REPL goes on. Replicas that execute or trust the steps reach the same processes.
// Needs PYTHON_DYNAMIC_IMAGE (the output of `nix build .#autoport.python.image.dynamic`), the
// Chronolog pin with demo-flagship eb5a0549 and abe05d85, and the
// fixture build (tests/fixtures/python-extension/build.sh).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { putPythonImage, PYTHON_ENV } from '../packages/nix-autoport/python/package.ts'
import { putJobProgram, PYTHON_EXECUTABLE, PYTHON_FUEL } from '../packages/wasm-os/src/jobs.ts'
import { forkProc } from '../packages/wasm-os/src/proc-tree.ts'
import { imageSlot } from '../scripts/build-python-image.ts'
import { interpreterJobProgram, openJobOs, plain } from './job-helpers.ts'
import type { ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { present } from './present.ts'

const imageDir = process.env.PYTHON_DYNAMIC_IMAGE
assert.ok(imageDir, 'set PYTHON_DYNAMIC_IMAGE to the output of nix build .#autoport.python.image.dynamic')
const SO = 'hello.cpython-313-wasm32-wasi-threads.so'
const extension = new Uint8Array(readFileSync(new URL(`./fixtures/python-extension/${SO}`, import.meta.url)))
const permissions = { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' }

test('a CPython job imports a C extension written after it started, waits inside it, forks there, and both copies resume', { timeout: 1_800_000 }, async t => {
  const g = await openJobOs(t, async cas => {
    const image = await putPythonImage(cas, imageDir)
    const program = await interpreterJobProgram(new Uint8Array(present(imageSlot(imageDir).files['bin/python3.wasm'])))
    const descriptor = await putJobProgram(cas, program, { packages: { python3: image.ref }, maxFuel: PYTHON_FUEL })
    return { python: { descriptor, argv: [PYTHON_EXECUTABLE], env: { ...PYTHON_ENV }, maxFuel: PYTHON_FUEL } }
  })
  const started = present(await g.exec(['python'], 'py', { permissions }))
  assert.equal(started.status, 'waiting', JSON.stringify(started).slice(-1500))
  assert.match(plain(started.stdout), /Python 3\.13[\s\S]*>>> $/u)

  const put = async (path: string, bytes: Uint8Array) => {
    const done = await (await g.app.submit({ attest: true, updates: [{ topic: 'vfs', command: 'writeFile',
      input: { command: 'writeFile', arguments: { path, base64: Buffer.from(bytes).toString('base64') } } }] })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined)
    await g.app.sync()
  }
  await put(`/ext/${SO}`, extension)
  await put('/ext/broken.cpython-313-wasm32-wasi-threads.so', Buffer.from('not a library\n'))
  await g.send('py', "import sys; sys.path.insert(0, '/mnt/ext')\r")
  const imported = await g.send('py', 'import hello; print(hello.add(2, 40))\r')
  assert.equal(imported.status, 'waiting', JSON.stringify(imported).slice(-1500))
  assert.match(plain(imported.stdoutDelta), /\b42\b[\s\S]*>>> $/u)

  // Nearest refusal: a file that is not a side module is an ImportError, and the REPL goes on.
  const broken = await g.send('py', 'import broken\r')
  assert.equal(broken.status, 'waiting')
  assert.match(plain(broken.stdoutDelta), /ImportError[^\n]*broken[\s\S]*>>> $/u)
  assert.match(plain((await g.send('py', 'hello.add(1, "x")\r')).stdoutDelta), /TypeError/u)

  // input() called from C: the process waits with the extension's frame on the stack.
  const inside = await g.send('py', "hello.ask('name? ')\r")
  assert.equal(inside.status, 'waiting')
  assert.equal(inside.waitReason, 'stdin')
  assert.match(plain(inside.stdoutDelta), /name\? $/u)
  const fork = present(await forkProc(g.app, { pid: 'py', childPid: 'py-fork' }))
  assert.equal(fork.status, 'waiting')
  assert.match(plain((await g.send('py', 'ada\r')).stdoutDelta), /'ada from C #1'[\s\S]*>>> $/u)
  assert.match(plain((await g.send('py-fork', 'grace\r')).stdoutDelta), /'grace from C #1'[\s\S]*>>> $/u)
  // Each copy keeps the module's own count.
  await g.send('py', "hello.ask('again? ')\r")
  assert.match(plain((await g.send('py', 'x\r')).stdoutDelta), /'x from C #2'/u)
  const parent = present(await g.send('py', 'raise SystemExit(4)\r')) as unknown as ProcRecord
  const child = present(await g.send('py-fork', 'raise SystemExit(5)\r')) as unknown as ProcRecord
  assert.deepEqual([parent.status, parent.exitCode], ['exited', 4])
  assert.deepEqual([child.status, child.exitCode], ['exited', 5])

  for (const derive of ([{ policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: new Set([g.identity.id]), threshold: 1 } }] as import('./helpers.ts').DeriveOptions[])) {
    const replica = await g.open(derive)
    try {
      await replica.caughtUp()
      for (const [pid, done] of [['py', parent], ['py-fork', child]] as const) {
        const again = await g.proc(pid, replica)
        assert.equal(again.exitCode, done.exitCode, pid)
        assert.equal(again.stdout, done.stdout, pid)
        assert.equal(again.stateRoot, done.stateRoot, pid)
      }
    } finally {
      await replica.close()
    }
  }
})

// SPDX-License-Identifier: MIT
// A C job that loads a shared library while it runs (tests/fixtures/dlopen-job): the main asks for a
// library, dlopens it and calls its ask(), which waits for a name inside the library. Used with the
// committed fixture builds (tests/dlopen-jobs.test.ts) and with the OS's own cc (tests/clang.test.ts).
import assert from 'node:assert/strict'
import { putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { forkProc } from '../packages/wasm-os/src/proc-tree.ts'
import { buildJobProgram } from '../scripts/build-job-programs.ts'
import { openJobOs, plain } from './job-helpers.ts'
import { present } from './present.ts'

const permissions = { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' }

/**
 * Run `main` (a dynamic main's bytes) as the job `dl`, write `lib` (a side module's bytes) to the
 * drive after it started, load it, fork the process while it waits inside the library, and resume
 * both. Returns the OS and the two exited processes.
 */
export async function runPromptJob(t: { after(run: () => unknown): void }, { main, lib }: { main: Uint8Array, lib: Uint8Array }) {
  const g = await openJobOs(t, async cas => ({ dl: await putJobProgram(cas, await buildJobProgram(main)) }))
  const started = present(await g.exec(['dl'], 'dl', { permissions }))
  assert.equal(started.status, 'waiting', JSON.stringify(started).slice(-1500))
  assert.match(plain(started.stdout), /library\? $/u)

  // Nearest refusals: a missing file and a file that is not a side module fail the dlopen with
  // dlerror's message, deterministically, and the process goes on. A name with a slash is a path
  // from the working directory; a bare name is searched only along LD_LIBRARY_PATH, as POSIX has it.
  const missing = await g.send('dl', './nope.so\r')
  assert.equal(missing.status, 'waiting')
  assert.match(plain(missing.stdoutDelta), /dlopen failed: [^\n]*nope\.so[\s\S]*library\? $/u)
  await g.writeFile('/notes.txt', 'not a library\n')
  const text = await g.send('dl', './notes.txt\r')
  assert.equal(text.status, 'waiting')
  assert.match(plain(text.stdoutDelta), /dlopen failed: [^\n]*notes\.txt[\s\S]*library\? $/u)

  // The library is written after the process started: dlopen builds it from the bytes it reads.
  const put = await (await g.app.submit({ attest: true, updates: [{ topic: 'vfs', command: 'writeFile',
    input: { command: 'writeFile', arguments: { path: '/libprompt.so', base64: Buffer.from(lib).toString('base64') } } }] })).materialized()
  assert.equal(put.outcome, 'accepted', put.rejectionCode ?? undefined)
  await g.app.sync()
  const inside = await g.send('dl', './libprompt.so\r')
  assert.equal(inside.status, 'waiting', JSON.stringify(inside).slice(-1500))
  assert.equal(inside.waitReason, 'stdin')
  assert.match(plain(inside.stdoutDelta), /name\? $/u, 'the process waits inside the library')

  // A fork taken there has the library at the same addresses, with its own data.
  const fork = present(await forkProc(g.app, { pid: 'dl', childPid: 'dl-fork' }))
  assert.equal(fork.status, 'waiting')
  assert.match(plain((await g.send('dl', 'ada\r')).stdoutDelta), /hello ada from main #1[\s\S]*name\? $/u)
  assert.match(plain((await g.send('dl-fork', 'grace\r')).stdoutDelta), /hello grace from main #1[\s\S]*name\? $/u)
  const parent = await g.send('dl', 'x\r')
  const child = await g.send('dl-fork', 'yz\r')
  assert.match(plain(parent.stdoutDelta), /hello x from main #2/u)
  assert.match(plain(child.stdoutDelta), /hello yz from main #2/u)
  assert.deepEqual([parent.status, parent.exitCode], ['exited', 4], 'ada and x')
  assert.deepEqual([child.status, child.exitCode], ['exited', 7], 'grace and yz')

  // Replicas that execute every step and that trust the signed claims reach the same processes.
  for (const derive of ([{ policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: new Set([g.identity.id]), threshold: 1 } }] as import('./helpers.ts').DeriveOptions[])) {
    const replica = await g.open(derive)
    try {
      await replica.caughtUp()
      for (const [pid, done] of [['dl', parent], ['dl-fork', child]] as const) {
        const again = await g.proc(pid, replica)
        assert.equal(again.exitCode, done.exitCode, pid)
        assert.equal(again.stdout, done.stdout, pid)
        assert.equal(again.stateRoot, done.stateRoot, pid)
      }
    } finally {
      await replica.close()
    }
  }
  return { g, parent, child }
}

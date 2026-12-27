// SPDX-License-Identifier: MIT
// Starting ahead (start-ahead.ts): the launch that follows runs nothing, and what is only tried leaves no trace.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TOOL_JOBS } from '../packages/wasm-os/src/effect-jobs.ts'
import { putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { toolJobFiles } from '../packages/wasm-os/src/optional-artifacts.ts'
import { startAhead } from '../packages/wasm-os/src/start-ahead.ts'
import { continuationProgram, openJobOs, plain, TTY } from './job-helpers.ts'
import { present } from './present.ts'

const JS = present(TOOL_JOBS.find(({ program }) => program === 'js'))
const openNodeOs = (t: import('node:test').TestContext) => openJobOs(t, async cas =>
  ({ node: { descriptor: await putJobProgram(cas, continuationProgram(present(toolJobFiles('js')).wasm.slice(0, -'.wasm'.length)), { maxFuel: JS.maxFuel }), argv: ['node'] } }))

test('a program started ahead is there at its launch, which runs nothing, and each launch still has random numbers of its own', { timeout: 120_000 }, async t => {
  const g = await openNodeOs(t)
  const ran = () => g.app.session.costs().instantiations
  const launch = async (pid: string, extra = {}) => {
    const before = ran(), proc = present(await g.exec(['node'], pid, extra))
    assert.equal(proc.status, 'waiting')
    return ran() - before
  }
  let sent = 0
  const submit = g.app.submit.bind(g.app)
  g.app.submit = (...args) => { sent++; return submit(...args) }
  const listed = async () => Object.keys((await g.app.query<{ procs?: object }>('procs', null))?.procs ?? {})

  assert.equal(await startAhead(g.app, { name: 'dev', argv: ['node'], tty: TTY, cwd: '/mnt' }), true)
  assert.ok(ran() > 0)
  assert.deepEqual(await listed(), [], 'nothing was started')
  assert.equal(sent, 0, 'nothing was written')

  assert.equal(await launch('one'), 0)
  assert.equal(await launch('two'), 0)
  assert.equal(await launch('wide', { env: { EDITOR: 'nano' } }), 1, 'another environment is another start')

  const uuid = async (pid: string) => plain(present(await g.settle(pid, await g.send(pid, "require('crypto').randomUUID()\r"))).stdoutDelta).match(/'([0-9a-f-]{36})'/u)?.[1]
  const uuids = [await uuid('one'), await uuid('two')]
  assert.ok(uuids[0] && uuids[1] && uuids[0] !== uuids[1], String(uuids))
})

test('a launch while its start ahead still computes is sent at once, and both compute once', { timeout: 120_000 }, async t => {
  const g = await openNodeOs(t), before = g.app.session.costs().instantiations
  const ahead = startAhead(g.app, { name: 'dev', argv: ['node'], tty: TTY, cwd: '/mnt' })
  await new Promise(resolve => setTimeout(resolve, 20))
  const [proc, taken] = await Promise.all([g.exec(['node'], 'one'), ahead])
  assert.equal(present(proc).status, 'waiting')
  assert.equal(taken, true)
  assert.equal(g.app.session.costs().instantiations - before, 1)
})

test('a launch the log would refuse is no start ahead either', async t => {
  const g = await openNodeOs(t)
  assert.equal(await startAhead(g.app, { name: 'dev', argv: ['no-such-program'], tty: TTY }), false)
  const stop = new AbortController()
  stop.abort(new Error('closed'))
  await assert.rejects(startAhead(g.app, { name: 'dev', argv: ['node'], tty: TTY, signal: stop.signal }))
})

// SPDX-License-Identifier: MIT
// The files a job writes are on the drive however its process is started, stepped or signalled: the
// OS's own calls put them in the operation that ran the program (process-writes.mjs).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { putJobProgram } from '../packages/wasm-os/src/jobs.mjs'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.mjs'
import { createProcTreeDriver, deliverToProc, stepProc } from '../packages/wasm-os/src/proc-tree.mjs'
import { withProcessWrites } from '../packages/wasm-os/src/process-writes.mjs'
import { openJobOs } from './job-helpers.mjs'
import { present } from './present.mjs'

/** awk counts for a while, writes a file and counts on. */
const program = (/** @type {string} */ name, turns = 1_500_000) => ['awk',
  `BEGIN { for (i = 0; i < ${turns}; i++) s += i; f = "/mnt/${name}"; print "hi" > f; close(f); for (i = 0; i < ${turns}; i++) s += i }`]
const AWK = join(PREINSTALLED_DIR, 'jobs/gawk-gawk.continuation')
const jobs = async (/** @type {Parameters<typeof putJobProgram>[0]} */ cas) =>
  ({ awk: await putJobProgram(cas, { ...JSON.parse(readFileSync(AWK + '.json', 'utf8')), bytes: new Uint8Array(readFileSync(AWK + '.wasm')) }) })

test('a job\'s files are saved at its start, by its steps and by the driver, on the log and on a branch', { timeout: 300_000 }, async t => {
  const { app, exec, proc, file } = await openJobOs(t, jobs)
  assert.equal(present(await exec(program('start.txt', 1), 'start')).status, 'exited')
  assert.equal((await file('/start.txt')).text, 'hi\n')

  let p = present(await exec(program('steps.txt'), 'steps'))
  assert.equal(p.status, 'yielded')
  for (let n = 0; n < 32 && p.status === 'yielded'; n++) p = present(await stepProc(app, { pid: 'steps', proc: /** @type {any} */ (p), attest: true }))
  assert.equal(p.status, 'exited')
  assert.equal((await file('/steps.txt')).text, 'hi\n')

  await exec(program('driver.txt'), 'driver')
  const driver = createProcTreeDriver(app, { attest: true, onError(error) { throw error } })
  for (let n = 0; n < 32 && (await proc('driver')).status === 'yielded'; n++) await driver.tick()
  assert.equal((await file('/driver.txt')).text, 'hi\n')

  const branch = await app.branch({ domain: 'os' })
  t.after(() => branch.close())
  const { execOnOs } = await import('../packages/wasm-os/src/jobs.mjs')
  let own = present(await execOnOs(/** @type {any} a branch */ (branch), { name: 'dev', argv: program('own.txt'), pid: 'own', tty: { cols: 80, rows: 24 }, cwd: '/mnt' }))
  for (let n = 0; n < 32 && own.status === 'yielded'; n++) own = present(await stepProc(/** @type {any} a branch */ (branch), { pid: 'own', proc: /** @type {any} */ (own) }))
  assert.equal((await file('/own.txt', /** @type {any} a branch */ (branch))).text, 'hi\n')

  // Refused here, so nothing is written to the log
  const before = app.status.pendingOperations
  await assert.rejects(deliverToProc(app, { pid: 'nobody', data: 1, step: true }), { outcome: 'rejected', reason: 'proc:unknown_pid' })
  assert.equal(app.status.pendingOperations, before)
})

test('only a process tree\'s own writes are applied, once, on its drive', async () => {
  const update = (/** @type {string} */ topic, /** @type {string} */ command, args = {}) => ({ topic, command, input: { command, arguments: args } })
  const wrote = { procs: {}, driveOutput: { commands: [{ command: 'writeFile' }] } }
  const added = async (/** @type {ReturnType<typeof update>[]} */ updates, /** @type {Record<string, unknown>} */ states) =>
    (await withProcessWrites({ updates }, { simulate: async () => ({ outcomes: updates.map(() => ({ outcome: 'accepted' })), states }) })).submission.updates.slice(updates.length)
  assert.deepEqual(await added([update('procs', 'step')], { procs: { ...wrote, drive: 'disk' } }), [update('disk', 'applyFrom', { topic: 'procs' })])
  assert.deepEqual(await added([update('procs', 'step'), update('vfs', 'applyFrom', { topic: 'procs' })], { procs: wrote }), [])
  assert.deepEqual(await added([update('os/dev', 'exec')], { 'os/dev': { driveOutput: wrote.driveOutput } }), [])
})

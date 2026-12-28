// SPDX-License-Identifier: MIT
// The files a job writes are on the drive however its process is started, stepped or signalled: the
// process tree names the drive that takes them in the operation that ran the program.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { seedStandardModules } from '@chronolog/materializer'
import { COMMAND_SENDERS, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.ts'
import { createProcTreeDriver, deliverToProc, stepProc } from '../packages/wasm-os/src/proc-tree.ts'
import { continuationProgram, openJobOs } from './job-helpers.ts'
import type { LogSubmission } from '@chronolog/peer-session'
type LogSubmissionUpdate = LogSubmission['updates'][number]
import type { OsApp, ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import type { DeriveOptions } from './helpers.ts'
import { present } from './present.ts'

/** awk counts for a while, writes a file and counts on. */
const program = (name: string, turns = 1_500_000) => ['awk',
  `BEGIN { for (i = 0; i < ${turns}; i++) s += i; f = "/mnt/${name}"; print "hi" > f; close(f); for (i = 0; i < ${turns}; i++) s += i }`]
const AWK = join(PREINSTALLED_DIR, 'jobs/gawk-gawk.continuation')
const jobs = async (cas: Parameters<typeof putJobProgram>[0]) =>
  ({ awk: await putJobProgram(cas, continuationProgram(AWK)) })

test('a job\'s files are saved at its start, by its steps and by the driver, on the log and on a branch', { timeout: 300_000 }, async t => {
  const { app, exec, proc, file } = await openJobOs(t, jobs)
  assert.equal(present(await exec(program('start.txt', 1), 'start')).status, 'exited')
  assert.equal((await file('/start.txt')).text, 'hi\n')

  let p = present(await exec(program('steps.txt'), 'steps'))
  assert.equal(p.status, 'yielded')
  const saved = [p.savedStep]
  for (let n = 0; n < 32 && p.status === 'yielded'; n++) {
    p = present(await stepProc(app, { pid: 'steps', proc: p as ProcRecord }))
    saved.push(p.savedStep)
  }
  assert.equal(p.status, 'exited')
  assert.equal((await file('/steps.txt')).text, 'hi\n')
  // Its record names the one step that wrote, from then on
  const at = saved.findIndex(step => step !== undefined)
  assert.ok(at > 0 && at < saved.length - 1, String(saved))
  assert.deepEqual([...new Set(saved.slice(at))], [at + 1])

  await exec(program('driver.txt'), 'driver')
  const driver = createProcTreeDriver(app, { onError(error) { throw error } })
  for (let n = 0; n < 32 && (await proc('driver')).status === 'yielded'; n++) await driver.tick()
  assert.equal((await file('/driver.txt')).text, 'hi\n')

  const branch = await app.branch()
  t.after(() => branch.close())
  const { execOnOs } = await import('../packages/wasm-os/src/jobs.ts')
  let own = present(await execOnOs(branch as unknown as OsApp, { name: 'dev', argv: program('own.txt'), pid: 'own', tty: { cols: 80, rows: 24 }, cwd: '/mnt' }))
  for (let n = 0; n < 32 && own.status === 'yielded'; n++) own = present(await stepProc(branch as unknown as OsApp, { pid: 'own', proc: own as ProcRecord }))
  assert.equal((await file('/own.txt', branch as unknown as Parameters<typeof file>[1])).text, 'hi\n')
})

test('each part of an operation brings its own files once, and a drive that refuses one refuses the step', { timeout: 300_000 }, async t => {
  // Only the drive knows how large a file of it may be
  const { app, open, exec, proc, file } = await openJobOs(t, jobs, { drivePolicy: { maxFileBytes: 65_536 } })
  const deliver = (data: string) => ({ topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: { pid: 'lines', kind: 'stdin', data, step: true } } })
  const submit = async (...updates: LogSubmissionUpdate[]) => (await app.submit({ updates })).materialized()
  // Each line names a file, which awk writes at once: "hi", or as many bytes as the line also says
  assert.equal(present(await exec(['awk', '{ printf "%*s", $2, "hi\\n" > $1; close($1) }'], 'lines')).status, 'waiting')
  const versions = async (...paths: string[]) => Promise.all(paths.map(async path => (await file(path)).version))

  assert.equal((await submit(deliver('/mnt/a\n'), deliver('/mnt/b\n'))).outcome, 'accepted')
  const once = await versions('/a', '/b')
  assert.equal((await submit(deliver('/mnt/c\n'))).outcome, 'accepted')
  assert.deepEqual(await versions('/a', '/b', '/c'), [...once, once[0]], 'a file written once has the version of one write')
  // The files go to the drive with the step. Nobody signs that part, whichever way round they put it
  const files = { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { commands: [{ command: 'writeFile', arguments: { path: '/d', text: 'hi' } }] } } }
  for (const first of [deliver('/mnt/d\n'), { topic: 'os/dev', command: 'run', input: { command: { cmd: 'echo hi > /mnt/d' } } }]) {
    assert.equal((await submit(first, files)).rejectionCode, 'APPLY_ONLY_BY_FOLD:vfs')
  }
  assert.equal(await file('/d'), null)

  // The program is told that its file was written. The drive refuses the second: it is too large for it
  const before = present(await proc('lines'))
  const refused = await submit(deliver('/mnt/f\n'), deliver('/mnt/big 100000\n'))
  assert.equal(refused.outcome, 'rejected', refused.rejectionCode ?? undefined)
  assert.equal(await file('/f'), null, 'nothing of a refused operation is kept')
  assert.equal(present(await proc('lines')).stateRoot, before.stateRoot, 'the program stands where it was')
  await app.sync()
  for (const derive of [{ policy: { mode: 'execute' } }, { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 } }] as DeriveOptions[]) {
    const replica = await open(derive)
    t.after(() => replica.close())
    await replica.caughtUp()
    for (const path of ['/a', '/b', '/c']) assert.equal((await file(path, replica)).text, 'hi\n')
    assert.equal(present(await proc('lines', replica)).stateRoot, before.stateRoot)
  }

  // What the program can see for itself it is told at once: /a is a file, which it wrote itself
  assert.equal((await submit(deliver('/mnt/a/inside\n'))).outcome, 'accepted')
  const ended = present(await proc('lines'))
  assert.equal(ended.exitCode, 2)
  assert.match(ended.stdout ?? '', /`\/mnt\/a\/inside': Not a directory/u)
})

test('what a job writes to a topic arrives with the step that wrote it, its start included, or the step is refused', { timeout: 300_000 }, async t => {
  const { app, open, exec, proc } = await openJobOs(t, jobs)
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ topic: 'db', module: present(std['chronolog/sql']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  const migrated = await (await app.submit({ updates: [{ topic: 'db', command: 'migrate', input: { command: 'migrate', arguments: { statements: ['CREATE TABLE t (v INTEGER)'] } } }] })).materialized()
  assert.equal(migrated.outcome, 'accepted', migrated.rejectionCode ?? undefined)
  const rows = async (session = app) => (await session.query<{ rows: unknown[][] }>('db', { query: 'sql', arguments: { sql: 'SELECT v FROM t ORDER BY v' } })).rows.flat()
  const insert = (table: string, v: number) => `print "INSERT INTO ${table} VALUES (${v});" > "/db/db/exec"; close("/db/db/exec");`
  const count = 'for (i = 0; i < 1500000; i++) s += i;'

  let p = present(await exec(['awk', `BEGIN { ${insert('t', 1)} ${count} ${count} ${insert('t', 2)} }`], 'job', { writes: ['db'] }))
  assert.equal(p.status, 'yielded')
  assert.deepEqual(await rows(), [1], 'the job\'s start wrote it')
  for (let n = 0; n < 32 && p.status === 'yielded'; n++) p = present(await stepProc(app, { pid: 'job', proc: p as ProcRecord }))
  assert.equal(p.status, 'exited')
  assert.deepEqual(await rows(), [1, 2])

  assert.equal(present(await exec(['awk', `BEGIN { ${insert('t', 3)} }`], 'once', { writes: ['db'] })).status, 'exited')
  assert.deepEqual(await rows(), [1, 2, 3], 'one that ends as it starts')
  await assert.rejects(exec(['awk', `BEGIN { ${insert('nope', 4)} }`], 'refused', { writes: ['db'] }), /OS_EXEC_REFUSED/u)
  assert.equal(await proc('refused'), null, 'a job whose write is refused did not start')
  await app.sync()
  for (const policy of [{ mode: 'execute' }, { mode: 'trust', trustedSigners: '*', threshold: 1 }] as NonNullable<DeriveOptions['policy']>[]) {
    const replica = await open({ policy })
    t.after(() => replica.close())
    await replica.caughtUp()
    assert.deepEqual(await rows(replica), [1, 2, 3])
    assert.equal((await proc('job', replica)).stateRoot, p.stateRoot)
  }
})

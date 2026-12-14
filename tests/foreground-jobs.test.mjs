// SPDX-License-Identifier: MIT
// Foreground jobs: `os/<name> exec` runs a terminal program as a resumable process on the caller's
// terminal. nano edits and saves a file, sqlite3 keeps its state across inputs and forks while it
// waits, and the line discipline's Ctrl-C discards a typed line.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { osBuiltins } from '../packages/vm/src/db.mjs'
import { bindOsTopic } from '../packages/wasm-os/src/os-browser.mjs'
import { createOs, jobDescriptors, PREINSTALLED_DIR } from '../packages/wasm-os/src/os.mjs'
import { execOnOs, foregroundArgv, putJobProgram } from '../packages/wasm-os/src/jobs.mjs'
import { bindProcTree, forkProc, signalProc } from '../packages/wasm-os/src/proc-tree.mjs'
import { buildJobProgram, isTerminalProgram } from '../scripts/build-job-programs.mjs'
import { quickSettlement } from './helpers.mjs'

const TTY = { cols: 80, rows: 24 }
const binary = (attr, name) => new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts', attr, 'bin', name)))
const plain = text => String(text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[()][A-Z0-9]|\x1b[=>]/gu, ' ').replace(/[ \r]+/gu, ' ')
const programs = {}
const program = async (attr, name) => (programs[name] ??= await buildJobProgram(binary(attr, name)))

async function openJobOs(t, jobPrograms) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'alice' })
  const genesis = await createLog(host, { settlement: quickSettlement(host), creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev', 'procs'] }] })
  const open = derive => LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(),
    syncIntervalMs: 0, builtins: osBuiltins(), derive })
  const app = await open({ policy: { mode: 'execute' }, attest: true })
  t.after(() => app.close())
  await app.sync()
  await bindOsTopic(app, 'vfs', { accountsTopic: 'os/dev' })
  const jobs = {}
  for (const [name, compiled] of Object.entries(jobPrograms)) jobs[name] = await putJobProgram(app.cas, compiled)
  const os = await createOs(app, { name: 'dev', packages: {}, jobs })
  const config = app.session.authority.latest().registers.bindings.get('os/dev').config
  await bindProcTree(app, { descriptors: jobDescriptors(config) })
  const proc = (pid, session = app) => session.query('procs', { query: 'get', arguments: { pid } })
  // Each input is one signed operation; it applies the drive writes its step stages.
  const send = async (pid, data, { operationId = `key.${globalThis.crypto.randomUUID()}` } = {}) => {
    const updates = [{ topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: { pid, kind: 'stdin', data, step: true } } }]
    const preview = await app.simulate({ updates, operationId })
    assert.ok(preview.outcomes.every(o => o.outcome === 'accepted'), JSON.stringify(preview.outcomes))
    if (preview.states?.procs?.driveOutput?.commands?.length) {
      updates.push({ topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'procs' } } })
    }
    const done = await (await app.submit({ domain: 'os', operationId, attest: true, updates })).materialized()
    assert.equal(done.outcome, 'accepted', done.rejectionCode)
    await app.sync()
    return proc(pid)
  }
  const exec = (argv, pid, extra = {}) => execOnOs(app, { name: 'dev', argv, pid, tty: TTY, cwd: '/mnt', ...extra })
  const file = (path, session = app) => session.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })
  return { app, os, host, genesis, identity, open, proc, send, exec, file }
}

test('a plain command line is a foreground command; shell syntax is not', () => {
  assert.deepEqual(foregroundArgv(' nano  notes.txt '), ['nano', 'notes.txt'])
  assert.deepEqual(foregroundArgv('sqlite3 "my db.sqlite"'), ['sqlite3', 'my db.sqlite'])
  for (const line of ['ls | wc -l', 'nano $HOME/x', 'FOO=1 nano', 'nano a > b', 'cd /tmp && nano', 'nano *.txt', 'nano "$X"', '', 'nano "open'])
    assert.equal(foregroundArgv(line), null, line)
})

test('terminal programs are found by their terminal imports', () => {
  assert.equal(isTerminalProgram(binary('nano', 'nano'), 'nano'), true)
  assert.equal(isTerminalProgram(binary('sqlite', 'sqlite3'), 'sqlite3'), true)
  assert.equal(isTerminalProgram(binary('hello', 'hello'), 'hello'), false)
})

test('nano runs as a foreground job: it edits, saves and exits, and a new replica sees the file and the exit', { timeout: 240_000 }, async t => {
  const g = await openJobOs(t, { nano: await program('nano', 'nano') })
  const started = await g.exec(['nano', 'note.txt'], 'nano-1')
  assert.equal(started.status, 'waiting')
  assert.equal(started.waitReason, 'stdin')
  assert.deepEqual(started.argv, ['nano', 'note.txt'])
  assert.equal(started.env.USER, (await g.app.query('os/dev', null)).results.at(-1).user, 'the job runs as the caller')
  assert.match(plain(started.stdout), /\^X Exit/u)
  const exec = (await g.app.query('os/dev', null)).results.at(-1)
  assert.deepEqual(exec.result.job, { topic: 'procs', pid: 'nano-1' })
  assert.deepEqual(exec.command, { argv: ['nano', 'note.txt'], cwd: '/mnt' })

  assert.equal((await g.send('nano-1', 'hello from nano')).status, 'waiting')
  assert.match(plain((await g.send('nano-1', '\x0f')).stdoutDelta), /File Name to Write|Write to File/u)
  assert.match(plain((await g.send('nano-1', '\r')).stdoutDelta), /Wrote 1 line/u)
  assert.equal((await g.file('/note.txt')).text, 'hello from nano\n')
  const exited = await g.send('nano-1', '\x18')
  assert.equal(exited.status, 'exited')
  assert.equal(exited.exitCode, 0)

  // Retained and restored execution agree: a replica that executes every step and one that
  // trusts the signed claims end with the same file, exit and terminal output.
  for (const derive of [{ policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: new Set([g.identity.publicKeyHex]), threshold: 1 } }]) {
    const replica = await g.open(derive)
    try {
      await replica.sync()
      assert.equal((await g.file('/note.txt', replica)).text, 'hello from nano\n')
      const restored = await g.proc('nano-1', replica)
      assert.equal(restored.exitCode, 0)
      assert.equal(restored.stdout, exited.stdout)
      assert.equal(restored.stateRoot, exited.stateRoot)
    } finally {
      await replica.close()
    }
  }
})

test('exec refuses a program with no job build, a fact that does not apply the spawn, and a bad terminal', { timeout: 120_000 }, async t => {
  const g = await openJobOs(t, { nano: await program('nano', 'nano') })
  const before = await g.app.query('os/dev', null)
  await assert.rejects(g.exec(['ls'], 'ls-1'), /OS_EXEC_REFUSED:os:not_a_terminal_program/u, 'a program without a job build is refused')
  await assert.rejects(g.exec(['nano'], 'bad', { tty: { cols: 0, rows: 24 } }), /OS_EXEC_REFUSED:os:invalid_tty/u)
  await assert.rejects(g.exec(['nano'], 'bad/pid'), /OS_EXEC_REFUSED:os:invalid_pid/u)
  await assert.rejects(g.exec(['nano'], 'n', { permissions: { compute: 'admins' } }), /OS_EXEC_REFUSED:os:invalid_permissions/u)
  const alone = await (await g.app.submit({ domain: 'os', updates: [{ topic: 'os/dev', command: 'exec',
    input: { command: { argv: ['nano'] }, pid: 'alone', tty: TTY } }] })).materialized()
  assert.equal(alone.rejectionCode, 'os:exec_unapplied', 'an exec whose spawn is not applied in its fact is refused')
  await g.app.sync()
  assert.equal((await g.app.query('os/dev', null)).commands, before.commands, 'a refused exec records nothing')
  assert.equal(await g.proc('ls-1'), null)
  assert.equal(await g.proc('alone'), null)
  // A retried exec with the same operation ID is the same operation: one process, one record.
  const once = await g.exec(['nano'], 'retry', { operationId: 'exec.retry' })
  const records = (await g.app.query('os/dev', null)).commands
  const again = await g.exec(['nano'], 'retry', { operationId: 'exec.retry' })
  assert.equal(again.stateRoot, once.stateRoot)
  assert.equal((await g.app.query('os/dev', null)).commands, records, 'a retried exec runs once')
  // The spawn of an exec is applied only from an OS topic's staged writes.
  const direct = await (await g.app.submit({ domain: 'os', updates: [{ topic: 'procs', command: 'applyFrom',
    input: { command: 'applyFrom', arguments: { topic: 'vfs' } } }] })).materialized()
  assert.equal(direct.outcome, 'rejected')
})

test('sqlite3 keeps its state between inputs, forks at its prompt, and Ctrl-C discards a typed line', { timeout: 240_000 }, async t => {
  const g = await openJobOs(t, { sqlite3: await program('sqlite', 'sqlite3') })
  const started = await g.exec(['sqlite3'], 'sql', { permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' } })
  assert.equal(started.status, 'waiting')
  assert.match(plain(started.stdout), /memory -> $/u)
  await g.send('sql', 'create table t(x);\r')
  await g.send('sql', 'insert into t values (40);\r', { operationId: 'key.insert-40' })
  // A retried keystroke batch with the same operation ID applies once.
  const retried = await g.send('sql', 'insert into t values (40);\r', { operationId: 'key.insert-40' })
  assert.match(plain((await g.send('sql', 'select count(*) from t;\r')).stdoutDelta), /\b1\b/u, 'a retried input applies once')
  assert.equal(retried.status, 'waiting')

  const fork = await forkProc(g.app, { pid: 'sql', childPid: 'sql-fork' })
  assert.equal(fork.status, 'waiting')
  await g.send('sql', 'insert into t values (2);\r')
  await g.send('sql-fork', 'insert into t values (-40);\r')
  assert.match(plain((await g.send('sql', 'select sum(x) from t;\r')).stdoutDelta), /\b42\b/u)
  assert.match(plain((await g.send('sql-fork', 'select sum(x) from t;\r')).stdoutDelta), /\b0\b/u)

  // Cooked mode: the terminal echoes, and ISIG turns ^C into SIGINT and drops the unfinished line.
  assert.match((await g.send('sql', 'select 1')).stdoutDelta, /select 1/u)
  const interrupted = await g.send('sql', '\x03')
  assert.equal(interrupted.status, 'waiting')
  const after = plain((await g.send('sql', 'select 7;\r')).stdoutDelta)
  assert.match(after, /\b7\b/u)
  assert.doesNotMatch(after, /syntax error/u)

  const killed = await signalProc(g.app, { pid: 'sql-fork', signal: 'SIGKILL', step: true })
  assert.equal(killed.status, 'killed')
  assert.equal(killed.exitCode, 137)
  assert.equal((await g.send('sql', '.quit\r')).exitCode, 0)
})

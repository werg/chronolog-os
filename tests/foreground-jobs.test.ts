// SPDX-License-Identifier: MIT
// Foreground jobs: `os/<name> exec` runs a terminal program as a resumable process on the caller's
// terminal. nano edits and saves a file, sqlite3 keeps its state across inputs and forks while it
// waits, and the line discipline's Ctrl-C discards a typed line.
import test from 'node:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PREINSTALLED_DIR, preinstalledPackages } from '../packages/wasm-os/src/os.ts'
import { foregroundArgv, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { forkProc, signalProc } from '../packages/wasm-os/src/proc-tree.ts'
import { buildJobProgram } from '../scripts/build-job-programs.ts'
import { continuationProgram, openJobOs as openOs, plain, TTY } from './job-helpers.ts'
import { present } from './present.ts'

const binary = (attr: string, name: string) => new Uint8Array(readFileSync(join(PREINSTALLED_DIR, 'artifacts', attr, 'bin', name)))
// Exercise the actual shipped jobs. The independent job rebuild checks the
// compiler, which otherwise takes minutes for SQLite in each mutation copy.
const program = (attr: string, name: string) => {
  const { file, source } = JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'jobs.json'), 'utf8')).programs[name]
  assert.equal(createHash('sha256').update(binary(attr, name)).digest('hex'), source)
  const program = continuationProgram(join(PREINSTALLED_DIR, file.replace(/\.wasm$/u, '')))
  assert.equal(createHash('sha256').update(program.bytes).digest('hex'), program.moduleHash)
  return program
}
// Each job descriptor pins `packages`, the image's /pkg mounts.
const openJobOs = (
  t: { after(run: () => unknown): void },
  jobPrograms: Record<string, Parameters<typeof putJobProgram>[1]>,
  packages: (cas: import('./job-helpers.ts').Cas) => Promise<Record<string, string>> = async () => ({}),
) => openOs(t, async cas => {
  const jobs: Record<string, string> = {}
  for (const [name, compiled] of Object.entries(jobPrograms)) jobs[name] = await putJobProgram(cas, compiled, { packages: await packages(cas) })
  return jobs
})

test('a plain command line is a foreground command; shell syntax is not', () => {
  assert.deepEqual(foregroundArgv(' nano  notes.txt '), ['nano', 'notes.txt'])
  assert.deepEqual(foregroundArgv('sqlite3 "my db.sqlite"'), ['sqlite3', 'my db.sqlite'])
  for (const line of ['ls | wc -l', 'nano $HOME/x', 'FOO=1 nano', 'nano a > b', 'cd /tmp && nano', 'nano *.txt', 'nano "$X"', '', 'nano "open'])
    assert.equal(foregroundArgv(line), null, line)
})

test('nano runs as a foreground job: it edits, saves and exits, and a new replica sees the file and the exit', { timeout: 240_000 }, async t => {
  const g = await openJobOs(t, { nano: program('nano', 'nano') })
  const started = present(await g.exec(['nano', 'note.txt'], 'nano-1'))
  assert.equal(started.status, 'waiting')
  assert.equal(started.waitReason, 'stdin')
  assert.deepEqual(started.argv, ['nano', 'note.txt'])
  const osResults = () => g.app.query<import('../packages/wasm-os/src/shapes.ts').OsSummary>('os/dev', null)
  assert.equal(started.env?.USER, present((await osResults()).results.at(-1)).user, 'the job runs as the caller')
  assert.match(plain(started.stdout), /\^X Exit/u)
  const exec = present((await osResults()).results.at(-1))
  assert.deepEqual(exec.result.job, { topic: 'procs', pid: 'nano-1' })
  assert.deepEqual(exec.command, { argv: ['nano', 'note.txt'], cwd: '/mnt' })

  assert.equal((await g.send('nano-1', 'hello from nano')).status, 'waiting')
  assert.match(plain((await g.send('nano-1', '\x0f')).stdoutDelta), /File Name to Write|Write to File/u)
  assert.match(plain((await g.send('nano-1', '\r')).stdoutDelta), /Wrote 1 line/u)
  assert.equal((await g.file('/note.txt')).text, 'hello from nano\n')
  const exited = await g.send('nano-1', '\x18')
  assert.equal(exited.status, 'exited')
  assert.equal(exited.exitCode, 0)

  // Opening a previously saved file must see the same writable drive as creation.
  const reopened = present(await g.exec(['nano', 'note.txt'], 'nano-2'))
  assert.match(plain(reopened.stdout), /hello from nano/u)
  assert.doesNotMatch(plain(reopened.stdout), /meant to be read-only|unwritable/u)
  const edited = await g.send('nano-2', 'again ')
  assert.doesNotMatch(plain(edited.stdout), /meant to be read-only|unwritable/u)
  assert.match(plain((await g.send('nano-2', '\x0f')).stdoutDelta), /File Name to Write|Write to File/u)
  assert.match(plain((await g.send('nano-2', '\r')).stdoutDelta), /Wrote 1 line/u)
  assert.equal((await g.send('nano-2', '\x18')).exitCode, 0)
  assert.equal((await g.file('/note.txt')).text, 'again hello from nano\n')

  // Retained and restored execution agree: a replica that executes every step and one that
  // trusts the signed claims end with the same file, exit and terminal output.
  for (const derive of ([{ policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: new Set([g.identity.id]), threshold: 1 } }] as import('./helpers.ts').DeriveOptions[])) {
    const replica = await g.open(derive)
    try {
      await replica.caughtUp()
      assert.equal((await g.file('/note.txt', replica)).text, 'again hello from nano\n')
      const restored = await g.proc('nano-1', replica)
      assert.equal(restored.exitCode, 0)
      assert.equal(restored.stdout, exited.stdout)
      assert.equal(restored.stateRoot, exited.stateRoot)
    } finally {
      await replica.close()
    }
  }
})

test('exec refuses a program with no job build, a write that does not start it and a forbidden write', { timeout: 120_000 }, async t => {
  const g = await openJobOs(t, { nano: program('nano', 'nano') })
  const before = await g.app.query('os/dev', null)
  await assert.rejects(g.exec(['ls'], 'ls-1'), /OS_EXEC_REFUSED:os:not_a_terminal_program/u, 'a program without a job build is refused')
  await assert.rejects(g.exec(['nano'], 'w', { writes: ['accounts'] }), /OS_EXEC_REFUSED:os:invalid_writes/u, 'a job writes only the topics a run may')
  const alone = await (await g.app.submit({ updates: [{ topic: 'os/dev', command: 'exec',
    input: { command: { argv: ['nano'] }, pid: 'alone', tty: TTY } }] })).materialized()
  assert.equal(alone.rejectionCode, 'os:exec_unstarted', 'an exec whose program is not started in its write is refused')
  await g.app.sync()
  assert.deepEqual((await g.app.query('os/dev', null)).results, before.results, 'a refused exec records nothing')
  assert.equal(await g.proc('ls-1'), null)
  assert.equal(await g.proc('alone'), null)
  // A job given writes may stage them (`chronolog.execute`), and its files still apply.
  const writer = present(await g.exec(['nano'], 'writer', { writes: ['db'] }))
  assert.deepEqual(writer.capabilities?.topicWrites, ['db', 'vfs'], 'the writes become the process topicWrites, with the drive')
  assert.equal(present(await g.exec(['nano'], 'plain')).capabilities?.topicWrites, undefined, 'a job without writes keeps the tree ceiling')
  // A retried exec with the same operation ID is the same operation: one process, one record.
  const once = present(await g.exec(['nano'], 'retry', { operationId: 'exec.retry' }))
  const osSummary = await g.app.query<import('../packages/wasm-os/src/shapes.ts').OsSummary>('os/dev', null)
  const records = osSummary.results.filter(r => r.operationId === 'exec.retry').length
  assert.equal(records, 1)
  const again = present(await g.exec(['nano'], 'retry', { operationId: 'exec.retry' }))
  assert.equal(again.stateRoot, once.stateRoot)
  assert.equal((await g.app.query<import('../packages/wasm-os/src/shapes.ts').OsSummary>('os/dev', null)).results.filter(r => r.operationId === 'exec.retry').length, records, 'a retried exec runs once')
  // A process starts only from what an OS topic sent with the same write: nobody signs that themselves, and nothing is left to start again
  const sent = await (await g.app.submit({ updates: [{ topic: 'procs', command: 'applyFrom',
    input: { command: 'applyFrom', arguments: { commands: [{ command: 'spawn', arguments: { pid: 'forged' } }] } } }] })).materialized()
  assert.equal(sent.rejectionCode, 'APPLY_ONLY_BY_FOLD:procs')
  for (const pid of ['forged', 'plain']) {
    const direct = await (await g.app.submit({ updates: [{ topic: 'procs', command: 'start', input: { command: 'start', arguments: { pid } } }] })).materialized()
    assert.equal(direct.rejectionCode, 'proc:nothing_to_start')
  }
})

test('a program in a terminal starts the shell of the image, by its name and by its path', { timeout: 240_000 }, async t => {
  const g = await openJobOs(t, async () => ({}), { os: {} })
  const code = `import subprocess, os
print(subprocess.run(['sh', '-c', 'echo by name; exit 3'], capture_output=True, text=True))
print(subprocess.run('echo by path | cat', shell=True, capture_output=True, text=True).stdout)
print(os.system('exit 4') >> 8)`
  let row = await g.settle('p', await g.exec(['python3', '-c', code], 'p') as never)
  for (let i = 0; i < 50 && row?.status === 'yielded'; i++) row = await g.settle('p', await g.step('p') as never)
  assert.equal(row?.status, 'exited')
  assert.match(plain(row?.stdout), /returncode=3, stdout='by name\\n'[^]*by path[^]*\n4\b/u)
})

test('sqlite3 keeps its state between inputs, forks at its prompt, and Ctrl-C discards a typed line', { timeout: 240_000 }, async t => {
  // The job's descriptor mounts the image's hello; tree is installed afterwards, and exec mounts it.
  const g = await openJobOs(t, { sqlite3: program('sqlite', 'sqlite3') }, async cas => ({ hello: present((await preinstalledPackages(cas)).hello) }))
  const tree = (await preinstalledPackages(g.app.cas)).tree
  const installed = await (await g.app.submit({ attest: true, updates: [{ topic: 'os/dev', command: 'installPackage', input: { name: 'tree', ref: tree } }] })).materialized()
  assert.equal(installed.outcome, 'accepted', installed.rejectionCode ?? undefined)
  await g.app.sync()
  const started = present(await g.exec(['sqlite3'], 'sql', { permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' } }))
  assert.equal(started.status, 'waiting')
  assert.match(plain(started.stdout), /memory -> $/u)
  assert.deepEqual(started.packages, { tree }, 'exec mounts the packages installed in the OS')
  const pkg = plain((await g.send('sql', "select length(readfile('/pkg/hello/bin/hello.wasm'))||':'||length(readfile('/pkg/tree/bin/tree.wasm'))||':'||coalesce(writefile('/pkg/hello/x', 'a'), 'ro');\r")).stdoutDelta)
  assert.match(pkg, new RegExp(`\\b${binary('hello', 'hello').length}:${binary('tree', 'tree').length}:ro\\b`, 'u'), 'the job reads the image and installed packages at /pkg, read-only')
  await g.send('sql', 'create table t(x);\r')
  await g.send('sql', 'insert into t values (40);\r', { operationId: 'key.insert-40' })
  // A retried keystroke batch with the same operation ID applies once.
  const retried = await g.send('sql', 'insert into t values (40);\r', { operationId: 'key.insert-40' })
  assert.match(plain((await g.send('sql', 'select count(*) from t;\r')).stdoutDelta), /\b1\b/u, 'a retried input applies once')
  assert.equal(retried.status, 'waiting')

  const fork = present(await forkProc(g.app, { pid: 'sql', childPid: 'sql-fork' }))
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

  const killed = present(await signalProc(g.app, { pid: 'sql-fork', signal: 'SIGKILL', step: true }))
  assert.equal(killed.status, 'killed')
  assert.equal(killed.exitCode, 137)
  assert.equal((await g.send('sql', '.quit\r')).exitCode, 0)
})

// A program that exports libc `raise` gets its signals where it waits: the read is interrupted
// (EINTR), and `raise` ran first. This one prints the signal number it caught, and what it read.
const signalProgram = async ({ raise }: { raise?: boolean }) => {
  const { default: binaryen } = await import('binaryen')
  const module = binaryen.parseText(`(module
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 96) "caught ")
  (data (i32.const 112) "got ")
  (global $caught (mut i32) (i32.const 0))
  (func $raise ${raise ? '(export "raise")' : ''} (param $sig i32) (result i32)
    (global.set $caught (local.get $sig)) (i32.const 0))
  (func $out (param $ptr i32) (param $len i32)
    (i32.store (i32.const 24) (local.get $ptr)) (i32.store (i32.const 28) (local.get $len))
    (drop (call $fd_write (i32.const 1) (i32.const 24) (i32.const 1) (i32.const 32))))
  (func (export "_start") (local $r i32)
    (i32.store (i32.const 16) (i32.const 64)) (i32.store (i32.const 20) (i32.const 32))
    (loop $next
      (local.set $r (call $fd_read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 8)))
      (if (i32.eq (local.get $r) (i32.const 27)) (then
        (i32.store8 (i32.const 103) (i32.add (i32.const 48) (i32.div_u (global.get $caught) (i32.const 10))))
        (i32.store8 (i32.const 104) (i32.add (i32.const 48) (i32.rem_u (global.get $caught) (i32.const 10))))
        (i32.store8 (i32.const 105) (i32.const 10))
        (call $out (i32.const 96) (i32.const 10))
        (br $next)))
      (br_if $next (i32.eq (local.get $r) (i32.const 6)))
      (if (i32.or (local.get $r) (i32.eqz (i32.load (i32.const 8)))) (then (return)))
      (call $out (i32.const 112) (i32.const 4))
      (call $out (i32.const 64) (i32.load (i32.const 8)))
      (br $next))))`)
  try {
    module.setFeatures(binaryen.Features.All)
    return await buildJobProgram(module.emitBinary())
  } finally {
    module.dispose()
  }
}

test('Ctrl-C interrupts a waiting job through its own raise; a program without one ends, as SIGINT does by default', { timeout: 120_000 }, async t => {
  const g = await openJobOs(t, { catcher: await signalProgram({ raise: true }), plain: await signalProgram({ raise: false }) })
  const started = present(await g.exec(['catcher'], 'catch', { permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' } }))
  assert.equal(started.status, 'waiting')
  await g.send('catch', 'ab')
  const interrupted = await g.send('catch', '\x03')
  assert.equal(interrupted.status, 'waiting')
  assert.match(interrupted.stdoutDelta as string, /\^C/u)
  assert.match(interrupted.stdoutDelta as string, /caught 02\r?\n/u, 'Ctrl-C runs the handler and interrupts the read')
  assert.match((await g.send('catch', 'hi\r')).stdoutDelta as string, /got hi\r?\n/u, 'the interrupted line is gone')
  // A queued signal interrupts the wait in the same way, by its number.
  const usr1 = present(await signalProc(g.app, { pid: 'catch', signal: 'SIGUSR1', step: true }))
  assert.match(usr1.stdout, /caught 10\r?\n$/u)
  assert.equal(usr1.status, 'waiting')

  // Retained and restored execution agree on the interrupted process.
  for (const derive of ([{ policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: new Set([g.identity.id]), threshold: 1 } }] as import('./helpers.ts').DeriveOptions[])) {
    const replica = await g.open(derive)
    try {
      await replica.caughtUp()
      const restored = await g.proc('catch', replica)
      assert.equal(restored.stdout, usr1.stdout)
      assert.equal(restored.stateRoot, usr1.stateRoot)
    } finally {
      await replica.close()
    }
  }
  const exited = await g.send('catch', '\x04')
  assert.equal(exited.status, 'exited')

  await g.exec(['plain'], 'plain')
  await g.send('plain', 'ab')
  // Without raise (or sig_next) the program cannot take the signal; Chronolog applies its default
  // action at the step's boundary, as a terminal's Ctrl-C ends such a program
  const ended = await g.send('plain', '\x03')
  assert.deepEqual([ended.status, ended.exitCode], ['exited', 128 + 2], 'SIGINT ends a program without a handler')
  assert.doesNotMatch(ended.stdoutDelta as string, /caught/u, 'without raise the program never sees the signal')
})

test('one guarded conversation saves and exits atomically, mismatched prompts and writes roll back', { timeout: 240_000 }, async t => {
  const g = await openJobOs(t, { nano: program('nano', 'nano') })
  const pid = 'edit'
  const start = present(await g.exec(['nano', 'note.txt'], pid, { protectFile: '/note.txt' }))
  const update = (topic: string, command: string, args: Record<string, unknown>) => ({ topic, command, input: { command, arguments: args } })
  const steps = (prompt: string, path: string, tail = 'Write to File: note.txt') => [
    update('procs', 'interact', {
      pid, expectedProcess: { incarnation: start.incarnation, stateRoot: start.stateRoot },
      inputAfter: start.lastInput ?? null,
      steps: [
        { data: 'hello', expect: { status: 'stdin' } },
        { data: '\x18', expect: { status: 'stdin', lines: [prompt, 'Y Yes', 'N No'] } },
        { data: 'y', expect: { status: 'stdin', tail } },
        { data: '\r', expect: { status: 'exited', write: path } },
      ],
    }),
  ]
  const save = 'Save modified buffer?'
  const spec = { domain: 'os', updates: steps(save, '/note.txt'), operationId: 'save.once', attest: true, authorTimeMs: Date.now() }
  const preview = await g.app.simulate(spec)
  assert.ok(preview.outcomes.every(o => o.outcome === 'accepted'), JSON.stringify(preview.outcomes))
  for (const [i, updates] of [steps('Other prompt', '/note.txt'), steps(save, '/wrong.txt'),
    steps(save, '/note.txt', 'Write to File: note')].entries()) {
    const bad = await g.app.simulate({ ...spec, updates, operationId: 'bad.' + i })
    assert.ok(bad.outcomes.some(o => o.reason === 'proc:prompt_changed'), 'unexpected transition must be refused ' + i)
  }
  const long = steps(save, '/note.txt')
  const long0 = present(long[0])
  const sequence = long0.input.arguments.steps as unknown[]
  sequence.unshift(...Array(13).fill(sequence[0]))
  const oversized = await g.app.simulate({ ...spec, operationId: 'too.long', updates: long })
  assert.equal(present(oversized.outcomes[0]).reason, 'proc:prompt_changed', 'a conversation must not exceed sixteen deliveries')
  const moved = steps(save, '/note.txt')
  present(moved[0]).input.arguments.inputAfter = 'different'
  const staleInput = await g.app.simulate({ ...spec, operationId: 'moved', updates: moved })
  assert.equal(present(staleInput.outcomes[0]).reason, 'proc:state_moved', 'check the predecessor before delivering any input')
  assert.equal((await g.proc(pid)).stateRoot, start.stateRoot)
  await g.writeFile('/unrelated', 'still here')
  const result = await (await g.app.submit(spec)).materialized()
  assert.equal(result.outcome, 'accepted', result.rejectionCode ?? undefined)
  await g.app.sync()
  const end = await g.proc(pid)
  assert.equal(end.status, 'exited')
  assert.equal(end.exitCode, 0)
  assert.equal((await g.file('/note.txt')).text, 'hello\n')
  const again = present(await g.exec(['nano', 'note.txt'], 'stale', { protectFile: '/note.txt' }))
  await g.writeFile('/note.txt', 'peer')
  const stale = steps(save, '/note.txt')
  for (const u of stale) u.input.arguments.pid = 'stale'
  present(stale[0]).input.arguments.expectedProcess = { incarnation: again.incarnation, stateRoot: again.stateRoot }
  present(stale[0]).input.arguments.inputAfter = again.lastInput ?? null
  const conflict = await (await g.app.submit({ ...spec, authorTimeMs: Date.now(), operationId: "stale.save", updates: stale })).materialized()
  assert.equal(conflict.rejectionCode, 'proc:file_changed', 'concurrent destination changes abort the entire save')
  await g.app.sync()
  assert.equal((await g.proc('stale')).stateRoot, again.stateRoot)
  for (const derive of [{ policy: { mode: 'execute' as const } }, { policy: { mode: 'trust' as const, trustedSigners: new Set([g.identity.id]), threshold: 1 } }]) {
    const replica = await g.open(derive)
    try {
      await replica.caughtUp()
      assert.deepEqual(await g.proc(pid, replica), end)
      assert.equal((await g.file('/note.txt', replica)).text, 'peer')
      assert.equal((await g.file('/unrelated', replica)).text, 'still here')
    } finally { await replica.close() }
  }
})

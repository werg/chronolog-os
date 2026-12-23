// SPDX-License-Identifier: MIT
// Exception-handling terminal programs from the shell's terminal. An OS with the wasm-eh-v1
// profile mounts the image's programs built with Wasm exceptions, and their job builds require
// their own commands (f207fe8, scripts/build-job-programs.mjs terminalCommands), so the terminal
// offers `less`, `ed`, `awk` and `gawk` as foreground jobs there and nowhere else. `less` pages,
// searches, quits back to the prompt and forks at its prompt; `ed` appends, writes and quits, and
// the file is on the drive; `awk` is a stage of a shell pipeline. In the default profile `less`
// is no job: the terminal hands the line to the shell, which has no such command, and an exec of
// it is refused. Replicas that execute or trust the steps end with the same processes and file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { foregroundArgv, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { forkProc } from '../packages/wasm-os/src/proc-tree.mjs'
import { openJobOs, plain } from './job-helpers.mjs'
import { present } from './present.mjs'

const EH_JOBS = ['awk', 'ed', 'gawk', 'less']

/**
 * The shell's terminal over `g`'s OS, as the Desktop's (page.mjs onSubmit): a line that is one
 * program with plain arguments and names one of the OS's jobs (`{ query: 'jobs' }`) starts that
 * job, run until it waits; any other line is a shell run. `key` types into a job and runs it until
 * it waits again.
 */
function terminal(g) {
  const jobs = () => g.app.query('os/dev', { query: 'jobs' })
  return {
    jobs,
    async line(text, pid) {
      const argv = foregroundArgv(text)
      if (argv && (await jobs()).includes(argv[0].replace(/^\/pkg\//u, ''))) return { job: await g.settle(pid, await g.exec(argv, pid)) }
      return { run: (await runOnOs(g.app, { name: 'dev', cwd: '/mnt', cmd: text })).result }
    },
    key: async (pid, data, options) => g.settle(pid, await g.send(pid, data, options)),
  }
}

const PAGES = Array.from({ length: 200 }, (_, i) => `line ${i + 1}${i + 1 === 150 ? ' needle' : ''}`).join('\n') + '\n'

test('in an OS with wasm-eh-v1, the terminal runs less (pages, searches, forks at its prompt, quits), ed (writes a file) and awk in a pipeline', { timeout: 600_000 }, async t => {
  const g = await openJobOs(t, async () => ({}), { os: { exceptions: 'wasm-eh-v1' } })
  const term = terminal(g)
  for (const name of EH_JOBS) assert.ok((await term.jobs()).includes(name), `${name} is a job in the wasm-eh-v1 OS`)
  await g.writeFile('/pages.txt', PAGES)

  // less pages: the first screen is the file's first 23 lines and its prompt.
  const { job: less } = await term.line('less pages.txt', 'less-1')
  assert.equal(less.status, 'waiting', JSON.stringify({ status: less.status, stderr: less.stderr }))
  assert.deepEqual(less.argv, ['less', 'pages.txt'])
  const first = plain(less.stdout)
  assert.match(first, /\bline 1\b/u)
  assert.match(first, /\bline 23\b/u)
  assert.doesNotMatch(first, /\bline 24\b/u, 'one screen, not the file')
  const paged = plain((await term.key('less-1', ' ')).stdoutDelta)
  assert.match(paged, /\bline 40\b/u, 'space shows the next screen')
  assert.doesNotMatch(paged, /\bline 150\b/u)
  // '/' searches forward from the screen it shows.
  const found = await term.key('less-1', '/needle\r')
  assert.equal(found.status, 'waiting')
  assert.match(plain(found.stdoutDelta), /\bline 150\s+needle\b/u, 'the search shows the matching line')

  // A fork at the pager prompt is its own pager: each copy goes its own way from the same screen.
  const fork = present(await forkProc(g.app, { pid: 'less-1', childPid: 'less-fork' }))
  assert.equal(fork.status, 'waiting')
  const top = plain((await term.key('less-fork', 'g')).stdoutDelta)
  const end = plain((await term.key('less-1', 'G')).stdoutDelta)
  assert.match(top, /\bline 1\b/u, 'the fork went to the top')
  assert.doesNotMatch(top, /\bline 200\b/u)
  assert.match(end, /\bline 200\b/u, 'the parent went to the end')
  assert.doesNotMatch(end, /\bline 2\b/u)
  assert.notEqual((await g.proc('less-fork')).stateRoot, (await g.proc('less-1')).stateRoot, 'the copies diverged')

  // 'q' ends the pager, and the terminal's next line goes to the shell again.
  const quit = await term.key('less-1', 'q')
  assert.equal(quit.status, 'exited')
  assert.equal(quit.exitCode, 0)
  assert.equal((await term.key('less-fork', 'q')).exitCode, 0, 'the fork quits on its own')
  const { run: back } = await term.line('echo back at the prompt')
  assert.equal(present(back).exitCode, 0, present(back).stderr)
  assert.equal(present(back).stdout, 'back at the prompt\n')

  // ed appends, writes and quits: the file is on the drive.
  const { job: ed } = await term.line('ed notes.txt', 'ed-1')
  assert.equal(ed.status, 'waiting', JSON.stringify({ status: ed.status, stderr: ed.stderr }))
  for (const line of ['a', 'hello from ed', 'written in the terminal', '.']) assert.equal((await term.key('ed-1', line + '\r')).status, 'waiting', line)
  assert.equal((await g.file('/notes.txt'))?.text ?? null, null, 'nothing is on the drive before w')
  const wrote = await term.key('ed-1', 'w\r', { operationId: 'key.ed-write' })
  assert.match(plain(wrote.stdoutDelta), /\b38\b/u, 'ed reports the bytes it wrote')
  // A retried keystroke with the same operation ID is the same operation: ed writes once.
  const retried = await term.key('ed-1', 'w\r', { operationId: 'key.ed-write' })
  assert.equal(retried.stateRoot, wrote.stateRoot, 'a retried write applies once')
  assert.equal((await g.file('/notes.txt')).text, 'hello from ed\nwritten in the terminal\n')
  const edExit = await term.key('ed-1', 'q\r')
  assert.equal(edExit.status, 'exited')
  assert.equal(edExit.exitCode, 0, edExit.stderr)

  // awk is a pipeline stage: the line goes to the shell, which runs it between other commands.
  await g.writeFile('/sales.txt', 'north 12\nsouth 30\neast 7\nwest 30\n')
  assert.equal(foregroundArgv("cat sales.txt | awk '$2 >= 12 { print $1 }' | wc -l"), null, 'a pipeline is no job')
  const { run: counted } = await term.line("cat sales.txt | awk '$2 >= 12 { print $1 }' | wc -l")
  assert.equal(present(counted).exitCode, 0, present(counted).stderr)
  assert.equal(present(counted).stdout.trim(), '3')
  const { run: summed } = await term.line("cat sales.txt | awk '{ s += $2 } END { print s }'")
  assert.equal(present(summed).exitCode, 0, present(summed).stderr)
  assert.equal(present(summed).stdout, '79\n')

  // Retained and restored execution agree: a new replica that executes every step and one that
  // trusts the signed claims hold the same file and the same processes.
  const procs = {}
  for (const pid of ['less-1', 'less-fork', 'ed-1']) procs[pid] = await g.proc(pid)
  for (const derive of /** @type {import('./helpers.mjs').DeriveOptions[]} */ ([{ policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: new Set([g.identity.publicKeyHex]), threshold: 1 } }])) {
    const replica = await g.open(derive)
    try {
      await replica.caughtUp()
      assert.equal((await g.file('/notes.txt', replica)).text, 'hello from ed\nwritten in the terminal\n', derive.policy.mode)
      for (const [pid, retained] of Object.entries(procs)) {
        const restored = await g.proc(pid, replica)
        assert.equal(restored.exitCode, 0, `${derive.policy.mode} ${pid}`)
        assert.equal(restored.stdout, retained.stdout, `${derive.policy.mode} ${pid}`)
        assert.equal(restored.stateRoot, retained.stateRoot, `${derive.policy.mode} ${pid}`)
      }
    } finally {
      await replica.close()
    }
  }
})

test('in an OS without wasm-eh-v1, less is no job: the shell has no such command, and an exec of it is refused', { timeout: 600_000 }, async t => {
  const g = await openJobOs(t, async () => ({}), { os: {} })
  const term = terminal(g)
  const jobs = await term.jobs()
  assert.ok(jobs.includes('nano'), 'the image\'s other terminal programs are jobs')
  for (const name of EH_JOBS) assert.equal(jobs.includes(name), false, `${name} is no job without wasm-eh-v1`)
  await g.writeFile('/pages.txt', PAGES)
  const { job, run } = await term.line('less pages.txt', 'less-1')
  assert.equal(job, undefined, 'the terminal starts no job')
  assert.equal(present(run).exitCode, 127, present(run).stdout)
  assert.match(present(run).stderr, /less: .*not found/u)
  await assert.rejects(g.exec(['less', 'pages.txt'], 'less-2'), /OS_EXEC_REFUSED:os:not_a_terminal_program/u)
  assert.equal(await g.proc('less-1'), null)
  assert.equal(await g.proc('less-2'), null)
})

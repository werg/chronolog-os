// SPDX-License-Identifier: MIT
// Python on the terminal: `python` is CPython's REPL as a resumable process, `input()` waits for
// the terminal, Ctrl-C raises KeyboardInterrupt, `ipython` is the IPython session, and each input
// gets one budget. Forks at a prompt diverge; a runaway input runs in slices until Ctrl-C stops it
// at the next one, and the session keeps its state. The notebook kernel runs on the same process
// program. All of it is the image's CPython
// (python.json) and its job program: the OS's one Python.
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { PREINSTALLED_DIR } from '../packages/wasm-os/src/os.ts'
import { forkProc } from '../packages/wasm-os/src/proc-tree.ts'
import { createKernelSession, procTreeKernelTransport, type KernelReply } from '../packages/wasm-os/src/notebook-kernel.ts'
import type { ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { pythonJobs } from '../scripts/build-job-programs.ts'
import { imagePythonPackages, openJobOs, osDevConfig, plain, pythonJobProgram } from './job-helpers.ts'
import { present } from './present.ts'

/** The banner names the CPython release the image was built from (its python.json). */
const BANNER = new RegExp(`Python ${JSON.parse(readFileSync(join(PREINSTALLED_DIR, 'python.json'), 'utf8')).python.version.replaceAll('.', '\\.')}[\\s\\S]*>>> $`, 'u')

const gate = { timeout: 900_000 }
// The REPL's budget per input. IPython starts with the real one.
const REPL_FUEL = 1_500_000_000

/**
 * An OS whose python and ipython are the image's CPython jobs. A job runs in slices (os-topic
 * JOB_SLICE_FUEL): `exec` and `send` here run them until the job waits or exits, as the terminal
 * that shows it does. `screen` is what the input wrote to stdout, then to stderr. CPython writes
 * its banner, prompts and tracebacks to stderr, which a terminal shows; the first REPL test holds
 * the banner to stdout, which the Desktop shows.
 */
async function pythonOs(t: test.TestContext, { fuel = REPL_FUEL } = {}) {
  const program = pythonJobProgram()
  const g = await openJobOs(t, async cas => {
    const packages = await imagePythonPackages(cas)
    const descriptor = await putJobProgram(cas, program, { packages })
    // The image's entries, with this OS's budget for the REPL.
    const entries = pythonJobs('unused', 'unused')
    return {
      python: { descriptor, argv: entries.python.argv, env: entries.python.env, maxFuel: fuel },
      ipython: { descriptor, argv: entries.ipython.argv, env: entries.ipython.env, maxFuel: entries.ipython.maxFuel },
    }
  })
  const withScreen = (p: Awaited<ReturnType<typeof g.settle>>, errBefore: number) => {
    const proc = present(p, 'the process record') as unknown as ProcRecord
    return { ...proc, screen: (proc.stdoutDelta ?? '') + (proc.stderr ?? '').slice(errBefore) }
  }
  return { ...g,
    exec: async (argv: string[], pid: string, extra?: Parameters<typeof g.exec>[2]) => withScreen(await g.settle(pid, await g.exec(argv, pid, extra) as Awaited<ReturnType<typeof g.proc>> | null), 0),
    send: async (pid: string, data: string) => {
      const errBefore = (await g.proc(pid))?.stderr?.length ?? 0
      return withScreen(await g.settle(pid, await g.send(pid, data)), errBefore)
    },
    sendOnly: g.send,
  }
}

test('python is a CPython REPL whose state survives a fork at its prompt, and the branches diverge', gate, async t => {
  const g = await pythonOs(t)
  const started = await g.exec(['python'], 'py')
  assert.equal(started.status, 'waiting', JSON.stringify(started).slice(-1500))
  assert.equal(started.waitReason, 'stdin')
  assert.match(plain(started.stdout), BANNER, 'what the Desktop\'s terminal shows')
  await g.send('py', 'x = 6 * 7\r')
  const fork = present(await forkProc(g.app, { pid: 'py', childPid: 'py-fork' }))
  assert.equal(fork.status, 'waiting')
  await g.send('py', 'x += 1\r')
  await g.send('py-fork', 'x -= 1\r')
  assert.match(plain((await g.send('py', 'x\r')).screen), /\b43\b/u, 'the original keeps its own x')
  assert.match(plain((await g.send('py-fork', 'x\r')).screen), /\b41\b/u, 'the fork keeps its own x')
  const exited = await g.send('py', 'raise SystemExit(3)\r')
  assert.equal(exited.status, 'exited')
  assert.equal(exited.exitCode, 3)
})

test('a script waits in input() for the terminal, and forks of the waiting script answer differently', gate, async t => {
  const g = await pythonOs(t)
  await g.writeFile('/report.py', [
    'results = [sum(range(n + 1)) == n * (n + 1) // 2 for n in range(1, 51)]',
    'print(f"Ran {len(results)} tests")',
    'answer = input("Output format [csv/json]? ").strip()',
    'print("json" if answer == "json" else "csv", sum(results))',
  ].join('\n') + '\n')
  const waiting = await g.exec(['python', '/mnt/report.py'], 'report')
  assert.equal(waiting.status, 'waiting', JSON.stringify(waiting).slice(-1500))
  assert.match(plain(waiting.screen), /Ran 50 tests\s+Output format \[csv\/json\]\? $/u)
  await forkProc(g.app, { pid: 'report', childPid: 'report-json' })
  const csv = await g.send('report', 'csv\r')
  const json = await g.send('report-json', 'json\r')
  assert.deepEqual([csv.status, csv.exitCode, json.status, json.exitCode], ['exited', 0, 'exited', 0])
  assert.match(plain(csv.screen), /csv 50/u)
  assert.match(plain(json.screen), /json 50/u)
})

test('Ctrl-C raises KeyboardInterrupt in the REPL and in input(), and the session goes on', gate, async t => {
  const g = await pythonOs(t)
  await g.exec(['python'], 'py')
  await g.send('py', 'x = 42\r')
  const prompt = await g.send('py', '\x03')
  assert.equal(prompt.status, 'waiting')
  assert.match(plain(prompt.screen), /KeyboardInterrupt\s+>>> $/u, 'at the prompt')
  assert.match(plain((await g.send('py', 'name = input("who? ")\r')).screen), /who\? $/u)
  const asked = await g.send('py', '\x03')
  assert.equal(asked.status, 'waiting')
  assert.match(plain(asked.screen), /Traceback[\s\S]*KeyboardInterrupt\s+>>> $/u, 'inside input()')
  assert.match(plain((await g.send('py', 'x\r')).screen), /\b42\b/u, 'the session keeps its state')
  await g.writeFile('/ask.py', 'try:\n    input("go? ")\nexcept KeyboardInterrupt:\n    print("stopped")\n    raise SystemExit(130)\n')
  await g.exec(['python', '/mnt/ask.py'], 'ask')
  const stopped = await g.send('ask', '\x03')
  assert.deepEqual([stopped.status, stopped.exitCode], ['exited', 130])
  assert.match(plain(stopped.screen), /stopped/u, 'a script catches it')
})

test('a runaway input runs in slices until Ctrl-C raises KeyboardInterrupt at the next one, and the REPL goes on', gate, async t => {
  const g = await pythonOs(t)
  await g.exec(['python'], 'py')
  await g.send('py', 'x = 1\r')
  // The blank line ends the compound statement, so the loop starts in this input.
  const spinning = await g.sendOnly('py', 'while True: pass\r\r')
  assert.deepEqual([spinning.status, spinning.waitReason], ['yielded', 'quantum'], 'the loop stops at its slice')
  const next = present(await g.step('py'))
  assert.deepEqual([next.status, next.step], ['yielded', Number(spinning.step) + 1], 'and runs on in the next one')
  const stopped = await g.send('py', '\x03')
  assert.equal(stopped.status, 'waiting')
  assert.match(plain(stopped.screen), /KeyboardInterrupt\s+>>> $/u, 'Ctrl-C lands at the slice boundary')
  assert.match(plain((await g.send('py', 'x + 1\r')).screen), /\b2\b/u, 'the session keeps its state')
})

test('ipython runs cells on the terminal, input() waits inside a cell, and %timeit ends, with no warning', gate, async t => {
  const g = await pythonOs(t)
  const started = await g.exec(['ipython'], 'ipy')
  assert.equal(started.status, 'waiting', JSON.stringify(started).slice(-1500))
  assert.match(plain(started.screen), /IPython 9\.19\.1 on Chronolog OS[\s\S]*In \[1\]: $/u)
  assert.doesNotMatch(started.screen, /Warning|warning/u, 'IPython starts without a warning')
  await g.send('ipy', 'x = 6 * 7\r')
  assert.match(plain((await g.send('ipy', 'x\r')).screen), /Out\[2\]: 42/u)
  const asked = await g.send('ipy', 'name = input("who? ")\r')
  assert.equal(asked.status, 'waiting')
  assert.match(plain(asked.screen), /who\? $/u)
  await g.send('ipy', 'ada\r')
  assert.match(plain((await g.send('ipy', 'name.upper()\r')).screen), /'ADA'/u)
  // The clock advances with the fuel each input uses, so timeit's calibration ends.
  const timed = await g.send('ipy', '%timeit sum(range(100))\r')
  assert.match(plain(timed.screen), /per loop \(mean ± std\. dev\. of \d+ runs?, [\d,]+ loops? each\)/u)
  assert.equal((await g.send('ipy', 'exit\r')).status, 'exited')
})

test('a notebook kernel runs on the same CPython process program, and a forked notebook forks it', gate, async t => {
  const g = await pythonOs(t)
  const descriptorRef = (present(osDevConfig(g.app).jobs).python as import('../packages/wasm-os/src/shapes.ts').JobSpec).descriptor
  const transport = procTreeKernelTransport(g.app, { simulate: input => g.app.simulate(input) })
  // The default cell budget (PYTHON_FUEL) runs the kernel with IPython mounted.
  const kernel = (window: string) => createKernelSession({ transport, window, descriptorRef })
  const text = (reply: KernelReply | null | undefined) => (reply?.outputs ?? []).map(out => {
    if (out.output_type === 'stream') return out.text
    if (out.output_type === 'error') return out.evalue
    return String(out.data?.['text/plain'] ?? '')
  }).join('')
  const original = kernel('win-1'), copy = kernel('win-2')
  const setup = await original.execute({ cell: 'c1', source: 'walk = 10' })
  const forked = await copy.execute({ named: setup.kernel, cell: 'c2', source: 'walk = walk + 5\nwalk' })
  assert.equal(forked.decision, 'fork', 'a forked notebook forks its kernel')
  assert.notEqual(forked.kernel.pid, setup.kernel.pid)
  assert.equal(text(forked.reply), '15')
  const kept = await original.execute({ named: setup.kernel, cell: 'c2', source: 'walk = walk - 3\nwalk' })
  assert.equal(text(kept.reply), '7')
  assert.equal(text((await copy.execute({ named: forked.kernel, cell: 'c3', source: 'walk' })).reply), '15')
})

test('a shared Python prompt forks only a clean template on the same drive', gate, async t => {
  const g = await pythonOs(t)
  const permissions = { compute: 'anyone', deliver: 'anyone', signal: 'owner', fork: 'anyone' }
  const start = async (pid: string) => {
    const before = performance.now()
    const proc = await g.exec(['python'], pid, { permissions, useTemplate: true })
    t.diagnostic(pid + ' launch ms ' + Math.round(performance.now() - before))
    assert.match(plain(proc.stdout), BANNER)
    assert.deepEqual(proc.permissions, permissions)
    return proc
  }
  const cold = await start('cold')
  assert.deepEqual((await g.app.query<{ templatePrograms: string[] }>('procs', {query:'describe',arguments:{}})).templatePrograms, ['python', 'python3', 'sqlite3', 'node', 'js', 'ipython', 'pi'])
  assert.equal(present(cold.children).length, 1, JSON.stringify({step:cold.step,argv:cold.argv,children:cold.children,reason:cold.waitReason,stdout:cold.stdout}))
  const warm = await start('warm')
  assert.match(warm.parentPid ?? '', /^tpl-/, 'second Python is a real fork')
  const template = present(await g.proc(warm.parentPid!)) as unknown as ProcRecord
  assert.deepEqual((await g.app.query<{ results: { result: { job: unknown } }[] }>('os/dev', null)).results.at(-1)?.result.job, { topic: 'procs', pid: 'warm' })
  for (const key of ['checkpointRoot', 'ramRoot', 'stdout', 'stderr', 'fuelUsed', 'step', 'waitReason', 'env', 'tty', 'argv'] as (keyof ProcRecord)[]) {
    assert.deepEqual(warm[key], cold[key], key)
  }
  assert.notEqual(warm.vmgenid, cold.vmgenid)
  assert.equal(template.permissions.deliver, 'admins')
  const line = "print('n' in globals(), 6 * 7)\r"
  const first = await g.send('cold', line)
  const second = await g.send('warm', line)
  assert.match(plain(second.stdout), /False 42\s+>>> $/u)
  assert.equal(first.stdout, second.stdout)
  assert.equal(first.fuelUsed, second.fuelUsed)
  await g.send('cold', 'n = 9\r')
  assert.match(plain((await g.send('warm', line)).screen), /False 42\s+>>> $/u)
  await g.send(template.pid, 'n = 10\r') // Administrator can touch a protected process.
  const dirty = await start('dirty')
  assert.equal(dirty.parentPid, null, 'dirty template must cold boot')
  assert.match(plain((await g.send('dirty', line)).screen), /False 42\s+>>> $/u)
  await g.writeFile('/changed.txt', 'new')
  const changed = await start('changed')
  assert.equal(changed.parentPid, null, 'changed drive must cold boot')
  assert.equal(present(changed.children).length, 1, 'a clean launch on a nonempty drive can seed a fresh template')
})

// SPDX-License-Identifier: MIT
// `node` in a terminal: its prompt, and scripts that ask the person there. Both are the job program
// js.continuation.wasm (scripts/build-tools-job.ts).
import assert from 'node:assert/strict'
import test from 'node:test'
import { runOnOs } from '../packages/wasm-os/src/os.ts'
import { classifyEffectCommand, TOOL_JOBS } from '../packages/wasm-os/src/effect-jobs.ts'
import { putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { toolJobFiles } from '../packages/wasm-os/src/optional-artifacts.ts'
import { installStarterPackages } from '../packages/wasm-os/src/packages.ts'
import { resizeProc } from '../packages/wasm-os/src/proc-tree.ts'
import { continuationProgram, openJobOs, osDevConfig, plain } from './job-helpers.ts'
import { KINDS, MORE_KINDS, nest } from './node-nesting.ts'
import { present } from './present.ts'

/** An OS whose `node` job is the one the package ships. */
const openNodeOs = (t: import('node:test').TestContext) => openJobOs(t, async cas => {
  const files = present(toolJobFiles('js'))
  const { maxFuel } = present(TOOL_JOBS.find(({ program }) => program === 'js'))
  return { node: { descriptor: await putJobProgram(cas, continuationProgram(files.wasm.slice(0, -'.wasm'.length)), { maxFuel }), argv: ['node'] } }
})

test('node alone is a prompt that keeps its state, waits for promises and timers, and stops at Ctrl-C', { timeout: 240_000 }, async t => {
  const g = await openNodeOs(t)
  // What its child processes are
  await installStarterPackages(g.app, { name: 'dev', packages: ['js'] })
  const pid = 'prompt'
  const type = async (data: string) => plain(present(await g.settle(pid, await g.send(pid, data))).stdoutDelta)
  const first = present(await g.settle(pid, await g.exec(['node'], pid) as Awaited<ReturnType<typeof g.proc>> | null)) as unknown as import('../packages/wasm-os/src/shapes.ts').ProcRecord
  assert.match(plain(first.stdoutDelta), /^Welcome to Node\.js v24\S+ \n.*\n> $/u)
  assert.equal(first.status, 'waiting')

  assert.equal(await type('let x = 41\r'), 'let x = 41 \nundefined \n> ')
  assert.equal(await type('x + 1\r'), 'x + 1 \n42 \n> ')
  assert.match(await type('function twice(n) {\r'), /\n\.\.\. $/u)
  assert.match(await type('return n * 2 }\r'), /\nundefined \n> $/u)
  assert.match(await type('twice(_)\r'), /\nNaN \n> $/u)
  assert.match(await type('[1, { a: twice(x) }]\r'), /\n\[ 1, \{ a: 82 \} \] \n> $/u)
  assert.match(await type("require('child_process').execFileSync('js', ['-p', '6 * 7'], { encoding: 'utf8' })\r"), /\n'42\\n' \n> $/u)

  // Errors, and the prompt behind everything an entry says
  assert.match(await type("/a(/.test('a')\r"), /\nUncaught SyntaxError: expecting '\)' \n> $/u)
  assert.match(await type("Promise.reject(new Error('lost')); 1\r"), /\n1 \nUncaught Error: lost\b[^>]* \n> $/u)

  // A promise holds the prompt until the timer that settles it, and a timer fires while nobody types
  assert.match(await type("await new Promise(done => setTimeout(done, 50, 'later'))\r"), /50, 'later'\)\) \n$/u)
  assert.match(plain((await g.step(pid))?.stdoutDelta), /^'later' \n> $/u)
  assert.match(await type("var timer = setTimeout(() => console.log('tick'), 50)\r"), /\nundefined \n> $/u)
  assert.equal(plain((await g.step(pid))?.stdoutDelta), 'tick \n')

  assert.match(await type('await new Promise(() => {})\r'), /\nUncaught Error: Nothing is left that could settle this promise \n> $/u)

  // Ctrl-C: at the prompt, while a promise is open, and in an endless loop
  assert.match(await type('typed\x03'), /typed\^C \n\(To exit, press Ctrl\+D or type \.exit\) \n> $/u)
  await type('await new Promise(done => setTimeout(done, 1e8))\r')
  assert.match(await type('\x03'), /^\^CUncaught Error: Script execution was interrupted by `SIGINT` \n> $/u)
  assert.equal((await g.send(pid, 'while (true);\r')).status, 'yielded')
  assert.match(await type('\x03'), /^\^CUncaught Error: Script execution was interrupted by `SIGINT` \n> $/u)
  assert.match(await type('x\r'), /\n41 \n> $/u)

  await type("process.stdout.on('resize', () => console.log('now', process.stdout.columns)); 0\r")
  await resizeProc(g.app, { pid, cols: 101, rows: 30 })
  assert.match(plain((await g.settle(pid) as unknown as import('../packages/wasm-os/src/shapes.ts').ProcRecord)?.stdout), /now 101 \n$/u)

  // Ctrl-D ends it, and then it takes no more
  const last = present(await g.settle(pid, await g.send(pid, '\x04'))) as unknown as import('../packages/wasm-os/src/shapes.ts').ProcRecord
  assert.deepEqual([last.status, last.exitCode], ['exited', 0])
  assert.notEqual(present((await g.preview(pid, '1\r'))[0]).outcome, 'accepted')

  const replica = await g.open({ policy: { mode: 'execute' } })
  try {
    await replica.caughtUp()
    const again = await g.proc(pid, replica) as unknown as import('../packages/wasm-os/src/shapes.ts').ProcRecord
    assert.deepEqual([again.stateRoot, again.stdout, again.exitCode], [last.stateRoot, last.stdout, 0])
  } finally { await replica.close() }
})

test('a program nests as deep at the prompt as in a run, and too deep is a RangeError the prompt lives on after', { timeout: 300_000 }, async t => {
  const g = await openNodeOs(t)
  await g.writeFile('/kinds.js', `${nest}
    globalThis.kinds = { ${Object.entries({ ...KINDS, ...MORE_KINDS }).map(([name, code]) => `${JSON.stringify(name)}: ${code}`).join(',\n')} }
    globalThis.deep = (name, n) => { try { kinds[name](n); return 'ok' } catch (e) { return e.name } }`)
  const pid = 'deep'
  await g.settle(pid, await g.exec(['node'], pid) as Awaited<ReturnType<typeof g.proc>> | null)
  const type = async (data: string) => present(await g.settle(pid, await g.send(pid, data)))
  await type("globalThis.require = require; require('/mnt/kinds.js'); 0\r")
  for (const name of Object.keys({ ...KINDS, ...MORE_KINDS })) {
    // Thousands of levels, as in node-depth.test.ts
    if (Object.hasOwn(KINDS, name)) assert.match(plain((await type(`deep(${JSON.stringify(name)}, 2000)\r`)).stdoutDelta), /\n'ok' \n> $/u, name)
    const said = await type(`deep(${JSON.stringify(name)}, 100000)\r`)
    // Where the limit falls on a name or in a pattern, QuickJS calls it a SyntaxError; an async function goes on in turns
    assert.match(plain(said.stdoutDelta), name === 'async' ? /\n'(?:ok|RangeError)' \n> $/u : /\n'(?:RangeError|SyntaxError)' \n> $/u, name)
  }
  // Stopped between two slices at the depth of the limit, it goes on where it was
  const depth = `var down = k => { try { return down(k + 1) } catch { let s = 0; for (let i = 0; i < 3e6; i++) s += i; return [k > 2000, s] } }; down(0)\r`
  const slices = await g.send(pid, depth)
  assert.equal(slices.status, 'yielded')
  assert.match(plain(present(await g.settle(pid, slices)).stdoutDelta), /\n\[ true, 4499998500000 \] \n> $/u)
})

test('a script runs at once until it turns to its input, and only then starts again as a job', { timeout: 240_000 }, async t => {
  // The image: `js` is the small engine, and `node` Node.js itself
  const g = await openJobOs(t, async () => ({}), { os: {} })
  const jobs = Object.keys(present(osDevConfig(g.app).jobs))
  for (const program of ['js', 'node']) {
    assert.equal(classifyEffectCommand(program, jobs).mode, 'job')
    assert.equal(classifyEffectCommand(program + ' -i', jobs).mode, 'job')
    assert.equal(classifyEffectCommand(program + ' --version', jobs).terminal, undefined)
  }
  const { mode, terminal, argv } = classifyEffectCommand('js ask.js -i', jobs)
  assert.deepEqual([mode, terminal, argv], ['oneshot', true, ['js', 'ask.js', '-i']])
  // A script for Node.js may ask for the network, so it is a job from the start
  assert.equal(classifyEffectCommand('node ask.js -i', jobs).mode, 'job')

  await g.writeFile('/ask.js', `require('fs').appendFileSync('/mnt/runs.txt', 'run\\n')
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout })
    rl.question('Name? ', name => { console.log('Hello ' + name); rl.close() })`)
  // As the prompts of npm packages do: key by key, without an echo
  await g.writeFile('/pick.mjs', `import readline from 'node:readline'
    readline.emitKeypressEvents(process.stdin)
    if (process.stdin.isTTY) process.stdin.setRawMode(true)
    let at = 0
    process.stdout.write('red or blue?')
    process.stdin.on('keypress', (text, key) => {
      if (key.name === 'down') at++
      if (key.name === 'return') { console.log(' ' + ['red', 'blue'][at]); process.exit(at) }
    })`)
  await g.writeFile('/plain.js', "require('fs').writeFileSync('/mnt/plain.txt', String(process.stdout.isTTY)); console.log('done')")
  const run = (script: string, extra = {}) => runOnOs(g.app, { name: 'dev', argv: ['js', script], cwd: '/mnt', terminal: true, ...extra })

  const plainRun = await run('plain.js')
  assert.deepEqual([plainRun.result?.exitCode, plainRun.result?.stdout, (await g.file('/plain.txt')).text], [0, 'done\n', 'false'])

  const asked = await run('ask.js')
  assert.deepEqual([asked.result, asked.code], [null, 'os:needs_terminal'])
  assert.equal(await g.file('/runs.txt').then(f => f?.text ?? null, () => null), null, 'nothing of the refused run applies')
  const waiting = present(await g.settle('ask', await g.exec(['js', 'ask.js'], 'ask') as Awaited<ReturnType<typeof g.proc>> | null)) as unknown as import('../packages/wasm-os/src/shapes.ts').ProcRecord
  assert.deepEqual([waiting.status, plain(waiting.stdoutDelta)], ['waiting', 'Name? '])
  const answered = present(await g.settle('ask', await g.send('ask', 'Ada\r'))) as unknown as import('../packages/wasm-os/src/shapes.ts').ProcRecord
  assert.deepEqual([answered.exitCode, plain(answered.stdoutDelta)], [0, 'Ada \nHello Ada \n'])
  assert.equal((await g.file('/runs.txt')).text, 'run\n')

  assert.equal((await run('pick.mjs')).code, 'os:needs_terminal')
  await g.settle('pick', await g.exec(['js', 'pick.mjs'], 'pick') as Awaited<ReturnType<typeof g.proc>> | null)
  await g.settle('pick', await g.send('pick', '\x1b[B'))
  const picked = present(await g.settle('pick', await g.send('pick', '\r'))) as unknown as import('../packages/wasm-os/src/shapes.ts').ProcRecord
  assert.deepEqual([picked.exitCode, plain(picked.stdoutDelta)], [1, ' blue \n'])

  // Node.js writes and hears the person as it runs
  const said = present(await g.settle('real', await g.exec(['node', 'ask.js'], 'real') as Awaited<ReturnType<typeof g.proc>> | null)) as unknown as import('../packages/wasm-os/src/shapes.ts').ProcRecord
  assert.deepEqual([said.status, plain(said.stdout).trim()], ['waiting', 'Name?'])
  const heard = present(await g.settle('real', await g.send('real', 'Ada\r'))) as unknown as import('../packages/wasm-os/src/shapes.ts').ProcRecord
  assert.equal(heard.exitCode, 0)
  assert.match(plain(heard.stdout), /Hello Ada/u)

  // Without a person at it, a run reads to the end of the input it has; a line for the shell cannot be a job
  const unattended = await run('ask.js', { terminal: false })
  assert.deepEqual([unattended.result?.exitCode, unattended.result?.stdout], [0, 'Name? '])
  assert.equal((await runOnOs(g.app, { name: 'dev', cmd: 'js ask.js', terminal: true })).code, 'os:invalid_command')
})

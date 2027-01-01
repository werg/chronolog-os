// SPDX-License-Identifier: MIT
// External-effect job classification and live end-to-end HTTP receipt execution of
// `chronolog-tools.continuation.wasm` (`curl`, `wget`, `git-https`).
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { classifyEffectCommand, commandNames } from '../packages/wasm-os/src/effect-jobs.ts'
import { createOutside, type OutsideQuestion } from '../packages/wasm-os/src/outside.ts'
import { execOnOs, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { TEST_QUIET_MS } from './helpers.ts'
import { continuationProgram, openJobOs } from './job-helpers.ts'
import { present } from './present.ts'

const TOOLS = resolve(import.meta.dirname, '../packages/wasm-os-tools/artifacts/chronolog-tools.continuation')

test('classifyEffectCommand routes pure invocations to oneshot and external-effect invocations to jobs', () => {
  const jobs = ['nano', 'sqlite3', 'bc', 'python3', 'pip', 'curl', 'wget', 'node', 'npm', 'npx', 'git-https']

  // Pure and offline invocations stay oneshot
  for (const cmd of ['npm --help', 'curl --help', 'git status', 'git push tendril::abc123', 'curl https://example.com | jq .']) {
    const c = classifyEffectCommand(cmd, jobs)
    assert.equal(c.mode, 'oneshot', `${cmd} should stay oneshot, got ${JSON.stringify(c)}`)
  }

  // Network-bearing invocations route to pausable HTTP effect jobs
  const curl = classifyEffectCommand('curl -s https://api.example.com/v1', jobs)
  assert.equal(curl.mode, 'job')
  assert.equal(curl.program, 'curl')
  assert.deepEqual(curl.effects, ['http'])
  assert.deepEqual(curl.argv, ['curl', '-s', 'https://api.example.com/v1'])

  const wget = classifyEffectCommand('wget https://example.com/file.txt', jobs)
  assert.equal(wget.mode, 'job')
  assert.equal(wget.program, 'wget')
  assert.deepEqual(wget.effects, ['http'])

  const npmInstall = classifyEffectCommand('npm install marked', jobs)
  assert.equal(npmInstall.mode, 'job')
  assert.equal(npmInstall.program, 'npm')
  assert.deepEqual(npmInstall.effects, ['tty', 'http', 'compute'])
  assert.deepEqual(npmInstall.argv, ['npm', 'install', 'marked'])

  // A script may ask for the network as well
  const npmRun = classifyEffectCommand('npm run build', jobs)
  assert.equal(npmRun.mode, 'job')
  assert.equal(npmRun.program, 'npm')

  const gitClone = classifyEffectCommand('git clone https://github.com/org/repo.git /mnt/repo', jobs)
  assert.equal(gitClone.mode, 'job')
  assert.equal(gitClone.program, 'git-https')
  assert.deepEqual(gitClone.effects, ['http'])
  assert.deepEqual(gitClone.argv, ['git-https', 'clone', 'https://github.com/org/repo.git', '/mnt/repo'])

  // Missing job falls back to oneshot gracefully (un-upgraded OS)
  assert.equal(classifyEffectCommand('curl https://example.com', ['nano']).mode, 'oneshot')
  assert.equal(classifyEffectCommand('npm install marked', ['nano']).mode, 'oneshot')
})

test('the names that a shell line starts programs by', () => {
  for (const [line, names] of [
    ['npm run build | tee log', ['npm', 'tee']],
    ['cd app && npm i; A=1 node x.js > out 2>&1', ['cd', 'npm', 'node']],
    ['echo "npm; node" \'a|b\' c\\;d', ['echo']],
    ['if test -f a; then ./run.sh; else (gemini -p hi); fi', ['test', './run.sh', 'gemini']],
    ['time env X=1 pip install a # && curl b', ['pip']],
    ['# don\'t stop here\nnpm i # it\'s slow\nls', ['npm', 'ls']],
    ['cat < npm > node', ['cat']],
    ['"my tool" a & $EDITOR b', ['my tool']],
    ['', []],
  ] as [string, string[]][]) assert.deepEqual(commandNames(line), names, line)
})

test('where the shell is a job, a line with a program that is live, or not the OS\'s, runs live as a whole', () => {
  const jobs = ['node', 'npm', 'npx', 'sh', 'nano', 'python3'], commands = new Set(['ls', 'grep', 'cat', 'tee', 'cd', 'echo', 'test'])
  for (const line of ['npm run build | tee log', 'cd app && node x.js', 'gemini', './build.sh --fast', '~/.local/bin/tool', 'cat a | my-filter']) {
    const { mode, argv, effects } = classifyEffectCommand(line, jobs, { commands })
    assert.deepEqual([mode, argv, effects], ['job', ['sh', '-c', line], ['tty', 'http', 'compute']], line)
  }
  for (const line of ['ls -la', 'cat a | grep b > c', '/usr/bin/ls', 'echo npm; ls']) assert.equal(classifyEffectCommand(line, jobs, { commands }).mode, 'oneshot', line)
  // A program of the image alone needs no shell around it, and without the shell's job all is as before
  assert.deepEqual(classifyEffectCommand('nano a.txt', jobs, { commands }).argv, ['nano', 'a.txt'])
  assert.equal(classifyEffectCommand('npm run build | tee log', ['npm', 'npx'], { commands }).mode, 'oneshot')
  assert.equal(classifyEffectCommand('gemini', ['node'], { commands }).mode, 'oneshot')
})

test('on an image with Node.js itself, node, npm and npx run live', () => {
  const jobs = ['node', 'npm', 'npx']
  for (const command of ['node', 'node server.js', 'npm run dev', 'npm install marked', 'npx create-vite app']) {
    const { mode, effects } = classifyEffectCommand(command, jobs)
    assert.deepEqual([command, mode, effects], [command, 'job', ['tty', 'http', 'compute']])
  }
  assert.equal(classifyEffectCommand('node --version', jobs).mode, 'oneshot')
  // Without npx `node` is the small one of the coding tools: a script runs in one go, until it wants the terminal
  const small = classifyEffectCommand('node server.js', ['node'])
  assert.deepEqual([small.mode, small.terminal], ['oneshot', true])
  // There is no small npm: a job of that name is npm itself
  const npm = classifyEffectCommand('npm run dev', ['node', 'npm'])
  assert.deepEqual([npm.mode, npm.effects], ['job', ['tty', 'http', 'compute']])
})

test('chronolog-tools continuation job pauses for owner-approved HTTP receipt and handles denial cleanly', {
  timeout: 120_000,
}, async t => {

  const g = await openJobOs(t, async cas => {
    const descriptor = await putJobProgram(cas, continuationProgram(TOOLS))
    return {
      curl: { descriptor, argv: ['curl'], effects: ['http'] },
    }
  })

  // 1. Successful owner-approved HTTP fetch via `curl`
  const approved = present(await execOnOs(g.app, {
    name: 'dev',
    argv: ['curl', 'https://api.example.test/hello.json'],
    pid: 'curl-ok',
    tty: { cols: 80, rows: 24 },
  }))
  assert.ok(approved.owner)
  assert.equal(approved.status, 'waiting', JSON.stringify(approved))
  assert.equal(approved.exchanges?.[0]?.url, 'https://api.example.test/hello.json')

  const seenRequests: OutsideQuestion[] = []
  const gwAllow = createOutside(g.app, {
    owner: approved.owner,
    approve: async req => { seenRequests.push(req); return ('once' as const) },
    fetchFn: async url => {
      assert.equal(url, 'https://api.example.test/hello.json')
      return new Response('{"hello":"chronolog"}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  await gwAllow.tick()
  await gwAllow.idle()
  gwAllow.stop()
  await g.app.sync()
  const finished = await g.app.query<import('../packages/wasm-os/src/shapes.ts').ProcRecord>('procs', { query: 'get', arguments: { pid: 'curl-ok' } })
  assert.equal(finished.status, 'exited', JSON.stringify(finished))
  assert.equal(finished.exitCode, 0, JSON.stringify(finished))
  assert.equal(finished.stdout.trim(), '{"hello":"chronolog"}')
  assert.equal(seenRequests.length, 1)

  // 2. Nearest rejected: owner denies the HTTP origin -> guest receives http:denied and exits non-zero
  const denied = present(await execOnOs(g.app, {
    name: 'dev',
    argv: ['curl', 'https://blocked.example.test/secret'],
    pid: 'curl-deny',
    tty: { cols: 80, rows: 24 },
  }))
  assert.ok(denied.owner)
  assert.equal(denied.status, 'waiting')
  assert.equal(denied.exchanges?.[0]?.url, 'https://blocked.example.test/secret')
  const gwDeny = createOutside(g.app, {
    owner: denied.owner,
    approve: async () => ('denied' as const),
    fetchFn: async () => { throw new Error('fetch must not run when denied') },
  })
  await gwDeny.tick()
  await gwDeny.idle()
  gwDeny.stop()
  await g.app.sync()
  const deniedDone = await g.app.query<import('../packages/wasm-os/src/shapes.ts').ProcRecord>('procs', { query: 'get', arguments: { pid: 'curl-deny' } })
  assert.equal(deniedDone.status, 'exited', JSON.stringify(deniedDone))
  assert.notEqual(deniedDone.exitCode, 0)
  assert.match(deniedDone.stdout + deniedDone.stderr, /http:denied/u)
})

test('a command that reached the log late is written again, and exec still answers with its process', { timeout: 60_000 }, async t => {
  const g = await openJobOs(t, async cas => ({
    curl: { descriptor: await putJobProgram(cas, continuationProgram(TOOLS)), argv: ['curl'], effects: ['http'] },
  }))
  const other = await g.open({ policy: { mode: 'execute' } })
  t.after(() => other.close())
  await other.caughtUp()
  // Offline from the write until the log's window has closed on another device's write
  g.app.setOnline(false)
  const late = new Proxy(g.app, {
    get(app, key) {
      if (key === 'caughtUp') return async () => {
        await new Promise(resolve => setTimeout(resolve, TEST_QUIET_MS + 200))
        const barrier = await other.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path: '/barrier', text: 'x' } } }] })
        assert.equal((await barrier.finalized()).outcome, 'accepted')
        app.setOnline(true)
        await app.caughtUp()
      }
      const value = Reflect.get(app, key, app)
      return typeof value === 'function' ? value.bind(app) : value
    },
  })
  const proc = present(await execOnOs(late, { name: 'dev', argv: ['curl', 'https://api.example.test/late'], pid: 'curl-late', tty: { cols: 80, rows: 24 } }))
  assert.equal(proc.status, 'waiting')
  assert.equal(proc.exchanges?.[0]?.url, 'https://api.example.test/late')
})

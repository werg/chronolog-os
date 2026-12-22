// SPDX-License-Identifier: MIT
// External-effect job classification and live end-to-end HTTP receipt execution of
// `chronolog-tools.continuation.wasm` (`curl`, `wget`, `npm install`, `git-https`).
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { classifyEffectCommand, describeJobEffects, effectsForJob } from '../packages/wasm-os/src/effect-jobs.mjs'
import { createEgressGateway } from '../packages/wasm-os/src/http.mjs'
import { execOnOs, putJobProgram } from '../packages/wasm-os/src/jobs.mjs'
import { TEST_SLACK_MS } from './helpers.mjs'
import { openJobOs } from './job-helpers.mjs'
import { present } from './present.mjs'

const CONT_WASM = resolve(import.meta.dirname, '../packages/wasm-os-tools/artifacts/chronolog-tools.continuation.wasm')
const CONT_JSON = resolve(import.meta.dirname, '../packages/wasm-os-tools/artifacts/chronolog-tools.continuation.json')

test('classifyEffectCommand routes pure invocations to oneshot and external-effect invocations to jobs', () => {
  const jobs = ['nano', 'sqlite3', 'bc', 'python3', 'pip', 'curl', 'wget', 'npm', 'git-https']

  // Pure / offline invocations stay fast oneshot
  for (const cmd of [
    'npm', 'npm --help', 'npm init -y', 'npm run build', 'npm test', 'npm ls', 'npm uninstall foo',
    'curl --help', 'wget -h',
    'git status', 'git commit -m ok', 'git diff HEAD', 'git push tendril::abc123',
    'ls -la', 'rg foo /mnt', 'curl https://example.com | jq .',
  ]) {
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
  assert.deepEqual(npmInstall.effects, ['http', 'compute'])
  assert.deepEqual(npmInstall.argv, ['npm', 'install', 'marked'])

  const npmBare = classifyEffectCommand('npm i', jobs)
  assert.equal(npmBare.mode, 'job')
  assert.equal(npmBare.program, 'npm')

  const gitClone = classifyEffectCommand('git clone https://github.com/org/repo.git /mnt/repo', jobs)
  assert.equal(gitClone.mode, 'job')
  assert.equal(gitClone.program, 'git-https')
  assert.deepEqual(gitClone.effects, ['http'])
  assert.deepEqual(gitClone.argv, ['git-https', 'clone', 'https://github.com/org/repo.git', '/mnt/repo'])

  // Interactive & compute jobs keep their effect declarations
  const nano = classifyEffectCommand('nano /mnt/notes.txt', jobs)
  assert.equal(nano.mode, 'job')
  assert.deepEqual(nano.effects, ['tty'])
  assert.deepEqual(effectsForJob('pip'), ['http', 'compute'])
  assert.match(describeJobEffects(['http']), /signed receipt/u)
  assert.match(describeJobEffects(['tty']), /Interactive terminal/u)

  // Missing job falls back to oneshot gracefully (un-upgraded OS)
  assert.equal(classifyEffectCommand('curl https://example.com', ['nano']).mode, 'oneshot')
  assert.equal(classifyEffectCommand('npm install marked', ['nano']).mode, 'oneshot')
})

test('chronolog-tools continuation job pauses for owner-approved HTTP receipt and handles denial cleanly', {
  timeout: 120_000,
}, async t => {
  assert.ok(existsSync(CONT_WASM) && existsSync(CONT_JSON), 'chronolog-tools.continuation.{wasm,json} must be built')
  const manifest = JSON.parse(readFileSync(CONT_JSON, 'utf8'))
  const bytes = new Uint8Array(readFileSync(CONT_WASM))

  const g = await openJobOs(t, async cas => {
    const descriptor = await putJobProgram(cas, { ...manifest, bytes })
    return {
      curl: { descriptor, argv: ['curl'], effects: ['http'] },
      npm: { descriptor, argv: ['npm'], effects: ['http', 'compute'] },
    }
  })

  // Query jobCapabilities from os/dev
  const caps = await g.app.query('os/dev', { query: 'jobCapabilities' })
  assert.deepEqual(caps.curl.effects, ['http'])
  assert.deepEqual(caps.npm.effects, ['http', 'compute'])

  // 1. Successful owner-approved HTTP fetch via `curl`
  const approved = present(await execOnOs(g.app, {
    name: 'dev',
    argv: ['curl', 'https://api.example.test/hello.json'],
    pid: 'curl-ok',
    tty: { cols: 80, rows: 24 },
  }))
  assert.ok(approved.owner)
  assert.equal(approved.status, 'waiting', JSON.stringify(approved))
  assert.match(String(approved.waitReason), /^http:/u)
  assert.equal(approved.httpRequest?.url, 'https://api.example.test/hello.json')

  const seenRequests = []
  const gwAllow = createEgressGateway(g.app, {
    owner: approved.owner,
    approve: async req => { seenRequests.push(req); return /** @type {const} */ ('once') },
    fetchFn: async url => {
      assert.equal(url, 'https://api.example.test/hello.json')
      return new Response('{"hello":"chronolog"}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  await gwAllow.tick()
  await gwAllow.idle()
  await g.app.sync()
  const finished = await g.app.query('procs', { query: 'get', arguments: { pid: 'curl-ok' } })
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
  assert.match(String(denied.waitReason), /^http:/u)
  const gwDeny = createEgressGateway(g.app, {
    owner: denied.owner,
    approve: async () => /** @type {const} */ ('denied'),
    fetchFn: async () => { throw new Error('fetch must not run when denied') },
  })
  await gwDeny.tick()
  await gwDeny.idle()
  await g.app.sync()
  const deniedDone = await g.app.query('procs', { query: 'get', arguments: { pid: 'curl-deny' } })
  assert.equal(deniedDone.status, 'exited', JSON.stringify(deniedDone))
  assert.notEqual(deniedDone.exitCode, 0)
  assert.match(deniedDone.stdout + deniedDone.stderr, /http:denied/u)
})

test('a command that reached the log late is written again, and exec still answers with its process', { timeout: 60_000 }, async t => {
  const g = await openJobOs(t, async cas => ({
    curl: { descriptor: await putJobProgram(cas, { ...JSON.parse(readFileSync(CONT_JSON, 'utf8')), bytes: new Uint8Array(readFileSync(CONT_WASM)) }), argv: ['curl'], effects: ['http'] },
  }))
  const other = await g.open({ policy: { mode: 'execute' }, attest: true })
  t.after(() => other.close())
  await other.caughtUp()
  // Offline from the write until the log's window has closed on another device's write
  g.app.setOnline(false)
  const late = new Proxy(g.app, {
    get(app, key) {
      if (key === 'caughtUp') return async () => {
        await new Promise(resolve => setTimeout(resolve, TEST_SLACK_MS + 200))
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
  assert.equal(proc.httpRequest?.url, 'https://api.example.test/late')
})

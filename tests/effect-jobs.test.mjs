// SPDX-License-Identifier: MIT
// External-effect job classification and live end-to-end HTTP receipt execution of
// `chronolog-tools.continuation.wasm` (`curl`, `wget`, `npm install`, `git-https`).
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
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

/** A registry tarball holding one file, `package/<name>`: a ustar header, the data, two empty blocks. */
function packageTarball(/** @type {string} */ name, /** @type {string} */ text) {
  const data = Buffer.from(text)
  const header = Buffer.alloc(512)
  header.write(`package/${name}`, 0)
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124)
  header.write('00000000000\0', 136)
  header.write('        0', 148)
  header.write('ustar\x0000', 257)
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148)
  const body = Buffer.alloc(Math.ceil(data.length / 512) * 512)
  data.copy(body)
  return gzipSync(Buffer.concat([header, body, Buffer.alloc(1024)]))
}

test('npm install resolves a version range and latest through requests the OS accepts', { timeout: 120_000 }, async t => {
  const manifest = JSON.parse(readFileSync(CONT_JSON, 'utf8'))
  const g = await openJobOs(t, async cas => ({
    npm: { descriptor: await putJobProgram(cas, { ...manifest, bytes: new Uint8Array(readFileSync(CONT_WASM)) }), argv: ['npm'], effects: ['http', 'compute'] },
  }))
  const tarball = packageTarball('index.js', 'module.exports = 1\n')
  const registry = 'https://registry.npmjs.org'
  const version = (/** @type {string} */ name, latest = '2.3.4') => ({ name, version: latest, dist: { tarball: `${registry}/${name}/-/${name}-${latest}.tgz` } })
  const started = present(await execOnOs(g.app, {
    name: 'dev', argv: ['npm', 'install', 'ranged@^2.1', 'current@^2.1', 'newest', 'large@^1', 'huge@^1'], cwd: '/mnt', pid: 'npm-range', tty: { cols: 80, rows: 24 },
  }))
  assert.equal(started.status, 'waiting', JSON.stringify(started))
  /** @type {string[]} */
  const fetched = []
  const gateway = createEgressGateway(g.app, {
    owner: present(started.owner),
    approve: async () => /** @type {const} */ ('once'),
    fetchFn: async url => {
      fetched.push(String(url).replace(registry, ''))
      if (String(url).endsWith('/large/last-week')) return new Response(JSON.stringify({ package: 'large', downloads: { '1.3.9': 5, '1.10.0': 1, '1.4.0': 7, '3.0.0': 9 } }), { status: 200 })
      if (String(url).endsWith('/last-week') || String(url).endsWith('/large/1.10.0')) return new Response('{}', { status: 404 })
      if (String(url).endsWith('.tgz')) return new Response(tarball, { status: 200 })
      if (/\/(?:large|huge)$/u.test(String(url))) return new Response(new Uint8Array(8 * 1024 * 1024 + 1), { status: 200 })
      const name = String(url).slice(registry.length + 1).split('/')[0] ?? ''
      const old = ['ranged', 'large', 'huge'].includes(name)
      const body = String(url).endsWith('/latest') ? version(name, old ? '3.0.0' : '2.3.4') : String(url).endsWith('/1.4.0') ? version(name, '1.4.0') : { versions: { '2.3.4': version(name), '3.0.0': version(name, '3.0.0') } }
      return new Response(JSON.stringify(body), { status: 200 })
    },
  })
  let done = started
  for (let turn = 0; turn < 24 && done.status !== 'exited'; turn++) {
    await gateway.tick()
    await gateway.idle()
    await g.app.sync()
    done = await g.app.query('procs', { query: 'get', arguments: { pid: 'npm-range' } })
  }
  // `latest` is asked for first: only a range it is not in needs the listing of every version, and
  // only one larger than a response npm's download counts, whose newest version may be gone (1.10.0)
  const counts = 'https://api.npmjs.org/versions'
  assert.deepEqual(fetched, ['/ranged/latest', '/ranged', '/ranged/-/ranged-2.3.4.tgz', '/current/latest', '/current/-/current-2.3.4.tgz',
    '/newest/latest', '/newest/-/newest-2.3.4.tgz', '/large/latest', '/large', `${counts}/large/last-week`, '/large/1.10.0', '/large/1.4.0', '/large/-/large-1.4.0.tgz',
    '/huge/latest', '/huge', `${counts}/huge/last-week`])
  assert.equal(done.exitCode, 1)
  assert.match(`${done.stdout}${done.stderr}`, /NPM_LISTING_TOO_LARGE: huge has too many versions .*Name one version/u)
})

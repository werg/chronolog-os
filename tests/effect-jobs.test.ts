// SPDX-License-Identifier: MIT
// External-effect job classification and live end-to-end HTTP receipt execution of
// `chronolog-tools.continuation.wasm` (`curl`, `wget`, `npm install`, `git-https`).
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { classifyEffectCommand, commandNames } from '../packages/wasm-os/src/effect-jobs.ts'
import type { ApproveHttp } from '../packages/wasm-os/src/http.ts'
import { createEgressGateway } from '../packages/wasm-os/src/http.ts'
import { execOnOs, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { TEST_QUIET_MS } from './helpers.ts'
import { continuationProgram, openJobOs } from './job-helpers.ts'
import { present } from './present.ts'

const TOOLS = resolve(import.meta.dirname, '../packages/wasm-os-tools/artifacts/chronolog-tools.continuation')

test('classifyEffectCommand routes pure invocations to oneshot and external-effect invocations to jobs', () => {
  const jobs = ['nano', 'sqlite3', 'bc', 'python3', 'pip', 'curl', 'wget', 'npm', 'git-https']

  // Pure and offline invocations stay oneshot
  for (const cmd of ['npm run build', 'curl --help', 'git status', 'git push tendril::abc123', 'curl https://example.com | jq .']) {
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
  // Without npx it is the small imitation: a script runs in one go
  assert.equal(classifyEffectCommand('node server.js', ['node', 'npm']).mode, 'oneshot')
  assert.equal(classifyEffectCommand('npm run dev', ['node', 'npm']).mode, 'oneshot')
})

test('chronolog-tools continuation job pauses for owner-approved HTTP receipt and handles denial cleanly', {
  timeout: 120_000,
}, async t => {

  const g = await openJobOs(t, async cas => {
    const descriptor = await putJobProgram(cas, continuationProgram(TOOLS))
    return {
      curl: { descriptor, argv: ['curl'], effects: ['http'] },
      npm: { descriptor, argv: ['npm'], effects: ['http', 'compute'] },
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
  assert.match(String(approved.waitReason), /^http:/u)
  assert.equal(approved.httpRequest?.url, 'https://api.example.test/hello.json')

  const seenRequests: Parameters<ApproveHttp>[0][] = []
  const gwAllow = createEgressGateway(g.app, {
    owner: approved.owner,
    approve: async req => { seenRequests.push(req); return ('once' as const) },
    fetchFn: async url => {
      assert.equal(url, 'https://api.example.test/hello.json')
      return new Response('{"hello":"chronolog"}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  await gwAllow.tick()
  await gwAllow.idle()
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
  assert.match(String(denied.waitReason), /^http:/u)
  const gwDeny = createEgressGateway(g.app, {
    owner: denied.owner,
    approve: async () => ('denied' as const),
    fetchFn: async () => { throw new Error('fetch must not run when denied') },
  })
  await gwDeny.tick()
  await gwDeny.idle()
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
  const other = await g.open({ policy: { mode: 'execute' }, attest: 'all' })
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
  assert.equal(proc.httpRequest?.url, 'https://api.example.test/late')
})

/** A registry tarball holding one file, `package/<name>`: a ustar header, the data, two empty blocks. */
function packageTarball(name: string, text: string) {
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
  const g = await openJobOs(t, async cas => ({
    npm: { descriptor: await putJobProgram(cas, continuationProgram(TOOLS)), argv: ['npm'], effects: ['http', 'compute'] },
  }))
  const tarball = packageTarball('index.js', 'module.exports = 1\n')
  const registry = 'https://registry.npmjs.org'
  const version = (name: string, latest = '2.3.4') => ({ name, version: latest, dist: { tarball: `${registry}/${name}/-/${name}-${latest}.tgz` } })
  const install = async (pid: string, ...specs: string[]) => present(await execOnOs(g.app, {
    name: 'dev', argv: ['npm', 'install', ...specs], cwd: '/mnt', pid, tty: { cols: 80, rows: 24 },
  }))
  const started = await install('npm-range', 'ranged@^2.1', 'current@^2.1', 'newest', 'large@^1')
  assert.equal(started.status, 'waiting', JSON.stringify(started))
  const fetched: string[] = []
  const gateway = createEgressGateway(g.app, {
    owner: present(started.owner),
    approve: async () => ('once' as const),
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
  const ended = async (pid: string) => {
    let done = await g.app.query('procs', { query: 'get', arguments: { pid } })
    for (let turn = 0; turn < 24 && done.status !== 'exited'; turn++) {
      await gateway.tick()
      await gateway.idle()
      await g.app.sync()
      done = await g.app.query('procs', { query: 'get', arguments: { pid } })
    }
    return done
  }
  const installed = await ended('npm-range')
  assert.equal(installed.exitCode, 0, `${installed.stdout}${installed.stderr}`)
  // `latest` is asked for first: only a range it is not in needs the listing of every version, and
  // only one larger than a response npm's download counts, whose newest version may be gone (1.10.0).
  // What each round lacks is asked for in one request a site, and every version is chosen before the first archive is fetched.
  const counts = 'https://api.npmjs.org/versions'
  assert.deepEqual(fetched.splice(0), ['/newest/latest', '/current/latest', '/large/latest', '/ranged/latest', '/large', '/ranged', `${counts}/large/last-week`, '/large/1.10.0', '/large/1.4.0',
    '/current/-/current-2.3.4.tgz', '/large/-/large-1.4.0.tgz', '/newest/-/newest-2.3.4.tgz', '/ranged/-/ranged-2.3.4.tgz'])
  // So one that cannot be chosen leaves the project as it was, and what is there is not asked for again
  await install('npm-huge', 'another', 'huge@^1')
  const done = await ended('npm-huge')
  assert.deepEqual(fetched, ['/another/latest', '/huge/latest', '/huge', `${counts}/huge/last-week`])
  assert.equal(done.exitCode, 1)
  assert.match(`${done.stdout}${done.stderr}`, /NPM_LISTING_TOO_LARGE: huge has too many versions .*Name one version/u)
})

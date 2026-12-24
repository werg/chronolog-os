// SPDX-License-Identifier: MIT
// `npm install` asks for all a round over the tree lacks in one request: the owner's device has many
// fetches in flight, one receipt answers them, and in whatever order the registry answered, a
// replica that executes everything has the same process and the same files.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseCasRef, readBlobDag } from '@chronolog/records'
import { createEgressGateway } from '../packages/wasm-os/src/http.mjs'
import { putJobProgram } from '../packages/wasm-os/src/jobs.mjs'
import { fakeNpmRegistry } from './fake-npm-registry.mjs'
import { openJobOs } from './job-helpers.mjs'
import { present } from './present.mjs'

const program = new URL('../packages/wasm-os-tools/artifacts/chronolog-tools.continuation', import.meta.url).pathname

/** Install `count` packages; `turns` is how often the program waited for the owner's device. */
async function install(/** @type {import('node:test').TestContext} */ t, /** @type {Parameters<typeof fakeNpmRegistry>[0]} */ options, /** @type {(url: string) => Response | null} */ instead = () => null) {
  const g = await openJobOs(t, async cas => ({ npm: { descriptor: await putJobProgram(cas, { ...JSON.parse(readFileSync(program + '.json', 'utf8')), bytes: new Uint8Array(readFileSync(program + '.wasm')) }), argv: ['npm'], effects: ['http', 'compute'] } }))
  const registry = fakeNpmRegistry(options)
  await g.writeFile('/app/package.json', JSON.stringify({ name: 'app', version: '1.0.0', dependencies: registry.dependencies }))
  const fetchFn = /** @type {typeof fetch} */ (async (url, init) => instead(String(url)) ?? registry.fetchFn(url, init))
  let proc = present(await g.exec(['npm', 'install'], 'npm', { cwd: '/mnt/app' }))
  const gateway = createEgressGateway(g.app, { owner: present(proc.owner), watchFiles: false, approve: async () => /** @type {const} */ ('origin'), fetchFn })
  t.after(() => gateway.stop())
  let turns = 0
  for (; proc.status !== 'exited' && turns < 40; turns++) {
    if (proc.httpRequest) { await gateway.tick(); await gateway.idle() } else await g.step('npm')
    proc = present(await g.proc('npm'))
  }
  return { g, registry, proc, turns }
}

/** A file's text: the drive names the content of one a program wrote. */
async function text(/** @type {Awaited<ReturnType<typeof install>>['g']} */ g, /** @type {string} */ path) {
  const { ref } = /** @type {{ ref: string }} */ (present(await g.file(path)))
  // The session bundles a store class of its own
  const cas = /** @type {import('@chronolog/records').ContentAddressedStore} */ (/** @type {unknown} */ (g.app.cas))
  return Buffer.from(present(await readBlobDag(cas, parseCasRef(ref), 'public'))).toString()
}

test('an install with many requests in flight gives every replica the same tree, whatever order the answers come in', { timeout: 300_000 }, async t => {
  // Each address answers at its own time, and the second page's in another order
  const jitter = (/** @type {number} */ by) => (/** @type {string} */ url) => [...url].reduce((sum, c) => (sum * by + c.charCodeAt(0)) % 41, 7)
  const { g, registry, proc, turns } = await install(t, { count: 64, delayMs: 5, jitter: jitter(31) })
  assert.deepEqual([proc.status, proc.exitCode, String(proc.stdout).trim()], ['exited', 0, 'added 64 package(s)'], proc.stderr)
  assert.equal(new Set(registry.asked).size, registry.asked.length, 'no address is asked for twice')
  assert.ok(registry.stats.most > 8, `${registry.stats.most} requests in flight at most`)
  assert.ok(turns < 12, `${turns} turns for ${registry.asked.length} requests`)

  const replica = await g.open({ policy: { mode: 'execute' } })
  t.after(() => replica.close())
  await replica.caughtUp()
  assert.equal(present(await g.proc('npm', replica)).stateRoot, proc.stateRoot)
  const lock = JSON.parse(await text(g, '/app/package-lock.json'))
  const places = Object.keys(lock.packages).filter(Boolean)
  assert.equal(places.length, 64)
  for (const place of ['', ...places]) {
    for (const file of place ? ['package.json', 'index.js'] : ['package-lock.json']) {
      const path = `/app/${place ? place + '/' : ''}${file}`
      const mine = await g.file(path)
      assert.ok(mine?.ref, path)
      assert.deepEqual(await g.file(path, replica), mine, path)
    }
  }
  const other = await install(t, { count: 64, delayMs: 5, jitter: jitter(17) })
  assert.deepEqual(JSON.parse(await text(other.g, '/app/package-lock.json')), lock)
})

test('packages of more files than one write may keep are unpacked over several steps', { timeout: 300_000 }, async t => {
  const { g, proc } = await install(t, { count: 4, files: 700, bytes: 200 })
  assert.deepEqual([proc.status, proc.exitCode, String(proc.stdout).trim()], ['exited', 0, 'added 4 package(s)'], proc.stderr)
  for (const name of ['p0', 'p1', 'p2', 'p3']) assert.equal(await text(g, `/app/node_modules/${name}/more/m699.js`), `export default '${name}-699'\n`)
})

test('one package of many that cannot be had ends the install with its name, and leaves no lock file', { timeout: 300_000 }, async t => {
  const { g, proc } = await install(t, { count: 12 }, url => /p7-.*\.tgz$/u.test(url) ? new Response('gone', { status: 410 }) : null)
  assert.deepEqual([proc.status, proc.exitCode], ['exited', 1])
  assert.match(String(proc.stdout), /HTTP 410 for https:\/\/registry\.npmjs\.org\/p7\/-\/p7-/u)
  assert.equal(await g.file('/app/package-lock.json'), null)
})

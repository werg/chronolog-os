// SPDX-License-Identifier: MIT
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { pack } from 'tar-stream'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { seedStandardModules } from '@chronolog/materializer'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { lockEnv, applyEnv, ENV_MANIFEST_FORMAT as format } from '../packages/wasm-os/src/env.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

const store = () => new ContentAddressedStore({ store: new MemoryBytesStore() })

type ReleaseSpec = [string, string, Record<string, string>, string?, Record<string, unknown>?]
async function registry(releases: ReleaseSpec[]) {
  const indexes = new Map()
  const archives = new Map()
  const reads = new Map()
  for (const [name, version, dependencies, code = 'export default 42', options] of releases) {
    const tar = pack()
    tar.entry({ name: 'package/package.json' }, JSON.stringify({ name, version, dependencies, ...options }))
    tar.entry({ name: 'package/index.mjs' }, code)
    tar.finalize()
    const chunks: Buffer[] = []
    for await (const chunk of tar) chunks.push((chunk as Buffer))
    const bytes = gzipSync(Buffer.concat(chunks))
    const url = 'https://registry.npmjs.org/' + encodeURIComponent(name)
    const tarball = url + '/-/' + version + '.tgz'
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
    archives.set(tarball, bytes)
    if (!indexes.has(url)) indexes.set(url, { versions: {} })
    // The registry's summary is deliberately different from the package bytes.
    indexes.get(url).versions[version] = { dist: { tarball, integrity }, dependencies: { unrelated: '*' } }
  }
  const fetchFn = async (url: string | URL | Request) => {
    const u = String(url)
    reads.set(u, (reads.get(u) ?? 0) + 1)
    if (archives.has(u)) return new Response(archives.get(u))
    assert.ok(indexes.has(u), u)
    return Response.json(indexes.get(u))
  }
  return { archives, fetchFn, reads }
}

test('a shared import map locks a cyclic graph, reuses aliases and satisfies later constraints', async () => {
  const { fetchFn, reads } = await registry([
    ['alpha', '1.0.0', { '@demo/shared': '^1', optional: '*' }, undefined, {
      optionalDependencies: { optional: '*' }, devDependencies: { dev: '*' }, peerDependencies: { peer: '*' },
    }],
    ['@demo/shared', '1.0.0', { alpha: '1' }],
    ['@demo/shared', '1.1.0', {}],
    ['zulu', '1.0.0', { '@demo/shared': '~1.0.0' }],
  ])
  const packages = { zulu: 'npm:zulu@1', a: 'npm:@demo/shared@^1', alias: 'npm:alpha@*', b: 'npm:alpha@1' }
  const lock = await lockEnv({ format, packages }, { cas: store(), fetchFn })
  assert.ok(lock.policy)
  assert.ok(lock.policy.env)
  assert.equal(present(lock.packages.a).version, '1.0.0')
  assert.equal(present(lock.packages.b).ref, present(lock.packages.alias).ref)
  assert.deepEqual(Object.keys(lock.packages), ['a', 'alias', 'b', 'zulu'])
  assert.deepEqual(JSON.parse(present(lock.policy.env.CHRONOLOG_JS_MODULES)), {
    '@demo/shared': '/pkg/a/lib/index.mjs', alpha: '/pkg/alias/lib/index.mjs', zulu: '/pkg/zulu/lib/index.mjs',
  })
  assert.equal(reads.size, 7)
  assert.ok([...reads.values()].every(n => n === 1))
  const reordered = Object.fromEntries(Object.entries(packages).reverse())
  assert.deepEqual(JSON.parse(JSON.stringify(lock)), await lockEnv({ format, packages: reordered }, { cas: store(), fetchFn }))
})

test('a remote dependency runs through QuickJS from a transferred lock without another fetch', async t => {
  const { fetchFn } = await registry([
    ['answer', '2.0.0', { '@demo/math': '^1' }, 'import n from "@demo/math"; export default n + 1'],
    ['@demo/math', '1.2.3', { base: '*' }, 'import n from "base"; export default n - 1'],
    ['base', '1.0.0', {}],
  ])
  const sourceCas = store()
  const lock = await lockEnv({
    format, packages: { js: 'starter:js', answer: 'npm:answer@2' },
    seeds: { '/mnt/main.mjs': 'import n from "answer"; console.log(n)' },
  }, { cas: sourceCas, fetchFn })
  const basePkg = present(lock.packages.base)
  assert.ok(basePkg.integrity)
  assert.equal(present(lock.packages['demo-math']).source, 'npm:@demo/math@1.2.3')
  assert.deepEqual(present(lock.packages.answer).dependencies, { '@demo/math': '^1' })
  assert.deepEqual(Object.fromEntries(Object.entries(lock.packages).map(([name, p]) => [name, p.requiredBy])),
    { js: undefined, answer: undefined, 'demo-math': ['answer'], base: ['demo-math'] })
  assert.match(basePkg.integrity, /^sha512-/u)
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'developer',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })
  assert.equal((await applyEnv(app, { lock, sourceCas })).installed.length, 4)
  const { result } = await runOnOs(app, { name: 'dev', cmd: 'js main.mjs' })
  assert.equal(result?.exitCode, 0, result?.stderr)
  assert.equal(result.stdout, '42\n')
})

test('an incompatible range, a mount collision or a failed dependency digest stops locking', async () => {
  const { fetchFn, archives } = await registry([
    ['app', '1.0.0', { lib: '^1' }], ['lib', '1.0.0', {}], ['lib', '1.1.0', {}],
    ['app2', '1.0.0', { lib: '^2' }],
  ])
  const lock = (packages: Record<string, string>) => lockEnv({ format, packages }, { cas: store(), fetchFn })
  const app = 'npm:app@1'
  await assert.rejects(lock({ app, app2: 'npm:app2@1' }), /NPM_VERSION_MISSING:lib/)
  await assert.rejects(lock({ app, lib: 'starter:jq' }), /ENV_DUPLICATE_MOUNT:lib/)
  archives.set('https://registry.npmjs.org/lib/-/1.1.0.tgz', Buffer.from('modified'))
  await assert.rejects(lock({ app }), /NPM_INTEGRITY_MISMATCH/)
})

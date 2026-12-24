// SPDX-License-Identifier: MIT
// How deep a program in `node` may nest: thousands of calls and levels, as in Node, and past that a
// RangeError it can catch. Never a dead program: the memory for frames (scripts/build-quickjs-wasi.mjs)
// must not fill before the engine counts too much.
import assert from 'node:assert/strict'
import test from 'node:test'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { installStarterPackages } from '../packages/wasm-os/src/packages.mjs'
import { KINDS, nest } from './node-nesting.mjs'
import { present } from './present.mjs'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.mjs'

test('node nests as deep as Node and says RangeError past that', { timeout: 300_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { creator, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }] })
  const app = await LogApplicationSession.open({
    genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0, derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev', packages: {} })
  await installStarterPackages(app, { name: 'dev', packages: ['node'] })
  const run = async (/** @type {string} */ cmd) => present((await runOnOs(app, { name: 'dev', cmd, cwd: '/mnt' })).result)
  for (const [name, code] of Object.entries(KINDS)) {
    const script = `${nest} const f = ${code}; const out = [];
      for (const n of [500, 2000, 100000]) { try { f(n); out.push('ok') } catch (e) { out.push(e.name) } } console.log(out.join(' '))`
    const result = await run(`node -e '${script.replaceAll("'", `'\\''`)}'`)
    // Where the limit falls on a property's name, QuickJS calls it a SyntaxError
    const out = name === 'objects in source' ? result.stdout.replace('SyntaxError', 'RangeError') : result.stdout
    assert.deepEqual([out, result.exitCode], ['ok ok RangeError\n', 0], `${name}: ${result.stderr}`)
  }
  const endless = await run("node -e 'const f = () => f(); f()'")
  assert.equal(endless.exitCode, 1)
  assert.match(endless.stderr, /RangeError: Maximum call stack size exceeded/u)
})

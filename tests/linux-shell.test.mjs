// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'

test('run Linux tooling in the actual WASI shell over the VFS', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'tester' })
  const genesis = await createLog(host, {
    creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev'], order: 'arrival' }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })
  const run = async (cmd, stdin, exit = 0) => {
    const op = await runOnOs(app, { name: 'dev', cwd: '/mnt', cmd, stdin: stdin ?? null })
    assert.equal(op.result?.exitCode, exit, [cmd, op.code, op.result?.stderr].join(' '))
    return op.result.stdout
  }
  const payload = 'a'.repeat(16384) + '\n'
  assert.equal(await run('cat | cat | wc -c', payload), '16385\n')
  assert.equal(await run('printf "%s" hello | cat > msg && cat < msg | cat'), 'hello')
  assert.equal(await run('set -o pipefail && false | true', '', 1), '')
  assert.equal(await run('sh -c "echo err >&2" 2> log && cat log'), 'err\n')
})

// SPDX-License-Identifier: MIT
// IPython's `!cmd` on Chronolog OS runs the command through subprocess (IPython's own uses pexpect,
// which needs a pty and fork): the output joins the cell's, and `_exit_code` is its status. Needs the
// image's CPython, whose subprocess spawns children (libchronolog-posix).
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { PREINSTALLED_DIR, SHELL_WASM_PATH, createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { COMMAND_SENDERS, PYTHON_FUEL } from '../packages/wasm-os/src/jobs.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'

const needs = (!existsSync(SHELL_WASM_PATH) && 'run npm run build:wasm-os first') ||
  (!existsSync(`${PREINSTALLED_DIR}/python.json`) && 'build the Python image: node scripts/build-python-image.ts')

test('!cmd in IPython runs through subprocess: its output joins the cell and _exit_code is its status', {
  skip: needs, timeout: 600_000,
}, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }] })
  const app = await LogApplicationSession.open({ genesis, identity: alice, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: 'all' } })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas as unknown as Parameters<typeof seedStandardModules>[0]) // each vendored package declares its own copy of the class
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  // IPython's start takes billions of instructions: the OS's ceiling is the Python budget.
  await createOs(app, { name: 'dev', maxFuel: PYTHON_FUEL })
  const python = async (source: string) => {
    const { result } = await runOnOs(app, { name: 'dev', argv: ['python3', '-c', source] })
    assert.equal(result?.exitCode, 0, result?.stderr)
    return result.stdout
  }
  const out = JSON.parse(present((await python(`import chronolog_ipython as ipy, json
ran = ipy.execute('n = 6\\n!echo value {n * 7}')
status = ipy.execute('_exit_code')
failed = ipy.execute('!exit 3')
after = ipy.execute('_exit_code')
print(json.dumps([ran['status'], ran['stdout'], status['outputs'][0]['data']['text/plain'], failed['status'], after['outputs'][0]['data']['text/plain']]))`)).trim().split('\n').at(-1)))
  assert.deepEqual(out, ['ok', 'value 42\n', '0', 'ok', '3'], 'the expanded command ran, its output is the cell\'s, and _exit_code follows each command')
})

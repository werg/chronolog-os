// SPDX-License-Identifier: MIT
// IPython's `!cmd` on Chronolog OS runs the command through subprocess (IPython's own uses pexpect,
// which needs a pty and fork): the output joins the cell's, and `_exit_code` is its status. NEEDS
// THE DX12 CPYTHON BUILD, whose subprocess spawns children (libchronolog-posix); with an
// interpreter that cannot spawn, the test skips and is no evidence.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { PREINSTALLED_DIR, SHELL_WASM_PATH, createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { PYTHON_FUEL } from '../packages/wasm-os/src/jobs.mjs'
import { quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'

const needs = (!existsSync(SHELL_WASM_PATH) && 'run npm run build:wasm-os first') ||
  (!existsSync(`${PREINSTALLED_DIR}/python.json`) && 'build the Python image: node scripts/build-python-image.mjs')

test('!cmd in IPython runs through subprocess: its output joins the cell and _exit_code is its status (needs the DX12 CPython)', {
  skip: needs, timeout: 600_000,
}, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }] })
  const app = await LogApplicationSession.open({ genesis, identity: alice, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true } })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(/** @type {any} */ (app.cas)) // each vendored package declares its own copy of the class
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true)
  await app.sync()
  // IPython's start takes billions of instructions: the OS's ceiling is the Python budget.
  await createOs(app, { name: 'dev', maxFuel: PYTHON_FUEL })
  const python = async source => {
    const { result } = await runOnOs(app, { name: 'dev', argv: ['python3', '-c', source] })
    assert.equal(result?.exitCode, 0, result?.stderr)
    return result.stdout
  }
  const spawns = await python(`import subprocess
try:
    print(subprocess.run(['sh', '-c', 'exit 0']).returncode)
except OSError as error:
    print('cannot spawn', error)`)
  if (!/^0$/mu.test(spawns)) return t.skip('this CPython cannot spawn processes; needs the DX12 build (libchronolog-posix)')

  const out = JSON.parse(present((await python(`import chronolog_ipython as ipy, json
ran = ipy.execute('n = 6\\n!echo value {n * 7}')
status = ipy.execute('_exit_code')
failed = ipy.execute('!exit 3')
after = ipy.execute('_exit_code')
print(json.dumps([ran['status'], ran['stdout'], status['outputs'][0]['data']['text/plain'], failed['status'], after['outputs'][0]['data']['text/plain']]))`)).trim().split('\n').at(-1)))
  assert.deepEqual(out, ['ok', 'value 42\n', '0', 'ok', '3'], 'the expanded command ran, its output is the cell\'s, and _exit_code follows each command')
})

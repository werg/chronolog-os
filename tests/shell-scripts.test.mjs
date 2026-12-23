// SPDX-License-Identifier: MIT
// The OS shell on the drive: `test -r|-w|-x` follow a file's mode, and `sh` reads its options before
// the script it runs. The option forms themselves are covered in the shell crate's own tests.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { quickSettlement } from './helpers.mjs'

/** @import { TestContext } from 'node:test' */

/** @param {TestContext} t */
async function openOs(t) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }] })
  const store = new MemoryBytesStore()
  const open = async (/** @type {MemoryBytesStore} */ own) => {
    const app = await LogApplicationSession.open({ genesis, host, identity: creator, store: own, syncIntervalMs: 0, derive: { policy: { mode: 'execute' } } })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open(store)
  await createOs(app, { name: 'dev', packages: {} })
  const put = async (/** @type {string} */ path, /** @type {string} */ text, /** @type {number} */ mode) => {
    const args = { path, text, mode }
    const written = await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: args } }] })).materialized()
    assert.equal(written.outcome, 'accepted')
  }
  return { app, put, store, open }
}

/** @param {LogApplicationSession} app @param {string} cmd @param {string} [operationId] */
async function run(app, cmd, operationId) {
  const { exitCode, stdout, stderr } = /** @type {{ exitCode: number, stdout: string, stderr: string }} */
    ((await runOnOs(app, { name: 'dev', cmd, ...(operationId ? { operationId, ephemeral: 'never' } : {}) })).result)
  return { exitCode, stdout, stderr }
}

test('test -r, -w and -x follow the mode on the drive, a command in /pkg is executable, and every replica agrees', async t => {
  const { app, put, store, open } = await openOs(t)
  await put('/program', 'x', 0o755)
  await put('/text', 'x', 0o644)
  await put('/locked', 'x', 0o500)
  const cmd = `for f in /mnt/program /mnt/text /mnt/locked /mnt/missing /mnt /pkg/sh; do
    for o in r w x; do if [ -$o $f ]; then printf $o; else printf .; fi; done; echo " $f"
  done > /mnt/bits; cat /mnt/bits; ls -A /tmp; test -x /mnt/text`
  const expected = {
    exitCode: 1,
    stdout: 'rwx /mnt/program\nrw. /mnt/text\nr.x /mnt/locked\n... /mnt/missing\nrwx /mnt\nr.x /pkg/sh\n',
    stderr: '',
  }
  assert.deepEqual(await run(app, cmd, 'bits'), expected)
  // A replica that runs it itself, and the writer again after reopening with a retry
  const query = { query: 'result', operationId: 'bits' }
  const { result } = /** @type {any} */ (await app.query('os/dev', query))
  const cold = await open(new MemoryBytesStore())
  assert.deepEqual(/** @type {any} */ (await cold.query('os/dev', query)).result, result)
  await app.close()
  assert.deepEqual(await run(await open(store), cmd, 'bits'), expected)
})

test('a started sh takes options before its script, and refuses a missing script and an unknown option', async t => {
  const { app, put } = await openOs(t)
  await put('/s.sh', 'echo "$# $1"\nfalse\necho after\n', 0o755)
  // `/pkg/sh` starts the shell as its own program, as `system()` does; `sh` runs in the same one
  for (const sh of ['/pkg/sh', 'sh']) {
    assert.deepEqual(await run(app, `echo 'echo from stdin' | ${sh} -e /mnt/s.sh a b`), { exitCode: 1, stdout: '2 a\n', stderr: '' })
    assert.deepEqual(await run(app, `${sh} -- /mnt/s.sh a`), { exitCode: 0, stdout: '1 a\nafter\n', stderr: '' })
    assert.deepEqual(await run(app, `${sh} -eu -c 'echo $0 $1; echo $UNSET; echo never' name a`),
      { exitCode: 1, stdout: 'name a\n', stderr: (await run(app, 'set -u; echo $UNSET')).stderr })
    assert.deepEqual(await run(app, `${sh} -e /mnt/none`), { exitCode: 127, stdout: '', stderr: 'sh: /mnt/none: No such file or directory\n' })
    assert.deepEqual(await run(app, `${sh} -Z /mnt/s.sh`), { exitCode: 2, stdout: '', stderr: 'sh: -Z: invalid option\n' })
  }
})

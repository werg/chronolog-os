import assert from 'node:assert/strict'
import test from 'node:test'
import { createLogIdentity } from '@chronolog/peer-session'
import { ChronologOsRuntime } from '../packages/os-runtime/src/index.mjs'
import { buildUartPrintProgram } from '../packages/linux-image/src/elf.mjs'
import { mountChronologDesktop } from '../packages/web-desktop/src/desktop.mjs'
import { createOsTestSession } from './helpers.mjs'

test('two peers converge deterministically over LogService with conflict-fork VFS preservation and anchored Web Desktop PTY', async () => {
  const { host, genesis, app: alice } = await createOsTestSession()
  const bobId = createLogIdentity({ accountId: 'bob' })
  await alice.admitMember({ principalHex: bobId.publicKeyHex, role: 'writer', accountId: 'bob' })
  await alice.sync()

  const { app: bob } = await createOsTestSession({ host, identity: bobId, genesis })
  const aliceOs = new ChronologOsRuntime({ app: alice })
  const bobOs = new ChronologOsRuntime({ app: bob })

  try {
    // 1. Alice writes `/shared/doc.txt` v1
    await alice.submit({
      updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/shared/doc.txt', text: 'v1' } } }],
    })
    await alice.sync()
    await bob.sync()

    // 2. Alice and Bob both edit `/shared/doc.txt` expecting version 1 -> non-destructive conflict-fork preserves BOTH!
    await alice.submit({
      updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/shared/doc.txt', text: 'alice-v2', expectedVersion: 1, concurrency: 'conflict-fork' } } }],
    })
    await alice.sync()
    await bob.submit({
      updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/shared/doc.txt', text: 'bob-v2', expectedVersion: 1, concurrency: 'conflict-fork' } } }],
    })
    await bob.sync()
    await alice.sync()

    const entries = await alice.query('vfs', { query: 'readdir', arguments: { path: '/shared' } })
    assert.equal(entries.length, 2, 'Both Alice edit and Bob conflict-fork must be preserved')
    assert.ok(entries.some(e => e.path === '/shared/doc.txt'))
    assert.ok(entries.some(e => e.path.includes('conflict-')))

    // 3. Alice runs a deterministic RV64GC process and Bob observes identical settled process state root!
    const procRes = await aliceOs.runRiscvProcess({
      procTopic: 'proc/1',
      pid: 'p2p-job',
      program: buildUartPrintProgram('P2P_OK'),
    })
    assert.equal(procRes.uartText, 'P2P_OK')
    await bob.sync()
    const bobProcStatus = await bob.query('proc/1', { query: 'status', arguments: {} })
    const aliceProcStatus = await alice.query('proc/1', { query: 'status', arguments: {} })
    assert.equal(bobProcStatus.stateRoot, aliceProcStatus.stateRoot)
    assert.equal(bobProcStatus.outputRoot, procRes.outputRoot)

    // 4. Web Desktop anchored PTY streams and promotes cleanly
    const desktop = await mountChronologDesktop({ runtime: aliceOs, documentObj: null, navigatorObj: null })
    await desktop.ptyChannel.send('echo hello from web desktop')
    assert.equal(desktop.ptyChannel.buffered().length, 1)
    desktop.unmount()
  } finally {
    aliceOs.close()
    bobOs.close()
    await alice.close()
    await bob.close()
  }
})

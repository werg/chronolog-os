//! The machine host inside the reducer sandbox: chronolog:machine (the canonical reactor) and the
//! real chronolog/vfs, against a booted Linux checkpoint and a drive state from the log.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { QuickJsSandbox } from '@chronolog/materializer'
import { DEFAULT_RUNTIME_MANIFEST } from '@chronolog/protocol'
import { readMachineCheckpoint } from '../packages/riscv-core/ts/index.mjs'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { installMachineHost, machineFromCheckpoint } from '../packages/vm/src/machines.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))
const T = 1_765_000_000_000

test('machine host in the sandbox: one command on the canonical machine against the log drive, twice the same', { skip: !HAS_ALPINE, timeout: 1_800_000 }, async () => {
  const { app } = await createOsTestSession()
  try {
    await app.submit({ updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/input.txt', base64: Buffer.from('from the log\n').toString('base64') } } }] }).then(s => s.finalized())
    const boot = new TendrilMachine({ id: 'sandbox-base', app })
    await boot.start()
    const base = await boot.checkpoint({ label: 'base' })
    await boot.close()
    // The RAM image must be readable synchronously: walk it into the store's cache
    const { preloadRamTree } = await import('../packages/riscv-core/ts/reactor.mjs')
    const ramNodes = await preloadRamTree(app.cas, (await readMachineCheckpoint({ cas: app.cas, checkpointRoot: base.checkpointRoot })).ramRoot)

    const cas = app.cas
    const { emulator, host, hostImports: std } = await installMachineHost(cas)
    const machine = await machineFromCheckpoint(cas, base.checkpointRoot)
    const snapshot = app.session.captureSnapshot()
    const drive = snapshot.domains.get(snapshot.topicToDomain.get('vfs')).states.get('vfs')
    const sandbox = new QuickJsSandbox()
    const invoke = () => sandbox.invoke({
      imports: { ...std, 'chronolog/machine-host': host },
      builtins: DEFAULT_RUNTIME_MANIFEST.builtins,
      machine: { emulators: [emulator], maxRamBytes: 1 << 30 },
      moduleSpecifier: 'chronolog/machine-host',
      exportName: 'default',
      method: 'derive',
      logId: 'a'.repeat(64),
      state: null,
      payload: {
        emulator: `cas:sha256-${emulator}`,
        context: { drive, users: [{ principal: 'dave', user: 'dave', uid: 1001 }] },
        inputs: {
          machine,
          command: { cmd: 'set -e; whoami; cat /mnt/input.txt; echo made > /mnt/made.txt; ls /mnt', account: { principal: 'dave', user: 'dave', uid: 1001 } },
          timeMs: T,
          maxCycles: 20_000_000_000,
          author: 'c'.repeat(64),
          opId: 'd'.repeat(64),
        },
      },
      tx: { logId: 'a'.repeat(64), opId: 'b'.repeat(64), author: 'c'.repeat(64), authorTimestampMs: T, operationId: 'b'.repeat(64) },
      topics: {},
      executionState: null,
      publicOnly: true,
      cas,
      casPartition: 'public',
      readOnly: false,
      maxMemoryBytes: 256 * 1024 * 1024,
      maxFuel: 1_000_000_000,
      reportUsage: true,
    })
    const runs = []
    for (let i = 0; i < 2; i++) {
      const t = Date.now()
      const r = await invoke()
      console.log(`# sandbox run ${i}: ${Date.now() - t} ms`, r.ok ? JSON.stringify(r.usage) : `${r.code} ${r.detail ?? ''}`)
      assert.equal(r.ok, true, r.ok ? '' : `${r.code} ${r.detail ?? ''}`)
      runs.push({ ...r.value.output, reads: r.value.reads })
    }
    void ramNodes
    const [a, b] = runs
    assert.equal(a.result.exitCode, 0, JSON.stringify(a))
    assert.deepEqual(a.result.stdout.split('\n').slice(0, 2), ['dave', 'from the log'])
    assert.deepEqual(a.commands.map(c => [c.command, c.arguments.path]), [['mkdir', '/home'], ['mkdir', '/home/dave'], ['writeFile', '/made.txt']], 'the user\'s home is made on the drive')
    assert.ok(Object.hasOwn(a.reads.entries, '/input.txt'))
    assert.deepEqual(b, a)
  } finally {
    await app.close()
  }
})

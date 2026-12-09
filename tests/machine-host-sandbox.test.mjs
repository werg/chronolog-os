//! The machine host inside the reducer sandbox: chronolog:machine (the canonical reactor) and the
//! real chronolog/vfs, against a booted Linux checkpoint and a drive state from the log.

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { QuickJsSandbox, seedStandardPackages } from '@chronolog/materializer'
import { DEFAULT_RUNTIME_MANIFEST } from '@chronolog/protocol'
import { MerklePageFile, putPackageDag } from '@chronolog/records'
import { getCasBlob, readMachineCheckpoint } from '../packages/riscv-core/ts/index.mjs'
import { REACTOR_WASM_PATH } from '../packages/riscv-core/ts/reactor.mjs'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { fromBridgeState } from '../packages/vm/src/machine-host/server.mjs'
import { DriveView } from '../packages/vm/src/drive.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))
const HOST_DIR = resolve(import.meta.dirname, '../packages/vm/src/machine-host')
const T = 1_765_000_000_000

const missing = h => { throw new Error(`missing ${h}`) }

/** A live-booted checkpoint as a machine state: the device snapshot as a page file, the bridge state converted. */
async function machineState(cas, checkpointRoot) {
  const manifest = await readMachineCheckpoint({ cas, checkpointRoot })
  const snap = await getCasBlob(cas, manifest.deviceSnapRoot)
  const f = new MerklePageFile({ dbRoot: null, cas, partition: 'public', pageSize: 65536, onMissingCas: missing })
  f.writeFrom(0, snap)
  return {
    format: 'chronolog-machine/v1',
    snapshot: `cas:sha256-${f.commit()}`,
    ramRoot: `cas:sha256-${manifest.ramRoot}`,
    ramSize: manifest.ramSize,
    profile: 1,
    device: { ninep: fromBridgeState(manifest.bridgeState, h => Buffer.from(h, 'hex').toString('base64')), nextPort: 40_000 },
  }
}

async function publishHost(cas) {
  const files = Object.fromEntries(readdirSync(HOST_DIR).filter(n => n.endsWith('.mjs') && n !== 'vm-topic.mjs').map(n => [n, readFileSync(resolve(HOST_DIR, n), 'utf8')]))
  return putPackageDag(cas, { name: 'chronolog/machine-host', version: '1.0.0', runtime: 'esm-quickjs', files, exports: { '.': 'entry.mjs' }, builtins: ['chronolog:machine', 'chronolog:crypto'] }, 'public')
}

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
    const emulator = await cas.put(new Uint8Array(readFileSync(REACTOR_WASM_PATH)), [], 'public')
    const std = await seedStandardPackages(cas)
    const host = await publishHost(cas)
    const machine = await machineState(cas, base.checkpointRoot)
    const drive = DriveView.open(app).state
    const sandbox = new QuickJsSandbox()
    const invoke = () => sandbox.invoke({
      imports: { ...std, 'chronolog/machine-host': host.ref },
      builtins: DEFAULT_RUNTIME_MANIFEST.builtins,
      machine: { emulators: [emulator], maxRamBytes: 1 << 30 },
      moduleSpecifier: 'chronolog/machine-host',
      exportName: 'default',
      method: 'derive',
      logId: 'a'.repeat(64),
      state: null,
      payload: {
        emulator: `cas:sha256-${emulator}`,
        context: drive,
        inputs: {
          machine,
          command: { cmd: 'set -e; whoami; cat /mnt/input.txt; echo made > /mnt/made.txt; ls /mnt', account: { principal: 'dave', name: 'dave' } },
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
    assert.deepEqual(a.commands.map(c => [c.command, c.arguments.path]), [['writeFile', '/made.txt']])
    assert.ok(Object.hasOwn(a.reads.entries, '/input.txt'))
    assert.deepEqual(b, a)
  } finally {
    await app.close()
  }
})

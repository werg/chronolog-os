//! Machine checkpoints are self-contained: `ramRoot` commits to the COMPLETE guest RAM image, and the
//! local golden file only accelerates restores. Verifies golden-diff and full restores produce the
//! exact same RAM (incl. pages zeroed after the golden), and that unusable goldens degrade safely.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { utf8 } from '../packages/os-runtime/src/bytes.mjs'
import {
  ingestGoldenFile,
  PersistentNativeRiscvJet,
  restoreMachineCheckpoint,
  saveMachineCheckpoint,
} from '../packages/riscv-core/ts/index.mjs'

const RAM = 8 * 1024 * 1024
const PAGE = 65536
const addr = i => 0x8000_0000n + BigInt(i * PAGE)
const page = fill => new Uint8Array(PAGE).fill(fill)

for (const profile of ['rv64gc-lp64d', 'aarch64']) {
  test(`${profile}: golden-diff and full restore of a complete-RAM checkpoint are bit-identical`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ckpt-'))
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
    const goldenPath = join(dir, 'g.bin')
    const jets = []
    const newJet = () => { const j = new PersistentNativeRiscvJet(); jets.push(j); return j }
    try {
      // Golden image: pages 0, 1, 2, 5 populated.
      const src = newJet()
      await src.init({ profile, ramSize: RAM })
      for (const [i, f] of [[0, 1], [1, 2], [2, 3], [5, 5]]) await src.loadMem(addr(i), page(f))
      await src.saveGoldenFile(goldenPath, null)
      await src.markClean()
      const G = await ingestGoldenFile({ cas, path: goldenPath, ramSize: RAM })

      // Diverge: zero page 1 (must NOT resurrect from the golden), rewrite page 2, add page 7.
      await src.loadMem(addr(1), page(0))
      await src.loadMem(addr(2), page(9))
      await src.loadMem(addr(7), page(7))
      const s = await src.step({ maxCycles: 0, cas, ramRoot: G })
      assert.equal(s.dirtyPages.length, 3, 'only pages touched since the golden are exported')
      const expected = new Map([[0, 1], [1, 0], [2, 9], [5, 5], [7, 7]])
      const saved = await saveMachineCheckpoint({ cas, deviceSnapBytes: s.snapshot, ramRoot: s.ramRoot, ramSize: RAM, baseRamRoot: G })

      const restoreVia = async golden => {
        const jet = newJet()
        const m = await restoreMachineCheckpoint({ cas, checkpointRoot: saved.checkpointRoot, jet, resolveGolden: async () => golden })
        for (let i = 0; i < 8; i++) {
          const got = await jet.readMem(addr(i), PAGE)
          assert.ok(got.every(b => b === (expected.get(i) ?? 0)), `page ${i} after ${m.restore.via} restore`)
        }
        const after = await jet.step({ maxCycles: 0 })
        assert.equal(after.ramDigest, s.ramDigest, `${m.restore.via} restore must reproduce the RAM digest`)
        assert.equal(Buffer.compare(Buffer.from(after.snapshot), Buffer.from(s.snapshot)), 0, 'device state identical')
        return m.restore
      }

      const viaGolden = await restoreVia({ path: goldenPath, ramRoot: G })
      assert.deepEqual(viaGolden, { via: 'golden', pagesLoaded: 3 })
      const viaFull = await restoreVia(null)
      assert.equal(viaFull.via, 'full')
      // A golden whose tree is not in this CAS is unusable: must degrade to the exact full load.
      const foreign = await restoreVia({ path: goldenPath, ramRoot: 'f'.repeat(64) })
      assert.equal(foreign.via, 'full')

      // Incremental checkpoint after a restore exports only newly touched pages and stays complete.
      const j3 = newJet()
      await restoreMachineCheckpoint({ cas, checkpointRoot: saved.checkpointRoot, jet: j3, resolveGolden: async () => ({ path: goldenPath, ramRoot: G }) })
      await j3.loadMem(addr(3), page(4))
      const s3 = await j3.step({ maxCycles: 0, cas, ramRoot: saved.ramRoot })
      assert.equal(s3.dirtyPages.length, 1)
      const j4 = newJet()
      const cp3 = await saveMachineCheckpoint({ cas, deviceSnapBytes: s3.snapshot, ramRoot: s3.ramRoot, ramSize: RAM })
      await restoreMachineCheckpoint({ cas, checkpointRoot: cp3.checkpointRoot, jet: j4 })
      assert.equal((await j4.step({ maxCycles: 0 })).ramDigest, s3.ramDigest)
    } finally {
      for (const j of jets) j.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('legacy delta-over-local-file checkpoints are refused instead of restoring corrupt RAM', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const root = await cas.put(utf8(JSON.stringify({
    format: 'chronolog-machine-checkpoint/v1', deviceSnapRoot: 'a'.repeat(64), ramRoot: 'b'.repeat(64), baseGoldenPath: '/nope.bin',
  })), [], 'public')
  await assert.rejects(restoreMachineCheckpoint({ cas, checkpointRoot: root, jet: null }), /MACHINE_CHECKPOINT_NOT_SELF_CONTAINED/)
})

test('TendrilMachine checkpoints restore on a host without the golden (portable), and with it (accelerated)', { skip: !(await import('node:fs')).existsSync(new URL('../artifacts/linux/Image-arm64', import.meta.url)) }, async () => {
  const { TendrilMachine } = await import('../packages/sandbox/src/machine.mjs')
  const { createOsTestSession } = await import('./helpers.mjs')
  const { app } = await createOsTestSession()
  const emptyGoldenDir = mkdtempSync(join(tmpdir(), 'no-golden-'))
  const vm = new TendrilMachine({ id: 'ckpt-src', app, arch: 'arm64' })
  let remote = null
  let local = null
  try {
    await vm.start()
    await vm.exec({ cmd: 'echo PORTABLE_STATE > /tmp/state.txt' })
    const cp = await vm.checkpoint({ label: 'portable' })
    assert.ok(cp.manifest.ramRoot && cp.manifest.format === 'chronolog-machine-checkpoint/v2')

    remote = new TendrilMachine({ id: 'ckpt-remote', app, arch: 'arm64', goldenCacheDir: emptyGoldenDir })
    const r = await remote.start({ checkpointRoot: cp.checkpointRoot })
    assert.equal(r.restoredVia, 'full')
    assert.equal((await remote.exec({ cmd: 'cat /tmp/state.txt' })).stdout.trim(), 'PORTABLE_STATE')

    local = new TendrilMachine({ id: 'ckpt-local', app, arch: 'arm64' })
    const l = await local.start({ checkpointRoot: cp.checkpointRoot })
    assert.equal(l.restoredVia, 'golden')
    assert.equal((await local.exec({ cmd: 'cat /tmp/state.txt' })).stdout.trim(), 'PORTABLE_STATE')
  } finally {
    await remote?.close()
    await local?.close()
    await vm.close()
    await app.close()
    rmSync(emptyGoldenDir, { recursive: true, force: true })
  }
})

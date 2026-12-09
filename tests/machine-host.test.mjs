//! The machine host (the device side of a folded machine command) run directly on the canonical
//! machine, outside the sandbox: 9P server, exec conversation and pump against a real Linux guest.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { getCasBlob, readMachineCheckpoint } from '../packages/riscv-core/ts/index.mjs'
import { preloadRamTree, ReactorMachine, withPreloaded } from '../packages/riscv-core/ts/reactor.mjs'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { base64Decode, base64Encode } from '../packages/vm/src/machine-host/bytes.mjs'
import { Drive } from '../packages/vm/src/machine-host/drive.mjs'
import { runCommand } from '../packages/vm/src/machine-host/run.mjs'
import { fromBridgeState } from '../packages/vm/src/machine-host/server.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))
const T = 1_765_000_000_000

/** A tiny in-memory stand-in for the `chronolog/vfs` component: the queries and commands the host uses. */
function memoryVfs() {
  const entry = (s, p) => s.entries[p] ?? null
  return {
    query(s, q) {
      if (q.query === 'stat') return q.path === '/' ? (entry(s, '/') ?? { kind: 'dir', ino: 1, path: '/', mode: 0o755, version: 1, updatedAtMs: 0 }) : entry(s, q.path)
      if (q.query === 'readdir') {
        const pre = q.path === '/' ? '/' : q.path + '/'
        return Object.values(s.entries).filter(e => e.path !== q.path && e.path.startsWith(pre) && !e.path.slice(pre.length).includes('/')).sort((a, b) => (a.path < b.path ? -1 : 1))
      }
      if (q.query === 'readRange') {
        const e = entry(s, q.path)
        const b = base64Decode(e.base64)
        return { base64: base64Encode(b.subarray(q.offset, q.offset + q.length)) }
      }
      throw new Error(`query ${q.query}`)
    },
    reduce(s, tx) {
      const a = tx.payload
      const entries = { ...s.entries }
      let nextIno = s.nextIno
      const put = (path, e) => { const old = entries[path]; entries[path] = { ino: old?.ino ?? nextIno++, version: (old?.version ?? 0) + 1, path, updatedAtMs: tx.authorTimestampMs, ...e } }
      if (a.action === 'writeFile') put(a.path, { kind: 'file', mode: a.mode ?? 0o644, base64: a.base64, size: base64Decode(a.base64).byteLength })
      else if (a.action === 'mkdir') put(a.path, { kind: 'dir', mode: a.mode ?? 0o755 })
      else if (a.action === 'symlink') put(a.path, { kind: 'symlink', mode: 0o777, target: a.target })
      else if (a.action === 'delete') { for (const p of Object.keys(entries)) if (p === a.path || p.startsWith(a.path + '/')) delete entries[p] }
      else if (a.action === 'chmod') entries[a.path] = { ...entries[a.path], mode: a.mode }
      else return { ok: false, code: `unsupported:${a.action}` }
      return { ok: true, state: { entries, nextIno } }
    },
  }
}

const sha256 = b => createHash('sha256').update(b).digest('hex')

async function openMachine(app, checkpointRoot) {
  const manifest = await readMachineCheckpoint({ cas: app.cas, checkpointRoot })
  const snapshot = await getCasBlob(app.cas, manifest.deviceSnapRoot)
  const nodes = await preloadRamTree(app.cas, manifest.ramRoot)
  const m = new ReactorMachine({ cas: withPreloaded(app.cas, nodes), ramRoot: manifest.ramRoot, snapshot, ramSize: manifest.ramSize })
  const adapter = {
    step(maxCycles, advance) {
      const r = m.step({ maxCycles, advanceMtime: BigInt(advance) })
      return { kind: r.stop.kind, cycles: Number(r.mcycle), mtime: Number(r.mtime), ...(r.stop.kind === 'wfi' ? { wakeAtMtime: r.stop.wakeAtMtime === null ? null : Number(r.stop.wakeAtMtime) } : {}) }
    },
    read9p: () => m.read9pRequest(),
    complete9p: b => m.complete9p(b),
    vsockPush: b => m.vsockPushRx(b),
    vsockDrain: () => m.vsockDrainTx(),
    snapshot: () => m.snapshot(),
    commit: () => m.commit(),
  }
  const device = { ninep: fromBridgeState(manifest.bridgeState, h => Buffer.from(h, 'hex').toString('base64')), nextPort: 40_000 }
  return { machine: adapter, device }
}

test('machine host: a command against a drive value, run twice from one checkpoint, is the same run', { skip: !HAS_ALPINE, timeout: 900_000 }, async () => {
  const { app } = await createOsTestSession()
  try {
    const boot = new TendrilMachine({ id: 'host-base', app })
    await boot.start()
    const base = await boot.checkpoint({ label: 'base' })
    await boot.close()

    const drive0 = { entries: { '/input.txt': { kind: 'file', ino: 5, version: 1, path: '/input.txt', mode: 0o644, updatedAtMs: 1, base64: Buffer.from('from the drive\n').toString('base64'), size: 15 } }, nextIno: 10 }
    const command = { cmd: 'set -e; whoami; cat /mnt/input.txt; mkdir -p /mnt/out; echo made > /mnt/out/made.txt; ls /mnt; cat /mnt/chronolog/utc', account: { principal: 'carol', name: 'carol' } }
    const runs = []
    for (let i = 0; i < 2; i++) {
      const { machine, device } = await openMachine(app, base.checkpointRoot)
      const drive = new Drive({ vfs: memoryVfs(), state: drive0, digest: s => sha256(s), author: 'a'.repeat(64), timeMs: T, opId: 'b'.repeat(64) })
      const t = Date.now()
      const out = runCommand({ machine, drive, device, command, timeMs: T, maxCycles: 20_000_000_000 })
      console.log(`# run ${i}: ${Date.now() - t} ms, ${out.cycles} cycles`)
      runs.push({ out, commands: drive.commands, reads: drive.readSet(), snap: sha256(machine.snapshot()), ram: machine.commit() })
    }
    const [a, b] = runs
    assert.equal(a.out.result?.exitCode, 0, JSON.stringify(a.out))
    const lines = a.out.result.stdout.split('\n')
    assert.equal(lines[0], 'carol')
    assert.equal(lines[1], 'from the drive')
    assert.ok(lines.includes('input.txt') && lines.includes('out'))
    assert.ok(a.out.result.stdout.includes('2025-12-06T05:46:40.000Z'), 'the drive clock is the command time')
    assert.deepEqual(a.commands.map(c => [c.command, c.arguments.path]), [['mkdir', '/out'], ['writeFile', '/out/made.txt']])
    assert.ok(Object.hasOwn(a.reads.entries, '/input.txt'), 'the file it read is in the read set')
    assert.deepEqual(b.out, a.out)
    assert.deepEqual(b.commands, a.commands)
    assert.deepEqual(b.reads, a.reads)
    assert.equal(b.snap, a.snap)
    assert.equal(b.ram, a.ram)
  } finally {
    await app.close()
  }
})

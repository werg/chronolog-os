//! Chaos test for moving VM checkpoints between peers (handoff, fork onto another machine, wake on
//! a different host). A checkpoint's CAS closure is replicated the way peers do it
//! (`collectSubgraph` -> `putManyVerified`) over a hostile link that drops, duplicates, reorders,
//! bit-flips and cross-wires nodes. Properties:
//!
//! 1. Integrity: no tampered node is ever stored; a restore attempted on a partial closure fails
//!    loudly, never restores a different machine.
//! 2. Completeness: once the closure arrived, the restore is bit-identical (RAM digest + device
//!    state) to the source and both machines continue identically.
//! 3. Incrementality: a later checkpoint ships only nodes the receiver does not hold yet.
//! 4. Bit-rot: a RAM page corrupted at rest in the receiver's byte store fails the restore.

import assert from 'node:assert/strict'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore, decodeCasBody, encodeCasBody } from '@chronolog/records'
import {
  PersistentNativeRiscvJet,
  restoreMachineCheckpoint,
  saveMachineCheckpoint,
} from '../packages/riscv-core/ts/index.mjs'
import { mulberry32 } from './chaos/harness.mjs'

const RAM = 8 * 1024 * 1024
const PAGE = 65536
const addr = i => 0x8000_0000n + BigInt(i * PAGE)
const SEEDS = (process.env.CHAOS_SEEDS ?? '3,11').split(',').map(Number)

function randomPage(rng) {
  const p = new Uint8Array(PAGE)
  // sparse-ish, structured pages compress/dedupe like real RAM; some are all one byte
  if (rng.chance(0.2)) return p.fill(rng.int(256))
  for (let i = 0; i < PAGE; i += 64) if (rng.chance(0.3)) p[i + rng.int(64)] = 1 + rng.int(255)
  return p
}

/** Ship `items` over a hostile link into `dest` until it holds every one; returns link stats. */
async function hostileTransfer(items, dest, rng, { onRound } = {}) {
  const stats = { rounds: 0, sent: 0, dropped: 0, duplicated: 0, tampered: 0, crossWired: 0, refused: 0 }
  const missing = new Map(items.map(i => [i.hash, i]))
  while (missing.size > 0) {
    if (++stats.rounds > 200) throw new Error(`TRANSFER_STALLED: ${missing.size} nodes never arrived`)
    const wire = []
    for (const item of rng.shuffle([...missing.values()])) {
      if (rng.chance(0.25)) { stats.dropped++; continue }
      let bytes = item.bytes
      if (rng.chance(0.12)) {
        bytes = Uint8Array.from(bytes)
        bytes[rng.int(bytes.length)] ^= 1 << rng.int(8)
        stats.tampered++
      } else if (rng.chance(0.06) && items.length > 1) {
        bytes = rng.pick(items.filter(o => o.hash !== item.hash)).bytes // right hash, someone else's bytes
        stats.crossWired++
      }
      wire.push({ ...item, bytes })
      if (rng.chance(0.15)) { wire.push({ ...item, bytes }); stats.duplicated++ }
    }
    stats.sent += wire.length
    // the receiver ingests in random batches; a batch with a bad node is refused node by node
    for (let i = 0; i < wire.length; ) {
      const batch = wire.slice(i, i + 1 + rng.int(8))
      i += batch.length
      try {
        await dest.putManyVerified(batch)
      } catch {
        for (const one of batch) {
          try {
            await dest.putVerified(one.hash, one.bytes, [], one.partition, { cache: false })
          } catch {
            stats.refused++
          }
        }
      }
    }
    for (const hash of [...missing.keys()]) if (await dest.get(hash, 'any')) missing.delete(hash)
    await onRound?.(missing.size)
  }
  return stats
}

for (const profile of ['rv64gc-lp64d', 'aarch64']) {
  for (const seed of SEEDS) {
    test(`${profile}: checkpoint closure over a lossy/tampering link restores bit-exactly or not at all (seed ${seed})`, async () => {
      const rng = mulberry32(seed)
      const src = new ContentAddressedStore({ store: new MemoryBytesStore() })
      const dstBytes = new MemoryBytesStore()
      const dst = new ContentAddressedStore({ store: dstBytes })
      const jets = []
      const newJet = async () => {
        const j = new PersistentNativeRiscvJet()
        jets.push(j)
        return j
      }
      try {
        // A machine with a random RAM image: populated pages, then some zeroed again
        const a = await newJet()
        await a.init({ profile, ramSize: RAM })
        const pages = 24 + rng.int(40)
        for (let k = 0; k < pages; k++) await a.loadMem(addr(rng.int(RAM / PAGE)), randomPage(rng))
        for (let k = 0; k < 4; k++) await a.loadMem(addr(rng.int(RAM / PAGE)), new Uint8Array(PAGE))
        const s1 = await a.step({ maxCycles: 0, cas: src })
        const cp1 = await saveMachineCheckpoint({ cas: src, deviceSnapBytes: s1.snapshot, ramRoot: s1.ramRoot, ramSize: RAM })

        const closure1 = await src.collectSubgraph([cp1.checkpointRoot], { allowedPartition: 'any' })
        assert.ok(closure1.length > 3, 'checkpoint closure includes manifest, device state and RAM tree')

        let partialRestores = 0
        const stats1 = await hostileTransfer(closure1, dst, rng, {
          async onRound(left) {
            if (left === 0 || !rng.chance(0.5)) return
            // 1. a restore from a partial closure must fail, never come up as a different machine
            partialRestores++
            const j = await newJet()
            await assert.rejects(
              restoreMachineCheckpoint({ cas: dst, checkpointRoot: cp1.checkpointRoot, jet: j }),
              /MISSING|NOT_FOUND|CAS|MANIFEST|NODE/i,
              `restore with ${left} nodes missing must fail`,
            )
          },
        })
        assert.ok(stats1.tampered + stats1.crossWired > 0, 'the link never corrupted anything')
        assert.ok(stats1.refused >= 0)

        // 2. complete closure: bit-identical restore, identical continuation
        const b = await newJet()
        const m = await restoreMachineCheckpoint({ cas: dst, checkpointRoot: cp1.checkpointRoot, jet: b })
        assert.equal(m.restore.via, 'full')
        const sb = await b.step({ maxCycles: 0 })
        assert.equal(sb.ramDigest, s1.ramDigest, 'RAM digest after transfer')
        assert.equal(Buffer.compare(Buffer.from(sb.snapshot), Buffer.from(s1.snapshot)), 0, 'device state after transfer')

        // 3. incremental: touch a few pages, checkpoint again: only the new part travels
        for (let k = 0; k < 3; k++) await a.loadMem(addr(rng.int(RAM / PAGE)), randomPage(rng))
        const s2 = await a.step({ maxCycles: 0, cas: src, ramRoot: s1.ramRoot })
        const cp2 = await saveMachineCheckpoint({ cas: src, deviceSnapBytes: s2.snapshot, ramRoot: s2.ramRoot, ramSize: RAM, baseRamRoot: s1.ramRoot })
        const have = await dst.reachable([cp1.checkpointRoot])
        const delta = await src.reachableExcept([cp2.checkpointRoot], have)
        const closure2 = (await src.collectSubgraph([cp2.checkpointRoot], { allowedPartition: 'any' })).filter(n => delta.has(n.hash))
        assert.ok(closure2.length < closure1.length / 2, `delta ${closure2.length} nodes vs full ${closure1.length}`)
        await hostileTransfer(closure2, dst, rng)
        const c = await newJet()
        await restoreMachineCheckpoint({ cas: dst, checkpointRoot: cp2.checkpointRoot, jet: c })
        assert.equal((await c.step({ maxCycles: 0 })).ramDigest, s2.ramDigest, 'incremental checkpoint after delta transfer')

        // 4. bit-rot at rest: one stored RAM page flips a bit in the receiver's byte store; a
        //    restore through a cold CAS over that store must fail, not start a different machine
        const leaves = []
        for (const n of closure1) {
          const node = await dst.get(n.hash, 'any')
          if (node.bytes.byteLength === PAGE && node.bytes.some(x => x !== 0)) leaves.push(n.hash)
        }
        const victim = rng.pick(leaves)
        const [key] = (await dstBytes.keys()).filter(k => k.endsWith(victim))
        // Physical CAS bodies may be compressed. Indexing PAGE bytes backwards
        // into that shorter representation can silently write a negative array
        // property and leave every stored byte intact. Corrupt the decoded page
        // payload, then store a valid compressed envelope under its old hash.
        const plain = decodeCasBody(await dstBytes.get(key), PAGE + 1024)
        assert.ok(plain.length >= PAGE)
        const rotten = Uint8Array.from(plain)
        const offset = rotten.length - 1 - rng.int(PAGE)
        rotten[offset] ^= 1 << rng.int(8)
        assert.notEqual(rotten[offset], plain[offset], 'the corruption must change a stored page byte')
        await dstBytes.put(key, encodeCasBody(rotten))
        const cold = new ContentAddressedStore({ store: dstBytes })
        const d = await newJet()
        await assert.rejects(
          restoreMachineCheckpoint({ cas: cold, checkpointRoot: cp1.checkpointRoot, jet: d }),
          /CAS_CORRUPT/,
          'a rotted RAM page must fail the restore',
        )
        console.log(`# transfer ${profile} seed ${seed}: ${closure1.length} nodes, delta ${closure2.length}, partial restores refused ${partialRestores}, link ${JSON.stringify(stats1)}`)
      } finally {
        for (const j of jets) j.close?.()
      }
    })
  }
}

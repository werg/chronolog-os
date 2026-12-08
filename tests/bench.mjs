import { performance } from 'node:perf_hooks'
import { JetRegistry } from '@chronolog/kernel'
import { ContentAddressedStore, diffMerklePageRoots, MemoryBytesStore, MerklePageFile } from '@chronolog/records'
import { createNativeRiscvJet, loadCanonicalRiscvWasm, stepRiscvMachine } from '../packages/riscv-core/ts/index.mjs'
import { buildBenchmarkLoopProgram } from '../packages/linux-image/src/elf.mjs'

const wasm = loadCanonicalRiscvWasm()
const registry = new JetRegistry()
registry.register(createNativeRiscvJet(wasm.hash))

const iterations = 100_000
const prog = buildBenchmarkLoopProgram(iterations)

// 1. Canonical WASM (cooperative unmetered)
const t0 = performance.now()
const wasmRes = await stepRiscvMachine(
  { profile: 'rv64gc-lp64d', maxCycles: 1_000_000, program: prog },
  { wasm, auditMode: true, metering: 'none', sovereign: false },
)
const tWasmMs = performance.now() - t0
const wasmMips = (Number(wasmRes.mcycle) / 1e6) / (tWasmMs / 1000)

// 2. Native Rust Jet via JetRegistry
const t1 = performance.now()
const jetRes = await stepRiscvMachine(
  { profile: 'rv64gc-lp64d', maxCycles: 1_000_000, program: prog },
  { wasm, jetRegistry: registry, auditMode: false },
)
const tJetMs = performance.now() - t1
const jetMips = (Number(jetRes.mcycle) / 1e6) / (tJetMs / 1000)

// 3. 64 KiB MerklePageFile sparse write & diff throughput
const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
const pf = new MerklePageFile({ dbRoot: null, cas, partition: 'public', pageSize: 65536, onMissingCas: h => { throw new Error(h) } })
const buf = new Uint8Array(65536).fill(0x5a)
const t2 = performance.now()
for (let i = 0; i < 64; i++) pf.writeRange(i * 65536, buf) // 4 MiB RAM
const rootA = pf.commit()
pf.writeRange(10 * 65536 + 128, new Uint8Array(256).fill(0xff)) // dirty 1 page
const rootB = pf.commit()
const diff = diffMerklePageRoots(cas, rootA, rootB, 'public')
const tPageMs = performance.now() - t2

console.log(JSON.stringify({
  benchmark: 'linux-on-chronolog',
  wasmBinaryBytes: wasm.bytes.byteLength,
  deviceSnapshotBytes: wasmRes.snapshot.byteLength,
  cyclesExecuted: Number(wasmRes.mcycle),
  ramDigestMatch: wasmRes.ramDigest === jetRes.ramDigest,
  canonicalWasm: { elapsedMs: Number(tWasmMs.toFixed(2)), mips: Number(wasmMips.toFixed(2)) },
  nativeJet: { elapsedMs: Number(tJetMs.toFixed(2)), mips: Number(jetMips.toFixed(2)) },
  merklePages64KiB: { totalMiB: 4, dirtyPagesAfterSingleEdit: diff.totalChangedPages, elapsedMs: Number(tPageMs.toFixed(2)) },
}, null, 2))

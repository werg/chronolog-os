// SPDX-License-Identifier: MIT
// The proofs in tests/fixtures/zk by Chronolog's SP1 reference guest: what a prover is given for each run, and the
// bundle of what it answered. `npm run chronolog:check` says when they have to be made again.
//
//   node scripts/zk-fixtures.ts inputs <dir>     writes <dir>/base64.json and <dir>/cxx.json
//   wasi-sp1-prover prove wasi-sp1-ref <dir>/<name>.json <dir>/<name> --reference
//   node scripts/zk-fixtures.ts bundle <dir>     checks each proof that is there and writes tests/fixtures/zk/<name>.reference.bundle.json
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { putWasiProcessProof, runWasiProcessForProof, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE, wasiProcessProofBundle } from '@chronolog/materializer'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { verifyProcessProof } from '../packages/wasm-os/src/zk.ts'

const FIXTURES = fileURLToPath(new URL('../tests/fixtures/zk/', import.meta.url))
export const PROVED_RUNS = { base64: 'proved in the full image', cxx: '' }

/** A run of the program at `file` as a prover gets it, in a store of its own. */
export async function provedRun({ name, file = join(FIXTURES, `${name}.wasm`), args = [], stdin, maxFuel = 100_000_000 }: { name: string, file?: string, args?: string[], stdin: string, maxFuel?: number }) {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() }) as unknown as Parameters<typeof runWasiProcessForProof>[0]['cas'] & Parameters<typeof putBlobDag>[0]
  const program = casRef((await putBlobDag(cas, new Uint8Array(readFileSync(file)), 'public')).hash)
  const run = await runWasiProcessForProof({
    cas, partition: 'public', context: {},
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel, maxMemoryBytes: 16 * 1024 * 1024 },
    inputs: { args: [name, ...args], stdin, cwd: '/mnt', timeMs: 0, intentId: '0'.repeat(64) },
  })
  return { cas, program, run }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, dir] = process.argv.slice(2)
  if ((action !== 'inputs' && action !== 'bundle') || dir === undefined) throw new Error('zk-fixtures.ts inputs|bundle <dir>')
  mkdirSync(dir, { recursive: true })
  for (const [name, stdin] of Object.entries(PROVED_RUNS)) {
    const { cas, run } = await provedRun({ name, stdin }), id = Buffer.from(run.journal).toString('hex')
    if (action === 'inputs') writeFileSync(join(dir, `${name}.json`), JSON.stringify(run.input))
    else if (existsSync(join(dir, name))) {
      const out = (file: string) => readFileSync(join(dir, name, file))
      if (!out('journal.bin').equals(run.journal)) throw new Error(`${name}: the proof is of another run than ${id}`)
      const { image } = JSON.parse(out('proof.json').toString('utf8'))
      const certificate = await putWasiProcessProof(cas, { profile: 'sp1-rv64-wasi/v1', engine: 'reference', image, receipt: new Uint8Array(out('receipt.bin')), run })
      const bundle = await wasiProcessProofBundle(cas, certificate)
      await verifyProcessProof(bundle)
      writeFileSync(join(FIXTURES, `${name}.reference.bundle.json`), JSON.stringify(bundle) + '\n')
    }
    console.log(name, id, JSON.stringify(run.output).slice(0, 120))
  }
}

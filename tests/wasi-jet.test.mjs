// SPDX-License-Identifier: MIT
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerJets } from '../packages/wasi-jet/index.mjs'
import * as k from '@chronolog/peer-session/kernel'
import { SHELL_WASM_PATH } from '../packages/wasm-os/src/os.mjs'

const native = new URL('../packages/wasi-jet/wasmtime-' + process.platform + '-' + process.arch + '.node', import.meta.url)
test('Cranelift executes a real shell, reuses compiled code and agrees on output, reads and fuel', {
  skip: !existsSync(native) && 'Run npm run build --prefix packages/wasi-jet first',
}, async () => {
  const cas = new k.ContentAddressedStore({ store: new k.MemoryBytesStore() })
  const { hash } = await k.putBlobDag(cas, readFileSync(SHELL_WASM_PATH), 'public')
  const jetRegistry = new k.JetRegistry({ auditSampleRate: 1 })
  const [jet] = registerJets(jetRegistry, { programHashes: [hash] })
  const descriptor = {
    format: k.WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: k.casRef(hash),
    maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 50_000_000,
  }
  for (const s of ['abc', 'xyz']) {
    const options = { cas, descriptor, inputs: { args: ['sh', '-c', 'echo ' + s] }, context: {}, partition: 'public' }
    const oracle = await k.executeWasiProcV3(options)
    assert.equal(oracle.output.stdout, s + '\n')
    assert.deepEqual(await k.executeWasiProcV3({ ...options, jetRegistry }), oracle)
  }
  assert.equal(jetRegistry.diagnostics().audits, 2)
  assert.deepEqual(jetRegistry.diagnostics().divergences, [])
  assert.deepEqual(jet.stats(), { instances: 2, cacheHits: 1 })
})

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

test('canonical audit catches a one-bit fuel divergence and quarantines the engine', async () => {
  const cas = new k.ContentAddressedStore({ store: new k.MemoryBytesStore() })
  const { hash } = await k.putBlobDag(cas, readFileSync(SHELL_WASM_PATH), 'public')
  const jetRegistry = new k.JetRegistry({ auditSampleRate: 1 })
  let calls = 0
  const jetId = 'test-drift'
  jetRegistry.register({
    jetId, programHash: hash, version: '1', profileId: 'wasi-proc-v3',
    async invoke({ runWithEngine }) {
      calls++
      const value = structuredClone(await runWithEngine())
      value.output.usage.wasmOps ^= 1
      return { value }
    },
  })
  const descriptor = {
    format: k.WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: k.casRef(hash),
    maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 50_000_000,
  }
  const options = { cas, descriptor, inputs: { args: ['sh', '-c', 'echo audit'] }, context: {}, partition: 'public' }
  const reference = await k.executeWasiProcV3(options)
  for (let i = 0; i < 2; i++) assert.deepEqual(await k.executeWasiProcV3({ ...options, jetRegistry }), reference)
  assert.equal(calls, 1)
  assert.equal(jetRegistry.diagnostics().quarantined[0].jetId, jetId)
  assert.equal(jetRegistry.diagnostics().divergences.length, 1)
})

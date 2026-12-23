// SPDX-License-Identifier: MIT
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerJets } from '../packages/wasi-jet/index.mjs'
import * as k from '@chronolog/peer-session/kernel'
import { SHELL_WASM_PATH } from '../packages/wasm-os/src/os.mjs'
import { tempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

/** @typedef {Parameters<typeof k.executeWasiProcV3>[0]} RunOptions */
/** @typedef {import('./helpers.mjs').WasiRunOutput} WasiRunOutput */

const native = new URL('../packages/wasi-jet/wasmtime-' + process.platform + '-' + process.arch + '.node', import.meta.url)
test('Cranelift executes a real shell, reuses compiled code and agrees on output, reads and fuel', {
  skip: !existsSync(native) && 'Run npm run build --prefix packages/wasi-jet first',
}, async () => {
  const cas = new k.ContentAddressedStore({ store: new k.MemoryBytesStore() })
  const { hash } = await k.putBlobDag(cas, readFileSync(SHELL_WASM_PATH), 'public')
  const jetRegistry = new k.JetRegistry({ auditSampleRate: 1 })
  const [jet] = registerJets(jetRegistry, { programHashes: [hash] })
  /** @type {RunOptions['descriptor']} */
  const descriptor = {
    format: k.WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: k.casRef(hash),
    maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 50_000_000,
  }
  for (const s of ['abc', 'xyz']) {
    /** @type {RunOptions} */
    const options = { cas, descriptor, inputs: { args: ['sh', '-c', 'echo ' + s] }, context: {}, partition: 'public' }
    const oracle = /** @type {{ output: WasiRunOutput }} */ (await k.executeWasiProcV3(options))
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
  jetRegistry.register(/** @type {any} */ ({ // a wasi-proc-v3 jet answers `value` alone: the host meters the run itself
    jetId, programHash: hash, version: '1', profileId: 'wasi-proc-v3',
    async invoke(/** @type {{ runWithEngine?: any }} */ { runWithEngine }) {
      calls++
      const value = structuredClone(await runWithEngine())
      value.output.usage.wasmOps ^= 1
      return { value }
    },
  }))
  /** @type {RunOptions['descriptor']} */
  const descriptor = {
    format: k.WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: k.casRef(hash),
    maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 50_000_000,
  }
  /** @type {RunOptions} */
  const options = { cas, descriptor, inputs: { args: ['sh', '-c', 'echo audit'] }, context: {}, partition: 'public' }
  const reference = await k.executeWasiProcV3(options)
  for (let i = 0; i < 2; i++) assert.deepEqual(await k.executeWasiProcV3({ ...options, jetRegistry }), reference)
  assert.equal(calls, 1)
  assert.equal(jetRegistry.diagnostics().quarantined[0].jetId, jetId)
  assert.equal(jetRegistry.diagnostics().divergences.length, 1)
})

test('a second Node process reuses a private Wasmtime artifact and rechecks canonical fuel', {
  skip: !existsSync(native) && 'build the local jet first', timeout: 120000,
}, async t => {
  const { execFileSync } = await import('node:child_process')
  const { join } = await import('node:path')
  const dir = tempDir(t, 'chronolog-wasmtime-')
  const code = `
    import { createRequire } from 'node:module'
    import { readFileSync } from 'node:fs'
    import { registerJets } from './packages/wasi-jet/index.mjs'
    import { SHELL_WASM_PATH } from './packages/wasm-os/src/os.mjs'
    import * as k from '@chronolog/peer-session/kernel'
    const cas = new k.ContentAddressedStore({ store: new k.MemoryBytesStore() })
    const { hash } = await k.putBlobDag(cas, readFileSync(SHELL_WASM_PATH), 'public')
    const jetRegistry = new k.JetRegistry({ auditSampleRate: 1 })
    registerJets(jetRegistry, { programHashes: [hash] })
    const descriptor = {
      format: k.WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: k.casRef(hash),
      maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 50_000_000,
    }
    const result = await k.executeWasiProcV3({
      cas, descriptor, jetRegistry, inputs: { args: ['sh', '-c', 'echo cache'] }, context: {}, partition: 'public',
    })
    const native = createRequire(import.meta.url)('./packages/wasi-jet/wasmtime-' + process.platform + '-' + process.arch + '.node')
    console.log(JSON.stringify([result.output.stdout, jetRegistry.diagnostics().audits,
      jetRegistry.diagnostics().divergences.length, native.persistentCacheHits()]))
  `
  const run = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: new URL('../', import.meta.url), env: { ...process.env, CHRONOLOG_WASI_CACHE_DIR: dir }, timeout: 50000, encoding: 'utf8',
  }))
  assert.deepEqual(run(), ['cache\n', 1, 0, 0])
  assert.deepEqual(run(), ['cache\n', 1, 0, 1])
})

test('a session runs the shell on the native jet when CHRONOLOG_WASI_JET asks for it, and else on the canonical engine', {
  skip: !existsSync(native) && 'build the local jet first', timeout: 600_000,
}, async t => {
  const { execFileSync } = await import('node:child_process')
  const { statSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir(t, 'chronolog-jet-session-')
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, XDG_CACHE_HOME: dir }
  for (const key of ['CHRONOLOG_JETS', 'CHRONOLOG_WASI_JET', 'CHRONOLOG_WASI_JET_CACHE', 'CHRONOLOG_WASI_CACHE_DIR', 'CHRONOLOG_WASI_PROGRAMS', 'CHRONOLOG_JET_MODULES']) delete env[key]
  const code = `
    import { readFileSync } from 'node:fs'
    import { createOs, runOnOs, SHELL_WASM_PATH } from './packages/wasm-os/src/os.mjs'
    import { bindOsTopic, SHELL_LIMITS } from './packages/wasm-os/src/os-browser.mjs'
    import { putWasiToolPackage } from './packages/wasm-os/src/wasi-package.mjs'
    import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
    import * as k from '@chronolog/peer-session/kernel'
    const cas = new k.ContentAddressedStore({ store: new k.MemoryBytesStore() })
    const wasm = await k.putBlobDag(cas, readFileSync(SHELL_WASM_PATH), 'public')
    // An OS's descriptor names the shell's package (the shell with its limits) as its program
    const { hash } = await putWasiToolPackage(cas, { name: 'sh', wasmRef: 'cas:sha256-' + wasm.hash, limits: SHELL_LIMITS })
    const shellJet = () => k.getDefaultJetRegistry()?.list().find(jet => jet.programHash === hash) ?? null
    const host = new LogService({ identity: createLogIdentity(), store: new k.MemoryBytesStore() })
    const identity = createLogIdentity({ accountId: 'alice' })
    const genesis = await createLog(host, { creator: identity, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev', 'os/off'] }] })
    const out = {}
    for (const [name, jetRegistry] of [['dev', undefined], ['off', null]]) {
      const app = await LogApplicationSession.open({ genesis, identity, host, store: new k.MemoryBytesStore(), syncIntervalMs: 0,
        derive: { policy: { mode: 'execute' } }, ...(jetRegistry === null ? { jetRegistry } : {}) })
      await app.sync()
      if (name === 'dev') await bindOsTopic(app, 'vfs', { accountsTopic: 'os/dev' })
      await createOs(app, { name })
      const before = shellJet()?.stats().instances ?? 0
      const r = await runOnOs(app, { name, cmd: 'echo jet' })
      out[name] = { stdout: r.result?.stdout, engineCalls: (shellJet()?.stats().instances ?? 0) - before }
      await app.close()
    }
    console.log(JSON.stringify(out))
  `
  const sessions = (/** @type {NodeJS.ProcessEnv} */ asked) => JSON.parse(present(execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: new URL('../', import.meta.url), env: { ...env, ...asked }, timeout: 270_000, encoding: 'utf8',
  }).trim().split('\n').at(-1)))
  const plain = sessions({})
  assert.deepEqual([plain.dev.stdout, plain.dev.engineCalls], ['jet\n', 0])
  const out = sessions({ CHRONOLOG_WASI_JET: '1' })
  assert.equal(out.dev.stdout, 'jet\n')
  assert.ok(out.dev.engineCalls >= 1, 'the session runs the shell on the jet: ' + JSON.stringify(out))
  assert.equal(out.off.stdout, 'jet\n')
  assert.equal(out.off.engineCalls, 0, 'jetRegistry: null runs the canonical engine')
  assert.equal(statSync(join(dir, 'chronolog-os', 'wasi-jet')).mode & 0o777, 0o700, 'compiled code is cached in a private directory')
})

test('Cranelift executes wasm-eh-v1 try_table/throw with exact fuel and depth parity against canonical', {
  skip: !existsSync(native) && 'Run npm run build --prefix packages/wasi-jet first',
}, async () => {
  const { wasmEhGuest } = await import('./wasm-eh-fixture.mjs')
  const cas = new k.ContentAddressedStore({ store: new k.MemoryBytesStore() })
  const { hash } = await k.putBlobDag(cas, wasmEhGuest(), 'public')
  const jetRegistry = new k.JetRegistry({ auditSampleRate: 1 })
  const [jet] = registerJets(jetRegistry, { programHashes: [hash] })
  /** @type {RunOptions['descriptor']} */
  const descriptor = {
    format: k.WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: k.casRef(hash),
    exceptions: 'wasm-eh-v1', maxMemoryBytes: 64 * 1024 * 1024, maxFuel: 50_000_000,
  }
  /** @type {RunOptions} */
  const options = { cas, descriptor, inputs: { args: ['eh'] }, context: {}, partition: 'public' }
  const oracle = /** @type {{ output: WasiRunOutput }} */ (await k.executeWasiProcV3(options))
  assert.equal(oracle.output.stdout, 'EH\n')
  assert.ok(oracle.output.usage.wasmOps > 0)
  assert.deepEqual(await k.executeWasiProcV3({ ...options, jetRegistry }), oracle)
  assert.equal(jetRegistry.diagnostics().audits, 1, 'native execution must not fall back')
  assert.deepEqual(jetRegistry.diagnostics().divergences, [])
  assert.equal(jet.stats().instances, 1)
})

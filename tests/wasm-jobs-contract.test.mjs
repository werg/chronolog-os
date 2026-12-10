import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { captureWasmJob, executeWasmJob } from '../packages/wasm-jobs/src/index.mjs'
import { createOsTestSession } from './helpers.mjs'

const manifest = JSON.parse(readFileSync(new URL('../packages/wasm-apps/manifest.json', import.meta.url), 'utf8'))
const wasm = readFileSync(new URL(`../packages/wasm-apps/${manifest.module.path}`, import.meta.url))
const utf8 = s => new TextEncoder().encode(s)
function options(app, extra = {}) {
  return {
    app, wasmBytes: wasm, programHash: manifest.module.sha256, packageManifest: manifest,
    intentId: 'contract-test', authorTimestampMs: 42, args: [manifest.name, '--upper'],
    stdin: utf8('input\n'), outputs: { stdout: '/work/out' }, receiptPath: '/jobs/receipt', ...extra,
  }
}

test('job identity binds every execution input and its promised publication', async () => {
  const { app } = await createOsTestSession()
  const captures = []
  try {
    const base = await captureWasmJob(options(app)); captures.push(base)
    const variants = [
      { args: [manifest.name, '--lower'] }, { env: { LANG: 'C' } },
      { stdin: utf8('changed\n') }, { intentId: 'another-logical-request' },
      { authorTimestampMs: 43 }, { limits: { maxFuel: 9_000_000 } },
      { limits: { maxMemoryBytes: 32 * 1024 * 1024 } },
      { limits: { maxOutputBytes: 12345 } }, { limits: { maxInputBytes: 12345 } },
      { outputs: { stdout: '/work/another-output' } }, { receiptPath: '/jobs/another-receipt' },
      { packageManifest: { ...manifest, version: 'different-build-label' } },
    ]
    for (const variant of variants) {
      const value = await captureWasmJob(options(app, variant)); captures.push(value)
      assert.notEqual(value.invocationRef, base.invocationRef, JSON.stringify(variant))
    }
    const same = await captureWasmJob(options(app)); captures.push(same)
    assert.equal(same.invocationRef, base.invocationRef)
    const envA = await captureWasmJob(options(app, { env: { A: 'a', B: 'b' } })); captures.push(envA)
    const envB = await captureWasmJob(options(app, { env: { B: 'b', A: 'a' } })); captures.push(envB)
    assert.equal(envA.invocationRef, envB.invocationRef, 'environment enumeration order is not semantic')
  } finally {
    for (const capture of captures) await capture.release()
    await app.close()
  }
})

test('caller Buffer and argument mutation cannot change a captured job across awaits', async () => {
  const { app } = await createOsTestSession()
  let captured
  let executed
  try {
    const moduleBuffer = Buffer.from(wasm)
    const stdin = Buffer.from('mutable source\n')
    const args = [manifest.name, '--upper']
    const env = { TEST: 'original' }
    const pending = captureWasmJob(options(app, { wasmBytes: moduleBuffer, stdin, args, env }))
    moduleBuffer.fill(0); stdin.fill(0); args[1] = '--lower'; env.TEST = 'changed'
    captured = await pending
    assert.deepEqual(captured.invocation.args, [manifest.name, '--upper'])
    assert.equal(captured.invocation.env.TEST, 'original')
    executed = await executeWasmJob({ cas: app.cas, invocationRef: captured.invocationRef })
    const output = await app.cas.get(executed.receipt.result.stdout.ref.slice('cas:sha256-'.length))
    assert.equal(new TextDecoder().decode(output.bytes), 'MUTABLE SOURCE\n')
  } finally {
    await captured?.release(); await executed?.release(); await app.close()
  }
})

test('invalid program identity, ambiguous paths, unsupported imports and unsafe limits fail explicitly', async () => {
  const { app } = await createOsTestSession()
  try {
    await assert.rejects(captureWasmJob(options(app, { programHash: '0'.repeat(64) })), /PROGRAM_HASH_MISMATCH/u)
    await assert.rejects(captureWasmJob(options(app, { args: ['bad\0arg'] })), /INVALID_ARG/u)
    await assert.rejects(captureWasmJob(options(app, { env: { 'A=B': 'x' } })), /INVALID_ENV/u)
    await assert.rejects(captureWasmJob(options(app, { outputs: { stdout: '/work/../escape' } })), /INVALID_PATH/u)
    await assert.rejects(captureWasmJob(options(app, { inputPaths: { __proto__: null, 'constructor/x': '/work/in' } })), /RESERVED_PATH/u)
    await assert.rejects(captureWasmJob(options(app, { limits: { maxFuel: Infinity } })), /INVALID_FUEL/u)
    await assert.rejects(captureWasmJob(options(app, { limits: { maxMemoryBytes: 1 } })), /INVALID_MEMORY/u)
    await assert.rejects(captureWasmJob(options(app, { limits: { maxWallMs: 10 } })), /INVALID_LIMITS/u)
    await assert.rejects(captureWasmJob(options(app, { stdinPath: '/input' })), /AMBIGUOUS_STDIN/u)
    // A valid core module importing an ambient host function is rejected before execution.
    const module = Uint8Array.from([
      0,97,115,109,1,0,0,0, 1,4,1,96,0,0,
      2,12,1,3,101,110,118,4,101,118,105,108,0,0,
    ])
    await assert.rejects(captureWasmJob(options(app, { wasmBytes: module, programHash: undefined, packageManifest: undefined })), /UNSUPPORTED_IMPORT:env.evil/u)
  } finally { await app.close() }
})

test('capture enforces byte limits for drive paths and the CAS tree limit for guest names', async () => {
  const { app } = await createOsTestSession()
  let captured
  try {
    const segment = '🙂'.repeat(63) + 'abc' // 255 UTF-8 bytes
    const drive = ('/' + segment).repeat(4) // 1024 bytes including the first slash
    const guest = ['a'.repeat(255), 'b'.repeat(254), 'c'].join('/') // 512 UTF-16 code units
    const output = (name, path) => options(app, { outputs: { files: { [name]: path } } })
    captured = await captureWasmJob(output(guest, drive))
    assert.equal(captured.invocation.publication.outputs.files[guest], drive)
    for (const [name, path] of [
      [guest + 'x', drive], [segment + 'x', drive], ['\ud800', drive],
      [guest, drive.slice(0, -1) + '/x'], [guest, '/' + segment + 'x'], [guest, '/\udfff'],
    ]) {
      await assert.rejects(captureWasmJob(output(name, path)), /WASM_JOB_INVALID_PATH/u)
    }
  } finally {
    await captured?.release()
    await app.close()
  }
})

test('hard fuel and output limits cannot produce a receipt or change the log', async () => {
  const { app } = await createOsTestSession()
  const captures = []
  try {
    for (const limits of [{ maxFuel: 1 }, { maxOutputBytes: 1 }]) {
      const captured = await captureWasmJob(options(app, { limits })); captures.push(captured)
      await assert.rejects(executeWasmJob({ cas: app.cas, invocationRef: captured.invocationRef }), /FUEL_EXHAUSTED|OUTPUT_LIMIT_EXCEEDED/u)
      assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/work/out' } }), null)
      assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/jobs/receipt' } }), null)
    }
  } finally {
    for (const captured of captures) await captured.release()
    await app.close()
  }
})

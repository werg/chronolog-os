import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runWasiProcess } from '@chronolog/materializer'

const apps = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('manifest.json', apps), 'utf8'))
const wasmBytes = new Uint8Array(readFileSync(new URL(manifest.module.path, apps)))
const encode = value => new TextEncoder().encode(value)
const decode = value => new TextDecoder().decode(value)

async function run(args, stdin = new Uint8Array(0), overrides = {}) {
  return runWasiProcess({
    wasmBytes,
    programHash: manifest.module.sha256,
    args: [manifest.name, ...args],
    stdin,
    intentId: 'chronolog-filter-test',
    authorTimestampMs: 0,
    auditMode: true,
    sovereign: true,
    metering: 'bytecode',
    maxFuel: 10_000_000,
    maxMemoryBytes: 16 * 1024 * 1024,
    ...overrides,
  })
}

test('real C command transforms ASCII and preserves arbitrary binary bytes', async () => {
  const stdin = Uint8Array.of(0, 65, 98, 90, 122, 10, 0x80, 0xff)
  const upper = await run(['--upper'], stdin)
  const lower = await run(['--lower'], stdin)
  assert.equal(upper.exitCode, 0)
  assert.equal(lower.exitCode, 0)
  assert.deepEqual(upper.stdout, Uint8Array.of(0, 65, 66, 90, 90, 10, 0x80, 0xff))
  assert.deepEqual(lower.stdout, Uint8Array.of(0, 97, 98, 122, 122, 10, 0x80, 0xff))
  assert.equal(upper.stderr.byteLength, 0)
  assert.equal(lower.stderr.byteLength, 0)
  assert.deepEqual(upper.files, {})
  assert.equal(upper.viaJet, false)
})

test('word counting carries state across the C read buffer boundary', async () => {
  const input = encode(`${'a'.repeat(4095)}BC \nd\tEF`)
  const result = await run(['--count'], input)
  assert.equal(result.exitCode, 0)
  assert.equal(decode(result.stdout), '{"bytes":4103,"lines":1,"words":3}\n')
  assert.equal(decode((await run(['--count'])).stdout), '{"bytes":0,"lines":0,"words":0}\n')
})

test('deterministic runs reproduce output and metering, and fuel exhaustion is enforced', async () => {
  const input = encode('Repeatable bytecode execution.\n')
  const first = await run(['--upper'], input)
  const second = await run(['--upper'], input)
  assert.deepEqual(first, second)
  assert.ok(first.usage.wasmOps > 0)
  await assert.rejects(run(['--upper'], input, { maxFuel: 10 }), /WASI_FUEL_EXHAUSTED/u)
})

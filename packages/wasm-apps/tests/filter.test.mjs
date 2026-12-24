import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE, wasiProcV3Stdout } from '@chronolog/materializer'
import { casRef, ContentAddressedStore, MemoryBytesStore, putBlobDag } from '@chronolog/records'

const apps = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('manifest.json', apps), 'utf8'))
const wasmBytes = new Uint8Array(readFileSync(new URL(manifest.module.path, apps)))
const encode = value => new TextEncoder().encode(value)
const decode = value => new TextDecoder().decode(value)

// Each vendored package declares its own copy of the store class
const cas = /** @type {any} */ (new ContentAddressedStore({ store: new MemoryBytesStore() }))
const program = casRef((await putBlobDag(cas, wasmBytes, 'public')).hash)

/** One `wasi-proc-v3` run outside a log: its output, and its stdout as bytes. */
async function run(args, stdin = new Uint8Array(0), { maxFuel = 10_000_000 } = {}) {
  const { output } = await executeWasiProcV3({
    cas,
    descriptor: { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxFuel, maxMemoryBytes: 16 * 1024 * 1024 },
    inputs: { args: [manifest.name, ...args], stdinBase64: Buffer.from(stdin).toString('base64'), intentId: 'chronolog-filter-test', timeMs: 0 },
    context: {},
    partition: 'public',
  })
  const result = /** @type {any} */ (output)
  return result.rejected ? result : { ...result, stdout: await wasiProcV3Stdout(cas, result, 'public') }
}

test('real C command transforms ASCII and preserves arbitrary binary bytes', async () => {
  const stdin = Uint8Array.of(0, 65, 98, 90, 122, 10, 0x80, 0xff)
  const upper = await run(['--upper'], stdin)
  const lower = await run(['--lower'], stdin)
  assert.equal(upper.exitCode, 0)
  assert.equal(lower.exitCode, 0)
  assert.deepEqual(upper.stdout, Uint8Array.of(0, 65, 66, 90, 90, 10, 0x80, 0xff))
  assert.deepEqual(lower.stdout, Uint8Array.of(0, 97, 98, 122, 122, 10, 0x80, 0xff))
  assert.equal(upper.stderr, '')
  assert.equal(lower.stderr, '')
  assert.deepEqual(upper.commands, [], 'the command writes no file')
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
  assert.deepEqual(await run(['--upper'], input, { maxFuel: 10 }), { rejected: 'wasi:fuel_exhausted' })
})

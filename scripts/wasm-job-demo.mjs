#!/usr/bin/env node
/** Run the real C fixture against a real Chronolog log, without a Linux VM. */
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { QuickJsSandbox, STANDARD_MODULE_SOURCES } from '@chronolog/materializer'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { createLog, createLogIdentity, LogApplicationSession, LogService, LogSession } from '@chronolog/peer-session'
import { adoptWasmJob, captureWasmJob, executeWasmJob, verifyWasmJob } from '../packages/wasm-jobs/src/index.mjs'

const { values } = parseArgs({ options: {
  mode: { type: 'string', default: 'upper' },
  text: { type: 'string', default: 'Hello from a C program compiled directly to Wasm!\n' },
  'input-file': { type: 'string' },
} })
if (!['upper', 'lower', 'count'].includes(values.mode)) throw new Error('--mode must be upper, lower, or count')
const input = values['input-file'] ? new Uint8Array(await readFile(values['input-file'])) : new TextEncoder().encode(values.text)
if (input.length > 1024 * 1024) throw new Error('Demo input exceeds 1 MiB')
const manifest = JSON.parse(await readFile(new URL('../packages/wasm-apps/manifest.json', import.meta.url), 'utf8'))
const wasmBytes = new Uint8Array(await readFile(new URL(`../packages/wasm-apps/${manifest.module.path}`, import.meta.url)))
const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
const identity = createLogIdentity({ accountId: 'wasm-demo' })
const genesis = await createLog(host, { creator: identity, domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs'], order: 'arrival' }] })
const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
const sandbox = new QuickJsSandbox()
let app
let peer
try {
  const imports = {}
  for (const name of ['chronolog/schema', 'chronolog/reducer', 'chronolog/vfs']) {
    imports[name] = `cas:sha256-${await cas.put(new TextEncoder().encode(STANDARD_MODULE_SOURCES[name]), [], 'public')}`
  }
  const setup = new LogSession({ logId: genesis.logId, identity, host, domains: genesis.domains, modules: { cas, sandbox } })
  await setup.bootFromHost()
  await setup.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })
  app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  await app.sync()
  const write = await app.submit({ updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/work/input', base64: Buffer.from(input).toString('base64') } } }] })
  await app.sync()
  if ((await write.finalized()).outcome !== 'accepted') throw new Error('Demo input write rejected')
  const captured = await captureWasmJob({
    app, wasmBytes, programHash: manifest.module.sha256, packageManifest: manifest,
    args: [manifest.name, `--${values.mode}`], intentId: 'direct-wasm-demo-v1',
    authorTimestampMs: 0, stdinPath: '/work/input',
    outputs: { stdout: '/work/output', stderr: '/work/stderr' }, receiptPath: '/jobs/demo.json',
  })
  const executed = await executeWasmJob({ cas: app.cas, invocationRef: captured.invocationRef })
  await adoptWasmJob({ app, receiptRef: executed.receiptRef })
  await app.close(); app = null
  peer = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  await peer.sync()
  const stat = await peer.query('vfs', { query: 'stat', arguments: { path: '/jobs/demo.json' } })
  const verified = await verifyWasmJob({ app: peer, receiptRef: stat.ref })
  const output = await peer.query('vfs', { query: 'readRange', arguments: { path: '/work/output' } })
  process.stdout.write(Buffer.from(output.base64, 'base64'))
  process.stderr.write(`${JSON.stringify({
    profile: 'wasi-proc-v2', moduleSha256: manifest.module.sha256,
    receiptRef: stat.ref, exitCode: verified.receipt.result.exitCode,
    wasmOps: verified.receipt.result.usage.wasmOps, verifiedByFreshPeer: true,
  }, null, 2)}\n`)
} finally {
  await app?.close()
  await peer?.close()
  sandbox.dispose()
}

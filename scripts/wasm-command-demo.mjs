#!/usr/bin/env node
/** A C command folded by Chronolog itself, with atomic VFS output and a cold executing replica. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { QuickJsSandbox, seedStandardModules } from '@chronolog/materializer'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { createLog, createLogIdentity, LogApplicationSession, LogService, LogSession } from '@chronolog/peer-session'
import { bindWasmCommand, runWasmCommand } from '../packages/wasm-jobs/src/commands.mjs'

const { values } = parseArgs({ options: {
  mode: { type: 'string', default: 'upper' },
  text: { type: 'string', default: 'Hello from a Wasm command inside Chronolog!\n' },
  'input-file': { type: 'string' },
} })
assert.ok(['upper', 'lower', 'count'].includes(values.mode), '--mode must be upper, lower, or count')
const input = values['input-file'] ? await readFile(values['input-file']) : Buffer.from(values.text)
assert.ok(input.length <= 1024 * 1024, 'Demo input exceeds 1 MiB')
const wasmBytes = new Uint8Array(await readFile(new URL('../packages/wasm-apps/artifacts/chronolog-filter.wasm', import.meta.url)))
const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
const identity = createLogIdentity({ accountId: 'wasm-reducer-demo' })
const genesis = await createLog(host, {
  creator: identity,
  domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'wasm/filter'], order: 'arrival' }],
})
const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
const sandbox = new QuickJsSandbox()
let app, peer
try {
  const imports = await seedStandardModules(cas)
  const setup = new LogSession({ logId: genesis.logId, identity, host, domains: genesis.domains, modules: { cas, sandbox } })
  await setup.bootFromHost()
  assert.equal((await setup.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok, true)
  app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  await app.sync()
  await bindWasmCommand(app, { name: 'filter', wasmBytes })
  const write = await app.submit({ updates: [{
    topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/work/input', base64: input.toString('base64') } },
  }] })
  await app.sync()
  assert.equal((await write.finalized()).outcome, 'accepted')

  const invocation = await runWasmCommand(app, {
    name: 'filter', args: ['chronolog-filter', '--' + values.mode], stdinPath: '/work/input',
    outputs: { stdout: '/work/output', stderr: '/work/stderr' }, operationId: 'wasm-command-demo-v1',
  })
  assert.equal(invocation.result?.exitCode, 0, JSON.stringify(invocation))
  const commandState = await app.query('wasm/filter', null)
  await app.close()
  app = null

  // This fresh store has no result cache. The default execute policy folds the signed invocation.
  peer = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  await peer.sync()
  assert.deepEqual(await peer.query('wasm/filter', null), commandState)
  const output = await peer.query('vfs', { query: 'readRange', arguments: { path: '/work/output' } })
  process.stdout.write(Buffer.from(output.base64, 'base64'))
  process.stderr.write(JSON.stringify({
    topic: 'wasm/filter', profile: 'wasi-proc-v2',
    operationId: invocation.operationId, exitCode: invocation.result.exitCode,
    derivationRef: invocation.result.derivationRef, resultRef: invocation.result.resultRef,
    wasmOps: invocation.result.usage.wasmOps, coldReplicaAgrees: true,
  }, null, 2) + '\n')
} finally {
  await app?.close()
  await peer?.close()
  sandbox.dispose()
}

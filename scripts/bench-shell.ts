// SPDX-License-Identifier: MIT
// Usage: node scripts/bench-shell.ts [baseline.wasm]
// Alternate across independent OS descriptors on the same VFS and report
// warm timings, retaining the deterministic fuel measurement.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { osSettlement, SHELL_WASM_PATH, createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

const programs: Record<string, string> = { current: SHELL_WASM_PATH }
if (process.argv[2]) programs.baseline = process.argv[2]
const names = Object.keys(programs)
const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
const identity = createLogIdentity()
const genesis = await createLog(host, {
  finality: osSettlement(host.info()),
  creator: identity, creatorAccountId: 'bench',
  domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', ...names.map(n => 'os/' + n)] }],
})
const app = await LogApplicationSession.open({
  genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
  derive: { policy: { mode: 'execute' }, attest: false },
})
try {
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  const vfsModule = imports['chronolog/vfs']
  assert.ok(vfsModule)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: vfsModule, imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  const samples: Record<string, { millis: number[], sha256: string, usage?: unknown }> = {}
  for (const [name, programPath] of Object.entries(programs)) {
    const shellWasmBytes = readFileSync(programPath)
    await createOs(app, { name, shellWasmBytes })
    samples[name] = { millis: [], sha256: createHash('sha256').update(shellWasmBytes).digest('hex') }
  }
  const stdin = 'line\n'.repeat(3000)
  const cmd = Array(48).fill('cat | cat | wc -c').join('; ')
  for (let round = 0; round < 13; round++) {
    for (const name of round % 2 ? names : names.toReversed()) {
      const start = performance.now()
      const op = await runOnOs(app, { name, cmd, stdin, ephemeral: 'always' })
      const millis = performance.now() - start
      assert.equal(op.result?.exitCode, 0, op.result?.stderr ?? op.code)
      assert.equal(op.result.stdout, (String(stdin.length) + '\n').repeat(48))
      assert.ok((op.result.usage?.wasmOps ?? 0) > 0, 'missing Wasm metering for ' + name)
      const sample = samples[name]
      assert.ok(sample)
      sample.usage ??= op.result.usage
      assert.deepEqual(op.result.usage, sample.usage, 'inconsistent metering for ' + name)
      if (round >= 2) sample.millis.push(millis)
    }
  }
  for (const [name, sample] of Object.entries(samples) as [string, { millis: number[], sha256: string, usage: unknown }][]) {
    const ordered = sample.millis.toSorted((a, b) => a - b)
    console.log(JSON.stringify({
      name, sha256: sample.sha256, node: process.version, samples: ordered.length,
      medianMs: ordered[ordered.length >> 1], usage: sample.usage,
    }))
  }
} finally {
  await app.close()
}

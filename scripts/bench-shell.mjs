// SPDX-License-Identifier: MIT
// Usage: node scripts/bench-shell.mjs [baseline.wasm]
// Alternate across independent OS descriptors on the same VFS and report
// warm timings, retaining the deterministic fuel measurement.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { SHELL_WASM_PATH, createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'

const programs = { current: SHELL_WASM_PATH }
if (process.argv[2]) programs.baseline = process.argv[2]
const names = Object.keys(programs)
const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
const identity = createLogIdentity({ accountId: 'bench' })
const genesis = await createLog(host, {
  creator: identity,
  domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', ...names.map(n => 'os/' + n)], order: 'arrival' }],
})
const app = await LogApplicationSession.open({
  genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
  derive: { policy: { mode: 'execute' }, attest: false },
})
try {
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok, true)
  await app.sync()
  for (const name of names) await createOs(app, { name, shellWasmBytes: readFileSync(programs[name]) })
  const samples = Object.fromEntries(names.map(name => [name, { millis: [], usage: null }]))
  const stdin = 'line\n'.repeat(3000)
  const cmd = Array(48).fill('cat | cat | wc -c').join('; ')
  for (let round = 0; round < 13; round++) {
    for (const name of round % 2 ? names : names.toReversed()) {
      const start = performance.now()
      const op = await runOnOs(app, { name, cmd, stdin, ephemeral: 'always' })
      const millis = performance.now() - start
      assert.equal(op.result?.exitCode, 0, op.result?.stderr ?? op.code)
      assert.equal(op.result.stdout, (String(stdin.length) + '\n').repeat(48))
      if (round >= 2) {
        samples[name].millis.push(millis)
        samples[name].usage = op.result.usage
      }
    }
  }
  for (const [name, sample] of Object.entries(samples)) {
    const ordered = sample.millis.toSorted((a, b) => a - b)
    console.log(JSON.stringify({ name, samples: ordered.length, medianMs: ordered[ordered.length >> 1], usage: sample.usage }))
  }
} finally {
  await app.close()
}

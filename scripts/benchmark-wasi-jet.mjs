// SPDX-License-Identifier: MIT
// node scripts/benchmark-wasi-jet.mjs [--portable-only | --persistent-cache] [--iterations 7] [--output path.json]
// Run each engine/workload in a fresh process. Time only executeWasiProcV3,
// including metering, compilation, instantiation, guest execution and host calls.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import * as k from '@chronolog/peer-session/kernel'
import { registerJets } from '../packages/wasi-jet/index.mjs'
import { SHELL_WASM_PATH } from '../packages/wasm-os/src/os.mjs'
import { readStarterPackageBytes } from '../packages/wasm-os/src/packages.mjs'
import { ownedTempDir } from './owned-temp-dir.mjs'

const addon = new URL('../packages/wasi-jet/wasmtime-' + process.platform + '-' + process.arch + '.node', import.meta.url)
const workloads = {
  shell() {
    return {
      bytes: readFileSync(SHELL_WASM_PATH),
      inputs: { args: ['sh', '-c', 'echo benchmark > /mnt/run && cat /mnt/run'] },
      stdout: 'benchmark\n',
    }
  },
  jq() {
    const rows = Array.from({ length: 2048 }, (_, i) => ({ active: i % 3 !== 0, amount: i % 97 }))
    const sum = rows.reduce((total, row) => total + (row.active ? row.amount : 0), 0)
    return {
      bytes: readStarterPackageBytes('jq'),
      inputs: { args: ['jq', '-c', '[.[] | select(.active) | .amount] | add'], stdin: JSON.stringify(rows) },
      stdout: String(sum) + '\n',
    }
  },
  'tree-sitter'() {
    const stdin = Array.from({ length: 1024 }, (_, i) =>
      'export function f' + i + '(x: number): number { return x + ' + i + ' }\n').join('')
    return {
      bytes: readStarterPackageBytes('tree-sitter'),
      inputs: { args: ['tree-sitter', 'check', '--lang', 'typescript', '-'], stdin },
      stdout: '[]\n',
    }
  },
}

async function measure(name, engine, iterations) {
  const { bytes, inputs, stdout } = workloads[name]()
  const cas = new k.ContentAddressedStore({ store: new k.MemoryBytesStore() })
  const { hash } = await k.putBlobDag(cas, bytes, 'public')
  const descriptor = {
    format: k.WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: /** @type {const} */ ('wasi-proc-v3'), program: k.casRef(hash),
    maxMemoryBytes: 128 * 1024 * 1024, maxFuel: 500_000_000,
  }
  // The parent compares complete results outside the timer. No drvHash memoization.
  const jetRegistry = new k.JetRegistry({ auditSampleRate: 0 })
  /** @type {any} the jet module's registration, whose profileId is a plain string */
  let jet
  let completed = 0
  if (engine === 'native') {
    jet = registerJets(jetRegistry, { programHashes: [hash] })[0]
    // Registry hits count dispatch attempts, even when an unsupported module
    // falls back to the portable engine. Count successful returns separately.
    jetRegistry.register({
      ...jet,
      async invoke(...args) {
        const result = await jet.invoke(...args)
        completed++
        return result
      },
    })
  }
  const options = { cas, descriptor, inputs, context: {}, partition: /** @type {const} */ ('public'), jetRegistry }
  const times = []
  let reference
  for (let i = 0; i <= iterations; i++) {
    const start = performance.now()
    const result = /** @type {{ output: any }} */ (await k.executeWasiProcV3(options))
    times.push(performance.now() - start)
    if (jet) assert.equal(completed, i + 1, name + ': native execution fell back to portable')
    assert.equal(result.output.exitCode, 0, result.output.rejected ?? result.output.stderr)
    assert.equal(result.output.stdout, stdout)
    assert.ok(result.output.usage.wasmOps > 0, name + ': missing metering')
    reference ??= result
    assert.deepEqual(result, reference, name + ': warm execution differs from cold')
  }
  const { hits, divergences, quarantined } = jetRegistry.diagnostics()
  assert.equal(hits, jet ? times.length : 0, name + ': unexpected jet hit count')
  assert.deepEqual(divergences, [])
  assert.deepEqual(quarantined, [])
  if (jet) {
    const { instances, cacheHits } = jet.stats()
    assert.ok(instances >= times.length, name + ': missing native instances')
    assert.ok(cacheHits >= iterations, name + ': warm calls did not reuse compiled code')
  }
  const [coldMs, ...warmMs] = times
  const sorted = warmMs.toSorted((a, b) => a - b)
  const medianMs = (sorted[Math.floor((iterations - 1) / 2)] + sorted[Math.floor(iterations / 2)]) / 2
  const persistentHits = jet && process.env.CHRONOLOG_WASI_CACHE_DIR
    ? createRequire(import.meta.url)(fileURLToPath(addon)).persistentCacheHits() : undefined
  return {
    program: descriptor.program, sha256: createHash('sha256').update(bytes).digest('hex'),
    stdinBytes: Buffer.byteLength(inputs.stdin ?? ''), result: reference,
    timing: { coldMs, warmMs, medianMs, hits, ...(jet && { completed, ...jet.stats(), persistentHits }) },
  }
}

function main() {
  const { values } = parseArgs({ options: {
    'portable-only': { type: 'boolean' }, 'persistent-cache': { type: 'boolean' },
    iterations: { type: 'string', default: '7' },
    output: { type: 'string' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('node scripts/benchmark-wasi-jet.mjs [--portable-only | --persistent-cache] [--iterations 7] [--output path.json]')
    return
  }
  const portableOnly = Boolean(values['portable-only'])
  const persistentCache = Boolean(values['persistent-cache'])
  assert.ok(!(portableOnly && persistentCache), 'A persistent cache requires native execution')
  const iterations = Number(values.iterations)
  assert.ok(Number.isInteger(iterations) && iterations >= 1 && iterations <= 1000, 'Expected 1–1000 warm iterations')
  if (!portableOnly && !existsSync(addon)) throw Error('Missing native jet. Run npm run build --prefix packages/wasi-jet or select --portable-only.')
  const env = { ...process.env }
  delete env.CHRONOLOG_WASI_CACHE_DIR
  const run = (name, engine) => JSON.parse(execFileSync(process.execPath, [
    process.argv[1], '--sample', name, engine, String(iterations),
  ], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }))
  const results = {}
  for (const name of Object.keys(workloads)) {
    const { timing: portable, ...reference } = run(name, 'portable')
    results[name] = { ...reference, portable }
    if (portableOnly) continue
    // Always start from a private empty directory, independent of operator settings.
    const dir = persistentCache && ownedTempDir('chronolog-bench-')
    try {
      if (dir) env.CHRONOLOG_WASI_CACHE_DIR = dir
      const { timing: native, ...candidate } = run(name, 'native')
      assert.deepEqual(candidate, reference, name + ': native and portable results differ, including reads, writes and fuel')
      results[name].native = native
      if (dir) {
        assert.equal(native.persistentHits, 0, name + ': expected empty cache')
        const { timing: restarted, ...cached } = run(name, 'native')
        assert.deepEqual(cached, reference, name + ': cached native result differs from portable')
        assert.ok(restarted.persistentHits > 0, name + ': no disk reuse in second process')
        results[name].restarted = restarted
      }
    } finally {
      delete env.CHRONOLOG_WASI_CACHE_DIR
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  }
  const json = JSON.stringify({
    format: 'chronolog-wasi-jet-benchmark/v1', node: process.version, platform: process.platform,
    arch: process.arch, iterations, differential: !portableOnly, persistentCache, results,
  }, null, 2) + '\n'
  if (values.output) writeFileSync(values.output, json)
  process.stdout.write(json)
}

if (process.argv[2] === '--sample') {
  const [, , , name, engine, count] = process.argv
  process.stdout.write(JSON.stringify(await measure(name, engine, Number(count))))
} else main()

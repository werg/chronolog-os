// SPDX-License-Identifier: MIT
// Run a built python image under the OS runtime (`wasi-proc-v3`, with `wasm-eh-v1` when the image
// throws or catches) and check exact output. Each case runs twice from a fresh descriptor; the two
// results must be identical (stdout, stderr, exit status), which is the determinism check: numpy's
// generator is seeded in the program, there is no wall clock and no thread.
//
//   node packages/nix-autoport/python/smoke.mjs <image dir> [--case name ...] [--memory MiB] [--fuel N]
import { parseArgs } from 'node:util'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { putPythonImage } from './package.mjs'

export const CASES = {
  base: {
    needs: [],
    code: 'import sys, zlib, json, decimal, hashlib\n' +
      'print(sys.version_info[:2], zlib.crc32(b"chronolog"), json.dumps({"a": [1, 2]}), decimal.Decimal(1) / 7, hashlib.sha256(b"").hexdigest()[:8])',
    expect: `(3, 13) 931525090 {"a": [1, 2]} 0.1428571428571428571428571429 e3b0c442\n`,
  },
  numpy: {
    needs: ['numpy'],
    code: [
      'import numpy as np',
      'print(np.arange(10).reshape(2, 5).sum(axis=0).tolist())',
      'print(np.random.default_rng(1).normal(size=3).tolist())',
      'print(np.linalg.solve(np.array([[3., 1.], [1., 2.]]), np.array([9., 8.])).tolist())',
      'print(np.fft.fft(np.arange(4)).tolist())',
      'print(np.sort(np.array([3, 1, 2])).tolist(), np.unique(np.array([2, 1, 2, 3])).tolist(), np.float64(1) / 3)',
    ].join('\n'),
    expect: '[5, 7, 9, 11, 13]\n[0.345584192064786, 0.8216181435011584, 0.33043707618338714]\n[2.0, 3.0]\n' +
      '[(6+0j), (-2+2j), (-2+0j), (-2-2j)]\n[1, 2, 3] [1, 2, 3] 0.3333333333333333\n',
  },
}

export async function smokeImage(dir, { cases = null, memoryMiB = 256, maxFuel = 20_000_000_000 } = {}) {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 512 * 1024 * 1024 })
  const image = await putPythonImage(cas, dir)
  const have = new Set(image.manifest.packages.map(p => p.attr))
  const chosen = Object.entries(CASES).filter(([name, c]) => (cases ? cases.includes(name) : true) && c.needs.every(n => have.has(n)))
  const report = { image: image.manifest.name, ref: image.ref, wasmBytes: image.wasmBytes, exceptions: image.exceptions, cases: {} }
  for (const [name, c] of chosen) {
    const run = () => executeWasiProcV3({
      cas, partition: 'public', context: {}, inputs: { args: ['python3', '-c', c.code] },
      descriptor: {
        format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: image.ref,
        packages: { python3: image.ref }, maxMemoryBytes: memoryMiB * 1024 * 1024, maxFuel,
        ...(image.exceptions ? { exceptions: image.exceptions } : {}),
      },
    })
    const first = await run().catch(error => ({ error: String(error?.message ?? error) }))
    const second = await run().catch(error => ({ error: String(error?.message ?? error) }))
    const out = first.output ?? {}
    report.cases[name] = {
      pass: out.exitCode === 0 && out.stdout === c.expect,
      deterministic: JSON.stringify(first) === JSON.stringify(second),
      exitCode: out.exitCode, stdout: out.stdout, stderr: (out.stderr ?? '').slice(-4000), error: first.error,
      ...(out.stdout !== c.expect ? { expected: c.expect } : {}),
      usage: first.usage ?? out.usage ?? null,
    }
  }
  return report
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    case: { type: 'string', multiple: true }, memory: { type: 'string', default: '256' }, fuel: { type: 'string', default: '20000000000' } } })
  const report = await smokeImage(positionals[0], { cases: values.case ?? null, memoryMiB: Number(values.memory), maxFuel: Number(values.fuel) })
  process.stdout.write(JSON.stringify(report, null, 1) + '\n')
  process.exitCode = Object.values(report.cases).every(c => c.pass && c.deterministic) && Object.keys(report.cases).length ? 0 : 1
}

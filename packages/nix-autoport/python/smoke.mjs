// SPDX-License-Identifier: MIT
// Run a built python image under the OS runtime (`wasi-proc-v3`) and check exact output. Each case runs twice from a fresh descriptor; the two
// results must be identical (stdout, stderr, exit status), which is the determinism check: numpy's
// generator is seeded in the program, there is no wall clock and no thread.
//
// The processes case spawns /pkg/sh (the OS shell) and /pkg/python3 itself through subprocess,
// os.posix_spawn and os.system (libchronolog-posix; children run inside the spawn).
//
// Before that the interpreter compiles a file as the image's build has it do, under Node's own WASI (wasm-os/src/python-node.ts).
//
//   node packages/nix-autoport/python/smoke.mjs <image dir> [--case name ...] [--memory MiB] [--fuel N]
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { SHELL_WASM_PATH } from '../../wasm-os/src/os.ts'
import { putWasiToolPackage } from '../../wasm-os/src/wasi-package.ts'
import { compilePython } from '../../wasm-os/src/python-node.ts'
import { putPythonImage } from './package.ts'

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
  processes: {
    needs: [],
    shell: true,
    code: [
      'import errno, os, signal, subprocess',
      "r = subprocess.run(['sh', '-c', 'echo hi; exit 3'], capture_output=True)",
      'print(r.returncode, r.stdout)',
      // A stdin pipe: the child starts once its input is written and closed.
      "r = subprocess.run(['python3', '-c', 'import sys; print(sys.stdin.read().upper())'], input=b'piped', capture_output=True)",
      'print(r.returncode, r.stdout)',
      // A pipeline: the second child reads the first one's whole output, then end of file.
      "p1 = subprocess.Popen(['sh', '-c', 'echo a; echo b; echo c'], stdout=subprocess.PIPE)",
      "p2 = subprocess.Popen(['python3', '-c', 'import sys; print(len(sys.stdin.read().split()))'], stdin=p1.stdout, stdout=subprocess.PIPE)",
      'p1.stdout.close()',
      'print(p2.communicate()[0], p1.wait(), p2.returncode)',
      "print(subprocess.check_output('echo shell; exit 0', shell=True))",
      'try:',
      "    subprocess.run(['nosuchcmd'])",
      'except FileNotFoundError as e:',
      "    print('missing', e.errno == errno.ENOENT, e.filename)",
      "print('session', subprocess.run(['sh', '-c', 'exit 4'], start_new_session=True).returncode)",
      'r, w = os.pipe()',
      "os.write(w, b'x')",
      'os.close(w)',
      'print(os.read(r, 5), os.read(r, 5))',
      "pid = os.posix_spawn('/bin/sh', ['sh', '-c', 'exit 5'], os.environ)",
      'print(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))',
      'got = []',
      'signal.signal(signal.SIGUSR1, lambda s, f: got.append(s))',
      'signal.raise_signal(signal.SIGUSR1)',
      "print(got, os.system('exit 7') >> 8)",
    ].join('\n'),
    expect: "3 b'hi\\n'\n0 b'PIPED\\n'\nb'3\\n' 0 0\nb'shell\\n'\nmissing True nosuchcmd\n" +
      "session 4\nb'x' b''\n5\n[10] 7\n",
  },
}

/** The OS shell as package `sh`, for cases that spawn it. */
async function putShell(cas) {
  return (await putWasiToolPackage(cas, { name: 'sh', wasmBytes: new Uint8Array(readFileSync(SHELL_WASM_PATH)) })).ref
}

export async function smokeImage(dir, { cases = null, memoryMiB = 256, maxFuel = 20_000_000_000 } = {}) {
  const cas = /** @type {any} */ (new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 512 * 1024 * 1024 })) // each vendored package declares its own copy of the class
  const image = await putPythonImage(cas, dir)
  const have = new Set(image.manifest.packages.map(p => p.attr))
  const chosen = Object.entries(CASES).filter(([name, c]) => (cases ? cases.includes(name) : true) && c.needs.every(n => have.has(n)))
  const report = { image: image.manifest.name, ref: image.ref, wasmBytes: image.wasmBytes, cases: {} }
  const shell = chosen.some(([, c]) => c.shell) ? await putShell(cas) : null
  for (const [name, c] of chosen) {
    const run = () => executeWasiProcV3({
      cas, partition: 'public', context: {}, inputs: { args: ['python3', '-c', c.code] },
      descriptor: {
        format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program: image.ref,
        packages: { python3: image.ref, ...(c.shell ? { sh: shell } : {}) }, maxMemoryBytes: memoryMiB * 1024 * 1024, maxFuel,
      },
    })
    /** @type {{ output?: any, usage?: any, error?: string }} */
    const first = await run().catch(error => ({ error: String(error?.message ?? error) }))
    /** @type {{ output?: any, usage?: any, error?: string }} */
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
  // The source differs each time, so that nothing kept from before answers
  const source = Buffer.from(`made = ${Date.now()}\n`), dir = String(positionals[0])
  const { '/pkg/smoke/made.py': made } = await compilePython({ '/pkg/smoke/made.py': source }, { home: dir, wasm: readFileSync(join(dir, 'bin/python3.wasm')) })
  if (!made?.includes('made')) throw new Error('PYTHON_SMOKE_NOT_COMPILED')
  const report = await smokeImage(dir, { cases: values.case ?? null, memoryMiB: Number(values.memory), maxFuel: Number(values.fuel) })
  process.stdout.write(JSON.stringify(report, null, 1) + '\n')
  process.exitCode = Object.values(report.cases).every(c => c.pass && c.deterministic) && Object.keys(report.cases).length ? 0 : 1
}

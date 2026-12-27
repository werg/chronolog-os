#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Runs each program of packages/wasi-posix/tests/parity twice, built for this Linux and for the OS, and compares output and exit code
// (docs/LINUX_TARGET.md, part 8). Wants a built packages/wasi-posix, and wasi-sdk as WASI_SDK. A report, not a check that a change waits for.

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  casRef,
  ContentAddressedStore,
  executeWasiProcV3,
  MemoryBytesStore,
  putBlobDag,
  putPackageDag,
  putWasiProcV3Descriptor,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROCESSES_V1,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'

const ROOT = resolve(import.meta.dirname, '..')
const POSIX_DIR = resolve(ROOT, 'packages/wasi-posix')
const PARITY_DIR = resolve(POSIX_DIR, 'tests/parity')

function wasiSdk(): string {
  const dir = process.env.WASI_SDK
  if (!dir || !existsSync(join(dir, 'bin/clang'))) throw new Error('WASI_SDK: the directory of wasi-sdk is needed')
  return dir
}

async function runWasmInChronologOs(wasmBytes: Uint8Array, name: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const blob = await putBlobDag(cas, wasmBytes, 'public')
  const descriptor = {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: casRef(blob.hash),
    processes: WASI_PROC_V3_PROCESSES_V1,
    maxMemoryBytes: 64 * 1024 * 1024,
    maxFuel: 200_000_000,
  } as const
  const result = await executeWasiProcV3({
    cas,
    descriptor,
    context: null,
    inputs: { args: [name], env: { PATH: '/pkg', PWD: '/tmp' }, cwd: '/tmp' },
    partition: 'public',
  })
  const out = result.output as { exitCode?: number; stdout?: string; stderr?: string; rejected?: string }
  if (out.rejected) {
    return { exitCode: -1, stdout: '', stderr: `rejected: ${out.rejected}` }
  }
  return {
    exitCode: out.exitCode ?? -1,
    stdout: out.stdout ?? '',
    stderr: out.stderr ?? '',
  }
}

async function main() {
  const sdk = wasiSdk()
  const cc = process.env.HOST_CC ?? 'cc'
  const clang = join(sdk, 'bin/clang')
  const sysroot = join(sdk, 'share/wasi-sysroot')
  const posixLib = join(POSIX_DIR, 'build/libchronolog-posix.a')
  if (!existsSync(posixLib)) {
    throw new Error(`Missing ${posixLib}; build packages/wasi-posix first`)
  }

  const sources = readdirSync(PARITY_DIR).filter(f => f.endsWith('.c')).sort()
  if (sources.length === 0) throw new Error(`No .c parity tests in ${PARITY_DIR}`)

  const work = mkdtempSync(join(tmpdir(), 'chronolog-linux-parity-'))
  let passed = 0
  let failed = 0
  try {
    for (const file of sources) {
      const name = basename(file, '.c')
      const srcPath = join(PARITY_DIR, file)
      const nativeBin = join(work, `${name}.native`)
      const wasmBin = join(work, `${name}.wasm`)

      execFileSync(cc, ['-O2', '-Wall', '-Wextra', srcPath, '-o', nativeBin], { stdio: 'pipe' })
      execFileSync(clang, [
        '--target=wasm32-wasip1',
        `--sysroot=${sysroot}`,
        '-O2',
        '-D_GNU_SOURCE',
        '-D_WASI_EMULATED_SIGNAL',
        '-D_WASI_EMULATED_MMAN',
        '-D_WASI_EMULATED_PROCESS_CLOCKS',
        '-D_WASI_EMULATED_GETPID',
        '-isystem', join(POSIX_DIR, 'include'),
        srcPath,
        `-L${join(POSIX_DIR, 'build')}`,
        '-lchronolog-posix',
        '-lwasi-emulated-signal',
        '-lwasi-emulated-mman',
        '-lwasi-emulated-process-clocks',
        '-lwasi-emulated-getpid',
        '-o', wasmBin,
      ], { stdio: 'pipe' })

      const native = spawnSync(nativeBin, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      const nativeStdout = native.stdout
      const wasmRes = await runWasmInChronologOs(readFileSync(wasmBin), name)

      if (wasmRes.exitCode === native.status && wasmRes.stdout === nativeStdout) {
        passed++
        console.log(`PASS  ${name}  (Linux native === Chronolog OS Wasm, ${nativeStdout.split('\n').filter(Boolean).length} lines identical)`)
      } else {
        failed++
        console.error(`FAIL  ${name}  (exit code ${wasmRes.exitCode}, on Linux ${native.status})`)
        if (wasmRes.stderr) console.error(`  stderr: ${wasmRes.stderr}`)
        console.error(`  Linux:\n${nativeStdout.split('\n').map(l => `    ${l}`).join('\n')}`)
        console.error(`  Chronolog OS:\n${wasmRes.stdout.split('\n').map(l => `    ${l}`).join('\n')}`)
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }

  console.log(`\nLinux parity summary: ${passed} passed, ${failed} failed (${sources.length} compiled C programs)`)
  if (failed > 0) process.exit(1)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})

// SPDX-License-Identifier: MIT
// Explicitly separate native adapter tests, WASI object compilation and release qualification.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { checkQueries, checkWasi, fixtures } from './check.ts'
import { ownedTempDir } from '../../../scripts/owned-temp-dir.ts'

const artifacts = resolve(import.meta.dirname, '../artifacts')
const [mode, archive, digest] = process.argv.slice(2)
const linking = mode === '--link'
const qualifying = mode === '--qualify'
if (!(linking ? Boolean(archive) && typeof digest === 'string' && /^[a-f0-9]{64}$/u.test(digest)
  : qualifying ? Boolean(archive) && (!digest || /^[a-f0-9]{64}$/u.test(digest))
  : typeof mode === 'string' && ['--object', '--test-native'].includes(mode) && !archive)) {
  throw new Error('Usage: node build.ts --test-native | --object | --link libduckdb.a SHA256 | --qualify duckdb.wasm [SHA256]')
}

function sha256(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex') }
function checked(file: string, expected: string): Buffer {
  const bytes = readFileSync(file)
  assert.equal(sha256(bytes), expected, 'SHA-256 mismatch for ' + file)
  return bytes
}
function fetchInput(local: string | undefined, url: string, name: string, expected: string): string {
  const file = join(work, name)
  if (local) copyFileSync(local, file)
  else execFileSync('curl', ['-fsSL', '--max-time', '180', '--retry', '2', url, '-o', file])
  checked(file, expected)
  return file
}

function testNative() {
  assert.equal(process.platform + '-' + process.arch, 'linux-x64', 'Use a Linux x64 glibc host for native tests')
  const lib = fetchInput(process.env.DUCKDB_NATIVE_TGZ,
    'https://registry.npmjs.org/@duckdb/node-bindings-linux-x64/-/node-bindings-linux-x64-1.4.4-r.1.tgz',
    'native.tgz', '8ac460b152cd05a95065a414879bb09e40534b1fb7a80a7afe6969b6ce039029')
  execFileSync('tar', ['-xzf', lib, '--strip-components=1', 'package/libduckdb.so'], { cwd: work })
  const dir = join(work, 'data')
  assert.match(dir, /^[/a-zA-Z0-9._-]+$/u)
  mkdirSync(dir)
  for (const [name, data] of Object.entries(fixtures)) writeFileSync(join(dir, name), data)
  execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-Os', '-I.',
    '-DCHRONOLOG_DUCKDB_NATIVE_TEST="' + dir + '/"', 'main.c', '-L.', '-lduckdb', '-Wl,-rpath,$ORIGIN', '-o', 'cli'],
  { cwd: work, stdio: 'inherit' })
  return checkQueries(dir, (args: string[], input: string) => {
    const { status, stdout, stderr, error } = spawnSync(join(work, 'cli'), args,
      { input, encoding: 'utf8', cwd: dir, timeout: 30000, maxBuffer: 8 * 1024 * 1024 })
    if (error) throw error
    return { exitCode: status ?? -1, stdout, stderr }
  })
}

async function compile() {
  const { WASI } = await import('node:wasi')
  const llvm = new WebAssembly.Module(new Uint8Array(checked(join(artifacts, 'llvm.wasm'),
    '543493113384141ee3a5a0007ed1064b9bce7e2db9636d0286c601d7d2c6af60')))
  const sysroot = join(work, 'sysroot')
  const sdk = join(artifacts, 'cc.lib.zip')
  // CI supplies the independently verified SDK digest across zlib versions.
  checked(sdk, process.env.DUCKDB_SDK_SHA256 ?? '50e04cfc32b73e822b47da42d94658dd32b130526bcba7ec36097adbaa842e3b')
  execFileSync('unzip', ['-q', sdk, '-d', sysroot])
  function invoke(args: string[]): void {
    const wasi = new WASI({ version: 'preview1', returnOnExit: true, args, env: { PWD: '/mnt' },
      preopens: { '/mnt': work, '/sdk': sysroot } })
    assert.equal(wasi.start(new WebAssembly.Instance(llvm, (wasi.getImportObject() as WebAssembly.Imports))), 0, args[0] + ' failed')
  }
  invoke(['clang', '-cc1', '-triple', 'wasm32-unknown-wasip1', '-emit-obj', '-disable-free',
    '-Os', '-std=c11', '-Wall', '-Wextra', '-Werror', '-resource-dir', '/sdk', '-isysroot', '/sdk',
    '-I', '/mnt', '-internal-isystem', '/sdk/include', '-internal-isystem', '/sdk/include/wasm32-wasip1',
    '-o', '/mnt/duckdb-cli.o', '-x', 'c', '/mnt/main.c'])
  if (!linking) return 'duckdb-cli.o'
  if (!archive || !digest) throw new Error('Missing archive or digest for --link')
  copyFileSync(archive, join(work, 'engine.a'))
  checked(join(work, 'engine.a'), digest)
  const lib = '/sdk/lib/wasm32-wasip1'
  const unwind = existsSync(join(sysroot, 'lib/wasm32-wasip1/libunwind.a')) ? ['-lunwind'] : []
  invoke(['wasm-ld', '-m', 'wasm32', '-L' + lib, lib + '/crt1-command.o', '/mnt/duckdb-cli.o',
    '/mnt/engine.a', '-lc++', '-lc++abi', ...unwind, '-lc', '/sdk/lib/wasm32-unknown-wasip1/libclang_rt.builtins.a',
    '--strip-all', '-z', 'stack-size=2097152', '--max-memory=268435456', '-o', '/mnt/duckdb.wasm'])
  await checkWasi(readFileSync(join(work, 'duckdb.wasm')))
  return 'duckdb.wasm'
}

if (qualifying) {
  if (!archive) throw new Error('Missing archive for --qualify')
  const bytes = digest ? checked(archive, digest) : readFileSync(archive)
  await checkWasi(bytes)
  console.log(sha256(bytes), 'duckdb.wasm qualified')
  process.exit(0)
}

const work = ownedTempDir('chronolog-duckdb-')
try {
  copyFileSync(join(import.meta.dirname, 'main.c'), join(work, 'main.c'))
  fetchInput(process.env.DUCKDB_HEADER, 'https://raw.githubusercontent.com/duckdb/duckdb/v1.4.4/src/include/duckdb.h',
    'duckdb.h', 'cbe6a827284375c5a646b8f27dbd3a00808ce8738b5bbb49c190cb1e08540281')
  if (mode === '--test-native') {
    await testNative()
    console.log('DuckDB native adapter checks passed')
  } else {
    const name = await compile()
    const file = join(work, name)
    copyFileSync(file, join(artifacts, name))
    console.log(sha256(readFileSync(file)), name)
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

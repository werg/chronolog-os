// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const rows = [{ id: 'red', n: 3 }, { id: 'blue', n: 1 }, { id: 'red', n: 2 }]
export const fixtures = {
  'in.csv': Buffer.from('id,n\nred,3\nblue,1\nred,2\n'),
  'in.json': Buffer.from(JSON.stringify(rows)),
  'in.ndjson': Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n'),
  // DuckDB v1.4.4 COPY of these rows with VARCHAR and INTEGER columns, uncompressed.
  'in.parquet': Buffer.from('UEFSMRUAFTgVOCwVBhUAFQYVBgAAAgAAAAYBAwAAAHJlZAQAAABibHVlAwAAAHJlZBUAFSQVJCwVBhUAFQYVBgAAAgAAAAYBAwAAAAEAAAACAAAAFQIZPDUAGA1kdWNrZGJfc2NoZW1hFQQAFQwlAhgCaWQlAAAVAiUCGAFuJSIAFgYZHBksJgAcFQwZFQAZGAJpZBUAFgYWWhZaJgg8GANyZWQYBGJsdWUWACgDcmVkGARibHVlEREAAAAmABwVAhkVABkYAW4VABYGFkYWRiZiPBgEAwAAABgEAQAAABYAKAQDAAAAGAQBAAAAEREAAAAWoAEWBiYIFqABACgoRHVja0RCIHZlcnNpb24gdjEuNC40IChidWlsZCA2ZGRhYzgwMmZmKQDUAAAAUEFSMQ==', 'base64'),
}

export interface QueryResult {
  exitCode: number
  stdout: string
  stderr: string
}

export type QueryRunner = (args: string[], input: string) => QueryResult | Promise<QueryResult>

export async function checkQueries(dir: string, run: QueryRunner) {
  const check = async (args: string[], stdout: string, exit = 0, input = '') => {
    const result = await run(args, input)
    assert.equal(result.exitCode, exit, JSON.stringify(result).slice(0, 700))
    assert.equal(result.stdout, stdout)
    if (exit) assert.ok(result.stderr)
  }
  await check(['--version'], 'v1.4.4\n')
  const reads = Object.keys(fixtures).map(name => "SELECT * FROM '" + dir + '/' + name + "'")
  const sql = 'SELECT id, sum(n) AS total FROM (' + reads.join(' UNION ALL ') + ') GROUP BY id ORDER BY id'
  await check(['-csv', '-c', sql], 'id,total\nblue,4\nred,20\n')
  await check(['-noheader'], '4.25,"x,y","x""y","[1, 2]",,""\n', 0,
    "SELECT 4.25,'x,y','x\"y',[1,2],NULL,'';")
  await check(['-c', 'SELECT 1 AS x WHERE FALSE'], 'x\n')
  await check(['-c', 'SELECT 1; SELECT 2'], '', 1)
  await check(['-c', "SELECT * FROM read_csv('/outside/no.csv')"], '', 1)
  await check(['-c', 'SELECT chr(0)'], '', 1)
  await check(['-c', "SELECT repeat('x',4194304)"], '', 1)
  await check(['-c'], '', 2)
  await check([], '', 2, 'SELECT 1\0')
}

export async function checkWasi(bytes: Uint8Array, { jetRegistry }: { jetRegistry?: Parameters<(typeof import('@chronolog/peer-session/kernel'))['executeWasiProcV3']>[0]['jetRegistry'] } = {}) {
  const { ContentAddressedStore, MemoryBytesStore, WASI_PROC_V3_DESCRIPTOR_FORMAT, casRef, putBlobDag,
    executeWasiProcV3, instrumentWasmModule, lowerWasmExceptions } = await import('@chronolog/peer-session/kernel')
  const { putWasiToolPackage } = await import('../../wasm-os/src/registry.ts')
  const maxMemoryBytes = 256 * 1024 * 1024
  const module = new WebAssembly.Module(new Uint8Array(bytes))
  assert.ok(WebAssembly.Module.imports(module).every(i => i.module === 'wasi_snapshot_preview1' && i.kind === 'function'))
  assert.ok(WebAssembly.Module.exports(module).some(e => e.name === '_start' && e.kind === 'function'))
  assert.ok(WebAssembly.Module.exports(module).every(e => (e.kind as string) !== 'tag')) // `tag` (exception handling) is not in the DOM lib's ImportExportKind
  instrumentWasmModule(lowerWasmExceptions(bytes), { allowWasiImports: true, memoryMaxBytes: maxMemoryBytes })
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const pkg = await putWasiToolPackage(cas, { name: 'duckdb', wasmBytes: bytes })
  const shell = readFileSync(new URL('../../wasm-os/artifacts/chronolog-shell.wasm', import.meta.url))
  const program = casRef((await putBlobDag(cas, shell, 'public')).hash)
  const descriptor = ({ format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: 'wasi-proc-v3', program,
    packages: { duckdb: pkg.ref }, maxFuel: 5_000_000_000, maxMemoryBytes } satisfies Parameters<typeof executeWasiProcV3>[0]['descriptor'])
  // Exercise the package in the guest shell against an invocation-local /mnt overlay.
  const setup = Object.entries(fixtures).map(([name, data]) =>
    'printf %s ' + data.toString('base64') + ' | base64 -d > /mnt/' + name)
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
  await checkQueries('/mnt', async (args: string[], stdin: string) => {
    const cmd = [...setup, ['duckdb', ...args.map(quote)].join(' ')].join(' && ')
    const { output } = await executeWasiProcV3({ cas, descriptor, partition: 'public', context: {},
      ...(jetRegistry ? { jetRegistry } : {}),
      inputs: { args: ['sh', '-c', cmd], stdin, env: { PWD: '/mnt' } } })
    return output as unknown as QueryResult
  })
}

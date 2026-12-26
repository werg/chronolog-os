// SPDX-License-Identifier: MIT
// Prints which files of a packed source tree an evaluation reads (build-nix-eval.ts): `{ log }`, in
// order. `node:wasi` runs the module here, on the building machine; an OS runs it in its reducer.
import { closeSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WASI } from 'node:wasi'

const [wasm, tree, work] = process.argv.slice(2)
if (!wasm || !tree || !work) throw new Error('Usage: nix-trace-reads.ts <nix.wasm> <tree> <work>')
const stdout = openSync(join(work, 'out'), 'w')
const stderr = openSync(join(work, 'err'), 'w')
const wasi = new WASI({ version: 'preview1', args: ['nix', 'eval', '--no-eval-cache', '--json', '-f', '/mnt/usual.nix'],
  env: { PWD: '/mnt', NIX_TRACE_READS: '1' }, preopens: { '/pkg/nixpkgs': tree, '/mnt': work }, stdout, stderr, returnOnExit: true })
/** Node starts no programs of an OS: every call answers ENOSYS. */
const noPrograms = { posix_spawn: () => 52, waitpid: () => 52 }
const instance = await WebAssembly.instantiate(await WebAssembly.compile(new Uint8Array(readFileSync(wasm))), ({ ...wasi.getImportObject(), wasi_ext: noPrograms } as WebAssembly.Imports))
const exit = wasi.start(instance)
closeSync(stdout)
closeSync(stderr)
const lines = readFileSync(join(work, 'err'), 'utf8').split('\n')
if (exit !== 0) throw new Error(`NIX_TRACE_FAILED:${exit}\n${lines.filter(line => !line.startsWith('read ')).join('\n')}`)
console.log(JSON.stringify({ log: [...new Set(lines.filter(line => line.startsWith('read ')).map(line => line.slice(5)))] }))

// names.ts <llvm-nm> <sysroot> <builtins archive> <our C library> <Edge.js build> <out>: what a native addon takes from the program that loads it, as wasm-ld's
// options: Node-API, libuv, and all of libc and libc++, of which an addon brings none of its own (Chronolog's docs/WASI_DYNAMIC_LINKING.md).
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DYNAMIC_EXPORTS, exportNames } from '../nix-autoport/python/image.mjs'

const argv = process.argv.slice(2)
if (argv.length !== 6) throw new Error('usage: names.ts <llvm-nm> <sysroot> <builtins archive> <our C library> <Edge.js build> <out>')
const [nm, sysroot, builtins, posix, build, out] = argv as [string, string, string, string, string, string]
const defined = (files: readonly string[]): string[] => files.flatMap(file => execFileSync(nm, ['-A', '--defined-only', '-g', file], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n'))
const lib = join(sysroot, 'lib/wasm32-wasip1-threads')
const c = ['libc.a', 'libsetjmp.a', 'libwasi-emulated-process-clocks.a', 'libwasi-emulated-mman.a'].map(name => join(lib, name))
const cxx = ['libc++.a', 'libc++abi.a', 'libunwind.a'].map(name => join(lib, 'eh', name))
const system = exportNames(defined([...c, ...cxx, builtins, posix]), posix).names
const own = execFileSync('find', [build, '-name', '*.a'], { encoding: 'utf8' }).split('\n').filter(Boolean)
const api = exportNames(defined(own), null).names.filter(name => /^(?:napi_|node_api_|uv_)/u.test(name))
const names = [...new Set([...DYNAMIC_EXPORTS, '__cpp_exception', '__c_longjmp', ...system, ...api])].filter(name => name !== '__indirect_function_table' && name !== 'memory' && !/^(?:dl(?:open|sym|close|error)|_start|main|__main_void|__wasm_call_ctors|__wrap_.*)$/u.test(name))
writeFileSync(out, `--export-table\n--growable-table\n${names.map(name => `--export=${name}\n`).join('')}`)
console.log(`${names.length} names, ${api.length} of them Node-API and libuv`)

// SPDX-License-Identifier: MIT
// node scripts/build-sqlite-wasi.ts [--check] with Zig 0.14.1, curl and unzip.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..', 'packages/wasm-os')
const cache = resolve(root, 'target/sqlite')
const family = 'sqlite-amalgamation-3550000'
const zip = resolve(cache, family + '.zip')
// SQLite's published SHA3-256 for 3.55.0 at https://www.sqlite.org/download.html
const digest = 'd1ae05ff834bde94ce8d795034d3727ea12fae09711b96703539ba580b824214'
const zig = process.env.ZIG || 'zig'
const check = process.argv.includes('--check')
const zigVer = execFileSync(zig, ['version'], { encoding: 'utf8' }).trim()
if (zigVer !== '0.14.1') throw new Error(`Expected Zig 0.14.1 (got ${zigVer})`)
mkdirSync(cache, { recursive: true })
if (!existsSync(zip)) execFileSync('curl', ['-fsSL', '--retry', '2', 'https://www.sqlite.org/2026/' + family + '.zip', '-o', zip])
if (createHash('sha3-256').update(readFileSync(zip)).digest('hex') !== digest) throw new Error('SQLite archive checksum mismatch')
execFileSync('unzip', ['-qo', zip, family + '/sqlite3.c', family + '/sqlite3.h', '-d', cache])
const src = resolve(cache, family)
execFileSync('patch', ['-d', src, '-p1', '-i', resolve(root, '../nix-autoport/patches/sqlite-fts5-locale.patch')], { stdio: 'inherit' })
const defines = [
  'SQLITE_OS_OTHER=1', 'SQLITE_THREADSAFE=0', 'SQLITE_TEMP_STORE=3',
  'SQLITE_OMIT_LOAD_EXTENSION', 'SQLITE_OMIT_WAL', 'SQLITE_OMIT_SHARED_CACHE',
  'SQLITE_ENABLE_FTS5', 'SQLITE_ENABLE_RTREE', 'SQLITE_ENABLE_MATH_FUNCTIONS',
  'SQLITE_DQS=0', 'SQLITE_MAX_LENGTH=8388608', 'SQLITE_MAX_SQL_LENGTH=1048576',
  'SQLITE_MAX_COLUMN=512', 'SQLITE_MAX_EXPR_DEPTH=100', 'SQLITE_MAX_PAGE_COUNT=2048',
]
const args = ['cc', '-target', 'wasm32-wasi', '-O2', '-DNDEBUG', ...defines.map(d => '-D' + d), '-I', src]
const obj = resolve(cache, 'sqlite3.o')
const tmp = resolve(cache, 'sqlite3.wasm')
const output = resolve(root, '../wasm-os-tools/artifacts/sqlite3.wasm')
execFileSync(zig, [...args, '-c', resolve(src, 'sqlite3.c'), '-o', obj], { stdio: 'inherit' })
execFileSync(zig, [...args, '-s', obj, resolve(root, 'crates/chronolog-sqlite/main.c'), resolve(root, '../nix-autoport/start-directory.c'), '-o', tmp], { stdio: 'inherit' })
const bytes = readFileSync(tmp)
if (!WebAssembly.validate(bytes)) throw new Error('Invalid WASI artifact')
if (check) {
  if (!readFileSync(output).equals(bytes)) throw new Error('SQLite artifact mismatch')
} else {
  mkdirSync(resolve(root, '../wasm-os-tools/artifacts'), { recursive: true })
  copyFileSync(tmp, output)
  chmodSync(output, 0o755)
}
console.log(createHash('sha256').update(bytes).digest('hex') + '  sqlite3.wasm')

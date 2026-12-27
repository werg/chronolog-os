// SPDX-License-Identifier: MIT
// Rebuild with Zig 0.14.1, curl and tar. No npm install scripts or native addons.
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = resolve(import.meta.dirname, '../packages/wasm-os')
const crate = resolve(root, 'crates/chronolog-tree-sitter')
const cache = resolve(root, 'target/tree-sitter')
const pinned: Record<string, { version: string, integrity: string }> = JSON.parse(readFileSync(resolve(crate, 'sources.json'), 'utf8'))
const zig = process.env.ZIG || 'zig'
if (execFileSync(zig, ['version'], { encoding: 'utf8' }).trim() !== '0.14.1') throw new Error('Expected Zig 0.14.1')
mkdirSync(cache, { recursive: true })
const runtime = resolve(cache, 'tree-sitter/vendor/tree-sitter/lib')
const args = ['cc', '-target', 'wasm32-wasi', '-O2', '-DNDEBUG', '-D_DEFAULT_SOURCE', '-include', 'time.h']
const objects = await Promise.all(Object.entries(pinned).map(async ([name, { version, integrity }]) => {
  const file = name + '-' + version + '.tgz'
  const path = resolve(cache, file)
  if (!existsSync(path)) {
    await run('curl', ['-fsSL', '--retry', '2', 'https://registry.npmjs.org/' + name + '/-/' + file, '-o', path + '.tmp'])
    renameSync(path + '.tmp', path)
  }
  const digest = createHash('sha512').update(readFileSync(path)).digest('base64')
  if ('sha512-' + digest !== integrity) throw new Error('Checksum mismatch for ' + name)
  const dir = resolve(cache, name)
  mkdirSync(dir, { recursive: true })
  const core = name === 'tree-sitter'
  const ts = name === 'tree-sitter-typescript'
  const members = core ? ['package/vendor/tree-sitter/lib']
    : ts ? ['package/typescript/src', 'package/common/scanner.h'] : ['package/src']
  await run('tar', ['-xzf', path, '--strip-components=1', '-C', dir, ...members])
  const src = core ? resolve(runtime, 'src') : resolve(dir, ts ? 'typescript/src' : 'src')
  const includes = core ? ['-I', resolve(runtime, 'include')] : []
  const files = core ? ['lib'] : ['parser', 'scanner'].filter(id => existsSync(resolve(src, id + '.c')))
  return Promise.all(files.map(async id => {
    const obj = resolve(cache, name + '-' + id + '.o')
    await run(zig, [...args, ...includes, '-I', src, '-c', resolve(src, id + '.c'), '-o', obj])
    return obj
  }))
}))
const tmp = resolve(cache, 'tree-sitter.wasm')
execFileSync(zig, [...args, '-s', '-I', resolve(runtime, 'include'), resolve(crate, 'main.c'), resolve(crate, '../../../nix-autoport/start-directory.c'), ...objects.flat(), '-o', tmp], { stdio: 'inherit' })
const bytes = readFileSync(tmp)
if (!WebAssembly.validate(bytes)) throw new Error('Invalid Wasm module')
const dest = resolve(root, '../wasm-os-tools/artifacts/tree-sitter.wasm')
if (process.argv.includes('--check')) {
  if (!bytes.equals(readFileSync(dest))) throw new Error('Tree-sitter artifact mismatch')
} else {
  mkdirSync(resolve(root, '../wasm-os-tools/artifacts'), { recursive: true })
  copyFileSync(tmp, dest)
  chmodSync(dest, 0o755)
}
console.log(createHash('sha256').update(bytes).digest('hex') + '  tree-sitter.wasm')

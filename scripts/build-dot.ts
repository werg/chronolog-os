// SPDX-License-Identifier: MIT
// Adapt the pinned Graphviz C ABI to a standalone stdin -> SVG WASI command.
// No JavaScript imports, Python interpreter or native graphviz on the guest.
import binaryen from 'binaryen'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { ownedTempDir } from './owned-temp-dir.ts'

const url = 'https://github.com/pablormier/wasi-graphviz/releases/download/v0.1.7/graphviz.wasm'
const hash = '8669ed553e371ca1e5c0f20864235d8998493f3a7182e8d0efd36f12e614d352'
function loadEngine(args: string[]): Buffer {
  if (args[0] === '--from-source') {
    const [, graphvizSrc, wasiSrc] = args
    if (args.length !== 3 || !graphvizSrc || !wasiSrc) throw new Error('Expected Graphviz and wasi-graphviz source archives')
    const script = fileURLToPath(new URL('../packages/specialty/graphviz.py', import.meta.url))
    const dir = ownedTempDir('chronolog-graphviz-')
    try {
      execFileSync('python3', [script, graphvizSrc, wasiSrc, dir], { stdio: 'inherit' })
      return readFileSync(join(dir, 'graphviz.wasm'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  if (args.length > 1) throw new Error('Expected a single pinned Graphviz module')
  const bytes = args[0] !== undefined ? readFileSync(args[0]) :
    execFileSync('curl', ['--fail', '--location', '--retry', '3', '--max-time', '90', url], { maxBuffer: 1024 * 1024 })
  if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('GRAPHVIZ_HASH_MISMATCH')
  return bytes
}
const bytes = loadEngine(process.argv.slice(2))
const mod = binaryen.readBinary(bytes)
mod.setFeatures(binaryen.Features.All)
const { i32, local } = mod
const { i32: type, none } = binaryen
const n = i32.const
const get = (i: number) => local.get(i, type)
const address = (off: number) => i32.add(get(0), n(off))
const symbol = (name: string) => binaryen.getExportInfo(mod.getExport(name)).value
const imports: Record<string, string> = {}
for (let i = 0; i < mod.getNumFunctions(); i++) {
  const fn = binaryen.getFunctionInfo(mod.getFunctionByIndex(i))
  if (fn.module === 'wasi_snapshot_preview1' && fn.base) imports[fn.base] = fn.name
}
const reqImport = (name: string): string => {
  const fn = imports[name]
  if (!fn) throw new Error(`Missing WASI import: ${name}`)
  return fn
}
const check = (cond: binaryen.ExpressionRef) => mod.if(cond, mod.call(reqImport('proc_exit'), [n(1)], none))
const load = (off: number) => i32.load(off, 4, get(0))
const store = (off: number, val: binaryen.ExpressionRef) => i32.store(off, 4, get(0), val)
const io = (name: string, fd: number) => check(mod.call(reqImport(name), [n(fd), get(0), n(1), address(8)], type))
const cap = 1024 * 1024
// [iovec, count, format, engine, render length, input bytes, trailing NUL]
mod.addFunction('dot_main', none, none, [type, type], mod.block(null, [
  local.set(0, mod.call(symbol('malloc'), [n(cap + 25)], type)),
  check(i32.eqz(get(0))),
  mod.block('eof', [
    mod.loop('read', mod.block(null, [
      store(0, i32.add(address(24), get(1))), store(4, i32.sub(n(cap + 1), get(1))),
      io('fd_read', 0), mod.br('eof', i32.eqz(load(8))),
      local.set(1, i32.add(get(1), load(8))),
      check(i32.gt_u(get(1), n(cap))), mod.br('read'),
    ])),
  ]),
  i32.store8(0, 1, i32.add(address(24), get(1)), n(0)),
  store(12, n(0x677673)), store(16, n(0x746f64)),
  store(0, mod.call(symbol('graphviz_render'), [address(24), address(12), address(16), address(20)], type)),
  check(i32.eqz(load(0))), store(4, load(20)),
  mod.loop('write', mod.block(null, [
    io('fd_write', 1), check(i32.eqz(load(8))),
    store(0, i32.add(load(0), load(8))), store(4, i32.sub(load(4), load(8))),
    mod.br('write', load(4)),
  ])),
]))
mod.removeExport('_start')
mod.addFunctionExport('dot_main', '_start')
if (!mod.validate()) throw new Error('GRAPHVIZ_WRAPPER_INVALID')
const result = mod.emitBinary()
mod.dispose()
const dir = new URL('../packages/specialty/artifacts/', import.meta.url)
mkdirSync(dir, { recursive: true })
execFileSync('python3', [fileURLToPath(new URL('./package_notices.py', import.meta.url)), 'dot'])
writeFileSync(new URL('dot.wasm', dir), result)
console.log(createHash('sha256').update(result).digest('hex') + '  dot.wasm')

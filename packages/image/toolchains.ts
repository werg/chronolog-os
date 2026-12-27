// SPDX-License-Identifier: MIT
// What the image has of its toolchains: the files of a build, whole or not at all, and the index that names each by its digest.
// packages/wasm-os/src/{clang,rust,node}-image.ts make packages of them.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { BUN_IMAGE_FORMAT, BUN_LIMITS, BUN_PROGRAM, bunImageIndex } from '../wasm-os/src/bun-image.ts'
import { CLANG_IMAGE_FORMAT, CLANG_LIMITS } from '../wasm-os/src/clang-image.ts'
import { NODE_IMAGE_FORMAT, NODE_LIMITS, NODE_PROGRAM, nodeImageIndex } from '../wasm-os/src/node-image.ts'
import { RUST_IMAGE_FORMAT, RUST_LIMITS } from '../wasm-os/src/rust-image.ts'

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const bytesOf = (path: string) => new Uint8Array(readFileSync(path))
const walk = (path: string): string[] => statSync(path).isDirectory() ? readdirSync(path).sort().flatMap(name => walk(join(path, name))) : [path]
const digests = (files: Map<string, Uint8Array>) => Object.fromEntries([...files].map(([path, bytes]) => [path, sha256(bytes)]))

/** `tree` has bin/, lib/ and `<name>.json`, which says what it was made of. */
function toolchain(name: string, tree: string, needs: readonly string[]) {
  const files = new Map<string, Uint8Array>()
  for (const path of walk(tree)) {
    const rel = relative(tree, path)
    if (rel === `${name}.json`) continue
    if (!/^(?:bin|lib)\//u.test(rel)) throw new Error(`TOOLCHAIN_UNEXPECTED_FILE:${name}:${rel}`)
    files.set(rel, bytesOf(path))
  }
  const lacks = needs.find(path => !files.has(path))
  if (lacks !== undefined) throw new Error(`TOOLCHAIN_FILE_MISSING:${name}:${lacks}`)
  return { made: JSON.parse(readFileSync(join(tree, `${name}.json`), 'utf8')) as Record<string, string>, files }
}

/** Clang, LLD and binutils as one program, the driver, and the sysroot of wasi-sdk (`autoport.clang.tree`). */
export function clangImage(tree: string) {
  const { made: { llvm, rev, wasiSdk }, files } = toolchain('clang', tree, ['bin/llvm.wasm', 'bin/cc.wasm', 'lib/sysroot/lib/wasm32-wasip1-threads/libc.a', 'lib/THIRD_PARTY_NOTICES.txt'])
  return { index: { format: CLANG_IMAGE_FORMAT, llvm, rev, wasiSdk, dir: 'clang', limits: CLANG_LIMITS, files: digests(files) }, files }
}

/** mrustc and the compiled standard library of Rust (`autoport.rust.tree`). */
export function rustImage(tree: string) {
  const crates = ['core', 'alloc', 'std', 'test', 'proc_macro'].flatMap(crate => [`lib/lib${crate}.rlib.hir`, `lib/lib${crate}.rlib.a`])
  const { made: { rustc, mrustcRev, wasiSdk }, files } = toolchain('rust', tree, ['bin/mrustc.wasm', ...crates, 'lib/THIRD_PARTY_NOTICES.txt'])
  return { index: { format: RUST_IMAGE_FORMAT, rustc, mrustcRev, wasiSdk, dir: 'rust', limits: RUST_LIMITS, files: digests(files) }, files }
}

/** The parts of data/ that the package has: a build's folder may hold more. */
const NODE_PARTS = ['icu', 'include', 'node-lib', 'node-lib.qjsb', 'node-lib.qjsb.index', 'npm', 'programs']

/** Node.js and npm (`nodejs`): build/edge and data/. */
export function nodeImage(from: string) {
  const files = new Map([[NODE_PROGRAM, bytesOf(join(from, 'build/edge'))]])
  for (const part of NODE_PARTS) for (const path of walk(join(from, 'data', part))) files.set(`lib/${relative(join(from, 'data'), path)}`, bytesOf(path))
  const text = (path: string) => Buffer.from(files.get(path) ?? []).toString('utf8')
  const header = text('lib/include/node/node_version.h')
  const version = ['MAJOR', 'MINOR', 'PATCH'].map(part => new RegExp(`#define NODE_${part}_VERSION (\\d+)`, 'u').exec(header)?.[1]).join('.')
  // Such a program differs on another machine
  if (Buffer.from(files.get(NODE_PROGRAM)!).includes(resolve(from))) throw new Error(`NODE_IMAGE_BUILD_PATH: the program has the path ${resolve(from)} in it`)
  const sorted = new Map([...files].sort(([a], [b]) => a < b ? -1 : 1))
  return { index: nodeImageIndex({ format: NODE_IMAGE_FORMAT, node: version, npm: (JSON.parse(text('lib/npm/package.json')) as { version: string }).version, dir: 'node', limits: NODE_LIMITS,
    files: digests(sorted) }), files }
}

/** Bun (`bun.program`). */
export function bunImage(from: string, version = '1.5.0') {
  const files = new Map([[BUN_PROGRAM, bytesOf(join(from, 'bun.wasm'))]])
  return {
    index: bunImageIndex({
      format: BUN_IMAGE_FORMAT,
      bun: version,
      dir: 'bun',
      limits: BUN_LIMITS,
      files: digests(files),
    }),
    files,
  }
}

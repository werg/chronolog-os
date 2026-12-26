#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Pack the OS's Rust 1.90.0 toolchain (packages/nix-autoport/rust-toolchain) into the image:
//   node scripts/build-rust-image.ts [--from <tree>] [--check]
// <tree> is `nix build --no-link --print-out-paths .#autoport.rust.tree` (built when --from is
// not given): bin/mrustc.wasm and lib/ (precompiled Rust 1.90.0 wasm32-wasip1 stdlib sysroot).
// Writes packages/nix-autoport/artifacts/rust/ and packages/nix-autoport/rust.json, which
// rustImagePackages (packages/wasm-os/src/rust-image.ts) turns into /pkg/mrustc.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { RUST_IMAGE_FORMAT, RUST_LIMITS } from '../packages/wasm-os/src/rust-image.ts'

const repo = resolve(import.meta.dirname, '..')
const root = join(repo, 'packages/nix-autoport')
const DIR = 'rust'

function walk(dir: string): string[] {
  return readdirSync(dir).sort().flatMap((name): string[] => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

interface ImageIndex {
  format?: string
  rustc?: string
  mrustcRev?: string
  wasiSdk?: string
  dir?: string
  limits?: unknown
  files?: Record<string, string>
  [key: string]: unknown
}

/** The index and files of the Rust toolchain in `tree`. */
export function buildRustImage(tree: string) {
  const meta = JSON.parse(readFileSync(join(tree, 'rust.json'), 'utf8')) as { rustc: string; mrustcRev: string; wasiSdk: string }
  const files = new Map<string, Uint8Array>()
  for (const path of walk(tree)) {
    const rel = relative(tree, path)
    if (rel === 'rust.json') continue
    if (!rel.startsWith('bin/') && !rel.startsWith('lib/')) throw new Error(`RUST_IMAGE_UNEXPECTED_FILE:${rel}`)
    files.set(rel, new Uint8Array(readFileSync(path)))
  }
  for (const entry of [
    'bin/mrustc.wasm',
    'lib/libcore.rlib.hir',
    'lib/libcore.rlib.a',
    'lib/liballoc.rlib.hir',
    'lib/liballoc.rlib.a',
    'lib/libstd.rlib.hir',
    'lib/libstd.rlib.a',
    'lib/libtest.rlib.hir',
    'lib/libtest.rlib.a',
    'lib/libproc_macro.rlib.hir',
    'lib/libproc_macro.rlib.a',
    'lib/THIRD_PARTY_NOTICES.txt',
  ]) {
    if (!files.has(entry)) throw new Error(`RUST_IMAGE_FILE_MISSING:${entry}`)
  }
  const index = {
    format: RUST_IMAGE_FORMAT,
    rustc: meta.rustc,
    mrustcRev: meta.mrustcRev,
    wasiSdk: meta.wasiSdk,
    dir: DIR,
    limits: RUST_LIMITS,
    files: Object.fromEntries([...files].map(([path, bytes]) => [path, sha256(bytes)])),
  }
  return { index, files }
}

export function firstIndexDifference(committed: ImageIndex, rebuilt: ImageIndex) {
  for (const key of new Set([...Object.keys(committed), ...Object.keys(rebuilt)])) {
    if (key === 'files') continue
    const [a, b] = [JSON.stringify(committed[key]), JSON.stringify(rebuilt[key])]
    if (a !== b) return `${key} committed=${a} rebuilt=${b}`
  }
  const [a, b] = [committed.files ?? {}, rebuilt.files ?? {}]
  const paths = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
  const path = paths.find(p => a[p] !== b[p])
  if (path !== undefined) return `files/${path} committed=${a[path] ?? 'absent'} rebuilt=${b[path] ?? 'absent'}`
  return 'formatting'
}

async function main() {
  const { values } = parseArgs({ options: { from: { type: 'string' }, check: { type: 'boolean', default: false } } })
  const tree = values.from ? resolve(values.from)
    : execFileSync('nix', ['build', '--no-link', '--print-out-paths', '.#autoport.rust.tree'], { cwd: repo, encoding: 'utf8' }).trim()
  const started = Date.now()
  const { index, files } = buildRustImage(tree)
  const bytes = [...files.values()].reduce((n, b) => n + b.length, 0)
  console.log(`rust ${index.rustc} (mrustc ${index.mrustcRev.slice(0, 12)}, wasi-sdk ${index.wasiSdk}): ${files.size} files, ${(bytes / 2 ** 20).toFixed(1)} MiB in ${Date.now() - started} ms`)
  const text = JSON.stringify(index, null, 1) + '\n'
  const out = join(root, 'artifacts', DIR)
  if (values.check) {
    const committed = readFileSync(join(root, 'rust.json'), 'utf8')
    if (committed !== text) throw new Error('RUST_IMAGE_INDEX_DRIFT:' + firstIndexDifference(JSON.parse(committed), index))
    const extra = walk(out).map((path: string) => relative(out, path)).filter((path: string) => !files.has(path))
    if (extra.length) throw new Error(`RUST_IMAGE_EXTRA_FILE:${extra[0]}`)
    for (const [path, data] of files) {
      if (!readFileSync(join(out, path)).equals(Buffer.from(data))) throw new Error(`RUST_IMAGE_FILE_DRIFT:${path}`)
    }
    console.log('rust image matches')
    return
  }
  rmSync(out, { recursive: true, force: true })
  for (const [path, data] of files) {
    mkdirSync(dirname(join(out, path)), { recursive: true })
    writeFileSync(join(out, path), data)
  }
  writeFileSync(join(root, 'rust.json'), text)
}

if (process.argv[1] === import.meta.filename) await main()

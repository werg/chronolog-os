#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Pack the OS's C/C++ toolchain (packages/nix-autoport/clang) into the image package:
//   node scripts/build-clang-image.ts [--from <tree>] [--check]
// <tree> is `nix build --print-out-paths .#autoport.clang.tree` (built when --from is not given):
// bin/llvm.wasm (Clang, LLD and binutils as one program), bin/cc.wasm (the gcc-style driver) and
// lib/ (wasi-sdk 34's sysroot, Clang's resource headers and builtins, libchronolog-posix). Writes
// packages/nix-autoport/artifacts/clang/ and packages/nix-autoport/clang.json, which
// clangImagePackages (packages/wasm-os/src/clang-image.ts) turns into /pkg commands.
// `--check` rebuilds the index from <tree> and fails on any difference from the committed files.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { CLANG_IMAGE_FORMAT, CLANG_LIMITS } from '../packages/wasm-os/src/clang-image.ts'

const repo = resolve(import.meta.dirname, '..')
const root = join(repo, 'packages/nix-autoport')
const DIR = 'clang'

function walk(dir: string): string[] {
  return readdirSync(dir).sort().flatMap((name): string[] => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

interface ImageIndex {
  format?: string
  llvm?: string
  rev?: string
  wasiSdk?: string
  dir?: string
  limits?: unknown
  files?: Record<string, string>
  [key: string]: unknown
}

/** The index and files of the toolchain in `tree`. */
export function buildClangImage(tree: string) {
  const meta = JSON.parse(readFileSync(join(tree, 'clang.json'), 'utf8')) as { llvm: string; rev: string; wasiSdk: string }
  const files = new Map<string, Uint8Array>()
  for (const path of walk(tree)) {
    const rel = relative(tree, path)
    if (rel === 'clang.json') continue
    if (!rel.startsWith('bin/') && !rel.startsWith('lib/')) throw new Error(`CLANG_IMAGE_UNEXPECTED_FILE:${rel}`)
    files.set(rel, new Uint8Array(readFileSync(path)))
  }
  for (const entry of ['bin/llvm.wasm', 'bin/cc.wasm', 'lib/sysroot/lib/wasm32-wasip1-threads/libc.a', 'lib/THIRD_PARTY_NOTICES.txt']) {
    if (!files.has(entry)) throw new Error(`CLANG_IMAGE_FILE_MISSING:${entry}`)
  }
  const index = {
    format: CLANG_IMAGE_FORMAT,
    llvm: meta.llvm,
    rev: meta.rev,
    wasiSdk: meta.wasiSdk,
    dir: DIR,
    limits: CLANG_LIMITS,
    files: Object.fromEntries([...files].map(([path, bytes]) => [path, sha256(bytes)])),
  }
  return { index, files }
}

/** The first field or file whose committed and rebuilt values differ, with both, for the CI log. */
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
    : execFileSync('nix', ['build', '--no-link', '--print-out-paths', '.#autoport.clang.tree'], { cwd: repo, encoding: 'utf8' }).trim()
  const started = Date.now()
  const { index, files } = buildClangImage(tree)
  const bytes = [...files.values()].reduce((n, b) => n + b.length, 0)
  console.log(`clang ${index.llvm} (wasi-sdk ${index.wasiSdk}): ${files.size} files, ${(bytes / 2 ** 20).toFixed(1)} MiB in ${Date.now() - started} ms`)
  const text = JSON.stringify(index, null, 1) + '\n'
  const out = join(root, 'artifacts', DIR)
  if (values.check) {
    const committed = readFileSync(join(root, 'clang.json'), 'utf8')
    if (committed !== text) throw new Error('CLANG_IMAGE_INDEX_DRIFT:' + firstIndexDifference(JSON.parse(committed), index))
    const extra = walk(out).map((path: string) => relative(out, path)).filter((path: string) => !files.has(path))
    if (extra.length) throw new Error(`CLANG_IMAGE_EXTRA_FILE:${extra[0]}`)
    for (const [path, data] of files) {
      if (!readFileSync(join(out, path)).equals(Buffer.from(data))) throw new Error(`CLANG_IMAGE_FILE_DRIFT:${path}`)
    }
    console.log('clang image matches')
    return
  }
  rmSync(out, { recursive: true, force: true })
  for (const [path, data] of files) {
    mkdirSync(dirname(join(out, path)), { recursive: true })
    writeFileSync(join(out, path), data)
  }
  writeFileSync(join(root, 'clang.json'), text)
}

if (process.argv[1] === import.meta.filename) await main()

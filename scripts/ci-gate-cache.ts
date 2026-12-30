#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Cryptographic input-hash verdict cache for Chronolog OS CI jobs (`rust`, `packages`,
// `portable-1..4`, `clang`, `python`, `models`).
//
//   node scripts/ci-gate-cache.ts key <gate> [--extra K=V ...]
//   node scripts/ci-gate-cache.ts check <gate> <verdict.json> [--extra K=V ...]
//   node scripts/ci-gate-cache.ts write <gate> <verdict.json> [--commit SHA] [--extra K=V ...]
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
export const CACHE_VERSION = 'chronolog-os-gate-v1'
export const DEFAULT_MAX_AGE_DAYS = 7

const IGNORED = new Set(['node_modules', '.git', '.cache', 'target', 'dist', 'artifacts-tmp'])

const SHARED_OS_INPUTS = [
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.browser.json',
  'tsconfig.strict.json',
  'packages/image/image.json',
  'packages/image/commands.ts',
  'packages/image/program.ts',
  'packages/wasm-os/src',
  'packages/wasm-os/artifacts',
  'packages/wasm-os/package.json',
  'packages/wasm-os-tools/artifacts',
  'packages/wasm-os-tools/package.json',
  'packages/wasm-os-apps',
  'scripts/test-strict.ts',
  'scripts/ci-gate-cache.ts',
  '.github/workflows/checks.yml',
] as const

export const GATES: Readonly<Record<string, readonly string[]>> = {
  rust: [
    'rust-toolchain.toml',
    'packages/wasm-os/Cargo.toml',
    'packages/wasm-os/Cargo.lock',
    'packages/wasm-os/crates',
    'scripts/ci-gate-cache.ts',
    '.github/workflows/checks.yml',
  ],
  packages: [
    ...SHARED_OS_INPUTS,
    'packages/nix-autoport/package.json',
    'scripts/check-wasm-os-package.ts',
    'scripts/build-types.ts',
  ],
  'portable-1': [...SHARED_OS_INPUTS, 'tests'],
  'portable-2': [...SHARED_OS_INPUTS, 'tests'],
  'portable-3': [...SHARED_OS_INPUTS, 'tests'],
  'portable-4': [...SHARED_OS_INPUTS, 'tests'],
  clang: [...SHARED_OS_INPUTS, 'packages/nix-autoport/clang', 'packages/wasi-posix', 'tests'],
  python: [...SHARED_OS_INPUTS, 'packages/nix-autoport/python', 'tests'],
  models: [...SHARED_OS_INPUTS, 'verification', 'scripts/verify-models.ts', 'scripts/desktop-apps/chess.ts', 'tests'],
}

export interface GateVerdict {
  format: typeof CACHE_VERSION
  gate: string
  digest: string
  commit: string
  recordedAt: string
}

export function hashGateInputs(
  gate: string,
  { base = root, extra = {} }: { base?: string; extra?: Record<string, string> } = {},
): { digest: string; key: string; fileCount: number } {
  const inputs = GATES[gate]
  if (!inputs) throw new Error(`Unknown Chronolog OS gate "${gate}"`)
  const hash = createHash('sha256')
  hash.update(`${CACHE_VERSION}\0gate:${gate}\0`)
  for (const k of Object.keys(extra).sort()) hash.update(`extra:${k}=${extra[k]}\0`)
  const seen = new Set<string>()
  let fileCount = 0

  const walk = (abs: string): void => {
    const rel = relative(base, abs).split('\\').join('/')
    if (seen.has(rel)) return
    seen.add(rel)
    if (!existsSync(abs)) {
      hash.update(`missing:${rel}\0`)
      return
    }
    const stat = lstatSync(abs)
    if (stat.isSymbolicLink()) {
      hash.update(`link:${rel}->${readlinkSync(abs)}\0`)
      fileCount += 1
      return
    }
    if (stat.isDirectory()) {
      for (const name of readdirSync(abs).sort()) {
        if (IGNORED.has(name)) continue
        walk(join(abs, name))
      }
      return
    }
    const fileDigest = createHash('sha256').update(readFileSync(abs)).digest('hex')
    hash.update(`file:${rel}:${stat.mode & 0o111 ? '+x' : ''}:${fileDigest}\0`)
    fileCount += 1
  }

  for (const rel of [...inputs].sort()) walk(join(base, rel))
  const digest = hash.digest('hex')
  return { digest, key: `${CACHE_VERSION}-${gate}-${digest}`, fileCount }
}

export function checkVerdict(
  gate: string,
  verdictPath: string,
  {
    base = root,
    extra = {},
    full = process.env.CHRONOLOG_OS_TEST_CACHE_FULL === '1' || process.env.CHRONOLOG_OS_TEST_CACHE_FULL === 'true',
    maxAgeDays = Number(process.env.CHRONOLOG_OS_TEST_CACHE_MAX_AGE_DAYS || DEFAULT_MAX_AGE_DAYS),
    nowMs = Date.now(),
  }: { base?: string; extra?: Record<string, string>; full?: boolean; maxAgeDays?: number; nowMs?: number } = {},
): { hit: boolean; digest: string; key: string; fileCount: number; reason: string } {
  const { digest, key, fileCount } = hashGateInputs(gate, { base, extra })
  if (full) return { hit: false, digest, key, fileCount, reason: 'full run requested' }
  if (!existsSync(verdictPath)) return { hit: false, digest, key, fileCount, reason: 'no cached verdict' }
  try {
    const parsed = JSON.parse(readFileSync(verdictPath, 'utf8')) as GateVerdict
    if (parsed.format !== CACHE_VERSION || parsed.gate !== gate || parsed.digest !== digest) {
      return { hit: false, digest, key, fileCount, reason: 'digest mismatch' }
    }
    const ageMs = nowMs - Date.parse(parsed.recordedAt)
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > maxAgeDays * 86_400_000) {
      return { hit: false, digest, key, fileCount, reason: `older than ${maxAgeDays} days` }
    }
    return {
      hit: true,
      digest,
      key,
      fileCount,
      reason: `reused pass from ${parsed.commit.slice(0, 12)} (${parsed.recordedAt}, ${fileCount} inputs)`,
    }
  } catch {
    return { hit: false, digest, key, fileCount, reason: 'unreadable cached verdict' }
  }
}

export function writeVerdict(
  gate: string,
  verdictPath: string,
  { base = root, extra = {}, commit = process.env.GITHUB_SHA || 'local', now = new Date() }: {
    base?: string
    extra?: Record<string, string>
    commit?: string
    now?: Date
  } = {},
): GateVerdict {
  const { digest } = hashGateInputs(gate, { base, extra })
  const verdict: GateVerdict = { format: CACHE_VERSION, gate, digest, commit, recordedAt: now.toISOString() }
  mkdirSync(dirname(verdictPath), { recursive: true })
  writeFileSync(verdictPath, JSON.stringify(verdict, null, 2) + '\n')
  return verdict
}

function parseFlags(argv: string[]): { pos: string[]; extra: Record<string, string>; commit: string | undefined } {
  const pos: string[] = []
  const extra: Record<string, string> = {}
  let commit: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--extra') {
      const pair = argv[++i] ?? ''
      const eq = pair.indexOf('=')
      if (eq < 1) throw new Error('--extra requires KEY=VALUE')
      extra[pair.slice(0, eq)] = pair.slice(eq + 1)
    } else if (arg === '--commit') commit = argv[++i]
    else pos.push(arg)
  }
  return { pos, extra, commit }
}

function emitOutput(pairs: Record<string, string>): void {
  const text = Object.entries(pairs).map(([k, v]) => `${k}=${v}\n`).join('')
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text)
  else process.stdout.write(text)
}

function main(argv: string[]): number {
  const { pos, extra, commit } = parseFlags(argv)
  const [cmd, gate, verdictPath] = pos
  if (cmd === 'key' && gate) {
    const { key, digest, fileCount } = hashGateInputs(gate, { extra })
    emitOutput({ key, digest, files: String(fileCount) })
    console.log(`[ci-gate-cache] ${gate}: ${key} (${fileCount} inputs)`)
    return 0
  }
  if (cmd === 'check' && gate && verdictPath) {
    const res = checkVerdict(gate, resolve(verdictPath), { extra })
    emitOutput({ hit: String(res.hit), digest: res.digest, key: res.key })
    console.log(`[ci-gate-cache] ${gate}: ${res.hit ? 'HIT' : 'MISS'} — ${res.reason}`)
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- **${gate}**: ${res.hit ? 'reused cached pass' : 'running fresh'} (${res.reason})\n`)
    }
    return 0
  }
  if (cmd === 'write' && gate && verdictPath) {
    const verdict = writeVerdict(gate, resolve(verdictPath), { extra, ...(commit ? { commit } : {}) })
    console.log(`[ci-gate-cache] wrote ${gate} verdict (${verdict.digest.slice(0, 12)}) to ${verdictPath}`)
    return 0
  }
  throw new Error('usage: node scripts/ci-gate-cache.ts key|check|write <gate> [<verdict.json>]')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2))

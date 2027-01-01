#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Cryptographic input-hash verdict cache for Chronolog OS CI jobs (`rust`, `packages`,
// `portable-1..4`, `clang`, `python`, `models`).
//
//   node scripts/ci-gate-cache.ts key <gate> [--extra K=V ...]
//   node scripts/ci-gate-cache.ts check <gate> <verdict.json> [--extra K=V ...]
//   node scripts/ci-gate-cache.ts write <gate> <verdict.json> [--commit SHA] [--extra K=V ...]
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
export const CACHE_VERSION = 'chronolog-os-gate-v2'
export const DEFAULT_MAX_AGE_DAYS = 7

/**
 * What a gate's result depends on, as paths and folders of tracked files. `only`: nothing else. `except`: everything but these.
 * Tests import from all over the repository, so the gates of the OS name what cannot matter. A file that nobody thought of
 * then costs a run and never a stale pass.
 */
export type GateInputs = { readonly only: readonly string[] } | { readonly except: readonly string[] }

const OS: GateInputs = {
  except: [
    'docs',
    // The image has the programs made of these; packages/image/image.json, an input, names it
    'packages/bun',
    'packages/nodejs',
    '.github/actions/nix',
    '.github/actions/wasi-output',
    '.github/workflows/image.yml',
    '.github/workflows/nix-eval.yml',
    '.github/workflows/publish-wasm-os.yml',
    '.github/workflows/reproducible-wasi.yml',
    '.github/workflows/upstream.yml',
  ],
}

export const GATES: Readonly<Record<string, GateInputs>> = {
  rust: {
    only: [
      'rust-toolchain.toml',
      'package.json', // names the crates that are tested
      'packages/wasm-os/Cargo.toml',
      'packages/wasm-os/Cargo.lock',
      'packages/wasm-os/crates',
      'scripts/private-tmp.ts',
      'scripts/owned-temp-dir.ts',
      'scripts/ci-gate-cache.ts',
      '.github/workflows/checks.yml',
    ],
  },
  packages: OS,
  'portable-1': OS,
  'portable-2': OS,
  'portable-3': OS,
  'portable-4': OS,
  clang: OS,
  python: OS,
  models: OS,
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
  // Only what Git tracks: the verdict is written after the run, which fetches and builds files that the checkout lacked
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: base, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)
  const named = 'only' in inputs ? inputs.only : inputs.except
  const within = (file: string, path: string) => file === path || file.startsWith(path + '/')
  for (const path of named) if (!tracked.some(file => within(file, path))) throw new Error(`Gate "${gate}" names ${path}, which is not in Git`)
  const files = tracked.filter(file => named.some(path => within(file, path)) === ('only' in inputs)).sort()

  for (const rel of files) {
    const abs = join(base, rel)
    const stat = lstatSync(abs, { throwIfNoEntry: false })
    if (!stat) hash.update(`missing:${rel}\0`)
    else if (stat.isSymbolicLink()) hash.update(`link:${rel}->${readlinkSync(abs)}\0`)
    else {
      const fileDigest = createHash('sha256').update(readFileSync(abs)).digest('hex')
      hash.update(`file:${rel}:${stat.mode & 0o111 ? '+x' : ''}:${fileDigest}\0`)
    }
  }
  const digest = hash.digest('hex')
  return { digest, key: `${CACHE_VERSION}-${gate}-${digest}`, fileCount: files.length }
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

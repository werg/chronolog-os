#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The nixpkgs -> Chronolog OS package manager front end. Runs where Nix is (a developer machine or
// CI); pages install the signed results from a registry log.
//
//   node scripts/nix-autoport.ts check <attr>...                 eval-only verdicts (JSON)
//   node scripts/nix-autoport.ts convert <attr> [--target wasi|wasi-posix|rv64] [--rebuild] [--no-smoke]
//   node scripts/nix-autoport.ts coverage [--corpus file] [--target wasi|wasi-posix] [--jobs N] [--out file]
//   node scripts/nix-autoport.ts preinstall                    convert the curated list into the OS image
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { check, checkMany, VERDICTS } from '../packages/nix-autoport/check.ts'
import { REAL_USES } from '../packages/nix-autoport/real-uses.ts'
import { provenCommands } from '../packages/nix-autoport/run-real-uses.ts'
import { dataFiles, packageOutput } from '../packages/wasm-os/src/nix/convert.ts'
import type { BuildFailure, PackagedCommand } from '../packages/wasm-os/src/nix/convert.ts'
import { convertOne, pool, smokeRows } from '../packages/wasm-os/src/nix/pipeline.ts'
import type { ProgramLimits } from '../packages/wasm-os/src/shapes.ts'

const ROOT = resolve(import.meta.dirname, '..')
const AUTOPORT = join(ROOT, 'packages/nix-autoport')
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
/** The eval-only verdict first; a pinned target without a source scan goes straight to its build. */
const predicted = (scan: boolean, target: string | undefined = undefined) => !scan && target !== undefined ? null : async (attr: string) => {
  const report = await check(attr, { cwd: ROOT, scan })
  if (!report) throw new Error(`No check report for ${attr}`)
  return report
}

interface AutoportRow {
  attr: string
  verdict?: string
  target: string | null
  predicted?: { wasi?: { blockers?: { kind: string }[] } }
  build?: { ok: false; failure: BuildFailure; outPath?: string } | { ok: true; outPath: string; narHash?: string | null }
  built?: unknown
  validation?: { ok: boolean; errors: string[]; binaries: { bytes: number; errors: string[] }[] }
  smoke?: { pass: boolean; commands: Record<string, { tries: { firstLine?: string; reason?: string }[]; pass?: boolean }> }
  output?: { nixpkgsRev?: string; overlaySha256?: string; primary?: string; data?: { bytes?: number }; binaries?: { compatStubs?: string[] }[] | number; dropped?: unknown; storePaths?: unknown; compatStubs?: string[] }
  pkg?: unknown
}

function category(row: AutoportRow) {
  if (row.target === null) {
    const w = row.predicted?.wasi?.blockers?.[0]
    return w ? `predicted:${w.kind}` : 'predicted:other'
  }
  if (!row.build?.ok) return row.build?.failure.category ?? 'build'
  if (!row.validation?.ok) {
    const forbidden = row.validation?.binaries.flatMap(b => b.errors).join(' ').match(/import_forbidden:(\S+)/u)
    return forbidden ? `runtime-lacks:${forbidden[1]}` : 'validation'
  }
  if (!row.smoke?.pass) return 'smoke'
  return 'ok'
}

export function coverageTable(rows: readonly AutoportRow[]) {
  const lines = ['| attr | verdict | built | validated | smoke | category | detail |', '| --- | --- | --- | --- | --- | --- | --- |']
  for (const r of rows) {
    const detail = r.build?.ok === false ? `${r.build.failure.kind}: ${r.build.failure.detail ?? ''}${r.build.failure.dependency ? ` (in ${r.build.failure.dependency})` : ''}`
      : r.validation && !r.validation.ok ? JSON.stringify(r.validation.binaries.flatMap(b => b.errors)).slice(0, 120)
        : r.smoke ? (Object.entries(r.smoke.commands) as [string, { tries: { firstLine?: string, reason?: string }[] }][]).map(([n, s]) => `${n}: ${s.tries.at(-1)?.firstLine ?? s.tries.at(-1)?.reason ?? ''}`).join('; ').slice(0, 120)
          : r.target === null ? (r.predicted?.wasi?.blockers?.map(b => b.kind).join(', ') || '') : ''
    const mark = (v: boolean | undefined) => v === undefined ? '-' : v ? 'yes' : 'no'
    lines.push(`| ${r.attr} | ${r.verdict} | ${mark(r.build?.ok)} | ${mark(r.validation?.ok)} | ${mark(r.smoke?.pass)} | ${category(r)} | ${detail.replace(/\|/gu, '\\|').replace(/\n/gu, ' ')} |`)
  }
  return lines.join('\n') + '\n'
}

export function summarize(rows: readonly AutoportRow[]) {
  const count = (f: (r: AutoportRow) => unknown) => rows.filter(f).length
  const categories: Record<string, number> = {}
  for (const r of rows) categories[category(r)] = (categories[category(r)] ?? 0) + 1
  return {
    total: rows.length,
    predicted: Object.fromEntries(VERDICTS.map(v => [v, count(r => r.verdict === v)])),
    target: [...new Set(rows.map(r => r.target).filter(Boolean))].join(','),
    built: count(r => r.build?.ok),
    validated: count(r => r.validation?.ok),
    smokePass: count(r => r.smoke?.pass),
    categories,
  }
}

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    target: { type: 'string' }, rebuild: { type: 'boolean' }, 'no-smoke': { type: 'boolean' }, 'no-scan': { type: 'boolean' },
    corpus: { type: 'string', default: join(AUTOPORT, 'corpus.json') }, jobs: { type: 'string', default: '1' },
    out: { type: 'string' }, coverage: { type: 'string', default: join(ROOT, 'docs/data/nix-autoport-coverage.json') },
    'all-wasi': { type: 'boolean' },
  } })
  const [command, ...attrs] = positionals
  const log = (message: string) => process.stderr.write(`# ${message}\n`)
  if (command === 'check') {
    const out = await checkMany(attrs, { cwd: ROOT, scan: !values['no-scan'] })
    process.stdout.write(json(out.length === 1 ? out[0] : out))
  } else if (command === 'convert') {
    if (attrs.length < 1) throw new Error('usage: convert <attr>...')
    const rows = await pool(attrs, Number(values.jobs), attr =>
      convertOne(attr, { cwd: ROOT, target: values.target ?? null, rebuild: values.rebuild, predict: predicted(!values['no-scan'], values.target), log }))
    const wasmRows = rows.filter(r => r.validation?.ok && r.target !== 'rv64')
    const rv64Rows = rows.filter(r => r.validation?.ok && r.target === 'rv64')
    if (wasmRows.length && !values['no-smoke']) await smokeRows(wasmRows)
    if (rv64Rows.length) {
      const memCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
      for (const row of rv64Rows) {
        if (!row.build?.ok) throw new Error(`AUTOPORT_ROW_UNBUILT:${row.attr}`)
        row.pkg = await packageOutput(memCas, row.build.outPath, { build: row.built, validation: row.validation })
      }
    }
    for (const row of rows) delete row.built
    process.stdout.write(json(rows.length === 1 ? rows[0] : rows))
    if (rows.some(r => !r.validation?.ok)) process.exitCode = 1
  } else if (command === 'coverage') {
    const corpus = JSON.parse(readFileSync(values.corpus, 'utf8'))
    const list: string[] = attrs.length ? attrs : corpus.attrs
    const out = values.out ?? values.coverage
    mkdirSync(resolve(out, '..'), { recursive: true })
    // Rows land in a journal as they finish, so an interrupted run resumes where it stopped.
    const journal = out.replace(/\.json$/u, '.rows.jsonl')
    const done = new Map(existsSync(journal) ? readFileSync(journal, 'utf8').split('\n').filter(Boolean)
      .map(line => JSON.parse(line)).map(row => [row.attr, row]) : [])
    // Measure WASI for everything that evaluates, not just predicted passes, so predictions are
    // checked against builds.
    const rows = await pool(list, Number(values.jobs), async (attr, i) => {
      if (done.has(attr)) return { ...done.get(attr), built: done.get(attr).build }
      log(`[${i + 1}/${list.length}] ${attr}`)
      const row = await convertOne(attr, { cwd: ROOT, target: values.target ?? 'wasi', predict: predicted(true), log })
      if (row.build?.ok === false && row.build.failure.kind === 'eval' && !values['all-wasi']) row.target = null
      appendFileSync(journal, JSON.stringify({ ...row, built: undefined, output: row.output }) + '\n')
      return row
    })
    if (!values['no-smoke']) await smokeRows(rows)
    for (const r of rows) { delete r.built; delete r.pkg; if (r.output) r.output = { nixpkgsRev: r.output.nixpkgsRev, overlaySha256: r.output.overlaySha256, primary: r.output.primary, binaries: r.output.binaries.length, dropped: r.output.dropped, storePaths: r.output.storePaths, compatStubs: [...new Set(r.output.binaries.flatMap((b: { compatStubs?: string[] }) => b.compatStubs ?? []))] } }
    const recipe = rows.find(r => r.output)?.output ?? null
    const doc = { format: 'chronolog-autoport-coverage/v1', corpus: list.length, summary: summarize(rows),
      recipe: recipe && { nixpkgsRev: recipe.nixpkgsRev, overlaySha256: recipe.overlaySha256 }, rows }
    writeFileSync(out, json(doc))
    writeFileSync(out.replace(/\.json$/u, '.md'), `# nixpkgs -> ${values.target ?? 'wasi'} coverage\n\nGenerated by \`node scripts/nix-autoport.ts coverage\`. Summary: \`${JSON.stringify(doc.summary)}\`\n\n${coverageTable(rows)}`)
    process.stdout.write(json(doc.summary))
  } else if (command === 'preinstall') {
    await preinstall(Number(values.jobs))
  } else {
    process.stdout.write(readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter(l => l.startsWith('//   ')).join('\n') + '\n')
    if (command) process.exitCode = 2
  }
}

/** Copy a store tree as plain files (symlinks resolved), writable by the owner, executables 0755. */
function copyTree(from: string, to: string) {
  const st = statSync(from)
  if (st.isDirectory()) {
    mkdirSync(to, { recursive: true })
    for (const name of readdirSync(from)) copyTree(join(from, name), join(to, name))
  } else writeFileSync(to, readFileSync(from), { mode: st.mode & 0o111 ? 0o755 : 0o644 })
}

interface PreinstalledPackageEntry {
  attr: string
  target: string | null
  pname: string
  version: string
  primary: string | null
  narHash: string | null
  data: string[]
  commands: { name: string; sha256: string; bytes: number; aliasOf?: string; limits?: ProgramLimits }[]
  [key: string]: unknown
}

interface PreinstalledSkippedEntry {
  attr: string
  target: string | null
  reason: string | string[] | BuildFailure | { kind: string; detail: string }
}

// A partial rebuild may replace only one target. Derive each recipe from
// the output actually copied, and claim one overlay only for a uniform set.
export function preinstalledIndex(
  dir: string,
  { bytes, packages, skipped }: { bytes?: number; packages: PreinstalledPackageEntry[]; skipped?: PreinstalledSkippedEntry[] },
) {
  const overlays = new Set<string>()
  let nixpkgsRev: string | undefined
  const indexed = packages.map(entry => {
    const output = JSON.parse(readFileSync(join(dir, entry.attr, 'autoport.json'), 'utf8'))
    nixpkgsRev ??= output.nixpkgsRev
    if (output.format !== 'chronolog-autoport-output/v1' || output.nixpkgsRev !== nixpkgsRev ||
        !nixpkgsRev || !/^[0-9a-f]{40}$/u.test(nixpkgsRev) || !/^[0-9a-f]{64}$/u.test(output.overlaySha256) ||
        ['attr', 'target', 'pname', 'version', 'primary'].some(key => output[key] !== entry[key])) {
      throw new Error(`AUTOPORT_PREINSTALL_RECIPE:${entry.attr}`)
    }
    overlays.add(output.overlaySha256)
    const { commands, ...rest } = entry
    return { ...rest, overlaySha256: output.overlaySha256, commands }
  })
  return { format: 'chronolog-autoport-preinstalled/v1', bytes, nixpkgsRev,
    ...(overlays.size === 1 ? { overlaySha256: [...overlays][0] } : {}), packages: indexed, skipped }
}

/**
 * Copy the converted outputs of the curated list (packages/nix-autoport/preinstall.json) that
 * built, validated and passed their smoke run and their real uses (packages/nix-autoport/real-uses.ts)
 * into packages/nix-autoport/artifacts/<attr>/, in place of the packages the last index names, and
 * write the index the OS image reads (preinstalled.json).
 */
async function preinstall(jobsCount = 1) {
  const curated = JSON.parse(readFileSync(join(AUTOPORT, 'preinstall.json'), 'utf8')) as Record<string, string[]>
  const log = (message: string) => process.stderr.write(`# ${message}\n`)
  // Per-target lists, plain wasi first; an attribute appears in one list only (artifacts/<attr>).
  const jobs = ['wasi', 'wasi-posix'].flatMap(target => (curated[target] ?? []).map(attr => ({ attr, target })))
  const dup = jobs.find((j, i) => jobs.findIndex(k => k.attr === j.attr) !== i)
  if (dup) throw new Error(`AUTOPORT_PREINSTALL_DUPLICATE:${dup.attr}`)
  const useless = jobs.filter(j => !Object.hasOwn(REAL_USES, j.attr)).map(j => j.attr)
  if (useless.length) throw new Error(`AUTOPORT_PREINSTALL_NO_REAL_USE:${useless.join(',')}`)
  const rows = await pool(jobs, Math.max(1, jobsCount), ({ attr, target }, i) => { log(`[${i + 1}/${jobs.length}] ${target}.${attr}`); return convertOne(attr, { cwd: ROOT, target, log }) })
  await smokeRows(rows)
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const converted: { attr: string, commands: PackagedCommand[] }[] = []
  for (const { build, smoke } of rows) {
    if (!build?.ok || !smoke?.pass) continue
    const pkg = await packageOutput(cas, build.outPath, { build })
    converted.push({ attr: pkg.attr, commands: pkg.commands.filter(c => smoke.commands[c.name]?.pass !== false) })
  }
  const proven = await provenCommands(cas, converted, { report: r => log(`${r.ok ? 'PASS' : 'FAIL'} ${r.attr} ${r.does} ${r.detail}`) })
  // artifacts/ also holds Python, the compiler and the tool builds, which other scripts write
  const dir = join(AUTOPORT, 'artifacts')
  mkdirSync(dir, { recursive: true })
  const indexPath = join(AUTOPORT, 'preinstalled.json')
  const previous = existsSync(indexPath) ? (JSON.parse(readFileSync(indexPath, 'utf8')).packages as { attr: string }[]) : []
  for (const attr of new Set([...previous.map(p => p.attr), ...jobs.map(j => j.attr)])) rmSync(join(dir, attr), { recursive: true, force: true })
  const packages: { attr: string, target: string | null, pname: string, version: string, primary: string | null, narHash: string | null, data: string[], commands: { name: string, sha256: string, bytes: number, aliasOf?: string, limits?: ProgramLimits }[] }[] = []
  const skipped: { attr: string, target: string | null, reason: string | string[] | BuildFailure | { kind: string, detail: string } }[] = []
  let total = 0
  for (const row of rows) {
    const size = (row.validation?.binaries?.reduce((n, b) => n + b.bytes, 0) ?? 0) + (row.output?.data?.bytes ?? 0)
    const uses = proven.get(row.attr)
    if (uses?.failed.length) { skipped.push({ attr: row.attr, target: row.target, reason: { kind: 'real-use', detail: uses.failed.map(r => `${r.does}: ${r.detail}`).join('; ').slice(0, 600) } }); continue }
    if (!row.smoke?.pass) { skipped.push({ attr: row.attr, target: row.target, reason: row.build?.ok === false ? row.build.failure : row.validation?.ok === false ? [...row.validation.errors, ...row.validation.binaries.flatMap(b => b.errors)] : 'smoke' }); continue }
    const { build, output, pkg, smoke } = row
    if (!build?.ok || !output || !pkg) throw new Error(`AUTOPORT_ROW_INCOMPLETE:${row.attr}`)
    total += size
    copyTree(build.outPath, join(dir, row.attr))
    packages.push({ attr: row.attr, target: row.target, pname: output.pname, version: output.version, primary: output.primary,
      narHash: build.narHash, data: Object.keys(dataFiles(build.outPath) ?? {}).sort(), commands: pkg.commands.filter(c => uses?.commands.has(c.name))
        .map(c => ({ name: c.name, sha256: c.sha256, bytes: c.bytes, ...(c.aliasOf ? { aliasOf: c.aliasOf } : {}), ...(c.limits ? { limits: c.limits } : {}) })) })
  }
  const index = preinstalledIndex(dir, { bytes: total, packages, skipped })
  writeFileSync(indexPath, json(index))
  process.stdout.write(json({ packages: packages.map(p => p.attr), skipped }))
  log('next: node scripts/build-job-programs.ts --changed, then node scripts/pack-os-image.ts')
}

if (resolve(process.argv[1] ?? '') === resolve(import.meta.filename)) await main(process.argv.slice(2))

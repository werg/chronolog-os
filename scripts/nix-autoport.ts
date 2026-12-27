#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The nixpkgs -> Chronolog OS package manager front end. Runs where Nix is (a developer machine or
// CI); pages install the signed results from a registry log.
//
//   node scripts/nix-autoport.ts check <attr>...                 eval-only verdicts (JSON)
//   node scripts/nix-autoport.ts convert <attr> [--target wasi|wasi-posix] [--rebuild] [--no-smoke]
//   node scripts/nix-autoport.ts coverage [--corpus file] [--target wasi|wasi-posix] [--jobs N] [--out file]
// The packages of the image are those of packages/nix-autoport/preinstall.json; packages/image/default.nix makes it.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { check, checkMany, VERDICTS } from '../packages/nix-autoport/check.ts'
import type { BuildFailure } from '../packages/wasm-os/src/nix/convert.ts'
import { convertOne, pool, smokeRows } from '../packages/wasm-os/src/nix/pipeline.ts'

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
    const valid = rows.filter(r => r.validation?.ok)
    if (valid.length && !values['no-smoke']) await smokeRows(valid)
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
  } else {
    process.stdout.write(readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter(l => l.startsWith('//   ')).join('\n') + '\n')
    if (command) process.exitCode = 2
  }
}

if (resolve(process.argv[1] ?? '') === resolve(import.meta.filename)) await main(process.argv.slice(2))

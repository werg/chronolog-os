// SPDX-License-Identifier: MIT
// build -> validate -> package -> smoke for one nixpkgs attribute, shared by `chronolog env`,
// `chronolog pkg convert` and scripts/nix-autoport.ts. Needs Nix; never runs in a page.
import { existsSync, readFileSync } from 'node:fs'
import { freemem } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { build, packageOutput, validateOutput } from './convert.ts'
import { openScratchLog, smokeWasi } from './smoke.ts'
import type { Build, Built, BuildFailure, ConvertedPackage, Validation } from './convert.ts'
import type { OutputManifest } from './binary.ts'
import type { SmokeSummary } from './smoke.ts'

export type Timings = { checkMs: number, buildMs?: number, validateMs?: number }
/** What became of one attribute, filled in as it goes: `pkg` and `smoke` by the smoke runs. */
export interface Row {
  attr: string
  verdict: string | null
  predicted: unknown // what a `predict` said of each target
  package: { pname?: string, version?: string } | null
  target: string | null
  timings: Timings
  build?: { ok: true, drvPath: string, outPath: string, narHash: string | null, failure?: undefined } | { ok: false, failure: BuildFailure, drvPath?: undefined, outPath?: undefined, narHash?: undefined }
  validation?: Pick<Validation, 'ok' | 'errors' | 'binaries'>
  output?: OutputManifest // autoport.json
  built?: Built
  pkg?: ConvertedPackage
  smoke?: SmokeSummary
}
/**
 * A guess, from evaluation alone, of the target an attribute converts for (packages/nix-autoport/check.ts,
 * in a checkout).
 */
export type Prediction = { verdict: string, targets: unknown, package: { pname?: string, version?: string } | null }
export interface ConvertOptions {
  flake?: string // the converter (`converterFlake`)
  cwd?: string
  target?: string | null // `wasi` or `wasi-posix`; unset: what `predict` says, else `wasi`, then `wasi-posix`
  rebuild?: boolean
  predict?: ((attr: string) => Promise<Prediction>) | null
  log?: (message: string) => void
  onProgress?: ((event: Progress) => void) | null
}
export type Progress = { attr: string, phase: string, target?: string, failure?: BuildFailure, timings?: Timings, ok?: boolean }

/** Wait until the machine has `minBytes` of available memory (AUTOPORT_MIN_FREE_GB, default 6). */
export async function waitForMemory(minBytes: number = Number(process.env.AUTOPORT_MIN_FREE_GB ?? 6) * 2 ** 30, log: (message: string) => void = () => {}) {
  for (let waited = false; ; waited = true) {
    let available = Infinity
    if (existsSync('/proc/meminfo')) {
      const kb = Number(/MemAvailable:\s+(\d+)/u.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? Infinity)
      available = kb * 1024
    } else {
      available = freemem()
    }
    if (available >= minBytes) return
    if (!waited) log(`waiting for ${minBytes / 2 ** 30} GiB of available memory`)
    await sleep(15_000)
  }
}

/** `fn` over `items`, at most `jobs` at a time; the results in order. */
export async function pool<T, R>(items: readonly T[], jobs: number, fn: (item: T, index: number) => Promise<R>) {
  const results: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      const item = items[i]
      if (item !== undefined) results[i] = await fn(item, i)
    }
  }))
  return results
}

const PREDICTED_TARGETS = ({ 'wasi-A': 'wasi', 'wasi-posix': 'wasi-posix' } as Partial<Record<string, string>>)

/**
 * Build and validate one attribute. Without a target or a prediction, plain `wasi` is tried first and
 * `wasi-posix` (processes, pipes, terminals) when that does not build or validate. Smoke runs are
 * batched by the caller.
 */
export async function convertOne(attr: string, { flake, cwd, target = null, rebuild = false, predict = null, log = () => {}, onProgress = null }: ConvertOptions = {}): Promise<Row> {
  const emit = (phase: string, extra: Omit<Progress, 'attr' | 'phase'> = {}) => { onProgress?.({ attr, phase, ...extra }) }
  const started = performance.now()
  if (predict) emit('check')
  const prediction = await predict?.(attr) ?? null
  const targets = target !== null ? [target]
    : prediction === null ? ['wasi', 'wasi-posix']
      : [PREDICTED_TARGETS[prediction.verdict]].filter(t => t !== undefined)
  let row: Row = {
    attr,
    verdict: prediction?.verdict ?? target,
    predicted: prediction?.targets ?? null,
    package: prediction?.package ?? null,
    target: null,
    timings: { checkMs: Math.round(performance.now() - started) },
  }
  const base = row
  for (const chosen of targets) {
    row = { ...base, target: chosen, verdict: base.verdict ?? chosen, timings: { ...base.timings } }
    await waitForMemory(undefined, log)
    log(`build ${chosen}.${attr}`)
    emit('build', { target: chosen })
    const built = await build(attr, chosen, { flake, cwd, rebuild })
    row.timings.buildMs = built.durationMs
    if (!built.ok) {
      row.build = { ok: false, failure: built.failure }
      emit('failed', { target: chosen, failure: built.failure, timings: row.timings })
      continue
    }
    row.build = { ok: true, drvPath: built.drvPath, outPath: built.outPath, narHash: built.narHash }
    emit('validate', { target: chosen })
    const validating = performance.now()
    const validation = validateOutput(built.outPath)
    row.timings.validateMs = Math.round(performance.now() - validating)
    row.validation = { ok: validation.ok, errors: validation.errors, binaries: validation.binaries }
    row.output = validation.manifest
    row.package ??= validation.manifest ? { pname: validation.manifest.pname, version: validation.manifest.version } : null
    row.built = built
    emit('validated', { target: chosen, ok: validation.ok, timings: row.timings })
    if (validation.ok) break
  }
  return row
}

/** Package validated rows into one scratch log and smoke-run them there. */
export async function smokeRows(rows: Row[]) {
  const { app } = await openScratchLog()
  try {
    const packages: (Parameters<typeof smokeWasi>[1][number] & { row: Row })[] = []
    for (const row of rows) {
      if (!row.validation?.ok) continue
      row.pkg = await packageOutput(app.cas, (row.built as Built).outPath, { build: row.built, validation: row.validation })
      for (const c of row.pkg.commands) packages.push({ name: c.name, pkgRef: c.pkgRef, row })
    }
    const results = await smokeWasi(app, packages)
    for (const row of rows) {
      if (!row.pkg) continue
      const own: Record<string, (typeof results)[string]> = Object.fromEntries(row.pkg.commands.map(c => [c.name, results[c.name]]).filter(([, r]) => r))
      row.smoke = { pass: Object.values(own).some(r => r.pass), commands: own }
      row.pkg.smoke = row.smoke
    }
  } finally {
    await app.close()
  }
}

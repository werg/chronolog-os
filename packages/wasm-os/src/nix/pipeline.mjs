// SPDX-License-Identifier: MIT
// build -> validate -> package -> smoke for one nixpkgs attribute, shared by `chronolog env`,
// `chronolog pkg convert` and scripts/nix-autoport.mjs. Needs Nix; never runs in a page.
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { build, formatOf, packageOutput, validateOutput } from './convert.mjs'
import { openScratchLog, smokeWasi } from './smoke.mjs'
/** @import { Build, Built, BuildFailure, ConvertedPackage, Validation } from './convert.mjs' */
/** @import { OutputManifest } from './binary.mjs' */
/** @import { SmokeSummary } from './smoke.mjs' */

/** @typedef {{ checkMs: number, buildMs?: number, validateMs?: number }} Timings */
/**
 * What became of one attribute, filled in as it goes: `pkg` and `smoke` by the smoke runs.
 * @typedef {object} Row
 * @property {string} attr
 * @property {string | null} verdict
 * @property {unknown} predicted what a `predict` said of each target
 * @property {{ pname?: string, version?: string } | null} package
 * @property {string | null} target
 * @property {Timings} timings
 * @property {{ ok: true, drvPath: string, outPath: string, narHash: string | null, failure?: undefined } | { ok: false, failure: BuildFailure, drvPath?: undefined, outPath?: undefined, narHash?: undefined }} [build]
 * @property {Pick<Validation, 'ok' | 'errors' | 'binaries'>} [validation]
 * @property {OutputManifest} [output] autoport.json
 * @property {Built} [built]
 * @property {ConvertedPackage} [pkg]
 * @property {SmokeSummary} [smoke]
 */
/**
 * A guess, from evaluation alone, of the target an attribute converts for (packages/nix-autoport/check.mjs,
 * in a checkout).
 * @typedef {{ verdict: string, targets: unknown, package: { pname?: string, version?: string } | null }} Prediction
 */
/**
 * @typedef {object} ConvertOptions
 * @property {string} [flake] the converter (`converterFlake`)
 * @property {string} [cwd]
 * @property {string | null} [target] `wasi`, `wasi-posix` or `rv64`; unset: what `predict` says, else `wasi`, then `wasi-posix`
 * @property {boolean} [rebuild]
 * @property {((attr: string) => Promise<Prediction>) | null} [predict]
 * @property {(message: string) => void} [log]
 * @property {((event: Progress) => void) | null} [onProgress]
 */
/** @typedef {{ attr: string, phase: string, target?: string, failure?: BuildFailure, timings?: Timings, ok?: boolean }} Progress */

/**
 * Wait until the machine has `minBytes` of available memory (AUTOPORT_MIN_FREE_GB, default 6).
 * @param {number} [minBytes]
 * @param {(message: string) => void} [log]
 */
export async function waitForMemory(minBytes = Number(process.env.AUTOPORT_MIN_FREE_GB ?? 6) * 2 ** 30, log = () => {}) {
  for (let waited = false; ; waited = true) {
    const kb = Number(/MemAvailable:\s+(\d+)/u.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? Infinity)
    if (kb * 1024 >= minBytes) return
    if (!waited) log(`waiting for ${minBytes / 2 ** 30} GiB of available memory`)
    await sleep(15_000)
  }
}

/**
 * `fn` over `items`, at most `jobs` at a time; the results in order.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} jobs
 * @param {(item: T, index: number) => Promise<R>} fn
 */
export async function pool(items, jobs, fn) {
  /** @type {R[]} */
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i], i)
    }
  }))
  return results
}

const PREDICTED_TARGETS = /** @type {Partial<Record<string, string>>} */ ({ 'wasi-A': 'wasi', 'wasi-B': 'wasi', 'wasi-posix': 'wasi-posix', 'rv64-static': 'rv64' })

/**
 * Build and validate one attribute. Without a target or a prediction, plain `wasi` is tried first and
 * `wasi-posix` (processes, pipes, terminals) when that does not build or validate. Smoke runs are
 * batched by the caller.
 * @param {string} attr
 * @param {ConvertOptions} [options]
 * @returns {Promise<Row>}
 */
export async function convertOne(attr, { flake, cwd, target = null, rebuild = false, predict = null, log = () => {}, onProgress = null } = {}) {
  const emit = (/** @type {string} */ phase, /** @type {Omit<Progress, 'attr' | 'phase'>} */ extra = {}) => { onProgress?.({ attr, phase, ...extra }) }
  const started = performance.now()
  if (predict) emit('check')
  const prediction = await predict?.(attr) ?? null
  const targets = target !== null ? [target]
    : prediction === null ? ['wasi', 'wasi-posix']
      : [PREDICTED_TARGETS[prediction.verdict]].filter(t => t !== undefined)
  /** @type {Row} */
  let row = {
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

/** Package validated WASI rows into one scratch log and smoke-run them there. */
export async function smokeRows(/** @type {Row[]} */ rows) {
  const { app } = await openScratchLog()
  try {
    /** @type {(Parameters<typeof smokeWasi>[1][number] & { row: Row })[]} */
    const packages = []
    for (const row of rows) {
      // a validated row has a target and was built
      if (formatOf(/** @type {string} */ (row.target)) !== 'wasm' || !row.validation?.ok) continue
      row.pkg = await packageOutput(app.cas, /** @type {Built} */ (row.built).outPath, { build: row.built, validation: row.validation })
      for (const c of row.pkg.commands) packages.push({ name: c.name, pkgRef: c.pkgRef, exceptions: c.exceptions, row })
    }
    const results = await smokeWasi(app, packages)
    for (const row of rows) {
      if (!row.pkg) continue
      const own = Object.fromEntries(row.pkg.commands.map(c => [c.name, results[c.name]]).filter(([, r]) => r))
      row.smoke = { pass: Object.values(own).some(r => r.pass), commands: own }
      row.pkg.smoke = row.smoke
    }
  } finally {
    await app.close()
  }
}

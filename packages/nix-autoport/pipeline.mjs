// SPDX-License-Identifier: MIT
// check -> build -> validate -> package -> smoke, shared by scripts/nix-autoport.mjs and
// `chronolog pkg check|convert`. Needs Nix; runs on a developer machine or CI, never in a page.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { check } from './check.mjs'
import { build, formatOf, packageOutput, validateOutput } from './convert.mjs'
import { openScratchLog, smokeWasi } from './smoke.mjs'

/** The repository whose flake.nix exposes `autoport`. */
export const REPO = resolve(import.meta.dirname, '..', '..')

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

export async function pool(items, jobs, fn) {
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

/** check -> build -> validate for one attribute and target. Smoke runs are batched by the caller. */
export async function convertOne(attr, /** @type {{ cwd?: string, target?: string | null, rebuild?: boolean, scan?: boolean, log?: (message: string) => void, onProgress?: ((event: any) => void) | null }} */ { cwd = REPO, target = null, rebuild = false, scan = true, log = () => {}, onProgress = null } = {}) {
  const emit = (phase, extra = {}) => { onProgress?.({ attr, phase, ...extra }) }
  let verdict = null
  let chosen = target
  let checkMs = 0
  // When the caller pins an explicit target and disables source scanning (e.g. `preinstall` or
  // `--target wasi-posix --no-scan`), skip the redundant `nix eval` pass and build directly.
  if (chosen === null || scan) {
    emit('check')
    const tCheck = performance.now()
    verdict = await check(attr, { cwd, scan })
    checkMs = Math.round(performance.now() - tCheck)
    chosen ??= ({ 'wasi-A': 'wasi', 'wasi-B': 'wasi', 'wasi-posix': 'wasi-posix', 'rv64-static': 'rv64' }[verdict.verdict] ?? null)
  }
  const row = {
    attr,
    verdict: verdict?.verdict ?? chosen,
    predicted: verdict?.targets ?? null,
    package: verdict?.package ?? null,
    target: chosen,
    timings: { checkMs },
  }
  if (!chosen) return row
  await waitForMemory(undefined, log)
  log(`build ${chosen}.${attr}`)
  emit('build', { target: chosen })
  const built = await build(attr, chosen, { cwd, rebuild })
  row.timings.buildMs = built.durationMs ?? 0
  row.build = built.ok
    ? { ok: true, drvPath: built.drvPath, outPath: built.outPath, narHash: built.narHash }
    : { ok: false, failure: built.failure }
  if (!built.ok) {
    emit('failed', { target: chosen, failure: built.failure, timings: row.timings })
    return row
  }
  emit('validate', { target: chosen })
  const tVal = performance.now()
  const validation = validateOutput(built.outPath)
  row.timings.validateMs = Math.round(performance.now() - tVal)
  row.validation = { ok: validation.ok, errors: validation.errors, binaries: validation.binaries }
  row.output = validation.manifest
  row.package ??= validation.manifest ? { pname: validation.manifest.pname, version: validation.manifest.version } : null
  row.built = built
  emit('validated', { target: chosen, ok: validation.ok, timings: row.timings })
  return row
}

/** Package validated WASI rows into one scratch log and smoke-run them there. */
export async function smokeRows(rows) {
  const { app } = await openScratchLog()
  try {
    const packages = []
    for (const row of rows) {
      if (formatOf(row.target) !== 'wasm' || !row.validation?.ok) continue
      row.pkg = await packageOutput(app.cas, row.build.outPath, { build: row.built, validation: row.validation })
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

/** Package validated rv64 rows into one scratch log and smoke-run them in a reducer machine there. */
export async function smokeRv64Rows(rows) {
  const { smokeRv64 } = await import('./smoke.mjs')
  const { app } = await openScratchLog(['vfs', 'vm/smoke'])
  try {
    const packages = []
    for (const row of rows) {
      if (row.target !== 'rv64' || !row.validation?.ok) continue
      row.pkg = await packageOutput(app.cas, row.build.outPath, { build: row.built, validation: row.validation })
      for (const c of row.pkg.commands) packages.push({ name: c.name, pkgRef: c.pkgRef })
    }
    const results = await smokeRv64(app, packages)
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

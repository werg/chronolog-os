// SPDX-License-Identifier: MIT
// Temporary directories a process owns, removed on every way out: the one way tests, scripts,
// benches and fixtures make a temporary directory (`npm run verify:inventory` fails on a raw
// `mkdtemp(join(tmpdir(), …))` anywhere else; scripts/check-temp-dirs.mjs).
//
// `ownedTempDir(prefix)` makes `<TMPDIR>/<prefix><pid>-XXXXXX` and removes it when the process
// exits: normally, through process.exit, from an uncaught error, or on SIGINT, SIGTERM or SIGHUP
// (which then end the process, unless it handles that signal itself and exits on its own). A
// process killed outright (SIGKILL, an OOM kill, a crashed parent) cannot clean up: the next
// process that asks for a directory with the same prefix removes those of processes that are gone.
//
// `privateTmpdir(prefix)` points this process's TMPDIR (and so every process it starts) at such a
// directory, so what tools and tests make there goes with the run (scripts/private-tmp.mjs).
// Caches meant to outlive a run keep their usual places outside it.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SIGNAL_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }
const owned = new Set()
let removing = false

/** @param {number} pid */
const alive = pid => {
  try { process.kill(pid, 0); return true } catch (error) { return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM' }
}

/**
 * Removes the `<prefix><pid>-*` directories under `base` whose process has ended; returns their names.
 * @param {string} prefix
 */
export function sweepStale(prefix, { base = tmpdir(), isAlive = alive } = {}) {
  const swept = []
  for (const name of readdirSync(base)) {
    const match = name.startsWith(prefix) && /^(\d+)-/.exec(name.slice(prefix.length))
    if (!match || Number(match[1]) === process.pid || isAlive(Number(match[1]))) continue
    rmSync(join(base, name), { recursive: true, force: true })
    swept.push(name)
  }
  return swept
}

const removeOwned = () => {
  for (const dir of owned) rmSync(dir, { recursive: true, force: true })
  owned.clear()
}

/**
 * One set of handlers for all of a process's directories, installed with the first.
 * @param {string} dir
 */
function own(dir) {
  owned.add(dir)
  if (removing) return
  removing = true
  process.on('exit', removeOwned)
  for (const [signal, code] of Object.entries(SIGNAL_CODES)) {
    // A process with its own handler for this signal decides when to exit (and 'exit' removes the directories)
    process.on(signal, () => { if (process.listenerCount(signal) === 1) process.exit(code) })
  }
}

/**
 * A fresh directory `<TMPDIR>/<prefix><pid>-XXXXXX`, removed when this process ends. With
 * `keep: true` (a run someone wants to inspect) it is `<prefix>XXXXXX` in the system's temporary
 * directory instead (outside any run's private TMPDIR), named for no process, so neither this
 * process, nor its run, nor a later sweep removes it.
 * @param {string} prefix
 */
export function ownedTempDir(prefix, { keep = false } = {}) {
  if (keep) return mkdtempSync(join(process.env.OUTER_TMPDIR ?? tmpdir(), prefix))
  sweepStale(prefix)
  const dir = mkdtempSync(join(tmpdir(), prefix + process.pid + '-'))
  own(dir)
  return dir
}

/**
 * Gives this process, and every process it starts from now on, its own TMPDIR (and TMP, TEMP): an
 * owned `<TMPDIR>/<prefix><pid>-XXXXXX`, returned. The system's temporary directory stays in
 * OUTER_TMPDIR (for `keep`), and Node's compile cache, which defaults to it and is meant to outlive
 * a run, stays there.
 * @param {string} prefix
 */
export function privateTmpdir(prefix) {
  const outer = process.env.OUTER_TMPDIR ?? tmpdir()
  const dir = ownedTempDir(prefix)
  process.env.OUTER_TMPDIR = outer
  process.env.NODE_COMPILE_CACHE ??= join(outer, 'node-compile-cache')
  Object.assign(process.env, { TMPDIR: dir, TMP: dir, TEMP: dir })
  return dir
}

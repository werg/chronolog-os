// SPDX-License-Identifier: MIT
// Running Nix, and the flake whose `autoport` outputs convert nixpkgs packages.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** First line of a Nix error worth showing. */
export function nixErrorLine(/** @type {unknown} */ text) {
  const lines = String(text).split('\n').map(l => l.trim())
  return lines.find(l => /^error: (?!…)/u.test(l) && !/while (?:evaluating|calling)/u.test(l))
    ?.replace(/^error:\s*/u, '').slice(0, 300) ?? lines.filter(Boolean).at(-1)?.slice(0, 300) ?? 'unknown error'
}

export async function nix(/** @type {string[]} */ args, /** @type {{ cwd?: string, timeoutMs?: number }} */ { cwd, timeoutMs = 600_000 } = {}) {
  try {
    // One derivation at a time by default: conversions share the machine with other work.
    const jobs = args[0] === 'build' ? ['--max-jobs', process.env.AUTOPORT_MAX_JOBS ?? '1'] : []
    const { stdout, stderr } = await run('nix', ['--extra-experimental-features', 'nix-command flakes', ...jobs, ...args],
      { cwd, timeout: timeoutMs, maxBuffer: 1 << 28 })
    return { ok: true, stdout, stderr }
  } catch (e) {
    const error = /** @type {{ stdout?: string, stderr?: string, killed?: boolean }} `execFile`'s failure */ (e)
    return { ok: false, stdout: error.stdout ?? '', stderr: (error.stderr ?? '') + (error.killed ? '\nerror: timed out' : '') }
  }
}

const ATTR_RE = /^[A-Za-z_][A-Za-z0-9_+.-]*$/u
/** Refuses anything but a nixpkgs attribute path (`figlet`, `python3Packages.rich`). @param {unknown} attr @returns {asserts attr is string} */
export function assertAttr(attr) {
  if (typeof attr !== 'string' || !ATTR_RE.test(attr)) throw new Error('AUTOPORT_ATTR_INVALID:' + String(attr))
}

/** This repository when this file runs from a checkout of it (its converter is then the one used), else null. */
export const CHECKOUT = (() => {
  const root = resolve(import.meta.dirname, '../../../..')
  return existsSync(resolve(root, 'flake.nix')) && existsSync(resolve(root, 'packages/nix-autoport/default.nix')) ? root : null
})()

/**
 * The flake that converts: the checkout's own, or `converter` (`github:werg/chronolog-os/<commit>`,
 * as the package's catalogue names it), which Nix fetches.
 * @param {{ flake: string, rev: string }} converter
 * @returns {{ flake: string, cwd?: string }}
 */
export function converterFlake(converter) {
  return CHECKOUT !== null ? { flake: '.', cwd: CHECKOUT } : { flake: `${converter.flake}/${converter.rev}` }
}

/** Whether this machine has Nix. */
export async function nixInstalled() {
  try { await run('nix', ['--version'], { timeout: 30_000 }); return true } catch { return false }
}

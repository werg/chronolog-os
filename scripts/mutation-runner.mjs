// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runLedger, useInventory } from './mutation-ledger.mjs'
import { checkTests } from './test-strict.mjs'

const escapeRegex = RegExp.escape ?? (text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))

/** The files git tracks in `root` that are still in the working tree (a deletion may be unstaged). */
export const trackedFiles = root => execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  .split('\0').filter(path => path !== '' && existsSync(join(root, path)))

// Use isolated Node subprocesses in a private copy below the project, where
// imports resolve to the same locked modules as in the regular test suite.
// The copy holds the tracked files, plus `inputs`: the untracked ones a run needs.
// `inventory` is the committed file of per-site counts the list must still satisfy, and the
// ledger requires a detected verdict for every mutation the list declares (mutation-ledger.mjs).
// With --update-inventory the run only rewrites the inventory from the list.
export async function verifyMutations(/** @type {{ sites?: any, inputs?: any, inventory?: any }} */ { sites, inputs, inventory }) {
  const root = resolve(import.meta.dirname, '..')
  if (typeof inventory !== 'string') throw new Error('verifyMutations needs the path of its committed mutation inventory')
  if (useInventory(sites, resolve(root, inventory))) return 0
  const cwd = mkdtempSync(join(root, '.os-mutations-'))
  try {
    for (const path of new Set([...trackedFiles(root), ...inputs])) {
      cpSync(join(root, path), join(cwd, path), { recursive: true })
    }
    return await runLedger(sites, {
      async site(file, name, path) {
        const target = join(cwd, path)
        const source = readFileSync(target, 'utf8')
        const run = () => checkTests([file], {
          cwd, testNamePatterns: [new RegExp('^' + escapeRegex(name) + '$')], quiet: true,
        })
        const clean = await run()
        assert.ok(clean.ok && clean.summary.counts.passed === 1,
          'Baseline failed ' + name + ' ' + clean.failures[0]?.reason)
        return { name, path, target, source, run }
      },
      async mutation(/** @type {{ name?: any, target?: any, source?: any, run?: any }} */ { name, target, source, run }, /** @type {{ from?: any, to?: any, witness?: any }} */ { from, to, witness }) {
        assert.ok(from !== to && source.split(from).length === 2, 'Missing or ambiguous mutation ' + from)
        writeFileSync(target, source.replace(from, () => to))
        const result = await run()
        writeFileSync(target, source)
        const [failure] = result.failures
        assert.ok(!result.ok && result.summary.counts.tests === 1 && result.summary.counts.failed === 1 &&
          result.failures.length === 1 && failure.name === name && failure.reason.code === 'ERR_ASSERTION' &&
          failure.reason.message.includes(witness),
          'Survived or failed for the wrong reason: ' + from + ' / ' + (failure?.reason?.stack ?? 'no failure'))
        return 'detected'
      },
    }, (n, path, from, witness) => console.log('Detected', n, path, from, '→', witness))
  } finally {
    rmSync(cwd, { force: true, recursive: true })
  }
}

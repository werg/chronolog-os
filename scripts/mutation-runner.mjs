// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { checkTests } from './test-strict.mjs'

const escapeRegex = RegExp.escape ?? (text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))

// Use isolated Node subprocesses in a private copy below the project, where
// imports resolve to the same locked modules as in the regular test suite.
export async function verifyMutations({ sites, inputs, expected }) {
  const root = resolve(import.meta.dirname, '..')
  const cwd = mkdtempSync(join(root, '.os-mutations-'))
  let killed = 0
  try {
    for (const path of new Set([...inputs, ...sites.map(([file]) => file)])) {
      cpSync(join(root, path), join(cwd, path), { recursive: true })
    }
    for (const [file, name, path, mutations] of sites) {
      const target = join(cwd, path)
      const source = readFileSync(target, 'utf8')
      const run = () => checkTests([file], {
        cwd, testNamePatterns: [new RegExp('^' + escapeRegex(name) + '$')], quiet: true,
      })
      const clean = await run()
      assert.ok(clean.ok && clean.summary.counts.passed === 1,
        'Baseline failed ' + name + ' ' + clean.failures[0]?.reason)
      for (const [from, to, witness] of mutations) {
        assert.ok(from !== to && source.split(from).length === 2, 'Missing or ambiguous mutation ' + from)
        writeFileSync(target, source.replace(from, () => to))
        const result = await run()
        writeFileSync(target, source)
        const [failure] = result.failures
        assert.ok(!result.ok && result.summary.counts.tests === 1 && result.summary.counts.failed === 1 &&
          result.failures.length === 1 && failure.name === name && failure.reason.code === 'ERR_ASSERTION' &&
          failure.reason.message.includes(witness),
          'Survived or failed for the wrong reason: ' + from + ' / ' + (failure?.reason?.stack ?? 'no failure'))
        console.log('Detected', ++killed, path, from, '→', witness)
      }
    }
    assert.equal(killed, expected, 'Review the expected mutation count')
  } finally {
    rmSync(cwd, { force: true, recursive: true })
  }
}

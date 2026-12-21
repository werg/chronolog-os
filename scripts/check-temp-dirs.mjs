// SPDX-License-Identifier: MIT
// Tests, scripts, benches and fixtures make temporary directories only through
// scripts/owned-temp-dir.mjs (`ownedTempDir`, `privateTmpdir`) or the test helper built on it
// (tests/temp-dir.mjs `tempDir`): a raw `mkdtemp(join(tmpdir(), …))` is deleted in an `after()` or
// `finally` that never runs when the process is killed, and such leftovers once filled the disk.
// `rawTempDirs` finds the raw ones; `npm run verify:inventory` (scripts/verification-inventory.mjs)
// fails on any.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Shipped package sources and vendored trees: not tests or scripts. */
const SKIPPED = /^packages\/[^/]+\/src\/|(?:^|\/)(?:vendor|third_party|node_modules)\//
const ALLOWED = new Map([
  ['scripts/owned-temp-dir.mjs', 'the primitive itself'],
])
const SOURCE = /\.(?:mjs|cjs|js|mts|ts)$/

/** The calls in `text` that make a directory under the system's temporary directory without owning it: `{ line, call }`. */
export function rawTempDirCalls(text) {
  // (comment lines are not code: blanked, keeping line numbers)
  text = text.replace(/^[ \t]*(?:\/\/|\/?\*).*$/gm, '')
  // mkdtemp under another name (`{ mkdtemp: temp }`), and names bound to the temporary directory (`const scratch = tmpdir()`)
  const makers = new Set(['mkdtemp', 'mkdtempSync', ...[...text.matchAll(/\bmkdtemp(?:Sync)?\s*:\s*([\w$]+)/g)].map(match => match[1])])
  const bound = [...text.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:await\s+)?(?:realpath(?:Sync)?\()?(?:os\.)?tmpdir\(\)/g)].map(match => match[1])
  const temporary = args => args.includes('tmpdir(') || args.includes('TMPDIR') ||
    bound.some(name => new RegExp('(?<![\\w$.])' + name.replace('$', '\\$') + '(?![\\w$])').test(args))
  const found = []
  for (const match of text.matchAll(/(?<![\w$])([\w$]+)\s*\(/g)) {
    if (!makers.has(match[1])) continue
    // the call's arguments, to its closing parenthesis
    let depth = 0, end = match.index + match[0].length - 1
    for (; end < text.length; end++) {
      if (text[end] === '(') depth++
      else if (text[end] === ')' && --depth === 0) break
    }
    const call = text.slice(match.index, end + 1)
    if (temporary(call.slice(match[0].length))) found.push({ line: text.slice(0, match.index).split('\n').length, call })
  }
  return found
}

/** Every raw temporary directory in the tracked tests, scripts, benches and fixtures under `root`: `{ path, line, call }`. */
export function rawTempDirs(root) {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' }).split('\0')
    .filter(path => SOURCE.test(path) && !SKIPPED.test(path) && !ALLOWED.has(path))
  return files.flatMap(path => {
    let text
    try { text = readFileSync(join(root, path), 'utf8') } catch { return [] }
    return text.includes('mkdtemp') ? rawTempDirCalls(text).map(found => ({ path, ...found })) : []
  })
}

// SPDX-License-Identifier: MIT
// What a mutation run must have covered, derived from the list itself and never from a number kept
// by hand. A site is [test file, test name, source file, [[from, to, witness], ...]].
//
// Two guards, one for each way a run can quietly cover less than the list declares:
//  - the ledger: every declared mutation ends with exactly one verdict, `detected`, in order. A
//    mutation skipped, repeated or left without a verdict, or a run of nothing, fails;
//  - the inventory: a committed file (one count per site) that the list must still satisfy, so an
//    entry lost from the list itself (a bad merge, a truncated edit) fails before anything runs.
//    It is a floor: a site or mutation added since passes and is reported, and `--update-inventory`
//    rewrites the file from the list, so `git diff` shows exactly what was added or removed.
import { readFileSync, writeFileSync } from 'node:fs'

const SHAPE = 'a site is [test file, test name, source file, [[from, to, witness], ...]] with a witness for each mutation'
export const UPDATE_FLAG = '--update-inventory'

/** `sites`, checked: each names its test and source file and lists mutations that each have a witness. */
export function declaredSites(sites) {
  if (!Array.isArray(sites) || sites.length === 0) throw new Error('No mutation sites declared')
  sites.forEach((site, index) => {
    const [file, name, path, mutations] = Array.isArray(site) && site.length === 4 ? site : []
    if (![file, name, path].every(text => typeof text === 'string' && text !== '') || !Array.isArray(mutations) || mutations.length === 0 ||
        !mutations.every(m => Array.isArray(m) && m.length === 3 && m.every(text => typeof text === 'string') && m[2] !== '')) {
      throw new Error('Malformed mutation site #' + index + ' (' + SHAPE + '): ' + JSON.stringify(site)?.slice(0, 200))
    }
  })
  return sites
}

// A bundler names a chunk by its content (`chunk-JU4CDHQK.mjs`), so every pin of the package renames
// it. The key leaves the hash out: a new pin is not a lost mutation.
export const siteKey = ([file, name, path]) => file + ' › ' + name + ' › ' + path.replace(/\/chunks\/chunk-[A-Z0-9]{8}\.mjs$/u, '/chunks/chunk-*.mjs')

/** The number of mutations declared under each site key, in key order (a key declared twice adds up). */
export function countSites(sites) {
  const counts = {}
  for (const site of declaredSites(sites)) counts[siteKey(site)] = (counts[siteKey(site)] ?? 0) + site[3].length
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

/** The inventory file's text for `sites`: stable, one site per line, so a diff names what changed. */
export function renderInventory(sites) {
  const lines = Object.entries(countSites(sites)).map(([key, count]) => '  ' + JSON.stringify(key) + ': ' + count)
  return '{\n' + lines.join(',\n') + '\n}\n'
}

/** The committed inventory: an object of positive counts. A missing or malformed file is an error, never an empty floor. */
export function readInventory(file) {
  let inventory
  try {
    inventory = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error('No readable mutation inventory at ' + file + ' (' + error.message + '). Create it with ' + UPDATE_FLAG)
  }
  if (inventory === null || typeof inventory !== 'object' || Array.isArray(inventory) || Object.keys(inventory).length === 0 ||
      !Object.values(inventory).every(count => Number.isSafeInteger(count) && count > 0)) {
    throw new Error('Malformed mutation inventory ' + file + ': expected an object of positive counts per site')
  }
  return inventory
}

/**
 * Fails when `sites` declares fewer mutations than the inventory records for any site, or lacks a
 * site it records. Returns what the list holds beyond the inventory, for a note.
 */
export function checkInventory(sites, inventory) {
  const have = countSites(sites)
  const short = Object.entries(inventory).filter(([key, count]) => (have[key] ?? 0) < count)
    .map(([key, count]) => '  ' + key + ': ' + (have[key] ?? 0) + ' declared, ' + count + ' in the inventory')
  if (short.length) {
    throw new Error('The mutation list lost entries its inventory records (' + short.length + ' site' + (short.length === 1 ? '' : 's') +
      '). Restore them, or record an intended removal with ' + UPDATE_FLAG + ' and commit the diff:\n' + short.join('\n'))
  }
  return Object.entries(have).filter(([key, count]) => count > (inventory[key] ?? 0))
    .map(([key, count]) => ({ key, recorded: inventory[key] ?? 0, declared: count }))
}

/** The verdicts a run owes: one `{ site, mutation }` per declared mutation, in order. */
export const owedVerdicts = sites => declaredSites(sites).flatMap((site, s) => site[3].map((_, m) => ({ site: s, mutation: m })))

/** Fails unless `verdicts` is exactly one `detected` per declared mutation, in the declared order. */
export function checkVerdicts(sites, verdicts) {
  const owed = owedVerdicts(sites)
  if (!Array.isArray(verdicts) || verdicts.length === 0) throw new Error('A mutation run ended with no verdicts, so it detected nothing')
  const at = (list, i) => list[i] === undefined ? 'none' : list[i].site + '/' + list[i].mutation
  for (let i = 0; i < Math.max(owed.length, verdicts.length); i++) {
    if (at(owed, i) !== at(verdicts, i)) {
      const missing = owed.filter(o => !verdicts.some(v => v.site === o.site && v.mutation === o.mutation))
      throw new Error('Mutation ' + i + ' of ' + owed.length + ' owed a verdict for ' + at(owed, i) + ' and the run recorded ' + at(verdicts, i) +
        (missing.length ? '; no verdict for ' + missing.length + ' declared (first: ' + at(missing, 0) + ' ' + JSON.stringify(sites[missing[0].site][3][missing[0].mutation][0]).slice(0, 80) + ')' : ''))
    }
  }
  const other = verdicts.filter(v => v.outcome !== 'detected')
  if (other.length) throw new Error(other.length + ' mutation(s) without a detected verdict (first: ' + at(other, 0) + ' ' + other[0].outcome + ')')
}

/**
 * Runs every declared mutation through the caller's checks, and fails unless each produced a
 * `detected` verdict. `check.site(file, name, path)` runs the unmodified test and returns what the
 * mutations need; `check.mutation(context, { from, to, witness })` runs one and returns its
 * outcome (`detected`; anything else, or no outcome, fails). Returns the number detected.
 */
export async function runLedger(sites, check, /** @type {(...progress: any[]) => void} */ log = () => {}) {
  declaredSites(sites)
  const verdicts = []
  for (const [s, [file, name, path, mutations]] of sites.entries()) {
    const context = await check.site(file, name, path)
    for (const [m, [from, to, witness]] of mutations.entries()) {
      const outcome = await check.mutation(context, { from, to, witness })
      verdicts.push({ site: s, mutation: m, outcome })
      if (outcome !== 'detected') throw new Error('Mutation ' + path + ' ' + JSON.stringify(from).slice(0, 80) + ' ended ' + (outcome ?? 'with no verdict'))
      log(verdicts.length, path, from, witness)
    }
  }
  checkVerdicts(sites, verdicts)
  return verdicts.length
}

/**
 * The inventory step every runner starts with: with UPDATE_FLAG in `argv`, rewrite `file` from
 * `sites` and return true (nothing is run); otherwise check `sites` against it, saying what the list
 * holds beyond it, and return false.
 */
export function useInventory(sites, file, argv = process.argv, log = console.log) {
  if (argv.includes(UPDATE_FLAG)) {
    writeFileSync(file, renderInventory(sites))
    log('Mutation inventory written: ' + file + ' (' + Object.keys(countSites(sites)).length + ' sites)')
    return true
  }
  const added = checkInventory(sites, readInventory(file))
  if (added.length) {
    log('The list holds ' + added.reduce((n, a) => n + a.declared - a.recorded, 0) + ' mutation(s) beyond the inventory at ' + file + ' (' + added.length +
      ' site' + (added.length === 1 ? '' : 's') + '). Run with ' + UPDATE_FLAG + ' and commit the diff to keep their count from regressing.')
  }
  return false
}

// SPDX-License-Identifier: MIT
// A mutation run must cover every mutation its list declares, and the list must not quietly lose
// entries: the ledger and the committed inventory replace a hand-kept count (scripts/mutation-ledger.mjs).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  checkInventory, checkVerdicts, countSites, declaredSites, readInventory, renderInventory, runLedger, UPDATE_FLAG, useInventory,
} from '../scripts/mutation-ledger.mjs'
import { trackedFiles } from '../scripts/mutation-runner.mjs'
import { tempDir } from './temp-dir.mjs'

/** @returns {[string, string, string, string[][]][]} */
const sites = () => [
  ['tests/a.test.mjs', 'a guard refuses', 'src/a.mjs', [['x > 1', 'x > 2', 'the guard'], ['y', 'z', 'the other guard']]],
  ['tests/b.test.mjs', 'a charge is exact', 'src/b.mjs', [['fuel - 1', 'fuel', 'the charge']]],
  ['tests/b.test.mjs', 'a charge is exact', 'src/c.mjs', [['a', 'b', 'the same test, another source']]],
]
const owed = (list = sites()) => list.flatMap((site, s) => site[3].map((_, m) => ({ site: s, mutation: m, outcome: 'detected' })))
// The failure's message, or the label of the check that expected one (an undetected mutation names it)
const failure = (fn, label) => { try { fn() } catch (error) { return error.message } assert.fail(label) }
const root = fileURLToPath(new URL('..', import.meta.url))

test('a list that lost a mutation or a site fails its inventory; one that gained entries passes and says so', () => {
  const inventory = countSites(sites())
  assert.deepEqual(checkInventory(sites(), inventory), [], 'the list the inventory was made from satisfies it')

  const dropped = sites(); dropped[0][3].pop()
  assert.match(failure(() => checkInventory(dropped, inventory), 'a mutation dropped from a site is refused'), /a guard refuses › src\/a\.mjs: 1 declared, 2 in the inventory/, 'a mutation dropped from a site')
  const truncated = sites().slice(0, 1)
  const message = failure(() => checkInventory(truncated, inventory), 'a list cut short is refused')
  assert.match(message, /\(2 sites\)/, 'a list cut short names every site it lost')
  assert.match(message, /src\/b\.mjs: 0 declared, 1 in the inventory/)
  // The total is no help: one entry dropped and another added elsewhere still fails the site that lost one
  const swapped = sites(); swapped[0][3].pop(); swapped[1][3].push(['p', 'q', 'a new witness'])
  assert.match(failure(() => checkInventory(swapped, inventory), 'an entry dropped and another added still fails its site'), /src\/a\.mjs: 1 declared, 2/)

  const grown = sites(); grown[1][3].push(['p', 'q', 'a new witness']); grown.push(['tests/d.test.mjs', 'new', 'src/d.mjs', [['m', 'n', 'w']]])
  assert.deepEqual(checkInventory(grown, inventory), [
    { key: 'tests/b.test.mjs › a charge is exact › src/b.mjs', recorded: 1, declared: 2 },
    { key: 'tests/d.test.mjs › new › src/d.mjs', recorded: 0, declared: 1 },
  ], 'added entries are reported, not failed: concurrent additions need no edit to a number')
})

test('every declared mutation owes one detected verdict: a skipped, repeated, reordered or undetected one, or an empty run, fails', () => {
  checkVerdicts(sites(), owed())
  const skipped = owed(); skipped.splice(1, 1)
  assert.match(failure(() => checkVerdicts(sites(), skipped), 'a mutation that never ran has no verdict'), /owed a verdict for 0\/1 .*no verdict for 1 declared \(first: 0\/1 "y"\)/, 'a mutation that never ran')
  assert.match(failure(() => checkVerdicts(sites(), owed().slice(0, 3)), 'a run that stopped early has no verdict for the last mutation'), /owed a verdict for 2\/0 and the run recorded none/, 'the run stopped early')
  assert.match(failure(() => checkVerdicts(sites(), [...owed(), owed()[0]]), 'a verdict recorded twice is refused'), /owed a verdict for none and the run recorded 0\/0/, 'a verdict recorded twice')
  assert.match(failure(() => checkVerdicts(sites(), owed().reverse()), 'verdicts out of the declared order are refused'), /owed a verdict for 0\/0 and the run recorded 2\/0/, 'verdicts out of the declared order')
  const survived = owed(); survived[2].outcome = 'survived'
  assert.match(failure(() => checkVerdicts(sites(), survived), 'a survived mutation has no detected verdict'), /1 mutation\(s\) without a detected verdict \(first: 1\/0 survived\)/)
  assert.match(failure(() => checkVerdicts(sites(), []), 'a run with no verdicts is refused'), /no verdicts, so it detected nothing/, 'an empty run is no evidence')
  assert.match(failure(() => checkVerdicts([], []), 'an empty list is refused'), /No mutation sites declared/, 'an empty list is no evidence')
})

test('runLedger gives each declared mutation its verdict, in order, and fails a check that skips, survives or answers nothing', async () => {
  const seen = []
  const detect = { site: async (file, name, path) => ({ file, path }), mutation: async (context, mutation) => { seen.push(context.path + ' ' + mutation.from); return 'detected' } }
  assert.equal(await runLedger(sites(), detect), 4)
  assert.deepEqual(seen, ['src/a.mjs x > 1', 'src/a.mjs y', 'src/b.mjs fuel - 1', 'src/c.mjs a'])

  const count = []
  await runLedger(sites(), detect, n => count.push(n))
  assert.deepEqual(count, [1, 2, 3, 4], 'each detection is logged as it happens')

  for (const outcome of ['survived', 'skipped', undefined]) {
    await assert.rejects(runLedger(sites(), { ...detect, mutation: async () => outcome }), /ended (?:survived|skipped|with no verdict)/, 'a check that gives no detected verdict')
  }
  await assert.rejects(runLedger(sites(), { ...detect, site: async () => { throw new Error('Baseline failed') } }), /Baseline failed/, 'an unmodified test that fails')
  await assert.rejects(runLedger([['tests/a.test.mjs', 'a guard', 'src/a.mjs', []]], detect), /Malformed mutation site #0/, 'a site with no mutation runs only its baseline')
})

test('a malformed site or a mutation without a witness is refused', () => {
  for (const bad of [[], 'x', ['t', 'n', 'p'], ['t', 'n', 'p', []], ['t', 'n', 'p', [['a', 'b']]], ['t', 'n', 'p', [['a', 'b', '']]],
    ['t', 'n', 'p', [['a', 'b', 'w', 'extra']]], ['', 'n', 'p', [['a', 'b', 'w']]], ['t', 'n', 'p', [['a', 7, 'w']]]]) {
    assert.throws(() => declaredSites([bad]), /Malformed mutation site #0/, JSON.stringify(bad))
  }
  assert.throws(() => declaredSites(null), /No mutation sites declared/)
})

test('the inventory is written from the list, sorted and one site per line; a missing or malformed file is refused, never an empty floor', t => {
  const file = join(tempDir(t, 'mutation-ledger-'), 'inventory.json')
  const messages = []
  assert.equal(useInventory(sites(), file, ['node', 'run.mjs', UPDATE_FLAG], message => messages.push(message)), true, 'with the flag nothing runs')
  assert.match(messages[0], /3 sites/)
  const text = readFileSync(file, 'utf8')
  assert.equal(text, renderInventory(sites()))
  assert.deepEqual(text.split('\n').slice(1, -2).map(line => /^ {2}"[^\n]+": \d+,?$/u.test(line)), [true, true, true], 'one site per line, for a diff to name what changed')
  assert.deepEqual(Object.keys(JSON.parse(text)), Object.keys(JSON.parse(text)).sort(), 'sorted, so an insertion moves one line')
  assert.deepEqual(readInventory(file), countSites(sites()))
  assert.equal(renderInventory([...sites()].reverse()), text, 'the order of the list does not change the file')

  messages.length = 0
  assert.equal(useInventory(sites(), file, ['node', 'run.mjs'], message => messages.push(message)), false, 'without the flag the run goes on')
  assert.deepEqual(messages, [], 'nothing to report while the list matches')
  const grown = sites(); grown[0][3].push(['m', 'n', 'w'])
  useInventory(grown, file, ['node', 'run.mjs'], message => messages.push(message))
  assert.match(messages.join('\n'), /1 mutation\(s\) beyond the inventory .*1 site\)\. Run with --update-inventory/)
  const dropped = sites(); dropped[0][3].pop()
  assert.throws(() => useInventory(dropped, file, ['node', 'run.mjs'], () => {}), /lost entries its inventory records/)

  assert.throws(() => readInventory(join(tempDir(t, 'mutation-ledger-'), 'missing.json')), /No readable mutation inventory .*Create it with --update-inventory/)
  for (const bad of ['{}', '[]', 'null', '{"a": 0}', '{"a": "2"}', '{"a": 1.5}', 'not json']) {
    writeFileSync(file, bad)
    assert.throws(() => readInventory(file), /Malformed mutation inventory|No readable mutation inventory/, bad)
  }
})

test('a chunk renamed by a new pin keeps its site key; another file or a dropped mutation does not', () => {
  const site = (path, mutations = [['a', 'b', 'why']]) => ['tests/x.test.mjs', 'x', path, mutations]
  const dir = 'node_modules/@chronolog/peer-session/chunks/'
  const inventory = countSites([site(dir + 'chunk-JU4CDHQK.mjs')])
  assert.deepEqual(checkInventory([site(dir + 'chunk-ABCD2345.mjs')], inventory), [])
  assert.throws(() => checkInventory([site('node_modules/@chronolog/peer-session/index.mjs')], inventory), /lost entries its inventory records/)
  assert.throws(() => checkInventory([], inventory), /lost entries|declare/)
})

test('the committed inventories are satisfied by the lists the runners declare, so an entry lost from a list fails here, not an hour into a run', async () => {
  for (const [module, inventory] of [['test-mutations.mjs', 'scripts/test-mutations.inventory.json'], ['test-riscv-mutations.mjs', 'scripts/test-riscv-mutations.inventory.json']]) {
    const { sites: declared, inventory: file } = await import('../scripts/' + module)
    assert.equal(file, inventory, module + ' names its committed inventory')
    assert.ok(declared.length > 0)
    checkInventory(declared, readInventory(join(root, inventory)))
  }
})

test('a mutation run copies every tracked file, staged or committed, and neither an untracked one nor one deleted from the tree', t => {
  const repo = tempDir(t, 'mutation-copy-')
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
  git('init', '-q')
  for (const name of ['imported.mjs', 'read by a test.txt', 'gone.mjs', 'untracked.mjs']) writeFileSync(join(repo, name), '')
  git('add', 'imported.mjs', 'read by a test.txt', 'gone.mjs')
  rmSync(join(repo, 'gone.mjs'))
  assert.deepEqual(trackedFiles(repo), ['imported.mjs', 'read by a test.txt'])
})

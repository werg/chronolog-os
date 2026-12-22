// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  commutationDecision, profileCommutation, rebasePlan, replayableProcess, reportCard,
} from '../packages/wasm-os/src/interaction.mjs'
import { profileBuild, profilePackage, withProfile } from '../scripts/desktop-apps/profile.mjs'
import { present } from './present.mjs'

const file = new URL('../examples/portable/mandelbrot.json', import.meta.url)
const bytes = readFileSync(file, 'utf8')
const mandelbrot = JSON.parse(bytes)
const shipped = mandelbrot.profile
const build = profileBuild(mandelbrot)
const [tap, zoom, palette, reset] = [[-1, 3, 4], [1, 0, 0], [2, 0, 0], [3, 0, 0]]
const outcome = (profile, a, b) => {
  const index = name => profile.classes.findIndex(c => c.name === name)
  const [x, y] = [index(a), index(b)].sort((m, n) => m - n)
  return profile.pairs.find(row => row.a === x && row.b === y)
}

test('the same seeds give the same profile, and the shipped Mandelbrot profile reproduces', async () => {
  const options = { seeds:[5, 9], samples:6, walk:3 }
  const first = await profilePackage(mandelbrot, options)
  assert.deepEqual(await profilePackage(structuredClone(mandelbrot), options), first, 'profiles must be deterministic')
  assert.notDeepEqual((await profilePackage(mandelbrot, { ...options, seeds:[6, 9] })).pairs, first.pairs)
  assert.deepEqual(await profilePackage(mandelbrot), shipped, 'the shipped profile must reproduce from its seeds')
  assert.equal(withProfile(mandelbrot, shipped), bytes, 'the profile is the last field of the package')
})

test('Mandelbrot: zooms commute with each other and with the palette, reset does not', () => {
  assert.equal(shipped.build, '32e5a51d7c683e2319255aa6e97bc1cca0222ead5b74343f836d107eb358b169',
    'the profile names the package without its profile')
  assert.equal(build, shipped.build)
  const table = Object.fromEntries([
    ['Zoom in', 'Zoom in'], ['Zoom in', 'Palette'], ['Zoom in', 'Reset view'], ['Palette', 'Reset view'],
    ['Tap', 'Palette'], ['Tap', 'Reset view'], ['Tap', 'Tap'], ['Tap', 'Zoom in'],
  ].map(([a, b]) => [a + ' · ' + b, outcome(shipped, a, b).outcome]))
  assert.deepEqual(table, {
    'Zoom in · Zoom in':'always', 'Zoom in · Palette':'always', 'Zoom in · Reset view':'never',
    'Palette · Reset view':'always', 'Tap · Palette':'always', 'Tap · Reset view':'never',
    'Tap · Tap':'never', 'Tap · Zoom in':'conditional',
  })
  // A tap at the centre only halves the scale, exactly like Zoom in.
  assert.deepEqual(outcome(shipped, 'Tap', 'Zoom in').when, [['is', 0, [0, 1], [60, 50]]])
  assert.deepEqual(outcome(shipped, 'Zoom in', 'Reset view').counterexample.follow, [])
})

test('a profile can skip the local experiment or hold an input for review, and nothing else', () => {
  const decide = (a, b, profile = shipped, id = build) => commutationDecision(profile, id, a, b).decision
  assert.equal(decide(zoom, palette), 'skip')
  assert.equal(decide(palette, zoom), 'skip')
  assert.equal(decide(zoom, zoom, undefined, undefined), 'skip', 'identical inputs need no profile')
  assert.equal(decide(zoom, palette, shipped, 'f'.repeat(64)), 'experiment', 'a profile for another build is ignored')
  assert.equal(decide(zoom, palette, { ...shipped, format:'other' }), 'experiment')
  assert.equal(decide(zoom, reset), 'review', 'never pairs go straight to review')
  assert.deepEqual(commutationDecision(shipped, build, reset, zoom).pair, ['Zoom in', 'Reset view'])
  assert.equal(decide([-1, 60, 50], zoom), 'skip')
  assert.equal(decide(zoom, [-1, 60, 50]), 'skip')
  assert.equal(decide(tap, zoom), 'experiment', 'an unmet condition falls back to the live experiment')
  assert.equal(decide([9, 0, 0], zoom), 'experiment', 'an unclassified input falls back to the live experiment')
  assert.equal(decide(tap, [-1, 5, 6]), 'review')
  assert.deepEqual(rebasePlan(shipped, build, [zoom, palette, zoom], zoom), { decision:'skip', reason:'profile', total:3 })
  assert.deepEqual(rebasePlan(undefined, /** @type {any} no profile, so no build to match */ (undefined), [zoom, zoom], zoom), { decision:'skip', reason:'identical', total:2 })
  assert.deepEqual(rebasePlan(shipped, build, [palette, tap, reset], zoom),
    { decision:'review', reason:'never', pair:['Zoom in', 'Reset view'], index:2, total:3,
      counterexample:outcome(shipped, 'Zoom in', 'Reset view').counterexample },
    'one pair that never commutes holds the input')
  assert.equal(rebasePlan(shipped, build, [palette, tap], zoom).decision, 'experiment')
  assert.equal(rebasePlan(shipped, build, [], zoom).decision, 'experiment')
})

test('the report card follows the capabilities and the profile for this build', () => {
  const card = reportCard({ build, profile:shipped, rewind:true, fork:true, verify:true })
  assert.deepEqual(card.rows, [['Rewind', true], ['Fork', true], ['Merge disjoint edits', true], ['Verified replay', true]])
  assert.match(card.commutation, /Commute: .*Zoom in \+ Zoom in.*Zoom in \+ Palette/)
  assert.match(card.commutation, /Depends: Tap \+ Zoom in when Tap x,y = 60,50/)
  assert.match(card.commutation, /Order matters: .*Zoom in \+ Reset view/)
  const other = reportCard({ build:'f'.repeat(64), profile:shipped, fork:true })
  assert.deepEqual(other.rows.map(([, ok]) => ok), [false, true, false, false])
  assert.match(other.commutation, /No profile for this build/)
})

// A toy counter whose hide and show keep a hidden copy. Odd values refuse
// 'half'. The observation covers only the visible number.
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function toy({ unsafe = false } = {}) {
  return replayableProcess({
    build:'toy', surface:'visible', discover:() => [['show']],
    open:async () => {
      let state
      return {
        restore:s => { state = structuredClone(s); return { rest:true, effects:[], cost:0 } },
        apply:(/** @type {any[]} */ [op, n]) => { // each command is a toy operation and its number
          if (op === 'add') state.n += n
          else if (op === 'hide') state.hidden = state.n
          else if (op === 'show') state.n = state.hidden
          else if (op === 'mul') state.n *= n
          else if (op === 'half') {
            if (state.n % 2) throw Error('odd')
            state.n /= 2
          }
          return { rest:true, effects:unsafe ? ['mail'] : [], cost:1 }
        },
        observe:() => digest(state.n), checkpoint:() => state, close() {},
      }
    },
  })
}
const toyClasses = [{ name:'add', when:['add', null], args:['n'] }, { name:'hide', when:['hide'] },
  { name:'half', when:['half'] }, { name:'mul', when:['mul', null], args:['n'] }]
const toyProfile = (options = {}) => profileCommutation({
  process:toy(options), build:digest('toy'), classes:toyClasses, start:{ build:'toy', state:{ n:2, hidden:0 } },
  generate:(index, rand) => index === 3 ? ['mul', 1 + rand(3)] :
    index ? toyClasses[index].when.slice() : ['add', [0, 2, rand(3)][rand(3)]],
  seeds:[1, 2], walk:0, samples:6, minSamples:2,
})

test('the profiler keeps the shortest follow-up, learns conditions and ignores refused inputs', async () => {
  const profile = await toyProfile()
  const row = (a, b) => profile.pairs.find(r => r.a === a && r.b === b)
  // add 0 leaves the number alone. Any other add changes what hide keeps.
  assert.equal(present(row(0, 1)).outcome, 'conditional')
  assert.deepEqual(present(row(0, 1)).when, [['is', 0, 0, 0]])
  // add k then mul m equals mul m then add k only for k = 0 or m = 1. The
  // learned rule keeps one side of that disjunction and never a wider atom.
  assert.deepEqual(present(row(0, 3)).when, [['is', 1, 0, 1]], 'a condition never covers a differing sample')
  assert.deepEqual(present(present(row(0, 1)).counterexample).follow, [['show']], 'the shortest distinguishing follow-up is kept')
  // half refuses an odd number, so add 1 is refused in one order only.
  assert.equal(present(row(0, 2)).outcome, 'conditional')
  assert.equal(present(row(0, 0)).outcome, 'always')
  assert.deepEqual(present(row(2, 2)).samples, { same:0, different:0, identical:12, skipped:0 })
  assert.equal(present(row(2, 2)).outcome, 'always')
  assert.equal(profile.pairs.reduce((n, r) => n + r.samples.skipped, 0), 0)
  const refused = await profileCommutation({
    process:toy(), build:digest('toy'), classes:toyClasses, start:{ build:'toy', state:{ n:3, hidden:0 } },
    generate:(index) => index ? toyClasses[index].when.slice() : ['add', 1], seeds:[1], walk:0, samples:2, minSamples:1,
  })
  assert.deepEqual(present(refused.pairs.find(r => r.a === 1 && r.b === 2)).samples,
    { same:0, different:0, identical:0, skipped:2 }, 'an input refused alone is not evidence')
  await assert.rejects(toyProfile({ unsafe:true }), /unsafe boundary/, 'driver isolation failures stop the profile')
})

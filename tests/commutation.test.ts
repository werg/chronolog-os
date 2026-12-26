// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  commutationDecision, profileCommutation, rebasePlan, replayableProcess,
} from '../packages/wasm-os/src/interaction.ts'
import { profileBuild } from '../scripts/desktop-apps/profile.ts'
import { present } from './present.ts'

const file = new URL('../examples/portable/mandelbrot.json', import.meta.url)
const mandelbrot = JSON.parse(readFileSync(file, 'utf8'))
const shipped = mandelbrot.profile
const build = profileBuild(mandelbrot)
const [tap, zoom, palette, reset] = [[-1, 3, 4], [1, 0, 0], [2, 0, 0], [3, 0, 0]]
type Profile = typeof shipped
const outcome = (profile: Profile, a: string, b: string) => {
  const index = (name: string) => profile.classes.findIndex((c: { name: string }) => c.name === name)
  const [x, y] = [index(a), index(b)].sort((m, n) => m - n)
  return profile.pairs.find((row: { a: number, b: number }) => row.a === x && row.b === y)
}

test('a profile can skip the local experiment or hold an input for review, and nothing else', () => {
  const decide = (a: number[], b: number[], profile: Profile | undefined = shipped, id: string | undefined = build) => commutationDecision(profile, id, a, b).decision
  assert.equal(decide(zoom, palette), 'skip')
  assert.equal(decide(palette, zoom), 'skip')
  assert.equal(decide(zoom, zoom, undefined, undefined), 'skip', 'identical inputs need no profile')
  assert.equal(decide(zoom, palette, shipped, 'f'.repeat(64)), 'experiment', 'a profile for another build is ignored')
  assert.equal(decide(zoom, reset), 'review', 'never pairs go straight to review')
  assert.deepEqual(commutationDecision(shipped, build, reset, zoom).pair, ['Zoom in', 'Reset view'])
  assert.equal(decide([-1, 60, 50], zoom), 'skip')
  assert.equal(decide(zoom, [-1, 60, 50]), 'skip')
  assert.equal(decide(tap, zoom), 'experiment', 'an unmet condition falls back to the live experiment')
  assert.equal(decide([9, 0, 0], zoom), 'experiment', 'an unclassified input falls back to the live experiment')
  assert.equal(decide(tap, [-1, 5, 6]), 'review')
  assert.deepEqual(rebasePlan(shipped, build, [zoom, palette, zoom], zoom), { decision:'skip', reason:'profile', total:3 })
  assert.deepEqual(rebasePlan(undefined, undefined as unknown as string, [zoom, zoom], zoom), { decision:'skip', reason:'identical', total:2 })
  assert.deepEqual(rebasePlan(shipped, build, [palette, tap, reset], zoom),
    { decision:'review', reason:'never', pair:['Zoom in', 'Reset view'], index:2, total:3,
      counterexample:outcome(shipped, 'Zoom in', 'Reset view').counterexample },
    'one pair that never commutes holds the input')
  assert.equal(rebasePlan(shipped, build, [palette, tap], zoom).decision, 'experiment')
  assert.equal(rebasePlan(shipped, build, [], zoom).decision, 'experiment')
})

// A toy counter whose hide and show keep a hidden copy. Odd values refuse
// 'half'. The observation covers only the visible number.
type ToyState = { n: number, hidden: number }
type ToyCommand = [string, number?]
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function toy({ unsafe = false } = {}) {
  return replayableProcess({
    build:'toy', surface:'visible', discover:() => [['show'] as ToyCommand],
    open:async () => {
      let state: ToyState = { n: 0, hidden: 0 }
      return {
        restore: (s: ToyState) => { state = structuredClone(s); return { rest:true, effects:[], cost:0 } },
        apply: ([op, n]: ToyCommand) => { // each command is a toy operation and its number
          if (op === 'add') state.n += n ?? 0
          else if (op === 'hide') state.hidden = state.n
          else if (op === 'show') state.n = state.hidden
          else if (op === 'mul') state.n *= n ?? 1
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
  generate:(index, rand): ToyCommand => index === 3 ? ['mul', 1 + rand(3)] :
    index ? [present(toyClasses[index]).when[0] as string] : ['add', [0, 2, rand(3)][rand(3)]],
  seeds:[1, 2], walk:0, samples:6, minSamples:2,
})

test('the profiler keeps the shortest follow-up, learns conditions and ignores refused inputs', async () => {
  const profile = await toyProfile()
  const row = (a: number, b: number) => profile.pairs.find(r => r.a === a && r.b === b)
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
  const refused = await profileCommutation({
    process:toy(), build:digest('toy'), classes:toyClasses, start:{ build:'toy', state:{ n:3, hidden:0 } },
    generate:(index): ToyCommand => index ? present(toyClasses[index]).when.slice() as ToyCommand : ['add', 1], seeds:[1], walk:0, samples:2, minSamples:1,
  })
  assert.deepEqual(present(refused.pairs.find(r => r.a === 1 && r.b === 2)).samples,
    { same:0, different:0, identical:0, skipped:2 }, 'an input refused alone is not evidence')
  await assert.rejects(toyProfile({ unsafe:true }), /unsafe boundary/, 'driver isolation failures stop the profile')
})

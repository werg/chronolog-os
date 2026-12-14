// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [modulePath = fileURLToPath(new URL('../../artifacts/desktop/doom-engine/engine.mjs', import.meta.url)),
  wadPath = fileURLToPath(new URL('../../artifacts/desktop/doom-data/freedoom2.wad', import.meta.url))] = process.argv.slice(2)
const { createEngine, ticRate, width, height } = await import(pathToFileURL(resolve(modulePath)))
const wad = await readFile(wadPath)
const create = seat => createEngine({ wad, seat })
const left = await create(0)
const right = await create(1)
const start = left.players()
assert.equal(ticRate, 35)
assert.deepEqual([width, height], [320, 200])
assert.deepEqual(start.map(player => [player.x, player.y]), [[-192, -192], [-192, -240]])
assert.ok(start.every(player => player.alive && player.health === 100))
assert.deepEqual(right.players(), start)
assert.equal(right.stateDigest(), left.stateDigest())

const leftFrame = left.frame().rgba
const rightFrame = right.frame().rgba
assert.ok(leftFrame.some((byte, index) => byte !== rightFrame[index]), 'initial seat views differ')
assert.ok(leftFrame.every((byte, index) => index % 4 !== 3 || byte === 255), 'browser pixels are opaque RGBA')
const before = left.stateDigest()
assert.throws(() => left.tick({ inputs: [{}, { forward: 51 }] }), /-50 through 50/)
assert.throws(() => left.tick({ inputs: [{}] }), /two inputs/)
assert.equal(left.tic, 0)
assert.equal(left.stateDigest(), before)

let first, saved
const script = i => i < 35 ? [{ forward: 25 }, { side: 16 }]
  : i < 70 ? [{ turn: 320, fire: true }, { forward: 25 }] : [{}, {}]
const later = []
for (let i = 0; i < 350; i++) {
  const inputs = script(i)
  if (i === 50) saved = left.save()
  assert.equal(left.tick({ inputs }), i + 1)
  assert.equal(right.tick({ inputs, render: i % 17 === 0 }), i + 1)
  const digest = left.stateDigest()
  if (i === 0) first = digest
  if (i >= 50) later.push(digest)
  assert.equal(digest, right.stateDigest(), `native co-op parity at tic ${i + 1}`)
}
const end = left.players()
assert.deepEqual(right.players(), end)
assert.notEqual(end[0].x, start[0].x)
assert.notEqual(end[1].y, start[1].y)
assert.equal(end[0].ammo, 47)
assert.equal(left.stateDigest(), '3c5f5f24e038c4c3')

// A save from one seat resumes in a fresh engine for the other seat and in
// place after the saver moved on. Both replay the same later tics exactly.
assert.ok(saved instanceof Uint8Array && saved.length < 32 * 1024 * 1024, 'checkpoint fits the Desktop limit')
const joined = await create(1)
assert.equal(joined.restore(saved), 50)
assert.equal(joined.tic, 50)
const rewound = left
assert.equal(rewound.restore(saved), 50)
assert.deepEqual(rewound.save(), saved, 'restore then save returns the same bytes')
for (let i = 50; i < 350; i++) {
  joined.tick({ inputs: script(i), render: false })
  rewound.tick({ inputs: script(i), render: i % 5 === 0 })
  assert.equal(joined.stateDigest(), later[i - 50], `restored parity at tic ${i + 1}`)
  assert.equal(rewound.stateDigest(), later[i - 50], `rewound parity at tic ${i + 1}`)
}
assert.deepEqual(joined.players(), end)
const settled = joined.stateDigest()
const damaged = saved.slice()
damaged[0] ^= 1
assert.throws(() => joined.restore(damaged), /not an Emscripten capture checkpoint/)
assert.throws(() => joined.restore(saved.subarray(0, saved.length - 1)), /truncated checkpoint|trailing/)
const foreign = saved.slice()
const text = new TextDecoder().decode(foreign.subarray(0, 4096))
const at = text.indexOf('"build":"') + 9
foreign[at] = foreign[at] === 48 ? 49 : 48
assert.throws(() => joined.restore(foreign), /different build/)
assert.equal(joined.tic, 350)
assert.equal(joined.stateDigest(), settled, 'a rejected checkpoint leaves the engine unchanged')
joined.tick({ inputs: [{}, {}], render: true })
const changed = await create(1)
changed.tick({ inputs: [{ forward: -25 }, { side: 16 }], render: false })
assert.notEqual(changed.stateDigest(), first)
await assert.rejects(createEngine({ wad: Uint8Array.of(0, 0) }), /IWAD/)
console.log(`Freedoom co-op: 350 matching native tics across render schedules, two moving seats, divergent input and invalid input checked; a ${saved.length}-byte save resumed 300 matching tics in a fresh seat and in place.`)

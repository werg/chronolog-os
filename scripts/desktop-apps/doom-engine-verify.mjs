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

let first
for (let i = 0; i < 350; i++) {
  const inputs = i < 35 ? [{ forward: 25 }, { side: 16 }]
    : i < 70 ? [{ turn: 320, fire: true }, { forward: 25 }] : [{}, {}]
  assert.equal(left.tick({ inputs }), i + 1)
  assert.equal(right.tick({ inputs, render: i % 17 === 0 }), i + 1)
  const digest = left.stateDigest()
  if (i === 0) first = digest
  assert.equal(digest, right.stateDigest(), `native co-op parity at tic ${i + 1}`)
}
const end = left.players()
assert.deepEqual(right.players(), end)
assert.notEqual(end[0].x, start[0].x)
assert.notEqual(end[1].y, start[1].y)
assert.equal(end[0].ammo, 47)
assert.equal(left.stateDigest(), '3c5f5f24e038c4c3')
const changed = await create(1)
changed.tick({ inputs: [{ forward: -25 }, { side: 16 }], render: false })
assert.notEqual(changed.stateDigest(), first)
await assert.rejects(createEngine({ wad: Uint8Array.of(0, 0) }), /IWAD/)
console.log('Freedoom co-op: 350 matching native tics across render schedules, two moving seats, divergent input and invalid input checked.')

// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

const [modulePath = fileURLToPath(new URL('../../artifacts/desktop/doom-engine/engine.mjs', import.meta.url)),
  wadPath = fileURLToPath(new URL('../../artifacts/desktop/doom-data/freedoom2.wad', import.meta.url))] = process.argv.slice(2)
interface DoomPlayer { x: number, y: number, alive: boolean, health: number, ammo: number }
interface DoomSound { name: string, x?: number, y?: number }
interface DoomEngine {
  tic: number
  tick: (opts: { inputs: Record<string, unknown>[], render?: boolean }) => number
  save: () => Uint8Array
  restore: (bytes: Uint8Array) => number
  frame: () => { rgba: Uint8ClampedArray }
  stateDigest: () => string
  sounds: () => DoomSound[]
  players: () => DoomPlayer[]
}
const { createEngine, ticRate, width, height } = (await import(pathToFileURL(resolve(modulePath)).href)) as {
  createEngine: (opts: { wad: Uint8Array, seat?: number, seats?: number }) => Promise<DoomEngine>
  ticRate: number
  width: number
  height: number
}
const wad = await readFile(wadPath)
const create = (seat: number) => createEngine({ wad, seat })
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
assert.throws(() => left.tick({ inputs: [{}] }), /needs 2 inputs/)
assert.equal(left.tic, 0)
assert.equal(left.stateDigest(), before)

let first: string | undefined, saved!: Uint8Array
const script = (i: number) => i < 35 ? [{ forward: 25 }, { side: 16 }]
  : i < 70 ? [{ turn: 320, fire: true }, { forward: 25 }] : [{}, {}]
const later: string[] = []
// The sounds each tic started: output for the page, the same whichever seat is shown, and never
// state (the digests below are the ones the engine had before it reported sounds)
const heard: { name: string, x?: number, y?: number }[][] = []
for (let i = 0; i < 350; i++) {
  const inputs = script(i)
  if (i === 50) saved = left.save()
  assert.equal(left.tick({ inputs }), i + 1)
  assert.equal(right.tick({ inputs, render: i % 17 === 0 }), i + 1)
  const digest = left.stateDigest()
  if (i === 0) first = digest
  if (i >= 50) later.push(digest)
  assert.equal(digest, right.stateDigest(), `native co-op parity at tic ${i + 1}`)
  heard.push(left.sounds())
  assert.deepEqual(right.sounds(), heard[i], `the same sounds in either seat's view at tic ${i + 1}`)
}
const pistol = heard.flat().filter(sound => sound.name === 'pistol')
assert.ok(pistol.length >= 2, 'the firing marine is heard')
assert.ok(pistol.every(sound => Number.isFinite(sound.x) && Number.isFinite(sound.y)), 'a shot is heard from where it was fired')
const end = left.players()
assert.deepEqual(right.players(), end)
assert.notEqual(end[0]?.x, start[0]?.x)
assert.notEqual(end[1]?.y, start[1]?.y)
assert.equal(end[0]?.ammo, 47)
assert.equal(left.stateDigest(), '3c5f5f24e038c4c3')

// A save from one seat resumes in a fresh engine for the other seat and in
// place after the saver moved on. Both replay the same later tics exactly.
assert.ok(saved instanceof Uint8Array && gzipSync(saved).length < 4 * 1024 * 1024, 'a compressed save fits a 4 MiB snapshot chunk')
const joined = await create(1)
assert.equal(joined.restore(saved), 50)
assert.equal(joined.tic, 50)
const rewound = left
assert.equal(rewound.restore(saved), 50)
assert.deepEqual(rewound.save(), saved, 'restore then save returns the same bytes')
for (let i = 50; i < 350; i++) {
  joined.tick({ inputs: script(i), render: false })
  rewound.tick({ inputs: script(i), render: i % 5 === 0 })
  assert.deepEqual(rewound.sounds(), heard[i], `a replayed tic starts the same sounds at tic ${i + 1}`)
  assert.equal(joined.stateDigest(), later[i - 50], `restored parity at tic ${i + 1}`)
  assert.equal(rewound.stateDigest(), later[i - 50], `rewound parity at tic ${i + 1}`)
}
assert.deepEqual(joined.players(), end)
const settled = joined.stateDigest()
const damaged = saved.slice()
damaged[0] = (damaged[0] ?? 0) ^ 1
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

// Four marines from MAP01's four co-op starts, each driven differently.
await assert.rejects(createEngine({ wad, seats: 5 }), /seats must be an integer from 2 through 4/)
await assert.rejects(createEngine({ wad, seats: 4, seat: 4 }), /seat must be an integer from 0 through 3/)
const four = (seat: number) => createEngine({ wad, seat, seats: 4 })
const [north, south] = await Promise.all([four(0), four(3)])
const opening = north.players()
assert.deepEqual(opening.map(player => [player.x, player.y]), [[-192, -192], [-192, -240], [-192, -144], [-192, -96]])
assert.ok(opening.every(player => player.alive && player.health === 100))
assert.equal(north.stateDigest(), south.stateDigest())
assert.ok(north.frame().rgba.some((byte, index) => byte !== south.frame().rgba[index]), 'seat 3 sees its own view')
assert.throws(() => north.tick({ inputs: [{}, {}] }), /needs 4 inputs/)
assert.throws(() => joined.restore(north.save()), /4 seats, this engine 2/)
const squad = (i: number) => [
  { forward: 25, turn: i < 70 ? 0 : 160 },
  { side: 16, forward: i < 35 ? 25 : 0 },
  { forward: 25, turn: i % 70 < 35 ? 200 : -200, fire: i % 9 === 0 },
  { forward: i < 50 ? 25 : -25, side: -16, use: i % 40 === 0 },
]
let squadSave!: Uint8Array
const squadLater: string[] = []
for (let i = 0; i < 280; i++) {
  if (i === 60) squadSave = south.save()
  north.tick({ inputs: squad(i) })
  south.tick({ inputs: squad(i), render: i % 13 === 0 })
  const digest = north.stateDigest()
  assert.equal(digest, south.stateDigest(), `four-seat parity at tic ${i + 1}`)
  if (i >= 60) squadLater.push(digest)
}
const squadEnd = north.players()
assert.deepEqual(south.players(), squadEnd)
squadEnd.forEach((player, index) => assert.ok(player.x !== opening[index]?.x || player.y !== opening[index]?.y, `seat ${index} moved`))
assert.ok(gzipSync(squadSave).length < 4 * 1024 * 1024, 'a compressed four-seat save fits a 4 MiB snapshot chunk')
const squadJoin = await four(1)
assert.equal(squadJoin.restore(squadSave), 60)
for (let i = 60; i < 280; i++) {
  squadJoin.tick({ inputs: squad(i), render: i === 279 })
  assert.equal(squadJoin.stateDigest(), squadLater[i - 60], `four-seat restored parity at tic ${i + 1}`)
}
assert.deepEqual(squadJoin.players(), squadEnd)
assert.equal(north.stateDigest(), '7766cf54390cd335')
console.log(`Freedoom co-op: 350 matching native tics across render schedules, two moving seats, divergent input and invalid input checked; a ${saved.length}-byte save (${gzipSync(saved).length} gzip) resumed 300 matching tics in a fresh seat and in place.`)
console.log(`Freedoom four seats: 280 matching tics, four moving marines, a seat-3 save (${gzipSync(squadSave).length} gzip) resumed in seat 1; final digest ${north.stateDigest()}.`)

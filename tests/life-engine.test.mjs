// SPDX-License-Identifier: MIT
// The shared Life engine against a plain JavaScript model of the same rules, its
// save/restore contract, and the cost of re-simulating ticks during a rollback.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { board, buildLifeEngine } from '../scripts/desktop-apps/life-engine-build.mjs'

const glider = [[1, 0], [2, 1], [0, 2], [1, 2], [2, 2]]
const pulsar = [[2, 0], [3, 0], [4, 0], [8, 0], [9, 0], [10, 0], [0, 2], [5, 2], [7, 2], [12, 2], [0, 3], [5, 3], [7, 3],
  [12, 3], [0, 4], [5, 4], [7, 4], [12, 4], [2, 5], [3, 5], [4, 5], [8, 5], [9, 5], [10, 5], [2, 7], [3, 7], [4, 7], [8, 7],
  [9, 7], [10, 7], [0, 8], [5, 8], [7, 8], [12, 8], [0, 9], [5, 9], [7, 9], [12, 9], [0, 10], [5, 10], [7, 10], [12, 10],
  [2, 12], [3, 12], [4, 12], [8, 12], [9, 12], [10, 12]]
// The Gosper glider gun, 36 cells in a 36x9 box
const gun = [[24, 0], [22, 1], [24, 1], [12, 2], [13, 2], [20, 2], [21, 2], [34, 2], [35, 2], [11, 3], [15, 3], [20, 3],
  [21, 3], [34, 3], [35, 3], [0, 4], [1, 4], [10, 4], [16, 4], [20, 4], [21, 4], [0, 5], [1, 5], [10, 5], [14, 5], [16, 5],
  [17, 5], [22, 5], [24, 5], [10, 6], [16, 6], [24, 6], [11, 7], [15, 7], [12, 8], [13, 8]]

// The reference: the same header, cells and op semantics, written for clarity.
function model(width, height) {
  const cells = new Uint8Array(width * height)
  const h = { generation: 0, paused: 0, tick: 0, period: 2, phase: 0 }
  let stepping = false
  const plot = (x, y, alive) => {
    const i = (y % height) * width + (x % width)
    cells[i] = alive ? (cells[i] || 1) : 0
  }
  function generation() {
    const next = new Uint8Array(cells.length)
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      let n = 0
      for (const [dx, dy] of [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]])
        n += cells[((y + dy + height) % height) * width + (x + dx + width) % width] ? 1 : 0
      const cur = cells[y * width + x]
      next[y * width + x] = cur ? (n === 2 || n === 3 ? Math.min(cur + 1, 255) : 0) : (n === 3 ? 1 : 0)
    }
    cells.set(next)
    h.generation++
  }
  return {
    apply(op, x, y, a, b) {
      x %= width; y %= height
      if (op === 1 || op === 2) {
        let x1 = a % width, y1 = b % height
        const dx = Math.abs(x1 - x), dy = -Math.abs(y1 - y), sx = x < x1 ? 1 : -1, sy = y < y1 ? 1 : -1
        let err = dx + dy
        for (;;) {
          plot(x, y, op === 1)
          if (x === x1 && y === y1) break
          const e2 = 2 * err
          if (e2 >= dy) { err += dy; x += sx }
          if (e2 <= dx) { err += dx; y += sy }
        }
      } else if (op === 3) {
        for (const [dx, dy] of glider) plot(x + (a & 1 ? 2 - dx : dx), y + (a & 2 ? 2 - dy : dy), true)
      } else if (op === 4) for (const [dx, dy] of pulsar) plot(x + dx, y + dy, true)
      else if (op === 5) h.paused = 1
      else if (op === 6) h.paused = 0
      else if (op === 7) stepping = true
      else if (op === 8) cells.fill(0)
      else if (op === 9) {
        let s = ((Math.imul(h.tick + 1, 0x9e3779b1) ^ ((x << 16) | y)) | 1) >>> 0
        for (let dy = 0; dy < 16; dy++) for (let dx = 0; dx < 16; dx++) {
          s = (s ^ (s << 13)) >>> 0; s = (s ^ (s >>> 17)) >>> 0; s = (s ^ (s << 5)) >>> 0
          plot(x + dx, y + dy, (s & 7) < 3)
        }
      } else if (op === 10) { h.period = x > 12 ? 12 : x || 1; h.phase = 0 }
      else if (op === 11) for (const [dx, dy] of gun) plot(x + (a & 1 ? 35 - dx : dx), y + (a & 2 ? 8 - dy : dy), true)
    },
    finish() {
      h.tick++
      if (h.paused) { if (stepping) generation() }
      else if (++h.phase >= h.period) { h.phase = 0; generation() }
      stepping = false
    },
    state() {
      const bytes = new Uint8Array(32 + cells.length)
      new Int32Array(bytes.buffer, 0, 8).set([0x3146494c, width, height, h.generation, h.paused, h.tick, h.period, h.phase])
      bytes.set(cells, 32)
      return bytes
    },
  }
}

function fnv(bytes) {
  let hash = 0xcbf29ce484222325n
  for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  return hash.toString(16).padStart(16, '0')
}

function random(seed) {
  let s = seed >>> 0 || 1
  return n => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n }
}

async function engineModule(t) {
  const directory = await mkdtemp(join(tmpdir(), 'chronolog-life-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const built = await buildLifeEngine(directory)
  const life = await import(pathToFileURL(join(directory, 'life-engine.mjs')))
  const digest = JSON.parse(await readFile(join(directory, 'life-engine.json'), 'utf8')).digest
  return { life, built, digest, boardBytes: Buffer.from(JSON.stringify(board)) }
}

test('the Wasm Life engine matches the reference model on random multi-seat ops', async t => {
  const { life, boardBytes } = await engineModule(t)
  const seats = 3
  const engine = await life.createEngine({ board: boardBytes, seats })
  const reference = model(board.width, board.height)
  for (const op of board.seed) reference.apply(op[0], op[1], op[2], op[3] ?? 0, op[4] ?? 0)
  assert.deepEqual(engine.save(), reference.state())
  const next = random(7)
  for (let tick = 0; tick < 400; tick++) {
    const inputs = Array.from({ length: seats }, () => next(4) ? { op: 0, x: 0, y: 0, a: 0, b: 0 } : {
      op: next(12), x: next(board.width), y: next(board.height), a: next(board.width), b: next(board.height),
    })
    for (const i of inputs) reference.apply(i.op, i.x, i.y, i.a, i.b)
    reference.finish()
    engine.tick({ inputs, render: tick % 50 === 0 })
    if (tick % 25 === 0 || tick === 399) {
      const expected = reference.state()
      assert.deepEqual(engine.save(), expected, 'state at tick ' + tick)
      assert.equal(engine.stateDigest(), fnv(expected))
    }
  }
  const [status] = engine.players()
  assert.equal(status.alive, [...reference.state().subarray(32)].filter(Boolean).length)
})

test('Life restores a saved state exactly, renders it, and refuses a foreign state', async t => {
  const { life, boardBytes } = await engineModule(t)
  const a = await life.createEngine({ board: boardBytes, seats: 2 })
  const b = await life.createEngine({ board: boardBytes, seats: 2 })
  const idle = { op: 0, x: 0, y: 0, a: 0, b: 0 }
  for (let i = 0; i < 30; i++) a.tick({ inputs: [i === 3 ? { ...idle, op: life.ops.soup, x: 40, y: 20 } : idle, idle], render: false })
  const saved = a.save()
  b.restore(saved)
  assert.equal(b.stateDigest(), a.stateDigest())
  a.tick({ inputs: [idle, idle], render: true })
  b.tick({ inputs: [idle, idle], render: true })
  assert.deepEqual(b.frame(), a.frame())
  // A restore renders at once: the frame shows the restored board, not the previous one.
  const fresh = await life.createEngine({ board: boardBytes, seats: 2 })
  fresh.restore(a.save())
  assert.deepEqual(fresh.frame(), a.frame())
  const bad = saved.slice()
  bad[4] = 7
  assert.throws(() => b.restore(bad), /Invalid Life state/)
  assert.throws(() => b.restore(saved.subarray(1)), /wrong size/)
  assert.throws(() => b.tick({ inputs: [idle] }), /needs 2 inputs/)
  assert.throws(() => b.tick({ inputs: [{ ...idle, op: 12 }, idle] }), /op must be/)
  // Paused boards advance on a step only; speed changes the period.
  const p = await life.createEngine({ board: boardBytes, seats: 1 })
  p.tick({ inputs: [{ ...idle, op: life.ops.pause }] })
  const generation = p.players()[0].generation
  for (let i = 0; i < 5; i++) p.tick({ inputs: [idle] })
  assert.equal(p.players()[0].generation, generation)
  p.tick({ inputs: [{ ...idle, op: life.ops.step }] })
  assert.equal(p.players()[0].generation, generation + 1)
  assert.equal(p.players()[0].paused, true)
})

// The cells a board shows, as sorted [x, y] pairs
function liveCells(engine) {
  const state = engine.save(), out = []
  for (let i = 32; i < state.length; i++) if (state[i]) out.push([(i - 32) % board.width, Math.floor((i - 32) / board.width)])
  return out
}
const sorted = cells => cells.map(c => [...c]).sort((p, q) => p[1] - q[1] || p[0] - q[0])

test('a stamp puts exactly its pattern on the board: the gun, mirrored and wrapped, and a glider', async t => {
  const { life, boardBytes } = await engineModule(t)
  const idle = { op: 0, x: 0, y: 0, a: 0, b: 0 }
  const engine = await life.createEngine({ board: boardBytes, seats: 2 })
  engine.tick({ inputs: [{ ...idle, op: life.ops.pause }, { ...idle, op: life.ops.clear }] })
  assert.deepEqual(liveCells(engine), [])
  // Seat 2 stamps a gun at (10, 20) while seat 1 does nothing: exactly the gun's 36 cells, nothing else
  engine.tick({ inputs: [idle, { ...idle, op: life.ops.gun, x: 10, y: 20 }] })
  assert.deepEqual(liveCells(engine), sorted(gun.map(([dx, dy]) => [10 + dx, 20 + dy])))
  assert.equal(engine.players()[0].alive, 36)
  assert.deepEqual(liveCells(engine).slice(0, 3), [[34, 20], [32, 21], [34, 21]])
  // Mirrored left-right (a = 1) at the right edge wraps around the torus
  engine.tick({ inputs: [{ ...idle, op: life.ops.clear }, idle] })
  engine.tick({ inputs: [{ ...idle, op: life.ops.gun, x: 80, y: 60, a: 1 }, idle] })
  const mirrored = sorted(gun.map(([dx, dy]) => [(80 + 35 - dx) % 96, (60 + dy) % 64]))
  assert.deepEqual(liveCells(engine), mirrored)
  assert.deepEqual(mirrored.slice(0, 4), [[3, 0], [9, 0], [18, 0], [19, 0]])
  // A glider facing 3 at (0, 0)
  engine.tick({ inputs: [{ ...idle, op: life.ops.clear }, { ...idle, op: life.ops.glider, x: 0, y: 0, a: 3 }] })
  assert.deepEqual(liveCells(engine), [[0, 0], [1, 0], [2, 0], [0, 1], [1, 2]])
  // A running gun fires: 30 generations later the board holds the gun and its first glider
  engine.tick({ inputs: [{ ...idle, op: life.ops.clear }, { ...idle, op: life.ops.gun, x: 2, y: 2 }] })
  for (let i = 0; i < 30; i++) engine.tick({ inputs: [{ ...idle, op: life.ops.step }, idle] })
  assert.equal(engine.players()[0].generation, 30)
  assert.equal(engine.players()[0].alive, 36 + 5)
  // An op past the last one is refused before it reaches the engine
  assert.throws(() => engine.tick({ inputs: [{ ...idle, op: 12 }, idle] }), /op must be an integer from 0 through 11/)
})

test('Life re-simulation cost per tick stays far below one 83 ms frame', async t => {
  const { life, boardBytes } = await engineModule(t)
  const engine = await life.createEngine({ board: boardBytes, seats: 4 })
  const idle = { op: 0, x: 0, y: 0, a: 0, b: 0 }
  engine.tick({ inputs: [{ ...idle, op: life.ops.speed, x: 1 }, idle, idle, idle], render: false })
  const start = engine.save()
  const ticks = 2000
  const began = performance.now()
  for (let i = 0; i < ticks; i++) engine.tick({ inputs: [idle, idle, idle, idle], render: false })
  const perTick = (performance.now() - began) / ticks
  const restoreStart = performance.now()
  for (let i = 0; i < 200; i++) engine.restore(start)
  const restore = (performance.now() - restoreStart) / 200
  console.log(`life 96x64: re-simulation ${(perTick * 1000).toFixed(1)} us/tick (one generation each), ` +
    `restore ${(restore * 1000).toFixed(1)} us, state ${start.length} bytes`)
  assert.ok(perTick < 5, 'a generation must cost well under the 12 Hz tick')
})

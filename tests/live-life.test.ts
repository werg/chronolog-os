// SPDX-License-Identifier: MIT
// The shared Game of Life as it is packaged (scripts/desktop-apps/life-proc.c, scripts/build-live-apps.ts), run as a process of
// a tree is, against a plain JavaScript model of the same rules.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { ContentAddressedStore, executeWasiProcV3, MemoryBytesStore, putWasmContinuationProgram,
  WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/peer-session/kernel'
import { readContinuationFile } from '../packages/wasm-os/src/continuation-file.ts'
import { liveLines } from '../packages/wasm-os/src/live-lines.ts'

const width = 96, height = 64
type Input = readonly [op: number, x: number, y: number, a: number, b: number, n: number]
interface Answer { tick: number, digest?: string, events?: unknown[], generation: number, alive: number, paused: boolean, speed: number }
interface Output { waitReason?: string, exitCode?: number, checkpointRoot: string, stdoutDelta?: string, stderrDelta?: string,
  frame?: { width: number, height: number, ops: { palette: string[], data: string }[] } }

const glider = [[1, 0], [2, 1], [0, 2], [1, 2], [2, 2]] as const
const pulsar = [[2, 0], [3, 0], [4, 0], [8, 0], [9, 0], [10, 0], [0, 2], [5, 2], [7, 2], [12, 2], [0, 3], [5, 3], [7, 3],
  [12, 3], [0, 4], [5, 4], [7, 4], [12, 4], [2, 5], [3, 5], [4, 5], [8, 5], [9, 5], [10, 5], [2, 7], [3, 7], [4, 7], [8, 7],
  [9, 7], [10, 7], [0, 8], [5, 8], [7, 8], [12, 8], [0, 9], [5, 9], [7, 9], [12, 9], [0, 10], [5, 10], [7, 10], [12, 10],
  [2, 12], [3, 12], [4, 12], [8, 12], [9, 12], [10, 12]] as const
// The Gosper glider gun, 36 cells in a 36x9 box
const gun = [[24, 0], [22, 1], [24, 1], [12, 2], [13, 2], [20, 2], [21, 2], [34, 2], [35, 2], [11, 3], [15, 3], [20, 3],
  [21, 3], [34, 3], [35, 3], [0, 4], [1, 4], [10, 4], [16, 4], [20, 4], [21, 4], [0, 5], [1, 5], [10, 5], [14, 5], [16, 5],
  [17, 5], [22, 5], [24, 5], [10, 6], [16, 6], [24, 6], [11, 7], [15, 7], [12, 8], [13, 8]] as const

// The reference: the same rules, written for clarity.
function model() {
  const cells = new Uint8Array(width * height)
  const h = { generation: 0, paused: 0, tick: 0, period: 2, phase: 0 }, done = new Array<number>(16).fill(0)
  let stepping = false
  const plot = (x: number, y: number, alive: boolean) => {
    const i = (y % height) * width + (x % width)
    cells[i] = alive ? (cells[i] || 1) : 0
  }
  function generation() {
    const next = new Uint8Array(cells.length)
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      let n = 0
      for (const [dx, dy] of [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]] as const)
        n += cells[((y + dy + height) % height) * width + (x + dx + width) % width] ? 1 : 0
      const cur = cells[y * width + x]
      next[y * width + x] = cur ? (n === 2 || n === 3 ? Math.min(cur + 1, 255) : 0) : (n === 3 ? 1 : 0)
    }
    cells.set(next)
    h.generation++
  }
  return {
    /** What a seat holds: done once for each number. */
    hold(seat: number, [op, x, y, a, b, n]: Input) {
      if (!op || done[seat] === n) return
      done[seat] = n
      this.apply(op, x, y, a, b)
    },
    apply(op: number, x: number, y: number, a = 0, b = 0) {
      if (op === 1 || op === 2) {
        const x1 = a, y1 = b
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
    cells: () => cells,
    shown: () => ({ generation: h.generation, alive: cells.filter(Boolean).length, paused: h.paused === 1, speed: h.period }),
    digest: () => fnv(Buffer.concat([Buffer.from(new Uint32Array([h.tick, h.generation, h.paused, h.period, h.phase, ...done]).buffer), cells])),
  }
}

function fnv(bytes: Uint8Array) {
  let hash = 0xcbf29ce484222325n
  for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  return hash.toString(16).padStart(16, '0')
}

function random(seed: number) {
  let s = seed >>> 0 || 1
  return (n: number) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n }
}

/** The packaged program, waiting for its first line. */
async function start(...argv: string[]) {
  const file = (kind: string) => readFileSync(new URL(`../packages/wasm-os-apps/artifacts/life.continuation.${kind}`, import.meta.url))
  const program = readContinuationFile(JSON.parse(file('json').toString()), new Uint8Array(file('wasm')), 'life')
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const descriptor = { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE,
    program: await putWasmContinuationProgram(cas, program, 'public'), maxMemoryBytes: program.maxMemoryBytes, maxFuel: 9e15 }
  const step = async (more: Record<string, unknown> = {}) => (await executeWasiProcV3({ cas, partition: 'public', context: {}, descriptor, inputs: { timeMs: 1000,
    quantum: { entry: '_start', argv: ['life', ...argv], tty: { cols: 80, rows: 25 }, quantumFuel: 2_000_000_000, maxFuel: 9e15, ...more } } })).output as unknown as Output
  const first = await step()
  return { first, send: (from: Output, data: string) => step({ checkpointRoot: from.checkpointRoot, deliveries: [{ kind: 'stdin', data }] }) }
}
const answers = (output: Output) => (output.stdoutDelta ?? '').split('\n').filter(Boolean).map(line => JSON.parse(line) as Answer)

function board(reference: ReturnType<typeof model>) {
  for (const [x, y, a] of [[6, 6, 0], [30, 10, 1]] as const) reference.apply(3, x, y, a)
  reference.apply(4, 58, 24)
  reference.apply(9, 14, 36)
  return reference
}

test('the packaged Life plays by the rules of the model, whatever several seats do', async () => {
  const seats = 3, reference = board(model()), next = random(7), numbers = [0, 0, 0]
  const { first, send } = await start('--seats', String(seats))
  assert.equal(first.waitReason, 'stdin', first.stderrDelta)
  const expected: Answer[] = [{ tick: 0, digest: reference.digest(), ...reference.shown() }]
  let text = liveLines(0, [], seats, { digest: true, draw: 0 })
  const held: Input[] = Array.from({ length: seats }, () => [0, 0, 0, 0, 0, 0])
  for (let tick = 0; tick < 400; tick++) {
    // A seat says something new now and then, and holds it until then
    held.forEach((_, seat) => { if (next(4) === 0) held[seat] = [1 + next(11), next(width), next(height), next(width), next(height), numbers[seat]! += 1] })
    held.forEach((input, seat) => reference.hold(seat, input))
    reference.finish()
    const ask = tick % 25 === 0 || tick === 399
    text += liveLines(tick, [[1, held.map(input => input[0] ? input.join(',') : '-')]], seats, ask ? { digest: true, draw: 0 } : {})
    if (ask) expected.push({ tick: tick + 1, digest: reference.digest(), ...reference.shown() })
  }
  const played = await send(first, text)
  assert.deepEqual(answers(played), expected)
  // The picture has each cell's age, up to where its color settles
  const { width: w, height: h, ops: [op] } = played.frame!, runs = Buffer.from(op!.data, 'base64'), pixels: number[] = []
  for (let i = 0; i < runs.length; i += 2) for (let k = 0; k < runs[i]!; k++) pixels.push(runs[i + 1]!)
  assert.deepEqual([w, h, op!.palette.length], [width, height, 33])
  assert.deepEqual(pixels, [...reference.cells()].map(age => Math.min(age, 32)))
})

test('Life says who did what as it happens, but not who draws', async () => {
  const { first, send } = await start('--seats', '3')
  const told = await send(first, liveLines(0, [[1, ['1,5,5,9,9,1', '3,7,7,0,0,1', '-']], [2, ['1,5,5,9,9,1', '3,7,7,0,0,1', '10,4,0,0,0,1']]], 3, { events: 0 }))
  assert.deepEqual(answers(told).map(({ tick, events }) => ({ tick, events })), [
    { tick: 1, events: [{ seat: 1, op: 3, x: 7 }] }, { tick: 3, events: [{ seat: 2, op: 10, x: 4 }] }], 'each once, however long it is held')
})

test('Life ignores an input that is none, and ends at a line that is none', async () => {
  const { first, send } = await start('--seats', '2')
  const quiet = answers(await send(first, liveLines(0, [[9, ['-', '-']]], 2, { digest: true })))
  for (const bad of ['12,0,0,0,0,1', '1,96,0,0,0,1', '1,0,64,0,0,1', '1,0,0,0,0', '1,0,0,0,0,0', 'x']) {
    assert.deepEqual(answers(await send(first, liveLines(0, [[9, [bad, '-']]], 2, { digest: true }))), quiet, bad)
  }
  const refused = await send(first, '3 1 d - -\n')
  assert.equal(refused.exitCode, 2)
  assert.equal(refused.stdoutDelta, 'life: line 1: the game is at tick 0\n', 'and answers nothing')
})

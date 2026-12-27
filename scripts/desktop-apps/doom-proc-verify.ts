// SPDX-License-Identifier: MIT
// The Freedoom WASI program (doom-proc-build.ts): its line protocol under Node's own WASI, and the
// same bytes run as an OS process. Build the program and fetch Freedoom first
// (doom-proc-build.ts, doom-data.ts), then
//   node --test scripts/desktop-apps/doom-proc-verify.ts
// FREEDOOM_PROC and FREEDOOM_WAD name other copies.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { closeSync, linkSync, openSync, readFileSync, readdirSync, writeFileSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { WASI } from 'node:wasi'
import { compileWasmContinuation, ContentAddressedStore, executeWasiProcV3, MemoryBytesStore, putTreeDag, putWasmContinuationProgram,
  WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/peer-session/kernel'
import { liveAnswer, liveLines, type LiveRows } from '../../packages/wasm-os/src/live-lines.ts'
import { ownedTempDir } from '../owned-temp-dir.ts'

const artifacts = fileURLToPath(new URL('../../artifacts/desktop/', import.meta.url))
const program = new Uint8Array(readFileSync(process.env.FREEDOOM_PROC ?? join(artifacts, 'freedoom-proc/freedoom.wasm')))
const wadPath = process.env.FREEDOOM_WAD ?? join(artifacts, 'doom-data/freedoom2.wad')
const compiled = new WebAssembly.Module(program)
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

// The process's whole filesystem: the WAD at its root. One copy serves every run of this file.
const root = ownedTempDir('chronolog-freedoom-proc-')
try { linkSync(wadPath, join(root, 'freedoom2.wad')) } catch { copyFileSync(wadPath, join(root, 'freedoom2.wad')) }

interface Report { tick: number, digest?: string, events?: { name: string, x?: number, y?: number }[], players: { x: number, y: number, ammo: number, health: number }[] }
interface Frame { format: string, width: number, height: number, step: number, ops: { op: string, w: number, h: number, encoding: string, palette: string[], data: string }[] }
/** What the program did between one read of standard input and the next: the tics of one delivery. */
interface Step { calls: Record<string, number>, frames: number, pages4k: number, pages64k: number, memoryBytes: number }

/** The 4 KiB pages that differ between two images of memory, and the 64 KiB pages that hold them. */
function changed(before: Buffer, after: Buffer) {
  const small = new Set<number>(), large = new Set<number>()
  for (let at = 0; at < after.length; at += 4096) {
    if (at < before.length && after.compare(before, at, at + 4096, at, at + 4096) === 0) continue
    small.add(at / 4096)
    large.add(Math.floor(at / 65536))
  }
  return { pages4k: small.size, pages64k: large.size }
}

let runs = 0
/**
 * One process from start to the end of its standard input. A string is one delivery; a list is one
 * delivery per read. `count` compares memory and counts host calls from each read to the next.
 */
function run(stdin: string | string[], args: string[] = ['--seats', '2'], { count = false } = {}) {
  const at = join(ownedTempDir('chronolog-freedoom-stdio-'), String(runs++))
  const deliveries = (typeof stdin === 'string' ? [stdin] : stdin).map(text => Buffer.from(text))
  const fds = [openSync(at + 'out', 'w'), openSync(at + 'err', 'w')] as const
  const frames: string[] = [], steps: Step[] = []
  let memory: WebAssembly.Memory, reads = 0, before: Buffer | undefined, calls: Record<string, number> = {}, drawn = 0
  // The program may import the clock through its C library, but must never read it or any randomness, or wait.
  const forbidden = (name: string) => () => { throw new Error(`the program called ${name}`) }
  const wasi = new WASI({ version: 'preview1', args: ['freedoom', ...args], env: { DOOM_WAD: '/freedoom2.wad' },
    preopens: { '/': root }, stdout: fds[0], stderr: fds[1], returnOnExit: true })
  const host = wasi.wasiImport as Record<string, (...values: number[]) => number>
  const counted = Object.fromEntries(Object.entries(host).map(([name, call]) => [name, (...values: number[]) => {
    calls[name] = (calls[name] ?? 0) + 1
    return call(...values)
  }]))
  function read(fd: number, iovs: number, _count: number, size: number) {
    if (fd !== 0) return counted.fd_read!(fd, iovs, _count, size)
    if (count) {
      const now = Buffer.from(new Uint8Array(memory.buffer).slice().buffer)
      if (before) steps.push({ calls, frames: frames.length - drawn, ...changed(before, now), memoryBytes: now.length })
      before = now
    }
    calls = {}
    drawn = frames.length
    reads++
    const view = new DataView(memory.buffer), to = view.getUint32(iovs, true), room = view.getUint32(iovs + 4, true)
    const next = deliveries[0]
    const length = next ? next.copy(Buffer.from(memory.buffer), to, 0, room) : 0
    if (next && length === next.length) deliveries.shift()
    else if (next) deliveries[0] = next.subarray(length)
    view.setUint32(size, length, true)
    return 0
  }
  const instance = new WebAssembly.Instance(compiled, {
    wasi_snapshot_preview1: { ...counted, fd_read: read, clock_time_get: forbidden('clock_time_get'), random_get: forbidden('random_get'), poll_oneoff: forbidden('poll_oneoff') },
    // Standard input here is no terminal (ENOTTY).
    wasi_ext: { tty_get: () => 59, tty_set: () => 59 },
    chronolog_proc: {
      present_frame(at: number, length: number) {
        frames.push(Buffer.from(memory.buffer, at >>> 0, length).toString('utf8'))
        return length
      },
    },
  })
  memory = instance.exports.memory as WebAssembly.Memory
  const code = wasi.start(instance)
  fds.forEach(fd => closeSync(fd))
  const stdout = readFileSync(at + 'out', 'utf8')
  return { code, stdout, stderr: readFileSync(at + 'err', 'utf8'), frames, steps, reads, memory,
    reports: stdout.split('\n').filter(Boolean).map(line => JSON.parse(line) as Report) }
}

// Changed 4 KiB pages a step may not exceed (measured, with room).
const UNDRAWN_PAGES = 64, DRAWN_PAGES = 128

interface Command { forward?: number, side?: number, turn?: number, weapon?: number, fire?: boolean, use?: boolean }
const command = (c: Command) => [c.forward ?? 0, c.side ?? 0, c.turn ?? 0, c.weapon ?? 0, +!!c.fire, +!!c.use].join(',')
/** A line for each tic, all of which tell what happened. */
const lines = (tics: number, inputs: (i: number) => Command[], draw: (i: number) => number | '-', digest: (i: number) => boolean = () => true) =>
  Array.from({ length: tics }, (_, i) => { const seat = draw(i); return liveLines(i, [[1, inputs(i).map(command)]], inputs(i).length, { events: i, digest: digest(i), ...(seat === '-' ? {} : { draw: seat }) }) }).join('')
const each = (text: string) => text.split(/(?<=\n)/)
const last = <T>(list: T[]) => list[list.length - 1] as T

// Two plays whose final digests are pinned.
const pair = (i: number): Command[] => i < 35 ? [{ forward: 25 }, { side: 16 }]
  : i < 70 ? [{ turn: 320, fire: true }, { forward: 25 }] : [{}, {}]
const squad = (i: number): Command[] => [
  { forward: 25, turn: i < 70 ? 0 : 160 },
  { side: 16, forward: i < 35 ? 25 : 0 },
  { forward: 25, turn: i % 70 < 35 ? 200 : -200, fire: i % 9 === 0 },
  { forward: i < 50 ? 25 : -25, side: -16, use: i % 40 === 0 },
]

function picture(frame: Frame) {
  const op = frame.ops[0]!
  assert.deepEqual([frame.format, frame.width, frame.height, op.op, op.w, op.h, op.encoding], ['chronolog-canvas/v1', 320, 200, 'bitmap', 320, 200, 'rle1'])
  assert.equal(op.palette.length, 256)
  assert.ok(op.palette.every(color => /^#[0-9a-f]{6}$/.test(color)))
  return pixelsOf(frame)
}
function pixelsOf({ width, height, ops }: Frame) {
  const runs = Buffer.from(ops[0]!.data, 'base64'), pixels = Buffer.alloc(width * height)
  let at = 0
  for (let i = 0; i < runs.length; i += 2) { pixels.fill(runs[i + 1]!, at, at + runs[i]!); at += runs[i]! }
  assert.equal(at, pixels.length)
  return pixels
}

test('the same inputs give the same output, and the game is the pinned one', () => {
  const stdin = lines(350, pair, i => i % 7 === 0 ? 0 : '-')
  const one = run(stdin), two = run(stdin)
  assert.equal(one.code, 0, one.stderr)
  assert.equal(one.stderr, '')
  assert.deepEqual(one.reports.map(report => report.tick), Array.from({ length: 350 }, (_, i) => i + 1))
  assert.equal(sha(two.stdout), sha(one.stdout))
  assert.deepEqual(two.frames.map(sha), one.frames.map(sha))
  assert.equal(one.frames.length, 50)
  assert.equal(last(one.reports).digest, '3c5f5f24e038c4c3')
  assert.equal(last(one.reports).players[0]?.ammo, 47)
  assert.ok(one.reports.flatMap(report => report.events ?? []).filter(sound => sound.name === 'pistol' && Number.isFinite(sound.x)).length >= 2)
  assert.deepEqual(readdirSync(root), ['freedoom2.wad'], 'the program writes no file')
})

test('four seats', () => {
  const four = run(lines(280, squad, () => '-'), ['--seats', '4'])
  assert.equal(four.code, 0, four.stderr)
  assert.equal(four.reports[0]?.players.length, 4)
  assert.equal(last(four.reports).digest, '7766cf54390cd335')
})

test('a changed input gives another digest', () => {
  const idle = run('0 1 d - -\n'), moved = run('0 1 d 1,0,0,0,0,0 -\n')
  assert.ok(idle.reports[0]?.digest)
  assert.notEqual(idle.reports[0]?.digest, moved.reports[0]?.digest)
})

test('drawing changes neither the game nor its sounds, whichever seat is drawn', () => {
  const blind = run(lines(90, pair, () => '-'))
  const seats = [run(lines(90, pair, () => 0)), run(lines(90, pair, () => 1))]
  assert.equal(blind.frames.length, 0)
  for (const seen of seats) {
    assert.equal(seen.stdout, blind.stdout)
    assert.equal(seen.frames.length, 90)
  }
  const [first, second] = seats.map(seen => seen.frames.map(frame => JSON.parse(frame) as Frame))
  assert.notDeepEqual(picture(first![0]!), picture(second![0]!), 'each seat sees its own view')
  first!.forEach((frame, i) => assert.equal(frame.step, i + 1))
  // A catch-up in one read, of which only the last tic draws: the same picture and the same game.
  const late = run(lines(90, pair, i => i === 89 ? 0 : '-'))
  assert.equal(late.reads, 2, 'one read for all ninety tics, one for the end of input')
  assert.equal(late.frames.length, 1)
  assert.deepEqual(picture(JSON.parse(late.frames[0]!) as Frame), picture(last(first!)))
  assert.equal(late.stdout, blind.stdout)
})

test('a preview is the same view, coarser, and fits in a step of the log whatever is on it', () => {
  // What a step of the log records at most (WASI_PROC_V3_OUTPUT_LIMITS): half of it is for the picture
  const step = 65_536, tics = 420
  const views = (preview: boolean) => run(Array.from({ length: tics }, (_, i) => liveLines(i, [[1, squad(i).map(command)]], 4, { draw: i % 4, preview })).join(''), ['--seats', '4'])
  const full = views(false), small = views(true), sizes = small.frames.map(frame => Buffer.byteLength(frame))
  assert.ok(full.frames.some(frame => Buffer.byteLength(frame) > step), 'a whole picture does not always fit')
  assert.ok(Math.max(...sizes) <= step / 2, String(Math.max(...sizes)))
  assert.equal(small.stdout, full.stdout)
  small.frames.forEach((text, i) => {
    const { width, height } = JSON.parse(text) as Frame, every = 320 / width
    assert.deepEqual([[1, 2, 4].includes(every), height], [true, 200 / every])
    const all = picture(JSON.parse(full.frames[i]!) as Frame)
    assert.deepEqual(pixelsOf(JSON.parse(text) as Frame), Buffer.from(Array.from({ length: width * height }, (_, at) => all[Math.floor(at / width) * every * 320 + at % width * every]!)))
  })
})

test('a game that nobody played yet can be looked at, which changes nothing', () => {
  const played = lines(9, pair, () => '-')
  const seen = run(liveLines(0, [], 2, { draw: 1, digest: true }) + played)
  assert.deepEqual(seen.reports.map(report => report.tick), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.equal(seen.stdout.slice(seen.stdout.indexOf('\n') + 1), run(played).stdout)
  // From where the player's eyes will be: the far half of the picture is that of the first tic
  const still = run(liveLines(0, [[1, ['-', '-']]], 2, { draw: 1 }))
  const [before, after] = [seen, still].map(({ frames }) => picture(JSON.parse(frames[0]!) as Frame).subarray(0, 320 * 60))
  assert.ok(new Set(before).size > 16)
  assert.deepEqual(before, after)
})

test('the digest is computed when asked for and asking changes nothing', () => {
  const every = run(lines(90, pair, () => '-')), once = run(lines(90, pair, () => '-', i => i === 89))
  assert.deepEqual(once.reports.filter(report => report.digest !== undefined).map(report => report.tick), [90])
  assert.equal(last(once.reports).digest, last(every.reports).digest)
  assert.deepEqual(once.reports.map(({ digest: _, ...report }) => report), every.reports.map(({ digest: _, ...report }) => report))
})

test('a step reads once, writes once, draws once at most and leaves the WAD alone', () => {
  const tics = 100
  const measure = (draw: number | '-', perStep: number) => {
    const all = each(lines(tics, pair, i => (i + 1) % perStep === 0 ? draw : '-', () => false))
    const deliveries = Array.from({ length: tics / perStep }, (_, i) => all.slice(i * perStep, (i + 1) * perStep).join(''))
    return run(deliveries, undefined, { count: true })
  }
  const blind = measure('-', 1), seen = measure(0, 1), catchUp = measure(0, 10)
  for (const [result, frames] of [[blind, 0], [seen, 1], [catchUp, 1]] as const) {
    assert.equal(result.code, 0, result.stderr)
    for (const step of result.steps) {
      // One write of the reports before the next read; no file is opened, sought or read again.
      assert.deepEqual(step.calls, { fd_write: 1 })
      assert.equal(step.frames, frames)
      assert.equal(step.memoryBytes, result.steps[0]!.memoryBytes, 'no step grows memory')
    }
  }
  assert.equal(blind.steps.length, tics)
  assert.equal(catchUp.steps.length, tics / 10)
  assert.equal(catchUp.stdout, blind.stdout)
  // The WAD as read at start is still, byte for byte, the file, in 64 KiB pages of its own.
  const wad = readFileSync(wadPath), memory = Buffer.from(seen.memory.buffer)
  const at = memory.indexOf(wad.subarray(0, 65536))
  assert.ok(at >= 0 && at % 65536 === 0)
  assert.ok(memory.subarray(at, at + wad.length).equals(wad))
  // What a saved state would hold. These are counts of this build, so a bound: a picture drawn
  // is pages of the picture and of its frame, and an undrawn tic far fewer.
  const most = (steps: Step[], key: 'pages4k' | 'pages64k') => Math.max(...steps.map(step => step[key]))
  const median = (steps: Step[], key: 'pages4k' | 'pages64k') => steps.map(step => step[key]).sort((a, b) => a - b)[steps.length >> 1]!
  for (const [name, steps] of [['undrawn', blind.steps], ['drawn', seen.steps], ['ten tics, last drawn', catchUp.steps]] as const) {
    console.log(`# ${name}: changed 4 KiB pages median ${median(steps, 'pages4k')} most ${most(steps, 'pages4k')}; 64 KiB pages median ${median(steps, 'pages64k')} most ${most(steps, 'pages64k')}`)
  }
  console.log(`# memory ${blind.steps[0]!.memoryBytes} bytes, WAD ${wad.length} at ${at}`)
  assert.ok(most(blind.steps, 'pages4k') <= UNDRAWN_PAGES)
  assert.ok(most(seen.steps, 'pages4k') <= DRAWN_PAGES)
})

test('one line for many equal tics is those tics, says nothing unless asked, and tells of all their sounds', () => {
  const tics = 350, each = run(lines(tics, pair, i => i === tics - 1 ? 0 : '-'))
  const rows: LiveRows = [[35, pair(0).map(command)], [35, pair(35).map(command)], [280, pair(70).map(command)]]
  const quiet = run(liveLines(0, rows, 2, { digest: true, draw: 0 }))
  assert.equal(quiet.code, 0, quiet.stderr)
  assert.deepEqual(quiet.reports.map(({ tick, digest, events }) => [tick, digest, events]), [[tics, '3c5f5f24e038c4c3', undefined]])
  assert.deepEqual(quiet.frames, each.frames)
  const told = liveAnswer(run(liveLines(0, rows, 2, { events: 35 })).stdout)
  assert.deepEqual(told?.events, each.reports.slice(35).flatMap(report => report.events ?? []))
  // Asked without a tic to run: the digest of the game as it is, before and after
  const still = run(liveLines(0, rows, 2) + liveLines(tics, [], 2, { digest: true }) + liveLines(tics, [], 2, { draw: 1 }))
  assert.deepEqual(still.reports.map(({ tick, digest }) => [tick, digest]), [[tics, '3c5f5f24e038c4c3'], [tics, undefined]])
})

test('what is no input counts as none and ends nobody\'s game', () => {
  const none = run('0 9 d - -\n').reports
  for (const bad of ['51,0,0,0,0,0', '0,0,0,0,2,0', '1,1,1,1,1', '1,1,1,1,1,1,1', 'x', '99999999999999,0,0,0,0,0']) {
    const result = run(`0 9 d ${bad} -\n`)
    assert.equal(result.code, 0, bad)
    assert.deepEqual(result.reports, none, bad)
  }
})

test('a malformed line is refused with a message, before it changes the game', () => {
  const good = '0 1 d - -\n'
  const refused: [string, RegExp][] = [
    ['0 1 d - -\n', /line 2: the game is at tick 1/],
    ['2 1 d - -\n', /line 2: the game is at tick 1/],
    ['1 -1 d - -\n', /line 2: expected how many ticks/],
    ['1 1 2 - -\n', /line 2: cannot be asked for that/],
    ['1 1 d -\n', /line 2: expected inputs for 2 seats/],
    ['1 1 d - - -\n', /line 2: expected inputs for 2 seats/],
    ['1 1\n', /line 2: expected how many ticks/],
    ['x'.repeat(1200) + '\n', /line 2: longer than 1100 bytes/],
    ['\n', /line 2: the game is at tick 1/],
  ]
  for (const [bad, message] of refused) {
    const result = run(good + bad + '1 1 d - -\n')
    assert.equal(result.code, 2, JSON.stringify(bad))
    assert.match(result.stderr, message)
    assert.deepEqual(result.reports.map(report => report.tick), [1], 'nothing ran after the line before')
  }
  // Input that ends inside a line: the line is not run.
  const cut = run(good + '1 1 d - -')
  assert.equal(cut.code, 2)
  assert.match(cut.stderr, /line 2: incomplete/)
  assert.deepEqual(cut.reports.map(report => report.tick), [1])
  for (const [args, message] of [[['--seats', '5'], /--seats must be an integer from 2 through 4/], [['--map'], /--map must be/], [['--wad', 'x'], /unknown argument/]] as const) {
    const result = run('', [...args])
    assert.equal(result.code, 2)
    assert.match(result.stderr, message)
    assert.equal(result.stdout, '')
  }
})

/** The program as the OS runs it: a resumable process, one delivery of standard input per step. */
async function osProcess() {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const maxMemoryBytes = 64 << 20
  const continuation = await compileWasmContinuation(program, { allowWasi: true, residency: true, maxMemoryBytes, stackMemoryBytes: 16 << 20 })
  const wad = (await putTreeDag(cas, { 'freedoom2.wad': new Uint8Array(readFileSync(wadPath)) }, 'public')).ref
  const descriptor = { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE,
    program: await putWasmContinuationProgram(cas, continuation, 'public'), maxMemoryBytes, maxFuel: 9e15, packages: { freedoom: wad } }
  return async (quantum: Record<string, unknown>) => {
    const { output } = await executeWasiProcV3({ cas, partition: 'public', context: {}, descriptor, inputs: { timeMs: 1000,
      // The tty makes a read of an empty standard input wait instead of ending it.
      quantum: { entry: '_start', argv: ['freedoom', '--seats', '2'], tty: { cols: 80, rows: 25 }, env: { DOOM_WAD: '/pkg/freedoom/freedoom2.wad' },
        quantumFuel: 2_000_000_000, maxFuel: 9e15, ...quantum } } })
    return output as unknown as { waitReason?: string, checkpointRoot?: string, stdoutDelta?: string, frame?: unknown }
  }
}

test('as an OS process: a delivery of tics per step, the same digests and frame', async (t: TestContext) => {
  // One tic a step, then a catch-up of three in one delivery.
  const all = each(lines(7, pair, i => i === 2 || i === 6 ? 0 : '-'))
  const input = [...all.slice(0, 4), all.slice(4).join('')]
  const native = run(input)
  const step = await osProcess()
  let output = await step({})
  for (let n = 0; output.waitReason === 'quantum' && n < 20; n++) output = await step({ checkpointRoot: output.checkpointRoot })
  let stdout = output.stdoutDelta ?? ''
  const ms: number[] = []
  for (const [i, data] of input.entries()) {
    const start = performance.now()
    output = await step({ checkpointRoot: output.checkpointRoot, deliveries: [{ kind: 'stdin', data }] })
    ms.push(performance.now() - start)
    assert.ok(output.checkpointRoot, JSON.stringify(output).slice(0, 500))
    stdout += output.stdoutDelta ?? ''
    // The last presented frame stays on the process through the tics that draw none.
    if (i >= 2) assert.deepEqual(output.frame, JSON.parse(native.frames[i === 4 ? 1 : 0]!))
  }
  assert.equal(stdout, native.stdout)
  t.diagnostic(`OS process steps in milliseconds: ${ms.map(n => n.toFixed(1)).join(', ')}`)
})

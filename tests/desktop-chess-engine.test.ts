// SPDX-License-Identifier: MIT
// Runs the pinned Stockfish.js release the Desktop Chess app ships, through
// the same Worker bootstrap the page uses (an engine whose only fetch is
// answered with the Wasm bytes). Provision with:
//   node scripts/desktop-apps/chess.ts fetch
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import vm from 'node:vm'
import * as chess from '../scripts/desktop-apps/chess-game.ts'
import { present } from './present.ts'
import { defaultUpstreamDir, upstream } from '../scripts/desktop-apps/chess.ts'

const files = Object.fromEntries(await Promise.all(Object.entries(upstream).map(async ([key, { name }]) => {
  const path = join(defaultUpstreamDir(), name)
  const bytes = await readFile(path).catch(() => {
    throw Error(`Missing ${path}. Provision it with: node scripts/desktop-apps/chess.ts fetch`)
  })
  return [key, bytes]
})))

// A worker-like global: self, onmessage, postMessage and fetch, but no Node.
function startEngine() {
  let lines: string[] = [], waiting: { pattern: RegExp, done: (out: string[]) => void } | null = null
  const context = vm.createContext({
    console: { log() {}, error() {}, warn() {} }, setTimeout, clearTimeout, WebAssembly, Response, Headers,
    ReadableStream, TextDecoder, TextEncoder, URL, Date, performance,
    WorkerGlobalScope: function WorkerGlobalScope() {},
    location: { hash: '', href: 'blob:null/chess', origin: 'null', pathname: '/chess' },
    postMessage(line: unknown) {
      if (typeof line !== 'string') return
      lines.push(line)
      if (waiting?.pattern.test(line)) { const done = waiting.done; waiting = null; done(lines.splice(0)) }
    },
  })
  context.self = context
  vm.runInContext(chess.engineWorkerSource(files.glue.toString('utf8')), context)
  const ask = (commands: string[], pattern: RegExp) => new Promise<string[]>((done, fail) => {
    const timer = setTimeout(() => fail(Error('Engine timeout')), 30000)
    waiting = { pattern, done: out => { clearTimeout(timer); done(out) } }
    for (const command of commands) context.onmessage({ data: command })
  })
  return {
    async open() {
      const ready = ask([], /^uciok/)
      context.onmessage({ data: new Uint8Array(files.wasm) })
      context.onmessage({ data: 'uci' })
      await ready
    },
    async search(request: Parameters<typeof chess.engineCommands>[0]) {
      const { setup, search } = chess.engineCommands(request)
      await ask(setup, /^readyok/)
      const out = await ask(search, /^bestmove/)
      // The last principal variation, without wall-clock fields.
      const info = present(out.filter(line => / pv /.test(line)).at(-1)).replace(/ (?:time|nps) \d+/g, '')
      return { best: chess.bestMove(present(out.at(-1))), info, result: chess.searchResult(out) }
    },
  }
}

const line = (opening: string, extra: string[] = []) => {
  const state = chess.newGame(opening)
  return { start: state.start, moves: [...state.moves.map(m => m.uci), ...extra] }
}
const positions: [name: string, request: { start: string, moves: string[] }, nodes: number][] = [
  ['two-knights', line('two-knights'), 100000],
  ['two-knights', line('two-knights'), 20000],
  ['opera', line('opera'), 20000],
  ['najdorf', line('najdorf'), 20000],
  ['start', line('start'), 20000],
  ['pawn ending', { start: '8/8/4k3/8/2p5/8/2P1K3/8 w - - 0 1', moves: [] }, 20000],
]

test('fixed-node searches give the same move, score and node count in fresh engines', async t => {
  const runs: Awaited<ReturnType<ReturnType<typeof startEngine>['search']>>[][] = []
  for (let run = 0; run < 3; run++) {
    const engine = startEngine()
    await engine.open()
    // The third engine searches in reverse order after an unrelated search,
    // so a result that leaked between searches would show up as a mismatch.
    if (run === 2) await engine.search({ ...line('queens-gambit'), nodes: 20000, hash: 16 })
    const order = run === 2 ? [...positions.keys()].reverse() : [...positions.keys()]
    const results: Awaited<ReturnType<ReturnType<typeof startEngine>['search']>>[] = []
    for (const i of order) {
      const [, request, nodes] = present(positions[i])
      results[i] = await engine.search({ ...request, nodes, hash: chess.ENGINE.hash })
    }
    runs.push(results)
  }
  positions.forEach(([name, , nodes], i) => {
    const first = present(present(runs[0])[i])
    t.diagnostic(`${name} @ ${nodes} nodes: ${first.best} · ${first.info.replace(/ pv .*/, '')}`)
    for (const run of runs.slice(1)) assert.deepEqual(run[i], first, `${name} at ${nodes} nodes is reproducible`)
  })
})

test('the pinned engine re-runs an engine move and refuses one it would not play', async () => {
  const engine = startEngine()
  await engine.open()
  const search = async (request: Parameters<typeof chess.engineCommands>[0]) => (await engine.search(request)).result
  const position = chess.newGame('two-knights')
  const { uci: best, analysis } = await search({ start: position.start, moves: position.moves.map(m => m.uci), nodes: 20000, hash: 16 })
  assert.ok(analysis && analysis.depth > 0 && analysis.pv[0] === best, 'the search reports a depth, a score and a line')
  const command = (uci: string, extra = analysis) => chess.commandFor(position, [{ type: 'engine', uci, nodes: 20000, hash: 16, ...extra }])
  const next = await chess.performCommand(position, command(best), { search })
  assert.deepEqual(present(next.moves.at(-1)).engine, { build: chess.engineBuild, nodes: 20000, hash: 16, ...analysis })
  const other = present(['d7d5', 'f8c5', 'h7h6'].find(uci => uci !== best))
  await assert.rejects(chess.performCommand(position, command(other), { search }), /The engine plays .* here, not /)
  const [, n, bound] = /^cp(-?\d+)([ul]?)$/.exec(analysis.score) ?? [, '0', '']
  await assert.rejects(chess.performCommand(position, command(best, { ...analysis, score: 'cp' + (Number(n) + 1) + bound }), { search }),
    /analysis here differs/, 'a recorded score the search does not report is refused')
})

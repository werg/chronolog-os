// SPDX-License-Identifier: MIT
// Appended by life-engine-build.ts after `const lifeWasm = '<base64>'`. The
// simulation contract: tick({ inputs, render }), save(), restore(bytes),
// stateDigest(), frame(); players() feeds the heads-up display.

export const ops = Object.freeze({
  none: 0, draw: 1, erase: 2, glider: 3, pulsar: 4, pause: 5, resume: 6, step: 7, clear: 8, soup: 9, speed: 10, gun: 11,
})
const MAGIC = 0x3146494c
let compiled: Promise<WebAssembly.Module> | undefined

declare const lifeWasm: string

interface LifeWasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory
  init: (width: number, height: number) => number
  apply: (op: number, x: number, y: number, a: number, b: number) => void
  finish: () => void
  render: () => void
  stateLen: () => number
  alive: () => number
  digest: () => bigint
  framePtr: () => number
}

interface LifeInput {
  op?: number
  x?: number
  y?: number
  a?: number
  b?: number
}

const decode = (text: string): Uint8Array<ArrayBuffer> => {
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> }).fromBase64
  return fromBase64
    ? fromBase64(text)
    : Uint8Array.from(atob(text), c => c.charCodeAt(0))
}

function integer(value: unknown, maximum: number, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maximum) {
    throw new RangeError(`${field} must be an integer from 0 through ${maximum}`)
  }
  return value as number
}

export function readBoard(bytes: unknown) {
  if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes)
  if (!(bytes instanceof Uint8Array) || bytes.length > 4096) throw new TypeError('Expected a Life board')
  const board = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  const width = board?.width, height = board?.height
  if (!Number.isSafeInteger(width) || width < 8 || width > 128 || !Number.isSafeInteger(height) || height < 8 ||
      height > 128 || !Array.isArray(board.seed) || board.seed.length > 64) throw new TypeError('Invalid Life board')
  const seed: [number, number, number, number, number][] = board.seed.map((op: unknown) => {
    if (!Array.isArray(op) || op.length < 3 || op.length > 5) throw new TypeError('Invalid Life seed')
    return [integer(op[0], 11, 'op'), integer(op[1], width - 1, 'x'), integer(op[2], height - 1, 'y'),
      integer(op[3] ?? 0, width - 1, 'a'), integer(op[4] ?? 0, height - 1, 'b')]
  })
  return { width: width as number, height: height as number, seed }
}

export async function createEngine({ board, seats = 1 }: { board?: Uint8Array | ArrayBuffer, seats?: number } = {}) {
  const { width, height, seed } = readBoard(board)
  integer(seats, 16, 'seats')
  compiled ??= WebAssembly.compile(decode(lifeWasm))
  const exports = (await WebAssembly.instantiate(await compiled)).exports as LifeWasmExports
  if (!exports.init(width, height)) throw new Error('Unsupported Life board')
  for (const op of seed) exports.apply(...op)
  exports.render()
  const length = exports.stateLen()
  const header = () => new Int32Array(exports.memory.buffer, 0, 8)
  const status = () => {
    const h = header()
    return { generation: h[3], paused: h[4] === 1, speed: h[6], alive: exports.alive() }
  }
  const op = (input: LifeInput, field: keyof LifeInput, maximum: number) => integer(input[field] ?? 0, maximum, field)
  return {
    width, height,
    tick({ inputs, render = true }: { inputs?: LifeInput[], render?: boolean } = {}) {
      if (!Array.isArray(inputs) || inputs.length !== seats) throw new TypeError(`Each tick needs ${seats} inputs`)
      for (const input of inputs) {
        exports.apply(op(input, 'op', 11), op(input, 'x', width - 1), op(input, 'y', height - 1),
          op(input, 'a', width - 1), op(input, 'b', height - 1))
      }
      exports.finish()
      if (render) exports.render()
    },
    save: () => new Uint8Array(exports.memory.buffer, 0, length).slice(),
    restore(bytes: Uint8Array) {
      if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new TypeError('Life state has the wrong size')
      const [magic = 0, w = 0, ht = 0, gen = 0, paused = 0, step = 0, count = 0, sel = 0] = new Int32Array(bytes.slice(0, 32).buffer)
      if (magic !== MAGIC || w !== width || ht !== height || gen < 0 || (paused !== 0 && paused !== 1) ||
          step < 0 || count < 1 || count > 12 || sel < 0 || sel >= count) throw new TypeError('Invalid Life state')
      new Uint8Array(exports.memory.buffer).set(bytes, 0)
      exports.render()
    },
    stateDigest: () => BigInt.asUintN(64, exports.digest()).toString(16).padStart(16, '0'),
    frame() {
      const start = exports.framePtr()
      return { width, height, rgba: new Uint8ClampedArray(exports.memory.buffer.slice(start, start + width * height * 4)) }
    },
    players: () => Array.from({ length: seats }, status),
  }
}

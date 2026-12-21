// SPDX-License-Identifier: MIT
// Appended by life-engine-build.mjs after `const lifeWasm = '<base64>'`. The
// simulation contract: tick({ inputs, render }), save(), restore(bytes),
// stateDigest(), frame(); players() feeds the heads-up display.

export const ops = Object.freeze({
  none: 0, draw: 1, erase: 2, glider: 3, pulsar: 4, pause: 5, resume: 6, step: 7, clear: 8, soup: 9, speed: 10, gun: 11,
})
const MAGIC = 0x3146494c
/** @type {Promise<WebAssembly.Module> | undefined} */
let compiled

const decode = text => Uint8Array.fromBase64
  ? Uint8Array.fromBase64(text)
  : Uint8Array.from(atob(text), c => c.charCodeAt(0))

function integer(value, maximum, field) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new RangeError(`${field} must be an integer from 0 through ${maximum}`)
  }
  return value
}

export function readBoard(bytes) {
  if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes)
  if (!(bytes instanceof Uint8Array) || bytes.length > 4096) throw new TypeError('Expected a Life board')
  const board = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  const width = board?.width, height = board?.height
  if (!Number.isSafeInteger(width) || width < 8 || width > 128 || !Number.isSafeInteger(height) || height < 8 ||
      height > 128 || !Array.isArray(board.seed) || board.seed.length > 64) throw new TypeError('Invalid Life board')
  const seed = board.seed.map(op => {
    if (!Array.isArray(op) || op.length < 3 || op.length > 5) throw new TypeError('Invalid Life seed')
    return [integer(op[0], 11, 'op'), integer(op[1], width - 1, 'x'), integer(op[2], height - 1, 'y'),
      integer(op[3] ?? 0, width - 1, 'a'), integer(op[4] ?? 0, height - 1, 'b')]
  })
  return { width, height, seed }
}

export async function createEngine(/** @type {{ board?: any, seats?: number }} */ { board, seats = 1 } = {}) {
  const { width, height, seed } = readBoard(board)
  integer(seats, 16, 'seats')
  compiled ??= WebAssembly.compile(decode(lifeWasm))
  /** @type {any} the engine's exports, whose shape life-engine.wat fixes */
  const exports = (await WebAssembly.instantiate(await compiled)).exports
  if (!exports.init(width, height)) throw new Error('Unsupported Life board')
  for (const op of seed) exports.apply(...op)
  exports.render()
  const length = exports.stateLen()
  const header = () => new Int32Array(exports.memory.buffer, 0, 8)
  const status = () => {
    const h = header()
    return { generation: h[3], paused: h[4] === 1, speed: h[6], alive: exports.alive() }
  }
  const op = (input, field, maximum) => integer(input[field] ?? 0, maximum, field)
  return {
    width, height,
    tick(/** @type {{ inputs?: any, render?: boolean }} */ { inputs, render = true } = {}) {
      if (!Array.isArray(inputs) || inputs.length !== seats) throw new TypeError(`Each tick needs ${seats} inputs`)
      for (const input of inputs) {
        exports.apply(op(input, 'op', 11), op(input, 'x', width - 1), op(input, 'y', height - 1),
          op(input, 'a', width - 1), op(input, 'b', height - 1))
      }
      exports.finish()
      if (render) exports.render()
    },
    save: () => new Uint8Array(exports.memory.buffer, 0, length).slice(),
    restore(bytes) {
      if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new TypeError('Life state has the wrong size')
      const h = new Int32Array(bytes.slice(0, 32).buffer)
      if (h[0] !== MAGIC || h[1] !== width || h[2] !== height || h[3] < 0 || (h[4] !== 0 && h[4] !== 1) ||
          h[5] < 0 || h[6] < 1 || h[6] > 12 || h[7] < 0 || h[7] >= h[6]) throw new TypeError('Invalid Life state')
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

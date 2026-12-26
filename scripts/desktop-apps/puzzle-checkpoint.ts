// SPDX-License-Identifier: MIT
// Embedded in each game. Canvas surfaces are cached rendering resources. The
// executable state is the full Wasm memory and typed mutable global values.
export interface PuzzleWasmAdapter {
  validate: (memory: Uint8Array, globals: Uint8Array) => boolean
  save: () => { memory: Uint8Array, globals: Uint8Array }
  restore: (memory: Uint8Array, globals: Uint8Array) => void
}
export interface PuzzleSurface {
  id: number
  width: number
  height: number
  pixels: Uint8ClampedArray | Uint8Array
}
export interface PuzzleDisplayState {
  scale: number
  colors: string[]
  desc: string
  seed: string
  seedHidden: boolean
  status: string
  preset: string
  undo: boolean
  redo: boolean
  timer: number | null
  surfaces: PuzzleSurface[]
}
export interface PuzzleCheckpointOptions {
  build: string
  wasm: PuzzleWasmAdapter
  ready: () => boolean
  display: () => PuzzleDisplayState
  restoreDisplay: (state: Omit<PuzzleDisplayState, 'surfaces'>, surfaces: PuzzleSurface[]) => void
  label: () => string
  describe: () => Record<string, unknown>
  observe: () => string
  perform: (command: unknown) => unknown
}
export function puzzleCheckpoint({ build, wasm, ready, display, restoreDisplay, label, describe, observe, perform }: PuzzleCheckpointOptions) {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const header = encoder.encode(`chronolog-puzzle-v1:${build}\n`)
  const maxRaw = 64 * 1024 * 1024
  const maxCompressed = 32 * 1024 * 1024
  const maxMeta = 128 * 1024

  async function decompress(bytes: Uint8Array<ArrayBuffer>) {
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader()
    const chunks: Uint8Array<ArrayBuffer>[] = []
    let length = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxRaw) {
        await reader.cancel()
        throw new Error('Puzzle checkpoint is too large')
      }
      chunks.push(value)
    }
    return new Uint8Array(await new Blob(chunks).arrayBuffer())
  }

  function fields(bytes: Uint8Array) {
    if (bytes.length < 4) throw new Error('Truncated puzzle checkpoint')
    const metaLength = new DataView(bytes.buffer).getUint32(0, true)
    if (metaLength > maxMeta || 4 + metaLength > bytes.length) throw new Error('Invalid puzzle checkpoint metadata')
    const meta = JSON.parse(decoder.decode(bytes.subarray(4, 4 + metaLength)))
    let offset = 4 + metaLength
    function take(length: number) {
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > bytes.length) {
        throw new Error('Truncated puzzle checkpoint state')
      }
      const segment = bytes.subarray(offset, offset + length)
      offset += length
      return segment
    }
    const memory = take(meta.memory)
    const globals = take(meta.globals)
    if (!wasm.validate(memory, globals)) throw new Error('Invalid puzzle Wasm state')
    const state = meta.display
    const dims = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 8192
    const hash = (value: unknown) => typeof value === 'string' && (value === '' || value.startsWith('#'))
    if (!state || !Array.isArray(state.surfaces) || state.surfaces.length < 2 || state.surfaces.length > 1024 ||
      !dims(state.scale) || !Array.isArray(state.colors) || state.colors.length > 256 ||
      !state.colors.every((color: unknown) => typeof color === 'string' && /^#[\da-f]{6}$/i.test(color)) ||
      !hash(state.desc) || !hash(state.seed) || typeof state.seedHidden !== 'boolean' ||
      typeof state.status !== 'string' || typeof state.preset !== 'string' || !/^-?\d*$/.test(state.preset) ||
      typeof state.undo !== 'boolean' || typeof state.redo !== 'boolean' ||
      (state.timer !== null && (!Number.isFinite(state.timer) || state.timer < 0))) {
      throw new Error('Invalid puzzle browser state')
    }
    const seen = new Set<number>()
    const surfaces: PuzzleSurface[] = state.surfaces.map(([id, width, height]: [number, number, number], index: number) => {
      if ((index < 2 ? id !== -1 - index : !Number.isSafeInteger(id) || id < 0 || id >= memory.byteLength) ||
        !dims(width) || !dims(height) || seen.has(id)) throw new Error('Invalid puzzle drawing resource')
      seen.add(id)
      return { id, width, height, pixels: take(width * height * 4) }
    })
    if (offset !== bytes.length) throw new Error('Unexpected trailing puzzle checkpoint state')
    return { memory, globals, state, surfaces }
  }

  return {
    mode: 'wasm',
    label, describe, observe, perform,
    async save() {
      if (!ready()) throw new Error('Finish the current puzzle interaction before saving')
      const { memory, globals } = wasm.save()
      const { surfaces, ...state } = display()
      const meta = encoder.encode(JSON.stringify({
        memory: memory.byteLength, globals: globals.byteLength,
        display: { ...state, surfaces: surfaces.map(({ id, width, height }) => [id, width, height]) },
      }))
      const length = new Uint8Array(4)
      new DataView(length.buffer).setUint32(0, meta.byteLength, true)
      const raw = new Blob([length, meta, new Uint8Array(memory), new Uint8Array(globals), ...surfaces.map(({ pixels }) => new Uint8Array(pixels))])
      if (meta.byteLength > maxMeta || raw.size > maxRaw) throw new Error('Puzzle checkpoint is too large')
      const stream = raw.stream().pipeThrough(new CompressionStream('deflate'))
      const compressed = await new Response(stream).blob()
      const saved = new Blob([header, compressed])
      if (saved.size > maxCompressed) throw new Error('Puzzle checkpoint is too large')
      return new Uint8Array(await saved.arrayBuffer())
    },
    async restore(bytes: Uint8Array) {
      if (!(bytes instanceof Uint8Array) || bytes.length <= header.length || bytes.length > maxCompressed ||
        !header.every((byte, index) => bytes[index] === byte)) throw new Error('Puzzle checkpoint belongs to a different build')
      const { memory, globals, state, surfaces } = fields(await decompress(new Uint8Array(bytes.subarray(header.length))))
      if (!ready()) throw new Error('Finish the current puzzle interaction before restoring')
      wasm.restore(memory, globals)
      restoreDisplay(state, surfaces)
    },
  }
}

// SPDX-License-Identifier: MIT
// Build the shared Game of Life engine: the hand-written WAT, compiled with the
// pinned Binaryen, embedded in its JavaScript contract. The Desktop template
// gets life-engine.mjs, life-engine.json (its digest) and life.json (the board).
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
// binaryen's typings lack Features.BulkMemoryOpt, which its runtime has
import binaryenModule from 'binaryen'

interface BinaryenModule {
  setFeatures: (features: number) => void
  validate: () => boolean
  emitBinary: () => Uint8Array
  dispose: () => void
}
interface BinaryenApi {
  parseText: (text: string) => BinaryenModule
  Features: { MVP: number, BulkMemory: number, BulkMemoryOpt: number, MutableGlobals: number }
}
const binaryen = binaryenModule as unknown as BinaryenApi

const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

// The starting board every match shares: two gliders, a pulsar and a soup.
export const board = Object.freeze({
  width: 96,
  height: 64,
  seed: [[3, 6, 6, 0], [3, 30, 10, 1], [4, 58, 24], [9, 14, 36]],
})

export async function compileLifeWasm() {
  const text = await readFile(join(import.meta.dirname, 'life-engine.wat'), 'utf8')
  const module = binaryen.parseText(text)
  try {
    module.setFeatures(binaryen.Features.MVP | binaryen.Features.BulkMemory | binaryen.Features.BulkMemoryOpt |
      binaryen.Features.MutableGlobals)
    if (!module.validate()) throw Error('The Life engine WAT does not validate')
    return module.emitBinary()
  } finally { module.dispose() }
}

export async function buildLifeEngine(template: string) {
  const wasm = await compileLifeWasm()
  const runtime = stripTypeScriptTypes(await readFile(join(import.meta.dirname, 'life-engine-runtime.ts'), 'utf8'), { mode: 'strip' })
  const module = Buffer.from(`const lifeWasm = '${Buffer.from(wasm).toString('base64')}'\n${runtime}`)
  const boardBytes = Buffer.from(JSON.stringify(board))
  const files = {
    'life-engine.mjs': module,
    'life-engine.json': JSON.stringify({ digest: sha(module) }) + '\n',
    'life.json': JSON.stringify({ digest: sha(boardBytes), parts: 0,
      data: gzipSync(boardBytes, { level: 9 }).toString('base64') }) + '\n',
  }
  const output = resolve(template)
  await mkdir(output, { recursive: true })
  await Promise.all(Object.entries(files).map(([name, bytes]) => writeFile(join(output, name), bytes)))
  return { wasm, module, board: boardBytes }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [template = fileURLToPath(new URL('../../artifacts/desktop/life-engine', import.meta.url))] = process.argv.slice(2)
  await buildLifeEngine(template)
}

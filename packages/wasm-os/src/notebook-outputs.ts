// SPDX-License-Identifier: MIT
// A notebook's large outputs (plots) live on the shared drive as content-addressed files, named by
// their sha256, and the notebook document keeps a reference. Opening a notebook then reads only its
// text; a plot is read from the drive, and fetched from a peer if need be, when its cell is shown.
// The same plot is one file however often it is drawn.

/** Outputs up to this size stay in the document. */
export const INLINE_OUTPUT_BYTES = 8 * 1024
/** Where the files go, below the shared drive. */
export const OUTPUTS_DIR = '/shared/.notebook-outputs'
/** The output metadata key that names the files: `{ [mime]: { path, sha256, bytes } }`. */
export const OUTPUT_FILES = 'chronolog/files'

export type OutputFileRef = { path: string, sha256: string, bytes: number }
/** a file to write */
export type OutputFile = { path: string, bytes: Uint8Array, mediaType: string }
/** One output of a cell, as ipynb spells it. Read from a notebook document, so checked before use. */
export interface NotebookOutput {
  output_type: string // `stream`, `error`, `display_data` or `execute_result`
  name?: string
  text?: string | string[]
  ename?: string
  evalue?: string
  traceback?: string[]
  data?: Record<string, unknown> // MIME type -> representation
  metadata?: Record<string, unknown>
  execution_count?: number | null
}

const KINDS = Object.freeze(({
  'image/png': { extension: 'png', binary: true },
  'image/jpeg': { extension: 'jpg', binary: true },
  'image/gif': { extension: 'gif', binary: true },
  'image/svg+xml': { extension: 'svg', binary: false },
} as Record<string, { extension: string, binary: boolean }>))
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { sha256Hex } from './internal/util.ts'

export { sha256Hex }

const SHA256 = /^[a-f0-9]{64}$/u
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
/** The bytes, or null where the program's output is no base64. */
function fromBase64(text: string) {
  try { return base64ToBytes(text.replace(/\s/gu, '')) } catch { return null }
}
const toBase64 = (bytes: Uint8Array) => bytesToBase64(bytes)

/**
 * Move each output representation larger than `limit` out of `outputs` into a file. Returns
 * `{ outputs, files }`: the outputs with those representations replaced by a reference in their
 * metadata (the text/plain representation stays), and the files to write, `{ path, bytes, mediaType }`.
 */
export async function externalizeOutputs(outputs: readonly NotebookOutput[], { limit = INLINE_OUTPUT_BYTES, dir = OUTPUTS_DIR } = {}) {
  const files: Map<string, OutputFile> = new Map()
  const result: NotebookOutput[] = []
  for (const output of ((Array.isArray(outputs) ? outputs : []) as readonly NotebookOutput[])) {
    const type = output?.output_type
    if (!record(output) || !record(output.data) || !['display_data', 'execute_result'].includes(type)) {
      result.push(output)
      continue
    }
    const data = { ...output.data }
    const stored = output.metadata?.[OUTPUT_FILES]
    const refs = ({ ...(record(stored) ? stored : {}) } as Record<string, OutputFileRef>)
    for (const [mime, kind] of Object.entries(KINDS)) {
      const value = data[mime]
      if (typeof value !== 'string' || value.length <= limit) continue
      const bytes = kind.binary ? fromBase64(value) : new TextEncoder().encode(value)
      if (bytes === null) continue // it stays in the document as it is
      const sha256 = await sha256Hex(bytes)
      const path = `${dir}/${sha256}.${kind.extension}`
      files.set(path, { path, bytes, mediaType: mime })
      refs[mime] = { path, sha256, bytes: bytes.length }
      delete data[mime]
    }
    if (Object.keys(refs).length === 0) {
      result.push(output)
      continue
    }
    data['text/plain'] ??= 'Image'
    result.push({ ...output, data, metadata: { ...(record(output.metadata) ? output.metadata : {}), [OUTPUT_FILES]: refs } })
  }
  return { outputs: result, files: [...files.values()] }
}

/** The file references of one output, `[[mime, { path, sha256, bytes }]]`, valid ones only. */
export function outputFiles(output: NotebookOutput | null | undefined): [mime: string, ref: OutputFileRef][] {
  const refs = output?.metadata?.[OUTPUT_FILES]
  if (!record(refs)) return []
  return (Object.entries(refs) as [string, OutputFileRef][]).filter(([mime, ref]) => Object.hasOwn(KINDS, mime) && record(ref) &&
    typeof ref.path === 'string' && ref.path.startsWith('/') && !ref.path.split('/').includes('..') &&
    SHA256.test(ref.sha256 ?? '') && Number.isSafeInteger(ref.bytes) && ref.bytes >= 0)
}

/**
 * The value an output representation had before it was moved: base64 for an image, text for SVG.
 * `bytes` are the file's; a file that does not match its reference is refused.
 */
export async function outputValue(mime: string, ref: Pick<OutputFileRef, 'sha256' | 'bytes'>, bytes: unknown) {
  const kind = KINDS[mime]
  if (!kind || !(bytes instanceof Uint8Array)) throw Object.assign(Error('This output is not a stored file.'), { code: 'output:invalid' })
  if (bytes.length !== ref.bytes || await sha256Hex(bytes) !== ref.sha256) {
    throw Object.assign(Error('The stored output does not match its reference.'), { code: 'output:mismatch' })
  }
  return kind.binary ? toBase64(bytes) : new TextDecoder().decode(bytes)
}

/**
 * The outputs with every stored representation read back in (`read(path)` -> bytes or null), as
 * an exported .ipynb or a published page carries them. A file that cannot be read stays a reference.
 */
export async function inlineOutputs(outputs: readonly NotebookOutput[], read: (path: string) => Uint8Array | null | undefined | Promise<Uint8Array | null | undefined>) {
  const result: NotebookOutput[] = []
  for (const output of Array.isArray(outputs) ? outputs : []) {
    const refs = outputFiles(output)
    if (refs.length === 0) {
      result.push(output)
      continue
    }
    const data = { ...output.data }
    const metadataOf = (output.metadata as Record<string, unknown>) // it has refs
    const kept = { ...(metadataOf[OUTPUT_FILES] as Record<string, OutputFileRef>) }
    const loaded = await Promise.all(refs.map(async ([mime, ref]) => {
      const bytes = await read(ref.path)
      return bytes ? [mime, await outputValue(mime, ref, bytes)] as const : null
    }))
    for (const item of loaded) {
      if (!item) continue
      const [mime, value] = item
      data[mime] = value
      delete kept[mime]
    }
    const { [OUTPUT_FILES]: _, ...metadata } = metadataOf
    result.push({ ...output, data, metadata: Object.keys(kept).length > 0 ? { ...metadata, [OUTPUT_FILES]: kept } : metadata })
  }
  return result
}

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

const KINDS = Object.freeze({
  'image/png': { extension: 'png', binary: true },
  'image/jpeg': { extension: 'jpg', binary: true },
  'image/gif': { extension: 'gif', binary: true },
  'image/svg+xml': { extension: 'svg', binary: false },
})
const SHA256 = /^[a-f0-9]{64}$/u
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fromBase64 = text => Uint8Array.from(atob(String(text).replace(/\s/gu, '')), c => c.charCodeAt(0))
function toBase64(bytes) {
  let text = ''
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(text)
}
export async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Move each output representation larger than `limit` out of `outputs` into a file. Returns
 * `{ outputs, files }`: the outputs with those representations replaced by a reference in their
 * metadata (the text/plain representation stays), and the files to write, `{ path, bytes, mediaType }`.
 */
export async function externalizeOutputs(outputs, { limit = INLINE_OUTPUT_BYTES, dir = OUTPUTS_DIR } = {}) {
  const files = new Map()
  const result = []
  for (const output of Array.isArray(outputs) ? outputs : []) {
    if (!record(output) || !record(output.data) || !['display_data', 'execute_result'].includes(output.output_type)) {
      result.push(output)
      continue
    }
    const data = { ...output.data }
    const refs = { ...(record(output.metadata?.[OUTPUT_FILES]) ? output.metadata[OUTPUT_FILES] : {}) }
    for (const [mime, kind] of Object.entries(KINDS)) {
      const value = data[mime]
      if (typeof value !== 'string' || value.length <= limit) continue
      const bytes = kind.binary ? fromBase64(value) : new TextEncoder().encode(value)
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
export function outputFiles(output) {
  const refs = output?.metadata?.[OUTPUT_FILES]
  if (!record(refs)) return []
  return Object.entries(refs).filter(([mime, ref]) => Object.hasOwn(KINDS, mime) && record(ref) &&
    typeof ref.path === 'string' && ref.path.startsWith('/') && !ref.path.split('/').includes('..') &&
    SHA256.test(ref.sha256 ?? '') && Number.isSafeInteger(ref.bytes) && ref.bytes >= 0)
}

/**
 * The value an output representation had before it was moved: base64 for an image, text for SVG.
 * `bytes` are the file's; a file that does not match its reference is refused.
 */
export async function outputValue(mime, ref, bytes) {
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
export async function inlineOutputs(outputs, read) {
  const result = []
  for (const output of Array.isArray(outputs) ? outputs : []) {
    const refs = outputFiles(output)
    if (refs.length === 0) {
      result.push(output)
      continue
    }
    const data = { ...output.data }
    const kept = { ...output.metadata[OUTPUT_FILES] }
    for (const [mime, ref] of refs) {
      const bytes = await read(ref.path)
      if (!bytes) continue
      data[mime] = await outputValue(mime, ref, bytes)
      delete kept[mime]
    }
    const { [OUTPUT_FILES]: _, ...metadata } = output.metadata
    result.push({ ...output, data, metadata: Object.keys(kept).length > 0 ? { ...metadata, [OUTPUT_FILES]: kept } : metadata })
  }
  return result
}

// SPDX-License-Identifier: MIT
// Browser-safe: what a run printed, whatever way the OS recorded it.

/** @import { OsApp, RunResult } from './shapes.mjs' */

const TEXT_ONLY = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** What stands for output that is not text. @param {number} size */
export const binaryOutputNote = size => `${size} ${size === 1 ? 'byte' : 'bytes'} of binary output, not shown. To keep it, send it to a file: command > /mnt/output.bin\n`

/**
 * A run's result with each stream recorded as a blob (`stdoutRef`, `stderrRef`: one too large to
 * keep inline, or not text) read back into `stdout` / `stderr`, through `app.content`. One that is not
 * text reads as a line that says so, and `binary` has its size and its reference. `runOnOs` answers
 * this; a result read from the OS topic (another member's command) needs it too.
 * @template {Partial<Pick<RunResult, 'stdoutRef' | 'stderrRef'>>} R
 * @param {Pick<OsApp, 'content'>} app
 * @param {R} result
 * @returns {Promise<R & Partial<Pick<RunResult, 'binary'>>>}
 */
export async function readRunOutput(app, result) {
  if (result.stdoutRef === undefined && result.stderrRef === undefined) return result
  /** @type {{ stdout?: string, stderr?: string }} */
  const streams = {}
  /** @type {import('./shapes.mjs').BinaryOutput} */
  const binary = {}
  for (const stream of /** @type {const} */ (['stdout', 'stderr'])) {
    const ref = result[/** @type {const} */ (`${stream}Ref`)]
    if (typeof ref !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(ref)) continue
    const bytes = await app.content?.get(ref.slice('cas:sha256-'.length))
    if (!bytes) throw new Error(`CAS_MISSING_NODE:${ref}`)
    try {
      streams[stream] = TEXT_ONLY.decode(bytes)
    } catch {
      streams[stream] = binaryOutputNote(bytes.byteLength)
      binary[stream] = { ref, size: bytes.byteLength }
    }
  }
  return { ...result, ...streams, ...(binary.stdout || binary.stderr ? { binary } : {}) }
}

// SPDX-License-Identifier: MIT
//! The process in which one stranger's work is run (`run-sandbox.ts` starts it, and says what it can reach). It is given
//! the work on its standard input and answers on its standard output. All it ever asks for is content of the OS image, by hash.
//! Whoever reads its answers believes nothing in them that they can check.

import { setPriority } from 'node:os'
import { pathToFileURL } from 'node:url'
import type { RunNode, RunWork } from '@chronolog/derivations/runs'
import { base64ToBytes } from './base64.ts'
import { runWork, type RunFailure, type RunOutcome } from './run-work.ts'

/** What is to be run. `known`: nodes that the work lacks may be asked for. */
export interface SandboxJob { readonly work: RunWork, readonly maxFuel: number, readonly maxMemoryBytes: number, readonly known: boolean }
/** The answer to `need`. */
export interface SandboxNode { readonly node: Omit<RunNode, 'hash'> | null }
export type FromSandbox = { readonly need: string } | { readonly done: RunOutcome | RunFailure } | { readonly fault: string }

/** Most bytes of one message, either way: a work or an output is at most 16 MiB, and its nodes are in base64. */
export const MAX_FRAME_BYTES = 48 * 1024 * 1024

/** A message: its length in four bytes, then its JSON. */
export function frameOf(message: SandboxJob | SandboxNode | FromSandbox): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(message))
  if (text.length > MAX_FRAME_BYTES) throw new Error('RUN_SANDBOX_MESSAGE_TOO_LARGE')
  const frame = new Uint8Array(4 + text.length)
  new DataView(frame.buffer).setUint32(0, text.length)
  frame.set(text, 4)
  return frame
}

/** The messages of a stream. Ends where the stream ends between two of them, and throws for anything else. */
export async function* framesOf(stream: AsyncIterable<Uint8Array>): AsyncGenerator<unknown, void, undefined> {
  let parts: Uint8Array[] = [], held = 0, wanted: number | null = null
  const take = (length: number): Uint8Array => {
    const all = new Uint8Array(held)
    let at = 0
    for (const part of parts) { all.set(part, at); at += part.length }
    parts = held === length ? [] : [all.subarray(length)]
    held -= length
    return all.subarray(0, length)
  }
  for await (const part of stream) {
    parts.push(part)
    held += part.length
    while (held >= (wanted ?? 4)) {
      const bytes = take(wanted ?? 4)
      if (wanted === null) {
        wanted = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0)
        if (wanted > MAX_FRAME_BYTES) throw new Error('RUN_SANDBOX_MESSAGE_TOO_LARGE')
      } else {
        wanted = null
        yield JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      }
    }
  }
  if (held > 0 || wanted !== null) throw new Error('RUN_SANDBOX_MESSAGE_CUT')
}

async function serve(): Promise<void> {
  // Standard output carries the answers alone
  console.log = console.info = console.debug = console.error
  // The person's own programs come first
  try { setPriority(10) } catch { /* a system without priorities */ }
  const messages = framesOf(process.stdin)
  const next = async (): Promise<unknown> => {
    const { value, done } = await messages.next()
    if (done === true) throw new Error('RUN_SANDBOX_CLOSED')
    return value as unknown
  }
  const say = (message: FromSandbox) => { process.stdout.write(frameOf(message)) }
  const { work, maxFuel, maxMemoryBytes, known } = await next() as SandboxJob
  // One question at a time, so that each answer is that of the last one
  let turn: Promise<unknown> = Promise.resolve()
  const ask = (hash: string) => {
    const answer = turn.then(async () => {
      say({ need: hash })
      const { node } = await next() as SandboxNode
      return node === null ? null : { links: node.links, bytes: base64ToBytes(node.base64) }
    })
    turn = answer.catch(() => undefined)
    return answer
  }
  try {
    say({ done: await runWork(work, { maxFuel, maxMemoryBytes, ...(known ? { known: ask } : {}) }) })
  } catch (error) {
    say({ fault: String((error as { message?: unknown } | null)?.message ?? error).slice(0, 500) })
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await serve()

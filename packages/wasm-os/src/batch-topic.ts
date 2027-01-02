// SPDX-License-Identifier: MIT
//! A topic whose program is one of Chronolog's batch programs in Rust that keep rows (`tasks`, `groups`): an entry is a list in canonical CBOR, a row is
//! asked for by its table and keys, and what is read is final.

import { decodeCanonicalCbor, DEFAULT_DECODE_LIMITS, encodeCanonicalCbor, hexToBytes, type CborValue } from '@chronolog/peer-session/canonical'
import { parseCasRef } from '@chronolog/peer-session/kernel'
import type { BatchBindingConfig } from '@chronolog/peer-session'
import { RunEntryRefused, type BuildersDesk } from './builders-desk.ts'
import { write } from './operation.ts'
import type { OsSubmission } from './shapes.ts'

export type BatchApp = Pick<BuildersDesk['app'], 'queryFinal'> & Parameters<typeof write>[0]

export interface BatchTopic {
  /** The ids of all that the program keeps, and up to when that is final. Null while nothing is. */
  ids(): Promise<{ readonly ids: readonly Uint8Array[], readonly atMs: number } | null>
  /** A row, with the time up to which it is final. Null where there is none, or nothing is final. */
  row(table: string, ...keys: readonly Uint8Array[]): Promise<{ readonly value: CborValue, readonly atMs: number } | null>
  /** The program's config, as it is bound now. Null while nothing is final. */
  config(): Promise<CborValue | null>
  /** Enters a list, which declares `contents` and shows rows. The same id again is the same entry. Throws `RunEntryRefused`. */
  enter(operationId: string, entry: readonly [string, ...CborValue[]], contents?: readonly string[], shown?: OsSubmission['shown']): Promise<void>
}

/** `name` is what the program calls itself in its queries. */
export function batchTopic(app: BatchApp, topic: string, name: string): BatchTopic {
  const ask = async (query: string, asked: CborValue): Promise<{ readonly value: Uint8Array, readonly atMs: number, readonly config: unknown } | null> => {
    const answer = await app.queryFinal(topic, { name: `${name}/${query}/1`, ask: encodeCanonicalCbor(asked) })
    if (answer.kind !== 'final') return null
    if (!(answer.value instanceof Uint8Array)) throw new Error(`BATCH_PROGRAM_OTHER: "${topic}" doesn't answer as the program "${name}"`)
    return { value: answer.value, atMs: answer.cut.throughMs, config: answer.binding.config }
  }
  const decode = (bytes: Uint8Array) => decodeCanonicalCbor(bytes, DEFAULT_DECODE_LIMITS)
  return {
    async ids() {
      const all = await ask('all', null)
      return all === null ? null : { ids: decode(all.value) as readonly Uint8Array[], atMs: all.atMs }
    },
    async row(table, ...keys) {
      const found = await ask('read', [table, ...keys])
      return found === null || found.value.length === 0 ? null : { value: decode(found.value), atMs: found.atMs }
    },
    async config() {
      const found = await ask('all', null)
      return found === null ? null : decode(hexToBytes((found.config as BatchBindingConfig).program))
    },
    async enter(operationId, entry, contents = [], shown) {
      const { accepted, reason } = await write(app, {
        operationId, updates: [{ topic, command: 'entry', input: encodeCanonicalCbor([...entry]) }], ...(contents.length === 0 ? {} : { content: contents.map(parseCasRef) }), ...(shown === undefined ? {} : { shown }),
      })
      if (!accepted) throw new RunEntryRefused(entry[0], String(reason))
    },
  }
}

/** The 32 bytes that `cas:sha256-…` names. */
export const hashOfRef = (ref: string): Uint8Array => hexToBytes(parseCasRef(ref))

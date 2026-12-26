// SPDX-License-Identifier: MIT
// Rows of another domain, or another log, that a command reads (docs/VERIFIABLE_COMPUTING.md §2).
//
// A program can't read outside its own domain. It is *shown* rows: they come with the command, each
// device checks the proof and the signatures under them before the program starts, and they are part of
// the run's inputs, in CHRONOLOG_SHOWN. Which rows it needs only the program knows. So it asks for one
// it lacks, by the command `want` to `chronolog/shown`. Nothing of that run applies. It answers what it `wants`,
// and whoever started it starts it again with these rows, if the program may have them.
import type { LogRef } from '@chronolog/peer-session'
import type { OsApp, WantedRow } from './shapes.ts'

type Show = NonNullable<OsApp['show']>
type ShowRow = Parameters<Show>[1][number]
type ShownWithKeys = NonNullable<Awaited<ReturnType<Show>>>

/**
 * What a command may be shown: rows of these domains of its log, or what the function makes of a wanted
 * row (one of another log, say; null: not this one). What a command is shown is written into its own domain,
 * where whoever may read that domain can read it.
 */
export type ShowsOption = readonly string[] | ((row: WantedRow) => LogRef | null)

/** How often a command may ask for more, each time by what it found in the last rows. */
export const SHOWN_ROUNDS = 8

const refused = (code: string, detail: string) => Object.assign(new Error(`${code}: ${detail}`), { code })
const bytesOf = (hex: string) => Uint8Array.from(hex.match(/../gu) ?? [], byte => parseInt(byte, 16))

/** The wanted rows as references, each allowed by `shows`. */
export function allowedRows(wanted: readonly WantedRow[], shows: ShowsOption): LogRef[] {
  return wanted.map(row => {
    const ref = typeof shows === 'function' ? shows(row) : shows.includes(row.domain)
      ? { domain: row.domain, path: row.path.map(step => typeof step === 'object' ? bytesOf(step.hex) : step) }
      : null
    if (ref === null) throw refused('OS_ROWS_NOT_ALLOWED', `The program asked for ${row.domain} ${JSON.stringify(row.path)}`)
    return ref
  })
}

/**
 * The rows with what shows them, all of one source under one signed state. They are asked for anew each
 * round, so a program that asks twice still sees both of its rows as they stood at one time.
 */
export async function showRows(app: Pick<OsApp, 'show'>, refs: readonly LogRef[]): Promise<ShownWithKeys> {
  const sources: { ref: LogRef, rows: ShowRow[] }[] = []
  for (const ref of refs) {
    if (ref.zk !== undefined || ref.fields !== undefined || (ref.once ?? null) !== null) throw refused('OS_ROWS_UNSUPPORTED', 'A command is shown plain rows to read')
    let source = sources.find(s => s.ref.log === ref.log && s.ref.domain === ref.domain && s.ref.as === ref.as)
    if (source === undefined) sources.push(source = { ref, rows: [] })
    source.rows.push({ path: ref.path, taker: null })
  }
  const parts = await Promise.all(sources.map(async ({ ref: { log, domain, as }, rows }) => {
    const shown = log !== undefined ? await log.show(domain, rows, as === undefined ? {} : { as }) : await app.show?.(domain, rows, as === undefined ? { self: true } : { as })
    if (!shown) throw refused('OS_ROWS_UNAVAILABLE', `No signed state of ${domain} can be shown yet`)
    return shown
  }))
  // One signer may stand under several of them
  const keys = new Map(parts.flatMap(part => part.keys.map(key => [`${key[0]}:${key[1].join()}`, key] as const)))
  return { rows: parts.flatMap(part => part.rows), keys: [...keys.values()] }
}

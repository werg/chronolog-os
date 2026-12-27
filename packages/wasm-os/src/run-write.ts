// SPDX-License-Identifier: MIT
// Browser-safe: writing a run to an OS topic, with the packages it installs.
//
// A run goes out before anybody knows what it installs, and an OS names no package that its log lacks. So
// the write that installs one brings it (`run.brings`, which is also the write's `content`): the log refuses
// the write (CONTENT_UNAVAILABLE) unless its host holds the package or this device sends it. A run that
// would install what its write doesn't bring changes nothing and answers what is lacking (`brings` of its
// record, os-topic.ts). It is then written again with that. A run with a passed vote does the same.
import { parseCasRef } from '@chronolog/peer-session/kernel'
import { observeOperation, operationError, refusalReason, write, type Written } from './operation.ts'
import { notRecorded } from './stopped.ts'

import type { CasRef, KeptRun, OsApp, OsConfig, OsSubmission, RunRecord, WantedRow, WantsRows } from './shapes.ts'

/**
 * Puts packages into `app.cas`, from where they go to the log's host with the write:
 * `refs => provideNixPackages(app.cas, source, refs)` (nix-catalogue-node.ts).
 */
export type ProvidePackages = (refs: CasRef[]) => Promise<void>

/** How often a run may be made again: each time it asked for something else than the time before. */
const ROUNDS = 8

/** The packages a run would install and its write lacks. None: its answer stands. */
export const lackingPackages = (record: unknown): readonly CasRef[] => (record as Partial<RunRecord> | null | undefined)?.brings ?? []

/** The same run as a write of its own that brings `refs` too. Its first update is the run's. */
export function bringing<S extends Pick<OsSubmission, 'updates' | 'operationId' | 'content'>>(submission: S, refs: readonly CasRef[]): S {
  const [run, ...others] = submission.updates
  const input = run?.input as { brings?: readonly CasRef[] }
  return {
    ...submission,
    // Named by the first write, so that a retry finds both
    ...(submission.operationId !== undefined ? { operationId: submission.operationId + '.brings' } : {}),
    content: [...new Set([...submission.content ?? [], ...refs.map(parseCasRef)])],
    updates: [{ ...run, input: { ...input, brings: [...new Set([...input.brings ?? [], ...refs])].sort() } }, ...others],
  } as unknown as S
}

/**
 * Get packages ready for the write that installs them. It refuses those of the catalogue that this runtime cannot
 * start (RUNTIME_TOO_OLD). What the OS's list does not name, or this device cannot read, is left to the run.
 */
export async function preparePackages(app: OsApp, topic: string, refs: readonly CasRef[], provide: ProvidePackages | null = null): Promise<void> {
  const { cas } = app
  const image = (app.session?.authority?.latest()?.registers?.bindings?.get(topic)?.config as OsConfig | null | undefined)?.derive?.descriptors?.[0]
  if (cas && image) {
    const [{ readWasiProcV3Descriptor, wasiProcV3Packages }, { NIX_CATALOGUE_MOUNT, readNixCatalogueNeeds }, { assertRuntimeProvides }] =
      await Promise.all([import('@chronolog/peer-session/kernel'), import('./nix-catalogue.ts'), import('./wasi-ext.ts')])
    const known = await (async () => {
      const mount = (await wasiProcV3Packages(cas, await readWasiProcV3Descriptor(cas, image, 'public'), 'public'))[NIX_CATALOGUE_MOUNT]
      return mount ? readNixCatalogueNeeds(cas, mount) : new Map()
    })().catch(() => new Map())
    assertRuntimeProvides(Object.fromEntries(refs.map(ref => known.get(ref)).filter(entry => entry !== undefined).map(entry => ['nixpkgs:' + entry.attr, entry])))
  }
  await provide?.([...refs])
}

/** The record of a run that this device wrote, or null where it was refused. */
export async function readRunRecord(app: OsApp, topic: string, operationId: string): Promise<KeptRun | null> {
  // An attachment submits a local ID. Only the stored receipt uses the binding scope.
  const receiptId = app.scopeOperationId?.(operationId) ?? operationId
  const receipt = (await app.query(topic, { query: 'result', operationId: receiptId }) as KeptRun | null)
  if (receipt && (receipt.operationId !== undefined || receiptId !== operationId) && receipt.operationId !== receiptId) {
    throw Object.assign(Error('OS_RECEIPT_MISMATCH'), { code: 'OS_RECEIPT_MISMATCH' })
  }
  return receipt
}

export interface SubmitRunOptions {
  provide?: ProvidePackages | null // leave it out where the log's host holds the packages
  /** Gets the rows of other logs and domains that the run asks for. Without it a run is shown none. */
  show?: ((rows: readonly WantedRow[]) => Promise<OsSubmission['shown']>) | null
  /** Only says what the run would do here. Nothing is written or installed. */
  preview?: boolean
}
/** What a run came to. `record` is null for one that was refused. */
export type WrittenRun = Omit<Written, 'op'> & { readonly record: KeptRun | RunRecord | null }

/** Say what a submission would do here, without making it. */
async function trial(app: OsApp, asked: OsSubmission & { operationId: string }): Promise<Omit<Written, 'op'>> {
  const { operationId } = asked
  const { outcomes } = await app.simulate(asked).catch(async error => { throw operationError(await notRecorded(app, error, operationId), operationId, 'simulate') })
  const accepted = outcomes.length > 0 && outcomes.every(at => at.outcome === 'accepted'), reason = accepted ? null : refusalReason({ outcomes }) ?? 'refused'
  return { operationId, opId: null, stored: false, accepted, outcome: accepted ? 'accepted' : 'rejected', reason, rejectionCode: reason, outcomes }
}

/**
 * Write a run (the first update of `asked`), or answer it where it changed nothing. One that lacks packages or rows
 * changed nothing either: it is made again with them, as an operation of its own name, which a retry finds.
 */
export async function submitRun(app: OsApp, asked: OsSubmission & { operationId: string }, { provide = null, show = null, preview = false }: SubmitRunOptions = {}): Promise<WrittenRun> {
  const topic = asked.updates[0]?.topic as string, rows = new Map<string, WantedRow>(), hosted = typeof app.sync === 'function'
  for (let next = asked, round = 0; ; round++) {
    let done: Omit<Written, 'op'>, record: KeptRun | RunRecord | null
    if (preview) {
      done = await trial(app, next)
      record = done.accepted ? done.outcomes[0]?.result as RunRecord : null
    } else {
      const { op, ...made } = await write(app, { ...next, mayOnlyRead: true })
      done = made
      if (next.content?.length && made.accepted && made.stored && hosted) {
        // Whether the packages are there the log's host says. One that can't be reached now says it later, as with any write
        await Promise.resolve(app.sync?.()).catch(() => {})
        const { outcome, rejectionCode } = await observeOperation(op)
        done = { ...made, accepted: outcome === 'accepted', outcome, reason: rejectionCode, rejectionCode }
      }
      record = !done.accepted ? null : made.outcomes.length > 0 ? made.outcomes[0]?.result as RunRecord
        : await observeOperation(op, 'output', () => readRunRecord(app, topic, made.operationId))
    }
    const refs = lackingPackages(record), wants = (record as Partial<WantsRows> | null)?.wants ?? []
    if (refs.length === 0 && wants.length === 0) return { ...done, record }
    const known = rows.size
    for (const row of wants) rows.set(JSON.stringify(row), row)
    // Asked again for what it has: it would go on so for ever
    if (round === ROUNDS || (wants.length > 0 && (show === null || rows.size === known))) {
      const code = refs.length > 0 ? 'os:lacks_packages' : 'os:wants_rows'
      return { ...done, accepted: false, outcome: 'rejected', reason: code, rejectionCode: code, record: null }
    }
    if (refs.length > 0) {
      // (a branch's writes are said again when it is published, and the log asks for the packages then)
      if (!preview && hosted) await preparePackages(app, topic, refs, provide)
      const { content, ...bringer } = bringing(next, refs)
      // A preview installs nothing, so the packages need not be there
      next = preview ? bringer : { ...bringer, content }
    } else next = { ...next, operationId: next.operationId + '.shown', shown: await show!([...rows.values()]) }
  }
}

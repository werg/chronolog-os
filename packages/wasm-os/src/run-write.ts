// SPDX-License-Identifier: MIT
// Browser-safe: writing a run to an OS topic, with the packages it installs.
//
// A run goes out before anybody knows what it installs, and an OS names no package that its log lacks. So
// the write that installs one brings it (`run.brings`, which is also the write's `content`): the log refuses
// the write (CONTENT_UNAVAILABLE) unless its host holds the package or this device sends it. A run that
// would install what its write doesn't bring changes nothing and answers what is lacking (`brings` of its
// record, os-topic.ts). It is then written again with that. A run with a passed vote does the same.
import { parseCasRef } from '@chronolog/peer-session/kernel'
import { observeOperation, submitOperation } from './operation.ts'

import type { CasRef, KeptRun, OsApp, OsConfig, OsSubmission, RunRecord, Submitted } from './shapes.ts'
import type { SettledWrite } from './operation.ts'

/**
 * Puts packages into `app.cas`, from where they go to the log's host with the write:
 * `refs => provideNixPackages(app.cas, source, refs)` (nix-catalogue-node.ts).
 */
export type ProvidePackages = (refs: CasRef[]) => Promise<void>

/** How often a run may be written again: each time it installed something else than the time before. */
export const BRING_ROUNDS = 4

/** The packages a run would install and its write lacks. None: its answer stands. */
export const lackingPackages = (record: unknown): readonly CasRef[] => (record as Partial<RunRecord> | null | undefined)?.brings ?? []

/** The same run as a write of its own that brings `refs` too. Its first update is the run's. */
export function bringing<S extends Pick<OsSubmission, 'updates' | 'operationId' | 'content'>>(submission: S, refs: readonly CasRef[]): S {
  // (a trial of the run without them says nothing of this one)
  const { from: _, ...asked } = submission as S & Pick<OsSubmission, 'from'>
  const [run, ...others] = submission.updates
  const input = run?.input as { brings?: readonly CasRef[] }
  return {
    ...asked,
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
  settled?: (op: Submitted) => Promise<SettledWrite> // how the caller waits for a write's outcome here
}
/**
 * Write a run (the first update of `submission`) and wait for what it came to here; with the packages it
 * installs, if it does. `record` is null for one that was refused.
 */
export async function submitRun(app: OsApp, submission: OsSubmission & { operationId: string }, { provide = null, settled = observeOperation }: SubmitRunOptions = {}): Promise<{ operationId: string, done: SettledWrite, record: KeptRun | null }> {
  const topic = submission.updates[0]?.topic as string
  for (let next = submission, round = 0; ; round++) {
    const { operationId } = next
    const op = await submitOperation(app, next)
    let done = await settled(op)
    if (next.content?.length && done.outcome === 'accepted' && app.sync) {
      // Until here only this device took it. Whether the packages are there the log's host says. One that can't be
      // reached now says it later, as with any write
      await Promise.resolve(app.sync()).catch(() => {})
      done = await observeOperation(op)
    }
    const record = done.outcome === 'accepted' ? await observeOperation(op, 'output', () => readRunRecord(app, topic, operationId)) : null
    const refs = lackingPackages(record)
    if (refs.length === 0) return { operationId, done, record }
    if (round === BRING_ROUNDS) throw Object.assign(new Error('os:lacks_packages'), { code: 'os:lacks_packages' })
    await preparePackages(app, topic, refs, provide)
    next = bringing(next, refs)
  }
}

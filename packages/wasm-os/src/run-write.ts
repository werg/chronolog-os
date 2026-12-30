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

import { bytesToBase64 } from './base64.ts'
import type { OutsideError } from './outside.ts'
import type { AskedRequest, AsksOutside, CasRef, KeptRun, OsApp, OsConfig, OsSubmission, RunRecord, WantedRow, WantsRows } from './shapes.ts'

/**
 * Puts packages into `app.cas`, from where they go to the log's host with the write:
 * `refs => provideNixPackages(app.cas, source, refs)` (nix-catalogue-node.ts).
 */
export type ProvidePackages = (refs: CasRef[]) => Promise<void>

/** How often a run may be made again: each time it asked for something else than the time before. */
const ROUNDS = 8

/** A request of a run's program to the outside, whole. */
export interface OutsideRequest { /** What an answer says it is for. */ readonly digest: string, readonly method: string, readonly url: string, readonly headers: readonly (readonly [string, string])[], readonly body: Uint8Array }
/** What came of it, or why nothing did (`offline`: nobody is there for it). */
export type OutsideAnswer = { readonly status: number, readonly headers?: readonly (readonly [string, string])[], readonly body?: Uint8Array } | { readonly error: OutsideError }
/** An answer as the input of a run has it: JSON, with a body of some size as content of the log. */
export interface GivenAnswer { readonly digest: string, readonly method: string, readonly url: string, readonly parts: readonly GivenPart[] }
type GivenPart = { readonly head: { readonly status: number, readonly headers: readonly (readonly [string, string])[], readonly url: string } }
  | { readonly data: string | { readonly bodyRef: CasRef }, readonly size: number } | { readonly end: true } | { readonly error: OutsideError }
/** Data up to this stands in the run's write, and more is content of its own. */
const INLINE_BYTES = 9 * 1024
const MAX_REQUEST_BYTES = 64 * 1024 * 1024

async function wholeRequest(app: OsApp, { digest, method, url, headers, body }: AskedRequest): Promise<OutsideRequest> {
  const read = async (ref: CasRef) => {
    const hash = parseCasRef(ref)
    const bytes = app.cas
      ? await (await import('@chronolog/peer-session/kernel')).readBlobDag(app.cas, hash, 'any', { maxBytes: MAX_REQUEST_BYTES })
      : await app.content?.get(hash) ?? null
    if (bytes === null) throw new Error('OS_REQUEST_UNAVAILABLE')
    return bytes
  }
  const whole = new Uint8Array(body?.bytes ?? 0)
  let at = 0
  for (const ref of body?.refs ?? []) {
    const bytes = await read(ref)
    whole.set(bytes, at)
    at += bytes.length
  }
  return { digest, method, url, headers: 'ref' in headers ? JSON.parse(new TextDecoder().decode(await read(headers.ref))) as OutsideRequest['headers'] : headers, body: whole }
}

/** `answer` for the input of a run on `topic`: what `answers` of `submitRun` holds. */
export async function givenAnswer(app: OsApp, topic: string, { digest, method, url }: Pick<OutsideRequest, 'digest' | 'method' | 'url'>, answer: OutsideAnswer): Promise<GivenAnswer> {
  if ('error' in answer) return { digest, method, url, parts: [{ error: answer.error }] }
  const { status, headers = [], body = new Uint8Array(0) } = answer, parts: GivenPart[] = [{ head: { status, headers, url } }]
  if (body.length > INLINE_BYTES) {
    const put = await (app.content as unknown as { put(bytes: Uint8Array, options: { topic: string }): Promise<{ hash?: string, id?: string }> }).put(body, { topic })
    parts.push({ data: { bodyRef: `cas:sha256-${put.hash ?? put.id}` as CasRef }, size: body.length })
  } else if (body.length > 0) parts.push({ data: bytesToBase64(body), size: body.length })
  return { digest, method, url, parts: [...parts, { end: true }] }
}
/** The content that `answers` name. */
const contentOf = (answers: readonly GivenAnswer[]) => answers.flatMap(({ parts }) => parts.flatMap(part => 'data' in part && typeof part.data === 'object' ? [parseCasRef(part.data.bodyRef)] : []))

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
  /**
   * Does what the run's programs ask of the outside (`/dev/http`), one request after the other and each once: the run is
   * made again with what came. Without it, they are told that nobody is there. What it throws ends the run.
   */
  outside?: ((request: OutsideRequest) => Promise<OutsideAnswer>) | null
  /** Answers that the run has from the start (`givenAnswer`). Those of `outside` are added to it, so whoever stops in between goes on with them. */
  answers?: GivenAnswer[]
  /** Only says what the run would do here. Nothing is written or installed. */
  preview?: boolean
}
/** What a run came to. `record` is null for one that was refused. */
export type WrittenRun = Omit<Written, 'op'> & { readonly record: KeptRun | RunRecord | null }

/** Say what a submission would do here, without making it. */
async function trial(app: OsApp, asked: OsSubmission & { operationId: string }): Promise<Omit<Written, 'op'> & { readonly onlyRead: boolean }> {
  const { operationId } = asked
  const found = await app.simulate(asked).catch(async error => { throw operationError(await notRecorded(app, error, operationId), operationId, 'simulate') })
  const { outcomes } = found, accepted = outcomes.length > 0 && outcomes.every(at => at.outcome === 'accepted'), reason = accepted ? null : refusalReason({ outcomes }) ?? 'refused'
  return { operationId, opId: null, stored: false, accepted, outcome: accepted ? 'accepted' : 'rejected', reason, rejectionCode: reason, outcomes, onlyRead: 'onlyRead' in found && found.onlyRead === true }
}

/**
 * Write a run (the first update of `asked`), or answer it where it changed nothing. One that lacks packages or rows
 * changed nothing either: it is made again with them, as an operation of its own name, which a retry finds.
 *
 * One that may ask something of the outside goes out once it asks nothing more, and is not run again for that.
 */
export async function submitRun(app: OsApp, asked: OsSubmission & { operationId: string }, { provide = null, show = null, outside = null, answers = [], preview = false }: SubmitRunOptions = {}): Promise<WrittenRun> {
  const topic = asked.updates[0]?.topic as string, rows = new Map<string, WantedRow>(), hosted = typeof app.sync === 'function'
  const answering = (submission: typeof asked): typeof asked => {
    const [run, ...others] = submission.updates, content = preview ? [] : [...new Set([...submission.content ?? [], ...contentOf(answers)])]
    return { ...submission, ...(content.length > 0 ? { content } : {}), updates: [{ ...run, input: { ...run?.input as object, answers: [...answers] } }, ...others] } as unknown as typeof asked
  }
  for (let next = outside ? answering(asked) : asked, round = 0; ; round++) {
    let done: Omit<Written, 'op'> | undefined, record: KeptRun | RunRecord | null = null
    if (preview || (outside && hosted)) {
      const tried = await trial(app, next)
      record = tried.accepted ? tried.outcomes[0]?.result as RunRecord : null
      if (preview || !tried.accepted || tried.onlyRead) done = tried
    }
    if (done === undefined) {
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
    const asks = (record as Partial<AsksOutside> | null)?.asks
    if (asks !== undefined && outside) {
      const request = await wholeRequest(app, asks)
      answers.push(await givenAnswer(app, topic, request, await outside(request)))
      // Stored all the same: what it read had changed by then
      next = answering(done.stored ? { ...next, operationId: next.operationId + '.asked' } : next)
      round--
      continue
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

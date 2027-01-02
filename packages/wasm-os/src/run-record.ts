// SPDX-License-Identifier: MIT
//! Run records (docs/VERIFIABLE_COMPUTING.md §1): all that went into one run, so that somebody who
//! has neither the log nor any trust in its devices can run it again and compare.
//!
//!   const [record] = await recordsOf(app, { opId })     // from a log this device holds
//!   const bundle = await exportRun(record, app.cas)     // with the content the run reads
//!   const checked = await checkRun(bundle)              // anywhere: 'confirmed', 'refuted' or 'incomplete'
//!
//! A bundle is made by running the record in an empty store and keeping what that run had to fetch,
//! with the files of the packages it touched whole. It holds nothing else of the drive.

import {
  casRef, ContentAddressedStore, contentResourceHashes, executeWasiProcV3, MemoryBytesStore, parseCasRef, readWasiProcV3Descriptor, type JsonValue,
} from '@chronolog/peer-session/kernel'
import { bytesToHex, sha256Sync } from '@chronolog/peer-session/canonical'
import type { LogApplicationSession } from '@chronolog/peer-session'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { canonicalJson } from './internal/util.ts'

export const RUN_RECORD_FORMAT = 'chronolog-run-record/v1'
export const RUN_BUNDLE_FORMAT = 'chronolog-run-bundle/v1'

/** What a topic of the log answered to a program's query. */
export type RunAnswer = { readonly topic: string, readonly query: JsonValue } & ({ readonly value: JsonValue } | { readonly error: string })

/** All that one run depends on. */
export interface RunRecord {
  readonly format: typeof RUN_RECORD_FORMAT
  /** The descriptor (`cas:sha256-…`): the program, its packages and its limits. */
  readonly fn: string
  readonly inputs: JsonValue
  /** The drive as it stood before, by its root, and the accounts. */
  readonly context: JsonValue
  /** What the log answered, each query once, in the order of their canonical JSON. */
  readonly answers: readonly RunAnswer[]
}

/** A run of a log: what went in, and what the log says came out (`cas:sha256-…`, as a claim names it). */
export interface RecordedRun {
  readonly runId: string
  readonly record: RunRecord
  readonly outputRoot: string
}

/** A run with the content it reads, for somebody who has nothing else. */
export interface RunBundle extends RecordedRun {
  readonly format: typeof RUN_BUNDLE_FORMAT
  readonly nodes: readonly { readonly hash: string, readonly links: readonly string[], readonly base64: string }[]
}

export type RunCheck =
  /** Run again here, with this outcome. `refuted`: the outcome is another than the one claimed. */
  | { readonly verdict: 'confirmed' | 'refuted', readonly runId: string, readonly claimed: string, readonly outputRoot: string, readonly output: JsonValue }
  /** It could not be run to its end: something it reads is missing (`missing`). This says nothing about the claim. */
  | { readonly verdict: 'incomplete', readonly runId: string, readonly claimed: string, readonly missing: string }

/** A record that cannot be made, read or run. Never a verdict on what somebody claimed. */
export class RunRecordError extends Error {
  readonly code: string
  constructor(code: string, detail?: string) {
    super(detail === undefined ? code : `${code}:${detail}`)
    this.name = 'RunRecordError'
    this.code = code
  }
}

const HASH = /^[0-9a-f]{64}$/u
const REF = /^cas:sha256-[0-9a-f]{64}$/u
const text = new TextEncoder()
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const keyOf = (topic: string, query: JsonValue) => canonicalJson([topic, query])
const digestOf = (answer: { value: JsonValue } | { error: string }) => bytesToHex(sha256Sync(text.encode(canonicalJson(answer))))
const byKey = (a: RunAnswer, b: RunAnswer) => {
  const x = keyOf(a.topic, a.query), y = keyOf(b.topic, b.query)
  return x < y ? -1 : x > y ? 1 : 0
}

/** The id of a run: it commits to everything the run depends on, so one outcome is right for it. */
export function runIdOf(record: RunRecord): string {
  const { fn, inputs, context, answers } = record
  return bytesToHex(sha256Sync(text.encode(`${RUN_RECORD_FORMAT}\0${canonicalJson({ fn, inputs, context, answers })}`)))
}

/** `value` as a record, or a `RunRecordError`: exactly its fields, and its answers in their one order. */
export function readRunRecord(value: unknown): RunRecord {
  const bad = (why: string) => new RunRecordError('RUN_RECORD_INVALID', why)
  if (!isRecord(value) || value.format !== RUN_RECORD_FORMAT) throw bad('format')
  if (Object.keys(value).sort().join() !== 'answers,context,fn,format,inputs') throw bad('fields')
  if (typeof value.fn !== 'string' || !REF.test(value.fn)) throw bad('fn')
  if (!isRecord(value.inputs)) throw bad('inputs')
  if (!Array.isArray(value.answers)) throw bad('answers')
  let last = ''
  for (const a of value.answers as unknown[]) {
    if (!isRecord(a) || typeof a.topic !== 'string' || a.query === undefined || Object.keys(a).length !== 3 ||
        (a.value === undefined) === (typeof a.error !== 'string')) throw bad('answer')
    const key = keyOf(a.topic, a.query as JsonValue)
    if (key <= last) throw bad('answers out of order')
    last = key
  }
  return value as unknown as RunRecord
}

type Answers = LogApplicationSession['session'] extends { derivationAnswers(): readonly (infer A)[] } ? A : never
/** A log this device holds, folded with the program that ran. */
export type RunSource = Pick<LogApplicationSession, 'session' | 'cas' | 'readView' | 'readViewAt' | 'history'>

/**
 * The runs behind one entry of the log (`factId`), as records with what came of each: a command, or
 * a step of a job. `intentId` picks the run of one command (a run's `opId`). A device that believed
 * the answers has the records as well: it need not have run anything.
 */
export async function recordsOf(app: RunSource, { factId, intentId }: { factId: string, intentId?: string }): Promise<RecordedRun[]> {
  // An entry kept folded from before a reopen is folded again, so that its answers are held here
  await app.session.checkProofs({ factId })
  const attestation = app.session.factAttestation(factId)
  if (attestation === null) throw new RunRecordError('RUN_RECORD_UNKNOWN_ENTRY', factId)
  const steps = new Set(attestation.steps.map(step => step.drvHash))
  const found = app.session.derivationAnswers().filter(answer => answer.profile === 'wasi-proc-v3' && steps.has(answer.keys.drvHash)).map(answer => {
    const { request } = answer
    if (request === undefined) throw new RunRecordError('RUN_RECORD_REQUEST_NOT_KEPT', factId)
    return { answer, request }
  }).filter(({ request }) => intentId === undefined || (isRecord(request.inputs) && request.inputs.intentId === intentId))
  // One derivation over two drives: the entry doesn't say which of them it used
  if (new Set(found.map(({ answer }) => answer.keys.drvHash)).size !== found.length) throw new RunRecordError('RUN_RECORD_AMBIGUOUS', factId)
  const { ask, release } = asker(app, factId, attestation.domain)
  try {
    return await Promise.all(found.map(async ({ answer, request: { fn, inputs, context } }) => {
      const record: RunRecord = { format: RUN_RECORD_FORMAT, fn, inputs, context, answers: await answersOf(await readsOf(app, answer), ask) }
      return { runId: runIdOf(record), record, outputRoot: answer.outputRoot }
    }))
  } finally {
    await release()
  }
}

type Ask = (topic: string, query: JsonValue) => AsyncGenerator<{ value: JsonValue } | { error: string }>

/**
 * What the log answers to a query, now and around the entry. A run keeps the digest of each answer
 * it got, so whichever of these gives that digest is the answer.
 */
function asker(app: RunSource, factId: string, domain: string): { ask: Ask, release: () => Promise<void> } {
  type View = Awaited<ReturnType<RunSource['readView']>>
  const views: (() => Promise<View | null>)[] = [
    () => app.readView(),
    async () => {
      const before = await previousEntry(app, factId, domain)
      return before === null ? null : app.readViewAt({ factId: before })
    },
    () => app.readViewAt({ factId }),
  ]
  const opened = new Map<number, Promise<View | null>>()
  const ask: Ask = async function* (topic, query) {
    for (const [i, open] of views.entries()) {
      if (!opened.has(i)) opened.set(i, open())
      const view = await opened.get(i)
      if (view === null || view === undefined) continue
      if (topic === '$topics') { yield { value: [...view.topics] }; continue }
      try {
        yield { value: (await view.query<JsonValue | undefined>(topic, query)) ?? null }
      } catch (error) {
        yield { value: view.topic<JsonValue>(topic) ?? null }
        const { code, message } = error as { code?: unknown, message?: unknown }
        for (const said of [message, code]) if (typeof said === 'string') yield { error: said }
      }
    }
  }
  const release = async () => {
    for (const pending of opened.values()) {
      const view = await pending.catch(() => null)
      view?.release()
    }
  }
  return { ask, release }
}

/** The entry before this one in the order the domain is folded in. */
async function previousEntry(app: RunSource, factId: string, domain: string): Promise<string | null> {
  let previous: string | null = null, cursor: string | undefined
  for (;;) {
    const page: Awaited<ReturnType<RunSource['history']>> = await app.history({ limit: 200, ...(cursor === undefined ? {} : { cursor }) })
    for (const command of page.commands) {
      if (command.domain !== domain) continue
      if (command.factId === factId) return previous
      previous = command.factId
    }
    if (!page.more) return null
    cursor = page.next
  }
}

/** What a run read, which its answer names by its root. */
async function readsOf(app: RunSource, { readsRoot }: Pick<Answers, 'readsRoot'>): Promise<JsonValue> {
  const node = await app.cas.get(parseCasRef(readsRoot))
  if (node === null) throw new RunRecordError('RUN_RECORD_READS_LOST', readsRoot)
  return JSON.parse(new TextDecoder().decode(node.bytes)) as JsonValue
}

async function answersOf(reads: JsonValue, ask: Ask): Promise<RunAnswer[]> {
  const log = isRecord(reads) && Array.isArray(reads.log) ? reads.log as unknown as { topic: string, query: JsonValue, answer: string }[] : []
  const out = new Map<string, RunAnswer>()
  for (const { topic, query, answer: digest } of log) {
    const key = keyOf(topic, query)
    if (out.has(key)) continue
    for await (const said of ask(topic, query)) if (digestOf(said) === digest) { out.set(key, { topic, query, ...said }); break }
    // Better no record than one that comes to something else
    if (!out.has(key)) throw new RunRecordError('RUN_RECORD_ANSWER_LOST', topic)
  }
  return [...out.values()].sort(byKey)
}

/** The run asked for content that is not here. */
class MissingHere extends Error {
  readonly what: string
  constructor(what: string) { super(what); this.what = what }
}

export interface RerunOptions {
  /** Refuse a record that may use more fuel than this. A descriptor's own limit always holds. */
  readonly maxFuel?: number
  /** Give the store this node, if it can be had. */
  readonly fetch?: (hash: string) => Promise<boolean>
}

/** Answers a program's queries with those of a record, and knows whether each was needed and none was missing. */
export function answersOfRecord(record: RunRecord) {
  const held = new Map(record.answers.map(a => [keyOf(a.topic, a.query), 'value' in a ? { value: a.value } : { error: a.error }]))
  const asked = new Set<string>()
  // Kept beside the error it throws: a query that fails must never look like an answer to the program
  let unanswered: string | null = null
  return {
    queryTopic: (topic: string, query: JsonValue) => {
      const key = keyOf(topic, query), answer = held.get(key)
      if (answer === undefined) { unanswered = topic; return Promise.reject(new MissingHere(topic)) }
      asked.add(key)
      return Promise.resolve(answer)
    },
    assertAnswered: () => { if (unanswered !== null) throw new MissingHere(unanswered) },
    /** A record with more than the run used would give the same run a second id. */
    assertAllUsed: () => { if (asked.size !== held.size) throw new RunRecordError('RUN_RECORD_INVALID', 'answers nobody asked for') },
  }
}

/** An outcome as a claim names it. */
export async function outputRootOf(cas: ContentAddressedStore, output: JsonValue): Promise<string> {
  return casRef(await cas.put(text.encode(canonicalJson(output)), contentResourceHashes([output]), 'public'))
}

/** Run a record again from what `cas` holds: its output, and the reference that a claim would name. */
export async function rerun(value: RunRecord, cas: ContentAddressedStore, { maxFuel, fetch }: RerunOptions = {}): Promise<{ output: JsonValue, outputRoot: string }> {
  const record = readRunRecord(value)
  const once = async () => {
    const descriptor = await readWasiProcV3Descriptor(cas, record.fn, 'any')
    const wanted = isRecord(record.inputs) && typeof record.inputs.maxFuel === 'number' ? Math.min(record.inputs.maxFuel, descriptor.maxFuel) : descriptor.maxFuel
    if (maxFuel !== undefined && wanted > maxFuel) throw new RunRecordError('RUN_RECORD_TOO_LARGE', String(wanted))
    const answers = answersOfRecord(record)
    try {
      const { output } = await executeWasiProcV3({
        cas, descriptor, inputs: record.inputs, context: record.context, partition: 'public',
        ...(descriptor.queriesLog === true ? { queryTopic: answers.queryTopic } : {}),
        ...(fetch === undefined ? {} : { fetchMissing: async (missing: { nodes: readonly string[] } | { tree: string }) => {
          for (const hash of 'tree' in missing ? [missing.tree] : missing.nodes) await fetch(hash)
        } }),
      })
      answers.assertAnswered()
      answers.assertAllUsed()
      // As it is stored and read back
      return { output: JSON.parse(canonicalJson(output)) as JsonValue, outputRoot: await outputRootOf(cas, output) }
    } catch (error) {
      answers.assertAnswered()
      throw error
    }
  }
  const tried = new Set<string>()
  for (;;) {
    try { return await once() } catch (error) {
      const hash = missingHash(error)
      if (hash === null) throw error
      if (fetch === undefined || tried.has(hash) || !await fetch(hash)) throw new MissingHere(hash)
      tried.add(hash)
    }
  }
}

function missingHash(error: unknown): string | null {
  const { hash } = isRecord(error) || error instanceof Error ? error as { hash?: unknown } : {}
  return typeof hash === 'string' && HASH.test(hash) ? hash : null
}

/**
 * A run with the content it needs from `source`. What `known` holds is left out: a store with the OS
 * image, for somebody who has the same image. Refuses with `RUN_RECORD_DIFFERS` when running it here
 * comes to something else than the log says: then the log's answer is wrong, or this device is.
 */
export async function exportRun(run: RecordedRun, source: ContentAddressedStore, { known }: { known?: ContentAddressedStore } = {}): Promise<RunBundle> {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const taken = new Map<string, RunBundle['nodes'][number]>()
  const fetch = async (hash: string) => {
    const mine = known === undefined ? null : await known.get(hash, 'any')
    const node = mine ?? await source.get(hash, 'any')
    if (node === null) return false
    await cas.put(node.bytes, node.links, 'public')
    if (mine === null) taken.set(hash, { hash, links: [...node.links], base64: toBase64(node.bytes) })
    return true
  }
  let outputRoot: string
  try { ({ outputRoot } = await rerun(run.record, cas, { fetch })) } catch (error) {
    if (error instanceof MissingHere) throw new RunRecordError('RUN_RECORD_CONTENT_MISSING', error.what)
    throw error
  }
  if (outputRoot !== run.outputRoot) throw new RunRecordError('RUN_RECORD_DIFFERS', outputRoot)
  // The descriptor names the image and the packages in its text, not by links
  const { image, packages, program } = await readWasiProcV3Descriptor(cas, run.record.fn, 'any')
  await completeFiles([run.record.fn, program, ...image === undefined ? [] : [image], ...Object.values(packages ?? {})].map(parseCasRef), cas, fetch)
  return {
    format: RUN_BUNDLE_FORMAT, runId: runIdOf(run.record), record: run.record, outputRoot,
    nodes: [...taken.values()].sort((a, b) => (a.hash < b.hash ? -1 : 1)),
  }
}

/**
 * Add the rest of each package file the run touched. A process that has a program compiled already
 * looks only for the file's root, so without this a bundle would lack what every other process needs.
 */
async function completeFiles(roots: readonly string[], cas: ContentAddressedStore, fetch: (hash: string) => Promise<boolean>): Promise<void> {
  const seen = new Set<string>(), queue = roots.map(hash => ({ hash, whole: false }))
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    const { hash, whole } = next
    if (seen.has(hash)) continue
    let node = await cas.get(hash, 'any')
    if (node === null && whole) {
      if (!await fetch(hash)) throw new RunRecordError('RUN_RECORD_CONTENT_MISSING', hash)
      node = await cas.get(hash, 'any')
    }
    if (node === null) continue
    seen.add(hash)
    const file = node.links.length > 0 && new TextDecoder('latin1').decode(node.bytes.subarray(0, 64)).includes('chronolog-blob/v1')
    for (const link of node.links) queue.push({ hash: link, whole: file })
  }
}

/** `value` as a bundle, or a `RunRecordError`. Its content is checked when it is stored. */
export function readRunBundle(value: unknown): RunBundle {
  const bad = (why: string) => new RunRecordError('RUN_BUNDLE_INVALID', why)
  if (!isRecord(value) || value.format !== RUN_BUNDLE_FORMAT) throw bad('format')
  const record = readRunRecord(value.record)
  if (value.runId !== runIdOf(record)) throw bad('runId')
  if (typeof value.outputRoot !== 'string' || !REF.test(value.outputRoot)) throw bad('outputRoot')
  if (!Array.isArray(value.nodes) || !(value.nodes as unknown[]).every(n => isRecord(n) && typeof n.hash === 'string' && HASH.test(n.hash) &&
      typeof n.base64 === 'string' && Array.isArray(n.links) && n.links.every(l => typeof l === 'string' && HASH.test(l)))) throw bad('nodes')
  return value as unknown as RunBundle
}

/** A store with a bundle's content, checked, over what `known` holds (it is only read). */
export async function storeOfBundle(bundle: RunBundle, known?: ContentAddressedStore): Promise<ContentAddressedStore> {
  const cas = known?.createOverlay({ readThrough: true }) ?? new ContentAddressedStore({ store: new MemoryBytesStore() })
  await putBundleContent(bundle, cas)
  return cas
}

/** Puts a bundle's content in `cas`; refuses content that isn't what it is named. */
export async function putBundleContent(bundle: RunBundle, cas: Pick<ContentAddressedStore, 'put'>): Promise<void> {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(24, bundle.nodes.length) }, async () => {
    while (next < bundle.nodes.length) {
      const { hash, links, base64 } = bundle.nodes[next++]!
      if (await cas.put(fromBase64(base64), [...links], 'public') !== hash) throw new RunRecordError('RUN_BUNDLE_INVALID', `node ${hash}`)
    }
  }))
}

/** Compares what `find` says came of a bundle's record with what the bundle claims. */
export async function verdictOn(bundle: RunBundle, find: () => Promise<{ output: JsonValue, outputRoot: string }>): Promise<RunCheck> {
  const about = { runId: bundle.runId, claimed: bundle.outputRoot }
  try {
    const { output, outputRoot } = await find()
    return { verdict: outputRoot === bundle.outputRoot ? 'confirmed' : 'refuted', ...about, outputRoot, output }
  } catch (error) {
    const missing = error instanceof MissingHere ? error.what : missingHash(error)
    if (missing !== null) return { verdict: 'incomplete', ...about, missing }
    throw error
  }
}

/**
 * Run a bundle again and say whether what it claims came out. It needs no log and trusts nobody.
 * `known` holds what the bundle left out (the OS image). It says that this record comes to this
 * output: whether the record is the run one means (its program, its drive) is the caller's to compare.
 */
export async function checkRun(value: unknown, { known, maxFuel }: { known?: ContentAddressedStore, maxFuel?: number } = {}): Promise<RunCheck> {
  const bundle = readRunBundle(value), cas = await storeOfBundle(bundle, known)
  return verdictOn(bundle, () => rerun(bundle.record, cas, maxFuel === undefined ? {} : { maxFuel }))
}

/** An outcome as a contract reads it, 36 bytes: the exit code (big-endian; all ones where the run was refused) and the hash of the whole output. */
export function resultOfRun({ output, outputRoot }: { output: JsonValue, outputRoot: string }): Uint8Array {
  const exitCode = isRecord(output) && Number.isSafeInteger(output.exitCode) ? output.exitCode as number : 0xffffffff
  const result = new Uint8Array(36)
  new DataView(result.buffer).setUint32(0, exitCode)
  result.set((parseCasRef(outputRoot).match(/../gu) ?? []).map(byte => parseInt(byte, 16)), 4)
  return result
}

/**
 * What a ledger's checker asks to agree to a result (`evaluate` of chronolog-ledger's `checkProcessResult`):
 * runs the record with this id again and answers what came out, whatever its bundle claims. Null where `find`
 * has no bundle or content is missing: this checker can't say then, and signs nothing.
 */
export function evaluateRuns(find: (runId: string) => Promise<unknown>, options: { known?: ContentAddressedStore, maxFuel?: number } = {}) {
  return async (run: Uint8Array): Promise<Uint8Array | null> => {
    const runId = Array.from(run, byte => byte.toString(16).padStart(2, '0')).join('')
    const value = await find(runId)
    if (value === null || value === undefined) return null
    const bundle = readRunBundle(value)
    if (bundle.runId !== runId) throw new RunRecordError('RUN_BUNDLE_INVALID', `of another run, ${bundle.runId}`)
    const check = await checkRun(bundle, options)
    return check.verdict === 'incomplete' ? null : resultOfRun(check)
  }
}

function toBase64(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
}

function fromBase64(base64: string): Uint8Array {
  try { return base64ToBytes(base64) } catch { throw new RunRecordError('RUN_BUNDLE_INVALID', 'base64') }
}

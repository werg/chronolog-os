// SPDX-License-Identifier: MIT
//! Receipts of what the run of a standing task asked of the outside (docs/MODEL_RECEIPTS.md): which request, when, and what came. Whoever has them can make the
//! same run again without asking anybody. **That they are true is the word of whoever ran it.** No key is ever in one.

import type { RunNode, RunOutput } from '@chronolog/derivations/runs'
import { MAX_SLOT_RECEIPTS } from '@chronolog/derivations/standing'
import { casRef, ContentAddressedStore, MemoryBytesStore, parseCasRef, putBlobDag, readBlobDag, type JsonValue } from '@chronolog/peer-session/kernel'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { canonicalJson } from './internal/util.ts'
import type { OutsideError } from './outside.ts'
import { putBundleContent, RunRecordError, type RunBundle } from './run-record.ts'
import type { HeaderList } from './vault.ts'

export const OUTSIDE_RECEIPT_FORMAT = 'chronolog-outside-receipt/v1'
const LIST_FORMAT = 'chronolog-outside-receipts/v1'

/** What came of a request, or why nothing did. */
export type Answered = { readonly status: number, readonly headers: HeaderList, readonly body: Uint8Array } | { readonly error: OutsideError, readonly detail: string }

export interface OutsideReceipt {
  readonly format: typeof OUTSIDE_RECEIPT_FORMAT
  /** Under which name the task allows it. Null: under none, so it wasn't sent. */
  readonly name: string | null
  readonly method: string
  readonly url: string
  /** The digest of the whole request as the program made it (Chronolog's docs/PROC_HTTP.md): so without the key that was sent with it. */
  readonly request: string
  /** When the answer was whole, by the clock of whoever asked. */
  readonly atMs: number
  /** `body` is the reference of its bytes, null where there are none. */
  readonly response: { readonly status: number, readonly headers: HeaderList, readonly bytes: number, readonly body: string | null } | { readonly error: OutsideError, readonly detail: string }
}
/** A receipt with the bytes that it names. */
export interface Asked { readonly receipt: OutsideReceipt, readonly body: Uint8Array | null }

const utf8 = (text: string) => new TextEncoder().encode(text)
const memory = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
/** The reference of bytes as content. */
export const refOf = async (bytes: Uint8Array): Promise<string> => casRef((await putBlobDag(memory(), bytes, 'public')).hash)

export async function receiptOf(request: Pick<OutsideReceipt, 'name' | 'method' | 'url' | 'request'>, atMs: number, answer: Answered): Promise<Asked> {
  const { name, method, url, request: digest } = request, about = { format: OUTSIDE_RECEIPT_FORMAT, name, method, url, request: digest, atMs } as const
  if ('error' in answer) return { receipt: { ...about, response: { error: answer.error, detail: answer.detail } }, body: null }
  const { status, headers, body } = answer, empty = body.length === 0
  return { receipt: { ...about, response: { status, headers, bytes: body.length, body: empty ? null : await refOf(body) } }, body: empty ? null : body }
}

/** The answer as the inputs of a one-shot run have it. */
export function answerOf({ request, method, url, response }: OutsideReceipt): JsonValue {
  const parts: JsonValue[] = 'error' in response ? [{ error: response.error, detail: response.detail }]
    : [{ head: { status: response.status, headers: response.headers, url } }, ...(response.body === null ? [] : [{ data: { bodyRef: response.body }, size: response.bytes }]), { end: true }]
  return { digest: request, method, url, parts }
}

/** Stores receipts with their bytes, and gives their references in the same order. */
export const putReceipts = async (cas: Pick<ContentAddressedStore, 'put'>, asked: readonly Asked[]): Promise<readonly string[]> => await Promise.all(asked.map(async ({ receipt, body }) => {
  if (body !== null) await putBlobDag(cas, body, 'public')
  return casRef(await cas.put(utf8(canonicalJson(receipt)), [], 'public'))
}))

type Output = Pick<RunOutput, 'output' | 'nodes'>
/** An output with the receipts of its run among its nodes, so that they are sealed with it. */
export async function withReceipts({ output, nodes }: Output, asked: readonly Asked[]): Promise<Output> {
  if (asked.length === 0) return { output, nodes }
  const all = new Map(nodes.map(node => [node.hash, node])), own = memory()
  const put: ContentAddressedStore['put'] = async (bytes, links = [], partition = 'public') => {
    const hash = await own.put(bytes, links, partition)
    all.set(hash, { hash, links: [...links], base64: bytesToBase64(bytes) })
    return hash
  }
  const receipts = await putReceipts({ put }, asked)
  await put(utf8(canonicalJson({ format: LIST_FORMAT, receipts })), [], 'public')
  return { output, nodes: [...all.values()] }
}

/** The receipts of a run in their order. `refs` are what its slot names. */
export interface AskedList { readonly refs: readonly string[], readonly asked: readonly Asked[] }
export const NOTHING_ASKED: AskedList = { refs: [], asked: [] }
const REF = /^cas:sha256-[0-9a-f]{64}$/u
/** In base64, longer than any list. */
const MAX_LIST_BASE64 = 2 * 80 * MAX_SLOT_RECEIPTS

/** The lists of receipts among the nodes of an output. A program can write something that looks like one: which one is meant the leaf says. */
export async function receiptsIn(nodes: readonly RunNode[]): Promise<readonly AskedList[]> {
  const begins = `{"format":"${LIST_FORMAT}",`, lists = nodes.flatMap(({ base64 }) => {
    if (base64.length > MAX_LIST_BASE64) return []
    const text = new TextDecoder().decode(base64ToBytes(base64))
    return text.startsWith(begins) ? [text] : []
  })
  if (lists.length === 0) return []
  const cas = memory()
  try { await putBundleContent({ nodes } as unknown as RunBundle, cas) } catch (error) {
    if (error instanceof RunRecordError) return []
    throw error
  }
  const read = await Promise.all(lists.map(text => listIn(text, cas)))
  return read.filter(list => list !== null)
}
async function listIn(text: string, cas: ContentAddressedStore): Promise<AskedList | null> {
  const refs = (parsed(text) as { readonly receipts?: unknown } | null)?.receipts
  if (!Array.isArray(refs) || refs.length > MAX_SLOT_RECEIPTS || !refs.every((ref): ref is string => typeof ref === 'string' && REF.test(ref))) return null
  const asked: Asked[] = []
  for (const ref of refs) {
    const node = await cas.get(parseCasRef(ref), 'public'), receipt = node === null ? null : readReceipt(parsed(new TextDecoder().decode(node.bytes)))
    if (receipt === null) return null
    const named = 'error' in receipt.response ? null : receipt.response.body
    const body = named === null ? null : await readBlobDag(cas, parseCasRef(named), 'public').catch(() => null)
    if (named !== null && body === null) return null
    asked.push({ receipt, body })
  }
  return { refs, asked }
}
function parsed(text: string): unknown {
  try { return JSON.parse(text) } catch { return null }
}
/** `value` as a receipt, or null. Somebody else wrote it. */
function readReceipt(value: unknown): OutsideReceipt | null {
  const { format, name, method, url, request, atMs, response } = (value ?? {}) as Readonly<Record<string, unknown>>
  if (format !== OUTSIDE_RECEIPT_FORMAT || (name !== null && typeof name !== 'string') || ![method, url, request].every(text => typeof text === 'string') || !Number.isSafeInteger(atMs) || Math.abs(atMs as number) > 8.64e15) return null
  if (response === null || typeof response !== 'object') return null
  const { status, headers, bytes, body, error, detail } = response as Readonly<Record<string, unknown>>
  const failed = typeof error === 'string' && typeof detail === 'string'
  const came = Number.isSafeInteger(status) && Array.isArray(headers) && Number.isSafeInteger(bytes) && (body === null || typeof body === 'string' && REF.test(body))
  return failed || came ? value as OutsideReceipt : null
}

/** What a model's service says of itself in its answer: an answer in JSON with a `model`, as those of Anthropic, OpenAI and Ollama are. It is the service's word and no more. */
export interface ModelSaid { readonly model: string, readonly tokensIn: number | null, readonly tokensOut: number | null }
export function modelSaid(body: Uint8Array | null): ModelSaid | null {
  const said = body === null ? null : parsed(new TextDecoder().decode(body)) as Readonly<Record<string, unknown>> | null
  if (said === null || typeof said !== 'object' || typeof said.model !== 'string') return null
  const usage = (said.usage ?? {}) as Readonly<Record<string, unknown>>, count = (...values: unknown[]) => values.find(value => typeof value === 'number') ?? null
  return { model: said.model, tokensIn: count(usage.input_tokens, usage.prompt_tokens, said.prompt_eval_count), tokensOut: count(usage.output_tokens, usage.completion_tokens, said.eval_count) }
}

/** A receipt for a person. */
export function shownReceipt({ receipt: { name, method, url, atMs, response }, body }: Asked) {
  const says = modelSaid(body), about = { name, asked: `${method} ${url}`, at: new Date(atMs).toISOString() }
  return 'error' in response ? { ...about, error: response.error, detail: response.detail } : { ...about, status: response.status, bytes: response.bytes, ...(says === null ? {} : { says }) }
}

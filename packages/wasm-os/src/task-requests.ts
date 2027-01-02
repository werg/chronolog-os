// SPDX-License-Identifier: MIT
//! What a standing task may ask of the outside, and the asking (docs/MODEL_RECEIPTS.md). Two people have to have named a request before it is sent: the task's owner
//! its address, and whoever runs the task its site, for that owner. What either hasn't named is not sent, and nothing else is done in its place.
//!
//! The owner's part stands in the work of the task, so it is sealed with it. In the log are only the names. Keys are the other one's: they stay on that device,
//! are put into a request as it leaves, and are taken out of what comes back.

import { MAX_SLOT_RECEIPTS, MAX_TASK_FETCHES, type StandingTask } from '@chronolog/derivations/standing'
import type { RunWork } from '@chronolog/derivations/runs'
import type { JsonValue } from '@chronolog/peer-session/kernel'
import { HTTP_METHODS, type HttpMethod } from './http-policy.ts'
import { concatBytes } from './internal/util.ts'
import type { Answered } from './outside-receipt.ts'
import { readRunRecord } from './run-record.ts'
import { concealing, type HeaderList } from './vault.ts'

// --- What the owner names ------------------------------------------------------------------------------

export interface TaskRequest {
  readonly method: HttpMethod
  /** One address. Or all that begin like it, if it ends with `*`. */
  readonly url: string
  /** How often one run may ask it. */
  readonly most: number
  /** It is sent with the key that whoever runs the task keeps for this site. */
  readonly key: boolean
}
/** By the names that stand in the log. */
export type TaskRequests = Readonly<Record<string, TaskRequest>>

export class TaskRequestError extends Error {
  constructor(why: string) { super(why); this.name = 'TaskRequestError' }
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/u
/** An address that may be asked, or null. In the clear only what doesn't leave the device, such as a model that runs on it. */
function addressOf(text: unknown): URL | null {
  if (typeof text !== 'string' || text.length > 4096 || /[\s\\#\u0000-\u001f]/u.test(text)) return null
  let url: URL
  try { url = new URL(text) } catch { return null }
  const here = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  return url.username || url.password || !(url.protocol === 'https:' || url.protocol === 'http:' && here) ? null : url
}

/** `value` as requests, each address in its one spelling. Throws `TaskRequestError`. */
export function readTaskRequests(value: unknown): TaskRequests {
  const entries = value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value as Readonly<Record<string, unknown>>) : []
  if (entries.length === 0 || entries.length > MAX_TASK_FETCHES) throw new TaskRequestError(`a task can name up to ${MAX_TASK_FETCHES} requests`)
  const read = entries.map(([name, item]) => {
    const { method, url, most, key } = (item ?? {}) as Readonly<Record<string, unknown>>, address = addressOf(url)
    if (!NAME.test(name)) throw new TaskRequestError('the name of a request has up to 32 small letters, digits, dots and dashes')
    if (!HTTP_METHODS.includes(method as string)) throw new TaskRequestError(`${name}: the method is one of ${HTTP_METHODS.join(', ')}`)
    if (address === null) throw new TaskRequestError(`${name}: the address has to begin with https:// and have no user, space or # in it. http:// is only for the device that runs the task`)
    if (!Number.isSafeInteger(most) || (most as number) < 1) throw new TaskRequestError(`${name}: say how often a run may ask it, once at least`)
    if (typeof key !== 'boolean') throw new TaskRequestError(`${name}: say whether a key goes with it`)
    return [name, { method: method as HttpMethod, url: address.href, most: most as number, key }] as const
  })
  if (read.reduce((sum, [, { most }]) => sum + most, 0) > MAX_SLOT_RECEIPTS) throw new TaskRequestError(`a run can ask ${MAX_SLOT_RECEIPTS} times in all`)
  return Object.fromEntries(read)
}

/** The names as a task's record has them. */
export const namesOf = (requests: TaskRequests): readonly string[] => Object.keys(requests).sort()

/** The work with what it may ask in its record, which the task commits to. */
export const withRequests = (work: RunWork, requests: TaskRequests): RunWork =>
  ({ ...work, record: { ...work.record, inputs: { ...work.record.inputs as { readonly [name: string]: JsonValue }, outside: requests as unknown as JsonValue } } })

/** What the work of a task may ask, or null where that isn't what the log was told. */
export function requestsOf({ record }: RunWork, { fetch }: Pick<StandingTask, 'fetch'>): TaskRequests | null {
  try {
    const requests = readTaskRequests((readRunRecord(record).inputs as { readonly outside?: unknown }).outside)
    return namesOf(requests).join() === [...fetch].sort().join() ? requests : null
  } catch (error) {
    if (error instanceof TaskRequestError) return null
    throw error
  }
}

/** Under which name a program may ask this, and where that goes. Null: under none. */
export function namedRequest(requests: TaskRequests, method: string, url: string): { readonly name: string, readonly request: TaskRequest, readonly address: URL } | null {
  const address = addressOf(url)
  if (address === null) return null
  for (const name of namesOf(requests)) {
    const request = requests[name]!
    if (request.method === method && (request.url.endsWith('*') ? address.href.startsWith(request.url.slice(0, -1)) : address.href === request.url)) return { name, request, address }
  }
  return null
}

// --- What whoever runs it allows -------------------------------------------------------------------------

export interface OutsideSite {
  /** Whose tasks may ask there: accounts of the log, or key ids. */
  readonly for: readonly string[]
  /** How often in a day (UTC), for all of them together. */
  readonly perDay: number
  /** Goes with the requests whose task asks for it, such as `{ header: 'authorization', value: 'Bearer …' }`. What it costs is paid by whoever it belongs to. */
  readonly key?: { readonly header: string, readonly value: string }
}
export interface TaskOutside {
  /** By origin, such as `https://api.example.org`. No other site is asked anything. */
  readonly sites: Readonly<Record<string, OutsideSite>>
  /** How this device reaches them, if not by itself. */
  readonly fetchFn?: typeof fetch
}

/** What is secret in the value of a header. Shorter than this it would be found in answers where it isn't meant. */
const secretIn = (value: string): string => value.split(' ').at(-1)!
const LEAST_SECRET = 12

/** Throws where sites are named in a way that can't be meant. Never says a key. */
export function checkOutside({ sites }: TaskOutside): void {
  for (const [origin, site] of Object.entries(sites)) {
    const bad = (why: string) => new TypeError(`TASK_SITE_INVALID: ${origin}: ${why}`)
    if (addressOf(origin)?.origin !== origin) throw bad('a site is named like https://api.example.org, and by http:// only on this device')
    if (!Array.isArray(site.for) || site.for.length === 0) throw bad('say whose tasks may ask there (for)')
    if (!Number.isSafeInteger(site.perDay) || site.perDay < 1) throw bad('say how often a day it may be asked (perDay)')
    if (site.key === undefined) continue
    if (!/^[A-Za-z0-9-]+$/u.test(site.key.header) || !/^[!-~]+(?: [!-~]+)*$/u.test(site.key.value)) throw bad('the key is a header and its value, without line breaks')
    if (secretIn(site.key.value).length < LEAST_SECRET) throw bad(`a key has at least ${LEAST_SECRET} characters`)
  }
}

/** Why this device doesn't do what a task of `owner` may ask, or null. `devices` gives the key ids of a name. */
export function notAllowed(requests: TaskRequests, { sites }: TaskOutside, owner: string, devices: (name: string) => readonly string[]): string | null {
  for (const { url, key } of Object.values(requests)) {
    const { origin } = new URL(url), site = Object.hasOwn(sites, origin) ? sites[origin] : undefined
    if (site === undefined) return `it asks ${origin}, which this device isn't allowed to`
    if (!site.for.some(name => devices(name).includes(owner))) return `its owner ${owner} may not have ${origin} asked by this device`
    if (key && site.key === undefined) return `it wants a key for ${origin}, and this device has none`
  }
  return null
}

// --- Asking ------------------------------------------------------------------------------------------------

/** What the answers to one run may have together: they have to fit in its output, sealed. */
export const MAX_ANSWERS_BYTES = 4 * 1024 * 1024
const ANSWER_MS = 10 * 60_000
/** All that a program is told of an answer's head. Others say more of this device than of the answer, such as cookies. */
const HEADERS = ['content-type', 'location', 'retry-after']

export interface Sending { readonly address: URL, readonly headers: HeaderList, readonly body: Uint8Array | null, readonly request: TaskRequest, /** Bytes that the answer may have. */ readonly room: number }

/** Sends one request and gives what came. It doesn't follow where a site sends on to: that is another request. Throws on `signal` alone. */
export async function askOutside({ sites, fetchFn = globalThis.fetch }: TaskOutside, { address, headers, body, request, room }: Sending, signal: AbortSignal): Promise<Answered> {
  const key = request.key ? sites[address.origin]?.key : undefined
  const secrets = key === undefined ? [] : [{ placeholder: '[key]', value: secretIn(key.value), origins: [], label: key.header }]
  const hidden = (text: string) => secrets.reduce((rest, { value, placeholder }) => rest.replaceAll(value, placeholder), text)
  const failed = (error: 'invalid' | 'network' | 'timeout' | 'too_large', detail: string): Answered => ({ error, detail: hidden(detail).slice(0, 300) })
  const sending = new Headers()
  for (const [name, value] of headers) try { sending.append(name, value) } catch { return failed('invalid', `the header ${name} can't be sent`) }
  if (key !== undefined) sending.set(key.header, key.value)
  const late = AbortSignal.timeout(ANSWER_MS), ends = AbortSignal.any([signal, late])
  try {
    const response = await fetchFn(address.href, { method: request.method, headers: sending, body: body as Uint8Array<ArrayBuffer> | null, redirect: 'manual', credentials: 'omit', signal: ends })
    const hiding = concealing(secrets), parts: Uint8Array[] = []
    let length = 0
    const take = (bytes: Uint8Array) => { parts.push(bytes); length += bytes.length }
    if (response.body !== null) for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
      take(hiding.push(bytes))
      // Leaving the loop ends the answer
      if (length > room) return failed('too_large', `the answers to one run may have ${MAX_ANSWERS_BYTES} bytes together`)
    }
    take(hiding.end())
    return { status: response.status, headers: HEADERS.flatMap(name => { const value = response.headers.get(name); return value === null ? [] : [[name, hidden(value)] as const] }), body: concatBytes(parts) }
  } catch (error) {
    signal.throwIfAborted()
    if (late.aborted) return failed('timeout', `${address.host} took too long`)
    const { cause, message } = error as { readonly cause?: { readonly message?: unknown }, readonly message?: unknown }
    return failed('network', String(cause?.message ?? message))
  }
}

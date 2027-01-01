// SPDX-License-Identifier: MIT
// Portable: runs unchanged in a browser tab, a Worker and Node.
//
// Keys and tokens of programs stay on the person's device. What a program holds, writes to its files and so
// puts on the log, where every member of the page can read it, is a placeholder. The device puts the value in
// its place only in a request to an origin that the person let have it, and only where a credential belongs: in a
// header, or as the whole value of a token field of a JSON or form body. In any other place, as in a prompt that
// quotes a configuration file, the placeholder stays what it is.
import { base64ToBytes, bytesToBase64 } from './base64.ts'
import { concatBytes } from './internal/util.ts'

/** One value, and the origins (`https://host`) that may get it. */
export interface Secret {
  readonly placeholder: string
  readonly value: string
  readonly origins: readonly string[]
  /** What the person knows it by: a header's or field's name, and where it came from. */
  readonly label: string
}
/** Where a device keeps them: a browser in IndexedDB. */
export interface Vault {
  all: () => Promise<readonly Secret[]>
  put: (secret: Secret) => Promise<unknown>
  delete: (placeholder: string) => Promise<unknown>
}
export type HeaderList = readonly (readonly [name: string, value: string])[]
/** A placeholder that a request to `origin` names and that this origin may not have yet. */
export class SecretElsewhere extends Error {
  readonly secret: Secret
  constructor(secret: Secret) { super('HTTP_SECRET_ELSEWHERE'); this.secret = secret }
}

const encoder = new TextEncoder(), decoder = new TextDecoder()
const PLACEHOLDER = /(?:[A-Za-z0-9]{1,12}[-_]){0,4}chronolog-secret-[0-9a-f]{32}/gu
/** Beginnings that programs look for in a key before they use it. */
const PREFIX = /^(?:sk-ant-[a-z]{2,8}\d{2}-|sk-(?:proj-|or-)?|gh[a-z]_|github_pat_|glpat-|xox[a-z]-|hf_|AIza|npm_|r8_|gsk_)/u
/** Fields of a JSON or form body that hold a credential. */
const TOKEN_FIELDS = new Set(['access_token', 'refresh_token', 'id_token', 'client_secret', 'api_key', 'apikey', 'token', 'raw_key', 'device_code'])
/** Those that are made one in an answer: `token` alone is also what many an answer calls a word or a page. */
const ISSUED_FIELDS = new Set(['access_token', 'refresh_token', 'id_token', 'client_secret', 'api_key', 'raw_key'])
const KEY_HEADERS = /^(?:authorization|proxy-authorization|cookie|.*(?:api-?key|token|secret))$/iu
/** Shorter ones would be found in answers where they are not meant. */
const LEAST = 12

export function memoryVault(secrets: readonly Secret[] = []): Vault {
  const kept = new Map(secrets.map(secret => [secret.placeholder, secret]))
  return {
    async all() { return [...kept.values()] }, async put(secret) { kept.set(secret.placeholder, secret) }, async delete(placeholder) { kept.delete(placeholder) },
  }
}

/** A new placeholder for `value`. It begins as the value does where programs check that. */
export function placeholderFor(value: string): string {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
  const prefix = PREFIX.exec(value)?.[0] ?? ''
  return `${/[-_]$/u.test(prefix) ? prefix : ''}chronolog-secret-${random}`
}

/** Keep `value` for `origins`: the secret, which is the one that was there if the value was. */
export async function keepSecret(vault: Vault, value: string, origins: readonly string[], label: string): Promise<Secret> {
  const there = (await vault.all()).find(secret => secret.value === value)
  const secret = there === undefined ? { placeholder: placeholderFor(value), value, origins: [...new Set(origins)], label }
    : { ...there, origins: [...new Set([...there.origins, ...origins])] }
  if (there === undefined || secret.origins.length !== there.origins.length) await vault.put(secret)
  return secret
}

const isJson = (type: string) => /^application\/(?:[\w.-]+\+)?json\b/iu.test(type)
const isForm = (type: string) => /^application\/x-www-form-urlencoded\b/iu.test(type)
const typeOf = (headers: HeaderList) => headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? ''
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The secrets that a request names where a credential belongs, whichever origin they are for. */
export function secretsIn(secrets: readonly Secret[], headers: HeaderList, body: Uint8Array | null): Secret[] {
  const named = new Set<Secret>()
  replaceIn(headers, body, placeholder => {
    const secret = secrets.find(each => each.placeholder === placeholder)
    if (secret) named.add(secret)
    return undefined
  })
  return [...named]
}

/** The request as it goes to `origin`, with values for placeholders. Throws `SecretElsewhere` for one that the origin may not have. */
export function reveal(secrets: readonly Secret[], origin: string, headers: HeaderList, body: Uint8Array | null): { headers: HeaderList, body: Uint8Array | null } {
  return replaceIn(headers, body, placeholder => {
    const secret = secrets.find(each => each.placeholder === placeholder)
    if (secret !== undefined && !secret.origins.includes(origin)) throw new SecretElsewhere(secret)
    return secret?.value
  })
}

/** What a `Basic` credential says (`user:password`), or null where the value is none. */
function basicOf(text: string): string | null {
  const basic = /^Basic +([A-Za-z0-9+/=]+)$/iu.exec(text)?.[1]
  if (basic === undefined) return null
  try { return decoder.decode(base64ToBytes(basic)) } catch { return null }
}

function replaceIn(headers: HeaderList, body: Uint8Array | null, valueOf: (placeholder: string) => string | undefined): { headers: HeaderList, body: Uint8Array | null } {
  const inText = (text: string) => text.replace(PLACEHOLDER, found => valueOf(found) ?? found)
  const inHeader = (text: string) => {
    const plain = basicOf(text)
    if (plain === null) return inText(text)
    const shown = inText(plain)
    return shown === plain ? text : `Basic ${bytesToBase64(encoder.encode(shown))}`
  }
  return { headers: headers.map(([name, value]) => [name, inHeader(value)] as const), body: inBody(typeOf(headers), body, TOKEN_FIELDS, value => {
    const found = value.match(PLACEHOLDER)
    return found?.length === 1 && found[0] === value ? valueOf(value) : undefined
  }) }
}

/** `body` with `change` applied to the values of `fields`, where it is a JSON object or a form; the same bytes where nothing changes. */
function inBody(type: string, body: Uint8Array | null, fields: ReadonlySet<string>, change: (value: string, field: string) => string | undefined): Uint8Array | null {
  if (body === null || !body.length || body.length > 1 << 20) return body
  const text = decoder.decode(body)
  let changed = false
  const swap = (field: string, value: unknown): string | undefined => {
    if (!fields.has(field.toLowerCase()) || typeof value !== 'string') return undefined
    const other = change(value, field)
    changed ||= other !== undefined
    return other
  }
  if (isJson(type)) {
    let object: unknown
    try { object = JSON.parse(text) } catch { return body }
    if (!isObject(object)) return body
    for (const [field, value] of Object.entries(object)) object[field] = swap(field, value) ?? value
    return changed ? encoder.encode(JSON.stringify(object)) : body
  }
  if (isForm(type)) {
    const form = new URLSearchParams(text)
    const out = new URLSearchParams()
    for (const [field, value] of form) out.append(field, swap(field, value) ?? value)
    return changed ? encoder.encode(out.toString()) : body
  }
  return body
}

/** The headers of a request with a value in them that looks like a key and is no placeholder: whoever may read the page may read it. */
export function exposedIn(headers: HeaderList): { header: string, value: string }[] {
  return headers.flatMap(([header, text]) => {
    if (!KEY_HEADERS.test(header)) return []
    const value = text.replace(/^(?:Bearer|Token|Basic) +/iu, '')
    return value.length < LEAST || (basicOf(text) ?? value).search(PLACEHOLDER) >= 0 ? [] : [{ header, value }]
  })
}

/**
 * The head of an answer from `origin` as the program gets it: known values and cookies are placeholders. What is new is kept
 * for that origin.
 */
export async function concealHead(vault: Vault, origin: string, headers: HeaderList, knownSecrets?: readonly Secret[]): Promise<HeaderList> {
  const current = knownSecrets ? [...knownSecrets] : [...await vault.all()]
  const out: (readonly [string, string])[] = []
  for (const [name, value] of headers) {
    const cookie = name.toLowerCase() === 'set-cookie' ? /^([^=;]+)=([^;]*)(.*)$/su.exec(value) : null
    if (cookie?.[2] !== undefined && cookie[2].length >= LEAST) {
      const secret = await keepSecret(vault, cookie[2], [origin], `cookie ${cookie[1]!.trim()} of ${origin}`)
      const existing = current.findIndex(s => s.placeholder === secret.placeholder)
      if (existing >= 0) current[existing] = secret
      else current.push(secret)
      out.push([name, `${cookie[1]}=${secret.placeholder}${cookie[3]}`])
    } else out.push([name, replaceValues(current, value)])
  }
  return out
}

function replaceValues(secrets: readonly Secret[], text: string): string {
  let out = text
  for (const { value, placeholder } of secrets) if (value.length >= LEAST) out = out.replaceAll(value, placeholder)
  return out
}

/** Whether an answer is to be read whole before the program gets it: it may bring tokens. */
export const mayIssue = (method: string, status: number, headers: HeaderList): boolean =>
  method !== 'GET' && status < 400 && isJson(typeOf(headers))

/** The whole body of such an answer, its tokens kept for `origin` and placeholders in their place. */
export async function concealIssued(vault: Vault, origin: string, headers: HeaderList, body: Uint8Array): Promise<Uint8Array> {
  const type = typeOf(headers)
  if (!body.length || body.length > 1 << 20 || !isJson(type)) return body
  let object: unknown
  try { object = JSON.parse(decoder.decode(body)) } catch { return body }
  if (!isObject(object)) return body
  const issued = new Map<string, string>()
  for (const [field, value] of Object.entries(object)) {
    if (ISSUED_FIELDS.has(field.toLowerCase()) && typeof value === 'string' && value.length >= LEAST) issued.set(value, field)
  }
  if (issued.size === 0) return body
  const placeholders = new Map<string, string>()
  for (const [value, field] of issued) placeholders.set(value, (await keepSecret(vault, value, [origin], `${field} of ${origin}`)).placeholder)
  for (const [field, value] of Object.entries(object)) {
    if (ISSUED_FIELDS.has(field.toLowerCase()) && typeof value === 'string') {
      const replacement = placeholders.get(value)
      if (replacement !== undefined) object[field] = replacement
    }
  }
  return encoder.encode(JSON.stringify(object))
}

/**
 * Takes the known values out of an answer as it streams. `push` gives what can go on, and keeps back an end that may be the
 * beginning of a value; `end` gives that.
 */
export function concealing(secrets: readonly Secret[]): { push: (bytes: Uint8Array) => Uint8Array, end: () => Uint8Array } {
  const values = secrets.filter(({ value }) => value.length >= LEAST).map(({ value, placeholder }) => ({ from: encoder.encode(value), to: encoder.encode(placeholder) }))
  const firsts = new Set(values.map(({ from }) => from[0]))
  let held = new Uint8Array(0)
  const matches = (bytes: Uint8Array, at: number, value: Uint8Array): number => {
    let n = 0
    while (n < value.length && at + n < bytes.length && bytes[at + n] === value[n]) n++
    return n
  }
  const pass = (bytes: Uint8Array, last: boolean): Uint8Array => {
    if (!values.length) return bytes
    const all = held.length ? concatBytes([held, bytes]) : bytes, parts: Uint8Array[] = []
    let from = 0, at = 0
    for (; at < all.length; at++) {
      if (!firsts.has(all[at])) continue
      let whole, partial = false
      for (const value of values) {
        const n = matches(all, at, value.from)
        if (n === value.from.length) { whole = value; break }
        partial ||= at + n === all.length
      }
      if (whole !== undefined) {
        parts.push(all.subarray(from, at), whole.to)
        at += whole.from.length - 1
        from = at + 1
      } else if (partial && !last) break
    }
    parts.push(all.subarray(from, at))
    held = all.slice(at)
    return parts.length === 1 ? parts[0]! : concatBytes(parts)
  }
  return { push: bytes => pass(bytes, false), end: () => pass(new Uint8Array(0), true) }
}

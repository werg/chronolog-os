// SPDX-License-Identifier: MIT
// Portable: runs unchanged in a browser tab, a Worker and Node.
//
// What programs ask of the world outside. A program opens /dev/http, writes a request and reads the answer as it
// comes (docs/PROC_HTTP.md in Chronolog); its record names what is out and for whom, and a device of theirs does it:
// it asks the person, fetches, and puts the answer on the log part by part, so that every replica runs the
// program on the same bytes. The state on the log says how many parts have come. This device keeps the parts of
// an answer until it is over and always goes on from there, so a write that the log refuses, or takes back, is
// simply followed by one with the same parts.
//
// Keys and tokens never get to the log: the program holds placeholders (vault.ts).
import { queryOptionalTopic, write } from './operation.ts'
import { principalOf } from './principal.ts'
import { bytesToBase64 } from './base64.ts'
import { canonicalJson, concatBytes, sha256Hex } from './internal/util.ts'
import { failsAlways, stepRefusals } from './step-refusals.ts'
import { concealHead, concealing, concealIssued, exposedIn, mayIssue, reveal, secretsIn } from './vault.ts'
import type { HeaderList, Vault } from './vault.ts'
import type { GatewayApp, GatewayBranch, HttpApproval, HttpJournal } from './http.ts'
import type { CasRef, OsSubmission, ProcRecord, ProcTreeState } from './shapes.ts'

/** What a process's record says of one exchange. */
export interface Exchange {
  id: number
  /** Whose process asks, where that is not the job's owner: in a shared terminal, whoever typed the line. */
  account?: string
  /** The device it is asked of, where that is not the one that started the job: the one its account last typed on. */
  device?: string
  digest: string
  method: string
  url: string
  headers: HeaderList | { ref: CasRef, size: number }
  body: { refs: readonly CasRef[], bytes: number } | null // the blobs one after the other
  n: number // parts of the answer that have come
  got: number // bytes of its body in them
  taken: number // and what the program has read of these
}
type AskingProcess = ProcRecord & { exchanges?: readonly Exchange[] }
export type OutsideError = 'denied' | 'blocked' | 'network' | 'timeout' | 'too_large' | 'offline' | 'uncertain' | 'invalid'
type Part = { head: { status: number, headers: HeaderList, url: string } } | { data: string | { bodyRef: string, content: unknown }, size: number } | { end: true } | { error: OutsideError, detail?: string }

/** A question to the person: may `program` do this? One answer is for all of `urls`, which are of one `origin`. */
export interface OutsideQuestion {
  origin: string
  method: string
  program: string
  pid: string
  url: string
  urls: string[]
  /** What the request brings along, by name. */
  headers: string[]
  /** Keys of the vault that go with it: `elsewhere`, those that this site has not had yet. */
  secrets: { label: string, elsewhere: boolean }[]
  /** Headers whose value looks like a key and lies in the page, where its members can read it. */
  exposed: string[]
}
export interface OutsideOptions {
  /** The account whose programs this device answers, or this device's id without one. */
  owner: string
  approve: (question: OutsideQuestion) => HttpApproval | Promise<HttpApproval>
  /**
   * Where this device keeps the keys and tokens of programs, which then hold placeholders (vault.ts). Without one a program holds
   * its keys itself. They are then where its files and memory are: on a shared page every member can read them.
   */
  vault?: Vault | null
  branch?: GatewayBranch | null
  procTopic?: string
  /** What was sent, so that a page that is opened again does not send it twice. Durable in a browser. */
  journal?: HttpJournal
  fetchFn?: typeof fetch
  programOf?: (proc: ProcRecord) => string
  /** Whether this device answers for a program that another device of the same account started or typed into. */
  adopts?: (proc: ProcRecord) => boolean
  /**
   * What this device answers itself, by origin (`https://tendril.internal`): no network and no question, the service asks what it has to.
   * What it throws, the program reads as `denied`.
   */
  services?: Readonly<Record<string, (request: ServiceRequest) => Promise<Response>>>
  /** Whether a request may go out in the clear. Browsers refuse it on a page that came safely. */
  allowHttp?: (url: URL) => boolean
  contentOptions?: Record<string, unknown>
  /** How long a site has for the head of its answer. */
  headTimeoutMs?: number
  onError?: (error: unknown, key: string) => void
  onDone?: (done: { pid: string, id: number, url: string, status: number | null, error: OutsideError | null, bytes: number }) => void
}

export interface ServiceRequest {
  method: string
  url: URL
  headers: HeaderList
  body: Uint8Array | null
  pid: string
  program: string
  /** The program gave up, or this device stops. */
  signal: AbortSignal
}

/** Bytes of a delivery's answers, as the process tree takes them, with room for what is around the parts. */
const DELIVERY_BYTES = 30 * 1024
/** Data up to this is in the delivery itself, and more is a blob. */
const INLINE_BYTES = 9 * 1024
const BLOB_BYTES = 16 * 1024 * 1024
/** Unread bytes that a process holds of one answer. */
const WINDOW = 1024 * 1024
/** Bytes that wait here for the next delivery before reading stops. */
const AHEAD = 8 * 1024 * 1024
/** A head waits this long for what comes with it, and later parts so long for more. */
const FIRST_MS = 20, NEXT_MS = 150, LATER_MS = 500, LATER_AFTER_MS = 10_000
/** So many bytes do not wait. Fewer do: a step costs much the same for few as for many, and while it runs on this thread nothing comes in. */
const PROMPT_BYTES = 512 * 1024
const HEAD_BYTES = 12 * 1024
const ISSUED_BYTES = 1024 * 1024
const BODY_BLOB_BYTES = 4 * 1024 * 1024
/** Blobs of a request's body that are read at a time. */
const BLOBS_AT_ONCE = 4
/** Refused deliveries before a program gets an error in place of the answer. */
const DELIVERY_ATTEMPTS = 6
const FORGET_MS = 600_000
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS'])
/** What `fetch` has undone, or this device's connection to the site alone is about. */
const HOP_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'alt-svc'])
const encoder = new TextEncoder()

class OutsideFailure extends Error {
  readonly code: OutsideError
  constructor(code: OutsideError, detail?: string) { super(detail ?? code); this.code = code }
}

const inBrowser = () => typeof globalThis.document === 'object' || typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope === 'function'
const wait = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve()
  const timer = setTimeout(done, ms)
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
  signal.addEventListener('abort', done)
})

/** One exchange on this device: its answer so far, whole. */
class Answer {
  /** Of the first part here: 0, unless another page began the answer. */
  first: number
  readonly parts: Part[] = []
  readonly controller = new AbortController()
  approval: HttpApproval = 'denied'
  sent = false
  /** Bytes that are no part yet. */
  loose: Uint8Array[] = []
  looseBytes = 0
  over = false
  startedAt = 0
  status: number | null = null
  bytes = 0
  room: (() => void) | null = null
  constructor(first: number) {
    this.first = first
    this.controller.signal.addEventListener('abort', () => { this.room?.(); this.room = null })
  }

  push(bytes: Uint8Array) { if (bytes.length) { this.loose.push(bytes); this.looseBytes += bytes.length; this.bytes += bytes.length } }

  takeLoose(most: number): Uint8Array {
    const parts: Uint8Array[] = []
    let n = 0
    while (this.loose.length && n < most) {
      const next = this.loose[0]!
      if (next.length <= most - n) { parts.push(next); n += next.length; this.loose.shift() }
      else { parts.push(next.subarray(0, most - n)); this.loose[0] = next.subarray(most - n); n = most }
    }
    this.looseBytes -= n
    if (this.looseBytes < AHEAD) { this.room?.(); this.room = null }
    if (parts.length === 1) return parts[0]!
    const out = new Uint8Array(n)
    let at = 0
    for (const part of parts) { out.set(part, at); at += part.length }
    return out
  }

  fail(code: OutsideError, detail?: string) {
    if (this.over) return
    this.over = true
    this.last = { error: code, ...(detail ? { detail: detail.slice(0, 1000) } : {}) }
  }

  finish() { if (!this.over) { this.over = true; this.last = { end: true } } }
  /** The part that comes after all bytes. */
  last: Part | null = null
}

/**
 * Do what this person's programs ask of the outside, until `stop`. What `approve` allows for an origin is the
 * caller's to remember: it is asked each time.
 */
export function createOutside(app: GatewayApp, {
  owner, approve, vault = null, branch = null, procTopic = 'procs', journal, fetchFn = (...args) => globalThis.fetch(...args),
  programOf = proc => proc.argv?.[0] ?? proc.pid, adopts = () => false, allowHttp = () => false, contentOptions = { visibility: 'public' },
  headTimeoutMs = 600_000, services = {}, onError, onDone,
}: OutsideOptions) {
  if (typeof approve !== 'function') throw new Error('HTTP_APPROVAL_REQUIRED')
  if (typeof owner !== 'string' || !owner) throw new Error('HTTP_OWNER_REQUIRED')
  const target = branch ?? app
  const me = app.publicKeyHex === undefined ? null : principalOf(app.publicKeyHex)
  const closing = new AbortController()
  const answers = new Map<string, Answer>()
  /** What the log says, as of the last look. */
  let procs = new Map<string, AskingProcess>()
  const delivering = new Map<string, Promise<void>>()
  const wake = new Map<string, () => void>()
  const refusals = stepRefusals()
  let unsubscribe: (() => void) | null = null
  let looking: Promise<void> | null = null, again = false
  const jobOf = (proc: { pid: string, incarnation: number }) => `${proc.pid}/${proc.incarnation}`
  const logId = app.logId ?? app.applicationId ?? ''
  const keyOf = (job: string, exchange: { id: number, digest: string }) => `${logId}/x/${job}/${exchange.id}/${exchange.digest}`
  const report = (error: unknown, key: string) => {
    if (closing.signal.aborted) return
    if (onError) try { onError(error, key); return } catch { /* told below */ }
    console.warn('What a program asked of the outside failed', key, error)
  }
  const isMine = (proc: AskingProcess, exchange: Exchange) => {
    const account = exchange.account || proc.owner
    const device = exchange.device || (account === proc.owner ? proc.ownerKey : '')
    const sameAccount = account === owner || (me !== null && account === me)
    if (me !== null && device === me) return sameAccount || owner === me
    return sameAccount && (!device || adopts(proc))
  }

  async function look() {
    const state = await queryOptionalTopic(target, procTopic, { query: 'list', arguments: { history: 'refs' } }) as ProcTreeState | null
    procs = new Map((Object.values(state?.procs ?? {}) as AskingProcess[])
      .map(proc => ({ ...proc, exchanges: proc.exchanges?.filter(exchange => isMine(proc, exchange)) ?? [] }))
      .filter(proc => proc.exchanges.length > 0)
      .map(proc => [jobOf(proc), proc]))
    for (const [job, { at }] of last) if (!procs.has(job) && Date.now() - at > 60_000) last.delete(job)
    const open = new Set<string>()
    for (const [job, proc] of procs) {
      for (const exchange of proc.exchanges!) {
        const key = keyOf(job, exchange)
        open.add(key)
        if (!answers.has(key)) {
          const answer = new Answer(exchange.n)
          answers.set(key, answer)
          void answerTo(key, job, proc, exchange, answer).catch(error => { report(error, key); answer.fail('network', 'this device could not do it') }).finally(() => stir(job))
        }
      }
      stir(job)
    }
    // Over: the program has it all, closed it or ended. A view that is behind may show it again, so not at once
    for (const [key, answer] of answers) if (!open.has(key)) void wait(1000, closing.signal).then(() => {
      if (closing.signal.aborted || !unsubscribe || isOpen(key)) return
      answer.controller.abort()
      if (answers.delete(key)) forgetLater(key)
    })
  }
  /** A write that the log takes back brings the exchange back: until that is past, this device knows that the request was sent. */
  const forgetLater = (key: string) => void wait(FORGET_MS, closing.signal).then(async () => {
    if (journal && !closing.signal.aborted && !isOpen(key)) await journal.delete(key)
  }).catch(error => report(error, key))
  const isOpen = (key: string) => [...procs].some(([job, proc]) => proc.exchanges?.some(exchange => keyOf(job, exchange) === key))
  const exchangeNow = (job: string, key: string) => procs.get(job)?.exchanges?.find(exchange => keyOf(job, exchange) === key)

  function lookSoon(): Promise<void> {
    if (looking) { again = true; return looking }
    looking = look().catch(error => report(error, 'look')).finally(() => {
      looking = null
      if (again && !closing.signal.aborted) { again = false; void lookSoon() }
    })
    return looking
  }

  // --- One request ---

  async function answerTo(key: string, job: string, proc: AskingProcess, exchange: Exchange, answer: Answer) {
    // Several tabs of one device: one of them does it, and when that is closed the next finds what the log says then
    const locks = globalThis.navigator?.locks
    if (locks?.request) await locks.request('chronolog-outside:' + key, { signal: answer.controller.signal }, () => perform(key, job, proc, exchange, answer)).catch(error => { if (!answer.controller.signal.aborted) throw error })
    else await perform(key, job, proc, exchange, answer)
  }

  async function perform(key: string, job: string, proc: AskingProcess, exchange: Exchange, answer: Answer) {
    const { signal } = answer.controller
    const came = exchangeNow(job, key)?.n ?? answer.first
    if (came > 0) { answer.first = came; return answer.fail('network', 'the page that fetched the answer was closed') }
    if ((await journal?.get(key)) != null) { answer.approval = 'once'; answer.sent = true; return answer.fail('uncertain', 'the page was closed after the request was sent') }
    try {
      let url
      try { url = new URL(exchange.url) } catch { throw new OutsideFailure('invalid', 'not an address') }
      if (url.username || url.password || !/^https?:$/u.test(url.protocol)) throw new OutsideFailure('invalid', 'not an address of the web')
      if (url.protocol === 'http:' && !allowHttp(url)) throw new OutsideFailure('blocked', 'only https: goes out')
      const headers = Array.isArray(exchange.headers) ? exchange.headers as HeaderList
        : JSON.parse(new TextDecoder().decode(await blob((exchange.headers as { ref: CasRef }).ref, 1024 * 1024, signal))) as HeaderList
      const body = exchange.body === null ? null : await wholeBody(exchange.body, signal)
      const service = Object.hasOwn(services, url.origin) ? services[url.origin] : undefined
      if (service) {
        answer.approval = 'origin'
        if (!SAFE.has(exchange.method)) await journal?.set(key, { phase: 'dispatching' })
        if (signal.aborted) return
        answer.sent = true
        answer.startedAt = Date.now()
        let response
        try { response = await service({ method: exchange.method, url, headers, body, pid: proc.pid, program: programOf(proc), signal }) }
        catch (error) { throw new OutsideFailure('denied', (error as Error).message) }
        return await take(answer, url, exchange.method, response, false, job)
      }
      const secrets = vault ? secretsIn(await vault.all(), headers, body) : []
      const elsewhere = secrets.filter(secret => !secret.origins.includes(url.origin))
      const program = programOf(proc)
      answer.approval = await ask({
        origin: url.origin, method: exchange.method, program, pid: proc.pid, url: url.href, urls: [url.href], headers: headers.map(([name]) => name),
        secrets: secrets.map(secret => ({ label: secret.label, elsewhere: elsewhere.includes(secret) })),
        exposed: vault ? exposedIn(headers).map(({ header }) => header) : [],
      })
      if (signal.aborted) return
      if (answer.approval !== 'once' && answer.approval !== 'origin') { answer.approval = 'denied'; throw new OutsideFailure('denied', `${url.host} was not allowed`) }
      let sent: { headers: HeaderList, body: Uint8Array | null } = { headers, body }
      if (vault) {
        // The person took their time: a key may have been removed since, or allowed for another site
        const agreed = new Set(elsewhere.map(secret => secret.placeholder)), known = [...await vault.all()]
        for (const [index, secret] of known.entries()) {
          if (!agreed.has(secret.placeholder) || secret.origins.includes(url.origin)) continue
          await vault.put(known[index] = { ...secret, origins: [...secret.origins, url.origin] })
        }
        sent = reveal(known, url.origin, headers, body)
      }
      if (!SAFE.has(exchange.method)) await journal?.set(key, { phase: 'dispatching' })
      if (signal.aborted) return
      answer.sent = true
      answer.startedAt = Date.now()
      await fetchInto(answer, url, exchange.method, sent.headers, sent.body, secrets.length > 0, job)
    } catch (error) {
      if (signal.aborted) return
      if (!(error instanceof OutsideFailure)) report(error, key)
      const code = error instanceof OutsideFailure ? error.code : 'network'
      answer.fail(code, error instanceof OutsideFailure ? error.message : 'this device could not do it')
    }
  }

  async function blob(ref: CasRef, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
    const bytes = await app.content.get(ref.slice('cas:sha256-'.length), { maxBytes, signal })
    if (!bytes) throw new OutsideFailure('network', 'the request is not on this device yet')
    return bytes
  }

  async function wholeBody({ refs, bytes }: NonNullable<Exchange['body']>, signal: AbortSignal): Promise<Uint8Array> {
    const whole = new Uint8Array(bytes)
    const next = refs.entries()
    await Promise.all(Array.from({ length: Math.min(BLOBS_AT_ONCE, refs.length) }, async () => {
      for (const [index, ref] of next) whole.set(await blob(ref, BODY_BLOB_BYTES, signal), index * BODY_BLOB_BYTES)
    }))
    return whole
  }

  /** Questions that wait, one at a time; those that ask the same of one site are one question. */
  let asked: Promise<unknown> = Promise.resolve()
  const alike = new Map<string, { question: OutsideQuestion, answer: Promise<HttpApproval> }>()
  function ask(question: OutsideQuestion): Promise<HttpApproval> {
    const plain = SAFE.has(question.method) && !question.secrets.length && !question.exposed.length
    const group = plain ? `${question.pid} ${question.origin} ${question.method}` : ''
    const waiting = plain ? alike.get(group) : undefined
    if (waiting) { waiting.question.urls.push(question.url); return waiting.answer }
    const answer = asked.then(() => { alike.delete(group); return approve(question) })
    if (plain) alike.set(group, { question, answer })
    asked = answer.catch(() => {})
    return answer
  }

  async function fetchInto(answer: Answer, url: URL, method: string, headers: HeaderList, body: Uint8Array | null, secret: boolean, job: string) {
    const { signal } = answer.controller
    const sending = new Headers()
    for (const [name, value] of headers) try { sending.append(name, value) } catch { throw new OutsideFailure('invalid', `the header ${name} cannot be sent`) }
    // Asked of pages, since a key in a page is the person's to give; here they have
    if (inBrowser() && url.hostname === 'api.anthropic.com') sending.set('anthropic-dangerous-direct-browser-access', 'true')
    const late = new AbortController()
    const timer = setTimeout(() => late.abort(), headTimeoutMs)
    const send = async (redirect: RequestRedirect) => {
      try {
        return await fetchFn(url.href, { method, headers: sending, body: body as Uint8Array<ArrayBuffer> | null, redirect, credentials: 'omit', mode: 'cors', cache: 'no-store', referrerPolicy: 'no-referrer',
          signal: AbortSignal.any([signal, late.signal]) })
      } catch (error) {
        if (signal.aborted) throw error
        if (late.signal.aborted) throw new OutsideFailure('timeout', `${url.host} did not answer`)
        if (inBrowser() && globalThis.navigator?.onLine !== false) throw new OutsideFailure('blocked', `${url.host} did not answer, or does not answer web pages`)
        throw new OutsideFailure('network', (error as { cause?: Error }).cause?.message ?? (error as Error).message)
      }
    }
    let response
    try {
      response = await send('manual')
      // A browser does not say where to. With a key the way must be known first, since headers go along
      if (response.type === 'opaqueredirect') {
        if (secret || !SAFE.has(method)) throw new OutsideFailure('blocked', `${url.host} sends on to another address, which a web page is not told`)
        response = await send('follow')
      }
    } finally { clearTimeout(timer) }
    await take(answer, url, method, response, vault !== null, job)
  }

  /** Reads `response` into the answer. `guarded`: what the site issues, and what of the vault it says, stays here. */
  async function take(answer: Answer, url: URL, method: string, response: Response, guarded: boolean, job: string) {
    const { signal } = answer.controller, keys = guarded ? vault : null
    const received: [string, string][] = []
    let room = HEAD_BYTES
    for (const [name, value] of response.headers) {
      if (HOP_HEADERS.has(name) && !(method === 'HEAD' && name === 'content-length') || (room -= name.length + value.length + 8) < 0) continue
      received.push([name, value])
    }
    const { origin } = new URL(response.url || url.href)
    answer.status = response.status
    const headSecrets = keys ? await keys.all() : []
    answer.parts.push({ head: { status: response.status, headers: keys ? await concealHead(keys, origin, received, headSecrets) : received, url: response.url || url.href } })
    if (method === 'HEAD' || !response.body) { answer.finish(); return stir(job) }
    stir(job)
    const reader = response.body.getReader()
    const issues = keys !== null && mayIssue(method, response.status, received)
    const whole: Uint8Array[] = []
    let held = 0
    const hide = keys ? concealing(received.some(([name]) => name.toLowerCase() === 'set-cookie') ? await keys.all() : headSecrets) : null
    // A service's answer knows nothing of the signal: reading it ends here
    const stop = () => { void reader.cancel().catch(() => {}) }
    signal.addEventListener('abort', stop, { once: true })
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (signal.aborted) return
        if (done) break
        if (issues && held < ISSUED_BYTES) { whole.push(value); held += value.length; if (held < ISSUED_BYTES) continue }
        for (const bytes of whole.length ? whole.splice(0) : [value]) answer.push(hide ? hide.push(bytes) : bytes)
        stir(job)
        if (answer.looseBytes >= AHEAD && !signal.aborted) await new Promise<void>(resolve => { answer.room = resolve })
        if (signal.aborted) return
      }
      if (whole.length && keys) {
        const all = concatBytes(whole)
        const given = await concealIssued(keys, origin, received, all)
        const rest = concealing(await keys.all())
        answer.push(rest.push(given))
        answer.push(rest.end())
      } else if (hide) answer.push(hide.end())
      answer.finish()
    } catch (error) {
      if (!signal.aborted) answer.fail('network', `the answer of ${url.host} broke off`)
    } finally {
      signal.removeEventListener('abort', stop)
      stop()
    }
    stir(job)
  }

  // --- Deliveries: one at a time for a process, each with what its exchanges have by then ---

  function stir(job: string) {
    wake.get(job)?.()
    if (delivering.has(job) || closing.signal.aborted) return
    delivering.set(job, deliver(job).catch(error => report(error, job)).finally(() => {
      delivering.delete(job)
      wake.delete(job)
      if (hasNews(job)) stir(job)
    }))
  }

  /** The exchanges of `job` with something that the log lacks and its process has room for. */
  const news = (job: string) => (procs.get(job)?.exchanges ?? []).flatMap(exchange => {
    const answer = answers.get(keyOf(job, exchange))
    if (!answer || exchange.n < answer.first || exchange.n > answer.first + answer.parts.length) return [] // the last: another device answers
    const whole = exchange.n === answer.first + answer.parts.length
    const next = answer.parts[exchange.n - answer.first]
    const data = whole ? answer.looseBytes > 0 : next !== undefined && 'data' in next
    if (data ? exchange.got - exchange.taken >= WINDOW : whole && !(answer.over && answer.last)) return []
    return [{ exchange, answer }]
  })
  const hasNews = (job: string) => !closing.signal.aborted && refusals.waits(job, '') === null && news(job).length > 0

  /** When the last delivery to a job was done, and how long that took with its step. */
  const last = new Map<string, { at: number, took: number }>()
  async function deliver(job: string) {
    for (;;) {
      const until = refusals.waits(job, '')
      if (until !== null) { await pause(job, Math.min(until - Date.now(), 60_000), () => false); if (!procs.has(job)) return; continue }
      const now = news(job)
      if (!now.length || closing.signal.aborted) return
      const { at, took } = last.get(job) ?? { at: 0, took: 0 }, since = Date.now() - at, oldest = Math.min(...now.map(({ answer }) => answer.startedAt || Infinity))
      // Waiting for a part of what a step takes costs little, and saves whole steps
      const pace = Date.now() - oldest > LATER_AFTER_MS ? LATER_MS : Math.min(LATER_MS, Math.max(NEXT_MS, took / 2))
      // Nothing more is to come soon, or enough is there. While others are fetched, one that is done waits for them: they share the write
      const due = () => news(job).some(({ answer }) => answer.looseBytes >= PROMPT_BYTES) || (procs.get(job)?.exchanges ?? []).every(exchange => {
        const answer = answers.get(keyOf(job, exchange))
        return !answer || answer.over || !answer.sent
      })
      await pause(job, since >= pace ? FIRST_MS : pace - since, due)
      if (closing.signal.aborted) return
      const proc = procs.get(job), arrived = await compose(job)
      if (!proc || !arrived.length) { if (!news(job).length) return; continue }
      const began = Date.now()
      await hand(job, proc, arrived)
      last.set(job, { at: Date.now(), took: Date.now() - began })
      await lookSoon()
    }
  }

  /** Waits for `ms`, or until `enough` when something happens. */
  async function pause(job: string, ms: number, enough: () => boolean) {
    const over = new AbortController()
    const stop = () => over.abort()
    if (enough()) return
    wake.set(job, () => { if (enough()) stop() })
    closing.signal.addEventListener('abort', stop)
    await wait(Math.max(0, ms), over.signal)
    closing.signal.removeEventListener('abort', stop)
    wake.delete(job)
  }

  type Arrived = { id: number, digest: string, n: number, approval?: string, via?: string, signer?: string | null, parts: Part[] }
  async function compose(job: string): Promise<Arrived[]> {
    const out: Arrived[] = []
    let room = DELIVERY_BYTES
    for (const { exchange, answer } of news(job)) {
      if (room < 1024) break
      const parts: Part[] = []
      let unread = exchange.got - exchange.taken
      for (let at = exchange.n - answer.first; ; at++) {
        if (at === answer.parts.length) {
          if (answer.looseBytes > 0) {
            const inline = Math.min(INLINE_BYTES, Math.floor((room - 512) * 3 / 4))
            if (answer.looseBytes > inline && answer.looseBytes <= INLINE_BYTES) break // it fits the next one
            const bytes = answer.takeLoose(answer.looseBytes <= inline ? inline : BLOB_BYTES)
            answer.parts.push(bytes.length <= inline ? { data: bytesToBase64(bytes), size: bytes.length } : await stored(bytes))
          } else if (answer.last) { answer.parts.push(answer.last); answer.last = null } else break
        }
        const part = answer.parts[at]!, size = encoder.encode(JSON.stringify(part)).length + 1
        if ('data' in part) { if (unread >= WINDOW) break; unread += part.size }
        if (size > room - 256) break
        room -= size
        parts.push(part)
      }
      if (!parts.length) continue
      room -= 256
      const first = parts[0]!, refused = 'error' in first && (first.error === 'denied' || first.error === 'invalid')
      out.push({ id: exchange.id, digest: exchange.digest, n: exchange.n, parts,
        ...(exchange.n > 0 ? {} : { approval: refused ? 'denied' : answer.approval === 'denied' ? 'once' : answer.approval, signer: me, ...(answer.sent && !refused ? { via: 'direct' } : {}) }) })
    }
    return out
  }

  async function stored(bytes: Uint8Array): Promise<Part> {
    const content = await app.content.put(bytes, { ...contentOptions, signal: closing.signal } as Parameters<GatewayApp['content']['put']>[1])
    const { hash, id } = content as { hash?: string, id?: string }
    return { data: { bodyRef: 'cas:sha256-' + (hash ?? id), content }, size: bytes.length }
  }

  async function hand(job: string, proc: AskingProcess, arrived: Arrived[]) {
    const attempt = refusals.count(job, '')
    const input = { command: 'deliver', arguments: { pid: proc.pid, kind: 'http', incarnation: proc.incarnation, step: true, answers: arrived } }
    const operationId = 'outside:' + (await sha256Hex(encoder.encode(canonicalJson([app.logId, attempt, input])))).slice(0, 40)
    try {
      await submit(operationId, input)
      refusals.forget(job)
      for (const { id, digest, parts } of arrived) {
        const end = parts.at(-1)!, answer = answers.get(keyOf(job, { id, digest }))
        if (answer && ('end' in end || 'error' in end)) onDone?.({ pid: proc.pid, id, url: proc.exchanges?.find(exchange => exchange.id === id)?.url ?? '', status: answer.status, error: 'error' in end ? end.error : null, bytes: answer.bytes })
      }
    } catch (error) {
      if (closing.signal.aborted) return
      const { reason = '' } = error as { reason?: string }
      // The log knows more than this device did: look again, and go on from there
      if (/^proc:(?:http_gap|http_window|terminated|already_terminated|unknown_pid)$/u.test(reason)) { await wait(50, closing.signal); return }
      if (reason === 'proc:http_owner_required') {
        report(error, job)
        refusals.forget(job)
        for (const { id, digest, n } of arrived) {
          const answer = answers.get(keyOf(job, { id, digest }))
          if (!answer) continue
          answer.controller.abort()
          answer.first = n
          answer.parts.length = 0
          answer.loose = []
          answer.looseBytes = 0
          answer.last = null
          answer.over = true
        }
        return
      }
      report(error, job)
      if (failsAlways(error) || attempt + 1 >= DELIVERY_ATTEMPTS) await giveUp(job, proc, arrived)
      else refusals.note(job, '', error)
    }
  }

  async function submit(operationId: string, input: Record<string, unknown>) {
    const submission: OsSubmission = { operationId, updates: [{ topic: procTopic, input }] } as OsSubmission
    const { accepted, outcome, reason } = await write(target, submission)
    if (!accepted) throw Object.assign(new Error('HTTP_REFUSED:' + (reason ?? outcome)), { outcome, reason: reason ?? outcome })
  }

  /** The program fails on what came, for good: it reads that the answer broke off, and is ended if it fails on that too. */
  async function giveUp(job: string, proc: AskingProcess, arrived: Arrived[]) {
    refusals.forget(job)
    const broken = arrived.every(({ parts }) => 'error' in parts[0]!)
    if (!broken) {
      for (const { id, digest, n } of arrived) {
        const answer = answers.get(keyOf(job, { id, digest }))
        if (!answer) continue
        answer.controller.abort()
        answer.parts.length = n - answer.first
        answer.loose = []
        answer.looseBytes = 0
        answer.over = false
        answer.fail('network', 'the program cannot take the answer')
      }
      return
    }
    await submit('outside-end:' + (await sha256Hex(encoder.encode(`${app.logId}/${job}/${arrived[0]!.id}`))).slice(0, 40), { command: 'signal', arguments: { pid: proc.pid, signal: 'SIGKILL' } })
      .catch(error => report(error, job))
  }

  return {
    /** Look at the log now. */
    tick: lookSoon,
    /** Wait until nothing is under way (tests and shutdown). */
    async idle() {
      for (;;) {
        await looking
        const busy = [...delivering.values()]
        if (!busy.length && [...answers.values()].every(answer => answer.over) && ![...procs.keys()].some(job => hasNews(job))) return
        await Promise.race([...busy, wait(20, closing.signal)])
      }
    },
    start() {
      if (unsubscribe) return
      unsubscribe = target.onChange(change => { if (!change?.changedTopics || change.changedTopics.includes(procTopic)) void lookSoon() })
      void lookSoon().then(async () => {
        // What another page of this device sent for programs that are gone
        for (const key of await journal?.keys() ?? []) if (key.startsWith(`${app.logId}/x/`) && !isOpen(key)) forgetLater(key)
      }).catch(error => report(error, 'journal'))
    },
    stop() {
      unsubscribe?.()
      unsubscribe = null
      closing.abort()
      for (const answer of answers.values()) answer.controller.abort()
    },
  }
}

// SPDX-License-Identifier: MIT
// Portable: runs unchanged in a browser tab, a Worker and Node.
//
// Network access for the programs of an OS, in one call. A program never reaches the network itself: the device
// that started it fetches for it, and the log keeps the answer (outside.ts, http.ts). Which sites it may use:
//
//   'ask'          the person on that device is asked, site by site (the default)
//   'any'          any site, without a question
//   ['npm', …]     these sites without a question: names of NETWORK_SITES, hosts, `*.example.com`, https: origins
//
// Who sets the OS up says it for everybody (`policy.network`: `setNetwork`, or a manifest), and whoever runs a
// program can say it for their own. A key of the device's vault goes to a site it has not been to only after a
// question, and a machine of the person's own network, or this device itself, must be named: 'any' is the internet.
//
//   const network = serveNetwork(app, { ask })     // what the programs started here ask for, until network.stop()
//   await setNetwork(app, 'any')                   // for everybody's programs of this OS
import { createEgressGateway } from './http.ts'
import type { CreateEgressGatewayOptions, GatewayApp, HttpApproval } from './http.ts'
import { HTTP_EGRESS_PRESETS } from './friendly-errors.ts'
import { listProcesses } from './jobs.ts'
import { isTree } from './processes.ts'
import { createOutside } from './outside.ts'
import type { OutsideOptions, OutsideQuestion } from './outside.ts'
import { observeOperation, submitOperation } from './operation.ts'
import { principalOf } from './principal.ts'
import { resolveTopicDomain } from './internal/util.ts'
import type { OsApp, OsPolicy } from './shapes.ts'

export type NetworkAccess = 'ask' | 'any' | readonly string[]
/** Names for the sites of common tools, as an access list takes them. */
export const NETWORK_SITES: Readonly<Record<string, readonly string[]>> = HTTP_EGRESS_PRESETS

/** What a program wants of a site. Requests of `await_http` say neither headers nor keys. */
export type NetworkQuestion = Pick<OutsideQuestion, 'origin' | 'method' | 'url' | 'urls'> & { program: string | null, pid: string | null } & Partial<Pick<OutsideQuestion, 'headers' | 'secrets' | 'exposed'>>

const HOST = /^(?:\*\.)?(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?\.)*[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/u

/** An access as an OS keeps it: every site as an origin, or `https://*.host`. Throws `NETWORK_ACCESS_INVALID` with the entry that is none. */
export function networkAccess(given: unknown): NetworkAccess {
  if (given === 'ask' || given === 'any') return given
  if (!Array.isArray(given)) throw new TypeError(`NETWORK_ACCESS_INVALID: ${JSON.stringify(given)} is not 'ask', 'any' or a list of sites`)
  const sites = given.flatMap((entry: unknown): readonly string[] => {
    const text = typeof entry === 'string' ? entry.trim().toLowerCase() : ''
    if (Object.hasOwn(NETWORK_SITES, text)) return NETWORK_SITES[text]!
    const [, scheme = 'https:', rest = ''] = /^(https?:)?(?:\/\/)?([^/]*)\/?$/u.exec(text) ?? []
    const [, host = '', port = ''] = /^(\[[0-9a-f:.]+\]|[^:]*)(:\d{1,5})?$/u.exec(rest) ?? []
    if (host.startsWith('*.') && HOST.test(host)) return [`${scheme}//${host}${port}`]
    try { if (host.startsWith('[') || HOST.test(host)) return [new URL(`${scheme}//${host}${port}`).origin] } catch { /* said below */ }
    throw new TypeError(`NETWORK_ACCESS_INVALID: ${JSON.stringify(entry)} is not a site`)
  })
  return [...new Set(sites)].sort()
}

/** Whether a host is this device or a machine of a private network, as far as its name says. */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, '')
  if (host.startsWith('[')) {
    const address = host.slice(1, -1)
    // The internet's addresses are 2000::/3. What lies in there and leads to an IPv4 address is not looked into
    return !/^[23][0-9a-f]{3}:/u.test(address)
  }
  const four = /^(\d+)\.(\d+)\.\d+\.\d+$/u.exec(host)
  if (four) {
    const a = Number(four[1]), b = Number(four[2])
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168)
  }
  return !host.includes('.') || /\.(?:localhost|local|internal|intranet|lan|home|corp|private|home\.arpa)$/u.test(host)
}

/** Whether `access` lets a program use the site `origin` without a question. */
export function allowsSite(access: NetworkAccess, origin: string): boolean {
  if (access === 'ask') return false
  let url
  try { url = new URL(origin) } catch { return false }
  if (access === 'any') return !isLocalHost(url.hostname)
  return access.some(site => {
    if (site === url.origin) return true
    const at = site.indexOf('//*.')
    return at > 0 && url.origin.startsWith(site.slice(0, at + 2)) && url.host.endsWith(site.slice(at + 3))
  })
}

/** What the OS `os/<name>` lets everybody's programs use. */
export async function networkOf(app: Pick<OsApp, 'query'>, { name = 'dev' }: { name?: string } = {}): Promise<NetworkAccess> {
  const environment = await app.query(`os/${name}`, { query: 'environment' }) as { policy?: OsPolicy } | null | undefined
  return environment?.policy?.network ?? 'ask'
}

/** Say what everybody's programs of `os/<name>` may use, for an administrator of it. The rest of its policy stays. */
export async function setNetwork(app: OsApp, access: NetworkAccess, { name = 'dev', domain, operationId = `os.network.${globalThis.crypto.randomUUID()}` }: { name?: string, domain?: string, operationId?: string } = {}): Promise<NetworkAccess> {
  const network = networkAccess(access), topic = `os/${name}`
  const { policy = {}, envRevision = 0 } = (await app.query(topic, { query: 'environment' }) as { policy?: OsPolicy, envRevision?: number } | null) ?? {}
  if (JSON.stringify(policy.network ?? 'ask') === JSON.stringify(network)) return network
  const done = await observeOperation(await submitOperation(app, { domain: resolveTopicDomain(app, topic, domain), operationId,
    updates: [{ topic, command: 'applyEnv', input: { packages: {}, expected: {}, expectedRevision: envRevision, policy: { ...policy, network } } }] }))
  if (done.outcome !== 'accepted') throw Object.assign(new Error(`NETWORK_REFUSED:${done.rejectionCode ?? 'refused'}`), { code: done.rejectionCode ?? 'refused' })
  return network
}

export interface NetworkApproverOptions {
  /** What may be used, now: it is looked up for each question. */
  access: () => NetworkAccess | Promise<NetworkAccess>
  /** The person's answer to anything else. Without it that is refused. */
  ask?: ((question: NetworkQuestion) => HttpApproval | Promise<HttpApproval>) | null
  onRefused?: ((question: NetworkQuestion) => void) | null
}
/** `approve` for `createOutside` and `createEgressGateway`. */
export function networkApprover({ access, ask = null, onRefused = null }: NetworkApproverOptions) {
  return async (question: NetworkQuestion): Promise<HttpApproval> => {
    if (!question.secrets?.some(secret => secret.elsewhere) && allowsSite(await access(), question.origin)) return 'origin'
    const answer = ask ? await ask(question) : 'denied'
    if (answer === 'denied') onRefused?.(question)
    return answer
  }
}

export type ServeNetworkOptions = Pick<NetworkApproverOptions, 'ask' | 'onRefused'> & Pick<OutsideOptions, 'vault' | 'adopts' | 'allowHttp' | 'onDone' | 'journal' | 'fetchFn' | 'programOf'> & Pick<CreateEgressGatewayOptions, 'relay'> & {
  name?: string // the `os/<name>`
  /** For the programs started here, in place of what the OS says. */
  access?: NetworkAccess
  /** The account the process trees record, where the device has one. What this device started is its own without it. */
  owner?: string
  /** The process trees to serve: all of the OS by default. */
  topics?: readonly string[]
  /** The drive whose request files (`chronolog fetch`) this device answers; null for none. */
  drive?: string | null
  submitOptions?: OutsideOptions['submitOptions']
  onError?: (error: unknown, key: string) => void
}
/** Answer what the programs started on this device ask of the network, until `stop()`. */
export function serveNetwork(app: GatewayApp, {
  name = 'dev', access, ask, onRefused, owner, topics, drive = 'vfs', relay, vault = null, adopts, allowHttp, onDone, journal, fetchFn, programOf, submitOptions = { attest: true },
  onError = (error, key) => { console.warn('Network access', key, error) },
}: ServeNetworkOptions = {}) {
  const me = owner ?? (app.publicKeyHex === undefined ? undefined : principalOf(app.publicKeyHex))
  if (me === undefined) throw new Error('NETWORK_OWNER_REQUIRED')
  const given = access === undefined ? null : networkAccess(access)
  const approve = networkApprover({ access: () => given ?? networkOf(app, { name }), ask: ask ?? null, onRefused: onRefused ?? null })
  const served = new Map<string, { stop: () => void }[]>()
  let stopped = false
  const serve = (procTopic: string, files: string | null) => {
    if (stopped || served.has(procTopic)) return
    const shared = { owner: me, approve, procTopic, submitOptions, onError, ...(journal ? { journal } : {}), ...(fetchFn ? { fetchFn } : {}), ...(programOf ? { programOf } : {}) }
    const streams = createOutside(app, { ...shared, vault, ...(adopts ? { adopts } : {}), ...(allowHttp ? { allowHttp } : {}), ...(onDone ? { onDone } : {}) })
    const whole = createEgressGateway(app, { ...shared, watchFiles: files !== null, ...(files === null ? {} : { driveTopic: files }), ...(relay ? { relay } : {}) })
    served.set(procTopic, [streams, whole])
    streams.start()
    whole.start()
  }
  let unsubscribe: (() => void) | undefined
  if (topics) for (const [at, topic] of topics.entries()) serve(topic, at === 0 ? drive : null)
  else {
    serve('procs', drive)
    const session = app.session as { topicNames?: () => Iterable<string> } | undefined
    if (session?.topicNames) {
      unsubscribe = app.onChange(change => { for (const topic of change?.changedTopics ?? []) if (isTree(topic)) serve(topic, null) }) ?? undefined
      void listProcesses(app as unknown as Parameters<typeof listProcesses>[0], { name }).then(running => { for (const { topic } of running) serve(topic, null) }).catch(error => { onError(error, 'look') })
    }
  }
  return {
    stop(): void {
      stopped = true
      unsubscribe?.()
      for (const servers of served.values()) for (const server of servers) server.stop()
      served.clear()
    },
  }
}

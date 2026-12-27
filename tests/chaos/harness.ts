//! Deterministic chaos harness for chronolog-os's replicated state (the `chronolog/vfs` CRDT that
//! Linux guests mount over 9P, and the CAS that carries VM checkpoints between peers).
//!
//! - `ChaosNet`: one fault-injecting `LogServiceApi` per peer over a shared `LogService`: seeded
//!   scheduling jitter (reorders concurrent requests), requests dropped before delivery, responses
//!   lost *after* the service applied the request (forces idempotent retries), duplicated requests
//!   and hard partitions.
//! - `ChaosPeer`: a `LogApplicationSession` whose device store can be *crashed*: the old session is
//!   fenced off (every further store or network call throws) and a new one reopens the same bytes,
//!   like a killed process restarting from disk.
//! - `vfsSnapshot` / `healAndConverge`: canonical full-tree dumps and a heal loop that syncs peers in
//!   random order until every replica reports the same tree root with nothing pending.
//!
//! Every decision comes from a seeded PRNG: a failing seed is replayable with `CHAOS_SEEDS=<seed>`.

import { LOG_SERVICE_METHODS, LogApplicationSession } from '@chronolog/peer-session'
import type { LogService, LogServiceApi } from '@chronolog/peer-session'
import type { BytesStore } from '@chronolog/records'
import { rangeBytes } from '../../packages/wasm-os/src/bytes.ts'
import { present } from '../present.ts'

export interface SeededRng {
  (): number
  int(n: number): number
  pick<T>(arr: readonly T[]): T
  chance(p: number): boolean
  shuffle<T>(arr: readonly T[]): T[]
}

export function mulberry32(seed: number): SeededRng {
  let a = seed >>> 0
  const next = (() => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }) as SeededRng
  next.int = (n: number) => Math.floor(next() * n)
  next.pick = <T>(arr: readonly T[]) => present(arr[Math.floor(next() * arr.length)], 'cannot pick from empty array')
  next.chance = (p: number) => next() < p
  next.shuffle = <T>(arr: readonly T[]) => {
    const out = arr.slice()
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1))
      const tmp = present(out[i])
      out[i] = present(out[j])
      out[j] = tmp
    }
    return out
  }
  return next
}

export class ChaosFault extends Error {
  chaos: boolean
  constructor(kind: string, method: string) {
    super(`CHAOS_${kind}:${method}`)
    this.chaos = true
  }
}

const isChaos = (err: unknown): boolean =>
  Boolean((err as { chaos?: unknown } | null | undefined)?.chaos) || /CHAOS_|CRASHED_DEVICE/.test(String((err as { message?: unknown } | null | undefined)?.message ?? err))

const yieldTurns = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve))
}

/** Methods whose effect the service keeps (a lost response must be retried idempotently). */
const MUTATING = new Set([
  'submitEntries', 'submitTogether', 'selfAdmit', 'storeLockboxes', 'publishCheckpoint', 'putCertificates',
  'putContent', 'relaySignalFrame', 'reconcileUnsequenced',
])

type ChaosLink = { name: string, partitioned: boolean, fenced: boolean, loseNextSubmitReply: boolean }

export class ChaosNet {
  service: LogService
  rng: SeededRng
  rates: { dropBefore: number, dropAfter: number, duplicate: number, maxYields: number }
  enabled: boolean
  stats: { calls: number, droppedBefore: number, droppedAfter: number, duplicated: number, partitioned: number }
  constructor(service: LogService, rng: SeededRng, { dropBefore = 0.06, dropAfter = 0.04, duplicate = 0.04, maxYields = 4 } = {}) {
    this.service = service
    this.rng = rng
    this.rates = { dropBefore, dropAfter, duplicate, maxYields }
    this.enabled = true
    this.stats = { calls: 0, droppedBefore: 0, droppedAfter: 0, duplicated: 0, partitioned: 0 }
  }

  /** A per-peer endpoint; `link.partitioned` / `link.fenced` cut it off. */
  endpoint(name: string) {
    const link: ChaosLink = { name, partitioned: false, fenced: false, loseNextSubmitReply: false }
    const api: Record<string, unknown> = { address: this.service.address }
    const svc = this.service as unknown as Record<string, unknown>
    for (const method of LOG_SERVICE_METHODS) {
      if (typeof svc[method] !== 'function') continue
      api[method] = async (...args: unknown[]) => this.#call(link, method, args)
    }
    return { api, link }
  }

  async #call(link: ChaosLink, method: string, args: unknown[]) {
    this.stats.calls++
    if (link.fenced) throw new ChaosFault('CRASHED_DEVICE', method)
    const r = this.rng
    const chaos = this.enabled
    if (chaos) await yieldTurns(r.int(this.rates.maxYields + 1))
    if (link.partitioned) {
      this.stats.partitioned++
      throw new ChaosFault('PARTITIONED', method)
    }
    if (chaos && r.chance(this.rates.dropBefore)) {
      this.stats.droppedBefore++
      throw new ChaosFault('DROP_REQUEST', method)
    }
    const svc = this.service as unknown as Record<string, (...a: unknown[]) => unknown>
    const invoke = () => present(svc[method]).apply(svc, args)
    let result = await invoke()
    // Deterministically cut a writer off after the host commits its batch.
    // Block automatic retries until the test heals or restarts that writer.
    if (link.loseNextSubmitReply && (method === 'submitEntries' || method === 'submitTogether')) {
      link.loseNextSubmitReply = false
      link.partitioned = true
      this.stats.droppedAfter++
      throw new ChaosFault('DROP_RESPONSE', method)
    }
    if (chaos && MUTATING.has(method) && r.chance(this.rates.duplicate)) {
      this.stats.duplicated++
      await yieldTurns(r.int(3))
      result = await invoke()
    }
    if (chaos && r.chance(this.rates.dropAfter)) {
      this.stats.droppedAfter++
      throw new ChaosFault('DROP_RESPONSE', method)
    }
    if (link.fenced) throw new ChaosFault('CRASHED_DEVICE', method)
    return result
  }
}

/** A device store a crash can cut off: the dead session's calls throw, the bytes survive. */
function fencedStore(base: BytesStore) {
  const fence = { dead: false }
  const proxy = new Proxy(base, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        if (fence.dead) throw new ChaosFault('CRASHED_DEVICE', `store.${String(prop)}`)
        return value.apply(target, args)
      }
    },
  })
  return { proxy, fence }
}

type ChaosOpenOptions = Parameters<typeof LogApplicationSession.open>[0]

export class ChaosPeer {
  name: string
  syncIntervalMs: number
  identity: ChaosOpenOptions['identity']
  genesis: ChaosOpenOptions['genesis']
  net: ChaosNet
  baseStore: BytesStore
  app: LogApplicationSession | null
  crashes: number
  offline: boolean
  fence: { dead: boolean } | undefined
  link: ChaosLink | undefined
  constructor({ name, identity, genesis, net, store, syncIntervalMs = 0 }: { name: string, identity: ChaosOpenOptions['identity'], genesis: ChaosOpenOptions['genesis'], net: ChaosNet, store: BytesStore, syncIntervalMs?: number }) {
    this.name = name
    this.syncIntervalMs = syncIntervalMs
    this.identity = identity
    this.genesis = genesis
    this.net = net
    this.baseStore = store
    this.app = null
    this.crashes = 0
    this.offline = false
  }

  async open() {
    const { proxy, fence } = fencedStore(this.baseStore)
    const { api, link } = this.net.endpoint(this.name)
    this.fence = fence
    this.link = link
    // Opening can itself hit injected faults: retry like a supervisor restarting a process.
    for (let attempt = 0; ; attempt++) {
      try {
        this.app = await LogApplicationSession.open({
          genesis: this.genesis,
          identity: this.identity,
          host: api as LogServiceApi,
          store: proxy,
          syncIntervalMs: this.syncIntervalMs,
        })
        break
      } catch (err) {
        if (!isChaos(err) || attempt > 20) throw err
      }
    }
    if (this.offline) this.app.setOnline(false)
    return this
  }

  /** Kill -9: fence the running session off its store and network, then reopen from the bytes. */
  async crashAndRestart() {
    present(this.fence).dead = true
    present(this.link).fenced = true
    this.crashes++
    const dead = present(this.app)
    this.app = null
    void dead.close().catch(() => {})
    await this.open()
  }

  setOffline(offline: boolean) {
    this.offline = offline
    present(this.app).setOnline(!offline)
  }

  setPartitioned(partitioned: boolean) {
    present(this.link).partitioned = partitioned
  }

  async trySync() {
    try {
      await present(this.app).sync()
      return true
    } catch (err) {
      if (!isChaos(err)) throw err
      return false
    }
  }

  async close() {
    await this.app?.close().catch(() => {})
  }
}

type ReadView = Awaited<ReturnType<LogApplicationSession['readView']>>
type VfsWalkEntry = { kind: 'dir' | 'symlink' | 'file', path: string, target?: string, mode?: number, opId?: string, size?: number }

async function query(view: ReadView, topic: string, q: string, args: Record<string, unknown> = {}) {
  return view.query(topic, { query: q, arguments: args })
}

/** Canonical dump of a peer's whole VFS: `{ treeRoot, entries: { path: { kind, mode, text|target } } }`. */
export type VfsSnapshotEntry =
  | { kind: 'dir' }
  | { kind: 'symlink', target: string }
  | { kind: 'file', mode: number, opId: string, text: string }

export async function vfsSnapshot(app: LogApplicationSession | null, topic = 'vfs') {
  const view = await present(app).readView()
  try {
    const treeRoot = (await query(view, topic, 'treeRoot') as string | null | undefined) ?? null
    const entries: Record<string, VfsSnapshotEntry> = {}
    const walk = async (dir: string) => {
      const list = (await query(view, topic, 'readdir', { path: dir }) as VfsWalkEntry[] | null | undefined) ?? []
      for (const e of list) {
        if (e.kind === 'dir') {
          entries[e.path] = { kind: 'dir' }
          await walk(e.path)
        } else if (e.kind === 'symlink') {
          entries[e.path] = { kind: 'symlink', target: e.target ?? '' }
        } else {
          const rr = await query(view, topic, 'readRange', { path: e.path, offset: 0, length: Number(e.size ?? 0) }) as Parameters<typeof rangeBytes>[0]
          entries[e.path] = {
            kind: 'file',
            mode: e.mode ?? 0,
            opId: e.opId ?? '',
            text: Buffer.from(rangeBytes(rr)).toString('utf8'),
          }
        }
      }
    }
    if (treeRoot) await walk('/')
    return { treeRoot, entries }
  } finally {
    view.release()
  }
}

/**
 * Heal every fault and sync peers in random order until all replicas agree on the tree root with
 * no pending operations for two consecutive rounds. Returns the converged snapshots.
 *
 * A device keeps its writes back while an earlier one that came too late is with its signers, who decide by the
 * clock (`LogSession.#heldBackTimes`), so rounds with writes still pending are a moment apart: `patienceMs` in all.
 */
export async function healAndConverge(peers: readonly ChaosPeer[], net: ChaosNet, rng: SeededRng, { topic = 'vfs', maxRounds = 40, patienceMs = 60_000 } = {}) {
  net.enabled = false
  for (const p of peers) {
    p.setPartitioned(false)
    if (p.offline) p.setOffline(false)
  }
  let stableRounds = 0
  let last: string | null = null
  const start = performance.now()
  for (let round = 0; round < maxRounds || performance.now() - start < patienceMs; round++) {
    for (const p of rng.shuffle(peers)) await p.trySync()
    const roots: (string | null)[] = []
    let pending = 0
    for (const p of peers) {
      const view = await present(p.app).readView()
      try {
        roots.push((await query(view, topic, 'treeRoot') as string | null | undefined) ?? null)
      } finally {
        view.release()
      }
      pending += present(p.app).status.pendingOperations ?? 0
    }
    const agreed = pending === 0 && roots.every(r => r === roots[0])
    stableRounds = agreed && roots[0] === last ? stableRounds + 1 : agreed ? 1 : 0
    last = roots[0] ?? null
    if (pending > 0) await new Promise(resolve => setTimeout(resolve, 100))
    if (stableRounds >= 2) {
      return { rounds: round + 1, snapshots: await Promise.all(peers.map(p => vfsSnapshot(p.app, topic))) }
    }
  }
  const detail = await Promise.all(
    peers.map(async p => `${p.name}: root=${(await vfsSnapshot(p.app, topic)).treeRoot} status=${JSON.stringify(p.app?.status)}`),
  )
  throw new Error(`CHAOS_NO_CONVERGENCE after ${maxRounds} rounds and ${patienceMs} ms\n  ${detail.join('\n  ')}`)
}

/** Collect unhandled rejections during a chaos run: injected faults are expected noise, others fail. */
export function trapStrayRejections() {
  const stray: unknown[] = []
  let injected = 0
  const onRejection = (err: unknown) => {
    if (isChaos(err)) injected++
    else stray.push(err)
  }
  process.on('unhandledRejection', onRejection)
  return {
    get injected() {
      return injected
    },
    stray,
    dispose() {
      process.off('unhandledRejection', onRejection)
    },
  }
}

export { isChaos }

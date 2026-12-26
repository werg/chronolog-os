//! Chaos test for the replicated `chronolog/vfs` CRDT that Linux guests mount at `/mnt` over 9P.
//!
//! Three writers act concurrently through per-peer fault-injecting links (jitter/reordering, lost
//! requests, lost responses after the service applied them, duplicated requests, partitions),
//! graceful offline periods and kill -9 crash/restarts from the device store. After healing:
//!
//! 1. Convergence: every replica has the same tree root and an identical canonical tree dump, and
//!    a late joiner replaying the log from scratch reaches the same root.
//! 2. Single-writer linearizability: each peer's private directory equals the peer's own model of
//!    every write/append/move/delete/batch it submitted (offline and pre-crash writes included).
//! 3. Conflict-fork preservation: contested `expectedOpId` writes never silently lose data: a
//!    written content can only disappear if another writer read it and knowingly replaced it, and
//!    no content appears that nobody wrote.
//! 4. Exactly-once read-modify-write: a `strict-cas` ledger never contains a token twice, contains
//!    every token whose operation was accepted and none whose operation was rejected.
//!
//! `CHAOS_SEEDS=1,2,3 CHAOS_STEPS=200 node --test tests/vfs-crdt-chaos.test.ts` for a longer soak.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createLogIdentity, LOG_SERVICE_METHODS, LogApplicationSession, type LogServiceApi } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { ChaosNet, ChaosPeer, healAndConverge, isChaos, mulberry32, trapStrayRejections, vfsSnapshot, type VfsSnapshotEntry } from './chaos/harness.ts'
import type { LogOperation, VfsEntry, VfsRange } from '../packages/wasm-os/src/shapes.ts'
import { createOsTestSession } from './helpers.ts'
import { rangeBytes } from '../packages/wasm-os/src/bytes.ts'
import { present } from './present.ts'

function chaosPlan({ CHAOS_SEEDS = '7,31', CHAOS_STEPS = '45' }) {
  const seeds = CHAOS_SEEDS.split(',').map(part => {
    const seed = Number(part)
    if (!/^\d+$/.test(part.trim()) || seed > 0xffffffff) throw new Error('CHAOS_SEEDS requires unsigned 32-bit integers')
    return seed
  })
  if (new Set(seeds).size !== seeds.length) throw new Error('CHAOS_SEEDS must be distinct')
  const steps = Number(CHAOS_STEPS)
  if (!/^\d+$/.test(CHAOS_STEPS.trim()) || !Number.isSafeInteger(steps) || steps < 1) {
    throw new Error('CHAOS_STEPS must be a positive integer')
  }
  return { seeds, steps }
}
const { seeds: SEEDS, steps: STEPS } = chaosPlan(process.env)
const SHARED_DOCS = ['/shared/notes.txt', '/shared/plan.md', '/shared/todo']
const LEDGER = '/shared/ledger.json'

const vfsUpdate = (command: string, args: Record<string, unknown>) => ({ topic: 'vfs', input: { command, arguments: args } })

async function localStat(app: LogApplicationSession, path: string) {
  const view = await app.readView()
  try {
    const st = await view.query('vfs', { query: 'stat', arguments: { path } }) as VfsEntry | null
    if (!st || st.kind !== 'file') return null
    const rr = await view.query('vfs', { query: 'readRange', arguments: { path, offset: 0, length: Number(st.size ?? 0) } }) as VfsRange
    return { opId: st.opId, text: Buffer.from(rangeBytes(rr)).toString('utf8') }
  } finally {
    view.release()
  }
}

async function runChaos(seed: number, t: test.TestContext) {
  const rng = mulberry32(seed)
  const { host, genesis, app: setupApp, identity: aliceId } = await createOsTestSession()
  const names = ['alice', 'bob', 'carol']
  const ids: Record<string, ReturnType<typeof createLogIdentity>> = { alice: aliceId }
  for (const name of names.slice(1)) {
    ids[name] = createLogIdentity()
    await setupApp.admitMember({ principalHex: ids[name].publicKeyHex, role: 'writer', accountId: name })
  }
  await setupApp.sync()
  await setupApp.close()

  const net = new ChaosNet(host, rng, process.env.CHAOS_DISABLE?.includes('net')
    ? { dropBefore: 0, dropAfter: 0, duplicate: 0 }
    : { dropBefore: 0.15, dropAfter: 0.12, duplicate: 0.15 })
  const peers: ChaosPeer[] = []
  t.after(() => Promise.all(peers.map(p => p.close())))
  for (const name of names) {
    peers.push(await new ChaosPeer({ name, identity: present(ids[name]), genesis, net, store: new MemoryBytesStore() }).open())
  }
  // Every device completes one clean first sync (learns the topic bindings) before faults start;
  // after that, restarts must recover everything from their own store.
  net.enabled = false
  for (const p of peers) assert.ok(await p.trySync(), `${p.name} bootstrap sync`)
  net.enabled = true

  const trace: string[] = []
  const models: Record<string, Map<string, string>> = Object.fromEntries(names.map(n => [n, new Map<string, string>()])) // own-dir path -> text, as each writer intends
  // Each writer's submitted own-dir operations in program order. The expected tree replays only the
  // accepted ones: a write that reached the signers after its window closed is refused as `late`.
  const history: Record<string, { op: LogOperation, apply: (model: Map<string, string>) => void }[]> = Object.fromEntries(names.map(n => [n, []]))
  const own = (p: ChaosPeer, op: LogOperation, apply: (model: Map<string, string>) => void) => { apply(present(models[p.name])); present(history[p.name]).push({ op, apply }) }
  const uncertain = new Set<string>() // own-dir paths whose last op's submit failed ambiguously
  const shared: { token: string, saw: string | null, certain: boolean, op: LogOperation | null, peer: ChaosPeer }[] = [] // { token, saw }
  const ledger: { token: string, operationId: string, op: LogOperation | null, peer: ChaosPeer, early: Record<string, unknown> | null }[] = [] // { token, op }
  const counters = { submits: 0, uncertainSubmits: 0, refusedOwn: 0, crashes: 0, offline: 0, partitions: 0 }
  let seq = 0
  let currentStep = -1
  const token = (p: ChaosPeer) => `${p.name}#${seed}.${++seq}.${rng.int(1e6).toString(36)}`

  const submit = async (p: ChaosPeer, updates: ReturnType<typeof vfsUpdate>[], label: string, operationId?: string): Promise<LogOperation | null> => {
    counters.submits++
    try {
      return await present(p.app).submit({ updates, operationId })
    } catch (err) {
      if (!isChaos(err)) throw err
      counters.uncertainSubmits++
      trace.push(`${p.name} ${label} submit failed: ${(err as Error).message}`)
      return null
    }
  }

  const ownPath = (p: ChaosPeer, i: number) => `/peers/${p.name}/f${i}.txt`
  const ownFiles = (p: ChaosPeer) => [...present(models[p.name]).keys()]

  const actions: Record<string, (p: ChaosPeer) => Promise<void>> = {
    async write(p: ChaosPeer) {
      const path = ownPath(p, rng.int(6))
      const text = token(p)
      const op = await submit(p, [vfsUpdate('writeFile', { path, text, concurrency: 'lww' })], `write ${path}`)
      if (op) own(p, op, (m: Map<string, string>) => m.set(path, text))
      else uncertain.add(path)
    },
    async append(p: ChaosPeer) {
      const files = ownFiles(p)
      if (files.length === 0) return present(actions.write)(p)
      const path = rng.pick(files) as string
      const text = `+${token(p)}`
      const op = await submit(p, [vfsUpdate('append', { path, text })], `append ${path}`)
      if (op) own(p, op, (m: Map<string, string>) => m.set(path, (m.get(path) ?? '') + text))
      else uncertain.add(path)
    },
    async remove(p: ChaosPeer) {
      const files = ownFiles(p)
      if (files.length === 0) return present(actions.write)(p)
      const path = rng.pick(files) as string
      const op = await submit(p, [vfsUpdate('delete', { path })], `delete ${path}`)
      if (op) own(p, op, (m: Map<string, string>) => m.delete(path))
      else uncertain.add(path)
    },
    async move(p: ChaosPeer) {
      const files = ownFiles(p)
      const to = `/peers/${p.name}/moved/m${++seq}.txt`
      if (files.length === 0) return present(actions.write)(p)
      const from = rng.pick(files) as string
      const op = await submit(p, [vfsUpdate('move', { from, to, overwrite: false })], `move ${from} -> ${to}`)
      if (op) {
        own(p, op, (m: Map<string, string>) => {
          const prev = m.get(from)
          if (prev === undefined) return
          m.set(to, prev)
          m.delete(from)
        })
      } else {
        uncertain.add(from).add(to)
      }
    },
    async batch(p: ChaosPeer) {
      // one transaction, several files: all or nothing
      const a = ownPath(p, rng.int(6))
      const b = `/peers/${p.name}/batch/b${rng.int(4)}.txt`
      const [ta, tb] = [token(p), token(p)]
      const op = await submit(p, [
        vfsUpdate('writeFile', { path: a, text: ta, concurrency: 'lww' }),
        vfsUpdate('writeFile', { path: b, text: tb, concurrency: 'lww' }),
      ], `batch ${a} ${b}`)
      if (op) {
        own(p, op, (m: Map<string, string>) => m.set(a, ta).set(b, tb))
      } else {
        uncertain.add(a).add(b)
      }
    },
    async contested(p: ChaosPeer) {
      const path = rng.pick(SHARED_DOCS) as string
      const seen = await localStat(present(p.app), path)
      const text = token(p)
      const op = await submit(p, [vfsUpdate('writeFile', {
        path,
        text,
        concurrency: 'conflict-fork',
        expectedOpId: seen ? seen.opId : null,
      })], `contested ${path}`)
      shared.push({ token: text, saw: seen?.text ?? null, certain: op !== null, op, peer: p })
    },
    async ledgerAppend(p: ChaosPeer) {
      const seen = await localStat(present(p.app), LEDGER)
      const list: string[] = seen ? JSON.parse(seen.text) : []
      const t = token(p)
      const operationId = 'ledger-' + seed + '-' + seq
      const op = await submit(p, [vfsUpdate('writeFile', {
        path: LEDGER,
        text: JSON.stringify([...list, t]),
        concurrency: 'strict-cas',
        expectedOpId: seen ? seen.opId : null,
      })], `ledger ${t}`, operationId)
      const rec = { token: t, operationId, op, peer: p, early: (null as Record<string, unknown> | null) }
      op?.finalized().then(
        m => { rec.early = { outcome: m.outcome, genAtResolve: p.crashes, step: currentStep, rev: m.revision?.digest } },
        e => { rec.early = { error: String(e?.message ?? e).slice(0, 60), genAtResolve: p.crashes, step: currentStep } },
      )
      ledger.push(rec)
    },
    async sync(p: ChaosPeer) {
      await p.trySync()
    },
    async toggleOffline(p: ChaosPeer) {
      p.setOffline(!p.offline)
      counters.offline++
      trace.push(`${p.name} offline=${p.offline}`)
    },
    async togglePartition(p: ChaosPeer) {
      p.setPartitioned(!present(p.link).partitioned)
      counters.partitions++
      trace.push(`${p.name} partitioned=${present(p.link).partitioned}`)
    },
    async crash(p: ChaosPeer) {
      counters.crashes++
      trace.push(`${p.name} CRASH #${p.crashes + 1}`)
      await p.crashAndRestart()
    },
  }
  const disabled = new Set((process.env.CHAOS_DISABLE ?? '').split(',').filter(Boolean))
  const weighted: [string, number][] = [
    ['write', 18], ['append', 8], ['remove', 5], ['move', 5], ['batch', 5],
    ['contested', 16], ['ledgerAppend', 10], ['sync', 22],
    ['toggleOffline', 4], ['togglePartition', 4], ['crash', 3],
  ]
  for (const entry of weighted) if (disabled.has(entry[0])) entry[1] = 0
  const total = weighted.reduce((s, [, w]) => s + w, 0)
  const chooseAction = () => {
    let x = rng.int(total)
    for (const [name, w] of weighted) {
      if ((x -= w) < 0) return name
    }
    return 'sync'
  }

  try {
    await drive()
  } catch (err) {
    Reflect.set((err as Error), 'chaosTrace', trace)
    throw err
  }

  async function drive() {
  for (let step = 0; step < STEPS; step++) {
    currentStep = step
    // 1-3 peers act concurrently; their requests interleave through the chaos links
    const actors = rng.shuffle(peers).slice(0, 1 + rng.int(peers.length)) as ChaosPeer[]
    await Promise.all(actors.map(async (p: ChaosPeer) => {
      const action = chooseAction()
      trace.push(`step ${step}: ${p.name} ${action}`)
      await present(actions[action])(p)
    }))
  }
  }

  // Once healed, every write is decided (accepted, or refused as `late` when it reached the signers
  // after its window closed). Wait for that, then compare the trees again: a refusal learnt late
  // removes a write some replica had folded provisionally.
  await healAndConverge(peers, net, rng)
  for (const p of peers) await (p.app as NonNullable<typeof p.app>).whenFinal('os', { signal: AbortSignal.timeout(60_000) })
  const { rounds, snapshots } = await healAndConverge(peers, net, rng)
  const finalOutcome = async (p: ChaosPeer, op: LogOperation | null) => {
    if (!op) return 'unknown'
    const recovered = await present(p.app).operations.get(op.id)
    return recovered ? (await recovered.finalized({ signal: AbortSignal.timeout(10_000) })).outcome : 'unknown'
  }

  // 1. Convergence (identical canonical dumps) + late-joiner replay from an empty device
  for (let i = 1; i < snapshots.length; i++) {
    assert.deepEqual(snapshots[i], snapshots[0], `seed ${seed}: ${present(peers[i]).name} diverged from ${present(peers[0]).name}`)
  }
  const final = present(snapshots[0])
  const joiner = await LogApplicationSession.open({ genesis, identity: present(ids.alice), host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  try {
    await joiner.caughtUp()
    const replay = await vfsSnapshot(joiner)
    assert.deepEqual(replay, final, `seed ${seed}: late joiner replay differs`)
  } finally {
    await joiner.close()
  }

  // 2. Single-writer linearizability of each private directory
  for (const p of peers) {
    const prefix = `/peers/${p.name}/`
    const actual = new Map(Object.entries(final.entries).flatMap(([k, e]) => k.startsWith(prefix) && e.kind === 'file' ? ([[k, e.text]] as const) : []))
    const expected = new Map()
    for (const { op, apply } of present(history[p.name])) {
      if (await finalOutcome(p, op) === 'accepted') apply(expected)
      else counters.refusedOwn++
    }
    for (const path of new Set([...actual.keys(), ...expected.keys()])) {
      if (uncertain.has(path)) continue
      assert.equal(actual.get(path), expected.get(path), `seed ${seed}: ${path} (writer ${p.name}, ${p.crashes} crashes)`)
    }
  }

  // 3. Conflict-fork preservation
  const sharedTexts = Object.entries(final.entries)
    .flatMap(([k, e]) => k.startsWith('/shared/') && k !== LEDGER && e.kind === 'file' ? [e.text] : [])
  const presentSet = new Set(sharedTexts)
  const seenBySomeone = new Set(shared.map(s => s.saw).filter(Boolean))
  const written = new Set(shared.map(s => s.token))
  for (const s of shared) {
    if (!s.certain || await finalOutcome(s.peer, s.op) !== 'accepted') continue
    assert.ok(presentSet.has(s.token) || seenBySomeone.has(s.token), `seed ${seed}: contested write ${s.token} lost without anyone having read it`)
  }
  for (const text of sharedTexts) assert.ok(written.has(text), `seed ${seed}: shared content nobody wrote: ${text}`)
  assert.equal(presentSet.size, sharedTexts.length, `seed ${seed}: duplicate shared content (double-applied write)`)

  // 4. Exactly-once strict-cas ledger
  const ledgerEntry = final.entries[LEDGER]
  const finalLedger = ledgerEntry?.kind === 'file' ? JSON.parse(ledgerEntry.text) : []
  assert.equal(new Set(finalLedger).size, finalLedger.length, `seed ${seed}: ledger token applied twice: ${finalLedger}`)
  const submittedTokens = new Set(ledger.map(l => l.token))
  for (const t of finalLedger) assert.ok(submittedTokens.has(t), `seed ${seed}: ledger token nobody submitted: ${t}`)
  const outcomes = { accepted: 0, rejected: 0, unknown: 0 }
  for (const l of ledger) {
    // A pre-crash handle cannot observe settlement on the reopened device.
    // Resolve the durable operation instead of treating its outcome as unknown.
    const recovered = await l.peer.app!.operations.get(l.operationId)
    if (l.op) assert.equal(recovered?.id, l.op.id, 'missing or changed operation ' + l.operationId)
    const outcome = recovered ? (await recovered.finalized({ signal: AbortSignal.timeout(10_000) })).outcome : 'unknown'
    if (l.early?.outcome) assert.equal(outcome, l.early.outcome, 'final outcome changed for ' + l.operationId)
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
    if (outcome === 'accepted') assert.ok(finalLedger.includes(l.token), `seed ${seed}: accepted ledger op ${l.token} missing (finalized ${JSON.stringify(l.early)})`)
    if (outcome === 'rejected') assert.ok(!finalLedger.includes(l.token), `seed ${seed}: rejected ledger op ${l.token} present`)
  }

  assert.equal(finalLedger.length, outcomes.accepted, 'ledger includes a token without an accepted operation')

  return {
    seed,
    steps: STEPS,
    healRounds: rounds,
    files: Object.values(final.entries).filter(e => e.kind === 'file').length,
    conflictCopies: Object.keys(final.entries).filter(k => k.includes('(conflict-')).length,
    ledger: { length: finalLedger.length, ...outcomes },
    ...counters,
    net: net.stats,
    trace,
  }
}

for (const seed of SEEDS) {
  test(`vfs CRDT chaos: 3 writers, lossy/duplicating/partitioned links, offline + crash/restart converge exactly (seed ${seed})`, { timeout: 15 * 60_000 }, async t => {
    const trap = trapStrayRejections()
    let report
    try {
      report = await runChaos(seed, t)
    } catch (err) {
      const { chaosTrace } = (err as { chaosTrace?: string[] })
      if (chaosTrace) console.log(`# trace (last 25):\n#   ${chaosTrace.slice(-25).join('\n#   ')}`)
      throw err
    } finally {
      trap.dispose()
    }
    const { trace, ...summary } = report
    console.log(`# chaos ${JSON.stringify(summary)}`)
    assert.deepEqual(trap.stray.map(e => e instanceof Error ? (e.stack ?? String(e)) : String(e)), [], 'unhandled non-chaos rejections')
    if (!process.env.CHAOS_DISABLE) assert.ok(summary.net.droppedBefore + summary.net.droppedAfter + summary.net.duplicated > 0, 'chaos never injected a fault')
  })
}

test('vfs strict-cas: a write settled by its own submit response is not final until earlier settled writes are pulled', { timeout: 120_000 }, async () => {
  // Regression (found by the chaos run above): bob's own settlement arrives with his submit while
  // his pull fails; alice's earlier claim on the same path is not folded yet. `finalized()` used to
  // resolve 'accepted' and later the same write became 'rejected'. A 9P strict flush relies on it.
  const { host, genesis, app: alice } = await createOsTestSession()
  const bobId = createLogIdentity()
  await alice.admitMember({ principalHex: bobId.publicKeyHex, role: 'writer', accountId: 'bob' })
  await alice.sync()
  let dropPulls = false
  const hostMethods = host as unknown as Record<string, unknown>
  const link: Record<string, unknown> = { address: host.address } // forwards the host's service API
  for (const m of LOG_SERVICE_METHODS) {
    const fn = hostMethods[m]
    if (typeof fn !== 'function') continue
    link[m] = async (...args: unknown[]) => {
      if (m === 'pullAfter' && dropPulls) throw new Error('LINK_DOWN')
      return (fn as (...a: unknown[]) => unknown).apply(host, args)
    }
  }
  const bob = await LogApplicationSession.open({ genesis, identity: bobId, host: link as unknown as LogServiceApi, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  try {
    await bob.caughtUp()
    const claim = (app: LogApplicationSession, text: string) => app.submit({ updates: [vfsUpdate('writeFile', { path: '/claim', text, concurrency: 'strict-cas', expectedOpId: null })] })
    bob.setOnline(false)
    const late = await claim(bob, 'bob')
    assert.equal((await late.materialized()).outcome, 'accepted', 'provisionally accepted: bob has not seen alice yet')
    assert.equal((await (await claim(alice, 'alice')).finalized()).outcome, 'accepted')
    dropPulls = true
    bob.setOnline(true)
    await bob.sync()
    assert.equal((await late.inspect()).finalized, false)
    const outcome = late.finalized().then(m => m.outcome) // awaited while the pull keeps failing
    assert.equal(await Promise.race([outcome, new Promise<string>(r => setTimeout(() => r('pending'), 300))]), 'pending')
    // the link heals and nobody calls sync(): the awaited outcome still lands, and is the canonical one
    dropPulls = false
    assert.equal(await outcome, 'rejected')
    assert.equal(present((await localStat(bob, '/claim'))).text, 'alice')
  } finally {
    await bob.close()
    await alice.close()
  }
})

test('vfs replay after a lost submit reply and restart applies only the winning batch once', { timeout: 60_000 }, async t => {
  const { host, genesis, app, identity: aliceId } = await createOsTestSession()
  const bobId = createLogIdentity()
  try {
    await app.admitMember({ principalHex: bobId.publicKeyHex, role: 'writer', accountId: 'bob' })
    const seed = await app.submit({ updates: [vfsUpdate('writeFile', { path: '/journal', text: 'start' })] })
    await app.sync()
    assert.equal((await seed.finalized()).outcome, 'accepted')
  } finally {
    await app.close()
  }
  const rng = mulberry32(13)
  const net = new ChaosNet(host, rng)
  net.enabled = false // Only the scripted faults below may run.
  async function writer(name: string, identity: ReturnType<typeof createLogIdentity>) {
    const peer = await new ChaosPeer({ name, identity, genesis, net, store: new MemoryBytesStore() }).open()
    assert.ok(peer.app)
    t.after(() => peer.close())
    await peer.app.sync()
    return peer
  }
  const alice = await writer('alice', aliceId)
  assert.ok(alice.app)
  const bob = await writer('bob', bobId)
  assert.ok(bob.app)
  // Alice's append is intentionally unconditional. A repeated application
  // would append twice, even if the second write replaces identical text.
  const batch = (name: string) => ({ operationId: 'batch-' + name, updates: [
    vfsUpdate('append', { path: '/journal', text: '+' + name }),
    vfsUpdate('writeFile', { path: '/claim', text: name, ...(name === 'alice'
      ? { concurrency: 'lww' } : { concurrency: 'strict-cas', expectedOpId: null }) }),
  ] })

  // Every replica folds in authored order, so the batch authored first wins wherever it
  // arrives. Alice authors first and crashes before she can learn that her append was
  // stored; Bob, partitioned and unaware of it, authors a competing batch afterwards.
  present(alice.link).loseNextSubmitReply = true
  const winning = await alice.app.submit(batch('alice'))
  await alice.trySync()
  assert.equal(net.stats.droppedAfter, 1)
  assert.equal(present(alice.link).partitioned, true)
  assert.equal((await winning.inspect()).finalized, false)

  bob.setPartitioned(true)
  const losing = await bob.app.submit(batch('bob'))
  assert.equal((await losing.materialized()).outcome, 'accepted', 'provisional: Bob has not seen Alice yet')
  await bob.trySync()
  assert.ok(net.stats.partitioned > 0)
  assert.equal((await losing.inspect()).finalized, false)

  // Bob's tentative append must roll back once he folds Alice's earlier batch.
  bob.setPartitioned(false)
  await bob.app.sync()
  const rejected = await losing.finalized({ signal: AbortSignal.timeout(10_000) })
  assert.ok(rejected.rejectionCode)
  assert.equal(rejected.outcome, 'rejected')
  assert.match(rejected.rejectionCode, /^vfs:version_conflict/)
  assert.equal(present((await localStat(bob.app, '/journal'))).text, 'start+alice')

  await alice.crashAndRestart()
  await bob.crashAndRestart()
  for (const [peer, original] of ([[alice, winning], [bob, losing]] as [typeof alice, typeof winning][])) {
    const retry = await present(peer.app).operations.retry(original.operationId)
    assert.equal(retry?.id, original.id)
    assert.equal((await present(peer.app).submit(batch(peer.name))).id, original.id)
  }
  const { snapshots } = await healAndConverge([alice, bob], net, rng)
  for (const [peer, original, outcome] of ([[alice, winning, 'accepted'], [bob, losing, 'rejected']] as [typeof alice, typeof winning, string][])) {
    const recovered = present(await present(peer.app).operations.get(original.operationId))
    assert.equal((await recovered.finalized({ signal: AbortSignal.timeout(10_000) })).outcome, outcome)
  }
  const [canonicalRaw, other] = snapshots
  const canonical = present(canonicalRaw)
  assert.deepEqual(other, canonical)
  const fileText = (entry: VfsSnapshotEntry | undefined) => entry?.kind === 'file' ? entry.text : undefined
  assert.equal(fileText(canonical.entries['/journal']), 'start+alice')
  assert.equal(fileText(canonical.entries['/claim']), 'alice')
  const fresh = await writer('fresh', createLogIdentity())
  assert.deepEqual(await vfsSnapshot(fresh.app), canonical)
})

test('chaos: concurrent multi-peer directory moves, conflict-forks, and trusting vs executing late-joiner parity', async t => {
  const rng = mulberry32(404)
  const { host, genesis, app: setupApp, identity: aliceId } = await createOsTestSession()
  const bobId = createLogIdentity()
  const carolId = createLogIdentity()
  const readerId = createLogIdentity()
  await setupApp.admitMember({ principalHex: bobId.publicKeyHex, role: 'writer', accountId: 'bob' })
  await setupApp.admitMember({ principalHex: carolId.publicKeyHex, role: 'writer', accountId: 'carol' })
  await setupApp.admitMember({ principalHex: readerId.publicKeyHex, role: 'reader', accountId: 'reader' })
  await setupApp.sync()
  await setupApp.close()

  const net = new ChaosNet(host, rng, { dropBefore: 0.12, dropAfter: 0.1, duplicate: 0.12 })
  const peers: ChaosPeer[] = []
  t.after(() => Promise.all(peers.map(p => p.close())))
  for (const [name, identity] of ([['alice', aliceId], ['bob', bobId], ['carol', carolId]] as const)) {
    const p = await new ChaosPeer({ name, identity, genesis, net, store: new MemoryBytesStore() }).open()
    peers.push(p)
  }
  net.enabled = false
  for (const p of peers) assert.ok(await p.trySync())
  net.enabled = true

  // Run concurrent bursts of writes, appends, conflict-fork edits, and partitions + restarts
  for (let i = 0; i < 24; i++) {
    const p = present(peers[i % peers.length])
    const app = present(p.app)
    const opKind = i % 4
    try {
      if (opKind === 0) {
        await app.submit({ updates: [vfsUpdate('writeFile', { path: `/burst/${p.name}-${i}.txt`, text: `v-${i}`, concurrency: 'lww' })] })
      } else if (opKind === 1) {
        await app.submit({ updates: [vfsUpdate('writeFile', { path: '/burst/contested.txt', text: `${p.name}-${i}`, concurrency: 'conflict-fork', expectedOpId: null })] })
      } else if (opKind === 2) {
        await app.submit({ updates: [vfsUpdate('append', { path: '/burst/log.txt', text: `${p.name}:${i}\n` })] })
      } else if (i % 8 === 3) {
        await p.crashAndRestart()
      } else {
        await p.trySync()
      }
    } catch (err) {
      if (!isChaos(err)) throw err
    }
  }

  const { snapshots } = await healAndConverge(peers, net, rng)
  const [canonical] = snapshots
  for (const snap of snapshots.slice(1)) assert.deepEqual(snap, canonical)

  // Compare a fresh executing late-joiner against a trusting late-joiner: both must match canonical state identically
  const execReader = await LogApplicationSession.open({
    host, genesis, identity: readerId, store: new MemoryBytesStore(),
    syncIntervalMs: 0,
  })
  const trustReader = await LogApplicationSession.open({
    host, genesis, identity: createLogIdentity(), store: new MemoryBytesStore(),
    derive: { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 } },
    syncIntervalMs: 0,
  })
  t.after(() => Promise.all([execReader.close(), trustReader.close()]))
  await execReader.sync()
  await trustReader.sync()
  assert.deepEqual(await vfsSnapshot(execReader), canonical, 'executing late-joiner matches canonical VFS state')
  assert.deepEqual(await vfsSnapshot(trustReader), canonical, 'trusting late-joiner matches canonical VFS state')
})

test('writes kept back behind one that came too late go out once its signers decided', { timeout: 120_000 }, async t => {
  // Two of bob's writes get lost on the way, and the signers close a period that ends between them. The first is too
  // late then. The second may be with somebody, for all he knows, so it and what he writes after it wait for the signers' word.
  const { host, genesis, app, identity: aliceId } = await createOsTestSession(), bobId = createLogIdentity()
  await app.admitMember({ principalHex: bobId.publicKeyHex, role: 'writer', accountId: 'bob' })
  await app.sync()
  await app.close()
  let lost = 0, losing = false
  const hostMethods = host as unknown as Record<string, unknown>
  const service: Record<string, unknown> = { address: host.address }
  for (const m of LOG_SERVICE_METHODS) {
    const fn = hostMethods[m]
    if (typeof fn !== 'function') continue
    service[m] = async (...args: unknown[]) => {
      if (losing && (m === 'submitEntries' || m === 'submitTogether')) { lost++; throw new Error('REQUEST_LOST') }
      return (fn as (...a: unknown[]) => unknown).apply(host, args)
    }
  }
  const rng = mulberry32(5), net = new ChaosNet(host, rng), bobNet = new ChaosNet(service as unknown as ConstructorParameters<typeof ChaosNet>[0], rng)
  net.enabled = bobNet.enabled = false
  const open = (name: string, identity: ReturnType<typeof createLogIdentity>, peerNet: ChaosNet) => new ChaosPeer({ name, identity, genesis, net: peerNet, store: new MemoryBytesStore() }).open()
  const alice = await open('alice', aliceId, net), bob = await open('bob', bobId, bobNet)
  t.after(() => Promise.all([alice.close(), bob.close()]))
  const write = (peer: ChaosPeer, path: string, text: string) => present(peer.app).submit({ updates: [vfsUpdate('writeFile', { path, text, concurrency: 'lww' })] })
  const moment = () => new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(await alice.trySync() && await bob.trySync())

  losing = true
  const late = await write(bob, '/doc', 'first')
  await moment()
  const between = await write(alice, '/other', 'alice')
  await moment()
  const second = await write(bob, '/doc', 'second')
  await moment()
  assert.equal((await between.finalized()).outcome, 'accepted')
  assert.ok(lost >= 2, 'both were sent, and lost')
  losing = false
  await bob.trySync()
  assert.deepEqual((await late.inspect()).pending, { reason: 'voters' })
  for (let i = 0; i < 5; i++) await write(bob, `/after${i}`, `${i}`)

  const { snapshots: [atAliceRaw, atBob] } = await healAndConverge([alice, bob], net, rng)
  const atAlice = present(atAliceRaw)
  assert.deepEqual(atBob, atAlice)
  const fileText = (path: string) => {
    const entry = atAlice.entries[path]
    assert.equal(entry?.kind, 'file')
    return entry.text
  }
  for (let i = 0; i < 5; i++) assert.equal(fileText(`/after${i}`), `${i}`)
  assert.equal(fileText('/doc'), 'second')
  for (const op of [late, second]) assert.equal((await op.finalized()).outcome, 'accepted')
})

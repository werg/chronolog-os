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
//! `CHAOS_SEEDS=1,2,3 CHAOS_STEPS=200 node --test tests/vfs-crdt-chaos.test.mjs` for a longer soak.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createLogIdentity, LOG_SERVICE_METHODS, LogApplicationSession } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { ChaosNet, ChaosPeer, healAndConverge, isChaos, mulberry32, trapStrayRejections, vfsSnapshot } from './chaos/harness.mjs'
import { createOsTestSession } from './helpers.mjs'
import { rangeBytes } from '../packages/os-runtime/src/bytes.mjs'

const SEEDS = (process.env.CHAOS_SEEDS ?? '7,31').split(',').map(Number)
const STEPS = Number(process.env.CHAOS_STEPS ?? 45)
const SHARED_DOCS = ['/shared/notes.txt', '/shared/plan.md', '/shared/todo']
const LEDGER = '/shared/ledger.json'

const vfsUpdate = (command, args) => ({ topic: 'vfs', input: { command, arguments: args } })

async function localStat(app, path) {
  const view = await app.readView()
  try {
    const st = await view.query('vfs', { query: 'stat', arguments: { path } })
    if (!st || st.kind !== 'file') return null
    const rr = await view.query('vfs', { query: 'readRange', arguments: { path, offset: 0, length: Number(st.size ?? 0) } })
    return { opId: st.opId, text: Buffer.from(rangeBytes(rr)).toString('utf8') }
  } finally {
    view.release()
  }
}

/** Await an operation's final outcome if it settles within `ms` (crashed sessions never settle). */
async function outcomeWithin(op, ms) {
  let timer
  try {
    const settled = op.finalized().then(m => m.outcome, err => (isChaos(err) ? 'unknown' : Promise.reject(err)))
    return await Promise.race([settled, new Promise(resolve => { timer = setTimeout(() => resolve('unknown'), ms) })])
  } finally {
    clearTimeout(timer)
  }
}

async function runChaos(seed) {
  const rng = mulberry32(seed)
  const { host, genesis, app: setupApp, identity: aliceId } = await createOsTestSession()
  const names = ['alice', 'bob', 'carol']
  const ids = { alice: aliceId }
  for (const name of names.slice(1)) {
    ids[name] = createLogIdentity({ accountId: name })
    await setupApp.admitMember({ principalHex: ids[name].publicKeyHex, role: 'writer', accountId: name })
  }
  await setupApp.sync()
  await setupApp.close()

  const net = new ChaosNet(host, rng, process.env.CHAOS_DISABLE?.includes('net')
    ? { dropBefore: 0, dropAfter: 0, duplicate: 0 }
    : { dropBefore: 0.15, dropAfter: 0.12, duplicate: 0.15 })
  const peers = []
  for (const name of names) {
    peers.push(await new ChaosPeer({ name, identity: ids[name], genesis, net, store: new MemoryBytesStore() }).open())
  }
  // Every device completes one clean first sync (learns the topic bindings) before faults start;
  // after that, restarts must recover everything from their own store.
  net.enabled = false
  for (const p of peers) assert.ok(await p.trySync(), `${p.name} bootstrap sync`)
  net.enabled = true

  const trace = []
  const models = Object.fromEntries(names.map(n => [n, new Map()])) // own-dir path -> text
  const uncertain = new Set() // own-dir paths whose last op's submit failed ambiguously
  const shared = [] // { token, saw }
  const ledger = [] // { token, op }
  const counters = { submits: 0, uncertainSubmits: 0, crashes: 0, offline: 0, partitions: 0 }
  let seq = 0
  let currentStep = -1
  const token = p => `${p.name}#${seed}.${++seq}.${rng.int(1e6).toString(36)}`

  const submit = async (p, updates, label) => {
    counters.submits++
    try {
      return await p.app.submit({ updates })
    } catch (err) {
      if (!isChaos(err)) throw err
      counters.uncertainSubmits++
      trace.push(`${p.name} ${label} submit failed: ${err.message}`)
      return null
    }
  }

  const ownPath = (p, i) => `/peers/${p.name}/f${i}.txt`
  const ownFiles = p => [...models[p.name].keys()]

  const actions = {
    async write(p) {
      const path = ownPath(p, rng.int(6))
      const text = token(p)
      const op = await submit(p, [vfsUpdate('writeFile', { path, text, concurrency: 'lww' })], `write ${path}`)
      if (op) models[p.name].set(path, text)
      else uncertain.add(path)
    },
    async append(p) {
      const files = ownFiles(p)
      if (files.length === 0) return actions.write(p)
      const path = rng.pick(files)
      const text = `+${token(p)}`
      const op = await submit(p, [vfsUpdate('append', { path, text })], `append ${path}`)
      if (op) models[p.name].set(path, models[p.name].get(path) + text)
      else uncertain.add(path)
    },
    async remove(p) {
      const files = ownFiles(p)
      if (files.length === 0) return actions.write(p)
      const path = rng.pick(files)
      const op = await submit(p, [vfsUpdate('delete', { path })], `delete ${path}`)
      if (op) models[p.name].delete(path)
      else uncertain.add(path)
    },
    async move(p) {
      const files = ownFiles(p)
      const to = `/peers/${p.name}/moved/m${++seq}.txt`
      if (files.length === 0) return actions.write(p)
      const from = rng.pick(files)
      const op = await submit(p, [vfsUpdate('move', { from, to, overwrite: false })], `move ${from} -> ${to}`)
      if (op) {
        models[p.name].set(to, models[p.name].get(from))
        models[p.name].delete(from)
      } else {
        uncertain.add(from).add(to)
      }
    },
    async batch(p) {
      // one transaction, several files: all or nothing
      const a = ownPath(p, rng.int(6))
      const b = `/peers/${p.name}/batch/b${rng.int(4)}.txt`
      const [ta, tb] = [token(p), token(p)]
      const op = await submit(p, [
        vfsUpdate('writeFile', { path: a, text: ta, concurrency: 'lww' }),
        vfsUpdate('writeFile', { path: b, text: tb, concurrency: 'lww' }),
      ], `batch ${a} ${b}`)
      if (op) {
        models[p.name].set(a, ta)
        models[p.name].set(b, tb)
      } else {
        uncertain.add(a).add(b)
      }
    },
    async contested(p) {
      const path = rng.pick(SHARED_DOCS)
      const seen = await localStat(p.app, path)
      const text = token(p)
      const op = await submit(p, [vfsUpdate('writeFile', {
        path,
        text,
        concurrency: 'conflict-fork',
        expectedOpId: seen ? seen.opId : null,
      })], `contested ${path}`)
      shared.push({ token: text, saw: seen?.text ?? null, certain: op !== null })
    },
    async ledgerAppend(p) {
      const seen = await localStat(p.app, LEDGER)
      const list = seen ? JSON.parse(seen.text) : []
      const t = token(p)
      const op = await submit(p, [vfsUpdate('writeFile', {
        path: LEDGER,
        text: JSON.stringify([...list, t]),
        concurrency: 'strict-cas',
        expectedOpId: seen ? seen.opId : null,
      })], `ledger ${t}`)
      const rec = { token: t, op, peer: p, gen: p.crashes, basedOn: list.length, seenOpId: seen?.opId ?? null, early: null }
      op?.finalized().then(
        m => { rec.early = { outcome: m.outcome, genAtResolve: p.crashes, step: currentStep, rev: m.revision?.digest } },
        e => { rec.early = { error: String(e?.message ?? e).slice(0, 60), genAtResolve: p.crashes, step: currentStep } },
      )
      ledger.push(rec)
    },
    async sync(p) {
      await p.trySync()
    },
    async toggleOffline(p) {
      p.setOffline(!p.offline)
      counters.offline++
      trace.push(`${p.name} offline=${p.offline}`)
    },
    async togglePartition(p) {
      p.setPartitioned(!p.link.partitioned)
      counters.partitions++
      trace.push(`${p.name} partitioned=${p.link.partitioned}`)
    },
    async crash(p) {
      counters.crashes++
      trace.push(`${p.name} CRASH #${p.crashes + 1}`)
      await p.crashAndRestart()
    },
  }
  const disabled = new Set((process.env.CHAOS_DISABLE ?? '').split(',').filter(Boolean))
  const weighted = [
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
    err.chaosTrace = trace
    throw err
  }

  async function drive() {
  for (let step = 0; step < STEPS; step++) {
    currentStep = step
    // 1-3 peers act concurrently; their requests interleave through the chaos links
    const actors = rng.shuffle(peers).slice(0, 1 + rng.int(peers.length))
    await Promise.all(actors.map(async p => {
      const action = chooseAction()
      trace.push(`step ${step}: ${p.name} ${action}`)
      await actions[action](p)
    }))
  }
  }

  const { rounds, snapshots } = await healAndConverge(peers, net, rng)

  // 1. Convergence (identical canonical dumps) + late-joiner replay from an empty device
  for (let i = 1; i < snapshots.length; i++) {
    assert.deepEqual(snapshots[i], snapshots[0], `seed ${seed}: ${peers[i].name} diverged from ${peers[0].name}`)
  }
  const final = snapshots[0]
  const joiner = await LogApplicationSession.open({ genesis, identity: ids.alice, host, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  try {
    await joiner.sync()
    const replay = await vfsSnapshot(joiner)
    assert.deepEqual(replay, final, `seed ${seed}: late joiner replay differs`)
  } finally {
    await joiner.close()
  }

  // 2. Single-writer linearizability of each private directory
  for (const p of peers) {
    const prefix = `/peers/${p.name}/`
    const actual = new Map(Object.entries(final.entries).filter(([k, e]) => k.startsWith(prefix) && e.kind === 'file').map(([k, e]) => [k, e.text]))
    const expected = models[p.name]
    for (const path of new Set([...actual.keys(), ...expected.keys()])) {
      if (uncertain.has(path)) continue
      assert.equal(actual.get(path), expected.get(path), `seed ${seed}: ${path} (writer ${p.name}, ${p.crashes} crashes)`)
    }
  }

  // 3. Conflict-fork preservation
  const sharedTexts = Object.entries(final.entries)
    .filter(([k, e]) => k.startsWith('/shared/') && k !== LEDGER && e.kind === 'file')
    .map(([, e]) => e.text)
  const present = new Set(sharedTexts)
  const seenBySomeone = new Set(shared.map(s => s.saw).filter(Boolean))
  const written = new Set(shared.map(s => s.token))
  for (const s of shared) {
    if (!s.certain) continue
    assert.ok(present.has(s.token) || seenBySomeone.has(s.token), `seed ${seed}: contested write ${s.token} lost without anyone having read it`)
  }
  for (const text of sharedTexts) assert.ok(written.has(text), `seed ${seed}: shared content nobody wrote: ${text}`)
  assert.equal(present.size, sharedTexts.length, `seed ${seed}: duplicate shared content (double-applied write)`)

  // 4. Exactly-once strict-cas ledger
  const ledgerEntry = final.entries[LEDGER]
  const finalLedger = ledgerEntry ? JSON.parse(ledgerEntry.text) : []
  assert.equal(new Set(finalLedger).size, finalLedger.length, `seed ${seed}: ledger token applied twice: ${finalLedger}`)
  const submittedTokens = new Set(ledger.map(l => l.token))
  for (const t of finalLedger) assert.ok(submittedTokens.has(t), `seed ${seed}: ledger token nobody submitted: ${t}`)
  const outcomes = { accepted: 0, rejected: 0, unknown: 0 }
  for (const l of ledger) {
    const outcome = l.op ? await outcomeWithin(l.op, 3000) : 'unknown'
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
    if (outcome === 'accepted') assert.ok(finalLedger.includes(l.token), `seed ${seed}: accepted ledger op ${l.token} missing (finalized ${JSON.stringify(l.early)})`)
    if (outcome === 'rejected') assert.ok(!finalLedger.includes(l.token), `seed ${seed}: rejected ledger op ${l.token} present`)
  }

  for (const p of peers) await p.close()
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
  test(`vfs CRDT chaos: 3 writers, lossy/duplicating/partitioned links, offline + crash/restart converge exactly (seed ${seed})`, { timeout: 15 * 60_000 }, async () => {
    const trap = trapStrayRejections()
    let report
    try {
      report = await runChaos(seed)
    } catch (err) {
      if (err.chaosTrace) console.log(`# trace (last 25):\n#   ${err.chaosTrace.slice(-25).join('\n#   ')}`)
      throw err
    } finally {
      trap.dispose()
    }
    const { trace, ...summary } = report
    console.log(`# chaos ${JSON.stringify(summary)}`)
    assert.deepEqual(trap.stray.map(e => String(e?.stack ?? e)), [], 'unhandled non-chaos rejections')
    if (!process.env.CHAOS_DISABLE) assert.ok(summary.net.droppedBefore + summary.net.droppedAfter + summary.net.duplicated > 0, 'chaos never injected a fault')
  })
}

test('vfs strict-cas: a write settled by its own submit response is not final until earlier settled writes are pulled', { timeout: 120_000 }, async () => {
  // Regression (found by the chaos run above): bob's own settlement arrives with his submit while
  // his pull fails; alice's earlier claim on the same path is not folded yet. `finalized()` used to
  // resolve 'accepted' and later the same write became 'rejected'. A 9P strict flush relies on it.
  const { host, genesis, app: alice } = await createOsTestSession()
  const bobId = createLogIdentity({ accountId: 'bob' })
  await alice.admitMember({ principalHex: bobId.publicKeyHex, role: 'writer', accountId: 'bob' })
  await alice.sync()
  let dropPulls = false
  const link = {}
  for (const m of LOG_SERVICE_METHODS) {
    if (typeof host[m] !== 'function') continue
    link[m] = async (...args) => {
      if (m === 'pullAfter' && dropPulls) throw new Error('LINK_DOWN')
      return host[m](...args)
    }
  }
  const bob = await LogApplicationSession.open({ genesis, identity: bobId, host: link, store: new MemoryBytesStore(), syncIntervalMs: 0 })
  try {
    await bob.sync()
    const claim = (app, text) => app.submit({ updates: [vfsUpdate('writeFile', { path: '/claim', text, concurrency: 'strict-cas', expectedOpId: null })] })
    bob.setOnline(false)
    const late = await claim(bob, 'bob')
    assert.equal((await late.materialized()).outcome, 'accepted', 'provisionally accepted: bob has not seen alice yet')
    assert.equal((await (await claim(alice, 'alice')).finalized()).outcome, 'accepted')
    dropPulls = true
    bob.setOnline(true)
    await bob.sync()
    assert.equal((await late.inspect()).finalized, false)
    const outcome = late.finalized().then(m => m.outcome) // awaited while the pull keeps failing
    assert.equal(await Promise.race([outcome, new Promise(r => setTimeout(() => r('pending'), 300))]), 'pending')
    // the link heals and nobody calls sync(): the awaited outcome still lands, and is the canonical one
    dropPulls = false
    assert.equal(await outcome, 'rejected')
    assert.equal((await localStat(bob, '/claim')).text, 'alice')
  } finally {
    await bob.close()
    await alice.close()
  }
})

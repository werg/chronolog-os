// SPDX-License-Identifier: MIT
// Runs by a member one names (docs/VERIFIABLE_COMPUTING.md §8), over a log with its `builders` topic and one service: what is sealed
// and what stands in the clear, that a lie is caught and remembered, that an asker can restart, and that nothing ever falls back to
// another executor, to this device or to an unsealed run.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { encodeRunWork } from '@chronolog/derivations/runs'
import { LogApplicationSession, LogService, admitPrincipal, createLog, createLogIdentity, generateEpochKey, groupEpoch, notaryPolicy } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { buildersDesk, serveKeys, serveRuns, type BuildersDesk, type BuildersState, type ServeRunsOptions } from '../packages/wasm-os/src/builders-desk.ts'
import { runCli } from '../packages/wasm-os/src/cli.ts'
import { askFiles, askRun, collectRun, printedBy, RunOnError } from '../packages/wasm-os/src/run-on.ts'
import { outputRootOf } from '../packages/wasm-os/src/run-record.ts'
import type { RunSandbox } from '../packages/wasm-os/src/run-sandbox.ts'
import { runWork, workOf } from '../packages/wasm-os/src/run-work.ts'
import { promptly } from './helpers.ts'
import { present } from './present.ts'
import { tempDir } from './temp-dir.ts'
import { SHOUT } from './zk-fixture.ts'

const MAX_FUEL = 1_000_000
type Names = 'alice' | 'bob' | 'carol' | 'dave'

// The service is in this process, so no connection keeps it alive while a write waits for its vote
const alive = setInterval(() => {}, 1000)
test.after(() => { clearInterval(alive) })

/** A log with the topic `builders`: alice's, with bob, carol and dave as members. */
async function openLog(t: test.TestContext, visibility: 'public' | 'private' = 'public') {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const people = { alice: createLogIdentity(), bob: createLogIdentity(), carol: createLogIdentity(), dave: createLogIdentity() }
  const group = 'a1'.repeat(32), key = generateEpochKey()
  const genesis = await createLog(host, {
    creator: people.alice, creatorAccountId: 'alice', finality: notaryPolicy(host.info().voterId, { quietMs: 1_000, intervalMs: 500 }),
    ...(visibility === 'private' && { settings: { '/': { readers: { group } } }, initialGroups: [groupEpoch(group, key)] }),
  })
  for (const name of ['bob', 'carol', 'dave'] as const) {
    await admitPrincipal(host, genesis.logId, { admitter: people.alice, principalHex: people[name].publicKeyHex, role: 'writer', accountId: name })
  }
  const open = async (name: Names) => {
    const app = await LogApplicationSession.open({ genesis, host, identity: people[name], store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false })
    t.after(() => app.close())
    if (visibility === 'private') app.session.setGroupKey(group, key)
    await app.sync()
    return app
  }
  const alice = await open('alice'), imports = await seedStandardModules(alice.cas)
  const bound = await alice.session.bindTopic({ topic: 'builders', module: present(imports['chronolog/builders']), exportName: 'attestedBuilders', imports })
  assert.equal(bound.ok, true)
  await alice.sync()
  return { alice, open }
}
const deskOf = (app: LogApplicationSession) => buildersDesk(app, { pollMs: 200 })

/** In this process, in place of the sandbox, and counted. `lies`: says another output than it got. */
function here({ lies = false } = {}) {
  const counted = { runs: 0, isolation: 'none' as const, run: async (...[work, { maxFuel }]: Parameters<RunSandbox['run']>) => {
    counted.runs += 1
    const ran = await runWork(work, { maxFuel })
    if (!lies || 'failed' in ran) return ran
    const output = { ...(ran.output as { stdout: string }), stdout: 'A LIE\n' }
    return { ...ran, output, outputRoot: await outputRootOf(new ContentAddressedStore({ store: new MemoryBytesStore() }), output) }
  } }
  return counted
}
/** Serves until the test ends. */
function serving(t: test.TestContext, app: LogApplicationSession, more: Partial<ServeRunsOptions> = {}) {
  const end = new AbortController(), running = serveRuns(deskOf(app), { journal: new MemoryBytesStore(), sandbox: here(), maxFuel: MAX_FUEL, signal: end.signal, ...more })
  running.catch(() => undefined)
  t.after(async () => { end.abort(); await running })
}
/** The final state of the topic, once `holds` says so of it. */
async function until(desk: BuildersDesk, what: string, holds: (state: BuildersState) => boolean): Promise<BuildersState> {
  const end = new AbortController()
  const found = async () => {
    for await (const _ of desk.passes(end.signal)) {
      const state = await desk.state()
      if (state !== null && holds(state)) return state
    }
    throw new Error(what)
  }
  try { return await promptly(found(), what) } finally { end.abort() }
}
const offers = (...apps: LogApplicationSession[]) => (state: BuildersState) => apps.every(({ id }) => Object.hasOwn(state.executors, id))

/** A program and its input as files, and a place for what the commands keep. */
function files(t: test.TestContext, input: string) {
  const dir = tempDir(t, 'run-on-'), module = join(dir, 'shout.wasm'), given = join(dir, 'in.txt')
  writeFileSync(module, SHOUT)
  writeFileSync(given, input)
  return { dir, module, given, store: join(dir, 'runs') }
}
/** What the commands say besides their answer. */
function heard(t: test.TestContext) {
  const said: string[] = []
  t.mock.method(process.stderr, 'write', (text: string | Uint8Array) => { said.push(String(text)); return true })
  return () => said.join('')
}
const session = (app: LogApplicationSession) => ({ openSession: () => ({ app }) })
const program = (input: string) => ({ module: SHOUT, args: ['shout'], input: new TextEncoder().encode(input) })
const yes = () => true
type Answer = { ran: string, request: string, exitCode: number, stdout: string, checked: boolean, state: string }

test('a sealed run comes back to its asker, who was told who can read it, and nothing of it stands in the clear', { timeout: 240_000 }, async t => {
  const { alice, open } = await openLog(t), bob = await open('bob'), desk = deskOf(alice), said = heard(t)
  const { dir, module, given, store } = files(t, 'midnight harvest\n'), end = new AbortController()
  // As it is used: with the command, the store on disk and the real sandbox
  const served = runCli(['serve', '--executor', '--max-fuel', String(MAX_FUEL), '--store', join(dir, 'serve.sqlite')], { ...session(bob), signal: end.signal })
  try {
    await Promise.race([until(desk, 'bob offers to run things', offers(bob)), served.then(() => assert.fail('it ended'))])
    const answer = await promptly(runCli(['run', module, 'quietly', '--in', given, '--on', 'bob', '--check', '1', '--yes', '--store', store], session(alice)), 'the output comes', 120_000) as Answer
    assert.deepEqual([answer.ran, answer.exitCode, answer.stdout, answer.checked], [bob.id, 0, 'MIDNIGHT HARVEST\n', true])
    assert.match(said(), new RegExp(`bob \\(${bob.id}\\) will read the program, its arguments and its input`, 'u'))
    assert.match(said(), /goes through no relay/u)
    assert.ok(said().indexOf('will read the program') < said().indexOf('asked: '), 'said before it was sent')
    assert.deepEqual(readdirSync(store), [], 'the key is gone once the output is here')

    // What the log has of it, and the same search where it does find the input
    const secrets = ['midnight harvest', 'MIDNIGHT HARVEST', 'quietly', Buffer.from('midnight harvest\n').toString('base64')]
    const textsOf = async (id: string) => {
      const state = await until(desk, 'the claim is final', now => now.requests[id]?.claim !== undefined), row = present(state.requests[id]), claim = present(state.claims[present(row.claim)])
      const contents = [present(await desk.content(row.request.work)), present(await desk.content(claim.output))]
      return [JSON.stringify(state), ...contents.map(bytes => Buffer.from(bytes).toString('latin1'))]
    }
    for (const text of await textsOf(answer.request)) for (const secret of secrets) assert.ok(!text.includes(secret), `"${secret}" stands in the clear`)
    const shown = await promptly(runCli(['run', module, 'quietly', '--in', given, '--on', bob.id, '--public', '--yes', '--store', store], session(alice)), 'the public one comes', 120_000) as Answer
    assert.match(said(), /NOT SEALED: everybody can read/u)
    const texts = await textsOf(shown.request)
    assert.ok(present(texts[1]).includes(present(secrets[3])) && present(texts[2]).includes('MIDNIGHT HARVEST'))
  } finally { end.abort() }
  assert.deepEqual(await served, { served: bob.id })
  assert.equal(statSync(join(dir, 'serve.sqlite')).mode & 0o077, 0, 'the keys are for their owner alone')
})

test('two inputs of one length leave the same rows and sizes', { timeout: 240_000 }, async t => {
  const { alice, open } = await openLog(t), bob = await open('bob'), desk = deskOf(alice), asks = new MemoryBytesStore()
  serving(t, bob)
  await until(desk, 'bob offers to run things', offers(bob))
  const shapes: unknown[] = []
  for (const input of ['all is well here\n', 'we need help now\n']) {
    const id = await askRun(desk, program(input), { on: 'bob', withinMs: 600_000, maxFuel: MAX_FUEL, asks, confirm: yes })
    const { outcome } = await promptly(collectRun(desk, id, { asks, sandbox: here() }), 'the output comes', 120_000)
    assert.equal(Buffer.from(present(await printedBy(outcome)).stdout).toString(), input.toUpperCase())
    const state = present(await desk.state()), { request, openings, phase, ...row } = present(state.requests[id]), claim = present(state.claims[present(row.claim)])
    shapes.push({
      request: { ...request, run: request.run.length, work: request.work.length }, openings, phase, fields: Object.keys(row).sort(), claim: Object.keys(claim).sort(),
      // The fuel a run took is told, and it is the same here
      units: claim.outputRef.slice(64), sizes: [present(await desk.content(request.work)).length, present(await desk.content(claim.output)).length],
    })
  }
  assert.deepEqual(shapes[1], shapes[0])
})

test('a server that lies is caught by the asker, found wrong by two checkers, and not asked again', { timeout: 300_000 }, async t => {
  const { alice, open } = await openLog(t), [bob, carol, dave] = [await open('bob'), await open('carol'), await open('dave')], desk = deskOf(alice), said = heard(t)
  const { dir, module, given, store } = files(t, 'two and two\n')
  await desk.enter('name-checkers', 'configure', { verifiers: [carol.id, dave.id], verdict: { need: 2 } })
  const lying = here({ lies: true })
  serving(t, bob, { sandbox: lying, check: false })
  serving(t, carol)
  serving(t, dave)
  await until(desk, 'all three have keys', state => offers(bob, carol, dave)(state) && state.verifiers.length === 2)

  const args = ['run', module, '--in', given, '--on', 'bob', '--check', '1', '--yes', '--store', store, '--out', join(dir, 'out.txt')]
  await assert.rejects(promptly(runCli(args, session(alice)), 'the lie is caught', 120_000), { code: 'RUN_DISPUTED' })
  assert.match(said(), new RegExp(`these will read them too: .*${carol.id}`, 'u'))
  assert.ok(!readdirSync(dir).includes('out.txt'), 'neither the lie nor this device\'s own result is passed off as bob\'s')

  const state = await until(desk, 'two votes settle it', now => Object.hasOwn(now.distrusted, bob.id))
  assert.deepEqual(Object.keys(state.distrusted), [bob.id])
  assert.deepEqual(Object.values(state.challenges).map(({ status, challenger, votes }) => [status, challenger, Object.keys(votes).sort()]), [['claim-refuted', alice.id, [carol.id, dave.id].sort()]])
  await assert.rejects(runCli(args, session(alice)), { code: 'RUN_EXECUTOR_DISTRUSTED' })
  assert.equal(lying.runs, 1)
})

test('an asker who restarts before the output comes gets it from what it kept', { timeout: 300_000 }, async t => {
  const { alice, open } = await openLog(t), bob = await open('bob'), desk = deskOf(alice), journal = new MemoryBytesStore()
  heard(t)
  const { store } = files(t, '')
  // bob offers, and is away when the request comes
  await deskOf(bob).offer((await serveKeys(journal)).current.publicKey, MAX_FUEL)
  await until(desk, 'bob offers to run things', offers(bob))
  const id = await askRun(desk, program('still here\n'), { on: 'bob', withinMs: 600_000, maxFuel: MAX_FUEL, check: 0, asks: askFiles(store), confirm: yes })
  await until(desk, 'the request is final', state => Object.hasOwn(state.requests, id))
  const [kept] = readdirSync(store)
  assert.equal(statSync(join(store, present(kept))).mode & 0o077, 0)
  await assert.rejects(collectRun(desk, id, { asks: askFiles(store), signal: AbortSignal.timeout(500) }), { code: 'RUN_STOPPED' })
  await alice.close()

  const again = await open('alice')
  serving(t, bob, { journal })
  const answer = await promptly(runCli(['run', 'fetch', id, '--store', store], session(again)), 'the output comes', 120_000) as Answer
  assert.deepEqual([answer.stdout, answer.checked], ['STILL HERE\n', false])
  await assert.rejects(runCli(['run', 'fetch', id, '--store', store], session(again)), { code: 'RUN_NOT_KEPT' })
})

test('a private log takes a sealed run and no public one', { timeout: 240_000 }, async t => {
  const { alice, open } = await openLog(t, 'private'), bob = await open('bob'), desk = deskOf(alice), said = heard(t)
  const { module, given, store } = files(t, 'between us\n')
  serving(t, bob)
  await until(desk, 'bob offers to run things', offers(bob))
  const args = ['run', module, '--in', given, '--on', 'bob', '--yes', '--store', store]
  await assert.rejects(runCli([...args, '--public'], session(alice)), { code: 'RUN_PUBLIC_REFUSED' })
  assert.equal(said(), '', 'nothing was offered to be sent')
  assert.deepEqual(present(await desk.state()).requests, {})
  const answer = await promptly(runCli(args, session(alice)), 'the sealed one comes', 120_000) as Answer
  assert.deepEqual([answer.ran, answer.stdout], [bob.id, 'BETWEEN US\n'])
})

test('nothing takes another way: no other executor, no run here, nothing sent without a yes', { timeout: 240_000 }, async t => {
  const { alice, open } = await openLog(t), bob = await open('bob'), desk = deskOf(alice), asks = new MemoryBytesStore(), busy = here()
  heard(t)
  const { dir, module, given, store } = files(t, 'nobody\n')
  // Takes less than is asked for below, and is there all the time
  serving(t, bob, { sandbox: { isolation: 'none', run: () => { busy.runs += 1; return Promise.resolve({ failed: 'too_much', detail: '' }) } } })
  await until(desk, 'bob offers to run things', offers(bob))
  const there = ['run', module, '--in', given, '--yes', '--store', store]
  await assert.rejects(runCli([...there, '--on', 'carol'], session(alice)), { code: 'RUN_EXECUTOR_UNKNOWN' })
  await assert.rejects(runCli([...there, '--on', 'bob', '--fuel', String(MAX_FUEL + 1)], session(alice)), { code: 'RUN_FUEL_OVER' })
  await assert.rejects(runCli([...there, '--on', 'bob', '--relay'], session(alice)), /RUN_RELAY_MISSING/u)
  await assert.rejects(runCli([...there, '--on', 'bob', '--peers', '2'], session(alice)), /RUN_PEERS_UNAVAILABLE/u)
  await assert.rejects(runCli([...there, '--on', 'bob', '--within', 'soon'], session(alice)), /RUN_CLI_INVALID/u)
  await assert.rejects(runCli([...there, '--on', 'bob']), /ENV_SESSION_REQUIRED/u)
  let shown: readonly string[] = []
  const no = askRun(desk, program('no\n'), { on: 'bob', withinMs: 600_000, asks, confirm: readers => { shown = readers; return false } })
  await assert.rejects(no, { code: 'RUN_NOT_CONFIRMED' })
  assert.match(present(shown[0]), /bob/u)
  assert.deepEqual(present(await desk.state()).requests, {})
  assert.equal(busy.runs, 0)

  // The one who was named says no, and that is the answer
  const refused = await promptly(runCli([...there, '--on', 'bob'], session(alice)), 'bob refuses', 120_000).then(() => null, (error: unknown) => error)
  assert.ok(refused instanceof RunOnError && refused.code === 'RUN_REFUSED' && refused.over, String(refused))
  assert.equal(busy.runs, 1)
  assert.deepEqual(readdirSync(dir).sort(), ['in.txt', 'runs', 'shout.wasm'])
})

test('without --on a program runs here, and an option that is for elsewhere is an error', async t => {
  const { dir, module, given } = files(t, 'right here\n'), out = join(dir, 'out.txt')
  const answer = await runCli(['run', module, '--in', given]) as Answer
  assert.deepEqual([answer.ran, answer.exitCode, answer.stdout], ['here', 0, 'RIGHT HERE\n'])
  const { bytes } = await runCli(['run', module, '--in', given, '--out', out]) as { bytes: number }
  assert.deepEqual([bytes, statSync(out).size], [11, 11])
  for (const option of [['--public'], ['--session', 'host.mjs'], ['--check', '1'], ['--within', '1h'], ['--peers', '2']]) {
    await assert.rejects(runCli(['run', module, ...option]), /RUN_ON_REQUIRED/u, option[0])
  }
  await assert.rejects(runCli(['run', 'no-such-program']), /RUN_PROGRAM_UNKNOWN:no-such-program/u)
  await assert.rejects(runCli(['serve', '--session', 'host.mjs']), /chronolog serve --executor/u)
})

test('a new key leaves the old one in use until what was sealed to it is over', async () => {
  const journal = new MemoryBytesStore(), nowMs = 1_000_000, first = await serveKeys(journal, { nowMs })
  assert.deepEqual((await serveKeys(journal, { nowMs })).secretKeys, first.secretKeys)
  const second = await serveKeys(journal, { renew: true, nowMs })
  assert.notDeepEqual(second.current.publicKey, first.current.publicKey)
  assert.deepEqual(second.secretKeys, [second.current.secretKey, first.current.secretKey])
  assert.equal((await serveKeys(journal, { nowMs: nowMs + 30 * 24 * 3_600_000 })).secretKeys.length, 2)
  assert.equal((await serveKeys(journal, { nowMs: nowMs + 32 * 24 * 3_600_000 })).secretKeys.length, 1)
})

test('two works of one length seal to one size', async () => {
  const sizes = await Promise.all(['aaaa', 'zzzz'].map(async input => encodeRunWork((await workOf(SHOUT, ['shout'], new TextEncoder().encode(input), { maxFuel: MAX_FUEL })).work).length))
  assert.equal(sizes[0], sizes[1])
})

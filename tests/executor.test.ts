// SPDX-License-Identifier: MIT
// The executor and the checker over a desk in memory: what is said, what is never said twice, and what is left unsaid.
// That this holds in every order of events is the model's to show (verification/tla/RunExecutor.tla).
import test from 'node:test'
import assert from 'node:assert/strict'
import { generateMlKemKeyPair } from '@chronolog/crypto'
import {
  encodeRunWork, makeOpening, openOutput, runRequest, runRequestId, saidOf, saidUndelivered, sealOutput, sealWork, unitsOf,
  type RunAsk, type RunCheckDesk, type RunDesk, type RunRefusal, type RunRequest,
} from '@chronolog/derivations/runs'
import { casRef, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { bytesToHex, sha256Sync } from '@chronolog/peer-session/canonical'
import { checker, evaluateRequests, executor, RunSlots, type ExecutorOptions, type RunToCheck } from '../packages/wasm-os/src/executor.ts'
import { resultOfRun } from '../packages/wasm-os/src/run-record.ts'
import { runSandbox, type RunSandbox } from '../packages/wasm-os/src/run-sandbox.ts'
import { runWork, workOf } from '../packages/wasm-os/src/run-work.ts'
import { SHOUT } from './zk-fixture.ts'
import { present } from './present.ts'

const MAX_FUEL = 1_000_000, ME = '11'.repeat(32), CHECKER = '22'.repeat(32)
const mine = generateMlKemKeyPair(), old = generateMlKemKeyPair(), checking = generateMlKemKeyPair()
/** As the sandbox, in this process, and counted. */
const here = (before: () => void = () => undefined) => {
  const counted = { runs: 0, isolation: 'none' as const, run: (...[work, options]: Parameters<RunSandbox['run']>) => {
    counted.runs += 1
    before()
    return runWork(work, { maxFuel: options.maxFuel, ...(options.known === undefined ? {} : { known: options.known }) })
  } }
  return counted
}
const refOf = (bytes: Uint8Array) => casRef(bytesToHex(sha256Sync(bytes)))
const hex = (bytes: Uint8Array) => bytesToHex(bytes)

/** A sealed request for SHOUT with this input, and all that its asker knows. */
async function ask(contents: Map<string, Uint8Array>, input = 'alpha\n', { key = mine.publicKey, maxFuel = MAX_FUEL, sealed = true } = {}) {
  const { work, runId } = await workOf(SHOUT, ['shout'], Buffer.from(input), { maxFuel: MAX_FUEL, maxMemoryBytes: 1024 * 1024 })
  const terms = { maxFuel, runs: { mode: 'trusted', executor: ME } } as const, box = await sealWork(work, runId, terms, key)
  const content = sealed ? box.box : encodeRunWork(work)
  const request = runRequest(sealed ? box.draft : { ...terms, sealed, run: runId }, refOf(content))
  contents.set(request.work, content)
  const ran = await runWork(work, { maxFuel: MAX_FUEL })
  assert.ok(!('failed' in ran))
  const contentKey = sealed ? box.key : null
  return {
    request, key: contentKey, id: runRequestId(request), ran,
    said: saidOf(sealed ? box.salt : new Uint8Array(32), resultOfRun(ran), unitsOf(ran.output, maxFuel)),
  }
}
const asked = (request: RunRequest, more: Partial<RunAsk> = {}): RunAsk =>
  ({ place: 'here', id: runRequestId(request), request, deadlineMs: Date.now() + 60_000, ...more })

/** Shows what it has, and then waits until it is ended. */
async function* shows<T>(items: readonly T[], signal: AbortSignal): AsyncGenerator<T> {
  yield* items
  if (!signal.aborted) await new Promise(resolve => { signal.addEventListener('abort', resolve, { once: true }) })
}

type Said = { readonly claim: string, readonly output: Uint8Array } | { readonly refuse: RunRefusal }
/** A place. `breaks` is asked before each word counts, with how many came before it: where it throws, the word is lost. */
function deskOf(contents: Map<string, Uint8Array>, asks: readonly RunAsk[], breaks: (count: number) => void = () => undefined) {
  const said: Said[] = [], offers: Uint8Array[] = []
  let count = 0
  let heard = () => undefined as void
  const say = (word: Said) => { breaks(count++); said.push(word); heard(); return Promise.resolve() }
  const desk: RunDesk = {
    offer: key => { offers.push(key); return Promise.resolve() },
    asks: signal => shows(asks, signal),
    content: ref => Promise.resolve(contents.get(ref) ?? null),
    claim: (_, claimed, output) => say({ claim: hex(claimed), output }),
    refuse: (_, code) => say({ refuse: code }),
  }
  const until = (many: number) => new Promise<void>(resolve => { heard = () => { if (said.length >= many) resolve() }; heard() })
  return { desk, said, offers, until }
}

/** Runs an executor until `done`, and ends it. */
async function during(desk: RunDesk, done: () => Promise<unknown>, more: Partial<ExecutorOptions> = {}) {
  const stop = new AbortController()
  const running = executor(desk, {
    publicKey: mine.publicKey, secretKeys: [mine.secretKey, old.secretKey], journal: new MemoryBytesStore(), sandbox: here(), maxFuel: MAX_FUEL, restMs: 1, signal: stop.signal, ...more,
  })
  try { await Promise.race([done(), running]) } finally { stop.abort() }
  await running
}
const wait = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms) })

test('a sealed request is claimed with the same 40 bytes that its asker gets, and the output opens', async () => {
  const contents = new Map<string, Uint8Array>(), { request, key, id, said } = await ask(contents)
  const place = deskOf(contents, [asked(request), asked(request)])
  // Shown twice, and run in the real sandbox
  await during(place.desk, async () => { await place.until(1); await wait(50) }, { sandbox: await runSandbox() })
  assert.deepEqual(place.offers, [mine.publicKey])
  const [claimed, ...rest] = place.said
  assert.equal(rest.length, 0)
  assert.ok(claimed !== undefined && 'claim' in claimed)
  assert.equal(claimed.claim, hex(said))
  assert.equal(((await openOutput(key, id, claimed.output)).output as { stdout: string }).stdout, 'ALPHA\n')
  assert.ok(!Buffer.from(claimed.output).includes('ALPHA'))
})

test('public requests, and those to an older key, are claimed as well', async () => {
  const contents = new Map<string, Uint8Array>()
  const open = await ask(contents, 'beta\n', { sealed: false }), earlier = await ask(contents, 'gamma\n', { key: old.publicKey })
  const place = deskOf(contents, [asked(open.request), asked(earlier.request)])
  await during(place.desk, () => place.until(2))
  assert.deepEqual(place.said.map(word => 'claim' in word && word.claim), [hex(open.said), hex(earlier.said)])
})

test('what can’t be done is refused with its reason, and never claimed', async () => {
  const refusal = async (change: (contents: Map<string, Uint8Array>) => Promise<RunAsk>, more: Partial<ExecutorOptions> = {}) => {
    const contents = new Map<string, Uint8Array>(), place = deskOf(contents, [await change(contents)])
    await during(place.desk, () => place.until(1), more)
    assert.equal(place.said.length, 1)
    const [word] = place.said
    return word !== undefined && 'refuse' in word ? word.refuse : 'claimed'
  }
  const plain = async (contents: Map<string, Uint8Array>) => asked((await ask(contents)).request)
  assert.equal(await refusal(async contents => { const it = await plain(contents); contents.clear(); return it }), 'incomplete')
  assert.equal(await refusal(async contents => asked((await ask(contents, '', { key: checking.publicKey })).request)), 'unreadable')
  assert.equal(await refusal(async contents => asked({ ...(await ask(contents, '', { sealed: false })).request, run: '00'.repeat(32) })), 'other_run')
  assert.equal(await refusal(plain, { maxFuel: MAX_FUEL - 1 }), 'too_much')
  // The request allows less than the program may use
  assert.equal(await refusal(async contents => asked((await ask(contents, '', { maxFuel: MAX_FUEL - 1 })).request)), 'too_much')
  assert.equal(await refusal(plain, { agrees: () => false }), 'terms')
  assert.equal(await refusal(async contents => ({ ...await plain(contents), pays: { maxUnits: 1n, price: 1n } })), 'terms')
  assert.equal(await refusal(plain, { sandbox: { isolation: 'none', run: () => Promise.resolve({ failed: 'incomplete', detail: '' }) } }), 'incomplete')
  assert.equal(await refusal(plain, { slots: new RunSlots(0, 0) }), 'busy')
})

test('after a crash between run and claim the kept claim is sent, to the byte, and nothing is run again', async () => {
  const contents = new Map<string, Uint8Array>(), { request } = await ask(contents), journal = new MemoryBytesStore(), sandbox = here()
  let tried: () => void = () => undefined
  const sent: { said: string, output: string }[] = [], lost = deskOf(contents, [asked(request)])
  const note = (said: Uint8Array, output: Uint8Array) => sent.push({ said: hex(said), output: hex(output) })
  const first = new Promise<void>(resolve => { tried = resolve })
  // The answer never comes
  const silent: RunDesk = { ...lost.desk, claim: (_, said, output) => { note(said, output); tried(); return Promise.reject(new Error('offline')) } }
  await during(silent, () => first, { journal, sandbox, restMs: 60_000 })
  assert.equal(sandbox.runs, 1)
  const place = deskOf(contents, [asked(request)])
  await during({ ...place.desk, claim: (it, said, output) => { note(said, output); return place.desk.claim(it, said, output) } }, () => place.until(1),
    { journal, sandbox: here(() => assert.fail('it ran again')) })
  assert.deepEqual(sent[1], sent[0])
  assert.equal(sent.length, 2)
})

test('a word that is not on disk is not sent, and a refusal is not taken back after a crash', async () => {
  const contents = new Map<string, Uint8Array>(), { request } = await ask(contents), disk = new MemoryBytesStore()
  let full = 2
  const journal = {
    get: (key: string) => disk.get(key), delete: (key: string) => disk.delete(key),
    put: (key: string, bytes: Uint8Array) => key.startsWith('chronolog-run-word/') && full-- > 0 ? Promise.reject(new Error('disk full')) : disk.put(key, bytes),
  }
  const place = deskOf(contents, [asked(request)], () => assert.ok(full < 0, 'sent before it was kept'))
  await during(place.desk, () => place.until(1), { journal, agrees: () => false })
  assert.deepEqual(place.said, [{ refuse: 'terms' }])
  const again = deskOf(contents, [asked(request)])
  await during(again.desk, () => again.until(1), { journal, sandbox: here(() => assert.fail('it ran')) })
  assert.deepEqual(again.said, [{ refuse: 'terms' }])
})

test('a fault of this device is tried again and then says busy, and an answer that was lost is sent again', async () => {
  const contents = new Map<string, Uint8Array>(), { request, said } = await ask(contents)
  let faults = 2
  const place = deskOf(contents, [asked(request)], count => { if (count < 2) throw new Error('offline') })
  await during(place.desk, () => place.until(1), { sandbox: here(() => { if (faults-- > 0) throw new Error('host') }) })
  assert.deepEqual(place.said.map(word => 'claim' in word && word.claim), [hex(said)])
  const broken = deskOf(contents, [asked(request)]), sandbox = here(() => { throw new Error('host') })
  await during(broken.desk, () => broken.until(1), { sandbox })
  assert.deepEqual([broken.said, sandbox.runs], [[{ refuse: 'busy' }], 3])
})

test('nothing is said after the deadline, and the run is stopped', async () => {
  const contents = new Map<string, Uint8Array>(), { request } = await ask(contents)
  const place = deskOf(contents, [asked(request, { deadlineMs: Date.now() + 300 }), asked(request, { id: 'passed', deadlineMs: Date.now() - 1 })])
  let stopped = 0
  const endless: RunSandbox = { isolation: 'none', run: (_, { signal }) => new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => { stopped += 1; reject(new Error('stopped')) })
  }) }
  await during(place.desk, () => wait(600), { sandbox: endless })
  assert.deepEqual([place.said, stopped], [[], 1])
})

// --- Checking ------------------------------------------------------------------------------------

type Report = { readonly said: string | null, readonly delivered: (output: Uint8Array | null) => Promise<boolean> }
async function reportsOn(contents: Map<string, Uint8Array>, request: RunRequest, opening: Uint8Array | null, more: { journal?: MemoryBytesStore, sandbox?: RunSandbox } = {}) {
  const reports: Report[] = [], stop = new AbortController()
  let heard: () => void = () => undefined
  const first = new Promise<void>(resolve => { heard = resolve })
  const desk: RunCheckDesk & Pick<RunDesk, 'content'> = {
    content: ref => Promise.resolve(contents.get(ref) ?? null),
    checks: signal => shows([{ ...asked(request), opening, untilMs: Date.now() + 60_000 }], signal),
    report: (_, said, delivered) => { reports.push({ said: said === null ? null : hex(said), delivered }); heard(); return Promise.resolve() },
  }
  const running = checker(desk, { id: CHECKER, secretKeys: [checking.secretKey], journal: new MemoryBytesStore(), sandbox: here(), maxFuel: MAX_FUEL, restMs: 1, signal: stop.signal, ...more })
  await Promise.race([first, wait(1500)])
  stop.abort()
  await running
  return reports
}

test('a drawn checker reports what it ran, and tells whether the output was delivered, also after a restart', async () => {
  const contents = new Map<string, Uint8Array>(), { request, key, id, ran, said } = await ask(contents), other = await ask(contents, 'else\n')
  const opening = await makeOpening(id, present(key), [{ to: CHECKER, key: checking.publicKey }]), journal = new MemoryBytesStore()
  const output = await sealOutput(key, id, ran)
  const before = await reportsOn(contents, request, opening, { journal })
  const after = await reportsOn(contents, request, opening, { journal, sandbox: here(() => assert.fail('it ran again')) })
  for (const reports of [before, after]) {
    assert.deepEqual(reports.map(report => report.said), [hex(said)])
    const { delivered } = present(reports[0])
    assert.equal(await delivered(output), true)
    assert.equal(await delivered(null), false)
    assert.equal(await delivered(output.slice(1)), false)
    assert.equal(await delivered(await sealOutput(key, id, other.ran)), false, 'another output under the same key')
    assert.equal(await delivered(await sealOutput(other.key, id, ran)), false, 'the output under another key')
  }
})

test('a checker says null only where the opening gives no work, and nothing where it can’t run it', async () => {
  const contents = new Map<string, Uint8Array>(), { request, key, id } = await ask(contents), other = await ask(contents, 'else\n')
  const to = [{ to: CHECKER, key: checking.publicKey }], opening = await makeOpening(id, present(key), to)
  const saidOn = async (...args: Parameters<typeof reportsOn>) => (await reportsOn(...args)).map(report => report.said)
  assert.deepEqual(await saidOn(contents, request, new Uint8Array([1])), [null], 'no opening')
  assert.deepEqual(await saidOn(contents, request, await makeOpening(id, present(key), [{ to: ME, key: checking.publicKey }])), [null], 'for somebody else')
  assert.deepEqual(await saidOn(contents, request, await makeOpening(id, present(other.key), to)), [null], 'a false key')
  assert.deepEqual(await saidOn(new Map(), request, opening), [], 'the work is not there')
  assert.deepEqual(await saidOn(contents, request, null), [], 'nobody opened it')
  assert.deepEqual(await saidOn(contents, request, opening, { sandbox: here(() => { throw new Error('host') }) }), [], 'this device is at fault')
  assert.deepEqual(await saidOn(contents, request, opening, { sandbox: { isolation: 'none', run: () => Promise.resolve({ failed: 'too_much', detail: '' }) } }), [], 'it takes too much here')
})

test('a judge answers what the run comes to, ff where the output was not delivered, and null where it can’t say', async () => {
  const contents = new Map<string, Uint8Array>(), { request, key, id, ran, said } = await ask(contents)
  const opening = await makeOpening(id, present(key), [{ to: CHECKER, key: checking.publicKey }]), output = await sealOutput(key, id, ran)
  const whole: RunToCheck = { request, said, work: contents.get(request.work) ?? null, openings: [new Uint8Array([1]), opening], output }
  const judge = async (found: RunToCheck | null, sandbox: RunSandbox = here()) => {
    const answer = await evaluateRequests(job => { assert.equal(job, 'ab'); return Promise.resolve(found) }, { id: CHECKER, secretKeys: [checking.secretKey] }, { sandbox, maxFuel: MAX_FUEL })(new Uint8Array([0xab]))
    return answer === null ? null : hex(answer)
  }
  assert.equal(await judge(whole), hex(said))
  assert.equal(await judge({ ...whole, output: null }), hex(saidUndelivered()))
  assert.equal(await judge({ ...whole, output: output.slice(1) }), hex(saidUndelivered()))
  // A false claim is a false claim, whatever was delivered
  assert.equal(await judge({ ...whole, said: new Uint8Array(40), output: null }), hex(said))
  assert.equal(await judge(null), null)
  assert.equal(await judge({ ...whole, work: null }), null)
  assert.equal(await judge({ ...whole, openings: [] }), null)
  assert.equal(await judge(whole, { isolation: 'none', run: () => Promise.resolve({ failed: 'incomplete', detail: '' }) }), null)
  await assert.rejects(judge(whole, here(() => { throw new Error('host') })), /host/u)
})

// SPDX-License-Identifier: MIT
// Replayable `/dev/http` NatLang service, installable `/pkg/natlang` OS package,
// and O(1) `proposeAndVerify` / `branchAndSelect` combinators.
import assert from 'node:assert/strict'
import test from 'node:test'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import {
  branchAndSelect,
  createNatlangHttpService,
  createNatlangOutside,
  installNatlangPackage,
  NATLANG_INTERNAL_ORIGIN,
  proposeAndVerify,
  putNatlangPackage,
  serveNatlang,
  type NatlangServiceHandler,
} from '../packages/wasm-os/src/natlang.ts'
import {
  OUTSIDE_RECEIPT_FORMAT,
  putReceipts,
  receiptsIn,
  refOf,
  withReceipts,
  type Asked,
} from '../packages/wasm-os/src/outside-receipt.ts'
import { openSandbox } from '../packages/wasm-os/src/sandbox.ts'
import { createOsTestSession } from './helpers.ts'

function makeMockNatlangHandler(): {
  readonly handler: NatlangServiceHandler
  readonly calls: { readonly kind: string, readonly payload: unknown }[]
} {
  const calls: { readonly kind: string, readonly payload: unknown }[] = []
  const handler: NatlangServiceHandler = {
    async decide(req) {
      calls.push({ kind: 'decide', payload: req })
      const text = String(req.input ?? '').toLowerCase()
      const chosen = req.options.find(opt => text.includes(opt.toLowerCase())) ?? req.options[0]!
      const probabilities = Object.fromEntries(
        req.options.map(opt => [opt, opt === chosen ? 0.92 : Number((0.08 / Math.max(1, req.options.length - 1)).toFixed(4))]),
      )
      return {
        value: chosen,
        probabilities,
        confidence: 0.92,
        scored: true,
        reason: `matched ${chosen}`,
        model: req.model ?? 'natlang-mock-v1',
      }
    },
    async run(req) {
      calls.push({ kind: 'run', payload: req })
      const argsObj = typeof req.args === 'object' && req.args !== null ? (req.args as Record<string, unknown>) : { input: req.args }
      return {
        ok: true,
        value: {
          ranPath: req.path ?? null,
          sourceLines: (req.source ?? '').split('\n').filter(Boolean).length,
          args: argsObj,
        },
        confidence: 0.98,
        scored: true,
        model: req.model ?? 'natlang-mock-v1',
        usage: { input_tokens: 12, output_tokens: 8 },
      }
    },
    async chat(req) {
      calls.push({ kind: 'chat', payload: req })
      const instr = req.instructions ?? req.prompt ?? ''
      const body = req.input ? ` :: ${req.input}` : ''
      return {
        text: `ANSWER(${instr}${body})`,
        model: req.model ?? 'natlang-mock-v1',
        usage: { input_tokens: 10, output_tokens: 5 },
      }
    },
    async json(req) {
      calls.push({ kind: 'json', payload: req })
      return {
        value: { extracted: req.input ?? null, prompt: req.prompt ?? req.instructions ?? null },
        model: req.model ?? 'natlang-mock-v1',
      }
    },
  }
  return { handler, calls }
}

test('createNatlangHttpService and createNatlangOutside handle /v1/* endpoints and emit verifiable chronolog-outside-receipt/v1 receipts', async () => {
  const { handler } = makeMockNatlangHandler()
  const receipts: Asked[] = []
  let clock = 1_700_000_000_000
  const service = createNatlangHttpService(handler, {
    provider: 'mock-provider',
    defaultModel: 'natlang-mock-v1',
    now: () => (clock += 100),
    onReceipt: asked => { receipts.push(asked) },
  })

  const makeReq = (method: string, path: string, body?: unknown) => ({
    method,
    url: new URL(`${NATLANG_INTERNAL_ORIGIN}${path}`),
    headers: [['content-type', 'application/json']] as readonly (readonly [string, string])[],
    body: body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)),
    pid: 'p1',
    program: 'natlang',
    signal: new AbortController().signal,
  })

  // 1. GET /v1/status
  const statusRes = await service(makeReq('GET', '/v1/status'))
  assert.equal(statusRes.status, 200)
  const statusJson = await statusRes.json() as { ok: boolean, available: boolean, provider: string, capabilities: string[] }
  assert.equal(statusJson.ok, true)
  assert.equal(statusJson.available, true)
  assert.equal(statusJson.provider, 'mock-provider')
  assert.deepEqual(statusJson.capabilities, ['decide', 'run', 'chat', 'json'])

  // 2. POST /v1/decide
  const decideRes = await service(makeReq('POST', '/v1/decide', {
    input: 'The user wants to refund order #42',
    options: ['billing', 'refund', 'support'],
    instructions: 'Classify ticket category',
  }))
  assert.equal(decideRes.status, 200)
  const decideJson = await decideRes.json() as { value: string, confidence: number, scored: boolean }
  assert.equal(decideJson.value, 'refund')
  assert.equal(decideJson.confidence, 0.92)
  assert.equal(decideJson.scored, true)

  // 3. POST /v1/run
  const runRes = await service(makeReq('POST', '/v1/run', {
    path: '/mnt/triage.nl',
    source: 'classify(ticket)\nreturn label\n',
    args: { ticket: 'timeout in worker' },
  }))
  assert.equal(runRes.status, 200)
  const runJson = await runRes.json() as { ok: boolean, value: { ranPath: string, sourceLines: number, args: { ticket: string } } }
  assert.equal(runJson.ok, true)
  assert.equal(runJson.value.ranPath, '/mnt/triage.nl')
  assert.equal(runJson.value.sourceLines, 2)
  assert.equal(runJson.value.args.ticket, 'timeout in worker')

  // 4. Error handling: invalid request & unknown endpoint
  const badDecide = await service(makeReq('POST', '/v1/decide', { input: 'x', options: [] }))
  assert.equal(badDecide.status, 400)
  const notFound = await service(makeReq('GET', '/v1/missing'))
  assert.equal(notFound.status, 404)

  // 5. Verify canonical chronolog-outside-receipt/v1 receipts in CAS + withReceipts / receiptsIn round-trip
  assert.equal(receipts.length, 5)
  for (const asked of receipts) {
    assert.equal(asked.receipt.format, OUTSIDE_RECEIPT_FORMAT)
    assert.equal(asked.receipt.name, 'natlang')
    assert.ok(!('error' in asked.receipt.response))
    assert.ok(asked.body !== null)
    assert.equal(asked.receipt.response.body, await refOf(asked.body))
    assert.equal(asked.receipt.response.bytes, asked.body.byteLength)
  }

  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const refs = await putReceipts(cas, receipts)
  assert.equal(refs.length, 5)
  const sealed = await withReceipts({ output: { exitCode: 0 }, nodes: [] }, receipts)
  const recovered = await receiptsIn(sealed.nodes)
  assert.equal(recovered.length, 1)
  assert.deepEqual(recovered[0]!.refs, refs)
  assert.equal(recovered[0]!.asked.length, 5)

  // 6. createNatlangOutside preserves kernel request.digest and delegates non-natlang origins to fallback
  const outsideReceipts: Asked[] = []
  const fallbackUrls: string[] = []
  const outside = createNatlangOutside(handler, async req => {
    fallbackUrls.push(req.url)
    return { status: 202, body: new TextEncoder().encode('from-fallback') }
  }, {
    now: () => 1_700_000_001_234,
    onReceipt: asked => { outsideReceipts.push(asked) },
  })

  const natAnswer = await outside({
    digest: 'a'.repeat(64),
    method: 'POST',
    url: `${NATLANG_INTERNAL_ORIGIN}/v1/decide`,
    headers: [['content-type', 'application/json']],
    body: new TextEncoder().encode(JSON.stringify({ input: 'billing issue', options: ['billing', 'other'] })),
  })
  assert.ok(!('error' in natAnswer))
  assert.equal(natAnswer.status, 200)
  assert.equal(outsideReceipts.length, 1)
  assert.equal(outsideReceipts[0]!.receipt.request, 'a'.repeat(64))
  assert.equal(outsideReceipts[0]!.receipt.atMs, 1_700_000_001_234)

  const otherAnswer = await outside({
    digest: 'b'.repeat(64),
    method: 'GET',
    url: 'https://example.com/hello',
    headers: [],
    body: new Uint8Array(0),
  })
  assert.ok(!('error' in otherAnswer))
  assert.equal(otherAnswer.status, 202)
  assert.deepEqual(fallbackUrls, ['https://example.com/hello'])

  // Without fallback, non-natlang origins are denied cleanly
  const strictOutside = createNatlangOutside(handler)
  const denied = await strictOutside({
    digest: 'c'.repeat(64),
    method: 'GET',
    url: 'https://example.com/blocked',
    headers: [],
    body: new Uint8Array(0),
  })
  assert.deepEqual(denied, { error: 'denied' })
})

test('putNatlangPackage + installNatlangPackage run natlang status, decide, call, and ask inside os/<name> over /dev/http with deterministic replay', { timeout: 300_000 }, async t => {
  const { app, host, genesis, identity } = await createOsTestSession()
  t.after(() => app.close())

  // Minimal bare OS image (packages: {}) proves /pkg/natlang works even WITHOUT Node 24!
  await createOs(app, { name: 'dev', packages: {} })
  const pkg = await putNatlangPackage(app.cas)
  assert.ok(pkg.ref.startsWith('cas:sha256-'))
  const installed = await installNatlangPackage(app, { name: 'dev' })
  assert.equal(installed.name, 'natlang')
  assert.equal(installed.ref, pkg.ref, 'content-addressed /pkg/natlang package is deterministic')

  const { handler, calls } = makeMockNatlangHandler()
  const receipts: Asked[] = []
  const outside = createNatlangOutside(handler, null, {
    provider: 'local-natlang',
    defaultModel: 'natlang-mock-v1',
    now: () => 1_700_000_005_000,
    onReceipt: asked => { receipts.push(asked) },
  })

  // 1. Offline graceful degradation when no outside service is attached
  const offline = await runOnOs(app, { name: 'dev', cmd: 'natlang status' })
  assert.equal(offline.result?.exitCode, 1)
  const offlineJson = JSON.parse((offline.result?.stdout ?? '').trim()) as { ok: boolean, available: boolean, error: string }
  assert.equal(offlineJson.ok, false)
  assert.equal(offlineJson.available, false)
  assert.equal(offlineJson.error, 'offline')

  // 2. natlang status online via /dev/http
  const onlineStatus = await runOnOs(app, { name: 'dev', cmd: 'natlang status', outside })
  assert.equal(onlineStatus.result?.exitCode, 0, onlineStatus.result?.stderr)
  const onlineJson = JSON.parse((onlineStatus.result?.stdout ?? '').trim()) as { ok: boolean, available: boolean, provider: string }
  assert.equal(onlineJson.ok, true)
  assert.equal(onlineJson.available, true)
  assert.equal(onlineJson.provider, 'local-natlang')

  // 3. natlang decide reading stdin and writing result to /mnt (deterministically recorded on log!)
  const decideRun = await runOnOs(app, {
    name: 'dev',
    cmd: `printf 'Urgent billing refund needed\n' | natlang decide --options support,refund,sales --instructions "Pick queue" | tee /mnt/decision.txt`,
    outside,
  })
  assert.equal(decideRun.result?.exitCode, 0, decideRun.result?.stderr)
  assert.equal(decideRun.result?.stdout.trim(), 'refund')
  assert.equal(decideRun.stored, true)

  // 4. natlang decide --full returns complete JSON payload
  const decideFull = await runOnOs(app, {
    name: 'dev',
    cmd: `natlang decide --options alpha,beta --input "choose beta please" --full`,
    outside,
  })
  assert.equal(decideFull.result?.exitCode, 0, decideFull.result?.stderr)
  const fullParsed = JSON.parse((decideFull.result?.stdout ?? '').trim()) as { value: string, confidence: number, scored: boolean }
  assert.equal(fullParsed.value, 'beta')
  assert.equal(fullParsed.scored, true)

  // 5. natlang call <file.nl> --json <args>
  await runOnOs(app, { name: 'dev', cmd: `printf 'summarize(doc)\nreturn summary\n' > /mnt/summarize.nl` })
  const callRun = await runOnOs(app, {
    name: 'dev',
    cmd: `natlang call summarize.nl --json '{"doc":"hello world"}' > /mnt/summary.json && cat /mnt/summary.json`,
    outside,
  })
  assert.equal(callRun.result?.exitCode, 0, callRun.result?.stderr)
  const callValue = JSON.parse((callRun.result?.stdout ?? '').trim()) as { ranPath: string, sourceLines: number, args: { doc: string } }
  assert.equal(callValue.ranPath, '/mnt/summarize.nl')
  assert.equal(callValue.sourceLines, 2)
  assert.equal(callValue.args.doc, 'hello world')

  // 6. natlang ask "<instruction>" with piped stdin
  const askRun = await runOnOs(app, {
    name: 'dev',
    cmd: `printf 'line 1' | natlang ask "explain this"`,
    outside,
  })
  assert.equal(askRun.result?.exitCode, 0, askRun.result?.stderr)
  assert.equal(askRun.result?.stdout.trim(), 'ANSWER(explain this :: line 1)')

  assert.ok(calls.length >= 4)
  assert.equal(receipts.length, 5)
  for (const asked of receipts) {
    assert.equal(asked.receipt.format, OUTSIDE_RECEIPT_FORMAT)
  }

  // 7. Deterministic replay: a fresh replica joining the log replays the exact outputs WITHOUT calling the handler again!
  const callsBeforeReplay = calls.length
  await app.sync()
  const { app: replica } = await createOsTestSession({ host, genesis, identity })
  t.after(() => replica.close())
  const replayedDecision = await runOnOs(replica, { name: 'dev', cmd: 'cat /mnt/decision.txt' })
  const replayedSummary = await runOnOs(replica, { name: 'dev', cmd: 'cat /mnt/summary.json' })
  assert.equal(replayedDecision.result?.stdout.trim(), 'refund')
  assert.deepEqual(JSON.parse((replayedSummary.result?.stdout ?? '').trim()), callValue)
  assert.equal(calls.length, callsBeforeReplay, 'replica replay never re-invokes the NatLang handler')
})

test('serveNatlang convenience wrapper binds NATLANG_INTERNAL_ORIGIN on serveNetwork', async t => {
  const { app } = await createOsTestSession()
  t.after(() => app.close())
  const { handler } = makeMockNatlangHandler()
  const served = serveNatlang(app as unknown as Parameters<typeof serveNatlang>[0], {
    name: 'dev',
    handler,
    drive: null,
    topics: [],
  })
  assert.equal(typeof served.stop, 'function')
  served.stop()
})

test('proposeAndVerify retries on fresh O(1) forks with feedback, leaves zero trace from failed attempts, and publishes passing fork atomically', { timeout: 300_000 }, async t => {
  const { app } = await createOsTestSession()
  t.after(() => app.close())
  await createOs(app, { name: 'dev', packages: {} })

  // Seed initial file on parent computer
  await runOnOs(app, { name: 'dev', cmd: 'printf "version=0\n" > /mnt/app.cfg' })

  const observedFeedback: (string | null)[] = []
  const attemptLog: number[] = []

  const outcome = await proposeAndVerify<{ readonly version: number, readonly tag: string }, string>(app, {
    osName: 'dev',
    maxAttempts: 3,
    publish: true,
    async propose({ fork, attempt, previousFeedback }) {
      observedFeedback.push(previousFeedback)
      if (attempt === 1) {
        await fork.run({ cmd: 'printf "broken=true\n" > /mnt/app.cfg && printf "stale\n" > /mnt/failed-attempt.txt' })
        return { version: 1, tag: 'bad-draft' }
      }
      assert.equal(previousFeedback, 'missing expected version=2')
      // Fresh O(1) fork must NOT contain attempt 1's side effects!
      assert.equal(await fork.readFile('/failed-attempt.txt'), null)
      assert.equal(await fork.readFile('/app.cfg'), 'version=0\n')
      await fork.run({ cmd: 'printf "version=2\n" > /mnt/app.cfg && printf "ok\n" > /mnt/verified.txt' })
      return { version: 2, tag: 'good-draft' }
    },
    async verify(fork) {
      const check = await fork.run({ cmd: 'grep -q "^version=2$" /mnt/app.cfg' })
      if (check.result?.exitCode !== 0) {
        return { ok: false, feedback: 'missing expected version=2', summary: 'config check failed' }
      }
      return { ok: true, summary: 'config valid' }
    },
    onAttempt(record) {
      attemptLog.push(record.attempt)
    },
  })

  assert.equal(outcome.ok, true)
  assert.equal(outcome.attempts, 2)
  assert.equal(outcome.published, true)
  assert.deepEqual(attemptLog, [1, 2])
  assert.deepEqual(observedFeedback, [null, 'missing expected version=2'])
  assert.deepEqual(outcome.proposal, { version: 2, tag: 'good-draft' })
  assert.equal(outcome.verification.ok, true)
  assert.ok(outcome.diff.vfs.added.includes('/verified.txt'))
  assert.ok(outcome.diff.vfs.modified.includes('/app.cfg'))

  // Parent computer has ONLY attempt 2's changes; attempt 1's file left zero trace!
  const parentCfg = await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/app.cfg' })
  const parentVerified = await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/verified.txt' })
  const parentLeak = await runOnOs(app, { name: 'dev', cmd: 'test -e /mnt/failed-attempt.txt' })
  assert.equal(parentCfg.result?.stdout, 'version=2\n')
  assert.equal(parentVerified.result?.stdout, 'ok\n')
  assert.equal(parentLeak.result?.exitCode, 1, 'failed attempt fork must leave zero trace on parent log')

  // Failure path: exhausting maxAttempts leaves parent untouched
  const failed = await proposeAndVerify(app, {
    osName: 'dev',
    maxAttempts: 2,
    publish: true,
    async propose({ fork, attempt }) {
      await fork.run({ cmd: `printf "bad-%d\n" ${attempt} > /mnt/never-lands.txt` })
      return attempt
    },
    async verify() {
      return { ok: false, feedback: 'still failing' }
    },
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.attempts, 2)
  assert.equal(failed.published, false)
  assert.equal((await runOnOs(app, { name: 'dev', cmd: 'test -e /mnt/never-lands.txt' })).result?.exitCode, 1)
})

test('branchAndSelect runs 3 concurrent O(1) forks, filters out failing verify, selects winner, and publishes only winner writes (app + openSandbox)', { timeout: 300_000 }, async t => {
  const { app } = await createOsTestSession()
  t.after(() => app.close())
  await createOs(app, { name: 'dev', packages: {} })
  const sb = await openSandbox(app, { name: 'dev' })
  await sb.fs.write('/work/base.txt', 'initial\n')

  const seenBySelector: string[] = []
  const selected = await branchAndSelect(app, {
    osName: 'dev',
    publishWinner: true,
    branches: [
      {
        name: 'broken-candidate',
        async run(fork) {
          await fork.run({ cmd: 'printf "broken\n" > /mnt/work/result.txt && printf "leak-broken\n" > /mnt/work/broken.txt' })
          return { scoreHint: 100 }
        },
      },
      {
        name: 'clean-v1',
        async run(fork) {
          await fork.run({ cmd: 'printf "PASS:v1\n" > /mnt/work/result.txt && printf "v1\n" > /mnt/work/only-v1.txt' })
          return { scoreHint: 70 }
        },
      },
      {
        name: 'clean-v2',
        async run(fork) {
          await fork.run({ cmd: 'printf "PASS:v2\n" > /mnt/work/result.txt && printf "v2\n" > /mnt/work/only-v2.txt' })
          return { scoreHint: 95 }
        },
      },
    ],
    async verify(fork) {
      const r = await fork.run({ cmd: 'grep -q "^PASS:" /mnt/work/result.txt' })
      return { ok: r.result?.exitCode === 0, summary: r.result?.exitCode === 0 ? 'passed' : 'missing PASS prefix' }
    },
    async select(candidates) {
      seenBySelector.push(...candidates.map(c => c.name))
      // Pick highest scoreHint among crisp-verified candidates (simulating debiased semanticRank / custom judge)
      const best = [...candidates].sort((a, b) => b.result.scoreHint - a.result.scoreHint)[0]
      return best ? { name: best.name, score: best.result.scoreHint, reason: 'highest verified score' } : null
    },
  })

  assert.equal(selected.ok, true)
  assert.equal(selected.winner, 'clean-v2')
  assert.equal(selected.published, true)
  assert.deepEqual(seenBySelector.sort(), ['clean-v1', 'clean-v2'], 'failed branch is excluded before select()')
  assert.equal(selected.results.length, 3)
  assert.equal(selected.results.find(r => r.name === 'broken-candidate')?.ok, false)

  // Verify ONLY winner's VFS writes landed on parent log!
  assert.equal(await sb.fs.read('/work/result.txt'), 'PASS:v2\n')
  assert.equal(await sb.fs.read('/work/only-v2.txt'), 'v2\n')
  assert.equal(await sb.fs.exists('/work/only-v1.txt'), false, 'non-winning passing branch must not touch parent log')
  assert.equal(await sb.fs.exists('/work/broken.txt'), false, 'failed branch must not touch parent log')

  // Also test openSandbox's sb.proposeAndVerify and sb.branchAndSelect ergonomic wrappers!
  const sbVerify = await sb.proposeAndVerify({
    maxAttempts: 2,
    publish: false,
    async propose({ fork, attempt }) {
      await fork.fs.write('/work/sandbox-pv.txt', attempt === 1 ? 'draft\n' : 'final\n')
      return attempt
    },
    async verify(fork) {
      const content = await fork.fs.read('/work/sandbox-pv.txt')
      return content === 'final\n' ? { ok: true } : { ok: false, feedback: 'need final' }
    },
  })
  assert.equal(sbVerify.ok, true)
  assert.equal(sbVerify.attempts, 2)
  assert.equal(sbVerify.published, false)
  // Still not on parent until explicit publish()
  assert.equal(await sb.fs.exists('/work/sandbox-pv.txt'), false)
  await sbVerify.publish()
  assert.equal(await sb.fs.read('/work/sandbox-pv.txt'), 'final\n')

  const sbBranch = await sb.branchAndSelect({
    publishWinner: true,
    branches: [
      {
        name: 'opt-a',
        async run(fork) {
          await fork.fs.write('/work/choice.txt', 'A\n')
          return 'A'
        },
      },
      {
        name: 'opt-b',
        async run(fork) {
          await fork.fs.write('/work/choice.txt', 'B\n')
          return 'B'
        },
      },
    ],
    select: candidates => candidates.find(c => c.result === 'B')?.name ?? null,
  })
  assert.equal(sbBranch.ok, true)
  assert.equal(sbBranch.winner, 'opt-b')
  assert.equal(await sb.fs.read('/work/choice.txt'), 'B\n')
})

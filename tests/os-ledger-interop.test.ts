// SPDX-License-Identifier: MIT
// Core OS reducer verifiability & first-class OS <-> Ledger interoperability:
// 1. Mandatory deterministic `result.verification` commitment on every `os/<name>` run,
//    queryable via `{ query: 'verification' }` and `pathProvenance`, identical across replicas.
// 2. First-class atomic `ledger` / `ledger/<name>` write capability (`isLedgerTopic`,
//    `bindOsLedgerTopic`, `osWriteCapability`, `chronolog.py` ledger helpers) with full
//    cross-topic atomic rollback on an unbalanced double-entry posting.
// 3. Deterministic quantum trace snapshots (`{ query: 'trace' }`, `{ query: 'traces' }`) on
//    `proc-tree-topic` for O(log N) quantum bisection.
// 4. Mandatory verifiable-build trust gates in `verifyRelease` (`property-refuted`,
//    `requirePassingPropertyCheck`, `requireSp1Vk`, `requireCompileProof`, `allowedEnvRoots`).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { seedStandardModules } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { putPackageDag } from '@chronolog/peer-session/kernel'
import { MemoryBytesStore } from '@chronolog/records'
import { putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { createOs, PREINSTALLED_DIR, runOnOs } from '../packages/wasm-os/src/os.ts'
import { bindOsLedgerTopic, isLedgerTopic, osWriteCapability } from '../packages/wasm-os/src/os-browser.ts'
import { pathProvenance, runProvenance } from '../packages/wasm-os/src/provenance.ts'
import { stepProc } from '../packages/wasm-os/src/proc-tree.ts'
import { principalOf } from '../packages/wasm-os/src/principal.ts'
import { verifyRelease, type RegistryEntry } from '../packages/wasm-os/src/release-trust.ts'
import type { KeptRun, OsApp, ProcRecord, ProcTraceSnapshot, RunVerification, VfsRange } from '../packages/wasm-os/src/shapes.ts'
import { quickSettlement, type DeriveOptions } from './helpers.ts'
import { continuationProgram, imagePythonPackages, openJobOs } from './job-helpers.ts'
import { present } from './present.ts'

const HEX_64 = /^[0-9a-f]{64}$/u
const CHRONOLOG_PY = readFileSync(new URL('../packages/wasm-os/src/chronolog.py', import.meta.url), 'utf8')

/**
 * In-memory QuickJS double-entry ledger reducer used for real cross-topic atomic interop tests.
 * Enforces strict integer minor-unit postings and zero-sum conservation per asset across both
 * direct `post` commands and staged `applyFrom` writes from `os/*` runs.
 */
const DOUBLE_ENTRY_LEDGER_REDUCER = `
import { componentProgram } from 'chronolog/reducer'

const INITIAL = { format: 'chronolog-double-entry-ledger/v1', balances: {}, entries: [] }

function applyPost(state, args, tx) {
  if (!args || typeof args !== 'object' || !Array.isArray(args.postings) || args.postings.length === 0) {
    return { ok: false, code: 'ledger:invalid_postings' }
  }
  const totals = Object.create(null)
  const nextBalances = {}
  for (const [acct, assets] of Object.entries(state.balances)) {
    nextBalances[acct] = { ...assets }
  }
  const normalized = []
  for (const p of args.postings) {
    const rawDelta = p && typeof p === 'object' ? p.delta : null
    const delta = typeof rawDelta === 'number' && Number.isSafeInteger(rawDelta)
      ? rawDelta
      : (typeof rawDelta === 'string' && /^(?:0|-?[1-9][0-9]*)$/u.test(rawDelta) && Number.isSafeInteger(Number(rawDelta))
        ? Number(rawDelta)
        : null)
    if (!p || typeof p !== 'object' || typeof p.account !== 'string' || !p.account ||
        typeof p.asset !== 'string' || !p.asset || delta === null) {
      return { ok: false, code: 'ledger:invalid_posting' }
    }
    totals[p.asset] = (totals[p.asset] ?? 0) + delta
    if (!nextBalances[p.account]) nextBalances[p.account] = {}
    nextBalances[p.account][p.asset] = (nextBalances[p.account][p.asset] ?? 0) + delta
    normalized.push({ account: p.account, asset: p.asset, delta })
  }
  for (const asset of Object.keys(totals).sort()) {
    if (totals[asset] !== 0) {
      return { ok: false, code: 'ledger:unbalanced', detail: asset + ':' + totals[asset] }
    }
  }
  const entry = {
    opId: tx.opId,
    postings: normalized,
    memo: typeof args.memo === 'string' ? args.memo : null,
    proofRef: typeof args.proofRef === 'string' ? args.proofRef : null,
  }
  return {
    ok: true,
    state: {
      ...state,
      balances: nextBalances,
      entries: [...state.entries, entry],
    },
  }
}

export default componentProgram({
  reduce(state, tx) {
    const cur = state ?? INITIAL
    const { action, ...args } = tx.payload ?? {}
    if (action === 'applyFrom') {
      const commands = Array.isArray(args.commands) ? args.commands : []
      let next = cur
      for (const item of commands) {
        if (item?.command !== 'post') return { ok: false, code: 'ledger:invalid_staged_write' }
        const applied = applyPost(next, item.arguments, tx)
        if (!applied.ok) return applied
        next = applied.state
      }
      return { ok: true, state: next }
    }
    if (action === 'post') return applyPost(cur, args, tx)
    return { ok: false, code: 'ledger:unknown_command' }
  },
  query(state, req) {
    const cur = state ?? INITIAL
    if (req && req.query === 'balance') {
      const acct = typeof req.account === 'string' ? cur.balances[req.account] : undefined
      if (typeof req.asset === 'string') return acct && Object.hasOwn(acct, req.asset) ? acct[req.asset] : 0
      return acct ? { ...acct } : {}
    }
    return cur
  },
  describe() {
    return {
      commands: [
        { name: 'post', description: 'Record a balanced double-entry posting', input: { type: 'object', properties: {}, additionalProperties: true } },
        { name: 'applyFrom', description: 'Apply staged postings from an OS run', input: { type: 'object', properties: {}, additionalProperties: true } },
      ],
      queries: [
        { name: 'balance', description: 'Read account balance(s)', input: { type: 'object', properties: {}, additionalProperties: true } },
      ],
    }
  },
})
`

const asks = (app: OsApp) => (topic: string, input?: unknown) => app.query(topic, input)

test('every OS run records deterministic verification commitments, queryable via verification query and pathProvenance across replicas', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, {
    finality: quickSettlement(host),
    creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }],
  })
  const open = async (identity: ReturnType<typeof createLogIdentity>, derive: DeriveOptions = { policy: { mode: 'execute' }, attest: true }) => {
    const app = await LogApplicationSession.open({
      genesis,
      host,
      identity,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
      prefetch: false,
      derive,
    })
    t.after(() => app.close())
    await app.sync()
    return app
  }

  const app = await open(creator)
  await createOs(app, { name: 'dev', packages: {} })

  const ran = await runOnOs(app, {
    name: 'dev',
    operationId: 'verify-write',
    cmd: 'mkdir -p /mnt/work && echo "hello verifiable os" > /mnt/work/out.txt',
  })
  assert.equal(ran.result?.exitCode, 0, ran.code ?? ran.result?.stderr)

  const v = present(ran.result?.verification)
  assert.equal(v.format, 'chronolog-run-verification/v1')
  assert.match(v.readsDigest, HEX_64)
  assert.match(v.wroteDigest, HEX_64)
  assert.match(v.resultDigest, HEX_64)
  assert.deepEqual(v.writesTopics, [])
  assert.equal(v.provable, true)

  const kept = present(await app.query<KeptRun>('os/dev', { query: 'result', operationId: 'verify-write' }))
  assert.deepEqual(kept.result.verification, v)

  const queriedByOp = present(await app.query<{ opId: string, factId: string, operationId: string, command: unknown, verification: RunVerification | null }>(
    'os/dev',
    { query: 'verification', operationId: 'verify-write' },
  ))
  assert.equal(queriedByOp.opId, kept.opId)
  assert.equal(queriedByOp.factId, kept.factId)
  assert.equal(queriedByOp.operationId, 'verify-write')
  assert.deepEqual(queriedByOp.command, kept.command)
  assert.deepEqual(queriedByOp.verification, v)

  const queriedByOpId = await app.query('os/dev', { query: 'verification', opId: kept.opId })
  assert.deepEqual(queriedByOpId, queriedByOp)
  assert.equal(await app.query('os/dev', { query: 'verification', operationId: 'does-not-exist' }), null)

  assert.deepEqual(present(runProvenance(kept)).verification, v)
  const prov = present(await pathProvenance(asks(app), '/mnt/work/out.txt', { os: 'os/dev' }))
  assert.deepEqual(prov.verification, v)

  // A direct VFS write has no OS execution verification commitment.
  const direct = await (await app.submit({
    updates: [{ topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path: '/work/direct.txt', text: 'direct\n' } } }],
  })).materialized()
  assert.equal(direct.outcome, 'accepted', direct.rejectionCode ?? undefined)
  const directProv = present(await pathProvenance(asks(app), '/mnt/work/direct.txt', { os: 'os/dev' }))
  assert.equal(directProv.source, 'direct')
  assert.equal(directProv.verification, null)

  // Executing and trusting replicas agree byte-for-byte on verification commitments and provenance.
  for (const derive of [
    { policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 } },
  ] as DeriveOptions[]) {
    const replica = await open(createLogIdentity(), derive)
    await replica.caughtUp()
    assert.deepEqual(await replica.query('os/dev', { query: 'verification', operationId: 'verify-write' }), queriedByOp)
    assert.deepEqual(await pathProvenance(asks(replica), '/mnt/work/out.txt', { os: 'os/dev' }), prov)
  }
})

test('atomic OS-to-Ledger interop: auto-discovered ledger writes commit atomically with drive files and roll back on unbalanced postings', { timeout: 300_000 }, async t => {
  assert.equal(isLedgerTopic('ledger'), true)
  assert.equal(isLedgerTopic('ledger/treasury'), true)
  assert.equal(isLedgerTopic('ledger/ops_1.2-a'), true)
  assert.equal(isLedgerTopic('db'), false)
  assert.equal(isLedgerTopic('ledger/bad/nested'), false)
  assert.equal(isLedgerTopic('vfs'), false)

  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, {
    finality: quickSettlement(host),
    creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs', 'ledger', 'ledger/*'] }],
  })
  const open = async (identity: ReturnType<typeof createLogIdentity>, derive: DeriveOptions = { policy: { mode: 'execute' }, attest: true }) => {
    const app = await LogApplicationSession.open({
      genesis,
      host,
      identity,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
      prefetch: false,
      derive,
    })
    t.after(() => app.close())
    await app.sync()
    return app
  }

  const app = await open(creator)
  const std = await seedStandardModules(app.cas as unknown as Parameters<typeof seedStandardModules>[0])
  const ledgerPkg = await putPackageDag(app.cas as unknown as Parameters<typeof putPackageDag>[0], {
    name: 'chronolog-os/test-double-entry-ledger',
    version: '1.0.0',
    runtime: 'esm-quickjs',
    files: { 'index.mjs': DOUBLE_ENTRY_LEDGER_REDUCER },
    exports: { '.': 'index.mjs' },
    builtins: ['chronolog:crypto'],
  }, 'public')

  const pyPackages = await imagePythonPackages(app.cas as unknown as Parameters<typeof imagePythonPackages>[0])
  await createOs(app, { name: 'dev', packages: pyPackages })
  assert.equal(await bindOsLedgerTopic(app, { topic: 'ledger', domain: 'os', module: ledgerPkg.ref, imports: std }), 'ledger')
  assert.equal(await bindOsLedgerTopic(app, { topic: 'ledger/treasury', domain: 'os', module: ledgerPkg.ref, imports: std }), 'ledger/treasury')

  // osWriteCapability auto-discovers both `ledger` and dynamically bound `ledger/treasury`.
  const cap = await osWriteCapability(app, 'os/dev', 'os')
  assert.ok(cap.includes('ledger'), `expected ledger in capability: ${JSON.stringify(cap)}`)
  assert.ok(cap.includes('ledger/treasury'), `expected ledger/treasury in capability: ${JSON.stringify(cap)}`)

  // Place our live edited chronolog.py on /mnt so WASI CPython exercises the new ledger_* helpers directly.
  const seedSdk = await (await app.submit({
    updates: [{
      topic: 'vfs',
      command: 'writeFile',
      input: { command: 'writeFile', arguments: { path: '/chronolog_sdk.py', text: CHRONOLOG_PY } },
    }],
  })).materialized()
  assert.equal(seedSdk.outcome, 'accepted', seedSdk.rejectionCode ?? undefined)

  // Atomic commit: write /mnt/receipt.txt AND post balanced double-entry transfer to `ledger` in ONE signed OS run.
  const proofRef = `cas:sha256-${'a'.repeat(64)}`
  const commitScript = [
    'import sys; sys.path.insert(0, "/mnt")',
    'import chronolog_sdk as c',
    'try:',
    '    c.ledger_verify_postings([{"account": "alice", "asset": "USD", "delta": 100}])',
    '    raise SystemExit("expected ValueError for unbalanced posting")',
    'except ValueError as err:',
    '    assert str(err).startswith("LEDGER_UNBALANCED:"), str(err)',
    'c.write_file("/mnt/receipt.txt", "transfer:alice->bob:250:USD\\n")',
    `c.ledger_post([{"account": "alice", "asset": "USD", "delta": -250}, {"account": "bob", "asset": "USD", "delta": 250}], memo="settlement", proof_ref=${JSON.stringify(proofRef)})`,
    'print("POSTED_OK")',
  ].join('\n')

  const committed = await runOnOs(app, {
    name: 'dev',
    operationId: 'ledger-atomic-commit',
    argv: ['python3', '-c', commitScript],
    ephemeral: 'never',
    attest: true,
  })
  assert.equal(committed.result?.exitCode, 0, committed.code ?? committed.result?.stderr)
  assert.equal(committed.result?.stdout.trim(), 'POSTED_OK')

  // Verify verification commitment includes `writesTopics: ['ledger']` and propagates to pathProvenance.
  const commitVerif = present(committed.result?.verification)
  assert.equal(commitVerif.format, 'chronolog-run-verification/v1')
  assert.deepEqual(commitVerif.writesTopics, ['ledger'])
  assert.equal(commitVerif.provable, true)
  assert.match(commitVerif.readsDigest, HEX_64)
  assert.match(commitVerif.wroteDigest, HEX_64)
  assert.match(commitVerif.resultDigest, HEX_64)

  const receiptBefore = await app.query<VfsRange>('vfs', { query: 'readRange', arguments: { path: '/receipt.txt', encoding: 'utf8' } })
  assert.equal(receiptBefore.text, 'transfer:alice->bob:250:USD\n')
  assert.equal(await app.query('ledger', { query: 'balance', arguments: { account: 'alice', asset: 'USD' } }), -250)
  assert.equal(await app.query('ledger', { query: 'balance', arguments: { account: 'bob', asset: 'USD' } }), 250)

  const receiptProv = present(await pathProvenance(asks(app), '/mnt/receipt.txt', { os: 'os/dev' }))
  assert.deepEqual(receiptProv.verification, commitVerif)

  // Read back ledger balances from inside Chronolog OS using chronolog.py's ledger_balance & ledger_query helpers.
  const readScript = [
    'import json, sys; sys.path.insert(0, "/mnt")',
    'import chronolog_sdk as c',
    'bal = c.ledger_balance("bob", "USD")',
    'state = c.ledger_query(None, topic="ledger")',
    'print(json.dumps({"bobUsd": bal, "entries": len(state["entries"])}))',
  ].join('\n')
  const readBack = await runOnOs(app, {
    name: 'dev',
    argv: ['python3', '-c', readScript],
    ephemeral: 'always',
  })
  assert.equal(readBack.result?.exitCode, 0, readBack.code ?? readBack.result?.stderr)
  assert.deepEqual(JSON.parse(readBack.result?.stdout ?? '{}'), { bobUsd: 250, entries: 1 })

  // Atomic rollback: overwrite /mnt/receipt.txt AND bypass client validation to stage an unbalanced posting directly.
  const badScript = [
    'import sys; sys.path.insert(0, "/mnt")',
    'import chronolog_sdk as c',
    'c.write_file("/mnt/receipt.txt", "SHOULD_ROLL_BACK\\n")',
    'c.topic_write("ledger", "post", {"postings": [{"account": "alice", "asset": "USD", "delta": 999}]})',
  ].join('\n')
  const rejected = await runOnOs(app, {
    name: 'dev',
    operationId: 'ledger-unbalanced-rollback',
    argv: ['python3', '-c', badScript],
    ephemeral: 'never',
    attest: true,
  })
  assert.equal(rejected.result, null)
  assert.match(rejected.code ?? '', /^ledger:unbalanced/u)
  assert.equal(await app.query('os/dev', { query: 'result', operationId: 'ledger-unbalanced-rollback' }), null)

  // Both the drive file and ledger balances remain completely unchanged after the rolled-back fact!
  const receiptAfter = await app.query<VfsRange>('vfs', { query: 'readRange', arguments: { path: '/receipt.txt', encoding: 'utf8' } })
  assert.equal(receiptAfter.text, 'transfer:alice->bob:250:USD\n')
  assert.equal(await app.query('ledger', { query: 'balance', arguments: { account: 'alice', asset: 'USD' } }), -250)
  assert.equal(await app.query('ledger', { query: 'balance', arguments: { account: 'bob', asset: 'USD' } }), 250)

  // Verify parity on executing and trusting replicas.
  for (const derive of [
    { policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 } },
  ] as DeriveOptions[]) {
    const replica = await open(createLogIdentity(), derive)
    await replica.caughtUp()
    const replicaReceipt = await replica.query<VfsRange>('vfs', { query: 'readRange', arguments: { path: '/receipt.txt', encoding: 'utf8' } })
    assert.equal(replicaReceipt.text, 'transfer:alice->bob:250:USD\n')
    assert.equal(await replica.query('ledger', { query: 'balance', arguments: { account: 'alice', asset: 'USD' } }), -250)
    assert.equal(await replica.query('ledger', { query: 'balance', arguments: { account: 'bob', asset: 'USD' } }), 250)
    assert.deepEqual(
      (await replica.query<{ verification: RunVerification | null }>('os/dev', { query: 'verification', operationId: 'ledger-atomic-commit' }))?.verification,
      commitVerif,
    )
  }
})

test('proc-tree-topic trace and traces queries return canonical quantum snapshots for a real process', { timeout: 300_000 }, async t => {
  const awkJob = join(PREINSTALLED_DIR, 'jobs/gawk-gawk.continuation')
  const jobs = async (cas: Parameters<typeof putJobProgram>[0]) => ({
    awk: await putJobProgram(cas, continuationProgram(awkJob)),
  })
  const { app, open, exec } = await openJobOs(t, jobs)

  const program = ['awk', 'BEGIN { for (i = 0; i < 1500000; i++) s += i; print s }']
  let p = present(await exec(program, 'bisect-proc'))
  assert.equal(p.status, 'yielded')

  const midTrace = present(await app.query<ProcTraceSnapshot>('procs', { query: 'trace', arguments: { pid: 'bisect-proc' } }))
  assert.equal(midTrace.format, 'chronolog-proc-trace/v1')
  assert.equal(midTrace.pid, 'bisect-proc')
  assert.equal(midTrace.incarnation, p.incarnation)
  assert.equal(midTrace.status, 'yielded')
  assert.equal(midTrace.stepIndex, p.step)
  assert.ok(midTrace.stepIndex >= 1)
  assert.ok(typeof midTrace.ramRoot === 'string' && midTrace.ramRoot.length > 0)
  assert.ok(typeof midTrace.checkpointRoot === 'string' && midTrace.checkpointRoot.length > 0)
  assert.equal(midTrace.fuelUsed, Number(p.fuelUsed))
  assert.ok(Number.isSafeInteger(midTrace.fuelUsed) && midTrace.fuelUsed > 0)

  const midTraces = await app.query<Record<string, ProcTraceSnapshot>>('procs', { query: 'traces', arguments: {} })
  assert.deepEqual(midTraces['bisect-proc'], midTrace)
  assert.equal(await app.query('procs', { query: 'trace', arguments: { pid: 'missing-pid' } }), null)

  for (let n = 0; n < 32 && p.status === 'yielded'; n++) {
    p = present(await stepProc(app, { pid: 'bisect-proc', proc: p as ProcRecord, attest: true }))
  }
  assert.equal(p.status, 'exited')

  const endTrace = present(await app.query<ProcTraceSnapshot>('procs', { query: 'trace', arguments: { pid: 'bisect-proc' } }))
  assert.equal(endTrace.format, 'chronolog-proc-trace/v1')
  assert.equal(endTrace.pid, 'bisect-proc')
  assert.equal(endTrace.status, 'exited')
  assert.equal(endTrace.stepIndex, p.step)
  assert.ok(endTrace.stepIndex > midTrace.stepIndex)
  assert.ok(endTrace.fuelUsed > midTrace.fuelUsed)
  assert.equal(endTrace.fuelUsed, Number(p.fuelUsed))
  assert.ok(typeof endTrace.checkpointRoot === 'string' && endTrace.checkpointRoot.length > 0)

  const endTraces = await app.query<Record<string, ProcTraceSnapshot>>('procs', { query: 'traces', arguments: {} })
  assert.deepEqual(endTraces['bisect-proc'], endTrace)

  // Trusting and executing replicas produce identical trace snapshots.
  for (const policy of [
    { mode: 'execute' },
    { mode: 'trust', trustedSigners: '*', threshold: 1 },
  ] as NonNullable<DeriveOptions['policy']>[]) {
    const replica = await open({ policy })
    t.after(() => replica.close())
    await replica.caughtUp()
    assert.deepEqual(await replica.query('procs', { query: 'trace', arguments: { pid: 'bisect-proc' } }), endTrace)
    assert.deepEqual(await replica.query('procs', { query: 'traces', arguments: {} }), endTraces)
  }
})

test('verifyRelease enforces mandatory property-refuted rejection and verifiable build trust gates', () => {
  const pub = createLogIdentity()
  const b1 = createLogIdentity()
  const validVk = 'b'.repeat(64)
  const validProofRef = `cas:sha256-${'c'.repeat(64)}`
  const validEnvRoot = `cas:sha256-${'d'.repeat(64)}`
  const otherEnvRoot = `cas:sha256-${'e'.repeat(64)}`
  const drvRef = `cas:sha256-${'f'.repeat(64)}`

  const baseRelease: RegistryEntry = {
    name: 'ledger-tool',
    version: '1.0.0',
    pkgRef: `cas:sha256-${'1'.repeat(64)}`,
    publisher: principalOf(pub.publicKeyHex),
    runtime: 'wasi-proc-v3',
    drvRef,
    attestations: [{ kind: 'build', signer: b1.publicKeyHex, drvRef, runtime: 'wasi-proc-v3' }],
  }
  const baseTrust = { publishers: [pub.publicKeyHex], builders: [b1.publicKeyHex], quorum: 1 }

  // Existing behavior remains 100% compatible when new gates are omitted.
  assert.deepEqual(verifyRelease(baseRelease, baseTrust), {
    ok: true,
    reason: null,
    builders: [b1.publicKeyHex],
  })

  // Mandatory safety: propertyVerdict === 'refuted' is ALWAYS rejected even without requirePassingPropertyCheck!
  assert.deepEqual(verifyRelease({ ...baseRelease, propertyVerdict: 'refuted' }, baseTrust), {
    ok: false,
    reason: 'property-refuted',
    builders: [],
  })

  // requirePassingPropertyCheck rejects missing or inconclusive verdicts, accepts passed-bounded.
  assert.equal(verifyRelease(baseRelease, { ...baseTrust, requirePassingPropertyCheck: true }).reason, 'property-unverified')
  assert.equal(verifyRelease({ ...baseRelease, propertyVerdict: 'inconclusive' }, { ...baseTrust, requirePassingPropertyCheck: true }).reason, 'property-unverified')
  assert.equal(verifyRelease({ ...baseRelease, propertyVerdict: 'passed-bounded' }, { ...baseTrust, requirePassingPropertyCheck: true }).ok, true)

  // requireSp1Vk requires a 64-hex SP1 verification key hash.
  assert.equal(verifyRelease(baseRelease, { ...baseTrust, requireSp1Vk: true }).reason, 'missing-sp1-vk')
  assert.equal(verifyRelease({ ...baseRelease, sp1VkHash: 'not-hex' }, { ...baseTrust, requireSp1Vk: true }).reason, 'missing-sp1-vk')
  assert.equal(verifyRelease({ ...baseRelease, sp1VkHash: validVk }, { ...baseTrust, requireSp1Vk: true }).ok, true)

  // requireCompileProof requires a valid cas:sha256-<64-hex> compile proof reference.
  assert.equal(verifyRelease(baseRelease, { ...baseTrust, requireCompileProof: true }).reason, 'missing-compile-proof')
  assert.equal(verifyRelease({ ...baseRelease, compileProofRef: 'sha256-invalid' }, { ...baseTrust, requireCompileProof: true }).reason, 'missing-compile-proof')
  assert.equal(verifyRelease({ ...baseRelease, compileProofRef: validProofRef }, { ...baseTrust, requireCompileProof: true }).ok, true)

  // allowedEnvRoots requires release.envRoot to be present and in the allowlist.
  assert.equal(verifyRelease(baseRelease, { ...baseTrust, allowedEnvRoots: [validEnvRoot] }).reason, 'untrusted-env-root')
  assert.equal(verifyRelease({ ...baseRelease, envRoot: otherEnvRoot }, { ...baseTrust, allowedEnvRoots: [validEnvRoot] }).reason, 'untrusted-env-root')
  assert.equal(verifyRelease({ ...baseRelease, envRoot: validEnvRoot }, { ...baseTrust, allowedEnvRoots: [validEnvRoot] }).ok, true)

  // All verifiable build gates enabled together succeed when every requirement is satisfied.
  const fullRelease: RegistryEntry = {
    ...baseRelease,
    propertyVerdict: 'passed-bounded',
    sp1VkHash: validVk,
    compileProofRef: validProofRef,
    envRoot: validEnvRoot,
  }
  assert.deepEqual(
    verifyRelease(fullRelease, {
      ...baseTrust,
      requirePassingPropertyCheck: true,
      requireSp1Vk: true,
      requireCompileProof: true,
      allowedEnvRoots: [validEnvRoot],
    }),
    { ok: true, reason: null, builders: [b1.publicKeyHex] },
  )
})

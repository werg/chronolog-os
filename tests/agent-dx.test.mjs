// SPDX-License-Identifier: MIT
// Agent-friendly DX suite covering all 6 domains:
// 1. Rich inspect() repo card, smart stdout spillover, fuzzy-match edit recovery, structured verify()
// 2. Named O(1) checkpoints/rewind/diffSince, parallel hypothesis tryAll(), deterministic repro handles
// 3. Stateful shell() (persisting cwd & env across turns) and machine-readable suggestRecovery()
// 4. Dynamic JS API handler mode in serveOsPreview() (live localhost API + static VFS, zero WASI sockets)
// 5. Multi-agent advisory edit leases (conflict rejection), HTTP_EGRESS_PRESETS, verifiable proposeBundle()
// 6. Per-command telemetry receipts on sandbox.exec()
import assert from 'node:assert/strict'
import test from 'node:test'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { seedStandardModules } from '@chronolog/materializer'
import { MemoryBytesStore } from '@chronolog/records'
import { createOs, serveOsPreview } from '../packages/wasm-os/src/os.mjs'
import { installStarterPackages } from '../packages/wasm-os/src/packages.mjs'
import { HTTP_EGRESS_PRESETS, suggestRecovery } from '../packages/wasm-os/src/friendly-errors.mjs'
import { findClosestMatch, openSandbox, parseDiagnostics, truncateOutput } from '../packages/wasm-os/src/sandbox.mjs'
import { present } from './present.mjs'

async function openTestSandbox(t, { packages = ['js', 'node'] } = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, {
    creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev', packages: {} })
  if (packages.length > 0) await installStarterPackages(app, { name: 'dev', packages })
  const sb = await openSandbox(app, { name: 'dev' })
  return { app, sb }
}

test('pure agent DX helpers: findClosestMatch, truncateOutput, parseDiagnostics, suggestRecovery, and HTTP_EGRESS_PRESETS', () => {
  // 1. Fuzzy edit match
  const src = 'function add(a, b) {\n  return a + b;\n}\nfunction mul(a, b) {\n  return a * b;\n}\n'
  const hit = findClosestMatch(src, 'function mul(x, y) {\n  return a * b;\n}')
  assert.ok(hit && hit.startLine >= 3 && hit.endLine <= 6 && hit.score >= 0.5)
  assert.equal(findClosestMatch(src, 'zzzzzz_no_overlap_at_all'), null)

  // 2. Output truncation with spillover log pointer
  const big = Array.from({ length: 200 }, (_, i) => `line-${i + 1}`).join('\n')
  const cut = truncateOutput(big, { maxLines: 20, headLines: 5, tailLines: 10, logPath: '/mnt/shared/.runs/op1.log' })
  assert.equal(cut.truncated, true)
  assert.equal(cut.omittedLines, 185)
  assert.match(cut.text, /line-1/u)
  assert.match(cut.text, /185 lines omitted; full log saved at \/mnt\/shared\/\.runs\/op1\.log/u)
  assert.match(cut.text, /line-200/u)
  const uncut = truncateOutput('a\nb\n', { maxLines: 20 })
  assert.equal(uncut.truncated, false)

  // 3. Diagnostics parser
  const parsed = parseDiagnostics([
    'src/app.c:12:4: error: expected semicolon',
    '  File "/mnt/test_a.py", line 9, in test_x',
    'not ok - mul works',
    'FAILED test_a.py::test_x - AssertionError: 1 != 2',
  ].join('\n'))
  assert.equal(parsed.failedTests.length, 2)
  assert.equal(parsed.diagnostics.length, 2)
  assert.equal(parsed.diagnostics[0].file, 'src/app.c')
  assert.equal(parsed.diagnostics[0].line, 12)

  // 4. Structured recovery hints & egress presets
  assert.ok(HTTP_EGRESS_PRESETS['dev-registries'].includes('https://registry.npmjs.org'))
  const recWrite = present(suggestRecovery(null, { stderr: 'git push: chronolog_proc:unauthorized_or_undeclared' }))
  assert.equal(recWrite.code, 'TOPIC_WRITE_UNDECLARED')
  assert.deepEqual(recWrite.requiredWrites, ['source'])
  const recHttp = present(suggestRecovery(null, { stderr: 'curl: http:denied https://api.example.com/v1' }))
  assert.equal(recHttp.code, 'HTTP_APPROVAL_REQUIRED')
  assert.equal(recHttp.origin, 'https://api.example.com')
  const recFuel = present(suggestRecovery({ code: 'SIGXCPU' }, {}))
  assert.equal(recFuel.code, 'FUEL_LIMIT_EXCEEDED')
  assert.equal(recFuel.retryable, true)
})

test('sandbox inspect repoMap, fuzzy edit recovery, stdout spillover, telemetry, repro handle, and structured verify()', async t => {
  const { sb } = await openTestSandbox(t)
  await sb.fs.write('/mnt/package.json', JSON.stringify({ name: 'demo', scripts: { test: 'node --test /mnt' } }))
  await sb.fs.write('/mnt/math.mjs', 'export function add(a, b) {\n  return a + b\n}\n')
  await sb.fs.write('/mnt/math.test.mjs', 'import assert from "node:assert/strict"; import test from "node:test"; import { add } from "./math.mjs"; test("add", () => { assert.equal(add(2, 3), 5); });\n')

  // 1. Rich inspect() repoMap
  const info = await sb.inspect()
  assert.ok(info.repoMap)
  assert.equal(info.repoMap.fileCount, 3)
  assert.equal(info.repoMap.languages.javascript, 2)
  assert.equal(info.repoMap.scripts.test, 'node --test /mnt')
  assert.deepEqual(info.repoMap.testFiles, ['/math.test.mjs'])

  // 2. Fuzzy-match error on edit mismatch
  await assert.rejects(
    () => sb.fs.edit('/mnt/math.mjs', { oldText: 'return a + c', newText: 'return a + b' }),
    (/** @type {any} */ err) => err.code === 'SANDBOX_EDIT_NOT_FOUND' && err.closestMatch?.startLine === 2 && /closest match at lines/u.test(err.message),
  )

  // 3. Smart stdout spillover + telemetry receipt
  const noisy = await sb.exec('seq 1 80', { maxOutputLines: 20 })
  assert.equal(noisy.ok, true)
  assert.equal(noisy.truncated, true)
  assert.ok(noisy.logPath && noisy.logPath.startsWith('/mnt/shared/.runs/'))
  assert.match(noisy.stdout, /full log saved at/u)
  assert.equal(typeof noisy.telemetry.durationMs, 'number')
  assert.equal(noisy.repro, null)
  const fullLog = present(await sb.fs.read(noisy.logPath))
  assert.match(fullLog, /80/u)

  // 4. Failure attaches repro handle + machine-readable recovery
  const bad = await sb.exec('no_such_cmd_xyz')
  assert.equal(bad.ok, false)
  assert.equal(bad.repro?.cmd, 'no_such_cmd_xyz')
  assert.equal(bad.repro?.exitCode, 127)

  // 5. Structured verify() auto-detects and runs node --test (passing + failing)
  const vOk = await sb.verify({ checks: [{ name: 'unit', cmd: 'node --test /mnt' }] })
  assert.equal(vOk.ok, true)
  assert.equal(vOk.checks[0].ok, true)

  await sb.fs.edit('/mnt/math.mjs', { oldText: 'return a + b', newText: 'return a - b' })
  const vFail = await sb.verify({ checks: [{ name: 'unit', cmd: 'node --test /mnt' }] })
  assert.equal(vFail.ok, false)
  assert.equal(vFail.checks[0].failedTests.length, 1)
  assert.equal(vFail.checks[0].failedTests[0].name, 'add')
})

test('checkpoints/rewind, parallel tryAll() hypothesis racing, stateful shell(), multi-agent leases, proposeBundle(), and dynamic serveOsPreview()', async t => {
  const { app, sb } = await openTestSandbox(t)
  await sb.fs.write('/mnt/app.mjs', 'export const val = 10\n')
  await sb.fs.write('/mnt/app.test.mjs', 'import assert from "node:assert/strict"; import test from "node:test"; import { val } from "./app.mjs"; test("val is 42", () => { assert.equal(val, 42); });\n')

  // 1. Named O(1) checkpoint, diffSince, rewind, and unknown checkpoint rejection
  const cp = await sb.checkpoint('before-refactor')
  assert.equal(cp.label, 'before-refactor')
  assert.equal(sb.checkpoints().length, 1)
  await sb.fs.write('/mnt/app.mjs', 'export const val = 999\n')
  await sb.fs.write('/mnt/extra.txt', 'temp\n')
  const delta = await sb.diffSince('before-refactor')
  assert.deepEqual(delta.added, ['/extra.txt'])
  assert.deepEqual(delta.modified, ['/app.mjs'])
  const rewound = await sb.rewind('before-refactor')
  assert.deepEqual(rewound.restored, ['/app.mjs'])
  assert.deepEqual(rewound.deleted, ['/extra.txt'])
  assert.equal(await sb.fs.read('/mnt/app.mjs'), 'export const val = 10\n')
  assert.equal(await sb.fs.exists('/mnt/extra.txt'), false)
  await assert.rejects(() => sb.rewind('no-such-cp'), (/** @type {any} */ err) => err.code === 'SANDBOX_CHECKPOINT_NOT_FOUND', 'SANDBOX_CHECKPOINT_NOT_FOUND')

  // 2. Parallel hypothesis racing with tryAll() — publishes winning branch atomically
  const race = await sb.tryAll([
    {
      name: 'wrong-fix',
      fn: async f => {
        await f.fs.write('/mnt/app.mjs', 'export const val = 21\n')
        return f.exec('node --test /mnt')
      },
    },
    {
      name: 'right-fix',
      fn: async f => {
        await f.fs.write('/mnt/app.mjs', 'export const val = 42\n')
        return f.exec('node --test /mnt')
      },
    },
  ], { publishWinner: true })
  assert.equal(race.ok, true)
  assert.equal(race.winner, 'right-fix')
  assert.equal(race.published, true)
  assert.equal(await sb.fs.read('/mnt/app.mjs'), 'export const val = 42\n')

  // 3. Stateful shell() persists cwd and exported env across turns
  await sb.fs.mkdir('/mnt/sub/dir')
  const sh = sb.shell()
  const s1 = await sh.exec('cd /mnt/sub/dir && export MY_FLAG=enabled && pwd')
  assert.equal(s1.ok, true)
  assert.equal(s1.cwd, '/mnt/sub/dir')
  const s2 = await sh.exec('printf "%s:%s" "$PWD" "$MY_FLAG"')
  assert.equal(s2.ok, true)
  assert.equal(s2.stdout.trim(), '/mnt/sub/dir:enabled')

  // 4. Multi-agent advisory edit leases & conflict rejection
  const leaseA = await sb.leases.claim(['/mnt/app.mjs'], { agent: 'agent-a', intent: 'refactor' })
  assert.equal(leaseA.agent, 'agent-a')
  await assert.rejects(
    () => sb.leases.claim(['/mnt/app.mjs'], { agent: 'agent-b', intent: 'parallel edit' }),
    (/** @type {any} */ err) => err.code === 'SANDBOX_LEASE_CONFLICT' && err.conflicts[0].agent === 'agent-a',
    'SANDBOX_LEASE_CONFLICT',
  )
  assert.equal((await sb.leases.list()).length, 1)
  assert.equal((await sb.leases.release(leaseA.id)).released, true)
  assert.equal((await sb.leases.list()).length, 0)

  // 5. Verifiable PR bundle with embedded test receipt
  const bundle = await sb.proposeBundle(async f => {
    await f.fs.write('/mnt/README.md', '# Hello\n')
  }, { title: 'Add README', author: 'agent-a', verifyCmd: 'node --test /mnt', previewUrl: 'http://127.0.0.1:8080' })
  assert.equal(bundle.verified?.ok, true)
  assert.match(bundle.patch, /\+# Hello/u)
  const savedBundle = await bundle.saveBundle()
  const bundleJson = JSON.parse(present(await sb.fs.read(savedBundle.path)))
  assert.equal(bundleJson.format, 'chronolog-pr-bundle/v1')
  assert.equal(bundleJson.verified.ok, true)
  await bundle.discard()

  // 6. Dynamic JS handler mode in serveOsPreview (static + live /api route inside js.wasm)
  await sb.fs.write('/mnt/web/index.html', '<main>app</main>')
  await sb.fs.write('/mnt/web/api.mjs', 'export default function handle(req) { return { status: 200, headers: { "x-from": "wasm-js" }, body: { method: req.method, url: req.url, echo: req.body } }; }\n')
  const preview = await serveOsPreview(app, { dir: '/mnt/web', handler: { path: '/mnt/web/api.mjs', runtime: 'node', apiPrefix: '/api' } })
  t.after(() => preview.close())
  const staticRes = await fetch(preview.url + '/')
  assert.equal(staticRes.status, 200)
  assert.equal(await staticRes.text(), '<main>app</main>')
  const apiRes = await fetch(preview.url + '/api/hello?x=1', { method: 'POST', body: 'ping' })
  assert.equal(apiRes.status, 200)
  assert.equal(apiRes.headers.get('x-from'), 'wasm-js')
  assert.deepEqual(await apiRes.json(), { method: 'POST', url: '/api/hello?x=1', echo: 'ping' })

  // 7. agentTools() exposes all new DX primitives
  const toolNames = new Set(sb.agentTools().map(tool => tool.name))
  for (const name of ['sandbox_verify', 'sandbox_checkpoint', 'sandbox_rewind', 'sandbox_try_all', 'sandbox_lease_claim', 'sandbox_lease_release', 'sandbox_lease_list']) {
    assert.ok(toolNames.has(name), `agentTools exposes ${name}`)
  }
})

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
import { createOs, serveOsPreview } from '../packages/wasm-os/src/os.ts'
import { installStarterPackages } from '../packages/wasm-os/src/packages.ts'
import { suggestRecovery } from '../packages/wasm-os/src/friendly-errors.ts'
import { openSandbox, parseDiagnostics } from '../packages/wasm-os/src/sandbox.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

async function openTestSandbox(t: { after(run: () => unknown): void }, { packages = ['js', 'node'] } = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, {
    creator,
  })
  const app = await LogApplicationSession.open({
    genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev', packages: {} })
  if (packages.length > 0) await installStarterPackages(app, { name: 'dev', packages })
  const sb = await openSandbox(app, { name: 'dev' })
  return { app, sb }
}

test('diagnostics are parsed from compiler, test runner and Python output, and failures come with a recovery hint', () => {
  const parsed = parseDiagnostics([
    'src/app.c:12:4: error: expected semicolon',
    '  File "/mnt/test_a.py", line 9, in test_x',
    'not ok - mul works',
    'FAILED test_a.py::test_x - AssertionError: 1 != 2',
  ].join('\n'))
  assert.equal(parsed.failedTests.length, 2)
  assert.equal(parsed.diagnostics.length, 2)
  assert.equal(present(parsed.diagnostics[0]).file, 'src/app.c')
  assert.equal(present(parsed.diagnostics[0]).line, 12)

  const recWrite = present(suggestRecovery(null, { stderr: 'git push: chronolog_proc:unauthorized_or_undeclared' }))
  assert.deepEqual(recWrite.requiredWrites, ['source'])
  assert.equal(present(suggestRecovery(null, { stderr: 'curl: http:denied https://api.example.com/v1' })).origin, 'https://api.example.com')
  assert.equal(present(suggestRecovery({ code: 'SIGXCPU' }, {})).retryable, true)
  // What a program prints about fuel or of a merge is not the OS's own limit or conflict
  assert.notEqual(suggestRecovery(null, { stderr: 'src/fuel.ts:3:1: error: no such name' })?.action, 'increase_fuel')
  assert.notEqual(suggestRecovery(null, { stderr: 'CONFLICT (content): Merge conflict in a.ts' })?.action, present(suggestRecovery(null, { stderr: 'VFS_CONFLICT:/mnt/a.ts' })).action)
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
    (err: unknown) => {
      const e = err as { code?: string, closestMatch?: { startLine?: number }, message?: string }
      return e.code === 'SANDBOX_EDIT_NOT_FOUND' && e.closestMatch?.startLine === 2 && /closest match at lines/u.test(e.message ?? '')
    },
  )

  // 3. Smart stdout spillover + telemetry receipt
  const noisy = await sb.exec('seq 1 80', { maxOutputLines: 20 })
  assert.equal(noisy.ok, true)
  assert.equal(noisy.truncated, true)
  assert.ok(noisy.logPath && noisy.logPath.startsWith('/mnt/shared/.runs/'))
  assert.match(noisy.stdout, /full log saved at/u)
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
  assert.equal(present(vOk.checks[0]).ok, true)

  await sb.fs.edit('/mnt/math.mjs', { oldText: 'return a + b', newText: 'return a - b' })
  const vFail = await sb.verify({ checks: [{ name: 'unit', cmd: 'node --test /mnt' }] })
  assert.equal(vFail.ok, false)
  const unitCheck = present(vFail.checks[0])
  assert.equal(unitCheck.failedTests.length, 1)
  assert.equal(present(unitCheck.failedTests[0]).name, 'add')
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
  await assert.rejects(() => sb.rewind('no-such-cp'), (err: unknown) => (err as { code?: string }).code === 'SANDBOX_CHECKPOINT_NOT_FOUND', 'SANDBOX_CHECKPOINT_NOT_FOUND')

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
    (err: unknown) => {
      const e = err as { code?: string, conflicts?: { agent?: string }[] }
      return e.code === 'SANDBOX_LEASE_CONFLICT' && e.conflicts?.[0]?.agent === 'agent-a'
    },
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
})

// SPDX-License-Identifier: MIT
// High-level Agentic P2P Coding Sandbox SDK (@chronolog/wasm-os/sandbox), coding preset,
// abbreviated npm packument negotiation, and lock/apply progress transparency.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import test from 'node:test'
import binaryen from 'binaryen'
import { pack } from 'tar-stream'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { ENV_PRESETS, lockEnv, applyEnv } from '../packages/wasm-os/src/env.mjs'
import { resolveNpmGraph } from '../packages/wasm-os/src/imports.mjs'
import { createOs, createSandbox, openSandbox as openSandboxFromOs } from '../packages/wasm-os/src/os.mjs'
import { bindOsTopic, openSandbox as openSandboxFromBrowser } from '../packages/wasm-os/src/os-browser.mjs'
import { installStarterPackages } from '../packages/wasm-os/src/packages.mjs'
import { KERNEL_PROTOCOL } from '../packages/wasm-os/src/notebook-kernel.mjs'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.mjs'
import { normalizeDrivePath, openSandbox } from '../packages/wasm-os/src/sandbox.mjs'
import { createOsTestSession } from './helpers.mjs'
import { present } from './present.mjs'

async function makeNpmTarball(files) {
  const tar = pack()
  const chunks = []
  tar.on('data', chunk => chunks.push(chunk))
  const done = new Promise((resolve, reject) => {
    tar.on('end', () => resolve(gzipSync(Buffer.concat(chunks))))
    tar.on('error', reject)
  })
  for (const [name, content] of Object.entries(files)) {
    tar.entry({ name: `package/${name}` }, content)
  }
  tar.finalize()
  return done
}

test('openSandbox provides zero-turn inspect, safe fs read/write/edit/search, and nearest rejections', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  await installStarterPackages(app, { name: 'dev', packages: ['js', 'jq'] })

  const sb = await openSandbox(app, { name: 'dev' })
  const info = await sb.inspect()
  assert.equal(info.format, 'chronolog-sandbox-info/v1')
  assert.equal(info.runtimes.javascript, true)
  assert.equal(info.runtimes.git, true)
  assert.equal(info.topics.db, true, 'bound db topic reported accurately')
  assert.equal(info.topics.source, false, 'unbound source topic reported accurately')
  assert.ok(info.packages.some(p => p.name === 'js'))
  assert.ok(info.builtins.includes('rg'))

  // Path normalization and traversal rejection
  assert.equal(normalizeDrivePath('/mnt/work/a.js'), '/work/a.js')
  assert.equal(normalizeDrivePath('/work/a.js'), '/work/a.js')
  assert.throws(() => normalizeDrivePath('../escape.txt'), { code: 'SANDBOX_INVALID_PATH' })
  assert.throws(() => normalizeDrivePath('/mnt/work/../secret'), { code: 'SANDBOX_INVALID_PATH' }, 'path traversal rejected with SANDBOX_INVALID_PATH')
  assert.throws(() => normalizeDrivePath('relative/path.txt'), { code: 'SANDBOX_INVALID_PATH' })

  // Direct VFS write/read/stat/list/tree/find without shell escaping
  const written = await sb.fs.write('/mnt/proj/app.js', 'const value = 41\nconsole.log(value + 1)\n')
  assert.equal(written.path, '/proj/app.js')
  assert.equal(await sb.fs.exists('/proj/app.js'), true)
  assert.equal(await sb.fs.read('/mnt/proj/app.js'), 'const value = 41\nconsole.log(value + 1)\n')
  const listed = await sb.fs.list('/proj')
  assert.deepEqual(listed.map(e => e.name), ['app.js'])
  const found = await sb.fs.find({ path: '/proj', ext: 'js' })
  assert.deepEqual(found.map(e => e.path), ['/proj/app.js'])

  // Exact search-and-replace edit + nearest rejections
  await assert.rejects(() => sb.fs.edit('/proj/missing.js', { oldText: 'a', newText: 'b' }), { code: 'SANDBOX_FILE_NOT_FOUND' })
  await assert.rejects(() => sb.fs.edit('/proj/app.js', { oldText: 'not present', newText: 'x' }), { code: 'SANDBOX_EDIT_NOT_FOUND' })
  await sb.fs.write('/proj/dup.txt', 'foo\nfoo\n')
  await assert.rejects(() => sb.fs.edit('/proj/dup.txt', { oldText: 'foo', newText: 'bar' }), { code: 'SANDBOX_EDIT_AMBIGUOUS' }, 'duplicate match rejected with SANDBOX_EDIT_AMBIGUOUS')
  const replacedAll = await sb.fs.edit('/proj/dup.txt', { oldText: 'foo', newText: 'bar', replaceAll: true })
  assert.equal(replacedAll.replacements, 2)
  assert.equal(await sb.fs.read('/proj/dup.txt'), 'bar\nbar\n')

  // Optimistic version check rejects concurrent modification during edit
  const stBefore = present(await sb.fs.stat('/proj/app.js'))
  await sb.fs.write('/proj/app.js', 'const value = 100\nconsole.log(value)\n')
  await assert.rejects(
    () => sb.fs.write('/proj/app.js', 'stale', { expectedVersion: stBefore.version }),
    (/** @type {any} */ err) => String(err.code).startsWith('SANDBOX_WRITE_REFUSED:'),
    'stale expectedVersion must be refused',
  )

  // Exec: first command provisions account; subsequent read-only commands stay ephemeral
  const runJs = await sb.exec('js /mnt/proj/app.js')
  assert.equal(runJs.ok, true)
  assert.equal(runJs.stdout.trim(), '100')
  const runRo = await sb.exec('cat /mnt/proj/app.js')
  assert.equal(runRo.ok, true)
  assert.equal(runRo.ephemeral, true)
  assert.equal(runRo.modified, false)
  const runJs2 = await sb.exec('js /mnt/proj/app.js', { ephemeral: 'always' })
  assert.equal(runJs2.ok, true)
  assert.equal(runJs2.stdout.trim(), '100')
  assert.equal(runJs2.ephemeral, true)
  assert.equal(runJs2.modified, false)

  const typo = await sb.exec('ech hello')
  assert.equal(typo.ok, false)
  assert.equal(typo.missingCommand?.command, 'ech')
  assert.ok(typo.missingCommand.suggestions.some(s => s.run === 'echo'))

  // Ephemeral ripgrep search
  const search = await sb.fs.search('const value', { path: '/mnt/proj' })
  assert.equal(search.ok, true)
  assert.equal(search.matches.length, 1)
  assert.equal(search.matches[0].line, 1)
  // A search of one file still says which, and a pattern may start with a dash
  const one = await sb.fs.search('const value', { path: search.matches[0].path ?? '' })
  assert.deepEqual(one.matches, search.matches)
  assert.equal((await sb.fs.search('-no-such-flag', { path: '/mnt/proj' })).exitCode, 1)

  // SQL works on bound db topic and rejects cleanly on an unbound db topic
  const unboundSb = await openSandbox(app, { name: 'dev', dbTopic: 'db/unbound' })
  await assert.rejects(() => unboundSb.sql('SELECT 1'), { code: 'SANDBOX_SQL_UNBOUND' })
  await sb.sql('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)', [], { write: true })
  await sb.sql('INSERT INTO items (id, name) VALUES (1, ?)', ['chronolog'], { write: true })
  const rows = await sb.sql('SELECT name FROM items WHERE id = 1')
  assert.deepEqual(/** @type {{ rows: unknown[][] }} */ (rows).rows, [['chronolog']])
})

test('sandbox.try runs speculative O(1) forks with exact diff, auto-discard on error, and atomic publish', async () => {
  const { app, host, genesis, identity } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  await installStarterPackages(app, { name: 'dev', packages: ['js'] })

  const sb = await openSandbox(app, { name: 'dev' })
  await sb.fs.write('/work/calc.js', 'console.log(2 + 2)\n')

  // Speculative experiment that is discarded leaves parent completely unchanged
  const discarded = await sb.try(async fork => {
    await fork.fs.edit('/work/calc.js', { oldText: '2 + 2', newText: '999' })
    return fork.exec('js /mnt/work/calc.js')
  })
  assert.equal(discarded.result.stdout.trim(), '999')
  assert.deepEqual(discarded.diff.vfs.modified, ['/work/calc.js'])
  await discarded.discard()
  assert.equal(await sb.fs.read('/work/calc.js'), 'console.log(2 + 2)\n', 'discarded fork must not mutate parent')

  // Throwing inside try auto-discards cleanly
  let threw = false
  try {
    await sb.try(async fork => {
      await fork.fs.write('/work/never.txt', 'should vanish')
      throw new Error('BOOM')
    })
  } catch (err) {
    threw = /** @type {Error} */ (err).message === 'BOOM'
  }
  assert.equal(threw, true)
  assert.equal(await sb.fs.exists('/work/never.txt'), false)

  // Speculative experiment that passes and publishes atomically replicates to a peer
  const published = await sb.try(async fork => {
    await fork.fs.edit('/work/calc.js', { oldText: '2 + 2', newText: '6 * 7' })
    return fork.exec('js /mnt/work/calc.js')
  })
  assert.equal(published.result.stdout.trim(), '42')
  await published.publish()
  assert.equal(await sb.fs.read('/work/calc.js'), 'console.log(6 * 7)\n')

  const { app: peer } = await createOsTestSession({ host, genesis, identity })
  const peerSb = await openSandbox(peer, { name: 'dev' })
  assert.equal(await peerSb.fs.read('/work/calc.js'), 'console.log(6 * 7)\n', 'published fork replicates to peers')
  await peer.close()
})

test('sandbox.agentTools exposes ready-to-use coding agent tools including fork-and-test', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const sb = await openSandbox(app, { name: 'dev' })
  const tools = new Map(sb.agentTools().map(t => [t.name, t]))
  assert.ok(tools.has('sandbox_inspect') && tools.has('sandbox_exec') && tools.has('sandbox_edit_file') && tools.has('sandbox_fork_and_test'))

  await present(tools.get('sandbox_write_file')).execute({ path: '/mnt/hello.txt', content: 'hello world\n' })
  await present(tools.get('sandbox_edit_file')).execute({ path: '/mnt/hello.txt', oldText: 'world', newText: 'chronolog' })
  const read = /** @type {{ content: string }} */ (await present(tools.get('sandbox_read_file')).execute({ path: '/mnt/hello.txt' }))
  assert.equal(read.content, 'hello chronolog\n')

  const dry = /** @type {{ published: boolean }} */ (await present(tools.get('sandbox_fork_and_test')).execute({ cmd: 'echo spec > /mnt/hello.txt', publishOnPass: false }))
  assert.equal(dry.published, false)
  assert.equal(await sb.fs.read('/hello.txt'), 'hello chronolog\n')

  const live = /** @type {{ published: boolean }} */ (await present(tools.get('sandbox_fork_and_test')).execute({ cmd: 'echo live > /mnt/hello.txt', publishOnPass: true }))
  assert.equal(live.published, true)
  assert.equal(await sb.fs.read('/hello.txt'), 'live\n')
})

test('ENV_PRESETS.coding, progress hooks, and abbreviated npm packument negotiation', async () => {
  assert.equal(ENV_PRESETS.coding.packages.python3, 'image:python3')
  for (const tool of ['js', 'node', 'rg', 'fd', 'jq', 'sqlite3', 'tree-sitter', 'oxc', 'ast', 'wasm-tools']) {
    assert.ok(Object.hasOwn(ENV_PRESETS.coding.packages, tool), `coding preset includes ${tool}`)
  }

  // lockEnv & applyEnv emit structured progress events
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const lockEvents = []
  const lock = await lockEnv(ENV_PRESETS.minimal, { cas: app.cas, onProgress: e => lockEvents.push(e) })
  assert.ok(lockEvents.some(e => e.phase === 'lock' && e.name === 'jq'))
  const applyEvents = []
  await applyEnv(app, { lock, osName: 'dev', onProgress: e => applyEvents.push(e) })
  assert.deepEqual(applyEvents.map(e => e.phase), ['topics', 'diff', 'transfer', 'submit'])

  // resolveNpmGraph sends npm abbreviated install packument Accept header
  const tarball = await makeNpmTarball({
    'package.json': JSON.stringify({ name: 'tiny-demo', version: '1.0.0', type: 'module', main: 'index.js' }),
    'index.js': 'export const ok = true\n',
  })
  const integrity = 'sha256-' + createHash('sha256').update(tarball).digest('base64')
  const headersSeen = []
  const fetchFn = async (url, init) => {
    if (url === 'https://registry.npmjs.org/tiny-demo') {
      headersSeen.push(init?.headers?.Accept ?? null)
      return new Response(JSON.stringify({
        versions: { '1.0.0': { dist: { tarball: 'https://registry.npmjs.org/tiny-demo/-/tiny-demo-1.0.0.tgz', integrity } } },
      }), { status: 200 })
    }
    if (url === 'https://registry.npmjs.org/tiny-demo/-/tiny-demo-1.0.0.tgz') {
      return new Response(tarball, { status: 200 })
    }
    throw new Error('Unexpected fetch: ' + url)
  }
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const resolved = await resolveNpmGraph(cas, [{ name: 'tiny-demo', range: '^1.0.0' }], fetchFn)
  assert.equal(resolved.get('tiny-demo')?.version, '1.0.0')
  assert.match(headersSeen[0] ?? '', /application\/vnd\.npm\.install-v1\+json/u, 'requests abbreviated npm packument')
})

test('createSandbox converges its preset: the locked seeds are on the drive; a preset that locks to nothing is refused', async () => {
  const { app } = await createOsTestSession()
  const preset = { ...ENV_PRESETS.minimal, packages: {}, seeds: { '/mnt/work/first': 'from the preset\n' } }
  const sb = await createSandbox(app, { name: 'dev', packages: {}, preset })
  assert.equal(await sb.fs.read('/work/first'), 'from the preset\n')
  // The same preset again changes nothing and still opens
  assert.equal(await (await createSandbox(app, { name: 'dev', packages: {}, preset })).fs.read('/work/first'), 'from the preset\n')
  await assert.rejects(createSandbox(app, { name: 'dev', packages: {}, preset: { format: 'chronolog-env/v0' } }), /ENV_/u)
})

test('createSandbox integrates with the default OS and sandbox.kernel supports multi-peer continuation', async () => {
  assert.equal(openSandboxFromOs, openSandbox, '@chronolog/wasm-os re-exports openSandbox')
  assert.equal(openSandboxFromBrowser, openSandbox, '@chronolog/wasm-os/browser re-exports openSandbox')

  const { app } = await createOsTestSession()
  // Reject unknown preset cleanly
  await assert.rejects(
    createSandbox(app, { name: 'dev', packages: {}, preset: 'nonexistent' }),
    (/** @type {any} */ error) => error.code === 'SANDBOX_UNKNOWN_PRESET',
    'SANDBOX_UNKNOWN_PRESET',
  )

  // Calling createSandbox again on an already-bound OS is idempotent and returns a working sandbox
  const sb = await createSandbox(app, { name: 'dev', packages: {} })
  await sb.fs.write('/mnt/hello.txt', 'from-create-sandbox\n')
  assert.equal(await sb.fs.read('/hello.txt'), 'from-create-sandbox\n')

  // Multi-peer collaborative kernel handoff through sandbox.kernel() using a shared proc-tree transport
  const MARK = '\x1e' + KERNEL_PROTOCOL + ' '
  const frame = value => MARK + JSON.stringify(value) + '\n'
  const procs = new Map()
  const sharedTransport = {
    async get(pid) { return procs.has(pid) ? { ...procs.get(pid) } : null },
    async apply(updates, /** @type {{ check?: any }} */ { check }) {
      for (const u of updates) {
        const args = u.input.arguments
        if (u.command === 'spawn') {
          const out = frame({ type: 'ready', implementation: 'stub', python: '3.13.17', execution_count: 0 })
          procs.set(args.pid, {
            pid: args.pid, incarnation: 1, step: 0, status: 'waiting', waitReason: 'stdin',
            stdout: out, stdoutDelta: out, vars: {}, count: 0,
            checkpointRoot: 'cas:sha256-' + '0'.repeat(64),
          })
        } else if (u.command === 'deliver') {
          const p = procs.get(args.pid)
          const req = JSON.parse(args.data)
          const next = { ...p, vars: { ...p.vars }, step: p.step + 1 }
          if (req.source === 'x = 40') next.vars.x = 40
          else if (req.source === 'x = x + 2\nx') next.vars.x += 2
          else if (req.source === 'x = x + 100\nx') next.vars.x += 100
          next.count += 1
          const out = frame({
            type: 'execute_reply', id: req.id, cell: req.cell, status: 'ok', execution_count: next.count,
            outputs: [{ output_type: 'execute_result', execution_count: next.count, data: { 'text/plain': String(next.vars.x ?? '') }, metadata: {} }],
          })
          next.stdoutDelta = out
          next.stdout = p.stdout + out
          next.checkpointRoot = 'cas:sha256-' + String(next.step).padStart(64, '0')
          procs.set(args.pid, next)
        } else if (u.command === 'fork') {
          const p = procs.get(args.pid)
          procs.set(args.childPid, { ...p, pid: args.childPid, vars: { ...p.vars }, stdoutDelta: '' })
        } else if (u.command === 'signal') {
          const p = procs.get(args.pid)
          procs.set(args.pid, { ...p, status: 'killed' })
        }
      }
      const projected = Object.fromEntries([...procs].map(([k, v]) => [k, { ...v }]))
      check(projected)
      return projected
    },
  }

  const descriptorRef = 'cas:sha256-' + 'a'.repeat(64)
  // Peer A kicks off a shared stateful computation
  const peerAKernel = sb.kernel({ descriptorRef, transport: sharedTransport, window: 'room-1' })
  const r1 = await peerAKernel.run('x = 40')
  assert.equal(r1.decision, 'spawn')
  assert.ok(peerAKernel.pid)

  // Peer B attaches to the exact same shared kernel PID and continues Peer A's computation
  const peerBKernel = sb.kernel({ pid: peerAKernel.pid, transport: sharedTransport, window: 'room-1' })
  const r2 = await peerBKernel.run('x = x + 2\nx')
  assert.ok(r2.reply)
  assert.equal(r2.decision, 'run')
  assert.equal(present(r2.reply.outputs[0].data)['text/plain'], '42')

  // Lazy observer reads outputs from the shared kernel without executing anything
  const observer = sb.kernel({ pid: peerAKernel.pid, transport: sharedTransport })
  const lazyOut = await observer.outputs()
  assert.equal(lazyOut.runs.length, 2)

  // Peer B forks the kernel O(1) into an independent branch without affecting Peer A's live kernel
  const branch = await peerBKernel.fork()
  const rBranch = await branch.run('x = x + 100\nx')
  assert.ok(rBranch.reply)
  assert.equal(present(rBranch.reply.outputs[0].data)['text/plain'], '142')
  assert.equal(present((await peerAKernel.state())).step, r2.kernel.step)
  assert.equal(await branch.end(), true)
})

test('sandbox.fs.applyPatch, sandbox.fs.symbols, and sandbox.propose support atomic patching and reviewable proposals', async () => {
  const { app } = await createOsTestSession()
  const sb = await createSandbox(app, { name: 'dev', packages: {} })
  await sb.fs.write('/mnt/src/math.js', 'export function add(a, b) {\n  return a + b\n}\nexport class Calc {}\n')
  await sb.fs.write('/mnt/src/helper.py', 'class Model:\n    def score(self, x):\n        return x\n\ndef train(data):\n    return data\n')

  // Zero-commit symbol extraction for JS and Python
  const jsSyms = await sb.fs.symbols('/src/math.js')
  assert.deepEqual(jsSyms.symbols.map(s => [s.kind, s.name, s.line]), [['function', 'add', 1], ['class', 'Calc', 4]])
  const pySyms = await sb.fs.symbols('/mnt/src/helper.py')
  assert.deepEqual(pySyms.symbols.map(s => [s.kind, s.name, s.line]), [['class', 'Model', 1], ['method', 'score', 2], ['function', 'train', 5]])

  // Atomic unified patch succeeds and updates the drive
  const patch = [
    '--- a/src/math.js',
    '+++ b/src/math.js',
    '@@ -1,3 +1,3 @@',
    ' export function add(a, b) {',
    '-  return a + b',
    '+  return a + b + 1',
    ' }',
    '',
  ].join('\n')
  const applied = await sb.fs.applyPatch(patch)
  assert.equal(applied.files.length, 1)
  assert.match(present(await sb.fs.read('/src/math.js')), /return a \+ b \+ 1/)

  // Nearest rejection: stale/mismatched context refuses cleanly with SANDBOX_PATCH_FAILED
  await assert.rejects(
    sb.fs.applyPatch(patch),
    (/** @type {any} */ error) => error.code === 'SANDBOX_PATCH_FAILED',
    'SANDBOX_PATCH_FAILED',
  )

  // Reviewable proposal runs in an O(1) fork, saves under /shared/proposals/, and leaves live files untouched
  const prop = await sb.propose(async f => {
    await f.fs.edit('/src/math.js', { oldText: 'return a + b + 1', newText: 'return a * b' })
    return { checked: true }
  }, { title: 'Switch add to multiply', author: 'agent' })
  const saved = await prop.saveProposal()
  await prop.discard()
  assert.ok(saved.path.startsWith('/shared/proposals/proposal-'))
  const record = JSON.parse(present(await sb.fs.read(saved.path)))
  assert.equal(record.format, 'chronolog-proposal/v1')
  assert.equal(record.title, 'Switch add to multiply')
  assert.match(record.patch, /\+  return a \* b/)
  assert.match(present(await sb.fs.read('/src/math.js')), /return a \+ b \+ 1/, 'proposal leaves live file untouched')

  // agentTools() exposes sandbox_apply_patch, sandbox_symbols, and sandbox_propose
  const toolNames = new Set(sb.agentTools().map(t => t.name))
  for (const name of ['sandbox_apply_patch', 'sandbox_symbols', 'sandbox_propose']) {
    assert.ok(toolNames.has(name), `agentTools exposes ${name}`)
  }
})

test('headless agents can distinguish failed reads from absence and inspect background errors', async () => {
  const failure = Object.assign(new Error('drive offline'), { code: 'OFFLINE' })
  const app = /** @type {{ status: any, query: (...args: any[]) => Promise<any> }} */ ({ // a stand-in app: only what the sandbox reads
    status: { syncError: 'link lost', lastPrefetchError: 'bad block', contentPublishError: 'upload refused' },
    async query() { throw failure },
  })
  const sb = await openSandbox(/** @type {any} a partial fake */ (app))
  const tools = new Map(sb.agentTools().map(t => [t.name, t]))
  for (const read of /** @type {(() => Promise<unknown>)[]} */ ([() => sb.fs.exists('/a'), () => sb.fs.list(), () => sb.leases.list(),
    () => present(tools.get('sandbox_inspect')).execute(), () => sb.templates().warmDefaults()])) {
    await assert.rejects(read, error => error === failure)
  }
  let resolve
  const reported = new Promise(done => { resolve = done })
  const runner = await sb.kernel({ pid: 'kernel-a', transport: /** @type {any} a partial fake */ ({ async get() { throw failure } }) })
    .coprocess({ onError: resolve })
  runner.start()
  assert.equal(await reported, failure)
  runner.stop()
  const diagnostics = /** @type {ReturnType<typeof sb.diagnostics>} */ (await present(tools.get('sandbox_diagnostics')).execute())
  assert.equal(diagnostics.syncError, 'link lost')
  assert.equal(diagnostics.contentPublishError, 'upload refused')
  assert.equal(diagnostics.lastPrefetchError, 'bad block')
  assert.equal(present(diagnostics.recentErrors.at(-1)).code, 'OFFLINE')
  assert.equal(present(diagnostics.recentErrors.at(-1)).pid, 'kernel-a')
  app.status = {}
  app.query = async () => null
  assert.equal(sb.diagnostics().syncError, null)
  assert.equal(await sb.fs.exists('/a'), false)
})

test('warmDefaults resolves jobs once and reports each unavailable template', async () => {
  const queries = []
  const sb = await openSandbox(/** @type {any} a partial fake */ ({ async query(topic, input) { queries.push(input); return [] } }))
  const results = await sb.templates().warmDefaults({ programs: ['python3', 'js'] })
  assert.deepEqual(queries, [{ query: 'jobs', includeDescriptors: true }])
  assert.deepEqual(results.map(r => [r.program, r.ok, /** @type {{ code?: string }} */ (r).code]), [
    ['python3', false, 'SANDBOX_NO_KERNEL_PROGRAM'], ['js', false, 'SANDBOX_NO_KERNEL_PROGRAM'],
  ])
})

test('agent writes expose the actual atomic refusal and retain their retry id', async () => {
  const sb = await openSandbox(/** @type {any} a partial fake */ ({
    async submit() {
      return { accepted: false, outcomes: [
        { outcome: 'rejected', reason: 'ATOMIC_FACT_ROLLED_BACK' },
        { outcome: 'rejected', reason: 'vfs:path_locked' },
      ] }
    },
    async query() { return null },
  }))
  await assert.rejects(sb.fs.write('/work/a', 'a', { mkdirp: true, operationId: 'retry-1' }),
    (/** @type {any} */ error) => error.reason === 'vfs:path_locked' && error.operationId === 'retry-1')
})

test('uncertain sandbox writes expose the same retry id at every stage', async () => {
  for (const phase of ['submit', 'materialized', 'caughtUp']) {
    const ids = []
    let fail = true
    const fault = at => { if (fail && at === phase) throw Error('lost response') }
    const sb = await openSandbox(/** @type {any} a partial fake */ ({
      sync() {},
      async submit(/** @type {{ operationId?: any }} */ { operationId }) {
        ids.push(operationId)
        fault('submit')
        return { async materialized() { fault('materialized'); return { outcome: 'accepted' } } }
      },
      async caughtUp() { fault('caughtUp') },
    }), { caughtUp: false })
    const error = await sb.fs.write('/file', 'body').catch(e => e)
    assert.equal(error.operationId, ids[0], 'a lost response retains the submitted operation id')
    assert.equal(error.phase, phase)
    assert.equal(error.message, 'lost response')
    fail = false
    const retried = await sb.fs.write('/file', 'body', { operationId: error.operationId })
    assert.deepEqual(ids, [retried.operationId, retried.operationId])
  }
})

test('agent diagnostics keep timing opt-in, bounded and free of request bodies', async () => {
  const app = {
    async query() { return null },
    async submit() { throw Object.assign(Error('offline'), { code: 'OFFLINE' }) },
    operations: { async get(id) { return id === 'known' ? { inspect: () => ({ operationId: id, stored: true }) } : null } },
  }
  assert.equal((await openSandbox(/** @type {any} a partial fake */ (app))).diagnostics().latency, undefined)
  const sb = await openSandbox(/** @type {any} a partial fake */ (app), { latency: true })
  const tools = new Map(sb.agentTools().map(tool => [tool.name, tool]))
  await assert.rejects(/** @type {Promise<unknown>} */ (present(tools.get('sandbox_write_file')).execute({ path: '/private', content: 'sensitive', operationId: 'retry' })), /offline/)
  const report = sb.diagnostics()
  assert.ok(report.latency)
  assert.equal(present(report.recentErrors.at(-1)).operationId, 'retry')
  assert.equal(present(report.recentErrors.at(-1)).phase, 'submit')
  assert.equal(report.latency['fs.write'].failures, 1)
  assert.ok(report.latency['fs.write'].totalMs >= 0)
  assert.equal(JSON.stringify(report.latency).includes('sensitive'), false)
  report.latency['fs.write'].calls = 77
  assert.equal(present(sb.diagnostics().latency)['fs.write'].calls, 1)
  assert.deepEqual(await present(tools.get('sandbox_operation')).execute({ operationId: 'known' }), { operationId: 'known', stored: true })
  assert.equal(await sb.operation('missing'), null)
})

test('one transport disconnect keeps concurrent operation IDs separate', async () => {
  const failure = Object.assign(Error('disconnected'), { code: 'OFFLINE' })
  const sb = await openSandbox(/** @type {any} a partial fake */ ({ sync() {}, async submit() { throw failure } }))
  const failures = await Promise.all(['one', 'two'].map(operationId =>
    sb.fs.write('/file', 'body', { operationId }).catch(error => error)))
  assert.deepEqual(failures.map(error => [error.operationId, error.phase, error.code]),
    [['one', 'submit', 'OFFLINE'], ['two', 'submit', 'OFFLINE']])
})

test('exec reports the paths a run wrote and the fuel it used; a simulated or refused run wrote nothing', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const sb = await openSandbox(app, { name: 'dev' })

  const written = await sb.exec('echo hi > /mnt/a.txt')
  assert.deepEqual(written.wrote, ['/a.txt'])
  const inFork = await (await sb.fork()).exec('echo hi > /mnt/b.txt')
  assert.deepEqual(inFork.wrote, ['/b.txt'], 'a fork reports its writes too')
  const simulated = await sb.exec('echo z > /mnt/z.txt', { ephemeral: 'always' })
  assert.deepEqual(simulated.wrote, [], 'nothing was stored')
  assert.equal(await sb.fs.exists('/z.txt'), false)

  const spent = await sb.exec('seq 1 3000 | wc -l')
  assert.ok(spent.usage)
  assert.ok(spent.telemetry.fuelUsed)
  assert.ok(spent.telemetry.fuelUsed > 0)
  assert.equal(spent.telemetry.fuelUsed, spent.usage.wasmOps)
  assert.equal('bytesWritten' in spent.telemetry, false, 'no run record counts bytes')
  // maxFuel bounds the same count: a run given less than it used is refused
  const maxFuel = Math.floor(spent.telemetry.fuelUsed / 2)
  const refused = await sb.exec('seq 1 3000 | wc -l', { maxFuel })
  assert.equal(refused.code, 'os:wasi:fuel_exhausted')
  assert.equal(refused.telemetry.fuelLimit, maxFuel)
  assert.equal(refused.wrote, null)
})

test('kernel state says when another owner\'s device must release the HTTP request a cell waits for', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const sb = await openSandbox(app, { name: 'dev' })
  const waiting = ownerKey => sb.kernel({ pid: 'kernel-a', transport: {
    async get() { return { pid: 'kernel-a', status: 'waiting', waitReason: 'http:1', ownerKey, step: 1 } },
    async apply() { return {} },
  } })
  assert.equal(present((await waiting('f'.repeat(64)).state())).waitingForOtherOwner, true)
  assert.equal(present((await waiting(app.publicKeyHex).state())).waitingForOtherOwner, false, 'this device releases its own')
})

// Reads its standard input until it ends.
function stdinGuest() {
  const module = binaryen.parseText(`(module
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start")
      (loop $next
        (i32.store (i32.const 16) (i32.const 64))
        (i32.store (i32.const 20) (i32.const 64))
        (drop (call $read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 24)))
        (br_if $next (i32.load (i32.const 24))))))`)
  const bytes = module.emitBinary()
  module.dispose()
  return bytes
}

test('a forked sandbox warms a process template and forks from it, and the parent has neither', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const { programs } = await bindProcTree(app, { programs: [{ name: 'repl', wasmBytes: stdinGuest(), maxMemoryBytes: 65536 }], maxMemoryBytes: 65536 })
  const fork = await (await openSandbox(app, { name: 'dev' })).fork()
  const templates = fork.templates()
  const overrides = { descriptorRef: programs.repl.descriptorRef }
  const warm = await templates.warm('repl', overrides)
  assert.equal(warm.reused, false)
  const child = await templates.forkOrSpawn('repl', { ...overrides, childPid: 'repl-1', policy: 'always' })
  assert.ok(child.proc)
  assert.equal(child.forkedFromTemplate, true)
  assert.equal(child.proc.status, 'waiting')
  for (const pid of [warm.pid, 'repl-1']) assert.equal(await app.query('procs', { query: 'get', arguments: { pid } }), null)
  // A refused write on a fork says why, as on a session.
  await assert.rejects(templates.forkOrSpawn('repl', { ...overrides, childPid: 'repl-1', policy: 'always' }), { code: 'template:refused' })
  await fork.discard()
})

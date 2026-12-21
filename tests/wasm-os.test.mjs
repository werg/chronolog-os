// SPDX-License-Identifier: MIT
// Phase 3 Verification Gate: svelte Chronolog-native Wasm OS (`os/<name>` on `wasi-proc-v3`)
// Zero Linux kernel, zero initramfs, zero 256 MiB RAM, zero boot time:
// - POSIX shell + coreutils + demand-paged /mnt VFS
// - Direct chronolog_proc SQL reads & atomic staged writes
// - Chronolog-native Git (init/add/commit/push/clone) over chronolog/source
// - Hot-installed /pkg/<name> Wasm tool composed in shell pipeline via chronolog_proc.spawn
// - Ephemeral app.branch() preview/publish
// - Zero-exec trusting replica sync (never even fetches chronolog-shell.wasm!)
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import binaryen from 'binaryen'
import {
  LogApplicationSession,
  LogService,
  admitPrincipal,
  createLog,
  createLogIdentity,
} from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import {
  SHELL_WASM_PATH,
  createOs,
  osImageRoot,
  describeOs,
  installOsPackage,
  runOnOs,
} from '../packages/wasm-os/src/os.mjs'
import { installStarterPackages, readStarterPackageBytes } from '../packages/wasm-os/src/packages.mjs'
import { createAutoJetRegistry, enableAutoJets } from '../packages/wasm-os/src/jets.mjs'
import { ContentAddressedStore, computeBlobDagHash, computeCasHash, setDefaultJetRegistry } from '@chronolog/peer-session/kernel'
import { quickSettlement } from './helpers.mjs'

/** Tiny WASI preview1 filter tool: reads stdin, uppercases ASCII letters, writes to stdout. */
function buildShoutWasm() {
  const m = new binaryen.Module()
  m.setMemory(1, 4, 'memory')
  m.addFunctionImport('fd_read', 'wasi_snapshot_preview1', 'fd_read', binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32)
  m.addFunctionImport('fd_write', 'wasi_snapshot_preview1', 'fd_write', binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32)
  // Layout:
  //   0..8: iov { ptr=256, len=1024 }
  //   16..20: nread
  //   24..32: out iov { ptr=256, len=nread }
  //   40..44: nwritten
  //   256..1280: buffer
  const i = m.local.get(0, binaryen.i32)
  const n = m.local.get(1, binaryen.i32)
  const ch = m.local.get(2, binaryen.i32)
  const body = m.block(null, [
    m.i32.store(0, 4, m.i32.const(0), m.i32.const(256)),
    m.i32.store(0, 4, m.i32.const(4), m.i32.const(1024)),
    m.drop(m.call('fd_read', [m.i32.const(0), m.i32.const(0), m.i32.const(1), m.i32.const(16)], binaryen.i32)),
    m.local.set(1, m.i32.load(0, 4, m.i32.const(16))),
    m.local.set(0, m.i32.const(0)),
    m.loop('up', m.if(m.i32.lt_u(i, n), m.block(null, [
      m.local.set(2, m.i32.load8_u(0, 1, m.i32.add(m.i32.const(256), i))),
      m.if(
        m.i32.and(m.i32.ge_u(ch, m.i32.const(97)), m.i32.le_u(ch, m.i32.const(122))),
        m.i32.store8(0, 1, m.i32.add(m.i32.const(256), i), m.i32.sub(ch, m.i32.const(32))),
      ),
      m.local.set(0, m.i32.add(i, m.i32.const(1))),
      m.br('up'),
    ]))),
    m.i32.store(0, 4, m.i32.const(24), m.i32.const(256)),
    m.i32.store(0, 4, m.i32.const(28), n),
    m.drop(m.call('fd_write', [m.i32.const(1), m.i32.const(24), m.i32.const(1), m.i32.const(40)], binaryen.i32)),
  ])
  m.addFunction('_start', binaryen.none, binaryen.none, [binaryen.i32, binaryen.i32, binaryen.i32], body)
  m.addFunctionExport('_start', '_start')
  const bytes = m.emitBinary()
  m.dispose()
  return bytes
}

// Provision the host once, as a deployment does. The 60 s gate below
// starts with a cold device and includes fetching everything it uses.
let sharedContent, image
test.before(async () => {
  const store = new MemoryBytesStore()
  const cas = new ContentAddressedStore({ store })
  image = (await osImageRoot(cas)).ref
  const held = await cas.reachable([image.slice('cas:sha256-'.length)])
  sharedContent = { store, holdsWhole: async hash => held.has(hash) }
}, { timeout: 300_000 })

test('Phase 3: svelte Wasm OS (os/<name>) runs shell, VFS, SQL, native Git, /pkg spawn, branch preview, and zero-exec trust', {
  skip: !existsSync(SHELL_WASM_PATH) && 'run npm run build:wasm-os first',
  timeout: 60_000,
}, async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), sharedContent })
  const alice = createLogIdentity({ accountId: 'alice' })
  const bob = createLogIdentity({ accountId: 'bob' })
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: alice,
    domains: [{
      domain: 'os',
      isDefaultDomain: true,
      topics: ['vfs', 'db', 'source', 'os/dev'],
    }],
  })
  await admitPrincipal(host, genesis.logId, { admitter: alice, principalHex: bob.publicKeyHex, role: 'writer', accountId: 'bob' })

  const open = async (identity, policy, attest = false) => {
    const app = await LogApplicationSession.open({
      genesis,
      identity,
      host,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
      derive: { policy, attest },
    })
    await app.sync()
    return app
  }

  const submitter = await open(alice, { mode: 'execute' }, true)
  const truster = await open(bob, { mode: 'trust', trustedSigners: new Set([alice.publicKeyHex]), threshold: 1 }, false)

  try {
    const std = await seedStandardModules(/** @type {any} */ (submitter.cas)) // each vendored package declares its own copy of the class
    assert.equal((await submitter.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true)
    assert.equal((await submitter.session.bindTopic({ domain: 'os', topic: 'db', module: std['chronolog/sql'], imports: std })).ok, true)
    assert.equal((await submitter.session.bindTopic({ domain: 'os', topic: 'source', module: std['chronolog/source'], exportName: 'sourceRepo', imports: std })).ok, true)
    await submitter.sync()

    // 1. Instant zero-boot OS creation + unified chronolog-tool/v1 contract
    const tCreate = Date.now()
    await createOs(submitter, { name: 'dev', image })
    const createMs = Date.now() - tCreate
    console.log(`# createOs (zero boot!): ${createMs} ms`)
    const shellHash = computeBlobDagHash(new Uint8Array(readFileSync(SHELL_WASM_PATH)))
    assert.ok(await sharedContent.holdsWhole(shellHash), 'host image contains the shell under test')

    const desc = await describeOs(submitter, { name: 'dev' })
    assert.equal(desc.format, 'chronolog-tool/v1')
    assert.equal(desc.profile, 'wasi-proc-v3')
    assert.equal(desc.supportsBranchPreview, true)
    assert.ok(desc.builtins.includes('git'))
    assert.ok(desc.builtins.includes('chronolog'))

    // 2. Shell pipelines, redirections, loops, globs, coreutils on demand-paged /mnt VFS
    const tShell = Date.now()
    const r1 = await runOnOs(submitter, {
      name: 'dev',
      accountName: 'alice',
      cmd: [
        'set -e',
        'mkdir -p /mnt/notes',
        'for n in beta alpha gamma alpha; do echo "$n" >> /mnt/notes/list.txt; done',
        'cat /mnt/notes/list.txt | sort | uniq > /mnt/notes/sorted.txt',
        'COUNT=$(wc -l /mnt/notes/sorted.txt)',
        'echo "user=$(whoami) count=$COUNT"',
        'ls /mnt/notes/*.txt',
      ].join(' && '),
    })
    const shellMs = Date.now() - tShell
    console.log(`# shell + VFS pipeline (cold compile): ${shellMs} ms`)
    assert.ok(r1.result, `shell failed: ${r1.code}`)
    assert.equal(r1.result.exitCode, 0, r1.result.stderr)
    assert.match(r1.result.stdout, /user=alice count=3/u)
    assert.match(r1.result.stdout, /\/mnt\/notes\/sorted\.txt/u)

    // Warm read-only command: execution-proven auto-ephemeral (`ephemeral: 'auto'`) runs locally in
    // ~15 ms with ZERO log facts written, while still exercising Tendriller Commons WRAP!
    const cmdsBeforeRead = (await submitter.query('os/dev', null)).commands
    const tWarm = Date.now()
    const WRAP = 'export XDG_CACHE_HOME=/tmp/.cache PIP_NO_CACHE_DIR=1 npm_config_cache=/tmp/.npm; cd "$2" 2>/dev/null || cd /mnt; eval "$1"; s=$?; printf "\\036%s" "$PWD"; exit $s'
    const rWarm = await runOnOs(submitter, {
      name: 'dev',
      argv: ['/bin/sh', '-c', WRAP, 'commons', 'cd /mnt/notes && cat sorted.txt | grep alpha', '/mnt'],
    })
    const warmMs = Date.now() - tWarm
    console.log(`# warm shell + VFS read (auto-ephemeral Tendriller WRAP): ${warmMs} ms`)
    assert.equal(rWarm.ephemeral, true, 'read-only command must auto-run ephemerally')
    assert.equal(rWarm.modified, false)
    assert.equal((await submitter.query('os/dev', null)).commands, cmdsBeforeRead, 'auto-ephemeral read must write 0 log facts')
    assert.equal(rWarm.result?.exitCode, 0, rWarm.result?.stderr)
    const [outBody, outCwd] = rWarm.result.stdout.split('\x1e')
    assert.equal(outBody.trim(), 'alpha')
    assert.equal(outCwd, '/mnt/notes')
    assert.ok(warmMs < 200, `expected snappy auto-ephemeral read, got ${warmMs} ms`)

    // 3. Direct chronolog_proc SQL writes & reads (atomic db.applyFrom)
    const rSql1 = await runOnOs(submitter, {
      name: 'dev',
      writes: ['db'],
      cmd: [
        'set -e',
        'chronolog sql "CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, title TEXT)"',
        'chronolog sql "INSERT INTO tasks (id, title) VALUES (?, ?)" 1 "ship wasm os"',
        'chronolog sql "INSERT INTO tasks (id, title) VALUES (?, ?)" 2 "retire monolithic vm"',
      ].join(' && '),
    })
    assert.equal(rSql1.result?.exitCode, 0, rSql1.result?.stderr)

    const rSql2 = await runOnOs(submitter, {
      name: 'dev',
      cmd: 'chronolog sql --json "SELECT id, title FROM tasks ORDER BY id" | jq -r ".rows[0][1]"',
    })
    assert.equal(rSql2.result?.exitCode, 0, rSql2.result?.stderr)
    assert.equal(rSql2.result?.stdout.trim(), 'ship wasm os')

    // 4. Chronolog-native Git: init, add, commit, push -> chronolog/source -> clone -> commit -> push!
    const tGit = Date.now()
    const rGitPush = await runOnOs(submitter, {
      name: 'dev',
      writes: ['source'],
      cmd: [
        'set -e',
        'mkdir -p /tmp/repo && cd /tmp/repo',
        'git init -b main >/dev/null',
        'git config user.name Alice',
        'git config user.email alice@example.test',
        'mkdir -p src',
        'printf "hello from wasm-native git\\n" > README.md',
        'printf "export const v = 3;\\n" > src/index.js',
        'git add README.md src/index.js',
        'GIT_AUTHOR_DATE="1700000000 +0000" GIT_COMMITTER_DATE="1700000000 +0000" git commit -m "initial wasm commit" >/dev/null',
        'git remote add origin chronolog::source',
        'git push origin main >/dev/null',
        'git rev-parse HEAD',
      ].join(' && '),
    })
    const gitPushMs = Date.now() - tGit
    console.log(`# wasm-native git init+add+commit+push: ${gitPushMs} ms`)
    assert.equal(rGitPush.result?.exitCode, 0, rGitPush.result?.stderr)
    const sha1 = rGitPush.result.stdout.trim()
    assert.match(sha1, /^[0-9a-f]{40}$/u)
    assert.equal((await submitter.query('source', { kind: 'resolve', ref: 'main' })).sha, sha1)

    const tClone = Date.now()
    const rGitClone = await runOnOs(submitter, {
      name: 'dev',
      writes: ['source'],
      cmd: [
        'set -e',
        'git clone chronolog::source /mnt/checkout >/dev/null',
        'cd /mnt/checkout',
        'cat README.md',
        'printf "second line\\n" >> README.md',
        'git config user.name Alice && git config user.email alice@example.test',
        'git add README.md',
        'GIT_AUTHOR_DATE="1700000020 +0000" GIT_COMMITTER_DATE="1700000020 +0000" git commit -m "second commit" >/dev/null',
        'git push origin main >/dev/null',
        'git rev-parse HEAD',
      ].join(' && '),
    })
    const gitCloneMs = Date.now() - tClone
    console.log(`# wasm-native git clone+edit+commit+push: ${gitCloneMs} ms`)
    assert.equal(rGitClone.result?.exitCode, 0, rGitClone.result?.stderr)
    assert.match(rGitClone.result.stdout, /hello from wasm-native git/u)
    const sha2 = rGitClone.result.stdout.trim().split('\n').at(-1)
    assert.match(sha2, /^[0-9a-f]{40}$/u)
    assert.notEqual(sha2, sha1)
    assert.equal((await submitter.query('source', { kind: 'resolve', ref: 'main' })).sha, sha2)

    // 5. Hot-install an external Wasm package (/pkg/shout) with ZERO reboot and pipe through it!
    await installOsPackage(submitter, {
      name: 'dev',
      pkgName: 'shout',
      wasmBytes: buildShoutWasm(),
      description: 'Uppercase ASCII stdin filter',
    })
    const descAfterPkg = await describeOs(submitter, { name: 'dev' })
    assert.ok(descAfterPkg.packages.some(p => p.name === 'shout'))

    const rPipe = await runOnOs(submitter, {
      name: 'dev',
      cmd: 'echo "hello process tree" | shout',
    })
    assert.equal(rPipe.result?.exitCode, 0, rPipe.result?.stderr)
    assert.equal(rPipe.result?.stdout.trim(), 'HELLO PROCESS TREE')

    // 6. Local ephemeral branch preview ("try locally") -> discard or publish
    const branch = await submitter.branch({ domain: 'os' })
    try {
      const rLocal = await runOnOs(branch, {
        name: 'dev',
        cmd: 'echo "ephemeral draft" > /mnt/draft.txt && cat /mnt/draft.txt',
      })
      assert.equal(rLocal.result?.exitCode, 0, rLocal.result?.stderr)
      assert.equal(rLocal.result?.stdout.trim(), 'ephemeral draft')
      // Main log does NOT see the un-published branch write!
      assert.equal(await submitter.query('vfs', { query: 'stat', arguments: { path: '/draft.txt' } }), null)
      // Publish promotes it cleanly to main with attestation!
      const published = await branch.publish({ attest: true })
      assert.equal(published.length, 1)
      await submitter.sync()
      assert.equal((await published[0].materialized()).outcome, 'accepted')
    } finally {
      await branch.close()
    }
    await submitter.sync()
    const publishedStat = await submitter.query('vfs', { query: 'stat', arguments: { path: '/draft.txt' } })
    assert.equal(publishedStat?.kind, 'file')

    // 7. Zero-exec trusting replica catches up on EVERYTHING without ever downloading chronolog-shell.wasm!
    const tTrust = Date.now()
    await truster.caughtUp()
    const trustMs = Date.now() - tTrust
    console.log(`# trusting replica cold sync (all facts, zero Wasm exec): ${trustMs} ms`)
    assert.equal((await truster.query('source', { kind: 'resolve', ref: 'main' })).sha, sha2)
    assert.equal((await truster.query('vfs', { query: 'stat', arguments: { path: '/draft.txt' } }))?.kind, 'file')
    const trusterSql = await truster.query('db', { query: 'sql', arguments: { sql: 'SELECT COUNT(*) FROM tasks', params: [] } })
    assert.equal(trusterSql.rows[0][0], 2)
    assert.equal(await truster.cas.get(shellHash, 'public'), null, 'truster must NOT download chronolog-shell.wasm!')
    // 8. Shell ergonomics: heredocs (<<EOF), functions + local/return, $((...)) arithmetic, case/esac, regex grep -E, rg, awk, xargs!
    const rBash = await runOnOs(submitter, {
      name: 'dev',
      cmd: `
set -e
cat <<EOF > /mnt/data.csv
alice,10
bob,25
alice,15
EOF
add_pair() {
  local sum=$(( $1 + $2 ))
  echo "$sum"
  return 0
}
RES=$(add_pair 17 25)
case "$RES" in
  42) KIND=answer ;;
  *) KIND=other ;;
esac
AWK_OUT=$(awk -F, '{ totals[$1] += $2 } END { for (k in totals) print k ":" totals[k] }' /mnt/data.csv | sort)
GREP_OUT=$(grep -E '^(alice|bob),[0-9]{2}$' /mnt/data.csv | wc -l)
RG_OUT=$(rg 'bob,25' /mnt/data.csv | wc -l)
XARGS_OUT=$(printf "a b c\n" | xargs -n 1 echo item)
echo "RES=$RES KIND=$KIND GREP=$GREP_OUT RG=$RG_OUT"
echo "$AWK_OUT"
echo "$XARGS_OUT"
`,
    })
    assert.equal(rBash.result?.exitCode, 0, rBash.result?.stderr)
    assert.match(rBash.result.stdout, /RES=42 KIND=answer GREP=3 RG=1/u)
    assert.match(rBash.result.stdout, /alice:25/u)
    assert.match(rBash.result.stdout, /bob:25/u)
    assert.match(rBash.result.stdout, /item a/u)
    assert.match(rBash.result.stdout, /item c/u)

    // 9. Runtimes: hot-install the /pkg/js starter (QuickJS-NG) with native chronolog_proc, beside the image's CPython.
    if (readStarterPackageBytes('js') !== null) {
      await installStarterPackages(submitter, { name: 'dev', packages: ['js'] })
      const rJs = await runOnOs(submitter, {
        name: 'dev',
        cmd: `js -e 'const r = JSON.parse(chronolog.sql("SELECT COUNT(*) FROM tasks")); console.log("js_tasks=" + r.rows[0][0] + " sum=" + [1,2,3,4].reduce((a,b)=>a+b,0));'`,
      })
      assert.equal(rJs.result?.exitCode, 0, rJs.result?.stderr)
      assert.equal(rJs.result?.stdout.trim(), 'js_tasks=2 sum=10')

      const rPy = await runOnOs(submitter, {
        name: 'dev',
        cmd: `python3 -c 'import chronolog; print("py_sum=" + str(sum(range(101))), "h=" + chronolog.sha256("hi")[:8])'`,
      })
      assert.equal(rPy.result?.exitCode, 0, rPy.result?.stderr)
      assert.match(rPy.result?.stdout.trim(), /^py_sum=5050 h=8f434346$/u)
    }

    // 10. Warm local app.branch() latency benchmark (interactive terminal feel!)
    const perfBranch = await submitter.branch({ domain: 'os' })
    try {
      // Warmup
      await runOnOs(perfBranch, { name: 'dev', cmd: 'echo warm' })
      const times = []
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now()
        const r = await runOnOs(perfBranch, { name: 'dev', cmd: `echo $(( ${i} * 10 + 1 ))` })
        const dt = performance.now() - t0
        assert.equal(r.result?.exitCode, 0)
        assert.equal(r.result?.stdout.trim(), String(i * 10 + 1))
        times.push(dt)
      }
      times.sort((a, b) => a - b)
      const medianMs = times[Math.floor(times.length / 2)]
      console.log(`# warm app.branch() shell latency: median=${medianMs.toFixed(1)} ms (samples: ${times.map(t => t.toFixed(1)).join(', ')})`)
      assert.ok(medianMs < 150, `expected snappy local branch command, got median ${medianMs.toFixed(1)} ms`)
    } finally {
      await perfBranch.close()
    }

    // 11. Zero-config auto jet discovery + process-wide default registration + jetDiagnostics()
    const autoJets = await createAutoJetRegistry({ auditSampleRate: 0.1 })
    assert.ok(autoJets.hostAbi)
    assert.equal(autoJets.registry.diagnostics().auditSampleRate, 0.1)
    const defaultJets = await enableAutoJets({ auditSampleRate: 0.2 })
    try {
      const probe = await LogApplicationSession.open({
        genesis,
        identity: alice,
        host,
        store: new MemoryBytesStore(),
        syncIntervalMs: 0,
      })
      try {
        assert.equal(probe.jetDiagnostics().registry?.auditSampleRate, 0.2)
      } finally {
        await probe.close()
      }
    } finally {
      setDefaultJetRegistry(null)
    }
    assert.ok(defaultJets.hostAbi)

    // 12. Shared-machine fast path (`attest: 'deferred', wait: false`): enqueue intent immediately
    //     without blocking on local computation; it folds (and publishes its claim) once synced.
    const tEnqueue = performance.now()
    const q1 = await runOnOs(submitter, {
      name: 'dev',
      cmd: 'printf "fast-path-1" > /mnt/notes/fast1.txt && cat /mnt/notes/fast1.txt',
      attest: 'deferred',
      wait: false,
    })
    const q2 = await runOnOs(submitter, {
      name: 'dev',
      cmd: 'printf "fast-path-2" > /mnt/notes/fast2.txt && cat /mnt/notes/fast2.txt',
      attest: 'deferred',
      wait: false,
    })
    const enqueueMs = performance.now() - tEnqueue
    console.log(`# shared-machine fast path enqueue (2 concurrent commands, attest: 'deferred'): ${enqueueMs.toFixed(1)} ms`)
    assert.equal(q1.queued, true)
    assert.equal(q2.queued, true)
    assert.ok(enqueueMs < 150, `expected non-blocking fast-path enqueue, got ${enqueueMs.toFixed(1)} ms`)
    // The intents fold here once the service has them back; nobody waits for finality
    await submitter.sync()
    assert.equal((await q1.operation.materialized()).outcome, 'accepted')
    assert.equal((await q2.operation.materialized()).outcome, 'accepted')
    // Trusting replica converges with ZERO local Wasm execution!
    await truster.caughtUp()
    assert.equal((await truster.query('vfs', { query: 'readRange', arguments: { path: '/notes/fast1.txt', encoding: 'utf8' } }))?.text, 'fast-path-1')
    assert.equal((await truster.query('vfs', { query: 'readRange', arguments: { path: '/notes/fast2.txt', encoding: 'utf8' } }))?.text, 'fast-path-2')
  } finally {
    await submitter.close()
    await truster.close()
  }
})

test('a reopened session reuses the shell its store already holds and stores only what is missing', async t => {
  const shell = new Uint8Array(readFileSync(SHELL_WASM_PATH))
  const nodes = [computeBlobDagHash(shell)]
  for (let offset = 0; offset < shell.length; offset += 65536) nodes.push(computeCasHash(shell.subarray(offset, offset + 65536), []))
  // Count writes of the shell's CAS nodes into the device's store.
  class CountingStore extends MemoryBytesStore {
    shellWrites = 0
    note(key) { if (nodes.some(hash => key.endsWith('/' + hash))) this.shellWrites++ }
    async put(key, bytes) { this.note(key); return super.put(key, bytes) }
    async putMany(entries) { for (const entry of entries) this.note(entry.key); return super.putMany(entries) }
    async conditionalBatch(condition, changes, options) { for (const change of changes) if (change.value) this.note(change.key); return super.conditionalBatch(condition, changes, options) }
  }
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const owner = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: owner,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/a', 'os/b', 'os/c'] }] })
  const store = new CountingStore()
  const reopen = async () => {
    const app = await LogApplicationSession.open({ genesis, identity: owner, host, store, syncIntervalMs: 0, prefetch: false })
    t.after(() => app.close().catch(() => {}))
    await app.sync()
    store.shellWrites = 0
    return app
  }
  const up = async (app, name) => {
    const out = await runOnOs(app, { name, cmd: 'echo up' })
    assert.equal(out.result?.stdout, 'up\n', out.code ?? out.result?.stderr)
  }
  const first = await reopen()
  await createOs(first, { name: 'a', packages: {} })
  assert.equal(store.shellWrites, nodes.length, 'a new store gets every node of the shell')
  await up(first, 'a')
  await first.close()

  const second = await reopen()
  await createOs(second, { name: 'b', packages: {} })
  assert.equal(store.shellWrites, 0, 'a reopened session does not store the shell again')
  await up(second, 'b')
  await second.close()

  // An interrupted earlier store left the shell incomplete: the missing chunk is stored again.
  const keys = await store.keys()
  await store.delete(keys.find(key => key.endsWith('/' + nodes[3])))
  const third = await reopen()
  await assert.doesNotReject(createOs(third, { name: 'c', packages: {} }), 'a shell missing a chunk is stored again')
  assert.ok(store.shellWrites >= 1, 'a shell missing a chunk is stored again')
  await up(third, 'c')
})
